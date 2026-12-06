import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn, execFileSync } from "child_process";
import { connect as tcpConnect } from "net";
import {
  existsSync, statSync, readFileSync, mkdirSync, openSync, closeSync,
  rmSync, readdirSync, writeFileSync, unlinkSync,
} from "fs";
import { randomUUID } from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import {
  isTerminal, statusToPhase, DEFAULT_IDLE_ATTENTION, DEFAULT_IDLE_TIMEOUT,
  DEFAULT_RECOMMENDED_WAIT_SECONDS, RECENT_RUN_LOOKUP_LIMIT, ACTIVE_SESSION_SCAN_LIMIT,
  type ConfigSource, type DepsMode, type ProgressState, type ReviewPacketLike,
  type RunHandle, type RunHandleStatus, type RunMeta, type WorkspaceMeta,
} from "./types.js";
import {
  BASE_DIR, WT_DIR,
  allocateWorkspaceSeq, checkLeaseConflictSync, claimIdempotency, commandMatchesCodex,
  commandMatchesWorker, listApplyIntents, listWorkspaceMetas, probePidLivenessAsync,
  readRunSessionRecord, readSessionRecord, readStartedRecord, readWorkspaceMeta,
  releaseUnstartedIdempotency, removeShadowMcpHome, requestDigest, updateWorkspaceMeta, workspaceDir,
} from "./state.js";
import {
  CODEX_BINARY, CODEX_BINARY_REALPATH, buildCodexEnv, buildGitEnv, cmdOk,
  createSnapshotWorkspace, killPidTree, normalizeCwd, resolveExecContext,
} from "./evidence.js";
import { executeWorkspaceApply } from "./apply.js";
import {
  cleanOldRuns, createRunDir, durableStateStats, getLatestRunForSession,
  getRunDir, listRuns, pollForCompletion, readProgress, readProgressEventsSince,
  readReviewPacket, readRunMeta, reconcileRunAsync, reconcileRunSync,
  requestCancel, runDirExists, updateProgress as updateProgressFile,
  updateProjectPointer, waitForRuns, writeReviewPacket, writeRunMeta, type WaitProgressUpdate,
} from "./progress.js";
import {
  GrantRejection, ensureDarwinNoBrowserRules, normalizeGrants, probeCodexCapabilities, resolveMcpHome,
} from "./grants.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_EXT = path.extname(__filename);
const WORKER_SCRIPT = path.join(__dirname, `worker${WORKER_EXT}`);

const PKG_VERSION: string = (() => {
  try { return JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version; }
  catch { return "0.0.0"; }
})();

const DEFAULT_WAIT_BUDGET = 60;
const MAX_SCHEMA_WAIT_SECONDS = 3600;
const EXPLICIT_MAX_WAIT_SECONDS: number | null = (() => {
  const raw = process.env.CODEX_BRIDGE_MAX_WAIT_SECONDS?.trim().toLowerCase();
  if (!raw || raw === "0" || raw === "unlimited" || raw === "none") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 10 && n <= MAX_SCHEMA_WAIT_SECONDS ? Math.floor(n) : null;
})();
const MAX_CLIENT_WAIT_SECONDS = EXPLICIT_MAX_WAIT_SECONDS ?? MAX_SCHEMA_WAIT_SECONDS;

const RECOMMENDED_WAIT_SECONDS: number = (() => {
  const n = Number(process.env.CODEX_BRIDGE_RECOMMENDED_WAIT_SECONDS);
  const base = Number.isFinite(n) && n >= 10 && n <= MAX_SCHEMA_WAIT_SECONDS ? Math.floor(n) : DEFAULT_RECOMMENDED_WAIT_SECONDS;
  return Math.min(base, MAX_CLIENT_WAIT_SECONDS);
})();

const PROGRESS_INTERVAL_MS = (() => {
  const n = Number(process.env.CODEX_BRIDGE_PROGRESS_INTERVAL_MS);
  return Number.isFinite(n) && n >= 500 && n <= 60_000 ? Math.floor(n) : 15_000;
})();

const CONFIGURED_DEFAULT_IDLE_TIMEOUT: number | null = (() => {
  const raw = process.env.CODEX_BRIDGE_DEFAULT_IDLE_TIMEOUT;
  if (raw === undefined || raw === "") return DEFAULT_IDLE_TIMEOUT;
  const n = Number(raw);
  return (!Number.isFinite(n) || n <= 0) ? null : Math.min(7200, Math.max(10, Math.floor(n)));
})();

const CONFIGURED_DEFAULT_IDLE_ATTENTION: number | null = (() => {
  const raw = process.env.CODEX_BRIDGE_DEFAULT_IDLE_ATTENTION;
  if (raw === undefined || raw === "") return DEFAULT_IDLE_ATTENTION;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_IDLE_ATTENTION;
  return n === 0 ? null : Math.min(7200, Math.max(10, Math.floor(n)));
})();

interface ToolExtraLike {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: { method: "notifications/progress"; params: { progressToken: string | number; progress: number; total?: number; message?: string } }) => Promise<void>;
}

function makeWaitContext(extra?: ToolExtraLike) {
  const progressToken = extra?._meta?.progressToken, sendNotification = extra?.sendNotification;
  const onProgress = progressToken !== undefined && typeof sendNotification === "function"
    ? (u: WaitProgressUpdate) => {
        void sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: u.elapsedSec, total: u.totalSec, message: u.message },
        }).catch(() => {});
      }
    : undefined;
  return { signal: extra?.signal, onProgress, progressIntervalMs: PROGRESS_INTERVAL_MS };
}

function clampWaitSeconds(requested: number): number { return Math.max(0, Math.min(requested, MAX_CLIENT_WAIT_SECONDS)); }
function resolveWallTimeout(requested?: number | null): number | null { return (!requested) ? null : requested; }
function resolveInheritedBudget(requested: number | null | undefined, inherited: number | null | undefined, fallback: number | null): number | null {
  if (requested !== undefined) return requested === null || requested === 0 ? null : requested;
  if (inherited !== undefined) return inherited === null || inherited === 0 ? null : inherited;
  return fallback;
}

function cleanupFailedRunSetup(runDir: string, wsId?: string) {
  if (wsId) { try { rmSync(workspaceDir(wsId), { recursive: true, force: true }); } catch {} }
  try { rmSync(runDir, { recursive: true, force: true }); } catch {}
}

function isBridgeHomeWritable(): boolean {
  try {
    mkdirSync(BASE_DIR, { recursive: true, mode: 0o700 });
    const probe = path.join(BASE_DIR, `.doctor-write-probe.${process.pid}.${Date.now()}`);
    writeFileSync(probe, "ok\n", { mode: 0o600 });
    unlinkSync(probe);
    return true;
  } catch { return false; }
}

function countWorkspacesBreakdown(): { activeWorkspaces: number; legacyWorktrees: number } {
  const activeWorkspaces = listWorkspaceMetas().filter((ws) => !ws.cleanedAt && existsSync(ws.srcDir)).length;
  let legacyWorktrees = 0;
  try {
    if (existsSync(WT_DIR)) legacyWorktrees = readdirSync(WT_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
  } catch {}
  return { activeWorkspaces, legacyWorktrees };
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<{ reachable: boolean; latencyMs: number; error?: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now(), sock = tcpConnect({ host, port, timeout: timeoutMs });
    sock.on("connect", () => { sock.destroy(); resolve({ reachable: true, latencyMs: Date.now() - t0 }); });
    sock.on("timeout", () => { sock.destroy(); resolve({ reachable: false, latencyMs: Date.now() - t0, error: "timeout" }); });
    sock.on("error", (e: Error) => { sock.destroy(); resolve({ reachable: false, latencyMs: Date.now() - t0, error: e.message }); });
  });
}

function readCodexConfigKey(key: string): string | null {
  try {
    const home = process.env.CODEX_HOME || path.join(process.env.HOME ?? "", ".codex");
    const m = readFileSync(path.join(home, "config.toml"), "utf8").match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m"));
    return m ? m[1] : null;
  } catch { return null; }
}

let cachedCodexVersion: string | undefined;
function resolveCodexRunConfig(model?: string, effort?: string, opts?: { modelInherited?: boolean; effortInherited?: boolean }) {
  const cfgModel = readCodexConfigKey("model"), cfgEffort = readCodexConfigKey("model_reasoning_effort");
  if (cachedCodexVersion === undefined) {
    const v = cmdOk(CODEX_BINARY, ["--version"], { env: buildCodexEnv(), timeout: 10_000 });
    cachedCodexVersion = v.ok ? v.output : undefined;
  }
  const modelSource: ConfigSource = model ? (opts?.modelInherited ? "session" : "flag") : cfgModel ? "config" : "unknown";
  const effortSource: ConfigSource = effort ? (opts?.effortInherited ? "session" : "flag") : cfgEffort ? "config" : "unknown";
  return { resolvedModel: model ?? cfgModel, modelSource, resolvedEffort: effort ?? cfgEffort, effortSource, codexVersion: cachedCodexVersion };
}

function toolJson(value: unknown) { return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] }; }
function toolError(message: string, details?: unknown) {
  return { isError: true as const, content: [{ type: "text" as const, text: JSON.stringify({ error: message, details }, null, 2) }] };
}

// ── Disk-Authoritative Session Lookup (Zero Split-Brain Memory Cache) ─
interface DurableSessionView { latestRunId: string; sessionId?: string; name: string; cwd: string; sandbox: string }

function sessionViewFromRun(runId: string): DurableSessionView | undefined {
  const rd = getRunDir(runId), meta = readRunMeta(rd);
  if (!meta) return undefined;
  const review = readReviewPacket(rd) as ReviewPacketLike | null;
  if (review?.resume_attached === false) return undefined;
  const progress = readProgress(rd);
  const sessionId = review?.session_id || readRunSessionRecord(rd)?.sessionId || progress?.sessionId;
  return { latestRunId: runId, sessionId, name: meta.sessionName, cwd: meta.cwd, sandbox: meta.sandbox };
}

