/** Unit tests for src/evidence.ts pure/fs-local helpers. All fs side effects live in mkdtemp dirs. */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, statSync, realpathSync, renameSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const dirs = [];
const tmp = (p = "cb-ev-") => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); dirs.push(d); return d; };
process.env.CODEX_BRIDGE_HOME = tmp("cb-ev-bh-");

const {
	resolveCodexBinary, buildSafeEnv, buildCodexEnv, buildDarwinDenyExecSubpaths, CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV,
	buildGitEnv, cmdOk, normalizeCwd, isGitRepo, resolveExecContext,
	getWorktreeStatus, getUntrackedStats, initEvidenceStore, captureTreeIntoEvidence, readBlobsBatch, observeTargetPath,
} = await import("../dist/evidence.js");
const { acquireLease, checkLeaseConflictSync, resourceKey, LOCKS_DIR, readLease } = await import("../dist/state.js");
const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function makeRepo() {
	const d = tmp("cb-ev-repo-");
	g(d, "init", "-q");
	g(d, "config", "user.email", "t@t"); g(d, "config", "user.name", "t"); g(d, "config", "commit.gpgsign", "false");
	writeFileSync(join(d, "README.md"), "hi\n");
	g(d, "add", "."); g(d, "commit", "-qm", "init");
	return d;
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test("buildSafeEnv copies only whitelisted keys and defaults PATH", () => {
	process.env.CB_EV_TEST_KEY = "v1";
	const e = buildSafeEnv(new Set(["CB_EV_TEST_KEY", "CB_EV_MISSING"]));
	assert.equal(e.CB_EV_TEST_KEY, "v1");
	assert.equal("CB_EV_MISSING" in e, false);
	assert.equal(e.PATH, "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
	delete process.env.CB_EV_TEST_KEY;
});

test("buildGitEnv pins non-interactive git settings and merges extras", () => {
	const e = buildGitEnv({ CB_EXTRA: "x", GIT_PAGER: "less" });
	assert.equal(e.GIT_EXTERNAL_DIFF, "");
	assert.equal(e.GIT_OPTIONAL_LOCKS, "0");
	assert.equal(e.GIT_TERMINAL_PROMPT, "0");
	assert.equal(e.CB_EXTRA, "x");
	assert.equal(e.GIT_PAGER, "less", "extras override defaults");
	assert.equal(buildGitEnv().GIT_PAGER, "cat");
});

test("normalizeCwd: rejects relative and non-directory, returns realpath", () => {
	assert.throws(() => normalizeCwd("relative/dir"), /cwd must be absolute/);
	const d = tmp();
	const f = join(d, "file.txt"); writeFileSync(f, "x");
	assert.throws(() => normalizeCwd(f), /cwd must be a directory/);
	assert.equal(normalizeCwd(d), realpathSync(d));
	assert.throws(() => normalizeCwd(join(d, "nope")));
});

test("isGitRepo / resolveExecContext on non-repo vs repo", () => {
	const plain = tmp();
	assert.equal(isGitRepo(plain), false);
	assert.deepEqual(resolveExecContext(plain), { runCwd: plain, gitRoot: plain, gitRepo: false });
	const repo = makeRepo();
	assert.equal(isGitRepo(repo), true);
	const ctx = resolveExecContext(repo);
	assert.equal(ctx.gitRepo, true);
	assert.equal(ctx.gitRoot, repo);
});

test("resourceKey is deterministic 24-hex and path-sensitive", () => {
	const a = resourceKey("/a/b");
	assert.match(a, /^[0-9a-f]{24}$/);
	assert.equal(resourceKey("/a/b"), a);
	assert.notEqual(resourceKey("/a/c"), a);
});

test("unified acquireLease supports worker and server holders, attachCodexPid, and stale reclaim", () => {
	const cwd = tmp();
	const key = resourceKey(cwd);
	const lp = join(LOCKS_DIR, `${key}.json`);
	const lk = acquireLease(cwd, "apply-run-A", "nonce-1", "server");
	assert.equal(readLease(key).holderKind, "server");
	assert.equal(readLease(key).workerPid, process.pid);
	assert.equal(checkLeaseConflictSync(cwd).conflict, true, "server-held apply lease must be recognized as alive");
	lk.attachCodexPid(4242);
	assert.equal(readLease(key).codexPid, 4242);
	lk.release();
	assert.equal(existsSync(lp), false);

	// Stale dead PID lease is reclaimed cleanly
	mkdirSync(LOCKS_DIR, { recursive: true });
	writeFileSync(lp, JSON.stringify({
		resourceKey: key, resourcePath: cwd, runId: "dead-run", ownerNonce: "n0",
		bootId: "old-boot", workerPid: 2 ** 22 + 12345, holderKind: "worker", createdAt: "",
	}));
	assert.equal(checkLeaseConflictSync(cwd).conflict, false);
	assert.equal(existsSync(lp), false, "dead lease reclaimed");
});

test("observeTargetPath distinguishes missing from symlink/directory and readBlobsBatch reads raw bytes", () => {
	const d = tmp();
	const evDir = join(d, "evidence.git");
	initEvidenceStore(evDir);
	const src = join(d, "src");
	mkdirSync(src, { recursive: true });
	writeFileSync(join(src, "a.txt"), "hello\r\nworld\n");
	writeFileSync(join(src, "b.bin"), Buffer.from([0, 1, 2, 255, 10]));
	captureTreeIntoEvidence(src, evDir, "refs/codex-bridge/test");

	assert.equal(observeTargetPath(join(src, "missing.txt")).kind, "missing");
	assert.equal(observeTargetPath(src).kind, "non_regular");
	const obsA = observeTargetPath(join(src, "a.txt"));
	const obsB = observeTargetPath(join(src, "b.bin"));
	assert.equal(obsA.kind, "file");
	assert.equal(obsB.kind, "file");
	const batch = readBlobsBatch(evDir, [obsA.blob, obsB.blob]);
	assert.equal(batch.get(obsA.blob).toString("utf8"), "hello\r\nworld\n");
	assert.deepEqual([...batch.get(obsB.blob)], [0, 1, 2, 255, 10]);
});

test("getWorktreeStatus parses porcelain -z incl. untracked, modified, rename", () => {
	const repo = makeRepo();
	assert.deepEqual(getWorktreeStatus(repo), []);
	writeFileSync(join(repo, "README.md"), "changed\n");
	writeFileSync(join(repo, "new.txt"), "n\n");
	let s = getWorktreeStatus(repo);
	assert.deepEqual(s.find((x) => x.path === "README.md")?.xy, " M");
	assert.deepEqual(s.find((x) => x.path === "new.txt")?.xy, "??");
	g(repo, "checkout", "-q", "--", "README.md"); rmSync(join(repo, "new.txt"));
	g(repo, "mv", "README.md", "RENAMED.md");
	s = getWorktreeStatus(repo);
	assert.equal(s.length, 1, "rename source entry consumed, not emitted separately");
	assert.equal(s[0].xy[0], "R");
	assert.equal(s[0].path, "RENAMED.md");
	assert.deepEqual(getWorktreeStatus(tmp()), [], "non-repo -> []");
});

test("getUntrackedStats counts bytes, sorts largest, stops early at limit", () => {
	const repo = makeRepo();
	writeFileSync(join(repo, "small.txt"), "a".repeat(10));
	writeFileSync(join(repo, "big.txt"), "b".repeat(1000));
	const st = getUntrackedStats(repo);
	assert.equal(st.count, 2);
	assert.equal(st.totalBytes, 1010);
	assert.equal(st.largest[0].path, "big.txt");
	assert.equal(st.stoppedEarly, false);
	assert.equal(getUntrackedStats(repo, 5).stoppedEarly, true);
	assert.throws(() => getUntrackedStats(tmp()), /Unable to enumerate untracked files/);
});

test("resolveCodexBinary prefers env override, then home ~/.local/bin, then PATH", () => {
	const fakeHome = tmp("cb-ev-home-");
	const override = join(fakeHome, "custom-codex");
	writeFileSync(override, "#!/bin/sh\n"); chmodSync(override, 0o755);
	assert.equal(resolveCodexBinary({ CODEX_BINARY: override }, fakeHome), override);

	const localBin = join(fakeHome, ".local", "bin");
	mkdirSync(localBin, { recursive: true });
	const localCodex = join(localBin, "codex");
	writeFileSync(localCodex, "#!/bin/sh\n"); chmodSync(localCodex, 0o755);
	// Only assert ~/.local/bin resolution when /Applications/Codex.app is absent
	if (!existsSync("/Applications/Codex.app/Contents/Resources/codex")) {
		assert.equal(resolveCodexBinary({ PATH: "" }, fakeHome), localCodex);
	}

	const pathDir = tmp("cb-ev-path-");
	const pathCodex = join(pathDir, "codex");
	writeFileSync(pathCodex, "#!/bin/sh\n"); chmodSync(pathCodex, 0o755);
	const emptyHome = tmp("cb-ev-emptyhome-");
	if (!existsSync("/Applications/Codex.app/Contents/Resources/codex")
		&& !existsSync("/opt/homebrew/bin/codex")
		&& !existsSync("/usr/local/bin/codex")) {
		assert.equal(resolveCodexBinary({ PATH: pathDir }, emptyHome), pathCodex);
	}
});

test("cmdOk respects custom env, falls back to stderr on exit 0, and returns ok:false for missing command", () => {
	const ok = cmdOk(process.execPath, ["-e", "console.log(process.env.CB_CMD_OK)"], { env: { ...process.env, CB_CMD_OK: "yes" } });
	assert.equal(ok.ok, true);
	assert.equal(ok.output, "yes");
	const errOut = cmdOk(process.execPath, ["-e", "console.error('logged-in-stderr')"]);
	assert.equal(errOut.ok, true);
	assert.equal(errOut.output, "logged-in-stderr");
	const bad = cmdOk("/nonexistent/codex-bridge-test-bin", ["--version"]);
	assert.equal(bad.ok, false);
});

test("buildCodexEnv always includes a non-empty PATH", () => {
	const env = buildCodexEnv();
	assert.equal(typeof env.PATH, "string");
	assert.ok(env.PATH.length > 0);
	assert.equal(env[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV], undefined);
	if (process.platform === "darwin") {
		const wsEnv = buildCodexEnv({ sandbox: "workspace-write" });
		assert.match(wsEnv[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV] ?? "", /\/Applications\/Google Chrome\.app/);
		assert.match(wsEnv[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV] ?? "", /ms-playwright/);
		const dangerEnv = buildCodexEnv({ sandbox: "danger-full-access" });
		assert.equal(dangerEnv[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV], undefined);
	}
});

test("resolveCodexBinary prefers ~/.codex-bridge/bin/codex over ~/.local/bin/codex while CODEX_BINARY still overrides", () => {
	const fakeHome = tmp("cb-ev-privhome-");
	const localBin = join(fakeHome, ".local", "bin");
	const privBin = join(fakeHome, ".codex-bridge", "bin");
	mkdirSync(localBin, { recursive: true });
	mkdirSync(privBin, { recursive: true });
	const localCodex = join(localBin, "codex");
	const privCodex = join(privBin, "codex");
	const envCodex = join(fakeHome, "env-codex");
	for (const f of [localCodex, privCodex, envCodex]) {
		writeFileSync(f, "#!/bin/sh\n"); chmodSync(f, 0o755);
	}
	assert.equal(resolveCodexBinary({ PATH: "" }, fakeHome), privCodex);
	assert.equal(resolveCodexBinary({ CODEX_BINARY: envCodex, PATH: "" }, fakeHome), envCodex);
	const custom = buildDarwinDenyExecSubpaths(fakeHome, { CODEX_BRIDGE_EXTRA_DENY_EXEC_SUBPATHS: "/opt/Custom.app:relative/ignored" });
	assert.match(custom, /\/opt\/Custom\.app/);
	assert.doesNotMatch(custom, /relative\/ignored/);
});
