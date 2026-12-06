/**
 * Deterministic Seeded Property-Based & Counterexample Regression Matrix for codex-bridge v3.3.
 *
 * Fixed regression seeds:
 * - 0x1A110001: Atomic link(2) exclusive leases & server/worker holder identity exclusivity
 * - 0x1A110002: Multi-turn 3-way merge & monotonic receipt-projected frontier vs reference model
 * - 0x1A110003: Linearizable apply idempotency & crash-point recovery (never lies applied:true)
 * - 0x1A110004: ObservedPath type-swap & symlink-at-deletion-target protection
 * - 0x1A110005: Raw-index evidence exactness (CRLF/filters/gitignore), parent-GC immunity & warm speedup
 * - 0x1A110006: JsonlStreamReducer UTF-8 chunk isomorphism, recovered reconnects, >16MiB replay & ObserverClock
 * - End-to-end MCP regressions: read-only worktree snapshot, safe node_modules mount, resume model inheritance, reconnect apply
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync, rmSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync,
	symlinkSync, realpathSync, lstatSync, readdirSync, unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { spawnBridge, makeRepo, git, setStubControl as _setStubControl } from "./helpers.mjs";

const HOME = realpathSync(mkdtempSync(join(tmpdir(), "cb-prop-home-")));
process.env.CODEX_BRIDGE_HOME = HOME;
const setStubControl = (ctl) => _setStubControl(ctl, HOME);

const state = await import("../dist/state.js");
const evidence = await import("../dist/evidence.js");
const applyMod = await import("../dist/apply.js");
const progress = await import("../dist/progress.js");
const eventsMod = await import("../dist/events.js");

function makePrng(seed) {
	let x = seed >>> 0;
	if (x === 0) x = 0x9e3779b9;
	const nextU32 = () => {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		return x >>> 0;
	};
	return {
		u32: nextU32,
		int(min, maxInclusive) {
			return min + (nextU32() % (maxInclusive - min + 1));
		},
		bool(prob = 0.5) {
			return (nextU32() / 0x100000000) < prob;
		},
		pick(arr) {
			return arr[nextU32() % arr.length];
		},
	};
}

const tempDirs = [HOME];
function mkTmp(prefix = "cb-prop-") {
	const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(d);
	return d;
}

let bridge;
let baseRepo;

before(async () => {
	baseRepo = realpathSync(makeRepo());
	tempDirs.push(baseRepo);
	bridge = spawnBridge({ CODEX_BRIDGE_HOME: HOME });
	await bridge.init();
});

after(() => {
	bridge.close();
	setStubControl({});
	for (const d of tempDirs) {
		try { rmSync(d, { recursive: true, force: true }); } catch {}
	}
	try { unlinkSync(join(tmpdir(), "cb-stub-codex-control.json")); } catch {}
});

// ── Seed 0x1A110001: Atomic Lease & Server/Worker Identity Exclusivity ─────────
test("property [0x1A110001]: atomic linkSync leases prevent 0-byte windows, preserve server apply locks, and honor unknown liveness", async () => {
	const rng = makePrng(0x1A110001);
	const target = mkTmp("cb-lease-res-");
	const key = state.resourceKey(target);
	const lockFile = join(state.LOCKS_DIR, `${key}.json`);

	for (let iter = 0; iter < 50; iter++) {
		const holderKind = rng.bool() ? "server" : "worker";
		const runId = holderKind === "server" ? `apply-${randomUUID()}` : randomUUID();
		const nonce = `nonce-${iter}`;

		// Only assign leases whose PID matches current test runner for "server" holderKind
		if (holderKind === "server") {
			const owned = state.acquireLease(target, runId, nonce, "server");
			// Lock file on disk must ALWAYS be non-empty, valid JSON with mode 0600
			const raw = readFileSync(lockFile, "utf8");
			assert.ok(raw.length > 20, `iteration ${iter}: lock file must never be empty`);
			const parsed = JSON.parse(raw);
			assert.equal(parsed.holderKind, "server");

			// Second contender MUST NOT steal an active server apply lease (Pro Counterexample #1!)
			assert.throws(
				() => state.acquireLease(target, `apply-${randomUUID()}`, "contender", "server"),
				/holds lease/,
				`iteration ${iter}: active server apply lease must never be stolen`,
			);
			assert.throws(
				() => state.acquireLease(target, randomUUID(), "contender-w", "worker"),
				/holds lease/,
				`iteration ${iter}: worker must not steal active server apply lease`,
			);
			owned.release();
			assert.equal(existsSync(lockFile), false);
		} else {
			// Seed dead PID with stale bootId → must be reclaimed cleanly
			state.publishJsonExclusive(lockFile, {
				resourceKey: key,
				resourcePath: target,
				runId,
				ownerNonce: nonce,
				bootId: rng.bool() ? "stale-boot-id" : state.currentBootId(),
				workerPid: 2 ** 22 + rng.int(100, 9000),
				holderKind: "worker",
				createdAt: new Date().toISOString(),
			});
			const reclaimed = state.acquireLease(target, `apply-${randomUUID()}`, "reclaimer", "server");
			assert.equal(state.readLease(key).ownerNonce, "reclaimer");
			reclaimed.release();
		}
	}

	// 30-way parallel idempotency claim burst: zero Corrupt idempotency errors, 1 winner
	const idemKey = `burst-${randomUUID()}`;
	const digest = state.requestDigest({ op: "burst", n: 42 });
	const burst = await Promise.all(
		Array.from({ length: 30 }, () => Promise.resolve(state.claimIdempotency("apply", idemKey, digest, { operationId: randomUUID() }))),
	);
	assert.equal(burst.filter((b) => b.kind === "claimed").length, 1);
	assert.equal(burst.filter((b) => b.kind === "existing").length, 29);
});

// ── Seed 0x1A110002: Multi-Turn 3-Way Merge & Monotonic Frontier Model ─────────
test("property [0x1A110002]: multi-turn 3-way merge matches reference model, scope='run' never skips unapplied turns, stale apply rejected, and parent .git/index is untouched", () => {
	const rng = makePrng(0x1A110002);
	const files = ["a.txt", "b.txt", "c.txt", "sub/d.txt"];

	for (let trial = 0; trial < 20; trial++) {
		const parent = mkTmp(`cb-mmodel-${trial}-`);
		git(parent, "init", "-q");
		git(parent, "config", "user.email", "t@t");
		git(parent, "config", "user.name", "t");

		const initialMap = new Map();
		for (const f of files) {
			const v = `init-${f}-${trial}\n`;
			mkdirSync(join(parent, f, ".."), { recursive: true });
			writeFileSync(join(parent, f), v);
			initialMap.set(f, v);
		}
		git(parent, "add", "-A");
		git(parent, "commit", "-qm", "init");

		// Stage an extra file in parent .git/index and verify index bytes never change across applies!
		writeFileSync(join(parent, "STAGED_GUARD.txt"), `staged-${trial}\n`);
		git(parent, "add", "STAGED_GUARD.txt");
		const indexBytesBefore = readFileSync(join(parent, ".git", "index"));

		const wsId = randomUUID();
		const ws = evidence.createSnapshotWorkspace(parent, wsId, "HEAD", { deps: "none" });
		const srcState = new Map(initialMap);
		const parentState = new Map(initialMap);
		let frontierState = new Map(initialMap);
		let frontierSeq = 0;

		const turns = [];
		const turnCount = rng.int(2, 4);
		for (let seq = 1; seq <= turnCount; seq++) {
			const runId = randomUUID();
			const runDir = progress.createRunDir(runId);
			const beforeTree = evidence.captureTreeIntoEvidence(ws.srcDir, ws.evidenceGitDir, `refs/codex-bridge/runs/${runId}/before`);

			// Mutate 1 distinct file per turn in workspace so cherry-picks and cumulative merges are deterministic
			const targetFile = files[(seq - 1) % files.length];
			const nextVal = `turn-${seq}-val-${rng.int(1, 999)}\n`;
			writeFileSync(join(ws.srcDir, targetFile), nextVal);
			srcState.set(targetFile, nextVal);

			const afterTree = evidence.captureTreeIntoEvidence(ws.srcDir, ws.evidenceGitDir, `refs/codex-bridge/runs/${runId}/after`);
			const assignedSeq = state.allocateWorkspaceSeq(wsId);
			assert.equal(assignedSeq, seq);

			const meta = {
				runId,
				cwd: ws.srcDir,
				gitRoot: ws.srcDir,
				sandbox: "workspace-write",
				task: `turn-${seq}`,
				sessionName: `s-${trial}`,
				maxDiffChars: 5000,
				allowNonGit: false,
				allowLargeUntracked: false,
				dangerAck: false,
				createdAt: new Date().toISOString(),
				isolation: "worktree",
				workspaceId: wsId,
				workspaceSeq: seq,
				workspaceKind: "snapshot",
				worktreePath: ws.srcDir,
				parentGitRoot: parent,
				evidenceGitDir: ws.evidenceGitDir,
				originTree: ws.originTree,
				beforeTree,
				...(seq > 1 ? { resumeSessionId: `sid-${trial}` } : {}),
			};
			progress.writeRunMeta(runDir, meta);
			const review = {
				run_id: runId,
				status: "completed",
				origin_tree: ws.originTree,
				before_tree: beforeTree,
				after_tree: afterTree,
			};
			progress.writeReviewPacket(runDir, review);
			turns.push({ seq, runId, meta, review, targetFile, nextVal, snapshotAfter: new Map(srcState) });
		}

		// Pattern A (even trials): skip Turn 1, cherry-pick Turn 2 with scope='run', then cumulative apply Turn N!
		// Must preserve Turn 1's change on cumulative apply (Pro Counterexample #4a!).
		if (trial % 2 === 0 && turns.length >= 2) {
			const t2 = turns[1];
			const rCherry = applyMod.executeWorkspaceApply({
				rid: t2.runId, meta: t2.meta, review: t2.review,
				dryRun: false, shouldCleanup: false, allowPartial: false, scope: "run",
				onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
			});
			assert.equal(rCherry.ok, true, JSON.stringify(rCherry));
			assert.equal(rCherry.payload.frontier_advanced, false, "skipping Turn 1 with scope='run' must NOT advance cumulative frontier");
			parentState.set(t2.targetFile, t2.nextVal);

			for (const f of files) {
				assert.equal(readFileSync(join(parent, f), "utf8"), parentState.get(f));
			}

			// Now apply final turn cumulatively (scope='worktree'): Turn 1's skipped edit MUST land too!
			const tLast = turns[turns.length - 1];
			const rCum = applyMod.executeWorkspaceApply({
				rid: tLast.runId, meta: tLast.meta, review: tLast.review,
				dryRun: false, shouldCleanup: false, allowPartial: false, scope: "worktree",
				onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
			});
			assert.equal(rCum.ok, true, JSON.stringify(rCum));
			assert.equal(rCum.payload.applied, true);
			frontierState = new Map(tLast.snapshotAfter);
			frontierSeq = tLast.seq;
			for (const [k, v] of frontierState) parentState.set(k, v);

			for (const f of files) {
				assert.equal(readFileSync(join(parent, f), "utf8"), parentState.get(f), `trial ${trial} file ${f} mismatch after cumulative apply`);
			}

			// Attempting cumulative apply of superseded Turn 1 MUST be rejected (Pro Counterexample #4b!)
			const staleAttempt = applyMod.executeWorkspaceApply({
				rid: turns[0].runId, meta: turns[0].meta, review: turns[0].review,
				dryRun: false, shouldCleanup: false, allowPartial: false, scope: "worktree",
				onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
			});
			assert.equal(staleAttempt.ok, false);
			assert.equal(staleAttempt.details?.code, "stale_run_superseded");
			assert.ok(frontierSeq >= 2);
		} else {
			// Pattern B (odd trials): parent already manually made Turn 1's exact edit (0-entry no-op apply),
			// then human modifies Turn 1's file in parent, then Turn 2 applies!
			const t1 = turns[0];
			writeFileSync(join(parent, t1.targetFile), t1.nextVal);
			const rNoop = applyMod.executeWorkspaceApply({
				rid: t1.runId, meta: t1.meta, review: t1.review,
				dryRun: false, shouldCleanup: false, allowPartial: false, scope: "auto",
				onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
			});
			assert.equal(rNoop.ok, true);
			assert.equal(rNoop.payload.applied, false);
			// Human tweaks Turn 1's file after Turn 1 frontier was recorded via zero-entry receipt!
			const humanEdit = `human-override-${trial}\n`;
			writeFileSync(join(parent, t1.targetFile), humanEdit);

			const t2 = turns[1];
			const r2 = applyMod.executeWorkspaceApply({
				rid: t2.runId, meta: t2.meta, review: t2.review,
				dryRun: false, shouldCleanup: false, allowPartial: false, scope: "auto",
				onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
			});
			assert.equal(r2.ok, true, JSON.stringify(r2));
			assert.equal(readFileSync(join(parent, t1.targetFile), "utf8"), humanEdit, "zero-entry receipt must advance frontier so human post-Turn-1 edit survives Turn 2");
			assert.equal(readFileSync(join(parent, t2.targetFile), "utf8"), t2.nextVal);
		}

		// Parent .git/index raw bytes MUST be 100% bit-for-bit untouched!
		const indexBytesAfter = readFileSync(join(parent, ".git", "index"));
		assert.equal(Buffer.compare(indexBytesBefore, indexBytesAfter), 0, "parent .git/index bytes must never be mutated by apply");
	}
});

// ── Seed 0x1A110003: Linearizable Apply Idempotency & Crash Recovery ───────────
test("property [0x1A110003]: apply idempotency never fabricates applied:true before COMMITTED and recovers partial crashes", () => {
	const parent = mkTmp("cb-idem-parent-");
	git(parent, "init", "-q");
	git(parent, "config", "user.email", "t@t");
	git(parent, "config", "user.name", "t");
	writeFileSync(join(parent, "BASE.txt"), "base\n");
	execFileSync("git", ["-c", "core.safecrlf=false", "add", "-A"], { cwd: parent, stdio: "ignore" });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: parent, stdio: "ignore" });

	const wsId = randomUUID();
	const ws = evidence.createSnapshotWorkspace(parent, wsId, "HEAD", { deps: "none" });
	const runId = randomUUID();
	const runDir = progress.createRunDir(runId);
	const beforeTree = evidence.captureTreeIntoEvidence(ws.srcDir, ws.evidenceGitDir, `refs/codex-bridge/runs/${runId}/before`);
	writeFileSync(join(ws.srcDir, "F1.txt"), "one\n");
	writeFileSync(join(ws.srcDir, "F2.txt"), "two\n");
	const afterTree = evidence.captureTreeIntoEvidence(ws.srcDir, ws.evidenceGitDir, `refs/codex-bridge/runs/${runId}/after`);

	const meta = {
		runId, cwd: ws.srcDir, gitRoot: ws.srcDir, sandbox: "workspace-write",
		task: "t", sessionName: "s", maxDiffChars: 5000, allowNonGit: false, allowLargeUntracked: false, dangerAck: false,
		createdAt: new Date().toISOString(), isolation: "worktree", workspaceId: wsId, workspaceSeq: 1,
		workspaceKind: "snapshot", worktreePath: ws.srcDir, parentGitRoot: parent,
		evidenceGitDir: ws.evidenceGitDir, originTree: ws.originTree, beforeTree,
	};
	progress.writeRunMeta(runDir, meta);
	const review = { run_id: runId, status: "completed", origin_tree: ws.originTree, before_tree: beforeTree, after_tree: afterTree };
	progress.writeReviewPacket(runDir, review);

	// Simulate crash AFTER claimIdempotency("apply") but BEFORE prepareApplyIntent!
	const idemKey = `apply-crash-${randomUUID()}`;
	const preOpId = randomUUID();
	const digest = state.requestDigest({ namespace: "apply", run_id: runId, scope: "auto", allow_partial: false, cleanup: false });
	const claimed = state.claimIdempotency("apply", idemKey, digest, { runId, operationId: preOpId });
	assert.equal(claimed.kind, "claimed");
	assert.equal(existsSync(join(parent, "F1.txt")), false);

	// Retry with same idempotency_key MUST NOT lie applied:true without executing; it must execute and commit preOpId!
	const res1 = applyMod.executeWorkspaceApply({
		rid: runId, meta, review, dryRun: false, shouldCleanup: false, allowPartial: false,
		scope: "auto", idempotencyKey: idemKey, onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
	});
	assert.equal(res1.ok, true);
	assert.equal(res1.payload.applied, true);
	assert.equal(res1.payload.operation_id, preOpId, "must bind to original claimed operationId");
	assert.equal(readFileSync(join(parent, "F1.txt"), "utf8"), "one\n");
	assert.equal(readFileSync(join(parent, "F2.txt"), "utf8"), "two\n");
	assert.equal(state.readApplyIntent(preOpId)?.status, "COMMITTED");

	// Second retry with same key replays COMMITTED receipt idempotently
	const res2 = applyMod.executeWorkspaceApply({
		rid: runId, meta, review, dryRun: false, shouldCleanup: false, allowPartial: false,
		scope: "auto", idempotencyKey: idemKey, onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
	});
	assert.equal(res2.ok, true);
	assert.equal(res2.payload.idempotent_replay, true);
	assert.equal(res2.payload.operation_id, preOpId);

	// Tombstoned key MUST return error, never lie applied:true!
	state.recycleIdempotencyToTombstone("apply", idemKey);
	const resTomb = applyMod.executeWorkspaceApply({
		rid: runId, meta, review, dryRun: false, shouldCleanup: false, allowPartial: false,
		scope: "auto", idempotencyKey: idemKey, onCleanup: () => ({ cleaned: false, worktree: ws.srcDir }),
	});
	assert.equal(resTomb.ok, false);
	assert.equal(resTomb.details?.code, "idempotency_tombstone");
});

// ── Seed 0x1A110004: ObservedPath Symlink/Directory vs Missing Safety ──────────
test("property [0x1A110004]: executeOrRecoverApplyIntent never mistakes symlink or directory for missing deletion target", () => {
	const rng = makePrng(0x1A110004);
	for (let i = 0; i < 15; i++) {
		const evDir = mkTmp("cb-obs-ev-");
		const targetDir = mkTmp("cb-obs-tgt-");
		const emptyDir = mkTmp("cb-obs-empty-");
		evidence.initEvidenceStore(evDir);

		writeFileSync(join(targetDir, "KEEP_FIRST.txt"), "old1\n");
		writeFileSync(join(targetDir, "DELETE_ME.txt"), "to-be-deleted\n");
		const oursTree = evidence.captureTreeIntoEvidence(targetDir, evDir, "refs/codex-bridge/ours");

		writeFileSync(join(emptyDir, "KEEP_FIRST.txt"), "new1\n");
		const mergedTree = evidence.captureTreeIntoEvidence(emptyDir, evDir, "refs/codex-bridge/merged");

		const plan = evidence.planTreeMaterialization(evDir, targetDir, oursTree, mergedTree);
		const intent = evidence.prepareApplyIntent({
			runId: randomUUID(), workspaceId: randomUUID(), targetDir, evidenceGitDir: evDir,
			baseTree: oursTree, oursTree, resultTree: mergedTree, mergedTree, entries: plan.entries,
		});

		// Crash after entry 0, then replace DELETE_ME.txt with either a symlink or directory!
		const deleteIdx = intent.entries.findIndex((e) => e.path === "DELETE_ME.txt");
		if (deleteIdx === 1) {
			assert.throws(() => evidence.executeOrRecoverApplyIntent(intent, { faultAfterIndex: 0 }), /Injected apply crash/);
		}
		rmSync(join(targetDir, "DELETE_ME.txt"), { force: true });
		if (rng.bool()) {
			symlinkSync("/etc/hosts", join(targetDir, "DELETE_ME.txt"));
		} else {
			mkdirSync(join(targetDir, "DELETE_ME.txt"));
		}

		const rec = evidence.executeOrRecoverApplyIntent(state.readApplyIntent(intent.operationId));
		assert.equal(rec.ok, false, "symlink or directory at deletion target must NEVER be accepted as already deleted");
		assert.equal(rec.conflictPath, "DELETE_ME.txt");
		assert.equal(state.readApplyIntent(intent.operationId)?.status, "CONFLICT_DURING_RECOVERY");
		assert.equal(lstatSync(join(targetDir, "DELETE_ME.txt")).isSymbolicLink() || lstatSync(join(targetDir, "DELETE_ME.txt")).isDirectory(), true);
	}
});

// ── Seed 0x1A110005: Raw-Index Evidence Exactness & Parent-GC Immunity ─────────
test("property [0x1A110005]: raw-index evidence preserves exact CRLF/filter bytes, ignores .gitignore tampering, survives parent git gc --prune=now, and runs warm captures fast", () => {
	const rng = makePrng(0x1A110005);
	const parent = mkTmp("cb-raw-parent-");
	git(parent, "init", "-q");
	git(parent, "config", "user.email", "t@t");
	git(parent, "config", "user.name", "t");
	git(parent, "config", "core.autocrlf", "true");

	// Hostile .gitattributes trying to alter text line endings, ident, and filters
	writeFileSync(join(parent, ".gitattributes"), "* text=auto eol=lf ident\n*.dat filter=lfs diff=lfs merge=lfs -text\n");
	writeFileSync(join(parent, "crlf.txt"), "alpha\r\nbeta\r\n$Id$\r\n");
	writeFileSync(join(parent, "raw.dat"), Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x42]));
	for (let i = 0; i < 120; i++) {
		writeFileSync(join(parent, `file-${i}.txt`), `payload-${i}-${rng.u32()}\r\n`);
	}
	execFileSync("git", ["-c", "core.safecrlf=false", "add", "-A"], { cwd: parent, stdio: "ignore" });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: parent, stdio: "ignore" });
	// Rewrite crlf.txt on disk with literal CRLF in case parent checkout converted anything
	writeFileSync(join(parent, "crlf.txt"), "alpha\r\nbeta\r\n$Id$\r\n");

	const wsId = randomUUID();
	const ws = evidence.createSnapshotWorkspace(parent, wsId, "working_tree", { deps: "none" });

	// Now rewrite history and run aggressive prune in parent repo!
	writeFileSync(join(parent, "crlf.txt"), "completely-different\n");
	execFileSync("git", ["commit", "-qam", "amend", "--amend"], { cwd: parent, stdio: "ignore" });
	execFileSync("git", ["reflog", "expire", "--expire=now", "--all"], { cwd: parent, stdio: "ignore" });
	execFileSync("git", ["gc", "--prune=now", "--quiet"], { cwd: parent, stdio: "ignore" });

	// Both evidence.git AND ws.srcDir/.git must remain 100% intact and contain exact CRLF + raw non-LFS bytes!
	const cleanGitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	const statusOut = execFileSync("git", ["-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "status", "--porcelain"], {
		cwd: ws.srcDir,
		encoding: "utf8",
		env: cleanGitEnv,
		stdio: ["ignore", "pipe", "ignore"],
	});
	assert.equal(statusOut.trim(), "", "snapshot git index must be clean without duplicate add -A");
	const lsRes = evidence.gitBare(ws.evidenceGitDir, ["ls-tree", "-r", ws.originTree]);
	assert.equal(lsRes.status, 0);
	const crlfMatch = lsRes.stdout.match(/([0-9a-f]{40})\tcrlf\.txt/);
	const rawMatch = lsRes.stdout.match(/([0-9a-f]{40})\traw\.dat/);
	assert.ok(crlfMatch && rawMatch, "crlf.txt and raw.dat present in origin_tree");
	const blobs = evidence.readBlobsBatch(ws.evidenceGitDir, [crlfMatch[1], rawMatch[1]]);
	assert.equal(blobs.get(crlfMatch[1]).toString("utf8"), "alpha\r\nbeta\r\n$Id$\r\n", "raw CRLF + $Id$ bytes preserved verbatim");
	assert.deepEqual(blobs.get(rawMatch[1]), Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x42]), "raw binary bytes preserved without git-lfs pointer conversion");

	// Warm capture timing + file<->directory swap + .gitignore tampering
	const tWarm0 = performance.now();
	const warmTree = evidence.captureTreeIntoEvidence(ws.srcDir, ws.evidenceGitDir, "refs/codex-bridge/warm-noop");
	const warmMs = performance.now() - tWarm0;
	assert.equal(warmTree, ws.originTree, "unchanged warm capture must produce identical tree OID");
	assert.ok(warmMs < 1000, `warm capture took ${warmMs.toFixed(1)}ms`);

	// Replace file-0.txt with a directory file-0.txt/nested.txt AND add crlf.txt to .gitignore
	rmSync(join(ws.srcDir, "file-0.txt"));
	mkdirSync(join(ws.srcDir, "file-0.txt"));
	writeFileSync(join(ws.srcDir, "file-0.txt", "nested.txt"), "inside-dir\n");
	writeFileSync(join(ws.srcDir, ".gitignore"), "crlf.txt\n");
	writeFileSync(join(ws.srcDir, "crlf.txt"), "modified-crlf\r\n");

	const originPaths = evidence.listTreePaths(ws.evidenceGitDir, ws.originTree);
	const mutatedTree = evidence.captureTreeIntoEvidence(ws.srcDir, ws.evidenceGitDir, "refs/codex-bridge/mutated", originPaths);
	const mutatedPaths = evidence.listTreePaths(ws.evidenceGitDir, mutatedTree);
	assert.ok(mutatedPaths.includes("file-0.txt/nested.txt"), "file->dir swap captured cleanly");
	assert.equal(mutatedPaths.includes("file-0.txt"), false, "old file removed from raw index");
	assert.ok(mutatedPaths.includes("crlf.txt"), ".gitignore edit cannot hide modified origin file");
});

// ── Seed 0x1A110006: JsonlStreamReducer Chunk Isomorphism, Reconnects & >16MiB Replay ─
test("property [0x1A110006]: JsonlStreamReducer is chunk-invariant across multi-byte UTF-8 splits, handles >16MiB replay without loss, and resolves transient reconnects + late cancels", () => {
	const rng = makePrng(0x1A110006);

	// 1. 60 randomized UTF-8 chunk-splitting trials
	for (let trial = 0; trial < 60; trial++) {
		const sid = `sid-${trial}`;
		const lines = [{ type: "thread.started", thread_id: sid }];
		const hasTurn = rng.bool(0.9);
		const willFailTurn = hasTurn && rng.bool(0.25);
		const transientCount = hasTurn ? rng.int(0, 4) : 0;

		if (hasTurn) {
			lines.push({ type: "turn.started" });
			for (let k = 0; k < transientCount; k++) {
				lines.push({ type: "error", message: `Reconnecting... ${k + 1}/5 (瞬断重连测试 🚀)` });
			}
			lines.push({ type: "item.started", item: { id: "c1", type: "command_execution", command: "pnpm test" } });
			lines.push({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "pnpm test", exit_code: 0 } });
			lines.push({ type: "item.completed", item: { id: "m1", type: "agent_message", text: `完成第 ${trial} 轮校验 ✓ — αβγ😀` } });
			if (willFailTurn) {
				lines.push({ type: "turn.failed", error: { message: "fatal stream termination" } });
			} else {
				lines.push({ type: "turn.completed", usage: { input_tokens: 500 + trial, output_tokens: 40, cached_input_tokens: 200, reasoning_output_tokens: 15 } });
			}
		}

		const fullPayload = Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

		// Feed in tiny random 1..29 byte slices (splits multi-byte CJK & 4-byte emoji mid-character!)
		const chunkedReducer = eventsMod.createJsonlReducer();
		let pos = 0;
		while (pos < fullPayload.length) {
			const step = Math.min(rng.int(1, 29), fullPayload.length - pos);
			chunkedReducer.feedChunk(fullPayload.subarray(pos, pos + step));
			pos += step;
		}
		const exitCode = willFailTurn ? 1 : 0;
		const lateCancelOnDisk = !willFailTurn && rng.bool(0.5);
		const liveVerdict = chunkedReducer.computeVerdict({
			exitCode,
			signal: null,
			cancelTriggered: false,
			cancelRequestedOnDisk: lateCancelOnDisk,
			timeoutKind: null,
		});

		// Replay from disk via progress.replayCodexStdoutLog
		const runDir = progress.createRunDir(randomUUID());
		writeFileSync(join(runDir, "codex.stdout.jsonl"), fullPayload);
		const replayed = progress.replayCodexStdoutLog(runDir);

		assert.equal(liveVerdict.facts.sessionId, replayed.sessionId);
		assert.equal(liveVerdict.facts.output, replayed.output);
		assert.deepEqual(liveVerdict.facts.reportedUsage, replayed.reportedUsage);
		assert.deepEqual(liveVerdict.facts.events, replayed.events);
		assert.deepEqual(liveVerdict.facts.commands, replayed.commands);

		if (!willFailTurn) {
			assert.equal(liveVerdict.status, "completed", `trial ${trial}: recovered reconnects or late disk cancel must NOT fail completed turn`);
			assert.equal(liveVerdict.facts.events.errors.length, 0);
			assert.equal(liveVerdict.facts.events.recovered_errors?.length ?? 0, transientCount);
		} else {
			assert.equal(liveVerdict.status, "failed");
			assert.ok(liveVerdict.facts.events.errors.length >= 1);
		}
	}

	// 2. >16 MiB log replay (17.2 MiB): middle events at ~8 MiB MUST NOT be dropped!
	const hugeRunDir = progress.createRunDir(randomUUID());
	const hugePath = join(hugeRunDir, "codex.stdout.jsonl");
	const pad = "x".repeat(64 * 1024);
	const chunks = [
		JSON.stringify({ type: "thread.started", thread_id: "huge-sid" }),
		JSON.stringify({ type: "turn.started" }),
	];
	for (let i = 0; i < 130; i++) {
		chunks.push(JSON.stringify({ type: "item.completed", item: { id: `p-${i}`, type: "reasoning", text: pad } }));
	}
	// Crucial mid-file command at ~8.5 MiB (previously lost by 256KB head + 4MB tail splice!)
	chunks.push(JSON.stringify({ type: "item.started", item: { id: "mid-cmd", type: "command_execution", command: "mid-stream-critical-check" } }));
	chunks.push(JSON.stringify({ type: "item.completed", item: { id: "mid-cmd", type: "command_execution", command: "mid-stream-critical-check", exit_code: 1 } }));
	for (let i = 130; i < 270; i++) {
		chunks.push(JSON.stringify({ type: "item.completed", item: { id: `p-${i}`, type: "reasoning", text: pad } }));
	}
	chunks.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9999, output_tokens: 88, cached_input_tokens: 0, reasoning_output_tokens: 0 } }));
	writeFileSync(hugePath, chunks.join("\n") + "\n");
	assert.ok(lstatSync(hugePath).size > 16 * 1024 * 1024, "log must exceed 16 MiB");

	const hugeReplayed = progress.replayCodexStdoutLog(hugeRunDir);
	assert.equal(hugeReplayed.sessionId, "huge-sid");
	assert.equal(hugeReplayed.turnCompleted, true);
	assert.equal(hugeReplayed.commands.completed, 1, "mid-file command at 8.5 MiB must be preserved");
	assert.equal(hugeReplayed.commands.failed, 1);
	assert.ok(hugeReplayed.events.commands.includes("mid-stream-critical-check"));

	// 3. ObserverClock randomized sleep/skew property (100 ticks)
	let hr = 1_000_000_000n;
	let wall = 1_700_000_000_000;
	const clock = state.createObserverClock(hr, wall, 2000);
	let expectedActive = 0;
	for (let step = 0; step < 100; step++) {
		if (rng.bool(0.2)) {
			// Inject suspend or wall-clock jump
			const sleepMs = rng.int(15_000, 3_600_000);
			hr += BigInt(sleepMs) * 1_000_000n;
			wall += rng.bool() ? sleepMs : -30_000;
			const tick = state.sampleObserverClock(clock, hr, wall);
			assert.equal(tick.gapDetected, true);
			assert.equal(tick.canEvaluateBudgets, false);
			assert.equal(tick.observedActiveMs, expectedActive, "anomalous gap must never charge active budget");
		} else {
			hr += 2_000_000_000n;
			wall += 2000;
			expectedActive += 2000;
			const tick = state.sampleObserverClock(clock, hr, wall);
			assert.equal(tick.gapDetected, false);
			assert.equal(tick.observedActiveMs, expectedActive);
		}
	}
});

// ── End-to-End MCP Regressions (All 4Kcine Empirical Root Causes) ──────────────
test("e2e: transient stream reconnects during completed turn succeed and apply cleanly without allow_partial", async () => {
	setStubControl({ mode: "success", emit_reconnect_errors: true, write: "RECONNECT_OK.txt::recovered\n" });
	const r = await bridge.call("codex_exec", {
		task: "survive transient stream reconnect",
		cwd: baseRepo,
		isolation: "worktree",
		execution_mode: "auto",
		wait_budget_seconds: 20,
		return_view: "summary",
	});
	assert.equal(r.status, "completed", JSON.stringify(r).slice(0, 600));
	assert.equal(r.outcome, "succeeded");
	assert.equal(r.recovered_errors?.length, 2, "transient reconnects surfaced as recovered_errors");

	const app = await bridge.call("codex_sessions", { action: "apply", run_id: r.run_id, cleanup: true });
	assert.equal(app.applied, true, JSON.stringify(app));
	assert.equal(readFileSync(join(baseRepo, "RECONNECT_OK.txt"), "utf8"), "recovered\n");
	rmSync(join(baseRepo, "RECONNECT_OK.txt"), { force: true });
});

test("e2e: codex_resume inherits session model when omitted instead of drifting to config.toml default", async () => {
	const cfgHome = mkTmp("cb-resmodel-home-");
	writeFileSync(join(cfgHome, "config.toml"), 'model = "wrong-default-model"\nmodel_reasoning_effort = "low"\n');
	const argvRecordPath = join(cfgHome, "recorded-argv.json");
	const b = spawnBridge({ CODEX_HOME: cfgHome, CODEX_BRIDGE_HOME: HOME });
	await b.init();
	try {
		setStubControl({ mode: "success", write: "M1.txt::1\n" });
		const r1 = await b.call("codex_exec", {
			task: "turn 1 with explicit model",
			cwd: baseRepo,
			isolation: "worktree",
			model: "gpt-6.2-sol",
			effort: "xhigh",
			execution_mode: "auto",
			wait_budget_seconds: 20,
		});
		assert.equal(r1.status, "completed");
		assert.equal(r1.model, "gpt-6.2-sol");

		// Omit `model` and `effort` on codex_resume → MUST inherit gpt-6.2-sol + xhigh!
		setStubControl({ mode: "success", record_argv_path: argvRecordPath, write: "M2.txt::2\n" });
		const r2 = await b.call("codex_resume", {
			session_id: r1.session_id,
			task: "turn 2 without passing model",
			output_schema: '{"type":"object","properties":{"ok":{"type":"boolean"}}}',
			execution_mode: "auto",
			wait_budget_seconds: 20,
			return_view: "summary",
		});
		assert.equal(r2.status, "completed", JSON.stringify(r2).slice(0, 600));
		assert.equal(r2.model, "gpt-6.2-sol", "resumed run must inherit parent session model");
		assert.equal(r2.model_source, "session");
		assert.equal(r2.effort, "xhigh");
		assert.equal(r2.effort_source, "session");

		const recorded = JSON.parse(readFileSync(argvRecordPath, "utf8"));
		assert.equal(recorded.argv[0], "--no-daemon", `CLI must isolate from shared daemon via --no-daemon: ${JSON.stringify(recorded.argv)}`);
		const mIdx = recorded.argv.indexOf("-m");
		assert.ok(mIdx >= 0 && recorded.argv[mIdx + 1] === "gpt-6.2-sol", `CLI must receive -m gpt-6.2-sol, got: ${JSON.stringify(recorded.argv)}`);
		assert.ok(recorded.argv.includes("--output-schema"), `codex_resume must forward --output-schema: ${JSON.stringify(recorded.argv)}`);

		await b.call("codex_sessions", { action: "cleanup", run_id: r2.run_id });
	} finally {
		b.close();
	}
});

test("e2e: read-only + isolation='worktree' creates genuine point-in-time snapshot isolated from parent mutations", async () => {
	const roRepo = mkTmp("cb-ro-wt-");
	git(roRepo, "init", "-q");
	git(roRepo, "config", "user.email", "t@t");
	git(roRepo, "config", "user.name", "t");
	writeFileSync(join(roRepo, "AUDIT.txt"), "frozen-v1\n");
	git(roRepo, "add", "-A");
	git(roRepo, "commit", "-qm", "v1");

	setStubControl({ mode: "success", steps: 2, step_delay_ms: 200 });
	const handle = await bridge.call("codex_exec", {
		task: "audit frozen snapshot",
		cwd: roRepo,
		sandbox: "read-only",
		isolation: "worktree",
		execution_mode: "async",
	});
	assert.ok(handle.worktree_path, "read-only worktree must allocate isolated snapshot path");
	assert.notEqual(handle.worktree_path, roRepo, "must NOT run inplace in parent repo");

	// Mutate parent checkout while read-only audit runs!
	writeFileSync(join(roRepo, "AUDIT.txt"), "mutated-parent-v2\n");
	assert.equal(readFileSync(join(handle.worktree_path, "AUDIT.txt"), "utf8"), "frozen-v1\n", "snapshot stays frozen at v1");

	const done = await bridge.call("codex_sessions", { action: "get", run_id: handle.run_id, view: "summary", wait_seconds: 20 });
	assert.equal(done.status, "completed");
	assert.equal(done.workspace_kind, "snapshot");
	await bridge.call("codex_sessions", { action: "cleanup", run_id: handle.run_id });
});

test("e2e: safe single-package node_modules auto-mount provides writable .vite/.cache with zero evidence pollution and skips monorepos", async () => {
	// 1. Single-package repo with external node_modules + pnpm-workspace.yaml (allowBuilds only, NOT monorepo)
	const singleRepo = mkTmp("cb-nm-single-");
	git(singleRepo, "init", "-q");
	git(singleRepo, "config", "user.email", "t@t");
	git(singleRepo, "config", "user.name", "t");
	writeFileSync(join(singleRepo, "package.json"), JSON.stringify({ name: "single-app", private: true }));
	writeFileSync(join(singleRepo, "pnpm-workspace.yaml"), "allowBuilds:\n  esbuild: true\n");
	writeFileSync(join(singleRepo, ".gitignore"), "node_modules/\n");
	mkdirSync(join(singleRepo, "node_modules", "fake-pkg"), { recursive: true });
	writeFileSync(join(singleRepo, "node_modules", "fake-pkg", "index.js"), "module.exports = 'EXTERNAL_OK';\n");
	git(singleRepo, "add", "package.json", "pnpm-workspace.yaml", ".gitignore");
	git(singleRepo, "commit", "-qm", "init single");

	setStubControl({ mode: "success", write: "FEATURE.ts::export const x = 1;\n" });
	const rSingle = await bridge.call("codex_exec", {
		task: "implement feature with mounted deps",
		cwd: singleRepo,
		isolation: "worktree",
		execution_mode: "auto",
		wait_budget_seconds: 20,
		return_view: "summary",
	});
	assert.equal(rSingle.status, "completed", JSON.stringify(rSingle).slice(0, 600));
	assert.equal(rSingle.deps_status, "linked_node_modules");
	assert.equal(
		readFileSync(join(rSingle.worktree_path, "node_modules", "fake-pkg", "index.js"), "utf8"),
		"EXTERNAL_OK;\n".replace("EXTERNAL_OK;", "module.exports = 'EXTERNAL_OK';"),
	);
	assert.equal(lstatSync(join(rSingle.worktree_path, "node_modules")).isDirectory(), true, "node_modules is a real directory");
	assert.equal(lstatSync(join(rSingle.worktree_path, "node_modules", ".vite")).isDirectory(), true, ".vite is real writable dir");
	assert.equal(lstatSync(join(rSingle.worktree_path, "node_modules", ".vite")).isSymbolicLink(), false);
	// Writing into snapshot node_modules/.vite must NOT touch parent node_modules!
	writeFileSync(join(rSingle.worktree_path, "node_modules", ".vite", "deps.json"), "{}");
	assert.equal(existsSync(join(singleRepo, "node_modules", ".vite", "deps.json")), false);
	// Diff must ONLY contain FEATURE.ts (zero node_modules leak!)
	assert.deepEqual(rSingle.git_diff.files.items.map((f) => f.path), ["FEATURE.ts"]);
	await bridge.call("codex_sessions", { action: "cleanup", run_id: rSingle.run_id });

	// 2. Monorepo with workspace self-link into parent MUST skip auto-mount (preventing split-brain!)
	const monoRepo = mkTmp("cb-nm-mono-");
	git(monoRepo, "init", "-q");
	git(monoRepo, "config", "user.email", "t@t");
	git(monoRepo, "config", "user.name", "t");
	mkdirSync(join(monoRepo, "packages", "lib"), { recursive: true });
	writeFileSync(join(monoRepo, "packages", "lib", "index.js"), "module.exports = 'PARENT';\n");
	writeFileSync(join(monoRepo, "package.json"), JSON.stringify({ name: "mono", workspaces: ["packages/*"] }));
	mkdirSync(join(monoRepo, "node_modules", "@local"), { recursive: true });
	symlinkSync(join(monoRepo, "packages", "lib"), join(monoRepo, "node_modules", "@local", "lib"));
	git(monoRepo, "add", "package.json", "packages/lib/index.js");
	git(monoRepo, "commit", "-qm", "init mono");

	const wsMono = evidence.createSnapshotWorkspace(monoRepo, randomUUID(), "HEAD");
	assert.equal(wsMono.depsStatus, "skipped_monorepo", "monorepo internal workspace links must never be shallow-mounted");
	assert.equal(existsSync(join(wsMono.srcDir, "node_modules")), false);
});
