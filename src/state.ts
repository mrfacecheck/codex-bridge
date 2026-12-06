import {
  mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync,
  statSync, lstatSync, renameSync, linkSync, chmodSync, openSync, closeSync, fsyncSync, unlinkSync, type Stats,
} from "fs";
import { execFile, execFileSync, spawnSync } from "child_process";
import { createHash, randomBytes, randomUUID } from "crypto";
import { homedir } from "os";
import path from "path";
import type {
  ApplyIntent, IdempotencyRecord, LeaseHolderKind, LeaseRecord, Liveness, RunMeta,
  SessionRecord, StartedRecord, TombstoneRecord, WorkspaceMeta,
} from "./types.js";

export const BASE_DIR = process.env.CODEX_BRIDGE_HOME ?? path.join(homedir(), ".codex-bridge");
export const RUNS_DIR = path.join(BASE_DIR, "runs");
export const PROJECTS_DIR = path.join(BASE_DIR, "projects");
export const SESSIONS_DIR = path.join(BASE_DIR, "sessions");
export const WORKSPACES_DIR = path.join(BASE_DIR, "workspaces");
export const LOCKS_DIR = path.join(BASE_DIR, "locks");
export const APPLIES_DIR = path.join(BASE_DIR, "applies");
export const IDEMPOTENCY_DIR = path.join(BASE_DIR, "idempotency");
export const TOMBSTONES_DIR = path.join(BASE_DIR, "tombstones");
export const WT_DIR = path.join(BASE_DIR, "wt");

export function ensureDir(d: string): void {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  try { chmodSync(d, 0o700); } catch {}
}

export function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {}
}

export function writeJsonDurable(fp: string, data: unknown): void {
  ensureDir(path.dirname(fp));
  const tmp = `${fp}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
    fsyncSync(fd);
  } catch (e) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, fp);
  fsyncDirBestEffort(path.dirname(fp));
}

export function writeJsonFast(fp: string, data: unknown): void {
  ensureDir(path.dirname(fp));
  const tmp = `${fp}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, fp);
}

export function readJson<T>(fp: string): T | null {
  try { return JSON.parse(readFileSync(fp, "utf8")) as T; } catch { return null; }
}

function readJsonState<T>(fp: string): { state: "missing" } | { state: "corrupt" } | { state: "ok"; value: T } {
  let raw: string;
  try { raw = readFileSync(fp, "utf8"); }
  catch (e: any) { return e?.code === "ENOENT" ? { state: "missing" } : { state: "corrupt" }; }
  try { return { state: "ok", value: JSON.parse(raw) as T }; }
  catch { return { state: "corrupt" }; }
}

/**
 * Zero-window exclusive atomic JSON publication via POSIX hardlink (`link(2)`):
 *   write+fsync(tmp) → close → linkSync(tmp, fp) → unlinkSync(tmp) → dir fsync.
 * Eliminates the 0-byte torn file window of `openSync(fp, "wx") + writeFileSync`.
 */
