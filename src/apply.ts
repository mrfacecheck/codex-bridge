import {
  existsSync, lstatSync, mkdirSync, openSync, closeSync, writeFileSync,
  readFileSync, fsyncSync, chmodSync, renameSync, unlinkSync, readdirSync, rmSync,
} from "fs";
import { createHash, randomBytes, randomUUID } from "crypto";
import path from "path";
import {
  EMPTY_TREE_OID,
  type ApplyIntent, type ApplyIntentEntry, type DiffFile, type FileObjectRef,
  type ObservedPath, type ReviewPacketLike, type RunMeta, type WorkspaceMeta,
} from "./types.js";
import {
  acquireLease, checkLeaseConflictSync, claimIdempotency, findPendingAppliesForTarget,
  fsyncDirBestEffort, listApplyIntents, readApplyIntent, readWorkspaceMeta,
  releaseUnstartedIdempotency, requestDigest, resourceKey, updateWorkspaceMeta, writeApplyIntent,
} from "./state.js";
import {
  captureTreeIntoEvidence, gitBare, isGitRepo, isSensitivePath, normalizeCwd,
  pinTreeInEvidence, readBlobsBatch, snapshotFsSentinel,
} from "./evidence.js";

export type ThreeWayMergeResult =
  | { ok: true; mergedTree: string }
  | { ok: false; conflicts: string[]; message: string };

