import { StringDecoder } from "string_decoder";
import path from "path";
import {
  TRUNCATED_TAIL_MARKER,
  type CommandStats, type EventSummary, type RunStatus, type TokenUsage,
} from "./types.js";

export const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;
export const MAX_OUTPUT_CHARS = 160_000;

export function pushCap<T>(arr: T[], val: T, max: number): void {
  arr.push(val);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

export function pushUniqCap(arr: string[], val: string, max: number): void {
  if (!arr.includes(val)) arr.push(val);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

export function appendCap(cur: string, next: string, max: number): { text: string; truncated: boolean } {
  const combined = cur + next;
  if (combined.length <= max) return { text: combined, truncated: false };
  const keep = Math.max(0, max - TRUNCATED_TAIL_MARKER.length);
  return { text: TRUNCATED_TAIL_MARKER + combined.slice(-keep), truncated: true };
}

export function sanitize(msg: string): string {
  return msg
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, "sk-***")
    .replace(/ghp_[A-Za-z0-9_]{20,}/g, "ghp_***")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_***")
    .replace(/xox[baprs]-[A-Za-z0-9-]{20,}/g, "xox*-***")
    .replace(/AKIA[0-9A-Z]{16}/g, "AKIA***")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer ***")
    .replace(/(OPENAI_API_KEY|CODEX_API_KEY|GITHUB_TOKEN|API_KEY|SECRET|TOKEN|PASSWORD)=\S+/gi, "$1=***")
    .slice(0, 500);
}

export type ReducerNotification =
  | { kind: "session_started"; sessionId: string }
  | { kind: "progress"; message: string }
  | { kind: "touch_only" }
  | { kind: "command_failed"; command: string; exitCode: number; aggregatedOutput: string; failCount: number };

export interface JsonlReducerOptions {
  cwd?: string;
  resolvePath?: (p: string) => string;
  onNotify?: (note: ReducerNotification) => void;
}

export interface FinalizeVerdictInput {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  cancelTriggered: boolean;
  cancelRequestedOnDisk: boolean;
  timeoutKind: "wall" | "idle" | null;
}

export interface ReducedRunFacts {
  sessionId: string; output: string; outputTruncated: boolean; reportedUsage: TokenUsage | null;
  events: EventSummary; commands: CommandStats; outsideFileChanges: string[];
  jsonlEventCount: number; jsonlOverflowCount: number; turnsStarted: number;
  turnCompleted: boolean; turnFailed: boolean; hasSemanticItem: boolean; trailingIncompleteLine: boolean;
}

/**
 * Single causal reducer shared identically by live direct-FD tailing (`worker.ts`) and crash replay (`progress.ts`).
 * Intra-turn `{ "type": "error" }` events remain pending until turn resolution so Codex CLI 0.166+ stream
 * reconnect warnings (`Reconnecting... 1/5`, serialized without `will_retry`) promote to `recovered_errors`
 * on `turn.completed` instead of misclassifying exit-0 runs as `failed`.
 */
export function createJsonlReducer(opts?: JsonlReducerOptions) {
  const decoder = new StringDecoder("utf8");
  const { cwd, resolvePath, onNotify: notify } = opts ?? {};

  let lineBuf = "", lineOverflow = false, flushed = false, trailingIncompleteLine = false;
  let sessionId = "", output = "", outputTruncated = false;
  let reportedUsage: TokenUsage | null = null;
  let jsonlEventCount = 0, jsonlOverflowCount = 0, turnsStarted = 0;
  let turnState: "idle" | "in_turn" | "completed" | "failed" = "idle";
  let turnCompleted = false, turnFailed = false, hasSemanticItem = false;

  const counts: Record<string, number> = {};
  const fileChanges: string[] = [], commandHistory: string[] = [];
  const fatalErrors: string[] = [], pendingTurnErrors: string[] = [], recoveredErrors: string[] = [];
  const outsideFileChanges: string[] = [];
  const seenCmdIds = new Set<string>();
  const inflightCmds = new Map<string, string>();
  const failureCounts = new Map<string, number>();
  let lastStartedCmd: string | null = null;
  let completedCmdCount = 0, failedCmdCount = 0;

  const appendOutput = (text: string) => {
    const r = appendCap(output, text, MAX_OUTPUT_CHARS);
    output = r.text;
    if (r.truncated) outputTruncated = true;
  };

  const snapshotCommands = (): CommandStats => {
    let active: string | null = null;
    for (const cmd of inflightCmds.values()) active = cmd;
    return {
      completed: completedCmdCount, failed: failedCmdCount, inflight: inflightCmds.size,
      ...(active ? { activeCommand: active } : {}),
    };
  };

  const omitOverflowedLine = () => {
    jsonlOverflowCount++;
    appendOutput(`\n...[overlong JSONL line omitted; exceeded ${MAX_JSONL_LINE_CHARS} chars]...\n`);
    lineBuf = "";
    lineOverflow = false;
  };

  function processLine(rawLine: string) {
    let e: any;
    try { e = JSON.parse(rawLine); }
    catch { appendOutput(rawLine + "\n"); return; }

    jsonlEventCount++;
    const tp = typeof e?.type === "string" && e.type ? e.type : "unknown";
    counts[tp] = (counts[tp] || 0) + 1;

    const u = e?.usage || e?.item?.usage;
    if (u && typeof u === "object") {
      reportedUsage = {
        input: u.input_tokens ?? reportedUsage?.input ?? 0,
        output: u.output_tokens ?? reportedUsage?.output ?? 0,
        cached: u.cached_input_tokens ?? reportedUsage?.cached ?? 0,
        reasoning: u.reasoning_output_tokens ?? reportedUsage?.reasoning ?? 0,
      };
    }

    if (tp === "thread.started") {
      const nextSid = e.thread_id ? String(e.thread_id) : "";
      if (nextSid) {
        if (sessionId && sessionId !== nextSid) pushCap(fatalErrors, `Conflicting thread.started IDs: ${sessionId} vs ${nextSid}`, 50);
        else sessionId = nextSid;
        notify?.({ kind: "session_started", sessionId: nextSid });
      }
      notify?.({ kind: "progress", message: `Session started: ${nextSid}` });
      return;
    }

    if (tp === "turn.started") {
      turnsStarted++;
      if (!turnFailed) { turnState = "in_turn"; turnCompleted = false; }
      notify?.({ kind: "touch_only" });
      return;
    }

    if (tp === "error") {
      const msg = String(e.message || e.error?.message || JSON.stringify(e)).slice(0, 1000);
      pushCap(turnFailed || turnState === "completed" ? fatalErrors : pendingTurnErrors, msg, 50);
      notify?.({ kind: "progress", message: `Diagnostic: ${msg}` });
      return;
    }

    if (tp === "turn.failed") {
      turnFailed = true; turnState = "failed"; turnCompleted = false;
      for (const pe of pendingTurnErrors) pushCap(fatalErrors, pe, 50);
      pendingTurnErrors.length = 0;
      const msg = String(e.message || e.error?.message || JSON.stringify(e)).slice(0, 1000);
      if (fatalErrors[fatalErrors.length - 1] !== msg) pushCap(fatalErrors, msg, 50);
      notify?.({ kind: "progress", message: `Error: ${msg}` });
      return;
    }

    if (tp === "turn.completed") {
      if (!turnFailed) {
        turnState = "completed"; turnCompleted = true;
        if (pendingTurnErrors.length > 0) {
          for (const pe of pendingTurnErrors) pushCap(recoveredErrors, pe, 50);
          counts["error.recovered"] = (counts["error.recovered"] || 0) + pendingTurnErrors.length;
          pendingTurnErrors.length = 0;
        }
      }
      notify?.({
        kind: "progress",
        message: reportedUsage
          ? `Done (${reportedUsage.input} in → ${reportedUsage.output} out, ${reportedUsage.cached} cached)`
          : "Turn completed",
      });
      return;
    }

    if (e?.item && typeof e.item === "object") {
      hasSemanticItem = true;
      const it = e.item;
      if (tp === "item.completed" && it.type === "agent_message") {
        const txt = String(it.text || "");
        appendOutput(txt + "\n");
        notify?.({ kind: "progress", message: txt });
        return;
      }

      if (it.type === "file_change") {
        const ps: string[] = [];
        for (const c of (it.changes || [])) {
          const raw = c?.path ? String(c.path) : "";
          if (!raw) continue;
          if (!cwd) { ps.push(raw); pushUniqCap(fileChanges, raw, 200); continue; }
          const rawAbs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
          let normAbs = rawAbs;
          if (resolvePath) {
            try { normAbs = resolvePath(rawAbs); }
            catch { try { normAbs = path.join(resolvePath(path.dirname(rawAbs)), path.basename(rawAbs)); } catch {} }
          }
          const rel = path.relative(cwd, normAbs);
          if (rel.startsWith("..") || path.isAbsolute(rel)) pushUniqCap(outsideFileChanges, normAbs, 50);
          ps.push(rel);
          pushUniqCap(fileChanges, rel, 200);
        }
        notify?.(ps.length > 0
          ? { kind: "progress", message: `${tp === "item.completed" ? "Saved" : "Editing"}: ${ps.slice(0, 5).join(", ")}` }
          : { kind: "touch_only" });
        return;
      }

      if (it.type === "command_execution" || it.type === "shell_command" || it.type === "tool_call") {
        const rawCmd = it.command || it.name || it.tool || "";
        if (rawCmd) {
          const cl = sanitize(Array.isArray(rawCmd) ? rawCmd.join(" ") : String(rawCmd));
          const itemId = typeof it.id === "string" && it.id ? it.id : null;
          if (tp === "item.started") {
            if (itemId) { seenCmdIds.add(itemId); inflightCmds.set(itemId, cl); }
            lastStartedCmd = cl;
            pushCap(commandHistory, cl, 100);
            notify?.({ kind: "progress", message: `Running: ${cl}` });
            return;
          }
          if (tp === "item.completed") {
            const alreadySeen = (itemId !== null && seenCmdIds.has(itemId)) || (itemId === null && lastStartedCmd === cl);
            if (itemId) inflightCmds.delete(itemId);
            completedCmdCount++;
            const failedExit = typeof it.exit_code === "number" && it.exit_code !== 0;
            if (failedExit) failedCmdCount++;
            if (lastStartedCmd === cl) lastStartedCmd = null;
            if (!alreadySeen) { pushCap(commandHistory, cl, 100); notify?.({ kind: "progress", message: `Running: ${cl}` }); }
            else if (failedExit) notify?.({ kind: "progress", message: `Command exited ${it.exit_code}: ${cl}` });
            else notify?.({ kind: "touch_only" });
            if (failedExit) {
              const fp = `${cl}:${it.exit_code}`;
              const cnt = (failureCounts.get(fp) ?? 0) + 1;
              failureCounts.set(fp, cnt);
              notify?.({
                kind: "command_failed", command: cl, exitCode: it.exit_code,
                aggregatedOutput: typeof it.aggregated_output === "string" ? it.aggregated_output : "", failCount: cnt,
              });
            }
            return;
          }
        }
      }
    }
    notify?.({ kind: "touch_only" });
  }

  function feedText(text: string) {
    const parts = text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i], hasNewline = i < parts.length - 1;
      if (lineOverflow || lineBuf.length + part.length > MAX_JSONL_LINE_CHARS) {
        lineOverflow = true;
        if (hasNewline) omitOverflowedLine();
        continue;
      }
      lineBuf += part;
      if (hasNewline) {
        const trimmed = lineBuf.trim();
        lineBuf = "";
        if (trimmed) processLine(trimmed);
      }
    }
  }

  const feedChunk = (chunk: Buffer) => { if (chunk.length > 0) feedText(decoder.write(chunk)); };

  function flush(flushOpts?: { dropIncompleteTail?: boolean }) {
    if (flushed) return;
    flushed = true;
    const rem = decoder.end();
    if (rem) feedText(rem);
    if (lineOverflow) { omitOverflowedLine(); return; }
    const trimmed = lineBuf.trim();
    lineBuf = "";
    if (trimmed) {
      trailingIncompleteLine = true;
      if (!flushOpts?.dropIncompleteTail) processLine(trimmed);
    }
  }

  function snapshot(sealPendingErrors = false): ReducedRunFacts {
    const effectiveErrors = sealPendingErrors && !turnCompleted
      ? [...fatalErrors, ...pendingTurnErrors].slice(-50)
      : [...fatalErrors];
    return {
      sessionId, output: output.trim(), outputTruncated,
      reportedUsage: reportedUsage ? { ...reportedUsage } : null,
      events: {
        counts: { ...counts }, file_changes: [...fileChanges], commands: [...commandHistory], errors: effectiveErrors,
        ...(recoveredErrors.length > 0 ? { recovered_errors: [...recoveredErrors] } : {}),
      },
      commands: snapshotCommands(), outsideFileChanges: [...outsideFileChanges],
      jsonlEventCount, jsonlOverflowCount, turnsStarted, turnCompleted, turnFailed, hasSemanticItem, trailingIncompleteLine,
    };
  }

  function computeVerdict(input: FinalizeVerdictInput): { status: RunStatus; facts: ReducedRunFacts } {
    flush({ dropIncompleteTail: false });
    if (!turnCompleted && pendingTurnErrors.length > 0) {
      for (const pe of pendingTurnErrors) pushCap(fatalErrors, pe, 50);
      pendingTurnErrors.length = 0;
    }
    const facts = snapshot(true);
    if (input.timeoutKind !== null) return { status: "timeout", facts };
    if (input.cancelTriggered) return { status: "cancelled", facts };
    const cleanCompletion = input.exitCode === 0 && !facts.turnFailed && facts.events.errors.length === 0
      && (facts.turnCompleted || (facts.turnsStarted === 0 && Boolean(facts.sessionId)));
    if (cleanCompletion) return { status: "completed", facts };
    if (input.cancelRequestedOnDisk) return { status: "cancelled", facts };
    return { status: "failed", facts };
  }

  return {
    feedChunk, feedText, flush, snapshot, computeVerdict,
    get sessionId() { return sessionId; },
    get reportedUsage() { return reportedUsage; },
    get jsonlEventCount() { return jsonlEventCount; },
    get hasSemanticItem() { return hasSemanticItem; },
    get commands() { return snapshotCommands(); },
  };
}