function lookupDurableSession(id: string): DurableSessionView | undefined {
  if (runDirExists(id)) return sessionViewFromRun(id);
  const ptr = getLatestRunForSession(id);
  if (ptr && runDirExists(ptr)) {
    const v = sessionViewFromRun(ptr);
    if (v) return v;
  }
  for (const r of listRuns().slice(0, RECENT_RUN_LOOKUP_LIMIT)) {
    const rd = getRunDir(r.runId), rev = readReviewPacket(rd) as ReviewPacketLike | null;
    if (readRunSessionRecord(rd)?.sessionId === id || r.progress?.sessionId === id || rev?.session_id === id) {
      return sessionViewFromRun(r.runId);
    }
  }
  return undefined;
}

async function findActiveRunForSession(sessionId: string): Promise<{ runId: string; status: string; liveness: string } | undefined> {
  const checked = new Set<string>();
  const checkOne = async (rid: string) => {
    if (checked.has(rid) || !runDirExists(rid)) return undefined;
    checked.add(rid);
    const rec = await reconcileRunAsync(getRunDir(rid), { forceProbe: true });
    if (rec.liveness === "unknown") return { runId: rid, status: "unknown", liveness: "unknown" };
    const status = rec.review?.status || rec.progress?.status;
    return !isTerminal(status) ? { runId: rid, status: status || "running", liveness: rec.liveness } : undefined;
  };
  const ptr = getLatestRunForSession(sessionId);
  if (ptr) { const hit = await checkOne(ptr); if (hit) return hit; }
  for (const r of listRuns().slice(0, ACTIVE_SESSION_SCAN_LIMIT)) {
    if (checked.has(r.runId)) continue;
    const rd = getRunDir(r.runId), review = readReviewPacket(rd) as ReviewPacketLike | null;
    const earlySid = readRunSessionRecord(rd)?.sessionId;
    if (r.meta.resumeSessionId === sessionId || earlySid === sessionId || r.progress?.sessionId === sessionId || review?.session_id === sessionId) {
      const hit = await checkOne(r.runId);
      if (hit) return hit;
    }
  }
  return undefined;
}

// ── Worker Launch & Shared Admission ─────────────────────────────
function resolveTsx(): string {
  const localTsx = path.resolve(__dirname, "..", "node_modules", ".bin", "tsx");
  if (existsSync(localTsx)) return localTsx;
  try { execFileSync("which", ["tsx"], { stdio: "ignore" }); return "tsx"; } catch {}
  throw new Error("tsx not found. Run pnpm install.");
}

function startWorker(runDir: string, meta: RunMeta): { ok: true; workerPid: number } | { ok: false; error: string } {
  const command = WORKER_EXT === ".ts" ? resolveTsx() : process.execPath;
  let outFd: number | "ignore" = "ignore";
  try { outFd = openSync(path.join(runDir, "worker.log"), "a", 0o600); } catch {}
  const child = spawn(command, [WORKER_SCRIPT, runDir], { stdio: ["ignore", outFd, outFd], detached: true, env: process.env });
  if (outFd !== "ignore") { try { closeSync(outFd); } catch {} }
  child.unref();
  if (!child.pid) {
    updateProgressFile(runDir, { status: "failed", phase: "terminal", liveness: "gone", message: "Failed to spawn worker process", error: "spawn returned no PID" });
    writeReviewPacket(runDir, {
      run_id: meta.runId, async: false, status: "failed", phase: "terminal", outcome: "failed", liveness: "gone",
      status_detail: "worker_spawn_failed", error: "Failed to spawn worker process", cwd: meta.cwd, git_root: meta.gitRoot || undefined,
    });
    return { ok: false, error: "Failed to spawn worker process" };
  }
  writeRunMeta(runDir, { ...meta, workerPid: child.pid });
  return { ok: true, workerPid: child.pid };
}

function runHandleStatus(progress: ProgressState | null): RunHandleStatus {
  if (progress?.liveness === "unknown") return "unknown";
  return (progress?.status === "failed" || progress?.status === "timeout" || progress?.status === "cancelled") ? progress.status : "running";
}

const INITIAL_PROGRESS: ProgressState = {
  status: "starting", phase: "accepted", liveness: "alive", message: "Worker starting",
  updatedAt: new Date().toISOString(), seq: 0, revision: 0,
};

function buildRunHandle(runId: string, meta: RunMeta, progress: ProgressState | null): RunHandle {
  return {
    run_id: runId, async: true, status: runHandleStatus(progress),
    phase: progress?.phase ?? statusToPhase(progress?.status), liveness: progress?.liveness ?? "alive",
    session_id: progress?.sessionId || readRunSessionRecord(getRunDir(runId))?.sessionId,
    workspace_id: meta.workspaceId, cwd: meta.cwd, git_root: meta.gitRoot || undefined, worktree_path: meta.worktreePath,
    ...(meta.parentDirtyAtCreate !== undefined ? { parent_dirty_at_create: meta.parentDirtyAtCreate } : {}),
    ...(meta.depsStatus ? { deps_status: meta.depsStatus } : {}),
    progress: progress || INITIAL_PROGRESS, poll_with: `codex_sessions get --run_id ${runId}`,
  };
}

async function admitIdempotentRun(
  namespace: "exec" | "resume", key: string | undefined, digestPayload: unknown,
  candidateRunId: string, returnView: "full" | "summary",
): Promise<ReturnType<typeof toolJson> | ReturnType<typeof toolError> | null> {
  if (!key) return null;
  const claim = claimIdempotency(namespace, key, requestDigest(digestPayload), { runId: candidateRunId });
  if (claim.kind === "tombstone") {
    return toolError("Idempotency key was already executed and recycled; supply a fresh idempotency_key for a new run.", {
      code: "idempotency_tombstone", idempotency_key: key, prior_run_id: claim.record.runId,
    });
  }
  if (claim.kind === "conflict") {
    return toolError(`Idempotency key already used with different ${namespace} parameters.`, {
      code: "idempotency_conflict", idempotency_key: key, existing_run_id: claim.record.runId,
    });
  }
  if (claim.kind === "existing" && claim.record.runId) {
    const existingRunId = claim.record.runId;
    if (!runDirExists(existingRunId)) {
      return toolError("Idempotent run record exists but run directory is missing.", {
        code: "idempotency_missing_run", idempotency_key: key, existing_run_id: existingRunId,
      });
    }
    const rd = getRunDir(existingRunId), rec = await reconcileRunAsync(rd);
    if (rec.review) {
      const viewOut = returnView === "summary" ? compactReviewSummary(existingRunId, rec.review, 20000) : rec.review;
      return toolJson({ ...(viewOut as Record<string, unknown>), idempotent_replay: true });
    }
    return toolJson({ ...buildRunHandle(existingRunId, readRunMeta(rd)!, rec.progress), idempotent_replay: true });
  }
  return null;
}

async function launchAndAwaitRun(
  runDir: string, meta: RunMeta, pointerGitRoot: string | null,
  executionMode: "auto" | "sync" | "async", waitBudgetSeconds: number,
  returnView: "full" | "summary", rpcEntryMs: number, extra?: ToolExtraLike,
) {
  const w = startWorker(runDir, meta);
  if (!w.ok) return toolError(w.error, { run_id: meta.runId });
  if (pointerGitRoot) updateProjectPointer(pointerGitRoot, meta.runId);
  if (executionMode === "async") return toolJson(buildRunHandle(meta.runId, meta, readProgress(runDir)));

  const waitSec = clampWaitSeconds(executionMode === "sync" ? MAX_SCHEMA_WAIT_SECONDS : waitBudgetSeconds);
  const rpcDeadlineMs = rpcEntryMs + waitSec * 1000;
  const packet = await pollForCompletion(runDir, Math.max(0, rpcDeadlineMs - Date.now()), 250, { ...makeWaitContext(extra), rpcDeadlineMs });
  if (packet) {
    const p = packet as ReviewPacketLike;
    return toolJson(returnView === "summary" ? compactReviewSummary(meta.runId, p, 20000) : p);
  }
  const rec = await reconcileRunAsync(runDir);
  if (rec.review) return toolJson(returnView === "summary" ? compactReviewSummary(meta.runId, rec.review, 20000) : rec.review);
  return toolJson(buildRunHandle(meta.runId, meta, rec.progress));
}

// ── Project Brief & Prompt Assembly ──────────────────────────────
function buildProjectBrief(cwd: string, gitRoot: string | null, isIsolated = false, depsStatus?: RunMeta["depsStatus"]): string | null {
  const root = gitRoot || cwd;
  const parts: string[] = [`- Git root: ${root}`];
  if (existsSync(path.join(root, "pnpm-lock.yaml"))) parts.push("- Package manager: pnpm");
  else if (existsSync(path.join(root, "yarn.lock"))) parts.push("- Package manager: yarn");
  else if (existsSync(path.join(root, "bun.lockb"))) parts.push("- Package manager: bun");
  else if (existsSync(path.join(root, "package-lock.json"))) parts.push("- Package manager: npm");

  const dirs = ["src", "app", "lib", "tests", "test", "packages"].filter((d) => {
    try { return statSync(path.join(root, d)).isDirectory(); } catch { return false; }
  }).map((d) => `${d}/`);
  if (dirs.length) parts.push(`- Main dirs: ${dirs.join(", ")}`);

  if (existsSync(path.join(root, "tsconfig.json"))) parts.push("- Tech: TypeScript");
  else if (existsSync(path.join(root, "pyproject.toml")) || existsSync(path.join(root, "setup.py"))) parts.push("- Tech: Python");
  else if (existsSync(path.join(root, "go.mod"))) parts.push("- Tech: Go");
  else if (existsSync(path.join(root, "Cargo.toml"))) parts.push("- Tech: Rust");

  if (isIsolated) {
    parts.push(depsStatus === "linked_node_modules"
      ? "- Isolated snapshot repository: external node_modules is pre-mounted with local writable .vite/.cache; do not modify the parent checkout"
      : "- Isolated snapshot repository: gitignored dependencies (e.g. node_modules/.venv) are not copied by default; do not install packages into or modify the parent checkout");
  }
  parts.push(
    "- Avoid: full filesystem scans, node_modules inspection",
    "- Do not start dev servers or network listeners unless explicitly requested",
    "- Do not read .agents/skills or unrelated agent instruction packs",
    "- Prefer build/lint/test commands over interactive dev servers",
  );
  return parts.length <= 2 ? null : `Project context:\n${parts.join("\n")}\n---\n`;
}