export function computeThreeWayMerge(evidenceGitDir: string, baseTree: string, oursTree: string, theirsTree: string): ThreeWayMergeResult {
  if (baseTree === theirsTree) return { ok: true, mergedTree: oursTree };
  if (baseTree === oursTree) return { ok: true, mergedTree: theirsTree };
  if (oursTree === theirsTree) return { ok: true, mergedTree: oursTree };

  const mkCommit = (tree: string, parentArgs: string[], msg: string) => {
    const r = gitBare(evidenceGitDir, ["commit-tree", tree, ...parentArgs, "-m", msg]);
    if (r.status !== 0) throw new Error(`commit-tree ${msg} failed: ${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const cbOid = mkCommit(baseTree, [], "merge-base");
  const coOid = mkCommit(oursTree, ["-p", cbOid], "merge-ours");
  const crOid = mkCommit(theirsTree, ["-p", cbOid], "merge-theirs");

  const m = gitBare(evidenceGitDir, ["merge-tree", "--write-tree", coOid, crOid]);
  if (m.status === 0) {
    const mergedTree = m.stdout.trim().split("\n")[0]?.trim();
    if (!mergedTree || !/^[0-9a-f]{40}$/i.test(mergedTree)) throw new Error(`merge-tree returned invalid tree OID: ${JSON.stringify(m.stdout)}`);
    return { ok: true, mergedTree };
  }
  if (m.status === 1) {
    const conflicts = new Set<string>();
    for (const line of m.stdout.split("\n")) {
      const stageMatch = line.match(/^[0-7]{6} [0-9a-f]{40} [123]\t(.+)$/);
      if (stageMatch) conflicts.add(stageMatch[1]);
      const msgMatch = line.match(/^CONFLICT \([^)]+\): .*?\bin\s+(.+)$/);
      if (msgMatch) conflicts.add(msgMatch[1].trim());
    }
    return {
      ok: false, conflicts: [...conflicts],
      message: m.stdout.split("\n").filter((l) => l.startsWith("CONFLICT") || l.startsWith("Auto-merging")).join("\n") || "3-way merge conflict",
    };
  }
  throw new Error(`git merge-tree failed (exit ${m.status}): ${(m.stderr || m.stdout).trim()}`);
}

interface TreeEntry { mode: number; type: string; oid: string; path: string }

function parseLsTreeZ(evidenceGitDir: string, treeOid: string): Map<string, TreeEntry> {
  const map = new Map<string, TreeEntry>();
  if (treeOid === EMPTY_TREE_OID) return map;
  const r = gitBare(evidenceGitDir, ["ls-tree", "-r", "-z", treeOid]);
  if (r.status !== 0) throw new Error(`ls-tree ${treeOid} failed: ${r.stderr.trim()}`);
  for (const rec of r.stdout.split("\0")) {
    const tab = rec.indexOf("\t");
    if (!rec || tab < 0) continue;
    const header = rec.slice(0, tab).split(" "), p = rec.slice(tab + 1);
    if (header.length >= 3 && p) map.set(p, { mode: parseInt(header[0], 8), type: header[1], oid: header[2], path: p });
  }
  return map;
}

const ALLOWED_FILE_MODES = new Set([0o100644, 0o100755]);

function assertSafeRelativePath(rel: string): void {
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || rel.startsWith("/") || rel.startsWith("\\")) {
    throw new Error(`Unsafe target path rejected: ${JSON.stringify(rel)}`);
  }
  for (const seg of rel.split("/")) {
    if (!seg || seg === "." || seg === ".." || seg.toLowerCase() === ".git") {
      throw new Error(`Unsafe path segment rejected in ${JSON.stringify(rel)}`);
    }
  }
}

function assertNoSymlinkEscape(targetDir: string, rel: string): void {
  const parts = rel.split("/");
  let cur = targetDir;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = lstatSync(cur); } catch { break; }
    if (st.isSymbolicLink()) throw new Error(`Refusing to materialize through symlink: ${parts.slice(0, i + 1).join("/")}`);
    if (i < parts.length - 1 && !st.isDirectory()) throw new Error(`Refusing file/directory type swap at ancestor: ${parts.slice(0, i + 1).join("/")}`);
    if (i === parts.length - 1 && st.isDirectory()) throw new Error(`Refusing directory/file type swap at target: ${rel}`);
  }
}

export function observeTargetPath(absPath: string): ObservedPath {
  let st;
  try { st = lstatSync(absPath); }
  catch (e: any) {
    return (e?.code === "ENOENT" || e?.code === "ENOTDIR") ? { kind: "missing" } : { kind: "unreadable", code: String(e?.code || "ERR") };
  }
  if (st.isSymbolicLink()) return { kind: "non_regular", fileType: "symlink" };
  if (st.isDirectory()) return { kind: "non_regular", fileType: "directory" };
  if (!st.isFile()) return { kind: "non_regular", fileType: "other" };
  try {
    const buf = readFileSync(absPath);
    const blob = createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    return { kind: "file", blob, mode: (st.mode & 0o111) !== 0 ? 0o100755 : 0o100644 };
  } catch (e: any) { return { kind: "unreadable", code: String(e?.code || "READ_ERR") }; }
}

export function gitBlobOidOfFile(absPath: string): FileObjectRef | null {
  const obs = observeTargetPath(absPath);
  return obs.kind === "file" ? { blob: obs.blob, mode: obs.mode } : null;
}

function observedMatchesExpected(obs: ObservedPath, expected: FileObjectRef | null): boolean {
  return expected === null ? obs.kind === "missing" : (obs.kind === "file" && obs.blob === expected.blob && obs.mode === expected.mode);
}

export interface MaterializationPlan { entries: ApplyIntentEntry[]; files: DiffFile[]; sensitiveOmitted: string[] }

export function planTreeMaterialization(evidenceGitDir: string, targetDir: string, oursTree: string, mergedTree: string): MaterializationPlan {
  const oursMap = parseLsTreeZ(evidenceGitDir, oursTree), mergedMap = parseLsTreeZ(evidenceGitDir, mergedTree);
  const entries: ApplyIntentEntry[] = [], files: DiffFile[] = [], sensitiveOmitted: string[] = [];
  const lowerSeen = new Map<string, string>();

  for (const p of mergedMap.keys()) {
    const low = p.toLowerCase(), prev = lowerSeen.get(low);
    if (prev && prev !== p) throw new Error(`Case-folding path collision rejected: ${prev} vs ${p}`);
    lowerSeen.set(low, p);
  }

  for (const p of [...new Set([...oursMap.keys(), ...mergedMap.keys()])].sort()) {
    const o = oursMap.get(p) ?? null, m = mergedMap.get(p) ?? null;
    if (o && m && o.oid === m.oid && o.mode === m.mode) continue;
    assertSafeRelativePath(p);
    assertNoSymlinkEscape(targetDir, p);
    if (o && !ALLOWED_FILE_MODES.has(o.mode)) throw new Error(`Unsupported file mode (0${o.mode.toString(8)}) for automatic apply: ${p}`);
    if (m && !ALLOWED_FILE_MODES.has(m.mode)) throw new Error(`Unsupported file mode (0${m.mode.toString(8)}) for automatic apply: ${p}`);
    if (isSensitivePath(p)) sensitiveOmitted.push(p);
    files.push({ status: !o && m ? "A" : o && !m ? "D" : "M", path: p });
    entries.push({ path: p, old: o ? { blob: o.oid, mode: o.mode } : null, next: m ? { blob: m.oid, mode: m.mode } : null });
  }

  if (entries.length > 0 && isGitRepo(targetDir)) {
    const exactHashes = new Map<string, string>();
    for (const [sp, fp] of Object.entries(snapshotFsSentinel(targetDir).snapshot)) {
      if (fp.exists && fp.sha256 && !fp.hashTruncated && fp.size !== undefined) exactHashes.set(`${fp.size}:${fp.sha256}`, sp);
    }
    if (exactHashes.size > 0) {
      const candidates = entries.filter((e) => e.next && !isSensitivePath(e.path));
      const blobs = readBlobsBatch(evidenceGitDir, candidates.map((e) => e.next!.blob));
      for (const entry of candidates) {
        const raw = blobs.get(entry.next!.blob);
        if (!raw) continue;
        const src = exactHashes.get(`${raw.length}:${createHash("sha256").update(raw).digest("hex")}`);
        if (src) sensitiveOmitted.push(`${src} -> ${entry.path} (matches_sensitive_content)`);
      }
    }
  }
  return { entries, files, sensitiveOmitted };
}

function materializeOneEntry(targetDir: string, entry: ApplyIntentEntry, prefetchedBlobs: Map<string, Buffer>): void {
  const abs = path.join(targetDir, entry.path);
  assertSafeRelativePath(entry.path);
  assertNoSymlinkEscape(targetDir, entry.path);
  if (entry.next === null) {
    try { unlinkSync(abs); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
    let dir = path.dirname(abs);
    while (dir.startsWith(targetDir) && dir !== targetDir) {
      try { if (readdirSync(dir).length === 0) rmSync(dir, { recursive: false }); else break; } catch { break; }
      dir = path.dirname(dir);
    }
    return;
  }
  const content = prefetchedBlobs.get(entry.next.blob);
  if (!content) throw new Error(`Missing prefetched blob ${entry.next.blob} for ${entry.path}`);
  const parentDir = path.dirname(abs);
  mkdirSync(parentDir, { recursive: true });
  const tmp = `${abs}.cb-apply.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fileMode = entry.next.mode === 0o100755 ? 0o755 : 0o644;
  const fd = openSync(tmp, "wx", fileMode);
  try { writeFileSync(fd, content); fsyncSync(fd); }
  catch (e) { try { closeSync(fd); } catch {} try { unlinkSync(tmp); } catch {} throw e; }
  closeSync(fd);
  try { chmodSync(tmp, fileMode); } catch {}
  renameSync(tmp, abs);
  fsyncDirBestEffort(parentDir);
}

export function executeOrRecoverApplyIntent(
  intent: ApplyIntent, opts?: { faultAfterIndex?: number },
): { ok: true; intent: ApplyIntent } | { ok: false; intent: ApplyIntent; conflictPath?: string; error: string } {
  if (intent.status === "COMMITTED") return { ok: true, intent };
  const neededBlobs = intent.entries.filter((e) => e.next !== null).map((e) => e.next!.blob);
  const prefetchedBlobs = neededBlobs.length > 0 ? readBlobsBatch(intent.evidenceGitDir, neededBlobs) : new Map<string, Buffer>();

  const markConflict = (conflictPath: string, error: string) => {
    const failed: ApplyIntent = { ...intent, status: "CONFLICT_DURING_RECOVERY", conflictPath, error, updatedAt: new Date().toISOString() };
    writeApplyIntent(failed);
    return { ok: false as const, intent: failed, conflictPath, error };
  };

  for (let i = 0; i < intent.entries.length; i++) {
    const entry = intent.entries[i];
    const current = observeTargetPath(path.join(intent.targetDir, entry.path));
    if (observedMatchesExpected(current, entry.next)) continue;
    if (!observedMatchesExpected(current, entry.old)) {
      const detail = current.kind === "non_regular" ? `unexpected ${current.fileType}`
        : current.kind === "unreadable" ? `unreadable (${current.code})` : "external modification";
      return markConflict(entry.path, `External modification (${detail}) detected on ${entry.path} during apply/recovery; refusing to overwrite.`);
    }
    materializeOneEntry(intent.targetDir, entry, prefetchedBlobs);
    if (opts?.faultAfterIndex !== undefined && i === opts.faultAfterIndex) {
      throw new Error(`Injected apply crash after entry ${i} (${entry.path})`);
    }
  }

  for (const entry of intent.entries) {
    if (!observedMatchesExpected(observeTargetPath(path.join(intent.targetDir, entry.path)), entry.next)) {
      return markConflict(entry.path, `Post-write verification mismatch on ${entry.path}.`);
    }
  }

  const committed: ApplyIntent = { ...intent, status: "COMMITTED", updatedAt: new Date().toISOString() };
  writeApplyIntent(committed);
  if (committed.advanceFrontier !== false && committed.workspaceId) {
    const ws = readWorkspaceMeta(committed.workspaceId);
    if (ws) updateWorkspaceMeta(committed.workspaceId, { appliedWatermarks: { ...ws.appliedWatermarks, [committed.targetHash]: committed.resultTree } });
  }
  return { ok: true, intent: committed };
}

export function prepareApplyIntent(params: {
  operationId?: string; runId: string; workspaceId: string; workspaceSeq?: number;
  scope?: "worktree" | "run"; advanceFrontier?: boolean; targetDir: string; evidenceGitDir: string;
  baseTree: string; oursTree: string; resultTree: string; mergedTree: string; entries: ApplyIntentEntry[];
}): ApplyIntent {
  const now = new Date().toISOString(), operationId = params.operationId ?? randomUUID();
  const intent: ApplyIntent = {
    operationId, runId: params.runId, workspaceId: params.workspaceId, workspaceSeq: params.workspaceSeq,
    scope: params.scope, advanceFrontier: params.advanceFrontier ?? true, targetDir: params.targetDir,
    targetHash: resourceKey(params.targetDir), evidenceGitDir: params.evidenceGitDir, status: "PREPARED",
    baseTree: params.baseTree, oursTree: params.oursTree, resultTree: params.resultTree,
    mergedTree: params.mergedTree, entries: params.entries, createdAt: now, updatedAt: now,
  };
  pinTreeInEvidence(params.evidenceGitDir, params.mergedTree, `refs/codex-bridge/applies/${intent.operationId}`);
  writeApplyIntent(intent);
  return intent;
}

export interface WorkspaceFrontier { tree: string; seq: number; source: "receipt" | "legacy_watermark" | "origin" }

export function resolveWorkspaceFrontier(ws: WorkspaceMeta, targetHash: string): WorkspaceFrontier {
  const committed = listApplyIntents().filter(
    (a) => a.workspaceId === ws.workspaceId && a.targetHash === targetHash && a.status === "COMMITTED" && a.advanceFrontier !== false,
  );
  if (committed.length > 0) {
    let best = committed[0];
    for (let i = 1; i < committed.length; i++) {
      const cur = committed[i], curSeq = cur.workspaceSeq ?? 0, bestSeq = best.workspaceSeq ?? 0;
      if (curSeq > bestSeq || (curSeq === bestSeq && cur.updatedAt >= best.updatedAt)) best = cur;
    }
    return { tree: best.resultTree, seq: best.workspaceSeq ?? 0, source: "receipt" };
  }
  const legacyTree = ws.appliedWatermarks?.[targetHash];
  return legacyTree ? { tree: legacyTree, seq: 0, source: "legacy_watermark" } : { tree: ws.originTree ?? EMPTY_TREE_OID, seq: 0, source: "origin" };
}

export type ApplyRunOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; message: string; details?: Record<string, unknown> };

export function executeWorkspaceApply(params: {
  rid: string; meta: RunMeta; review: ReviewPacketLike; dryRun: boolean; shouldCleanup: boolean;
  allowPartial: boolean; scope: "auto" | "worktree" | "run"; idempotencyKey?: string;
  onCleanup: (meta: RunMeta) => { cleaned: boolean; worktree: string; note?: string; stderr?: string };
}): ApplyRunOutcome {
  const { rid, meta, review, dryRun, shouldCleanup, allowPartial, scope, idempotencyKey, onCleanup } = params;
  if (!meta.workspaceId || !meta.evidenceGitDir || !existsSync(meta.evidenceGitDir) || !meta.parentGitRoot) {
    return { ok: false, message: "Run has no isolated snapshot evidence store; cannot apply.", details: { run_id: rid, isolation: meta.isolation ?? "unknown" } };
  }
  const ws = readWorkspaceMeta(meta.workspaceId);
  if (!ws) return { ok: false, message: "Workspace metadata missing.", details: { run_id: rid, workspace_id: meta.workspaceId } };
  if (!review.after_tree) return { ok: false, message: "Run evidence has no sealed after_tree; cannot apply safely.", details: { run_id: rid } };

  const parentRoot = normalizeCwd(meta.parentGitRoot), targetHash = resourceKey(parentRoot);
  const effectiveScope: "worktree" | "run" = scope === "auto" ? (meta.resumeSessionId ? "worktree" : "run") : scope;

  const wsLeaseConflict = checkLeaseConflictSync(`workspace:${meta.workspaceId}`);
  if (wsLeaseConflict.conflict) return { ok: false, message: wsLeaseConflict.message, details: { run_id: rid, liveness: wsLeaseConflict.liveness } };

  let targetLease;
  try { targetLease = acquireLease(parentRoot, `apply-${rid}`, randomUUID(), "server"); }
  catch (e: any) { return { ok: false, message: e?.message ?? String(e), details: { run_id: rid, parent_git_root: parentRoot } }; }

  let claimedKey = false;
  let opId: string = randomUUID();

  try {
    if (idempotencyKey && !dryRun) {
      const digest = requestDigest({ namespace: "apply", run_id: rid, scope, allow_partial: allowPartial, cleanup: shouldCleanup });
      const claim = claimIdempotency("apply", idempotencyKey, digest, { runId: rid, operationId: opId });
      if (claim.kind === "conflict") return { ok: false, message: "Idempotency key already used for a different apply request.", details: { code: "idempotency_conflict", idempotency_key: idempotencyKey } };
      if (claim.kind === "tombstone") return { ok: false, message: "Idempotency key was recycled after retention expiry; cannot verify prior apply receipt.", details: { code: "idempotency_tombstone", idempotency_key: idempotencyKey } };
      if (claim.kind === "existing") {
        opId = claim.record.operationId ?? opId;
        const prior = readApplyIntent(opId);
        if (prior?.status === "CONFLICT_DURING_RECOVERY") {
          return { ok: false, message: prior.error ?? "Prior apply failed during recovery.", details: { run_id: rid, operation_id: prior.operationId, conflict_path: prior.conflictPath } };
        }
        if (prior?.status === "PREPARED" || prior?.status === "COMMITTED") {
          let recovered = false;
          if (prior.status === "PREPARED") {
            const recRes = executeOrRecoverApplyIntent(prior);
            if (!recRes.ok) return { ok: false, message: recRes.error, details: { run_id: rid, operation_id: prior.operationId, conflict_path: recRes.conflictPath } };
            recovered = true;
          }
          const cleanupRes = shouldCleanup ? onCleanup(meta) : undefined;
          return {
            ok: true,
            payload: {
              applied: prior.entries.length > 0, dry_run: false, idempotent_replay: true, ...(recovered ? { recovered: true } : {}),
              scope: prior.scope ?? effectiveScope, check_ok: true, run_id: rid, operation_id: prior.operationId,
              parent_git_root: parentRoot, base_tree: prior.baseTree, merged_tree: prior.mergedTree,
              ...(cleanupRes ? { cleaned: cleanupRes.cleaned, worktree: cleanupRes.worktree } : {}),
            },
          };
        }
      } else {
        claimedKey = true;
      }
    }

    const releaseKeyIfUnprepared = () => {
      if (claimedKey && idempotencyKey && !dryRun) releaseUnstartedIdempotency("apply", idempotencyKey, rid);
    };

    for (const pIntent of findPendingAppliesForTarget(targetHash)) {
      if (pIntent.status === "CONFLICT_DURING_RECOVERY") {
        releaseKeyIfUnprepared();
        return { ok: false, message: `Unresolved prior apply recovery conflict on ${pIntent.conflictPath}; resolve manually before applying new changes.`, details: { run_id: rid, blocking_operation_id: pIntent.operationId, conflict_path: pIntent.conflictPath } };
      }
      const recRes = executeOrRecoverApplyIntent(pIntent);
      if (!recRes.ok) {
        releaseKeyIfUnprepared();
        return { ok: false, message: `Prior interrupted apply recovery hit external modification: ${recRes.error}`, details: { run_id: rid, blocking_operation_id: pIntent.operationId, conflict_path: recRes.conflictPath } };
      }
    }

    const freshWs = readWorkspaceMeta(meta.workspaceId) ?? ws;
    const frontier = resolveWorkspaceFrontier(freshWs, targetHash);
    const runSeq = meta.workspaceSeq ?? 1, resultTree = review.after_tree;

    if (effectiveScope === "worktree" && frontier.seq > 0 && runSeq < frontier.seq && resultTree !== frontier.tree) {
      releaseKeyIfUnprepared();
      return {
        ok: false,
        message: `Refusing cumulative apply from superseded run (seq ${runSeq} < applied frontier seq ${frontier.seq}). Apply latest turn or pass explicit scope='run'.`,
        details: { code: "stale_run_superseded", run_id: rid, run_seq: runSeq, frontier_seq: frontier.seq },
      };
    }

    const runBeforeTree = review.before_tree ?? freshWs.originTree ?? EMPTY_TREE_OID;
    const baseTree = scope === "run" ? runBeforeTree
      : scope === "worktree" ? frontier.tree
      : (frontier.source !== "origin" ? frontier.tree : (meta.resumeSessionId ? (freshWs.originTree ?? EMPTY_TREE_OID) : runBeforeTree));
    const advanceFrontier = effectiveScope === "worktree" || runBeforeTree === frontier.tree;

    if (baseTree === resultTree) {
      releaseKeyIfUnprepared();
      return { ok: true, payload: { applied: false, dry_run: dryRun, scope: effectiveScope, run_id: rid, reason: "No changes to apply." } };
    }

    const oursTree = captureTreeIntoEvidence(parentRoot, meta.evidenceGitDir, `refs/codex-bridge/ours/${rid}`);
    const merge = computeThreeWayMerge(meta.evidenceGitDir, baseTree, oursTree, resultTree);
    if (!merge.ok) {
      releaseKeyIfUnprepared();
      return {
        ok: true,
        payload: { applied: false, dry_run: dryRun, scope: effectiveScope, check_ok: false, run_id: rid, parent_git_root: parentRoot, conflicts: merge.conflicts, error: merge.message },
      };
    }

    let plan;
    try { plan = planTreeMaterialization(meta.evidenceGitDir, parentRoot, oursTree, merge.mergedTree); }
    catch (e: any) {
      releaseKeyIfUnprepared();
      return { ok: false, message: `Apply rejected by safety policy: ${e?.message ?? String(e)}`, details: { run_id: rid, parent_git_root: parentRoot } };
    }

    if (plan.sensitiveOmitted.length > 0) {
      releaseKeyIfUnprepared();
      return { ok: false, message: "Refusing to apply: candidate changes include sensitive files or sensitive content aliases. Inspect and apply manually.", details: { run_id: rid, sensitive_diff_omitted: plan.sensitiveOmitted } };
    }

    if (plan.entries.length === 0) {
      if (!dryRun && advanceFrontier) {
        executeOrRecoverApplyIntent(prepareApplyIntent({
          operationId: opId, runId: rid, workspaceId: meta.workspaceId, workspaceSeq: runSeq, scope: effectiveScope,
          advanceFrontier: true, targetDir: parentRoot, evidenceGitDir: meta.evidenceGitDir,
          baseTree, oursTree, resultTree, mergedTree: merge.mergedTree, entries: [],
        }));
      } else {
        releaseKeyIfUnprepared();
      }
      const cleanupRes = !dryRun && shouldCleanup ? onCleanup(meta) : undefined;
      return {
        ok: true,
        payload: {
          applied: false, dry_run: dryRun, scope: effectiveScope, check_ok: true, run_id: rid, parent_git_root: parentRoot,
          reason: "Parent checkout already matches candidate changes.",
          ...(cleanupRes ? { cleaned: cleanupRes.cleaned, worktree: cleanupRes.worktree } : {}),
        },
      };
    }

    if (dryRun) {
      return {
        ok: true,
        payload: {
          applied: false, dry_run: true, scope: effectiveScope, check_ok: true, run_id: rid, parent_git_root: parentRoot,
          base_tree: baseTree, merged_tree: merge.mergedTree, files: plan.files, materialization_mode: "single_file_atomic_recoverable",
        },
      };
    }

    const intent = prepareApplyIntent({
      operationId: opId, runId: rid, workspaceId: meta.workspaceId, workspaceSeq: runSeq, scope: effectiveScope,
      advanceFrontier, targetDir: parentRoot, evidenceGitDir: meta.evidenceGitDir,
      baseTree, oursTree, resultTree, mergedTree: merge.mergedTree, entries: plan.entries,
    });
    const execRes = executeOrRecoverApplyIntent(intent);
    if (!execRes.ok) return { ok: false, message: execRes.error, details: { run_id: rid, operation_id: intent.operationId, conflict_path: execRes.conflictPath } };

    const cleanupRes = shouldCleanup ? onCleanup(meta) : undefined;
    return {
      ok: true,
      payload: {
        applied: true, dry_run: false, scope: effectiveScope, check_ok: true, run_id: rid, operation_id: intent.operationId,
        parent_git_root: parentRoot, base_tree: baseTree, merged_tree: merge.mergedTree, files: plan.files,
        frontier_advanced: advanceFrontier, materialization_mode: "single_file_atomic_recoverable",
        ...(cleanupRes ? {
          cleaned: cleanupRes.cleaned, worktree: cleanupRes.worktree,
          ...(cleanupRes.note ? { cleanup_note: cleanupRes.note } : {}),
          ...(cleanupRes.stderr ? { cleanup_stderr: cleanupRes.stderr } : {}),
        } : {}),
      },
    };
  } finally {
    targetLease.release();
  }
}
