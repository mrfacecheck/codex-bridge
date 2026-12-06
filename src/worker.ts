#!/usr/bin/env npx tsx
import { spawn } from "child_process";
import { writeFileSync, openSync, closeSync, readSync, statSync, existsSync, watch } from "fs";
import { randomUUID } from "crypto";
import path from "path";
import {
  DEFAULT_IDLE_ATTENTION,
  type RunMeta, type RunStatus, type Outcome, type TokenUsage, type EventSummary,
  type GitDiffResult, type NoGitResult, type AttentionState, type CommandStats, type PrepareSpec, type StatusFile,
} from "./types.js";
import {
  claimRunLaunch, writeStartedRecord, readStartedRecord, writeRunSessionRecord,
  upsertSessionRecord, acquireLease, currentBootId, readWorkspaceMeta, readCancelIntent,
  createObserverClock, sampleObserverClock, recordObserverActivity, pruneShadowHomeCaches, type OwnedLease,
} from "./state.js";
import {
  CODEX_BINARY, buildCodexEnv, normalizeCwd, resolveExecContext,
  assertSnapshotSafe, initEvidenceStore, captureTreeIntoEvidence, collectEvidenceDiff, listTreePaths,
  snapshotFsSentinel, diffFsSentinel, hasTruncatedSensitiveFp, getWorktreeStatus,
  readCapped, readUtf8Tail, checkJsonlHealth, sanitize, killTree, reapProcessGroup, pushUniqCap,
} from "./evidence.js";
import {
  readRunMeta, updateRunMeta, updateProgress, readProgress, touchActivity, writeHeartbeat,
  writeReviewPacket, updateProjectPointer, isCancelRequested,
} from "./progress.js";
import { createJsonlReducer } from "./events.js";
import { probeCodexCapabilities } from "./grants.js";

process.umask(0o077);

const runDir = process.argv[2];
if (!runDir) { process.stderr.write("worker: runDir argument required\n"); process.exit(1); }

const NETWORK_MARKERS = ["econnrefused", "econnreset", "etimedout", "enetunreach", "enotfound", "fetch failed", "socket hang up", "network", "eproto"];

function persistWorkerSession(sessionId: string, runId: string, cwd: string, meta: RunMeta) {
  upsertSessionRecord(sessionId, runId, {
    workspaceId: meta.workspaceId, mcpHome: meta.mcpHome, cwd, parentGitRoot: meta.parentGitRoot,
    sandbox: meta.sandbox, model: meta.resolvedModel ?? meta.model ?? null, modelSource: meta.modelSource,
    effort: meta.resolvedEffort ?? meta.effort ?? null, effortSource: meta.effortSource,
  });
}