function buildDarwinSandboxConstraint(sandbox: string): string | null {
  if (process.platform !== "darwin" || sandbox === "danger-full-access") return null;
  return [
    "macOS sandbox capability boundary (enforced by codex-bridge):",
    "- This worker does NOT provide macOS browser execution or live screenshot capability (Seatbelt blocks HIServices/LaunchServices; launching .app browsers aborts with SIGABRT 134 and triggers desktop crash dialogs).",
    "- Complete code changes, builds, and non-browser tests normally.",
    "- When real visual/browser verification is needed, report HOST_VISUAL_QA_REQUIRED with the target URLs, viewports, and checklist so the parent/host runs it outside the sandbox.",
    "- Browser execution denials are non-retryable: NEVER retry with alternate flags (--headless=new, --no-sandbox, --disable-gpu), alternate runtimes (Node/Python child_process spawn), or by downloading/installing browsers.",
  ].join("\n");
}

function composeFinalTask(params: {
  task: string; projectBrief: boolean; cwd: string; briefGitRoot: string | null;
  isIsolated: boolean; depsStatus?: RunMeta["depsStatus"]; sandbox: string;
  isolatedSrcDir?: string; parentGitRoot?: string; acceptance?: string; nonGoals?: string;
}): string {
  let out = params.task;
  if (params.projectBrief) {
    const brief = buildProjectBrief(params.cwd, params.briefGitRoot, params.isIsolated, params.depsStatus);
    if (brief) out = brief + out;
  }
  if (params.acceptance) out += `\n\nAcceptance criteria (verify before finishing):\n${params.acceptance}`;
  if (params.nonGoals) out += `\n\nNon-goals (do NOT do these):\n${params.nonGoals}`;
  if (params.isIsolated && params.isolatedSrcDir && params.parentGitRoot) {
    out += params.sandbox === "read-only"
      ? `\n\nConstraints: you are inspecting an isolated read-only snapshot at ${params.isolatedSrcDir} (parent checkout: ${params.parentGitRoot}). Do not attempt writes.`
      : `\n\nConstraints: your ONLY writable directory is ${params.isolatedSrcDir}. The checkout at ${params.parentGitRoot} is read-only context — do not create, modify, or delete files there or anywhere outside your isolated workspace. Do not push.`;
  }
  const darwinConstraint = buildDarwinSandboxConstraint(params.sandbox);
  if (darwinConstraint) out += `\n\n${darwinConstraint}`;
  return out;
}

// ── View Rendering ───────────────────────────────────────────────
function tailText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return value.length <= maxChars ? value : `...[truncated; showing tail]...\n${value.slice(-maxChars)}`;
}

const STALL_THRESHOLD_MS = 5 * 60 * 1000;
const SUMMARY_FILE_LIMIT = 40;
const SUMMARY_LIST_LIMIT = 20;

function statusView(runId: string, progress: ProgressState | null, review: ReviewPacketLike | null, meta: RunMeta | null, progressEvents: ProgressState[] = []) {
  const active = !review && Boolean(progress && !isTerminal(progress.status));
  const liveness = review ? "gone" : (progress?.liveness ?? "alive");
  const phase = review ? "terminal" : (progress?.phase ?? statusToPhase(progress?.status));
  const activityAt = progress?.lastActivityAt || progress?.updatedAt;
  const secondsSinceActivity = active && activityAt ? Math.max(0, Math.round((Date.now() - new Date(activityAt).getTime()) / 1000)) : undefined;
  const stale = active && (progress?.attention?.code === "idle_silence" || (secondsSinceActivity !== undefined && secondsSinceActivity * 1000 > STALL_THRESHOLD_MS));
  const earlySid = runDirExists(runId) ? readRunSessionRecord(getRunDir(runId))?.sessionId : undefined;
  return {
    run_id: runId, revision: progress?.revision ?? progress?.seq ?? 0, async: review?.async ?? true,
    status: review?.status || (liveness === "unknown" ? "unknown" : (progress?.status || "unknown")),
    phase, outcome: review?.outcome, liveness, salvaged: review?.salvaged,
    status_detail: review?.status_detail, failure_hint: review?.failure_hint, review_ready: Boolean(review),
    session_id: review?.session_id || earlySid || progress?.sessionId,
    workspace_id: meta?.workspaceId, workspace_kind: meta?.workspaceKind, deps_status: meta?.depsStatus,
    observed_active_ms: review?.observed_active_ms ?? progress?.observedActiveMs,
    idle_active_ms: active ? progress?.idleActiveMs : undefined,
    observer_gaps: review?.observer_gaps ?? progress?.observerGaps,
    commands: review?.commands ?? progress?.commands,
    reported_usage: review?.reported_usage !== undefined ? review.reported_usage : (progress?.reportedUsage ?? null),
    attention: review?.attention ?? progress?.attention ?? null,
    evidence: review?.evidence ?? { sealed: Boolean(progress?.evidenceSealed) },
    progress: progress ? { status: progress.status, message: progress.message, updatedAt: progress.updatedAt, seq: progress.seq, revision: progress.revision, elapsedMs: progress.elapsedMs } : undefined,
    ...(progressEvents.length > 0 && { progress_events: progressEvents.map((e) => ({ seq: e.seq, status: e.status, message: e.message, elapsedMs: e.elapsedMs })) }),
    seconds_since_last_activity: secondsSinceActivity, stale,
    ...(stale && { stale_warning: "No Codex activity recently. Decide whether to keep waiting or stop this run." }),
    cwd: meta?.cwd, git_root: meta?.gitRoot || undefined, worktree_path: meta?.worktreePath,
    isolation: meta?.isolation, parent_dirty_at_create: meta?.parentDirtyAtCreate, sandbox: meta?.sandbox,
    timeout: meta?.timeout ?? null, idle_timeout: meta?.idleTimeout ?? null, idle_attention_seconds: meta?.idleAttentionSeconds ?? null,
    model: meta?.resolvedModel ?? meta?.model ?? null, model_source: meta?.modelSource,
    effort: meta?.resolvedEffort ?? meta?.effort ?? null, effort_source: meta?.effortSource, codex_version: meta?.codexVersion,
    suggested_action: review ? "read_summary" : liveness === "unknown" ? "writer_liveness_unknown_wait_or_stop"
      : progress?.attention ? "inspect_attention_and_decide" : stale ? "ask_user_whether_to_continue_or_stop" : "continue_polling",
    next_poll_after_seconds: review ? undefined : Math.min(stale ? 60 : RECOMMENDED_WAIT_SECONDS, MAX_CLIENT_WAIT_SECONDS),
  };
}

function compactInFlightBatchItem(runId: string, progress: ProgressState | null, meta: RunMeta | null) {
  const liveness = progress?.liveness ?? "alive";
  const earlySid = runDirExists(runId) ? readRunSessionRecord(getRunDir(runId))?.sessionId : undefined;
  return {
    run_id: runId, review_ready: false, revision: progress?.revision ?? progress?.seq ?? 0,
    status: liveness === "unknown" ? "unknown" : (progress?.status || "running"),
    phase: progress?.phase ?? statusToPhase(progress?.status), liveness,
    session_id: earlySid || progress?.sessionId,
    observed_active_ms: progress?.observedActiveMs, idle_active_ms: progress?.idleActiveMs,
    commands: progress?.commands, reported_usage: progress?.reportedUsage ?? null,
    attention: progress?.attention ?? null, message: progress?.message ?? "Running",
    model: meta?.resolvedModel ?? meta?.model ?? null,
  };
}

function capList<T>(items: T[] | undefined, limit: number) {
  const arr = items ?? [];
  return { items: arr.slice(0, limit), total: arr.length, truncated: arr.length > limit };
}

function compactFiles(files: Array<{ path: string; status?: string; from?: string }> | undefined) {
  const arr = files ?? [], byStatus: Record<string, number> = {};
  for (const f of arr) { const k = f.status || "?"; byStatus[k] = (byStatus[k] || 0) + 1; }
  return { total: arr.length, by_status: byStatus, items: arr.slice(0, SUMMARY_FILE_LIMIT), truncated: arr.length > SUMMARY_FILE_LIMIT };
}

function nextActionForReview(review: ReviewPacketLike): string {
  if (review.partial_changes) return "inspect_diff_before_retry_or_revert";
  if (review.status !== "completed") return "inspect_summary_then_decide_resume_or_restart";
  if (review.git_diff?.risk_flags?.length) return "inspect_diff";
  if (review.warnings?.length) return "read_warnings_then_decide";
  if (review.git_diff?.diff_truncated) return "request_diff_view_if_needed";
  return "review_summary_may_be_enough";
}

