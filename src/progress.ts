import {
  existsSync, readdirSync, statSync, readFileSync, appendFileSync, openSync, closeSync, readSync, watch, type FSWatcher,
} from "fs";
import { createHash } from "crypto";
import path from "path";
import {
  HEARTBEAT_STALE_MS, EMPTY_TREE_OID, isTerminal, statusToPhase,
  type RunMeta, type ProgressState, type ProgressPhase, type Liveness, type Phase,
  type ReviewPacketLike, type EventSummary, type TokenUsage, type CommandStats,
} from "./types.js";
import {
  BASE_DIR, RUNS_DIR, PROJECTS_DIR, SESSIONS_DIR, WORKSPACES_DIR, WT_DIR,
  APPLIES_DIR, IDEMPOTENCY_DIR, TOMBSTONES_DIR,
  ensureDir, writeJsonDurable, writeJsonFast, readJson,
  hasLaunchClaim, readStartedRecord, readRunSessionRecord, writeRunSessionRecord,
  writeCancelIntent, upsertSessionRecord, readSessionRecord,
  probePidLivenessSync, probePidLivenessAsync, commandMatchesWorker, commandMatchesCodex,
  forceReleaseLeaseIfGone, runRootedGc, readWorkspaceMeta, dirSizeBytes, type GcSummary,
} from "./state.js";
import { captureTreeIntoEvidence, collectEvidenceDiff, listTreePaths } from "./evidence.js";
import { createJsonlReducer } from "./events.js";

export { BASE_DIR, RUNS_DIR, PROJECTS_DIR };

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const PROGRESS_TAIL_BYTES = 128 * 1024;
let lastCleanupAt = 0;