export function publishJsonExclusive(fp: string, data: unknown): void {
  ensureDir(path.dirname(fp));
  const tmp = `${fp}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  let closed = false;
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    linkSync(tmp, fp);
  } finally {
    if (!closed) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmp); } catch {}
  }
  fsyncDirBestEffort(path.dirname(fp));
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function requestDigest(payload: unknown): string {
  return sha256Hex(JSON.stringify(canonicalize(payload)));
}

let cachedBootId: string | undefined;
export function currentBootId(): string {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    if (process.platform === "linux" && existsSync("/proc/sys/kernel/random/boot_id")) {
      return (cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
    }
    if (process.platform === "darwin") {
      const out = execFileSync("sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
      }).trim();
      if (out) return (cachedBootId = sha256Hex(out).slice(0, 24));
    }
  } catch {}
  return (cachedBootId = "unknown-boot");
}

export function pidExistsState(pid: number): "alive" | "gone" | "eperm" {
  if (!Number.isInteger(pid) || pid <= 0) return "gone";
  try { process.kill(pid, 0); return "alive"; }
  catch (e: any) { return e?.code === "EPERM" ? "eperm" : "gone"; }
}

export function psCommandSync(pid: number): string | null {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 8192, timeout: 3000,
    }).trim();
  } catch { return null; }
}

export function psCommandAsync(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", maxBuffer: 8192, timeout: 3000 },
      (err, stdout) => resolve(err ? null : (stdout || "").trim()));
  });
}

export function commandMatchesWorker(cmd: string, runId?: string): boolean {
  return Boolean(cmd) && (cmd.includes("codex-bridge") || cmd.includes("worker.js") || cmd.includes("worker.ts"))
    && (!runId || cmd.includes(runId));
}

export function commandMatchesServer(cmd: string, holderCommand?: string): boolean {
  if (!cmd) return false;
  return cmd.includes("codex-bridge") || cmd.includes("index.js") || cmd.includes("index.ts")
    || (cmd.includes("node") && cmd.includes("--test"))
    || Boolean(holderCommand && cmd.includes(holderCommand));
}

export function commandMatchesCodex(cmd: string, runId?: string): boolean {
  return Boolean(cmd) && (cmd.includes("codex") || cmd.includes("stub-codex")) && (!runId || cmd.includes(runId));
}

function precheckPidLiveness(pid: number | undefined, bootId: string | undefined): Liveness | "probe_ps" {
  if (!pid) return "gone";
  const curBoot = currentBootId();
  if (bootId && bootId !== "unknown-boot" && curBoot !== "unknown-boot" && bootId !== curBoot) return "gone";
  const st = pidExistsState(pid);
  if (st === "gone") return "gone";
  if (st === "eperm") return "unknown";
  return "probe_ps";
}

function finalizeCmdLiveness(cmd: string | null, matcher: (cmd: string) => boolean): Liveness {
  if (cmd === null) return "unknown";
  if (!cmd) return "gone";
  return matcher(cmd) ? "alive" : "gone";
}

export function probePidLivenessSync(pid: number | undefined, bootId: string | undefined, matcher: (cmd: string) => boolean): Liveness {
  const pre = precheckPidLiveness(pid, bootId);
  return pre === "probe_ps" ? finalizeCmdLiveness(psCommandSync(pid!), matcher) : pre;
}

export async function probePidLivenessAsync(pid: number | undefined, bootId: string | undefined, matcher: (cmd: string) => boolean): Promise<Liveness> {
  const pre = precheckPidLiveness(pid, bootId);
  return pre === "probe_ps" ? finalizeCmdLiveness(await psCommandAsync(pid!), matcher) : pre;
}

function idempotencyHash(namespace: "exec" | "resume" | "apply", key: string): string {
  return sha256Hex(`${namespace}:${key}`).slice(0, 32);
}

export type IdempotencyClaimResult =
  | { kind: "claimed"; record: IdempotencyRecord }
  | { kind: "existing"; record: IdempotencyRecord }
  | { kind: "conflict"; record: IdempotencyRecord }
  | { kind: "tombstone"; record: TombstoneRecord };

export function claimIdempotency(
  namespace: "exec" | "resume" | "apply",
  key: string,
  digest: string,
  ids: { runId?: string; operationId?: string },
): IdempotencyClaimResult {
  ensureDir(IDEMPOTENCY_DIR);
  ensureDir(TOMBSTONES_DIR);
  const h = idempotencyHash(namespace, key);
  const tomb = readJson<TombstoneRecord>(path.join(TOMBSTONES_DIR, `${h}.json`));
  if (tomb) return { kind: "tombstone", record: tomb };

  const fp = path.join(IDEMPOTENCY_DIR, `${h}.json`);
  const rec: IdempotencyRecord = {
    namespace, key, requestDigest: digest, runId: ids.runId, operationId: ids.operationId,
    createdAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      publishJsonExclusive(fp, rec);
      return { kind: "claimed", record: rec };
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const existing = readJsonState<IdempotencyRecord>(fp);
      if (existing.state === "missing") continue;
      if (existing.state === "corrupt") throw new Error(`Corrupt idempotency record for key ${key}`);
      return existing.value.requestDigest === digest
        ? { kind: "existing", record: existing.value }
        : { kind: "conflict", record: existing.value };
    }
  }
  throw new Error(`Could not claim idempotency key ${key}`);
}

export function releaseUnstartedIdempotency(namespace: "exec" | "resume" | "apply", key: string, runId?: string): void {
  const fp = path.join(IDEMPOTENCY_DIR, `${idempotencyHash(namespace, key)}.json`);
  const existing = readJson<IdempotencyRecord>(fp);
  if (!existing || (runId && existing.runId !== runId)) return;
  try { unlinkSync(fp); } catch {}
}

export function recycleIdempotencyToTombstone(namespace: "exec" | "resume" | "apply", key: string): void {
  const h = idempotencyHash(namespace, key);
  const fp = path.join(IDEMPOTENCY_DIR, `${h}.json`);
  const existing = readJson<IdempotencyRecord>(fp);
  if (!existing) return;
  writeJsonDurable(path.join(TOMBSTONES_DIR, `${h}.json`), {
    namespace: existing.namespace, key: existing.key, requestDigest: existing.requestDigest,
    runId: existing.runId, recycledAt: new Date().toISOString(),
  } satisfies TombstoneRecord);
  try { unlinkSync(fp); } catch {}
}

export function claimRunLaunch(runDir: string): boolean {
  try {
    mkdirSync(path.join(runDir, "launch.claim"), { mode: 0o700 });
    fsyncDirBestEffort(runDir);
    return true;
  } catch (e: any) {
    if (e?.code === "EEXIST") return false;
    throw e;
  }
}

export function hasLaunchClaim(runDir: string): boolean { return existsSync(path.join(runDir, "launch.claim")); }
export function writeStartedRecord(runDir: string, record: StartedRecord): void { writeJsonDurable(path.join(runDir, "started.json"), record); }
export function readStartedRecord(runDir: string): StartedRecord | null { return readJson<StartedRecord>(path.join(runDir, "started.json")); }

export interface RunSessionFile { sessionId: string; recordedAt: string; source: "live" | "replayed" }
export function writeRunSessionRecord(runDir: string, sessionId: string, source: "live" | "replayed" = "live"): void {
  writeJsonDurable(path.join(runDir, "session.json"), { sessionId, recordedAt: new Date().toISOString(), source } satisfies RunSessionFile);
}
export function readRunSessionRecord(runDir: string): RunSessionFile | null { return readJson<RunSessionFile>(path.join(runDir, "session.json")); }

export interface CancelIntent { ownerNonce?: string; operationId: string; requestedAt: string }
export function writeCancelIntent(runDir: string, ownerNonce?: string): CancelIntent {
  const intent: CancelIntent = { ownerNonce, operationId: randomUUID(), requestedAt: new Date().toISOString() };
  writeJsonDurable(path.join(runDir, "cancel.json"), intent);
  try { writeFileSync(path.join(runDir, "cancel.requested"), intent.requestedAt + "\n", { mode: 0o600 }); } catch {}
  return intent;
}
export function readCancelIntent(runDir: string): CancelIntent | null { return readJson<CancelIntent>(path.join(runDir, "cancel.json")); }

export function resourceKey(resourcePath: string): string { return sha256Hex(resourcePath).slice(0, 24); }
function leaseFilePath(key: string): string { return path.join(LOCKS_DIR, `${key}.json`); }
export function readLease(key: string): LeaseRecord | null { return readJson<LeaseRecord>(leaseFilePath(key)); }

export function inspectLeaseLivenessSync(lease: LeaseRecord | null): Liveness {
  if (!lease) return "gone";
  if (lease.workerPid === process.pid && lease.bootId === currentBootId()) return "alive";
  if (lease.holderKind === "server") {
    return probePidLivenessSync(lease.workerPid, lease.bootId, (c) => commandMatchesServer(c, lease.holderCommand));
  }
  const workerState = probePidLivenessSync(lease.workerPid, lease.bootId, (c) => commandMatchesWorker(c, lease.runId));
  if (workerState === "alive") return "alive";
  const codexState = lease.codexPid
    ? probePidLivenessSync(lease.codexPid, lease.bootId, (c) => commandMatchesCodex(c, lease.runId))
    : "gone";
  return (codexState === "alive" || codexState === "unknown" || workerState === "unknown") ? "unknown" : "gone";
}

export interface OwnedLease { record: LeaseRecord; attachCodexPid: (pid: number) => void; release: () => void }

export function acquireLease(resourcePath: string, runId: string, ownerNonce: string, holderKind: LeaseHolderKind = "worker"): OwnedLease {
  ensureDir(LOCKS_DIR);
  const key = resourceKey(resourcePath);
  const fp = leaseFilePath(key);
  const holderCommand = path.basename(process.argv[1] || process.execPath);
  const rec: LeaseRecord = {
    resourceKey: key, resourcePath, runId, ownerNonce, bootId: currentBootId(),
    workerPid: process.pid, holderKind, holderCommand, createdAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      publishJsonExclusive(fp, rec);
      return {
        record: rec,
        attachCodexPid(pid: number) {
          const cur = readLease(key);
          if (cur && cur.ownerNonce === ownerNonce && cur.runId === runId) writeJsonDurable(fp, { ...cur, codexPid: pid });
        },
        release() {
          const cur = readLease(key);
          if (cur && cur.ownerNonce === ownerNonce && cur.runId === runId) { try { unlinkSync(fp); } catch {} }
        },
      };
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const existingState = readJsonState<LeaseRecord>(fp);
      if (existingState.state === "missing") continue;
      if (existingState.state === "corrupt") { try { unlinkSync(fp); continue; } catch {} }
      const existing = existingState.state === "ok" ? existingState.value : null;
      const live = inspectLeaseLivenessSync(existing);
      if (live === "gone") { try { unlinkSync(fp); continue; } catch {} }
      if (live === "unknown") {
        throw new Error(`Writer liveness unknown for ${resourcePath} (run: ${existing?.runId ?? "unknown"}). Refusing to steal lease; wait or stop writer first.`);
      }
      throw new Error(`Another codex-bridge process holds lease on ${resourcePath} (run: ${existing?.runId ?? "unknown"})`);
    }
  }
  throw new Error(`Could not acquire lease on ${resourcePath}`);
}

export function checkLeaseConflictSync(resourcePath: string): { conflict: false } | { conflict: true; liveness: "alive" | "unknown"; runId?: string; message: string } {
  const key = resourceKey(resourcePath);
  const existing = readLease(key);
  if (!existing) return { conflict: false };
  const live = inspectLeaseLivenessSync(existing);
  if (live === "gone") {
    try { unlinkSync(leaseFilePath(key)); } catch {}
    return { conflict: false };
  }
  return {
    conflict: true, liveness: live, runId: existing.runId,
    message: live === "unknown"
      ? `Writer liveness is unknown on ${resourcePath} (run: ${existing.runId}). Refusing to proceed until writer exits.`
      : `Another codex-bridge process is writing: ${resourcePath} (run: ${existing.runId})`,
  };
}

export function forceReleaseLeaseIfGone(resourcePath: string, expectedRunId: string): boolean {
  const key = resourceKey(resourcePath);
  const existing = readLease(key);
  if (!existing || existing.runId !== expectedRunId || inspectLeaseLivenessSync(existing) !== "gone") return false;
  try { unlinkSync(leaseFilePath(key)); return true; } catch { return false; }
}

export function workspaceDir(workspaceId: string): string { return path.join(WORKSPACES_DIR, workspaceId); }

export function writeWorkspaceMeta(meta: WorkspaceMeta): void {
  const dir = workspaceDir(meta.workspaceId);
  ensureDir(dir);
  writeJsonDurable(path.join(dir, "workspace.json"), meta);
}

export function readWorkspaceMeta(workspaceId: string): WorkspaceMeta | null {
  return readJson<WorkspaceMeta>(path.join(workspaceDir(workspaceId), "workspace.json"));
}

export function updateWorkspaceMeta(workspaceId: string, patch: Partial<WorkspaceMeta>): WorkspaceMeta | null {
  const existing = readWorkspaceMeta(workspaceId);
  if (!existing) return null;
  const next: WorkspaceMeta = { ...existing, ...patch };
  writeWorkspaceMeta(next);
  return next;
}

export function allocateWorkspaceSeq(workspaceId: string): number {
  const existing = readWorkspaceMeta(workspaceId);
  if (!existing) return 1;
  const seq = existing.nextSeq ?? 1;
  writeWorkspaceMeta({ ...existing, nextSeq: seq + 1 });
  return seq;
}

export function listWorkspaceMetas(): WorkspaceMeta[] {
  ensureDir(WORKSPACES_DIR);
  const out: WorkspaceMeta[] = [];
  try {
    for (const name of readdirSync(WORKSPACES_DIR)) {
      const m = readWorkspaceMeta(name);
      if (m) out.push(m);
    }
  } catch {}
  return out;
}

export function sessionFileHash(sessionId: string): string { return sha256Hex(sessionId).slice(0, 24); }
export function readSessionRecord(sessionId: string): SessionRecord | null {
  return readJson<SessionRecord>(path.join(SESSIONS_DIR, `${sessionFileHash(sessionId)}.json`));
}

export function upsertSessionRecord(
  sessionId: string,
  runId: string,
  extra?: Partial<Omit<SessionRecord, "sessionId" | "latestRunId" | "runIds" | "createdAt" | "updatedAt">>,
): SessionRecord {
  ensureDir(SESSIONS_DIR);
  const fp = path.join(SESSIONS_DIR, `${sessionFileHash(sessionId)}.json`);
  const existing = readJson<SessionRecord & { runId?: string }>(fp);
  const now = new Date().toISOString();
  const prevRunIds = existing?.runIds ?? (existing?.runId ? [existing.runId] : []);
  const next: SessionRecord = {
    sessionId, latestRunId: runId,
    runIds: prevRunIds.includes(runId) ? prevRunIds : [...prevRunIds, runId],
    workspaceId: extra?.workspaceId ?? existing?.workspaceId,
    mcpHome: extra?.mcpHome ?? existing?.mcpHome,
    cwd: extra?.cwd ?? existing?.cwd,
    parentGitRoot: extra?.parentGitRoot !== undefined ? extra.parentGitRoot : existing?.parentGitRoot,
    sandbox: extra?.sandbox ?? existing?.sandbox,
    model: extra?.model !== undefined ? extra.model : existing?.model,
    modelSource: extra?.modelSource ?? existing?.modelSource,
    effort: extra?.effort !== undefined ? extra.effort : existing?.effort,
    effortSource: extra?.effortSource ?? existing?.effortSource,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  writeJsonDurable(fp, { ...next, runId });
  return next;
}

export function listSessionRecords(): SessionRecord[] {
  ensureDir(SESSIONS_DIR);
  const out: SessionRecord[] = [];
  try {
    for (const name of readdirSync(SESSIONS_DIR)) {
      if (!name.endsWith(".json")) continue;
      const rec = readJson<SessionRecord & { runId?: string }>(path.join(SESSIONS_DIR, name));
      if (rec?.sessionId) {
        out.push({ ...rec, latestRunId: rec.latestRunId || rec.runId || "", runIds: rec.runIds ?? (rec.runId ? [rec.runId] : []) });
      }
    }
  } catch {}
  return out;
}

export function writeApplyIntent(intent: ApplyIntent): void {
  ensureDir(APPLIES_DIR);
  writeJsonDurable(path.join(APPLIES_DIR, `${intent.operationId}.json`), intent);
}
export function readApplyIntent(operationId: string): ApplyIntent | null { return readJson<ApplyIntent>(path.join(APPLIES_DIR, `${operationId}.json`)); }

export function listApplyIntents(): ApplyIntent[] {
  ensureDir(APPLIES_DIR);
  const out: ApplyIntent[] = [];
  try {
    for (const name of readdirSync(APPLIES_DIR)) {
      if (!name.endsWith(".json")) continue;
      const rec = readJson<ApplyIntent>(path.join(APPLIES_DIR, name));
      if (rec?.operationId) out.push(rec);
    }
  } catch {}
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function findPendingAppliesForTarget(targetHash: string): ApplyIntent[] {
  return listApplyIntents().filter((a) => a.targetHash === targetHash && (a.status === "PREPARED" || a.status === "CONFLICT_DURING_RECOVERY"));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHADOW_REBUILDABLE_DIRS = ["cache", "plugins", "tmp", "shell_snapshots"] as const;

export function dirSizeBytes(targetPath: string, maxDepth = 12): number {
  let st;
  try { st = lstatSync(targetPath); } catch { return 0; }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  if (maxDepth <= 0) return 0;
  let total = 0;
  try {
    for (const e of readdirSync(targetPath, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const child = path.join(targetPath, e.name);
      total += e.isDirectory() ? dirSizeBytes(child, maxDepth - 1) : (() => { try { return lstatSync(child).size; } catch { return 0; } })();
    }
  } catch {}
  return total;
}

function isInsideBridgeBase(target: string): boolean {
  const rel = path.relative(path.resolve(BASE_DIR), path.resolve(target));
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

export function pruneShadowHomeCaches(mcpHome?: string): { prunedDirs: number; reclaimedBytes: number } {
  if (!mcpHome || path.basename(mcpHome) !== "mcp-home" || !isInsideBridgeBase(mcpHome) || !existsSync(mcpHome)) {
    return { prunedDirs: 0, reclaimedBytes: 0 };
  }
  let prunedDirs = 0, reclaimedBytes = 0;
  for (const sub of SHADOW_REBUILDABLE_DIRS) {
    const p = path.join(mcpHome, sub);
    if (!existsSync(p)) continue;
    reclaimedBytes += dirSizeBytes(p);
    try { rmSync(p, { recursive: true, force: true }); prunedDirs++; } catch {}
  }
  return { prunedDirs, reclaimedBytes };
}

export function removeShadowMcpHome(workspaceId: string): number {
  const p = path.join(workspaceDir(workspaceId), "mcp-home");
  if (!isInsideBridgeBase(p) || !existsSync(p)) return 0;
  const bytes = dirSizeBytes(p);
  try { rmSync(p, { recursive: true, force: true }); return bytes; } catch { return 0; }
}

function parseLegacyWtGitDir(wtPath: string): string | null {
  try {
    const dotGit = path.join(wtPath, ".git");
    if (!lstatSync(dotGit).isFile()) return null;
    const m = readFileSync(dotGit, "utf8").match(/^\s*gitdir:\s*(.+?)\s*$/m);
    return m ? (path.isAbsolute(m[1]) ? m[1] : path.resolve(wtPath, m[1])) : null;
  } catch { return null; }
}

export interface GcSummary {
  removedRuns: number; removedWorkspaces: number; removedLegacyWorktrees: number;
  removedSessions: number; removedProjects: number; removedApplies: number;
  removedTombstones: number; removedIdempotency: number; removedStaleLocks: number;
  prunedCacheDirs: number; reclaimedBytes: number;
  preservedRoots: { activeRuns: number; workspaces: number; pendingApplies: number };
}

function sweepJsonFiles<T>(dir: string, visit: (fp: string, rec: T | null, st: Stats) => void): void {
  try {
    ensureDir(dir);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const fp = path.join(dir, name);
      let st: Stats;
      try { st = statSync(fp); } catch { continue; }
      visit(fp, readJson<T>(fp), st);
    }
  } catch {}
}

export function runRootedGc(maxAgeMs = 7 * 24 * 60 * 60 * 1000): GcSummary {
  ensureDir(RUNS_DIR);
  const now = Date.now();
  const tombstoneMaxAgeMs = Math.max(maxAgeMs * 4, 30 * 24 * 60 * 60 * 1000);
  const protectedRuns = new Set<string>(), protectedWorkspaces = new Set<string>(), activeWorkspaces = new Set<string>();
  const protectedLegacyWts = new Set<string>(), protectedMcpHomes = new Set<string>();
  let activeRuns = 0, removedStaleLocks = 0, prunedCacheDirs = 0, reclaimedBytes = 0;

  const pendingApplies = listApplyIntents().filter((a) => a.status === "PREPARED" || a.status === "CONFLICT_DURING_RECOVERY");
  for (const a of pendingApplies) { protectedRuns.add(a.runId); protectedWorkspaces.add(a.workspaceId); }

  sweepJsonFiles<LeaseRecord>(LOCKS_DIR, (fp, lease) => {
    if (!lease) { try { unlinkSync(fp); removedStaleLocks++; } catch {} return; }
    const live = inspectLeaseLivenessSync(lease);
    if (live === "alive" || live === "unknown") {
      protectedRuns.add(lease.runId);
      if (lease.resourcePath?.startsWith("workspace:")) {
        const wsId = lease.resourcePath.slice("workspace:".length);
        protectedWorkspaces.add(wsId);
        activeWorkspaces.add(wsId);
      }
      activeRuns++;
    } else {
      try { unlinkSync(fp); removedStaleLocks++; } catch {}
    }
  });

  for (const s of listSessionRecords()) {
    if (!s.workspaceId) continue;
    const ws = readWorkspaceMeta(s.workspaceId);
    if (!ws || ws.cleanedAt || !existsSync(ws.srcDir)) continue;
    let wsMtime = 0;
    try { wsMtime = statSync(workspaceDir(s.workspaceId)).mtimeMs; } catch {}
    if (now - Math.max(Date.parse(s.updatedAt) || 0, Date.parse(ws.createdAt) || 0, wsMtime) <= maxAgeMs) {
      protectedWorkspaces.add(s.workspaceId);
      if (s.latestRunId) protectedRuns.add(s.latestRunId);
      if (s.mcpHome) protectedMcpHomes.add(s.mcpHome);
    }
  }

  let removedRuns = 0;
  try {
    for (const name of readdirSync(RUNS_DIR)) {
      const runDir = path.join(RUNS_DIR, name);
      let st;
      try { st = lstatSync(runDir); } catch { continue; }
      if (!st.isDirectory() || !UUID_RE.test(name)) {
        if (now - st.mtimeMs > maxAgeMs) { reclaimedBytes += dirSizeBytes(runDir); try { rmSync(runDir, { recursive: true, force: true }); } catch {} }
        continue;
      }
      const hasReview = existsSync(path.join(runDir, "review.json"));
      const meta = readJson<RunMeta>(path.join(runDir, "run.json"));
      const started = readStartedRecord(runDir);
      if (!hasReview) {
        const wLive = probePidLivenessSync(started?.workerPid ?? meta?.workerPid, started?.bootId, (c) => commandMatchesWorker(c, name));
        const cLive = probePidLivenessSync(started?.codexPid ?? meta?.codexPid, started?.bootId, (c) => commandMatchesCodex(c, name));
        if (wLive !== "gone" || cLive !== "gone") {
          protectedRuns.add(name);
          if (meta?.workspaceId) { protectedWorkspaces.add(meta.workspaceId); activeWorkspaces.add(meta.workspaceId); }
          if (meta?.worktreePath) protectedLegacyWts.add(path.resolve(meta.worktreePath));
          if (meta?.mcpHome) protectedMcpHomes.add(meta.mcpHome);
          activeRuns++;
          continue;
        }
      }
      const keepRun = protectedRuns.has(name) || Boolean(meta?.mcpHome && protectedMcpHomes.has(meta.mcpHome)) || (now - st.mtimeMs <= maxAgeMs);
      if (keepRun) {
        if (meta?.workspaceId) protectedWorkspaces.add(meta.workspaceId);
        if (meta?.worktreePath) protectedLegacyWts.add(path.resolve(meta.worktreePath));
        if (hasReview && meta?.mcpHome && (!meta.workspaceId || !activeWorkspaces.has(meta.workspaceId))) {
          const p = pruneShadowHomeCaches(meta.mcpHome);
          prunedCacheDirs += p.prunedDirs; reclaimedBytes += p.reclaimedBytes;
        }
      } else {
        if (meta?.idempotencyKey) recycleIdempotencyToTombstone(meta.resumeSessionId ? "resume" : "exec", meta.idempotencyKey);
        reclaimedBytes += dirSizeBytes(runDir);
        try { rmSync(runDir, { recursive: true, force: true }); removedRuns++; } catch {}
      }
    }
  } catch {}

  let removedWorkspaces = 0;
  try {
    ensureDir(WORKSPACES_DIR);
    for (const name of readdirSync(WORKSPACES_DIR)) {
      const dir = path.join(WORKSPACES_DIR, name);
      let st;
      try { st = lstatSync(dir); } catch { continue; }
      const ws = readWorkspaceMeta(name);
      if (ws?.cleanedAt && !activeWorkspaces.has(name)) {
        const freed = removeShadowMcpHome(name);
        if (freed > 0) { reclaimedBytes += freed; prunedCacheDirs++; }
      }
      if (protectedWorkspaces.has(name)) {
        if (ws && !ws.cleanedAt && !activeWorkspaces.has(name)) {
          const p = pruneShadowHomeCaches(path.join(dir, "mcp-home"));
          prunedCacheDirs += p.prunedDirs; reclaimedBytes += p.reclaimedBytes;
        }
        continue;
      }
      if (ws?.cleanedAt || now - st.mtimeMs > maxAgeMs) {
        reclaimedBytes += dirSizeBytes(dir);
        try { rmSync(dir, { recursive: true, force: true }); removedWorkspaces++; } catch {}
      }
    }
  } catch {}

  let removedLegacyWorktrees = 0;
  try {
    if (existsSync(WT_DIR)) {
      const parentsToPrune = new Set<string>();
      for (const name of readdirSync(WT_DIR)) {
        const wtPath = path.join(WT_DIR, name);
        if (protectedLegacyWts.has(path.resolve(wtPath))) continue;
        let st;
        try { st = lstatSync(wtPath); } catch { continue; }
        const gitdir = st.isDirectory() ? parseLegacyWtGitDir(wtPath) : null;
        const parentGone = gitdir !== null && !existsSync(gitdir);
        if (!parentGone && now - st.mtimeMs <= maxAgeMs) continue;
        reclaimedBytes += dirSizeBytes(wtPath);
        if (gitdir && !parentGone) {
          const parentGitDir = path.resolve(gitdir, "../..");
          if (existsSync(parentGitDir)) {
            try { spawnSync("git", ["--git-dir", parentGitDir, "worktree", "remove", "--force", wtPath], { timeout: 5000, stdio: "ignore" }); } catch {}
            parentsToPrune.add(parentGitDir);
          }
        }
        try { rmSync(wtPath, { recursive: true, force: true }); removedLegacyWorktrees++; } catch {}
      }
      for (const parentGitDir of parentsToPrune) {
        try { spawnSync("git", ["--git-dir", parentGitDir, "worktree", "prune"], { timeout: 5000, stdio: "ignore" }); } catch {}
      }
    }
  } catch {}

  const existingRuns = new Set<string>();
  try { for (const n of readdirSync(RUNS_DIR)) if (UUID_RE.test(n)) existingRuns.add(n); } catch {}
  const existingWorkspaces = new Set<string>();
  try { for (const n of readdirSync(WORKSPACES_DIR)) existingWorkspaces.add(n); } catch {}

  let removedSessions = 0;
  sweepJsonFiles<SessionRecord & { runId?: string }>(SESSIONS_DIR, (fp, rec, st) => {
    const ids = rec ? [...new Set([...(rec.runIds ?? []), rec.latestRunId, rec.runId].filter(Boolean) as string[])] : [];
    const wsAlive = Boolean(rec?.workspaceId && existingWorkspaces.has(rec.workspaceId));
    if (!ids.some((id) => existingRuns.has(id)) && !wsAlive && now - Math.max(Date.parse(rec?.updatedAt || "") || 0, st.mtimeMs) > maxAgeMs) {
      reclaimedBytes += st.size;
      try { unlinkSync(fp); removedSessions++; } catch {}
    }
  });

  let removedProjects = 0;
  sweepJsonFiles<{ runId?: string }>(PROJECTS_DIR, (fp, rec, st) => {
    if (!rec?.runId || !existingRuns.has(rec.runId)) {
      reclaimedBytes += st.size;
      try { unlinkSync(fp); removedProjects++; } catch {}
    }
  });

  let removedApplies = 0;
  const existingApplies = new Set<string>();
  sweepJsonFiles<ApplyIntent>(APPLIES_DIR, (fp, rec, st) => {
    if (rec && (rec.status === "PREPARED" || rec.status === "CONFLICT_DURING_RECOVERY")) {
      existingApplies.add(rec.operationId);
      return;
    }
    if (!rec || now - Math.max(Date.parse(rec.updatedAt || rec.createdAt || "") || 0, st.mtimeMs) > maxAgeMs) {
      reclaimedBytes += st.size;
      try { unlinkSync(fp); removedApplies++; } catch {}
    } else {
      existingApplies.add(rec.operationId);
    }
  });

  let removedIdempotency = 0;
  sweepJsonFiles<IdempotencyRecord>(IDEMPOTENCY_DIR, (fp, rec, st) => {
    if (now - Math.max(Date.parse(rec?.createdAt || "") || 0, st.mtimeMs) <= maxAgeMs) return;
    const alive = rec?.namespace === "apply"
      ? Boolean(rec.operationId && existingApplies.has(rec.operationId))
      : Boolean(rec?.runId && existingRuns.has(rec.runId));
    if (!alive) {
      if (rec) recycleIdempotencyToTombstone(rec.namespace, rec.key);
      else { try { unlinkSync(fp); } catch {} }
      reclaimedBytes += st.size;
      removedIdempotency++;
    }
  });

  let removedTombstones = 0;
  sweepJsonFiles<TombstoneRecord>(TOMBSTONES_DIR, (fp, rec, st) => {
    if (now - Math.max(Date.parse(rec?.recycledAt || "") || 0, st.mtimeMs) > tombstoneMaxAgeMs) {
      reclaimedBytes += st.size;
      try { unlinkSync(fp); removedTombstones++; } catch {}
    }
  });

  return {
    removedRuns, removedWorkspaces, removedLegacyWorktrees, removedSessions, removedProjects,
    removedApplies, removedTombstones, removedIdempotency, removedStaleLocks, prunedCacheDirs, reclaimedBytes,
    preservedRoots: { activeRuns, workspaces: protectedWorkspaces.size, pendingApplies: pendingApplies.length },
  };
}

export interface ObserverClockState {
  lastHrNs: bigint; lastWallMs: number; observedActiveMs: number; idleActiveMs: number;
  observerGaps: number; normalTicksSinceGap: number; sampleIntervalMs: number;
}
export interface ObserverTickResult {
  gapDetected: boolean; canEvaluateBudgets: boolean; observedActiveMs: number; idleActiveMs: number; observerGaps: number;
}

export function createObserverClock(nowHrNs: bigint = process.hrtime.bigint(), nowWallMs: number = Date.now(), sampleIntervalMs = 2000): ObserverClockState {
  return { lastHrNs: nowHrNs, lastWallMs: nowWallMs, observedActiveMs: 0, idleActiveMs: 0, observerGaps: 0, normalTicksSinceGap: 2, sampleIntervalMs };
}

export function recordObserverActivity(clock: ObserverClockState): void { clock.idleActiveMs = 0; }

export function sampleObserverClock(clock: ObserverClockState, nowHrNs: bigint = process.hrtime.bigint(), nowWallMs: number = Date.now()): ObserverTickResult {
  const dm = Number(nowHrNs - clock.lastHrNs) / 1e6;
  const dw = nowWallMs - clock.lastWallMs;
  clock.lastHrNs = nowHrNs;
  clock.lastWallMs = nowWallMs;
  const gapLimit = clock.sampleIntervalMs * 5;
  if (dm < 0 || dm > gapLimit || dw < -1000 || Math.abs(dw - dm) > gapLimit) {
    clock.observerGaps += 1;
    clock.normalTicksSinceGap = 0;
    return {
      gapDetected: true, canEvaluateBudgets: false,
      observedActiveMs: Math.round(clock.observedActiveMs), idleActiveMs: Math.round(clock.idleActiveMs), observerGaps: clock.observerGaps,
    };
  }
  clock.normalTicksSinceGap += 1;
  clock.observedActiveMs += dm;
  clock.idleActiveMs += dm;
  return {
    gapDetected: false, canEvaluateBudgets: clock.normalTicksSinceGap >= 2,
    observedActiveMs: Math.round(clock.observedActiveMs), idleActiveMs: Math.round(clock.idleActiveMs), observerGaps: clock.observerGaps,
  };
}