function compactReviewSummary(runId: string, review: ReviewPacketLike, maxChars: number) {
  const gd = review.git_diff;
  const gdCompact = gd && gd.is_git_repo ? {
    changed: gd.changed, summary: gd.summary,
    files: compactFiles(gd.files as Array<{ path: string; status?: string; from?: string }>),
    diff_truncated: gd.diff_truncated, diff_preview_mode: gd.diff_preview_mode,
    full_diff_bytes: gd.full_diff_bytes, preexisting_dirty_files: gd.preexisting_dirty_files,
    risk_flags: capList(gd.risk_flags, SUMMARY_LIST_LIMIT),
    sensitive_diff_omitted: capList(gd.sensitive_diff_omitted, SUMMARY_LIST_LIMIT),
    diff_path: gd.diff_path,
  } : gd;
  return {
    run_id: runId, async: true, review_ready: true,
    status: review.status, phase: review.phase ?? "terminal", outcome: review.outcome, liveness: review.liveness ?? "gone",
    salvaged: review.salvaged, status_detail: review.status_detail, failure_hint: review.failure_hint, partial_changes: review.partial_changes,
    session_id: review.session_id, session_name: review.session_name,
    workspace_id: review.workspace_id, workspace_seq: review.workspace_seq, workspace_kind: review.workspace_kind,
    ...(review.deps_status ? { deps_status: review.deps_status } : {}),
    duration_ms: review.duration_ms, observed_active_ms: review.observed_active_ms, observer_gaps: review.observer_gaps,
    timeout: review.timeout ?? null, idle_timeout: review.idle_timeout ?? null, idle_attention_seconds: review.idle_attention_seconds ?? null,
    isolation: review.isolation, worktree_path: review.worktree_path, parent_git_root: review.parent_git_root, parent_dirty_at_create: review.parent_dirty_at_create,
    ...(review.worktree_escape ? { worktree_escape: review.worktree_escape } : {}),
    ...(review.concurrent_parent_changes ? { concurrent_parent_changes: review.concurrent_parent_changes } : {}),
    model: review.model, model_source: review.model_source, effort: review.effort, effort_source: review.effort_source, codex_version: review.codex_version,
    reported_usage: review.reported_usage ?? review.token_usage ?? null,
    ...(review.token_usage ? { token_usage: review.token_usage } : {}),
    ...(review.events?.recovered_errors?.length ? { recovered_errors: review.events.recovered_errors } : {}),
    commands: review.commands, attention: review.attention ?? null, evidence: review.evidence,
    origin_tree: review.origin_tree, before_tree: review.before_tree, after_tree: review.after_tree,
    ...(review.prepare ? { prepare: review.prepare } : {}),
    git_diff: gdCompact, fs_sentinel: review.fs_sentinel, warnings: capList(review.warnings, SUMMARY_LIST_LIMIT),
    output_tail: tailText(review.output, Math.min(maxChars, 2000)), output_source: review.output_source,
    process: review.process, next_action: nextActionForReview(review),
  };
}

function renderRunView(rid: string, view: "status" | "summary" | "review" | "diff" | "output", maxChars: number, sinceSeq?: number) {
  const runDir = getRunDir(rid), meta = readRunMeta(runDir), progress = readProgress(runDir);
  const review = readReviewPacket(runDir) as ReviewPacketLike | null;
  if (view === "status" || !review) {
    const progressEvents = sinceSeq !== undefined ? readProgressEventsSince(runDir, sinceSeq, 20, "after") : readProgressEventsSince(runDir, 0, 3, "recent");
    const base = statusView(rid, progress, review, meta, progressEvents);
    return view === "status" ? base : { ...base, message: `Run still in progress; retry action='get' with wait_seconds=${RECOMMENDED_WAIT_SECONDS} to wait for completion.` };
  }
  if (view === "summary") return compactReviewSummary(rid, review, maxChars);
  if (view === "review") {
    const gd = review.git_diff;
    return {
      ...review, output: tailText(review.output, maxChars), stderr: tailText(review.stderr, Math.min(maxChars, 20000)),
      git_diff: gd && gd.is_git_repo && gd.diff_preview ? { ...gd, diff_preview: tailText(gd.diff_preview, maxChars) } : gd,
    };
  }
  if (view === "diff") {
    const gd = review.git_diff;
    if (!gd || !gd.is_git_repo) return { run_id: rid, status: review.status, git_diff: gd };
    return {
      run_id: rid, status: review.status, changed: gd.changed, summary: gd.summary,
      files: compactFiles(gd.files as Array<{ path: string; status?: string; from?: string }>),
      risk_flags: gd.risk_flags, sensitive_diff_omitted: gd.sensitive_diff_omitted,
      diff_preview: tailText(gd.diff_preview, maxChars), diff_truncated: gd.diff_truncated,
      diff_path: gd.diff_path, full_diff_bytes: gd.full_diff_bytes,
      origin_tree: review.origin_tree, before_tree: review.before_tree, after_tree: review.after_tree,
    };
  }
  return {
    run_id: rid, status: review.status, output: tailText(review.output, maxChars),
    output_source: review.output_source, output_truncated: review.output_truncated,
    stderr: tailText(review.stderr, Math.min(maxChars, 20000)), stderr_truncated: review.stderr_truncated,
  };
}

// ── MCP Server ───────────────────────────────────────────────────
const SERVER_INSTRUCTIONS = [
  `codex-bridge v${PKG_VERSION} is a run-scoped MCP execution & evidence kernel for OpenAI Codex CLI.`,
  "",
  "Recommended workflow:",
  "1. Isolated execution: prefer isolation='worktree' for write tasks and concurrent read-only audits (creates an isolated point-in-time snapshot repository + self-contained out-of-band evidence.git with raw-byte stat cache, and pre-mounts external single-package node_modules automatically). Pass base='working_tree' to freeze uncommitted parent edits as origin; default base='HEAD'. Harvest changes via codex_sessions(action='apply', run_id=..., dry_run=true|false, cleanup=true) — uses private-store 3-way merge-tree and COMMITTED receipt-projected frontiers without touching parent .git/index.",
  `2. Long-polling & parallel orchestration: runs have NO default wall-clock or idle auto-kill (default raises a 1-shot attention after 900s observed silence). Launch with execution_mode='async' and wait in ${RECOMMENDED_WAIT_SECONDS}s long-poll slices via codex_sessions(action='get', run_id=..., view='summary', wait_seconds=${RECOMMENDED_WAIT_SECONDS}) — wakes in <5ms via fs.watch when ready, streams MCP notifications/progress keepalives, and stays safely below MCP host RPC deadlines. For parallel workers, pass run_ids=[...] + idempotent cursor={...} for native wait-any orchestration.`,
  "3. Idempotency & crash recovery: pass idempotency_key on codex_exec/codex_resume/apply for linearizable at-most-once admission. If a worker dies unexpectedly, reconcile streams full direct-FD JSONL logs and seals disk evidence once the writer exits (or reports liveness='unknown' while preserving the workspace).",
  "4. Multi-turn sessions: use codex_resume with session_id (inherits snapshot workspace, evidence.git, resolved model & effort, budgets, and shadow CODEX_HOME). Start an unrelated task with codex_exec.",
  "5. Always provide self-contained task specs (Codex has no prior chat context); include acceptance, non_goals, and optional model-free prepare={command,args} for monorepo or Python venv setup.",
  "6. macOS browser/screenshot boundary: sandboxed macOS workers do NOT provide GUI browser execution. If a worker reports HOST_VISUAL_QA_REQUIRED or raises sandbox_gui_crash, run visual QA on the host instead of retrying inside the sandbox.",
].join("\n");

const server = new McpServer({ name: "codex-bridge", version: PKG_VERSION }, { instructions: SERVER_INSTRUCTIONS });
const SB = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const EM = z.enum(["auto", "sync", "async"]);
const RV = z.enum(["full", "summary"]);
const DEPS = z.enum(["auto", "none"]);
const PrepareSchema = z.object({
  command: z.string().min(1).describe("Executable to run inside the workspace before invoking Codex (model-free)."),
  args: z.array(z.string()).optional().describe("Arguments passed to prepare.command."),
  timeout_seconds: z.number().int().min(5).max(3600).optional().describe("Timeout in seconds for prepare (default 120)."),
}).optional();