function detectParentEscape(
  parentGitRoot: string, parentStatusBefore: StatusFile[], sandbox: string,
  commands: string[], outsideFileChanges: string[],
): { worktree_escape?: { paths: string[]; evidence: string[] }; concurrent_parent_changes?: { count: number; paths: string[] } } {
  const before = new Set(parentStatusBefore.map((f) => `${f.xy}:${f.path}`));
  const newlyDirty = getWorktreeStatus(parentGitRoot).filter((f) => !before.has(`${f.xy}:${f.path}`));
  const parentRoots = new Set<string>([parentGitRoot]);
  try { parentRoots.add(normalizeCwd(parentGitRoot)); } catch {}
  for (const pr of [...parentRoots]) if (pr.startsWith("/private/")) parentRoots.add(pr.slice("/private".length));

  const cmdEvidence: string[] = [];
  for (const cmd of commands) {
    const isPureRead = /^\s*(?:(?:\/bin\/)?(?:z|ba|da)?sh\s+-[a-z]*c\s+['"]?)?(?:cat|head|tail|less|more|rg|grep|git\s+(?:status|diff|log|show)|ls|stat|wc|file)\b/.test(cmd)
      && !/(?:>|>>|\btee\b)/.test(cmd);
    const directHit = !isPureRead && newlyDirty.some((f) =>
      [...parentRoots].some((pr) => cmd.includes(path.join(pr, f.path))) || (cmd.includes("..") && cmd.includes(f.path)));
    if (directHit) { pushUniqCap(cmdEvidence, cmd.slice(0, 140), 5); continue; }
    if (newlyDirty.length > 0 && [...parentRoots].some((pr) => cmd.includes(pr))) {
      const onlyDepLink = /\bln\s+-[a-z]*s/.test(cmd) && /(?:node_modules|\.venv)/.test(cmd) && !newlyDirty.some((f) => cmd.includes(f.path));
      if (!onlyDepLink && /(?:>|>>|\b(?:rm|mv|cp|touch|tee|install|mkdir|apply_patch|patch|sed\s+-i)\b)/.test(cmd)) {
        pushUniqCap(cmdEvidence, cmd.slice(0, 140), 5);
      }
    }
  }

  const unsandboxed = sandbox === "danger-full-access";
  if (outsideFileChanges.length > 0 || (newlyDirty.length > 0 && (cmdEvidence.length > 0 || unsandboxed))) {
    const escapedPaths = [...new Set([
      ...outsideFileChanges.map((p) => path.relative(parentGitRoot, p)),
      ...newlyDirty.map((f) => f.path),
    ])];
    const evidence: string[] = [];
    if (outsideFileChanges.length > 0) evidence.push("codex_file_change_outside_worktree");
    if (cmdEvidence.length > 0) evidence.push("codex_command_targeted_parent");
    if (unsandboxed && newlyDirty.length > 0) evidence.push("unsandboxed_parent_mutation");
    return { worktree_escape: { paths: escapedPaths.slice(0, 20), evidence } };
  }
  if (newlyDirty.length > 0) {
    return { concurrent_parent_changes: { count: newlyDirty.length, paths: newlyDirty.map((f) => f.path).slice(0, 20) } };
  }
  return {};
}

async function main() {
  const meta = readRunMeta(runDir);
  if (!meta) { process.stderr.write(`worker: run.json not found in ${runDir}\n`); process.exit(1); }
  if (!claimRunLaunch(runDir)) { process.stderr.write(`worker: launch already claimed for ${meta.runId}\n`); process.exit(0); }

  const ownerNonce = meta.ownerNonce || randomUUID();
  writeStartedRecord(runDir, {
    runId: meta.runId, ownerNonce, bootId: currentBootId(), workerPid: process.pid,
    codexVersion: meta.codexVersion, startedAt: new Date().toISOString(),
  });
  updateRunMeta(runDir, { workerPid: process.pid, ownerNonce });
  updateProgress(runDir, { status: "starting", phase: "accepted", liveness: "alive", message: "Worker started" });

  const { runId, cwd: rawCwd, sandbox, task, model, maxDiffChars, allowNonGit, allowLargeUntracked, resumeSessionId } = meta;
  const wallTimeout = typeof meta.timeout === "number" && meta.timeout > 0 ? meta.timeout : null;
  const idleTimeout = typeof meta.idleTimeout === "number" && meta.idleTimeout > 0 ? meta.idleTimeout : null;
  const idleAttentionSeconds = meta.idleAttentionSeconds === null || meta.idleAttentionSeconds === 0
    ? null
    : (typeof meta.idleAttentionSeconds === "number" && meta.idleAttentionSeconds > 0 ? meta.idleAttentionSeconds : DEFAULT_IDLE_ATTENTION);

  let cwd: string;
  try { cwd = normalizeCwd(rawCwd); } catch (e: any) { fail(e.message, meta); return; }

  const { runCwd, gitRoot, gitRepo } = resolveExecContext(cwd);
  const ws = meta.workspaceId ? readWorkspaceMeta(meta.workspaceId) : null;
  const excludedTopDirs = ws?.ephemeralTopDirs ?? meta.ephemeralTopDirs ?? [];
  let lease: OwnedLease | undefined;

  try {
    if (sandbox !== "read-only" || meta.workspaceId) {
      try { lease = acquireLease(meta.workspaceId ? `workspace:${meta.workspaceId}` : gitRoot, runId, ownerNonce, "worker"); }
      catch (e: any) { fail(e.message, meta); return; }
    }

    let prepareResult: { ok: boolean; duration_ms: number; exit_code: number | null; log_path?: string; error?: string } | undefined;
    if (meta.prepare) {
      updateProgress(runDir, { status: "preparing", phase: "preparing", message: `Preparing workspace: ${meta.prepare.command}` });
      prepareResult = await runPrepareStep(meta.prepare, runCwd, runDir);
      if (!prepareResult.ok) {
        const msg = `Workspace prepare failed (${prepareResult.error || `exit ${prepareResult.exit_code}`}). Codex was not invoked.`;
        writeReviewPacket(runDir, {
          run_id: runId, async: false, status: "failed", phase: "terminal", outcome: "failed", liveness: "gone",
          status_detail: "prepare_failed", failure_hint: "prepare_failed", cwd: runCwd, git_root: gitRepo ? gitRoot : undefined,
          workspace_id: meta.workspaceId, workspace_kind: meta.workspaceKind, prepare: prepareResult, error: msg, warnings: [msg],
        });
        updateProgress(runDir, { status: "failed", phase: "terminal", liveness: "gone", message: msg, error: msg });
        return;
      }
    }

    if (gitRepo && !allowLargeUntracked) {
      try { assertSnapshotSafe(gitRoot, 256, 20_000, excludedTopDirs); } catch (e: any) { fail(e.message, meta); return; }
    }

    updateProgress(runDir, { status: "snapshot-before", phase: "preparing", message: "Taking before snapshot" });
    const fsBR = gitRepo ? snapshotFsSentinel(gitRoot) : { snapshot: {}, warnings: [] };
    const fsB = fsBR.snapshot, sw = [...fsBR.warnings], pd = gitRepo ? getWorktreeStatus(gitRoot) : [];

    let evidenceGitDir = meta.evidenceGitDir && existsSync(meta.evidenceGitDir) ? meta.evidenceGitDir : null;
    if (!evidenceGitDir && gitRepo) {
      evidenceGitDir = path.join(runDir, "evidence.git");
      initEvidenceStore(evidenceGitDir);
    }

    let originTree = meta.originTree ?? ws?.originTree ?? null;
    let originPaths: string[] = [], beforeTreeOid: string | null = null;
    if (evidenceGitDir && gitRepo) {
      const targetCaptureDir = meta.workspaceId ? runCwd : gitRoot;
      if (originTree) originPaths = listTreePaths(evidenceGitDir, originTree);
      beforeTreeOid = captureTreeIntoEvidence(targetCaptureDir, evidenceGitDir, `refs/codex-bridge/runs/${runId}/before`, originPaths, excludedTopDirs);
      if (!originTree) { originTree = beforeTreeOid; originPaths = listTreePaths(evidenceGitDir, originTree); }
      updateRunMeta(runDir, { evidenceGitDir, originTree, beforeTree: beforeTreeOid });
    }

    const parentStatusBefore = meta.parentGitRoot ? getWorktreeStatus(meta.parentGitRoot) : [];
    updateProgress(runDir, { status: "running", phase: "running", message: "Starting Codex" });

    const fmp = path.join(runDir, "final-message.md");
    closeSync(openSync(fmp, "a", 0o600));
    let outputSchemaPath: string | undefined;
    if (meta.outputSchema) {
      outputSchemaPath = path.join(runDir, "output-schema.json");
      try { writeFileSync(outputSchemaPath, meta.outputSchema, { mode: 0o600 }); } catch { outputSchemaPath = undefined; }
    }
    const noDaemon = probeCodexCapabilities().noDaemonSupported;
    const ca = buildCodexArgs(runCwd, sandbox, model, fmp, gitRepo, allowNonGit, resumeSessionId, meta.effort, outputSchemaPath, noDaemon);

    const result = await runCodexWorker({
      runId, ownerNonce, args: ca, cwd: runCwd, wallTimeout, idleTimeout, idleAttentionSeconds,
      stdin: task, workerRunDir: runDir, meta, lease, mcpHome: meta.mcpHome,
    });

    if (gitRepo && !allowLargeUntracked) {
      try { assertSnapshotSafe(gitRoot, 256, 20_000, excludedTopDirs); } catch (e: any) {
        writeReviewPacket(runDir, {
          run_id: runId, async: false, status: "failed", phase: "terminal", outcome: "failed", liveness: "gone",
          error: `Codex created large untracked files. ${e.message}`, cwd: runCwd, git_root: gitRoot,
        });
        updateProgress(runDir, { status: "failed", phase: "terminal", liveness: "gone", message: e.message, error: e.message });
        return;
      }
    }

    updateProgress(runDir, { status: "snapshot-after", phase: "sealing", message: "Sealing after snapshot" });
    const fsAR = gitRepo ? snapshotFsSentinel(gitRoot) : { snapshot: {}, warnings: [] };
    const fsA = fsAR.snapshot, fsc = gitRepo ? diffFsSentinel(fsB, fsA) : [];
    const fpTrunc = gitRepo ? (hasTruncatedSensitiveFp(fsB) || hasTruncatedSensitiveFp(fsA)) : false;
    sw.push(...fsAR.warnings);

    updateProgress(runDir, { status: "building-review", phase: "sealing", message: "Building review packet" });
    let afterTreeOid: string | undefined, evidenceSealed = false, evidenceError: string | undefined;
    let gd: GitDiffResult | NoGitResult;
    if (evidenceGitDir && gitRepo && beforeTreeOid) {
      try {
        const targetCaptureDir = meta.workspaceId ? runCwd : gitRoot;
        afterTreeOid = captureTreeIntoEvidence(targetCaptureDir, evidenceGitDir, `refs/codex-bridge/runs/${runId}/after`, originPaths, excludedTopDirs);
        gd = collectEvidenceDiff(evidenceGitDir, targetCaptureDir, beforeTreeOid, afterTreeOid, runDir, maxDiffChars, pd.length, fsB, fsA);
        evidenceSealed = true;
      } catch (e: any) {
        evidenceError = e?.message || String(e);
        gd = { is_git_repo: false, changed: false, summary: `Evidence sealing failed: ${evidenceError}` };
      }
    } else {
      gd = { is_git_repo: false, changed: false, summary: "Non-git directory" };
      evidenceSealed = true;
    }

    const fm = readCapped(fmp, 160_000), ft = fm?.text.trim();
    const output = ft || result.output, oT = ft ? Boolean(fm?.truncated) : result.outputTruncated;
    const w: string[] = [...sw];
    if (evidenceError) w.push(`Evidence capture failed: ${evidenceError}`);

    const escapeCheck = meta.parentGitRoot
      ? detectParentEscape(meta.parentGitRoot, parentStatusBefore, sandbox, result.events.commands, result.outsideFileChanges)
      : {};
    if (escapeCheck.worktree_escape) {
      const ep = escapeCheck.worktree_escape.paths;
      w.push(`WORKTREE ESCAPE: worker modified ${ep.length} path(s) in the parent checkout (${meta.parentGitRoot}): ${ep.slice(0, 10).join(", ")}. These changes are OUTSIDE the run diff.`);
      if ("is_git_repo" in gd && gd.is_git_repo && !gd.risk_flags.includes("worktree_escape")) gd.risk_flags.push("worktree_escape");
    }
    if (!gitRepo) w.push("Non-git directory: no diff captured.");
    if (pd.length > 0 && !meta.workspaceId) w.push(`Worktree had ${pd.length} pre-existing dirty file(s); diff is scoped to this run.`);
    if (fsc.length > 0) w.push(`Ignored sensitive file(s) changed: ${fsc.map((c) => `${c.kind}:${c.path}`).join(", ")}`);
    if (fpTrunc) w.push("Oversized sensitive file(s) exceeded exact hash limit; same-size candidates conservatively omitted, partial-copy detection out of scope.");
    const jh = checkJsonlHealth(result.events, result.sessionId);
    if (jh) w.push(jh);

    const attached = resumeSessionId ? result.sessionId === resumeSessionId : true;
    let packetStatus: RunStatus = resumeSessionId ? (attached ? result.status : "failed") : result.status;
    if (packetStatus === "completed" && !evidenceSealed) packetStatus = "failed";

    const outcome: Outcome = packetStatus === "completed" ? "succeeded"
      : packetStatus === "cancelled" ? "cancelled"
      : packetStatus === "timeout" ? "interrupted" : "failed";
    const partialChanges = packetStatus !== "completed" && "is_git_repo" in gd && gd.changed;
    if (partialChanges) w.push(`${packetStatus} but changes detected on disk. Review git_diff before retrying or reverting.`);

    if (resumeSessionId && !attached) {
      const diag = result.stderr ? ` stderr: ${sanitize(result.stderr.slice(-400).replace(/\s+/g, " "))}` : "";
      w.push(result.sessionId
        ? `Resume verification failed: requested ${resumeSessionId}, got ${result.sessionId}.${diag}`
        : `Resume verification failed: no thread.started emitted.${diag}`);
    }
    if (meta.resumeContextVerified === false) w.push("Resume context is user-provided; cwd/sandbox were not verified from a bridge-created session.");
    if ("is_git_repo" in gd && gd.is_git_repo) {
      const refFlag = gd.risk_flags.find((x) => x.startsWith("sensitive_path_references:"));
      if (refFlag) w.push(`Code references sensitive path(s): ${refFlag.split(":").slice(1).join(":")}`);
    }
    if (packetStatus !== "completed" && !result.reportedUsage) w.push("Token usage unknown: Codex did not emit final turn.completed before termination.");
    if (result.jsonlOverflowCount > 0) w.push(`Codex emitted ${result.jsonlOverflowCount} overlong JSONL line(s) exceeding 2MB; content omitted from parsed output.`);

    let failureHint: string | undefined;
    if (packetStatus === "timeout") {
      failureHint = result.timeoutKind === "idle" ? "idle_timeout" : "wall_timeout";
      w.push(result.timeoutKind === "idle"
        ? `Codex emitted no JSONL activity for ${idleTimeout}s of observed active time (idle_timeout).`
        : `Run reached explicit wall-clock timeout (${wallTimeout}s) while active.`);
    } else if (packetStatus === "failed") {
      if (!evidenceSealed) failureHint = "evidence_sealing_failed";
      else {
        const combined = `${result.stderr} ${result.events.errors.join(" ")}`.toLowerCase();
        if (NETWORK_MARKERS.some((m) => combined.includes(m))) {
          failureHint = "network";
          w.push("Failure appears to be network-related. Check VPN/proxy connectivity before retrying.");
        } else if (!result.sessionId && Object.values(result.events.counts).reduce((a, b) => a + b, 0) === 0) {
          failureHint = "no_response";
          const stderrTail = result.stderr ? ` stderr: ${sanitize(result.stderr.slice(-400).replace(/\s+/g, " "))}` : "";
          w.push(`Codex produced no events.${stderrTail || " Possible causes: network unreachable, API key invalid, or Codex CLI not functional."}`);
        }
      }
    }

    const statusDetail = packetStatus === "timeout"
      ? (result.timeoutKind === "idle"
          ? (partialChanges ? "idle_timeout_with_changes" : "idle_timeout_clean")
          : (partialChanges ? "timeout_with_changes" : "timeout_clean"))
      : packetStatus;

    const packet: Record<string, unknown> = {
      run_id: runId, async: false, session_id: result.sessionId || undefined, session_name: meta.sessionName,
      status: packetStatus, phase: "terminal", outcome, liveness: "gone", status_detail: statusDetail,
      failure_hint: failureHint, partial_changes: partialChanges, cwd: runCwd, git_root: gitRepo ? gitRoot : undefined,
      workspace_id: meta.workspaceId, workspace_seq: meta.workspaceSeq, workspace_kind: meta.workspaceKind,
      deps_status: meta.depsStatus, parent_dirty_at_create: meta.parentDirtyAtCreate,
      duration_ms: result.durationMs, observed_active_ms: result.observedActiveMs, observer_gaps: result.observerGaps,
      timeout: wallTimeout, idle_timeout: idleTimeout, idle_attention_seconds: idleAttentionSeconds,
      output, output_source: ft ? "output-last-message" : "jsonl-agent-message", output_truncated: oT,
      stderr: result.stderr || undefined, stderr_truncated: result.stderrTruncated,
      process: { exit_code: result.exitCode, signal: result.signal },
      reported_usage: result.reportedUsage, ...(result.reportedUsage ? { token_usage: result.reportedUsage } : {}),
      events: result.events, commands: result.commands, attention: result.attention,
      origin_tree: originTree ?? undefined, before_tree: beforeTreeOid ?? undefined, after_tree: afterTreeOid,
      evidence: {
        sealed: evidenceSealed, origin_tree: originTree ?? undefined,
        before_tree: beforeTreeOid ?? undefined, after_tree: afterTreeOid,
        ...(evidenceError ? { error: evidenceError } : {}),
      },
      ...(prepareResult ? { prepare: prepareResult } : {}),
      git_diff: gd, fs_sentinel: fsc.length > 0 ? { watched: "ignored sensitive files", changes: fsc } : undefined,
      warnings: w, ...escapeCheck,
      isolation: meta.isolation, worktree_path: meta.worktreePath, parent_git_root: meta.parentGitRoot ?? undefined,
      model: meta.resolvedModel ?? meta.model ?? null, model_source: meta.modelSource,
      effort: meta.resolvedEffort ?? meta.effort ?? null, effort_source: meta.effortSource, codex_version: meta.codexVersion,
      ...(resumeSessionId ? {
        requested_session_id: resumeSessionId, actual_session_id: result.sessionId || undefined,
        resume_attached: attached, resume_context_verified: Boolean(meta.resumeContextVerified), sandbox,
      } : {}),
    };

    // Strict happens-before ordering: after_tree sealed → SessionRecord persisted → lease released → review.json published.
    if (gitRepo) updateProjectPointer(meta.parentGitRoot || gitRoot, runId);
    if (result.sessionId && attached) persistWorkerSession(result.sessionId, runId, runCwd, meta);
    lease?.release();
    lease = undefined;

    writeReviewPacket(runDir, packet);
    updateProgress(runDir, {
      status: packetStatus, phase: "terminal", liveness: "gone",
      message: packetStatus === "completed" ? "Completed" : `Finished: ${packetStatus}`,
      sessionId: result.sessionId || undefined, elapsedMs: result.durationMs,
      observedActiveMs: result.observedActiveMs, observerGaps: result.observerGaps,
      commands: result.commands, reportedUsage: result.reportedUsage, attention: result.attention, evidenceSealed,
    });
  } finally {
    try { pruneShadowHomeCaches(meta.mcpHome); } catch {}
    lease?.release();
  }
}

function fail(message: string, meta?: RunMeta | null) {
  writeReviewPacket(runDir, {
    run_id: meta?.runId ?? readRunMeta(runDir)?.runId, async: false,
    status: "failed", phase: "terminal", outcome: "failed", liveness: "gone", error: message,
  });
  updateProgress(runDir, { status: "failed", phase: "terminal", liveness: "gone", message, error: message });
}

function runPrepareStep(
  spec: PrepareSpec, cwd: string, workerRunDir: string,
): Promise<{ ok: boolean; duration_ms: number; exit_code: number | null; log_path?: string; error?: string }> {
  const t0 = Date.now(), logPath = path.join(workerRunDir, "prepare.log");
  const timeoutMs = Math.max(5, Math.min(3600, spec.timeout_seconds ?? 120)) * 1000;
  const logFd = openSync(logPath, "a", 0o600);
  return new Promise((resolve) => {
    let settled = false, timedOut = false;
    const child = spawn(spec.command, spec.args ?? [], {
      cwd, stdio: ["ignore", logFd, logFd], env: buildCodexEnv(), detached: process.platform !== "win32",
    });
    try { closeSync(logFd); } catch {}
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    const finish = (ok: boolean, exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reapProcessGroup(child.pid);
      resolve({ ok, duration_ms: Date.now() - t0, exit_code: exitCode, log_path: logPath, error });
    };
    child.on("error", (e) => finish(false, null, e.message));
    child.on("close", (code) => {
      if (timedOut) finish(false, code, `prepare timed out after ${Math.round(timeoutMs / 1000)}s`);
      else finish(code === 0, code, code === 0 ? undefined : `prepare exited ${code}`);
    });
  });
}

function buildCodexArgs(
  runCwd: string, sandbox: string, model: string | undefined, fmp: string,
  gitRepo: boolean, allowNonGit: boolean, resumeSessionId?: string,
  effort?: string, outputSchemaPath?: string, noDaemon = false,
): string[] {
  const prefix = noDaemon ? ["--no-daemon"] : [];
  const ca = resumeSessionId
    ? [...prefix, "exec", "resume", resumeSessionId, "--json", "-c", 'approval_policy="never"', "-o", fmp]
    : [...prefix, "exec", "--json", "--color", "never", "-C", runCwd, "-s", sandbox, "-c", 'approval_policy="never"', "-o", fmp];
  if (!gitRepo && allowNonGit) ca.push("--skip-git-repo-check");
  if (model) ca.push("-m", model);
  if (effort) ca.push("-c", `model_reasoning_effort="${effort}"`);
  if (outputSchemaPath) ca.push("--output-schema", outputSchemaPath);
  ca.push("-");
  return ca;
}

interface WorkerCodexParams {
  runId: string; ownerNonce: string; args: string[]; cwd: string;
  wallTimeout: number | null; idleTimeout: number | null; idleAttentionSeconds: number | null;
  stdin: string; workerRunDir: string; meta: RunMeta; lease?: OwnedLease; mcpHome?: string;
}

interface WorkerCodexResult {
  sessionId: string; status: RunStatus; exitCode: number | null; signal: NodeJS.Signals | null;
  output: string; outputTruncated: boolean; stderr: string; stderrTruncated: boolean;
  reportedUsage: TokenUsage | null; events: EventSummary; commands: CommandStats;
  attention: AttentionState | null; durationMs: number; observedActiveMs: number;
  observerGaps: number; jsonlOverflowCount: number; timeoutKind: "wall" | "idle" | null; outsideFileChanges: string[];
}

function runCodexWorker(params: WorkerCodexParams): Promise<WorkerCodexResult> {
  const { runId, ownerNonce, args, cwd, wallTimeout, idleTimeout, idleAttentionSeconds, stdin, workerRunDir, meta, lease, mcpHome } = params;
  const t0 = Date.now();
  const stdoutPath = path.join(workerRunDir, "codex.stdout.jsonl"), stderrPath = path.join(workerRunDir, "codex.stderr.log");
  const stdoutFd = openSync(stdoutPath, "a", 0o600), stderrFd = openSync(stderrPath, "a", 0o600);
  const localBinDir = path.join(cwd, "node_modules", ".bin");
  const codexEnv = buildCodexEnv({ sandbox: meta.sandbox, extraPathDirs: existsSync(localBinDir) ? [localBinDir] : [] });
  const proc = spawn(CODEX_BINARY, args, {
    cwd, stdio: ["pipe", stdoutFd, stderrFd],
    env: mcpHome ? { ...codexEnv, CODEX_HOME: mcpHome } : codexEnv,
    detached: process.platform !== "win32",
  });
  try { closeSync(stdoutFd); } catch {}
  try { closeSync(stderrFd); } catch {}

  const codexPid = proc.pid;
  if (codexPid) {
    lease?.attachCodexPid(codexPid);
    updateRunMeta(workerRunDir, { codexPid });
    const started = readStartedRecord(workerRunDir);
    if (started) writeStartedRecord(workerRunDir, { ...started, codexPid });
  }

  return new Promise<WorkerCodexResult>((resolve) => {
    let sidPersisted = false, stdoutOffset = 0, cancelReq = false, timeoutReq = false, settled = false;
    let timeoutKind: "wall" | "idle" | null = null;
    let hardKillTimer: ReturnType<typeof setTimeout> | undefined, wallTimer: ReturnType<typeof setTimeout> | undefined;
    let currentAttention: AttentionState | null = null;
    let idleAttentionRaised = false, noResponseRaised = false;
    const repeatedFailRaisedFor = new Set<string>();
    const SAMPLE_INTERVAL_MS = 2000;
    const clock = createObserverClock(process.hrtime.bigint(), Date.now(), SAMPLE_INTERVAL_MS);

    const scheduleHardKill = () => {
      if (hardKillTimer) return;
      hardKillTimer = setTimeout(() => killTree(proc, "SIGKILL"), 5000);
      hardKillTimer.unref?.();
    };

    const raiseAttention = (code: AttentionState["code"], message: string) => {
      const cur = readProgress(workerRunDir);
      const att: AttentionState = {
        code, revision: (cur?.revision ?? cur?.seq ?? 0) + 1,
        message: sanitize(message), raisedAt: new Date().toISOString(),
      };
      currentAttention = att;
      updateProgress(workerRunDir, {
        status: cancelReq ? "cancelling" : "running", phase: "running", message: att.message, attention: att,
        sessionId: reducer.sessionId || undefined, elapsedMs: Date.now() - t0,
        observedActiveMs: Math.round(clock.observedActiveMs), idleActiveMs: Math.round(clock.idleActiveMs),
        observerGaps: clock.observerGaps, commands: reducer.commands, reportedUsage: reducer.reportedUsage,
      });
    };

    const onP = (m: string, isRealActivity = true) => {
      if (isRealActivity) { recordObserverActivity(clock); idleAttentionRaised = false; }
      updateProgress(workerRunDir, {
        status: cancelReq ? "cancelling" : "running", phase: "running", message: sanitize(m),
        sessionId: reducer.sessionId || undefined, elapsedMs: Date.now() - t0,
        observedActiveMs: Math.round(clock.observedActiveMs), idleActiveMs: Math.round(clock.idleActiveMs),
        observerGaps: clock.observerGaps, commands: reducer.commands, reportedUsage: reducer.reportedUsage,
        ...(isRealActivity ? { lastActivityAt: new Date().toISOString() } : {}),
      });
    };

    const reducer = createJsonlReducer({
      cwd, resolvePath: normalizeCwd,
      onNotify(note) {
        recordObserverActivity(clock);
        idleAttentionRaised = false;
        if (note.kind === "session_started") {
          if (!sidPersisted) {
            sidPersisted = true;
            writeRunSessionRecord(workerRunDir, note.sessionId, "live");
            persistWorkerSession(note.sessionId, runId, cwd, meta);
          }
          return;
        }
        if (note.kind === "progress") { onP(note.message, true); return; }
        if (note.kind === "touch_only") {
          touchActivity(workerRunDir, Date.now() - t0, {
            observedActiveMs: Math.round(clock.observedActiveMs), idleActiveMs: 0,
            observerGaps: clock.observerGaps, commands: reducer.commands, reportedUsage: reducer.reportedUsage,
          });
          return;
        }
        if (note.kind === "command_failed") {
          const combined = `${note.command}\n${note.aggregatedOutput}`;
          const mentionsBrowser = /\/Applications\/[^"'`\s]*\.app|Google Chrome|Brave Browser|Microsoft Edge|Safari\.app|Chromium\.app|ms-playwright|\.cache\/puppeteer|HOST_VISUAL_QA_REQUIRED/i.test(combined);
          const hasAbort = note.exitCode === 134 || /\bSIGABRT\b|Abort trap: 6|_RegisterApplication|Operation not permitted|Permission denied|\bEPERM\b/i.test(note.aggregatedOutput);
          if (process.platform === "darwin" && meta.sandbox !== "danger-full-access" && mentionsBrowser
            && (hasAbort || note.aggregatedOutput.includes("HOST_VISUAL_QA_REQUIRED")) && !repeatedFailRaisedFor.has("sandbox_gui_crash")) {
            repeatedFailRaisedFor.add("sandbox_gui_crash");
            raiseAttention("sandbox_gui_crash", `HOST_VISUAL_QA_REQUIRED (non-retryable): macOS sandboxed worker cannot execute GUI browsers (exit ${note.exitCode}): ${note.command.slice(0, 160)}`);
          }
          const fp = `${note.command}:${note.exitCode}`;
          if (note.failCount >= 3 && !repeatedFailRaisedFor.has(fp)) {
            repeatedFailRaisedFor.add(fp);
            raiseAttention("repeated_failure", `Command failed ${note.failCount} times (exit ${note.exitCode}): ${note.command}`);
          }
        }
      },
    });

    const drainStdoutFile = (finalFlush = false) => {
      let size = 0;
      try { size = statSync(stdoutPath).size; } catch { return; }
      if (size > stdoutOffset) {
        const fd = openSync(stdoutPath, "r");
        try {
          const chunkBuf = Buffer.alloc(65536);
          while (stdoutOffset < size) {
            const n = readSync(fd, chunkBuf, 0, Math.min(chunkBuf.length, size - stdoutOffset), stdoutOffset);
            if (n <= 0) break;
            stdoutOffset += n;
            reducer.feedChunk(chunkBuf.subarray(0, n));
          }
        } finally { closeSync(fd); }
      }
      if (finalFlush) reducer.flush({ dropIncompleteTail: false });
    };

    const checkCancel = () => {
      if (cancelReq || settled || !isCancelRequested(workerRunDir)) return;
      const intent = readCancelIntent(workerRunDir);
      if (intent?.ownerNonce && intent.ownerNonce !== ownerNonce) return;
      cancelReq = true;
      onP("Cancellation requested", false);
      killTree(proc, "SIGTERM");
      scheduleHardKill();
    };

    let dirWatcher: ReturnType<typeof watch> | undefined;
    try {
      dirWatcher = watch(workerRunDir, { persistent: false }, (_ev, filename) => {
        if (settled || !filename) return;
        const f = String(filename);
        if (f === "codex.stdout.jsonl") drainStdoutFile(false);
        else if (f === "cancel.json" || f === "cancel.requested") checkCancel();
      });
      dirWatcher.on("error", () => { try { dirWatcher?.close(); } catch {} dirWatcher = undefined; });
    } catch {}

    const tailTimer = setInterval(() => {
      if (!settled) { drainStdoutFile(false); checkCancel(); }
    }, dirWatcher ? 1000 : 150);
    tailTimer.unref?.();

    const effectiveSampleMs = Math.min(idleTimeout ?? Infinity, idleAttentionSeconds ?? Infinity) < 10 ? 500 : SAMPLE_INTERVAL_MS;
    clock.sampleIntervalMs = effectiveSampleMs;

    const observerTimer = setInterval(() => {
      if (settled) return;
      drainStdoutFile(false);
      const tick = sampleObserverClock(clock), cmds = reducer.commands;
      writeHeartbeat(workerRunDir, {
        elapsedMs: Date.now() - t0, observedActiveMs: tick.observedActiveMs,
        idleActiveMs: tick.idleActiveMs, observerGaps: tick.observerGaps, commands: cmds,
      });
      if (!tick.canEvaluateBudgets) return;
      if (reducer.jsonlEventCount === 0 && !noResponseRaised && tick.observedActiveMs >= 30_000) {
        noResponseRaised = true;
        const stderrHint = readUtf8Tail(stderrPath, 500);
        const detail = stderrHint ? ` stderr: ${sanitize(stderrHint.replace(/\s+/g, " "))}` : " Possible network/API issue — check VPN/proxy.";
        raiseAttention("no_response", `No JSONL events from Codex after 30s.${detail}`);
      }
      if (idleTimeout !== null && tick.idleActiveMs >= idleTimeout * 1000) {
        timeoutReq = true; timeoutKind = "idle";
        onP(`Idle timeout after ${idleTimeout}s without Codex activity`, false);
        killTree(proc, "SIGTERM"); scheduleHardKill();
        return;
      }
      if (idleAttentionSeconds !== null && !idleAttentionRaised && tick.idleActiveMs >= idleAttentionSeconds * 1000) {
        idleAttentionRaised = true;
        const mins = Math.max(1, Math.round(tick.idleActiveMs / 60_000));
        const contextNote = cmds.activeCommand ? `In-flight command still running: ${cmds.activeCommand}.` : "No local command in flight.";
        raiseAttention("idle_silence", `No new Codex JSONL events for ${mins}min (${Math.round(tick.idleActiveMs / 1000)}s active observation). ${contextNote} Decide whether to keep waiting or stop.`);
      }
    }, effectiveSampleMs);
    observerTimer.unref?.();

    if (wallTimeout !== null) {
      wallTimer = setTimeout(() => {
        if (settled) return;
        timeoutReq = true; timeoutKind = "wall";
        onP(`Wall-clock timeout after ${wallTimeout}s`, false);
        killTree(proc, "SIGTERM"); scheduleHardKill();
      }, wallTimeout * 1000);
    }

    const finishProcess = (ec: number | null, sg: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (wallTimer) clearTimeout(wallTimer);
      clearInterval(tailTimer);
      clearInterval(observerTimer);
      if (hardKillTimer) { clearTimeout(hardKillTimer); hardKillTimer = undefined; }
      try { dirWatcher?.close(); } catch {}

      drainStdoutFile(true);
      const verdict = reducer.computeVerdict({
        exitCode: ec, signal: sg, cancelTriggered: cancelReq,
        cancelRequestedOnDisk: isCancelRequested(workerRunDir), timeoutKind: timeoutReq ? timeoutKind : null,
      });
      reapProcessGroup(codexPid);
      const stderrRead = readCapped(stderrPath, 80_000);
      resolve({
        sessionId: verdict.facts.sessionId, status: verdict.status, exitCode: ec, signal: sg,
        output: verdict.facts.output, outputTruncated: verdict.facts.outputTruncated,
        stderr: (stderrRead?.text ?? "").trim(), stderrTruncated: Boolean(stderrRead?.truncated),
        reportedUsage: verdict.facts.reportedUsage, events: verdict.facts.events, commands: verdict.facts.commands,
        attention: currentAttention, durationMs: Date.now() - t0,
        observedActiveMs: Math.round(clock.observedActiveMs), observerGaps: clock.observerGaps,
        jsonlOverflowCount: verdict.facts.jsonlOverflowCount, timeoutKind: timeoutReq ? timeoutKind : null,
        outsideFileChanges: verdict.facts.outsideFileChanges,
      });
    };

    proc.stdin!.on("error", () => {});
    proc.stdin!.write(stdin);
    proc.stdin!.end();
    checkCancel();

    if (meta.resumeSessionId) {
      setTimeout(() => {
        if (settled) return;
        drainStdoutFile(false);
        if (!reducer.sessionId) {
          onP("Resume verification timed out: no thread.started emitted within 15s", false);
          killTree(proc, "SIGTERM"); scheduleHardKill();
        }
      }, 15_000).unref?.();
    }

    proc.on("error", (e) => {
      try { writeFileSync(stderrPath, `Spawn error: ${e.message}\n`, { flag: "a", mode: 0o600 }); } catch {}
      finishProcess(null, null);
    });
    proc.on("close", (code, sig) => finishProcess(code, sig));
  });
}

main().catch((e) => {
  try { fail(`Worker crash: ${e?.message ?? String(e)}`); } catch {}
  process.exit(1);
});