export function assertRunId(runId: string): string {
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run_id: ${runId}`);
  return runId;
}

export function createRunDir(runId: string): string {
  assertRunId(runId);
  ensureDir(BASE_DIR);
  ensureDir(RUNS_DIR);
  if (Date.now() - lastCleanupAt >= CLEANUP_INTERVAL_MS) cleanOldRuns();
  const d = path.join(RUNS_DIR, runId);
  ensureDir(d);
  return d;
}

export function getRunDir(runId: string): string { return path.join(RUNS_DIR, assertRunId(runId)); }
export function runDirExists(runId: string): boolean {
  try { assertRunId(runId); return existsSync(path.join(RUNS_DIR, runId, "run.json")); } catch { return false; }
}
export function writeRunMeta(runDir: string, meta: RunMeta) { writeJsonDurable(path.join(runDir, "run.json"), meta); }
export function readRunMeta(runDir: string): RunMeta | null { return readJson<RunMeta>(path.join(runDir, "run.json")); }
export function updateRunMeta(runDir: string, patch: Partial<RunMeta>) {
  const existing = readRunMeta(runDir);
  if (existing) writeJsonDurable(path.join(runDir, "run.json"), { ...existing, ...patch });
}

function shouldPreserveStatus(existing: ProgressPhase | undefined, incoming: ProgressPhase | undefined): boolean {
  return Boolean(existing === "cancelling" && incoming === "running");
}

export function updateProgress(runDir: string, state: Partial<ProgressState>): ProgressState {
  const fp = path.join(runDir, "progress.json");
  const existing = readJson<ProgressState>(fp);
  const status = shouldPreserveStatus(existing?.status, state.status) ? existing!.status : (state.status ?? existing?.status ?? "starting");
  const now = new Date().toISOString();
  const next: ProgressState = {
    status,
    phase: state.phase ?? statusToPhase(status),
    liveness: state.liveness ?? existing?.liveness ?? (isTerminal(status) ? "gone" : "alive"),
    message: state.message ?? existing?.message ?? "",
    updatedAt: now,
    seq: (existing?.seq ?? 0) + 1,
    revision: (existing?.revision ?? existing?.seq ?? 0) + 1,
    heartbeatSeq: state.heartbeatSeq ?? existing?.heartbeatSeq ?? 0,
    heartbeatAt: state.heartbeatAt ?? now,
    sessionId: state.sessionId ?? existing?.sessionId,
    elapsedMs: state.elapsedMs ?? existing?.elapsedMs,
    observedActiveMs: state.observedActiveMs ?? existing?.observedActiveMs,
    idleActiveMs: state.idleActiveMs ?? existing?.idleActiveMs,
    observerGaps: state.observerGaps ?? existing?.observerGaps,
    commands: state.commands ?? existing?.commands,
    reportedUsage: state.reportedUsage !== undefined ? state.reportedUsage : existing?.reportedUsage,
    attention: state.attention !== undefined ? state.attention : existing?.attention,
    evidenceSealed: state.evidenceSealed ?? existing?.evidenceSealed,
    error: state.error ?? existing?.error,
    lastActivityAt: state.lastActivityAt ?? existing?.lastActivityAt,
  };
  writeJsonFast(fp, next);
  try { appendFileSync(path.join(runDir, "progress.jsonl"), JSON.stringify(next) + "\n", { mode: 0o600 }); } catch {}
  return next;
}

export function readProgress(runDir: string): ProgressState | null {
  return readJson<ProgressState>(path.join(runDir, "progress.json"));
}

export function touchActivity(
  runDir: string,
  elapsedMs?: number,
  extra?: Partial<Pick<ProgressState, "observedActiveMs" | "idleActiveMs" | "observerGaps" | "commands" | "reportedUsage" | "liveness" | "heartbeatSeq" | "lastActivityAt">>,
) {
  const fp = path.join(runDir, "progress.json");
  const existing = readJson<ProgressState>(fp);
  if (!existing) return;
  const now = new Date().toISOString();
  writeJsonFast(fp, {
    ...existing, updatedAt: now, heartbeatAt: now,
    heartbeatSeq: extra?.heartbeatSeq ?? ((existing.heartbeatSeq ?? 0) + 1),
    lastActivityAt: extra?.lastActivityAt ?? now,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(extra?.observedActiveMs !== undefined ? { observedActiveMs: extra.observedActiveMs } : {}),
    ...(extra?.idleActiveMs !== undefined ? { idleActiveMs: extra.idleActiveMs } : {}),
    ...(extra?.observerGaps !== undefined ? { observerGaps: extra.observerGaps } : {}),
    ...(extra?.commands !== undefined ? { commands: extra.commands } : {}),
    ...(extra?.reportedUsage !== undefined ? { reportedUsage: extra.reportedUsage } : {}),
    ...(extra?.liveness !== undefined ? { liveness: extra.liveness } : {}),
  });
}

export function writeHeartbeat(
  runDir: string,
  stats: { elapsedMs: number; observedActiveMs: number; idleActiveMs: number; observerGaps: number; commands?: CommandStats },
) {
  const fp = path.join(runDir, "progress.json");
  const existing = readJson<ProgressState>(fp);
  if (!existing) return;
  const now = new Date().toISOString();
  writeJsonFast(fp, {
    ...existing, updatedAt: now, heartbeatAt: now, heartbeatSeq: (existing.heartbeatSeq ?? 0) + 1,
    elapsedMs: stats.elapsedMs, observedActiveMs: stats.observedActiveMs,
    idleActiveMs: stats.idleActiveMs, observerGaps: stats.observerGaps,
    ...(stats.commands ? { commands: stats.commands } : {}),
  });
}

export function readProgressEventsSince(runDir: string, sinceSeq = 0, limit = 20, mode: "after" | "recent" = "after"): ProgressState[] {
  const fp = path.join(runDir, "progress.jsonl");
  let text = "";
  try {
    const stat = statSync(fp);
    if (stat.size <= PROGRESS_TAIL_BYTES) text = readFileSync(fp, "utf8");
    else {
      const fd = openSync(fp, "r");
      const buf = Buffer.alloc(PROGRESS_TAIL_BYTES);
      readSync(fd, buf, 0, PROGRESS_TAIL_BYTES, stat.size - PROGRESS_TAIL_BYTES);
      closeSync(fd);
      text = buf.toString("utf8");
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
  } catch { return []; }
  const out: ProgressState[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const p = JSON.parse(line) as ProgressState;
      if (p.seq > sinceSeq) out.push(p);
    } catch {}
  }
  return mode === "after" ? out.slice(0, limit) : out.slice(-limit);
}

export function cancelPath(runDir: string): string { return path.join(runDir, "cancel.requested"); }
export function requestCancel(runDir: string, ownerNonce?: string) {
  writeCancelIntent(runDir, ownerNonce);
  updateProgress(runDir, { status: "cancelling", phase: "running", message: "Cancellation requested" });
}
export function isCancelRequested(runDir: string): boolean {
  return existsSync(path.join(runDir, "cancel.json")) || existsSync(cancelPath(runDir));
}
export function writeReviewPacket(runDir: string, packet: unknown) { writeJsonDurable(path.join(runDir, "review.json"), packet); }
export function readReviewPacket(runDir: string): unknown | null { return readJson(path.join(runDir, "review.json")); }
export function reviewReady(runDir: string): boolean { return existsSync(path.join(runDir, "review.json")); }

export interface ReplayedLogFacts {
  sessionId: string; output: string; outputTruncated: boolean; reportedUsage: TokenUsage | null;
  events: EventSummary; commands: CommandStats; turnCompleted: boolean; turnFailed: boolean;
  trailingIncompleteLine: boolean; lineCount: number;
}

export function replayCodexStdoutLog(runDir: string): ReplayedLogFacts {
  const fp = path.join(runDir, "codex.stdout.jsonl");
  const reducer = createJsonlReducer();
  if (existsSync(fp)) {
    try {
      const st = statSync(fp), fd = openSync(fp, "r");
      try {
        const chunk = Buffer.alloc(256 * 1024);
        let offset = 0;
        while (offset < st.size) {
          const n = readSync(fd, chunk, 0, Math.min(chunk.length, st.size - offset), offset);
          if (n <= 0) break;
          offset += n;
          reducer.feedChunk(chunk.subarray(0, n));
        }
        reducer.flush({ dropIncompleteTail: true });
      } finally { closeSync(fd); }
    } catch {}
  }
  const snap = reducer.snapshot(true);
  return {
    sessionId: snap.sessionId, output: snap.output, outputTruncated: snap.outputTruncated,
    reportedUsage: snap.reportedUsage, events: snap.events, commands: snap.commands,
    turnCompleted: snap.turnCompleted, turnFailed: snap.turnFailed,
    trailingIncompleteLine: snap.trailingIncompleteLine, lineCount: snap.jsonlEventCount,
  };
}

export interface ReconcileResult {
  phase: Phase; liveness: Liveness; progress: ProgressState | null; review: ReviewPacketLike | null;
}

function ensureReviewForTerminal(runDir: string, progress: ProgressState, meta: RunMeta): ReviewPacketLike {
  const existing = readReviewPacket(runDir) as ReviewPacketLike | null;
  if (existing) return existing;
  const message = progress.error || progress.message || `Run ended with status ${progress.status} before review was written.`;
  const packet: ReviewPacketLike = {
    run_id: meta.runId, async: true, status: progress.status === "completed" ? "failed" : progress.status,
    phase: "terminal", outcome: progress.status === "cancelled" ? "cancelled" : "interrupted",
    liveness: "gone", salvaged: true, status_detail: `${progress.status}_without_review`,
    cwd: meta.cwd, git_root: meta.gitRoot || undefined,
    session_id: progress.sessionId || readRunSessionRecord(runDir)?.sessionId,
    process: { exit_code: null, signal: null },
    warnings: [message, "No review packet was produced before exit. Evidence may be incomplete."],
  };
  writeReviewPacket(runDir, packet);
  return packet;
}

function persistSalvagedSession(sessionId: string, runDir: string, meta: RunMeta, hadEarlyRecord: boolean) {
  if (!hadEarlyRecord) writeRunSessionRecord(runDir, sessionId, "replayed");
  upsertSessionRecord(sessionId, meta.runId, {
    workspaceId: meta.workspaceId, mcpHome: meta.mcpHome, cwd: meta.cwd, parentGitRoot: meta.parentGitRoot,
    sandbox: meta.sandbox, model: meta.resolvedModel ?? meta.model ?? null, modelSource: meta.modelSource,
    effort: meta.resolvedEffort ?? meta.effort ?? null, effortSource: meta.effortSource,
  });
}

function salvageAfterConfirmedWriterExit(runDir: string, meta: RunMeta, progress: ProgressState | null): ReviewPacketLike {
  const replayed = replayCodexStdoutLog(runDir);
  const earlySession = readRunSessionRecord(runDir)?.sessionId;
  const sessionId = earlySession || replayed.sessionId || progress?.sessionId || undefined;
  if (sessionId) persistSalvagedSession(sessionId, runDir, meta, Boolean(earlySession));

  let afterTree: string | undefined;
  let gd: ReviewPacketLike["git_diff"] = { is_git_repo: false, changed: false, summary: "Evidence unavailable during salvage" };
  let evidenceSealed = false, evidenceError: string | undefined;

  const evDir = meta.evidenceGitDir || path.join(runDir, "evidence.git");
  if (existsSync(evDir) && existsSync(meta.cwd)) {
    try {
      const ws = meta.workspaceId ? readWorkspaceMeta(meta.workspaceId) : null;
      const excludedTop = ws?.ephemeralTopDirs ?? meta.ephemeralTopDirs ?? [];
      const originTree = meta.originTree ?? ws?.originTree ?? EMPTY_TREE_OID;
      const beforeTree = meta.beforeTree ?? originTree;
      afterTree = captureTreeIntoEvidence(meta.cwd, evDir, `refs/codex-bridge/runs/${meta.runId}/salvage`, listTreePaths(evDir, originTree), excludedTop);
      gd = collectEvidenceDiff(evDir, meta.cwd, beforeTree, afterTree, runDir, meta.maxDiffChars, 0);
      evidenceSealed = true;
    } catch (e: any) { evidenceError = e?.message || String(e); }
  }

  const warnings = [
    replayed.turnCompleted
      ? "Worker exited unexpectedly after Codex emitted turn.completed. Salvaged log facts and disk tree; exit_code is unknown (null)."
      : "Worker exited unexpectedly before finalizing review.json. Salvaged available log facts and disk tree.",
  ];
  if (replayed.trailingIncompleteLine) warnings.push("Trailing incomplete JSONL line at EOF was omitted during crash salvage.");
  if (evidenceError) warnings.push(`Evidence salvage failed: ${evidenceError}`);

  const packet: ReviewPacketLike = {
    run_id: meta.runId, async: true, session_id: sessionId, session_name: meta.sessionName,
    status: "failed", phase: "terminal", outcome: "interrupted", liveness: "gone", salvaged: true,
    status_detail: replayed.turnCompleted ? "worker_crashed_after_turn_completed" : "worker_crashed_salvaged",
    partial_changes: Boolean(gd?.is_git_repo && gd.changed),
    cwd: meta.cwd, git_root: meta.gitRoot || undefined,
    workspace_id: meta.workspaceId, workspace_seq: meta.workspaceSeq, workspace_kind: meta.workspaceKind,
    deps_status: meta.depsStatus, isolation: meta.isolation, worktree_path: meta.worktreePath,
    parent_git_root: meta.parentGitRoot ?? undefined,
    output: replayed.output || undefined, output_source: replayed.output ? "replayed-jsonl" : undefined,
    output_truncated: replayed.outputTruncated, process: { exit_code: null, signal: null },
    reported_usage: replayed.reportedUsage, ...(replayed.reportedUsage ? { token_usage: replayed.reportedUsage } : {}),
    events: replayed.events, commands: replayed.commands,
    origin_tree: meta.originTree ?? undefined, before_tree: meta.beforeTree ?? undefined, after_tree: afterTree,
    evidence: {
      sealed: evidenceSealed, origin_tree: meta.originTree ?? undefined,
      before_tree: meta.beforeTree ?? undefined, after_tree: afterTree,
      ...(evidenceError ? { error: evidenceError } : {}),
    },
    git_diff: gd, warnings,
    model: meta.resolvedModel ?? meta.model ?? null, model_source: meta.modelSource,
    effort: meta.resolvedEffort ?? meta.effort ?? null, effort_source: meta.effortSource,
    codex_version: meta.codexVersion,
  };

  writeReviewPacket(runDir, packet);
  updateProgress(runDir, {
    status: "failed", phase: "terminal", liveness: "gone", sessionId, evidenceSealed,
    message: warnings[0], error: warnings[0],
  });
  forceReleaseLeaseIfGone(meta.workspaceId ? `workspace:${meta.workspaceId}` : (meta.gitRoot || meta.cwd), meta.runId);
  return packet;
}

function isHeartbeatFresh(progress: ProgressState | null, meta: RunMeta | null): boolean {
  const hb = progress?.heartbeatAt || progress?.updatedAt;
  if (hb) {
    const age = Date.now() - Date.parse(hb);
    if (Number.isFinite(age) && age >= 0 && age < HEARTBEAT_STALE_MS) return true;
  }
  if (!progress && meta?.createdAt) {
    const age = Date.now() - Date.parse(meta.createdAt);
    if (Number.isFinite(age) && age >= 0 && age < 5_000) return true;
  }
  return false;
}

function resolveDeadWorkerOutcome(
  runDir: string, meta: RunMeta, progress: ProgressState | null,
  workerLive: Liveness, codexLive: Liveness, hasStarted: boolean,
): ReconcileResult {
  if (workerLive === "alive") return { phase: progress?.phase ?? statusToPhase(progress?.status), liveness: "alive", progress, review: null };
  const inAmbiguousLaunchWindow = !hasStarted && hasLaunchClaim(runDir) && (Date.now() - Date.parse(meta.createdAt) < 10_000);
  if (workerLive === "unknown" || codexLive === "alive" || codexLive === "unknown" || inAmbiguousLaunchWindow) {
    if (!readRunSessionRecord(runDir)) {
      const replayed = replayCodexStdoutLog(runDir);
      if (replayed.sessionId) persistSalvagedSession(replayed.sessionId, runDir, meta, false);
    }
    const nextProgress = progress?.liveness === "unknown" ? progress : updateProgress(runDir, {
      status: progress?.status ?? "running", phase: "running", liveness: "unknown",
      message: "Worker exited while Codex writer may still be active; preserving workspace until writer exits.",
    });
    return { phase: "running", liveness: "unknown", progress: nextProgress, review: null };
  }
  const salvaged = salvageAfterConfirmedWriterExit(runDir, meta, progress);
  return { phase: "terminal", liveness: "gone", progress: readProgress(runDir), review: salvaged };
}

type ReconcileFastResult =
  | { hit: true; result: ReconcileResult }
  | { hit: false; meta: RunMeta; progress: ProgressState | null; workerPid?: number; codexPid?: number; bootId?: string; hasStarted: boolean };

function reconcileFastPath(runDir: string, forceProbe?: boolean): ReconcileFastResult {
  const existingReview = readReviewPacket(runDir) as ReviewPacketLike | null;
  if (existingReview) return { hit: true, result: { phase: "terminal", liveness: "gone", progress: readProgress(runDir), review: existingReview } };
  const progress = readProgress(runDir), meta = readRunMeta(runDir);
  if (progress && isTerminal(progress.status)) {
    return { hit: true, result: { phase: "terminal", liveness: "gone", progress, review: meta ? ensureReviewForTerminal(runDir, progress, meta) : null } };
  }
  if (!meta) return { hit: true, result: { phase: "accepted", liveness: "unknown", progress, review: null } };
  if (!forceProbe && isHeartbeatFresh(progress, meta) && progress?.liveness !== "unknown") {
    return { hit: true, result: { phase: progress?.phase ?? statusToPhase(progress?.status), liveness: "alive", progress, review: null } };
  }
  const started = readStartedRecord(runDir);
  const workerPid = started?.workerPid ?? meta.workerPid, codexPid = started?.codexPid ?? meta.codexPid;
  if (!workerPid && !hasLaunchClaim(runDir)) return { hit: true, result: { phase: "accepted", liveness: "alive", progress, review: null } };
  return { hit: false, meta, progress, workerPid, codexPid, bootId: started?.bootId, hasStarted: Boolean(started) };
}

export function reconcileRunSync(runDir: string, opts?: { forceProbe?: boolean }): ReconcileResult {
  const fast = reconcileFastPath(runDir, opts?.forceProbe);
  if (fast.hit) return fast.result;
  const workerLive = probePidLivenessSync(fast.workerPid, fast.bootId, (c) => commandMatchesWorker(c, fast.meta.runId));
  const codexLive = fast.codexPid ? probePidLivenessSync(fast.codexPid, fast.bootId, (c) => commandMatchesCodex(c, fast.meta.runId)) : "gone";
  return resolveDeadWorkerOutcome(runDir, fast.meta, fast.progress, workerLive, codexLive, fast.hasStarted);
}

export async function reconcileRunAsync(runDir: string, opts?: { forceProbe?: boolean }): Promise<ReconcileResult> {
  const fast = reconcileFastPath(runDir, opts?.forceProbe);
  if (fast.hit) return fast.result;
  const workerLive = await probePidLivenessAsync(fast.workerPid, fast.bootId, (c) => commandMatchesWorker(c, fast.meta.runId));
  const codexLive = fast.codexPid ? await probePidLivenessAsync(fast.codexPid, fast.bootId, (c) => commandMatchesCodex(c, fast.meta.runId)) : "gone";
  return resolveDeadWorkerOutcome(runDir, fast.meta, fast.progress, workerLive, codexLive, fast.hasStarted);
}

export function projectHash(gitRoot: string): string { return createHash("sha256").update(gitRoot).digest("hex").slice(0, 16); }

export function updateProjectPointer(gitRoot: string, runId: string) {
  ensureDir(PROJECTS_DIR);
  writeJsonFast(path.join(PROJECTS_DIR, `${projectHash(gitRoot)}.json`), { gitRoot, runId, updatedAt: new Date().toISOString() });
}

export function getLatestRunForProject(gitRoot: string): { runId: string; runDir: string } | null {
  const data = readJson<{ runId: string }>(path.join(PROJECTS_DIR, `${projectHash(gitRoot)}.json`));
  if (!data?.runId) return null;
  const runDir = getRunDir(data.runId);
  return existsSync(path.join(runDir, "run.json")) ? { runId: data.runId, runDir } : null;
}

export function getLatestRunForSession(sessionId: string): string | undefined {
  const rec = readSessionRecord(sessionId) as (ReturnType<typeof readSessionRecord> & { runId?: string }) | null;
  return rec?.latestRunId || rec?.runId || undefined;
}

export function listRuns(): { runId: string; meta: RunMeta; progress: ProgressState | null }[] {
  ensureDir(RUNS_DIR);
  const result: { runId: string; meta: RunMeta; progress: ProgressState | null }[] = [];
  try {
    for (const name of readdirSync(RUNS_DIR)) {
      if (!RUN_ID_RE.test(name)) continue;
      const runDir = path.join(RUNS_DIR, name), meta = readRunMeta(runDir);
      if (meta) result.push({ runId: name, meta, progress: readProgress(runDir) });
    }
  } catch {}
  return result.sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt));
}

export function cleanOldRuns(maxAgeMs = 7 * 24 * 60 * 60 * 1000): GcSummary {
  lastCleanupAt = Date.now();
  return runRootedGc(maxAgeMs);
}

export interface DurableStateStats {
  totalBytes: number; runsBytes: number; workspacesBytes: number; legacyWtBytes: number; metaBytes: number;
  runCount: number; sessionPointerCount: number; projectPointerCount: number; oldestRun?: string; oldestRunAt?: string;
}

export function durableStateStats(): DurableStateStats {
  let runsBytes = 0, runCount = 0, oldestRunMs = Infinity;
  let oldestRun: string | undefined, oldestRunAt: string | undefined;
  try {
    for (const name of readdirSync(RUNS_DIR)) {
      const runDir = path.join(RUNS_DIR, name);
      runsBytes += dirSizeBytes(runDir);
      if (!RUN_ID_RE.test(name)) continue;
      let st;
      try { st = statSync(runDir); } catch { continue; }
      if (!st.isDirectory()) continue;
      runCount++;
      const meta = readRunMeta(runDir);
      const ts = meta?.createdAt ? Date.parse(meta.createdAt) : st.mtimeMs;
      const effectiveMs = Number.isFinite(ts) ? ts : st.mtimeMs;
      if (effectiveMs < oldestRunMs) {
        oldestRunMs = effectiveMs; oldestRun = name;
        oldestRunAt = meta?.createdAt || new Date(st.mtimeMs).toISOString();
      }
    }
  } catch {}
  const workspacesBytes = existsSync(WORKSPACES_DIR) ? dirSizeBytes(WORKSPACES_DIR) : 0;
  const legacyWtBytes = existsSync(WT_DIR) ? dirSizeBytes(WT_DIR) : 0;
  let metaBytes = 0;
  for (const d of [SESSIONS_DIR, PROJECTS_DIR, APPLIES_DIR, IDEMPOTENCY_DIR, TOMBSTONES_DIR]) {
    if (existsSync(d)) metaBytes += dirSizeBytes(d);
  }
  let sessionPointerCount = 0, projectPointerCount = 0;
  try { sessionPointerCount = readdirSync(SESSIONS_DIR).filter((n) => n.endsWith(".json")).length; } catch {}
  try { projectPointerCount = readdirSync(PROJECTS_DIR).filter((n) => n.endsWith(".json")).length; } catch {}
  return {
    totalBytes: runsBytes + workspacesBytes + legacyWtBytes + metaBytes,
    runsBytes, workspacesBytes, legacyWtBytes, metaBytes, runCount, sessionPointerCount, projectPointerCount, oldestRun, oldestRunAt,
  };
}

interface DirWatchEntry { watcher: FSWatcher; listeners: Set<() => void> }
const sharedDirWatchers = new Map<string, DirWatchEntry>();
export function activeDirWatcherCount(): number { return sharedDirWatchers.size; }

function subscribeRunDir(runDir: string, listener: () => void): { unsub: () => void; watching: boolean } {
  let entry = sharedDirWatchers.get(runDir);
  if (!entry) {
    try {
      const listeners = new Set<() => void>();
      const watcher = watch(runDir, { persistent: false }, (_event, filename) => {
        if (!filename) return;
        const f = String(filename);
        if (f === "review.json" || f.startsWith("review.json.") || f === "progress.json" || f.startsWith("progress.json.")) {
          for (const fn of [...listeners]) { try { fn(); } catch {} }
        }
      });
      watcher.on("error", () => {
        if (sharedDirWatchers.get(runDir)?.watcher === watcher) sharedDirWatchers.delete(runDir);
        try { watcher.close(); } catch {}
      });
      entry = { watcher, listeners };
      sharedDirWatchers.set(runDir, entry);
    } catch { return { unsub: () => {}, watching: false }; }
  }
  entry.listeners.add(listener);
  return {
    watching: true,
    unsub: () => {
      const cur = sharedDirWatchers.get(runDir);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0) { sharedDirWatchers.delete(runDir); try { cur.watcher.close(); } catch {} }
    },
  };
}

export interface WaitProgressUpdate { elapsedSec: number; totalSec: number; message: string }
export interface WaitRunsOptions {
  runIds: string[]; timeoutMs: number; rpcDeadlineMs?: number; waitFor: "terminal" | "progress";
  cursor?: Record<string, number>; wakeOnAttention?: boolean; signal?: AbortSignal;
  onProgress?: (update: WaitProgressUpdate) => void; progressIntervalMs?: number;
}

export async function waitForRuns(opts: WaitRunsOptions): Promise<string[]> {
  const uniqueIds = [...new Set(opts.runIds)];
  const entryMs = Date.now(), deadline = opts.rpcDeadlineMs ?? (entryMs + opts.timeoutMs);
  if (uniqueIds.length === 0 || opts.signal?.aborted) return [];

  const initialSeq: Record<string, number> = {}, initialAttentionRev: Record<string, number> = {};
  for (const rid of uniqueIds) {
    if (!runDirExists(rid)) continue;
    const p = readProgress(getRunDir(rid));
    initialSeq[rid] = opts.cursor?.[rid] ?? p?.seq ?? 0;
    initialAttentionRev[rid] = opts.cursor?.[rid] ?? p?.attention?.revision ?? -1;
  }

  let latestSnapshotMessage = "", latestAggregateSeq = 0;

  const evaluateReady = async (): Promise<string[]> => {
    const ready: string[] = [];
    let activeCount = 0, seqSum = 0, sampleMessage = "";
    for (const rid of uniqueIds) {
      if (!runDirExists(rid)) { ready.push(rid); continue; }
      const rec = await reconcileRunAsync(getRunDir(rid));
      const cursorVal = opts.cursor?.[rid], curRev = rec.progress?.revision ?? rec.progress?.seq ?? 0;
      seqSum += curRev;
      const isTermState = Boolean(rec.review) || rec.liveness === "unknown" || Boolean(rec.progress && isTerminal(rec.progress.status));
      if (isTermState) {
        if (cursorVal !== undefined && curRev <= cursorVal && uniqueIds.length > 1) continue;
        ready.push(rid);
        continue;
      }
      const att = rec.progress?.attention;
      if (opts.wakeOnAttention !== false && att && att.revision > (initialAttentionRev[rid] ?? -1)) { ready.push(rid); continue; }
      if (opts.waitFor === "progress" && rec.progress && rec.progress.seq > (initialSeq[rid] ?? 0)) { ready.push(rid); continue; }
      activeCount++;
      if (!sampleMessage && rec.progress?.message) sampleMessage = rec.progress.message;
    }
    latestAggregateSeq = seqSum;
    latestSnapshotMessage = uniqueIds.length === 1
      ? (sampleMessage || "Running")
      : `${activeCount}/${uniqueIds.length} active${sampleMessage ? ` — ${sampleMessage}` : ""}`;
    return ready;
  };

  const first = await evaluateReady();
  if (first.length > 0 || opts.timeoutMs <= 0 || Date.now() >= deadline || opts.signal?.aborted) return first;

  return new Promise<string[]>((resolve) => {
    const totalSec = Math.max(1, Math.round((deadline - entryMs) / 1000));
    const progressIntervalMs = Math.max(500, opts.progressIntervalMs ?? 15_000);
    let lastProgressEmitMs = Date.now(), lastEmittedSeq = latestAggregateSeq;
    let done = false, checking = false, recheckQueued = false, allWatched = true;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubs: Array<() => void> = [];
    const onAbort = () => finish([]);

    const emitProgressIfDue = () => {
      if (!opts.onProgress || done) return;
      const now = Date.now();
      const seqAdvanced = latestAggregateSeq !== lastEmittedSeq && (now - lastProgressEmitMs >= 500);
      if (!seqAdvanced && now - lastProgressEmitMs < progressIntervalMs) return;
      lastProgressEmitMs = now;
      lastEmittedSeq = latestAggregateSeq;
      const elapsedSec = Math.min(totalSec, Math.max(0, Math.round((now - entryMs) / 1000)));
      try { opts.onProgress({ elapsedSec, totalSec, message: `[${elapsedSec}s/${totalSec}s] ${latestSnapshotMessage}`.slice(0, 240) }); } catch {}
    };

    const finish = (ids: string[]) => {
      if (done) return;
      done = true;
      opts.signal?.removeEventListener("abort", onAbort);
      for (const u of unsubs) u();
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve(ids);
    };

    const scheduleFallback = () => {
      if (done) return;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      const remaining = deadline - Date.now();
      if (remaining <= 0) { finish([]); return; }
      const baseStep = allWatched ? 3000 : 1000;
      const step = opts.onProgress ? Math.min(baseStep, progressIntervalMs) : baseStep;
      fallbackTimer = setTimeout(triggerCheck, Math.min(step, Math.max(50, remaining)));
      fallbackTimer.unref?.();
    };

    const triggerCheck = () => {
      if (done) return;
      if (opts.signal?.aborted) { finish([]); return; }
      if (checking) { recheckQueued = true; return; }
      checking = true;
      evaluateReady().then((ready) => {
        checking = false;
        if (done) return;
        if (ready.length > 0) { finish(ready); return; }
        if (Date.now() >= deadline || opts.signal?.aborted) { finish([]); return; }
        emitProgressIfDue();
        if (recheckQueued) { recheckQueued = false; triggerCheck(); return; }
        scheduleFallback();
      }).catch(() => { checking = false; if (!done) scheduleFallback(); });
    };

    if (opts.signal) {
      if (opts.signal.aborted) { finish([]); return; }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    for (const rid of uniqueIds) {
      if (runDirExists(rid)) {
        const sub = subscribeRunDir(getRunDir(rid), triggerCheck);
        unsubs.push(sub.unsub);
        if (!sub.watching) allWatched = false;
      } else {
        allWatched = false;
      }
    }
    triggerCheck();
  });
}

export async function pollForCompletion(
  runDir: string, timeoutMs: number, _intervalMs = 250,
  opts?: { rpcDeadlineMs?: number; signal?: AbortSignal; onProgress?: (update: WaitProgressUpdate) => void; progressIntervalMs?: number },
): Promise<unknown | null> {
  const existing = readReviewPacket(runDir);
  if (existing) return existing;
  const meta = readRunMeta(runDir);
  if (!meta?.runId) return null;
  await waitForRuns({
    runIds: [meta.runId], timeoutMs, rpcDeadlineMs: opts?.rpcDeadlineMs, waitFor: "terminal",
    wakeOnAttention: false, signal: opts?.signal, onProgress: opts?.onProgress, progressIntervalMs: opts?.progressIntervalMs,
  });
  return (await reconcileRunAsync(runDir)).review;
}