server.tool("codex_exec", "Start a Codex run with isolated snapshot repository + self-contained out-of-band evidence.git, idempotency_key admission, sleep-immune attention/budgets, and optional model-free prepare. Use execution_mode='async' for multi-file/test work, and return_view='summary' for compact sync responses.", {
  task: z.string().min(1).describe("Self-contained task specification (Codex has no prior conversation context)."),
  cwd: z.string().describe("Absolute path to the target project/repository directory."),
  model: z.string().optional().describe("Optional Codex model override (defaults to user's Codex config)."),
  sandbox: SB.optional().default("workspace-write").describe("Codex sandbox mode: read-only, workspace-write (default), or danger-full-access."),
  timeout: z.number().int().min(0).max(86400).optional().describe("Optional hard wall-clock timeout in seconds (includes host sleep). Omit or 0 for unlimited."),
  idle_timeout: z.number().int().min(0).max(7200).optional().describe("Optional explicit idle auto-kill budget in seconds of observed active time (default null = attention-only, never auto-kills)."),
  idle_attention_seconds: z.number().int().min(0).max(7200).optional().describe("Seconds of observed active silence before raising a 1-shot idle_silence attention signal (default 900; 0 disables)."),
  idempotency_key: z.string().min(1).max(200).optional().describe("Optional idempotency key for at-most-once admission across retries."),
  session_name: z.string().optional().describe("Optional human-readable label for this run/session."),
  max_diff_chars: z.number().int().min(1000).max(200000).optional().default(30000).describe("Maximum characters in diff_preview."),
  allow_non_git: z.boolean().optional().default(false).describe("Allow running in a non-git directory (disables diff capture)."),
  allow_large_untracked_snapshot: z.boolean().optional().default(false).describe("Bypass the 256MB untracked-file safety check."),
  danger_ack: z.boolean().optional().default(false).describe("Required true when sandbox='danger-full-access'."),
  execution_mode: EM.optional().default("auto").describe("auto (wait up to wait_budget_seconds then return async handle), sync, or async (return run_id immediately)."),
  wait_budget_seconds: z.number().int().min(0).max(MAX_SCHEMA_WAIT_SECONDS).optional().default(DEFAULT_WAIT_BUDGET).describe("Seconds to wait in auto mode before returning an async handle (emits MCP notifications/progress keepalives)."),
  project_brief: z.boolean().optional().default(true).describe("Prepend compact auto-detected project context (package manager, tech stack, main dirs)."),
  isolation: z.enum(["inplace", "worktree"]).optional().default("inplace").describe("inplace runs directly in cwd; worktree creates an isolated point-in-time snapshot repository + out-of-band evidence.git (honored for both write and read-only runs)."),
  base: z.string().optional().describe("Snapshot base when isolation='worktree': git ref (default 'HEAD') or 'working_tree' to freeze current uncommitted parent edits as immutable origin_tree."),
  deps: DEPS.optional().default("auto").describe("When isolation='worktree': 'auto' (default) mounts external single-package node_modules with local writable .vite/.cache dirs; 'none' leaves gitignored dependencies unmounted."),
  prepare: PrepareSchema.describe("Optional explicit model-free preparation command executed inside workspace before Codex starts."),
  effort: z.string().optional().describe("Optional reasoning effort override (e.g. low, medium, high, xhigh)."),
  acceptance: z.string().optional().describe("Explicit acceptance criteria appended to the prompt for Codex to self-verify."),
  non_goals: z.string().optional().describe("Explicit out-of-scope constraints appended to the prompt."),
  output_schema: z.string().optional().describe("Optional JSON Schema string enforced via Codex --output-schema."),
  grants_mcp: z.array(z.string()).optional().describe("Whitelist of MCP server names from ~/.codex/config.toml to expose inside the worker's shadow CODEX_HOME (default empty = zero MCP surface)."),
  return_view: RV.optional().default("full").describe("Response shape if the run completes within wait_budget_seconds: full (default) or summary (compact diff stats + tail)."),
}, async (args, extra) => {
  const rpcEntryMs = Date.now();
  const {
    task, model, sandbox, session_name, max_diff_chars, allow_non_git, allow_large_untracked_snapshot,
    danger_ack, execution_mode, wait_budget_seconds, project_brief, isolation, base, deps, prepare,
    effort, acceptance, non_goals, output_schema, grants_mcp, return_view, idempotency_key,
  } = args;

  let cwd: string;
  try { cwd = normalizeCwd(args.cwd); } catch (e: any) { return toolError(e.message); }
  if (sandbox === "danger-full-access" && !danger_ack) return toolError("danger-full-access requires danger_ack=true.");

  const { runCwd, gitRoot, gitRepo } = resolveExecContext(cwd);
  if (!gitRepo && !allow_non_git) return toolError("Not a Git repo. Set allow_non_git=true.", { cwd: runCwd });
  if (isolation === "worktree" && !gitRepo) return toolError("isolation=worktree requires a git repo.");

  const useIsolatedSnapshot = isolation === "worktree", depsMode: DepsMode = deps ?? "auto";
  const runId = randomUUID();

  const replayOrErr = await admitIdempotentRun("exec", idempotency_key, {
    namespace: "exec", cwd: runCwd, task, model, sandbox, isolation,
    base: base ?? "HEAD", deps: depsMode, effort, acceptance, non_goals, grants_mcp: grants_mcp ?? [], prepare,
  }, runId, return_view);
  if (replayOrErr) return replayOrErr;

  const releaseKeyIfSetupFails = () => { if (idempotency_key) releaseUnstartedIdempotency("exec", idempotency_key, runId); };

  if (sandbox !== "read-only" && !useIsolatedSnapshot) {
    const leaseConf = checkLeaseConflictSync(gitRepo ? gitRoot : runCwd);
    if (leaseConf.conflict) {
      releaseKeyIfSetupFails();
      return toolError(leaseConf.message, { liveness: leaseConf.liveness, active_run_id: leaseConf.runId });
    }
  }

  const runDir = createRunDir(runId);
  let workspaceMeta: WorkspaceMeta | undefined, workspaceSeq: number | undefined, effectiveCwd = runCwd;
  if (useIsolatedSnapshot) {
    const wsId = randomUUID();
    try {
      workspaceMeta = createSnapshotWorkspace(gitRoot, wsId, base ?? "HEAD", { deps: depsMode, hasPrepare: Boolean(prepare) });
      workspaceSeq = allocateWorkspaceSeq(wsId);
      effectiveCwd = workspaceMeta.srcDir;
    } catch (e: any) {
      cleanupFailedRunSetup(runDir, wsId);
      releaseKeyIfSetupFails();
      return toolError(`Snapshot workspace setup failed: ${e?.message ?? String(e)}`, { base: base ?? "HEAD" });
    }
  }

  let mcpHome: string | undefined;
  try {
    const mcpParentDir = workspaceMeta ? workspaceDir(workspaceMeta.workspaceId) : runDir;
    mcpHome = resolveMcpHome(normalizeGrants({ mcp: grants_mcp ?? [] }), effectiveCwd, mcpParentDir, { sandbox }).codexHome;
  } catch (e: any) {
    cleanupFailedRunSetup(runDir, workspaceMeta?.workspaceId);
    releaseKeyIfSetupFails();
    return toolError(e?.message ?? String(e), e instanceof GrantRejection ? e.toDetails() : undefined);
  }

  const finalTask = composeFinalTask({
    task, projectBrief: project_brief, cwd: effectiveCwd,
    briefGitRoot: useIsolatedSnapshot ? effectiveCwd : (gitRepo ? gitRoot : null),
    isIsolated: useIsolatedSnapshot, depsStatus: workspaceMeta?.depsStatus, sandbox,
    isolatedSrcDir: workspaceMeta?.srcDir, parentGitRoot: useIsolatedSnapshot ? gitRoot : undefined,
    acceptance, nonGoals: non_goals,
  });

  const meta: RunMeta = {
    runId, ownerNonce: randomUUID(), idempotencyKey: idempotency_key,
    cwd: effectiveCwd, gitRoot: gitRepo ? (useIsolatedSnapshot ? effectiveCwd : gitRoot) : null,
    sandbox, task: finalTask, model,
    timeout: resolveWallTimeout(args.timeout),
    idleTimeout: resolveInheritedBudget(args.idle_timeout, undefined, CONFIGURED_DEFAULT_IDLE_TIMEOUT),
    idleAttentionSeconds: resolveInheritedBudget(args.idle_attention_seconds, undefined, CONFIGURED_DEFAULT_IDLE_ATTENTION),
    sessionName: session_name || `run-${runId.slice(0, 8)}`,
    maxDiffChars: max_diff_chars, allowNonGit: allow_non_git, allowLargeUntracked: allow_large_untracked_snapshot,
    dangerAck: danger_ack, createdAt: new Date().toISOString(), isolation,
    workspaceId: workspaceMeta?.workspaceId, workspaceSeq, workspaceKind: workspaceMeta ? "snapshot" : "inplace",
    worktreePath: workspaceMeta?.srcDir, parentGitRoot: useIsolatedSnapshot ? gitRoot : undefined,
    evidenceGitDir: workspaceMeta?.evidenceGitDir ?? null, originTree: workspaceMeta?.originTree ?? null,
    baseSpec: workspaceMeta?.baseSpec, parentDirtyAtCreate: workspaceMeta?.parentDirtyAtCreate,
    ephemeralTopDirs: workspaceMeta?.ephemeralTopDirs, depsMode: workspaceMeta?.depsMode, depsStatus: workspaceMeta?.depsStatus,
    prepare, effort, outputSchema: output_schema, mcpHome, grants: { mcp: grants_mcp ?? [] },
    ...resolveCodexRunConfig(model, effort),
  };
  writeRunMeta(runDir, meta);
  return launchAndAwaitRun(runDir, meta, gitRepo ? gitRoot : null, execution_mode, wait_budget_seconds, return_view, rpcEntryMs, extra);
});

server.tool("codex_resume", "Resume an existing Codex session for follow-up fixes or iterations. Reuses isolated workspace, immutable origin_tree in evidence.git, resolved model & effort, budgets, and shadow CODEX_HOME. Refuses while previous writer is alive or unknown.", {
  session_id: z.string().min(1).describe("Codex session_id (thread_id) from a prior codex_exec run."),
  task: z.string().min(1).describe("Follow-up instructions for the existing Codex session."),
  cwd: z.string().optional().describe("Optional working directory (must match the original session cwd or parent repo)."),
  sandbox: SB.optional().describe("Cannot override original session sandbox; omit unless matching."),
  model: z.string().optional().describe("Optional model override for this resumed turn (inherits session's effective model if omitted)."),
  effort: z.string().optional().describe("Optional reasoning effort override (inherits session's effective effort if omitted)."),
  timeout: z.number().int().min(0).max(86400).optional().describe("Optional hard wall-clock timeout in seconds (inherits parent if omitted; 0 disables)."),
  idle_timeout: z.number().int().min(0).max(7200).optional().describe("Optional explicit idle auto-kill budget in seconds (inherits parent if omitted; 0 disables)."),
  idle_attention_seconds: z.number().int().min(0).max(7200).optional().describe("Optional idle silence attention threshold in seconds (inherits parent if omitted; 0 disables)."),
  idempotency_key: z.string().min(1).max(200).optional().describe("Optional idempotency key for at-most-once admission across retries."),
  max_diff_chars: z.number().int().min(1000).max(200000).optional().default(30000).describe("Maximum characters in diff_preview."),
  allow_non_git: z.boolean().optional().default(false).describe("Allow running in a non-git directory."),
  allow_large_untracked_snapshot: z.boolean().optional().default(false).describe("Bypass the 256MB untracked-file safety check."),
  danger_ack: z.boolean().optional().default(false).describe("Required true when resuming a danger-full-access session."),
  execution_mode: EM.optional().default("auto").describe("auto, sync, or async."),
  wait_budget_seconds: z.number().int().min(0).max(MAX_SCHEMA_WAIT_SECONDS).optional().default(DEFAULT_WAIT_BUDGET).describe("Seconds to wait in auto mode before returning an async handle (emits MCP notifications/progress keepalives)."),
  project_brief: z.boolean().optional().default(true).describe("Prepend compact auto-detected project context."),
  acceptance: z.string().optional().describe("Optional acceptance criteria appended to the follow-up prompt."),
  non_goals: z.string().optional().describe("Optional out-of-scope constraints appended to the follow-up prompt."),
  output_schema: z.string().optional().describe("Optional JSON Schema string enforced via Codex --output-schema."),
  return_view: RV.optional().default("full").describe("Response shape if the resumed run completes within wait_budget_seconds: full (default) or summary."),
}, async (args, extra) => {
  const rpcEntryMs = Date.now();
  const {
    session_id, task, cwd: cwdArg, max_diff_chars, allow_non_git, allow_large_untracked_snapshot,
    danger_ack, execution_mode, wait_budget_seconds, project_brief, acceptance, non_goals, output_schema, return_view, idempotency_key,
  } = args;

  const ex = lookupDurableSession(session_id);
  if (runDirExists(session_id) && !ex?.sessionId) return toolError("Cannot resume by run_id. Pass Codex session_id.", { run_id: session_id });
  const durableSes = readSessionRecord(ex?.sessionId || session_id);
  const rsid = ex?.sessionId || durableSes?.sessionId || session_id;

  const parentRunId = ex?.latestRunId || durableSes?.latestRunId;
  const parentMeta = parentRunId && runDirExists(parentRunId) ? readRunMeta(getRunDir(parentRunId)) : null;
  const workspaceId = parentMeta?.workspaceId || durableSes?.workspaceId;
  const ws = workspaceId ? readWorkspaceMeta(workspaceId) : null;
  const isParentIsolated = Boolean((parentMeta?.isolation === "worktree" && (parentMeta.worktreePath || ws?.srcDir)) || ws?.kind === "snapshot");
  const isolatedSrcDir = ws?.srcDir ?? parentMeta?.worktreePath;

  if (isParentIsolated && (!isolatedSrcDir || ws?.cleanedAt || !existsSync(isolatedSrcDir))) {
    return toolError("Cannot resume: worktree was already cleaned up.", { session_id, worktree_path: isolatedSrcDir, workspace_id: workspaceId });
  }

  if (ex && cwdArg) {
    try {
      const requestedCwd = normalizeCwd(cwdArg), allowedCwds = new Set<string>([ex.cwd]);
      if (isolatedSrcDir && existsSync(isolatedSrcDir)) allowedCwds.add(normalizeCwd(isolatedSrcDir));
      const parentGit = ws?.parentGitRoot ?? parentMeta?.parentGitRoot;
      if (parentGit && existsSync(parentGit)) allowedCwds.add(normalizeCwd(parentGit));
      if (!allowedCwds.has(requestedCwd)) {
        return toolError("codex_resume cannot override cwd (Codex CLI resume has no -C). Use original session cwd.", { requested: cwdArg, session_cwd: ex.cwd, session_id });
      }
    } catch (e: any) { return toolError(e.message); }
  }

  const effectiveSandbox = ex?.sandbox || durableSes?.sandbox || "workspace-write";
  if ((ex || durableSes) && args.sandbox && args.sandbox !== effectiveSandbox) {
    return toolError("codex_resume cannot override sandbox (Codex CLI resume has no -s). Use original session sandbox.", { requested: args.sandbox, session_sandbox: effectiveSandbox, session_id });
  }
  if (!ex && !durableSes && args.sandbox) {
    return toolError("codex_resume cannot enforce sandbox for an unknown external session. Omit sandbox or resume a bridge-created session.", { requested_sandbox: args.sandbox, assumed_sandbox: "workspace-write", session_id });
  }

  const rawCwd = isParentIsolated ? isolatedSrcDir! : (ex?.cwd || durableSes?.cwd || cwdArg);
  if (!rawCwd) return toolError("Unknown session. Provide cwd for evidence capture.", { session_id });
  let cwd: string;
  try { cwd = normalizeCwd(rawCwd); } catch (e: any) { return toolError(e.message); }
  if (effectiveSandbox === "danger-full-access" && !danger_ack) return toolError("Resuming danger-full-access session requires danger_ack=true.");

  const { runCwd, gitRoot, gitRepo } = resolveExecContext(cwd);
  if (!gitRepo && !allow_non_git) return toolError("Not a Git repo. Set allow_non_git=true.", { cwd: runCwd });

  const mcpHome = parentMeta?.mcpHome || durableSes?.mcpHome;
  if (!mcpHome || !existsSync(mcpHome)) {
    return toolError("cannot resume: no parent run with a shadow CODEX_HOME to inherit (pre-grants or external session). Fail closed — start a fresh codex_exec.", { session_id, parent_run_id: parentRunId ?? null });
  }

  const activeRun = await findActiveRunForSession(rsid);
  if (activeRun) {
    return toolError(
      activeRun.liveness === "unknown"
        ? "Previous writer liveness is unknown; refusing to resume or steal workspace lease until writer exits."
        : "Codex session already has an active run. Wait for it to finish or stop it before resuming.",
      { session_id: rsid, active_run_id: activeRun.runId, status: activeRun.status, liveness: activeRun.liveness },
    );
  }

  if (effectiveSandbox !== "read-only" || workspaceId) {
    const lc = checkLeaseConflictSync(workspaceId ? `workspace:${workspaceId}` : (gitRepo ? gitRoot : runCwd));
    if (lc.conflict) return toolError(lc.message, { liveness: lc.liveness, active_run_id: lc.runId });
  }

  const runId = randomUUID();
  const replayOrErr = await admitIdempotentRun("resume", idempotency_key, {
    namespace: "resume", session_id: rsid, task, model: args.model, effort: args.effort, acceptance, non_goals,
  }, runId, return_view);
  if (replayOrErr) return replayOrErr;

  const runDir = createRunDir(runId);
  const parentGitRoot = ws?.parentGitRoot ?? parentMeta?.parentGitRoot ?? undefined;
  const finalTask = composeFinalTask({
    task, projectBrief: project_brief, cwd: runCwd,
    briefGitRoot: isParentIsolated ? runCwd : (gitRepo ? gitRoot : null),
    isIsolated: isParentIsolated, depsStatus: ws?.depsStatus ?? parentMeta?.depsStatus, sandbox: effectiveSandbox,
    isolatedSrcDir, parentGitRoot, acceptance, nonGoals: non_goals,
  });
  ensureDarwinNoBrowserRules(mcpHome, effectiveSandbox);

  const inheritedModel = parentMeta?.model ?? parentMeta?.resolvedModel ?? durableSes?.model ?? undefined;
  const inheritedEffort = parentMeta?.effort ?? parentMeta?.resolvedEffort ?? durableSes?.effort ?? undefined;
  const effectiveModel = args.model ?? inheritedModel, effectiveEffort = args.effort ?? inheritedEffort;

  const meta: RunMeta = {
    runId, ownerNonce: randomUUID(), idempotencyKey: idempotency_key,
    cwd: runCwd, gitRoot: gitRepo ? gitRoot : null, sandbox: effectiveSandbox, task: finalTask, model: effectiveModel,
    timeout: args.timeout !== undefined ? resolveWallTimeout(args.timeout) : (parentMeta?.timeout ?? null),
    idleTimeout: resolveInheritedBudget(args.idle_timeout, parentMeta?.idleTimeout, CONFIGURED_DEFAULT_IDLE_TIMEOUT),
    idleAttentionSeconds: resolveInheritedBudget(args.idle_attention_seconds, parentMeta?.idleAttentionSeconds, CONFIGURED_DEFAULT_IDLE_ATTENTION),
    sessionName: ex?.name || parentMeta?.sessionName || `resumed-${rsid.slice(0, 8)}`,
    maxDiffChars: max_diff_chars, allowNonGit: allow_non_git, allowLargeUntracked: allow_large_untracked_snapshot,
    dangerAck: danger_ack, createdAt: new Date().toISOString(),
    resumeSessionId: rsid, resumeContextVerified: Boolean(ex || durableSes),
    isolation: parentMeta?.isolation ?? (isParentIsolated ? "worktree" : "inplace"),
    workspaceId, workspaceSeq: workspaceId ? allocateWorkspaceSeq(workspaceId) : undefined,
    workspaceKind: ws?.kind ?? parentMeta?.workspaceKind ?? "inplace",
    worktreePath: isParentIsolated ? isolatedSrcDir : undefined,
    parentGitRoot: isParentIsolated ? parentGitRoot : undefined,
    evidenceGitDir: ws?.evidenceGitDir ?? parentMeta?.evidenceGitDir ?? null,
    originTree: ws?.originTree ?? parentMeta?.originTree ?? null,
    ephemeralTopDirs: ws?.ephemeralTopDirs ?? parentMeta?.ephemeralTopDirs,
    depsMode: ws?.depsMode ?? parentMeta?.depsMode, depsStatus: ws?.depsStatus ?? parentMeta?.depsStatus,
    effort: effectiveEffort, outputSchema: output_schema, mcpHome, grants: parentMeta?.grants ?? { mcp: [] },
    ...resolveCodexRunConfig(effectiveModel, effectiveEffort, {
      modelInherited: !args.model && Boolean(inheritedModel),
      effortInherited: !args.effort && Boolean(inheritedEffort),
    }),
  };
  writeRunMeta(runDir, meta);
  const ptrRoot = gitRepo ? (isParentIsolated && parentGitRoot ? parentGitRoot : gitRoot) : null;
  return launchAndAwaitRun(runDir, meta, ptrRoot, execution_mode, wait_budget_seconds, return_view, rpcEntryMs, extra);
});

const RunIdStr = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const VIEW = z.enum(["status", "summary", "review", "diff", "output"]);

server.tool("codex_sessions", "List, inspect, wait on (single or multi-run wait-any with MCP progress keepalive), stop, apply (private-store 3-way merge + recoverable file materialization), clean up workspaces, run rooted GC, or run doctor diagnostics.", {
  action: z.enum(["list", "get", "stop", "doctor", "cleanup", "apply", "gc"]).describe("list recent runs, get run(s) status/summary/diff/output/review, stop an active run, doctor diagnostics, apply isolated workspace changes via private 3-way merge, cleanup a workspace, or gc expired state."),
  session_id: z.string().optional().describe("Codex session_id (alternative to run_id for get/stop)."),
  run_id: RunIdStr.optional().describe("UUID of a codex-bridge run (required for cleanup/apply; preferred for single-run get/stop)."),
  run_ids: z.array(RunIdStr).min(1).max(32).optional().describe("For action='get': wait-any across multiple run IDs in one shared event-driven call (returns all ready runs without failing batch on a single missing ID)."),
  cursor: z.record(z.string(), z.number().int().min(0)).optional().describe("For action='get' with run_ids: idempotent per-run last-seen revision so already-acknowledged terminal states or attention signals do not wake repeatedly."),
  view: VIEW.optional().default("status").describe("For action='get': status (lightweight), summary (compact files/warnings/tail), diff, output, or review."),
  max_chars: z.number().int().min(1000).max(200000).optional().default(20000).describe("Character cap for diff/output/review views."),
  wait_seconds: z.number().int().min(0).max(MAX_SCHEMA_WAIT_SECONDS).optional().default(0).describe(`Event-driven long-poll quantum in seconds for action='get' (recommended ${RECOMMENDED_WAIT_SECONDS}s per slice; wakes immediately on completion/attention, streams MCP notifications/progress keepalives, and honors client cancellation).`),
  wait_for: z.enum(["terminal", "progress"]).optional().default("terminal").describe("For wait_seconds > 0: 'terminal' (default) waits for completion/failure/unknown/1-shot attention/deadline; 'progress' wakes on each new progress event."),
  verbose: z.boolean().optional().default(false).describe("Include git_root, sandbox, model, and progress message in action='list'."),
  since_seq: z.number().int().min(0).optional().describe("Return incremental progress_events with seq > since_seq."),
  dry_run: z.boolean().optional().default(false).describe("For action='apply': compute private 3-way merge & validate paths without modifying parent checkout."),
  cleanup: z.boolean().optional().default(false).describe("For action='apply': remove isolated workspace src after COMMITTED apply."),
  allow_partial: z.boolean().optional().default(false).describe("For action='apply': allow applying partial changes from a non-completed run after manual inspection."),
  scope: z.enum(["auto", "worktree", "run"]).optional().default("auto").describe("For action='apply': 'auto' (default) merges from cumulative COMMITTED frontier (or immutable origin_tree); 'worktree' forces cumulative frontier→after_tree; 'run' cherry-picks only this turn's before_tree→after_tree without advancing skipped frontier."),
  idempotency_key: z.string().min(1).max(200).optional().describe("Optional idempotency key for action='apply'."),
  max_age_hours: z.number().min(0).max(8760).optional().describe("For action='gc': retention window in hours for inactive runs/workspaces/legacy worktrees/pointers (default 168 = 7 days; 0 reclaims all inactive non-pending state)."),
}, async (args, extra) => {
  const rpcEntryMs = Date.now();
  const {
    action, session_id: sid, run_id: rid, run_ids: rids, cursor, view, max_chars,
    wait_seconds, wait_for, verbose, since_seq, dry_run, cleanup, allow_partial, scope, idempotency_key, max_age_hours,
  } = args;
  const waitCtx = makeWaitContext(extra);
  const toMb = (b: number) => Math.round(b / 1024 / 1024 * 10) / 10;

  if (action === "doctor") {
    const stats = durableStateStats(), connectivity = await tcpProbe("api.openai.com", 443, 5000);
    const codexEnv = buildCodexEnv(), gitEnv = buildGitEnv(), cliProbe = probeCodexCapabilities();
    const pendingApplies = listApplyIntents().filter((a) => a.status === "PREPARED" || a.status === "CONFLICT_DURING_RECOVERY");
    const wsCounts = countWorkspacesBreakdown();
    return toolJson({
      bridge_version: PKG_VERSION, codex_binary: CODEX_BINARY,
      ...(CODEX_BINARY_REALPATH && CODEX_BINARY_REALPATH !== CODEX_BINARY ? { codex_binary_realpath: CODEX_BINARY_REALPATH } : {}),
      darwin_exec_deny_enforced: cliProbe.darwinExecDenyEnforced,
      no_daemon_supported: cliProbe.noDaemonSupported,
      codex_version: cmdOk(CODEX_BINARY, ["--version"], { env: codexEnv, timeout: 10_000 }),
      codex_auth: cmdOk(CODEX_BINARY, ["login", "status"], { env: codexEnv, timeout: 10_000 }),
      cli_probe: cliProbe, git_version: cmdOk("git", ["--version"], { env: gitEnv, timeout: 10_000 }),
      node: process.version, platform: process.platform, arch: process.arch,
      bridge_home: BASE_DIR, bridge_home_writable: isBridgeHomeWritable(),
      active_workspaces: wsCounts.activeWorkspaces, legacy_worktrees: wsCounts.legacyWorktrees,
      active_worktrees: wsCounts.activeWorkspaces + wsCounts.legacyWorktrees, pending_applies: pendingApplies.length,
      max_wait_seconds: MAX_CLIENT_WAIT_SECONDS, max_wait_source: EXPLICIT_MAX_WAIT_SECONDS !== null ? "env" : "default",
      recommended_wait_seconds: RECOMMENDED_WAIT_SECONDS, wait_keepalive: "mcp_progress_notifications",
      default_idle_timeout_seconds: CONFIGURED_DEFAULT_IDLE_TIMEOUT,
      default_idle_attention_seconds: CONFIGURED_DEFAULT_IDLE_ATTENTION, default_wall_timeout_seconds: null,
      env: { has_HOME: Boolean(process.env.HOME), has_CODEX_HOME: Boolean(process.env.CODEX_HOME), has_CODEX_BRIDGE_HOME: Boolean(process.env.CODEX_BRIDGE_HOME), has_OPENAI_API_KEY: Boolean(process.env.OPENAI_API_KEY), has_proxy: Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY) },
      network: { ...connectivity, probe: "direct_tcp", host: "api.openai.com", port: 443, note: "Direct TCP probe. Proxy/VPN/PAC environments may differ from actual Codex connectivity." },
      durable_state: {
        run_count: stats.runCount, session_pointers: stats.sessionPointerCount, project_pointers: stats.projectPointerCount,
        disk_bytes: stats.totalBytes, disk_mb: toMb(stats.totalBytes),
        breakdown_mb: { runs: toMb(stats.runsBytes), workspaces: toMb(stats.workspacesBytes), legacy_wt: toMb(stats.legacyWtBytes), meta: toMb(stats.metaBytes) },
        oldest_run: stats.oldestRun, oldest_run_at: stats.oldestRunAt,
        cleanup_policy: "session-rooted GC (7 days for inactive runs/workspaces/legacy wt/pointers; unconditional protection for active writers & pending applies)",
      },
    });
  }

  if (action === "gc") {
    const summary = cleanOldRuns(max_age_hours !== undefined ? Math.round(max_age_hours * 3600 * 1000) : 7 * 24 * 60 * 60 * 1000);
    const wsCounts = countWorkspacesBreakdown(), stats = durableStateStats();
    return toolJson({
      ...summary, reclaimed_mb: toMb(summary.reclaimedBytes), remaining_disk_mb: toMb(stats.totalBytes),
      active_workspaces: wsCounts.activeWorkspaces, legacy_worktrees: wsCounts.legacyWorktrees, max_age_hours: max_age_hours ?? 168,
    });
  }

  if (action === "list") {
    const sessions = await Promise.all(listRuns().slice(0, 50).map(async (r) => {
      const rd = getRunDir(r.runId), rec = await reconcileRunAsync(rd);
      const compact = {
        run_id: r.runId, session_name: r.meta.sessionName,
        status: rec.review?.status || (rec.liveness === "unknown" ? "unknown" : (rec.progress?.status || "unknown")),
        phase: rec.phase, liveness: rec.liveness, cwd: r.meta.cwd, isolation: r.meta.isolation,
        workspace_id: r.meta.workspaceId, ...(r.meta.worktreePath ? { worktree_exists: existsSync(r.meta.worktreePath) } : {}),
        created_at: r.meta.createdAt,
        session_id: rec.review?.session_id || readRunSessionRecord(rd)?.sessionId || rec.progress?.sessionId,
      };
      return !verbose ? compact : {
        ...compact, git_root: r.meta.gitRoot, sandbox: r.meta.sandbox,
        model: r.meta.resolvedModel ?? r.meta.model ?? null, model_source: r.meta.modelSource,
        message: rec.progress?.message, attention: rec.progress?.attention ?? null,
      };
    }));
    return toolJson({ sessions });
  }

  if (action === "get") {
    if (rids && rids.length > 0) return getMultipleRuns(rids, view, max_chars, wait_seconds, wait_for, cursor, since_seq, waitCtx, rpcEntryMs);
    const targetRid = rid ?? (sid ? lookupDurableSession(sid)?.latestRunId : undefined);
    if (targetRid) return getByRunId(targetRid, view, max_chars, wait_seconds, since_seq, wait_for, waitCtx, rpcEntryMs);
    if (sid) return toolError("Session not found. Pass cwd to codex_resume.", { session_id: sid });
    return toolError("session_id, run_id, or run_ids required for get");
  }

  if (action === "stop") {
    const targetRid = rid ?? (sid ? lookupDurableSession(sid)?.latestRunId : undefined);
    return targetRid ? stopByRunId(targetRid) : toolError("session_id or run_id required for stop");
  }
  if (action === "cleanup") return rid ? cleanupWorkspaceByRunId(rid) : toolError("run_id required for cleanup");
  if (action === "apply") return rid ? applyByRunId(rid, dry_run, cleanup, allow_partial, scope, idempotency_key) : toolError("run_id required for apply");
  return toolError("Unknown action");
});

async function getByRunId(
  rid: string, view: "status" | "summary" | "review" | "diff" | "output" = "status", maxChars = 20000,
  waitSeconds = 0, sinceSeq?: number, waitFor: "terminal" | "progress" = "terminal",
  waitCtx?: ReturnType<typeof makeWaitContext>, rpcEntryMs: number = Date.now(),
) {
  if (!runDirExists(rid)) return toolError("Run not found.", { run_id: rid });
  const runDir = getRunDir(rid), effectiveWait = clampWaitSeconds(waitSeconds);
  if (effectiveWait > 0) {
    const rpcDeadlineMs = rpcEntryMs + effectiveWait * 1000;
    await waitForRuns({
      runIds: [rid], timeoutMs: Math.max(0, rpcDeadlineMs - Date.now()), rpcDeadlineMs, waitFor,
      cursor: sinceSeq !== undefined ? { [rid]: sinceSeq } : undefined,
      signal: waitCtx?.signal, onProgress: waitCtx?.onProgress, progressIntervalMs: waitCtx?.progressIntervalMs,
    });
  }
  await reconcileRunAsync(runDir);
  return toolJson(renderRunView(rid, view, maxChars, sinceSeq));
}

async function getMultipleRuns(
  rids: string[], view: "status" | "summary" | "review" | "diff" | "output", maxChars: number,
  waitSeconds: number, waitFor: "terminal" | "progress", cursor?: Record<string, number>,
  sinceSeq?: number, waitCtx?: ReturnType<typeof makeWaitContext>, rpcEntryMs: number = Date.now(),
) {
  const uniqueIds = [...new Set(rids)], effectiveWait = clampWaitSeconds(waitSeconds);
  const rpcDeadlineMs = rpcEntryMs + effectiveWait * 1000;
  const ready = await waitForRuns({
    runIds: uniqueIds, timeoutMs: Math.max(0, rpcDeadlineMs - Date.now()), rpcDeadlineMs, waitFor, cursor,
    signal: waitCtx?.signal, onProgress: waitCtx?.onProgress, progressIntervalMs: waitCtx?.progressIntervalMs,
  });
  const readySet = new Set(ready), runs: Record<string, unknown> = {}, nextCursor: Record<string, number> = { ...(cursor ?? {}) };

  for (const id of uniqueIds) {
    if (!runDirExists(id)) { runs[id] = { run_id: id, error: "Run not found." }; continue; }
    const rd = getRunDir(id), rec = await reconcileRunAsync(rd);
    const baseRev = rec.progress?.revision ?? rec.progress?.seq ?? 0;
    const ackRev = rec.review && rec.progress && !isTerminal(rec.progress.status) ? baseRev + 1 : baseRev;
    nextCursor[id] = Math.max(nextCursor[id] ?? 0, ackRev);
    runs[id] = (!rec.review && !readySet.has(id) && view !== "status" && sinceSeq === undefined)
      ? compactInFlightBatchItem(id, rec.progress, readRunMeta(rd))
      : renderRunView(id, view, maxChars, sinceSeq);
  }
  return toolJson({
    ready, timed_out: ready.length === 0 && effectiveWait > 0,
    effective_wait_seconds: effectiveWait, next_poll_after_seconds: RECOMMENDED_WAIT_SECONDS,
    cursor: nextCursor, runs,
  });
}

function removeWorkspaceSrc(meta: RunMeta): { cleaned: boolean; worktree: string; note?: string; stderr?: string } {
  if (meta.workspaceId) {
    const ws = readWorkspaceMeta(meta.workspaceId), src = ws?.srcDir ?? meta.worktreePath ?? "";
    removeShadowMcpHome(meta.workspaceId);
    if (!src || !existsSync(src)) {
      if (ws && !ws.cleanedAt) updateWorkspaceMeta(meta.workspaceId, { cleanedAt: new Date().toISOString() });
      return { cleaned: true, worktree: src, note: "Workspace already gone." };
    }
    rmSync(src, { recursive: true, force: true });
    if (ws) updateWorkspaceMeta(meta.workspaceId, { cleanedAt: new Date().toISOString() });
    return { cleaned: true, worktree: src };
  }
  const wt = meta.worktreePath ?? "";
  if (wt && existsSync(wt)) rmSync(wt, { recursive: true, force: true });
  return { cleaned: true, worktree: wt };
}

async function cleanupWorkspaceByRunId(rid: string) {
  if (!runDirExists(rid)) return toolError("Run not found.", { run_id: rid });
  const rd = getRunDir(rid), rec = await reconcileRunAsync(rd, { forceProbe: true }), meta = readRunMeta(rd);
  if (!meta?.worktreePath && !meta?.workspaceId) return toolJson({ cleaned: false, reason: "Run did not use isolation=worktree." });
  if (rec.liveness === "unknown") {
    return toolError("Cannot cleanup workspace while writer liveness is unknown. Wait or stop writer first.", { run_id: rid, liveness: "unknown", worktree: meta.worktreePath });
  }
  if (!rec.review && !isTerminal(rec.progress?.status)) {
    return toolError("Cannot cleanup worktree while run is active. Stop the run first.", { run_id: rid, status: rec.progress?.status ?? "unknown", worktree: meta.worktreePath });
  }
  if (meta.workspaceId) {
    const pending = listApplyIntents().find((a) => a.workspaceId === meta.workspaceId && (a.status === "PREPARED" || a.status === "CONFLICT_DURING_RECOVERY"));
    if (pending) {
      return toolError("Cannot cleanup workspace while an uncommitted apply intent references it.", {
        run_id: rid, workspace_id: meta.workspaceId, operation_id: pending.operationId, apply_status: pending.status,
      });
    }
  }
  return toolJson(removeWorkspaceSrc(meta));
}

async function applyByRunId(rid: string, dryRun: boolean, shouldCleanup: boolean, allowPartial: boolean, scope: "auto" | "worktree" | "run" = "auto", idempotencyKey?: string) {
  if (!runDirExists(rid)) return toolError("Run not found.", { run_id: rid });
  const rd = getRunDir(rid), rec = await reconcileRunAsync(rd, { forceProbe: true }), meta = readRunMeta(rd);
  if (!meta || meta.isolation !== "worktree" || !meta.parentGitRoot) {
    return toolError("action='apply' only supports isolation='worktree' runs.", { run_id: rid, isolation: meta?.isolation ?? "unknown" });
  }
  if (!existsSync(meta.parentGitRoot)) return toolError("Parent git repository no longer exists.", { run_id: rid, parent_git_root: meta.parentGitRoot });
  if (rec.liveness === "unknown") return toolError("Refusing to apply while writer liveness is unknown. Wait or stop writer first.", { run_id: rid, liveness: "unknown" });
  const review = rec.review;
  if (!review) return toolError("Cannot apply worktree run before completion.", { run_id: rid, status: rec.progress?.status ?? "unknown" });
  if (review.status !== "completed" && !allowPartial) {
    return toolError("Refusing to apply changes from a non-completed run. Inspect diff first or pass allow_partial=true.", {
      run_id: rid, status: review.status, status_detail: review.status_detail, partial_changes: review.partial_changes,
    });
  }
  if (review.worktree_escape) {
    return toolError("Refusing to apply: worktree escape was detected on this run. Inspect diff and parent checkout manually.", {
      run_id: rid, worktree_escape: review.worktree_escape,
    });
  }
  const outcome = executeWorkspaceApply({ rid, meta, review, dryRun, shouldCleanup, allowPartial, scope, idempotencyKey, onCleanup: removeWorkspaceSrc });
  return outcome.ok ? toolJson(outcome.payload) : toolError(outcome.message, outcome.details);
}

async function stopByRunId(rid: string) {
  const runDir = getRunDir(rid), meta = readRunMeta(runDir);
  if (!meta) return toolError("Run not found.", { run_id: rid });

  const rec = await reconcileRunAsync(runDir, { forceProbe: true }), started = readStartedRecord(runDir);
  const workerPid = started?.workerPid ?? meta.workerPid, codexPid = started?.codexPid ?? meta.codexPid, bootId = started?.bootId;
  const workerLive = await probePidLivenessAsync(workerPid, bootId, (c) => commandMatchesWorker(c, rid));
  const codexLive = codexPid ? await probePidLivenessAsync(codexPid, bootId, (c) => commandMatchesCodex(c, rid)) : "gone";

  if ((rec.review || isTerminal(rec.progress?.status)) && workerLive === "gone" && codexLive === "gone") {
    return toolJson({ cancellation_requested: false, run_id: rid, status: rec.review?.status || rec.progress?.status, reason: "Run is not active." });
  }

  requestCancel(runDir, started?.ownerNonce ?? meta.ownerNonce);
  const killed: number[] = [];
  if (workerLive !== "alive" && codexLive === "alive" && codexPid) {
    killPidTree(codexPid, "SIGTERM");
    killed.push(codexPid);
    const pid = codexPid;
    setTimeout(() => {
      probePidLivenessAsync(pid, bootId, (c) => commandMatchesCodex(c, rid)).then((st) => {
        if (st === "alive") killPidTree(pid, "SIGKILL");
      }).catch(() => {});
    }, 5000).unref();
  }

  return toolJson({
    cancellation_requested: true, signal_sent: killed.length > 0, run_id: rid, killed_codex_pids: killed,
    message: killed.length > 0
      ? "SIGTERM sent to verified orphan Codex child. SIGKILL follows in 5s if still alive."
      : "Cancellation intent written with owner nonce. Worker will stop Codex and seal evidence.",
  });
}

async function main() {
  cleanOldRuns();
  for (const r of listRuns().slice(0, 20)) {
    if (!readReviewPacket(getRunDir(r.runId))) {
      try { reconcileRunSync(getRunDir(r.runId)); } catch {}
    }
  }
  process.stderr.write(`codex-bridge v${PKG_VERSION} stable\n`);
  await server.connect(new StdioServerTransport());
}
main().catch((e) => { process.stderr.write(`codex-bridge fatal: ${e.message}\n`); process.exit(1); });
