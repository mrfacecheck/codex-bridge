import { spawnSync, execFileSync, type ChildProcess } from "child_process";
import { StringDecoder } from "string_decoder";
import {
  mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, lstatSync,
  realpathSync, readdirSync, readlinkSync, symlinkSync, copyFileSync, chmodSync,
  openSync, closeSync, readSync, unlinkSync, appendFileSync, accessSync, constants as fsConstants,
} from "fs";
import { homedir } from "os";
import { createHash } from "crypto";
import path from "path";
import {
  MAX_GIT_BUFFER, TRUNCATED_HEAD_MARKER, EMPTY_TREE_OID,
  DIFF_DETECT_ARGS, DIFF_RENDER_ARGS, SENSITIVE_HASH_MAX, SENSITIVE_RE,
  SENSITIVE_PATHSPECS, LOW_VALUE_RE, KNOWN_JSONL_TYPES, SAFE_ENV,
  PRIMARY_PREVIEW_FILE_LIMIT, SECONDARY_PREVIEW_FILE_LIMIT, LOW_VALUE_HEADER_LIMIT,
  type ExecContext, type StatusFile, type FsSentinelResult, type FileFingerprint,
  type FsSentinelSnapshot, type FsSentinelChange, type AliasReason, type SensitiveAlias,
  type DiffFile, type GitDiffResult, type EventSummary,
  type WorkspaceMeta, type DepsMode, type DepsMountStatus,
} from "./types.js";
import { ensureDir, workspaceDir, writeWorkspaceMeta, resourceKey } from "./state.js";
import { pushCap, pushUniqCap, appendCap, sanitize } from "./events.js";

export { pushCap, pushUniqCap, appendCap, sanitize };

function isExecutableFile(p: string): boolean {
  try {
    if (!existsSync(p) || !statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch { return false; }
}

export const CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV = "CODEX_BRIDGE_DENY_EXEC_SUBPATHS";

export function buildDarwinDenyExecSubpaths(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV]?.trim();
  if (explicit) return explicit;
  const defaults = [
    "/Applications/Google Chrome.app", "/Applications/Google Chrome Canary.app",
    "/Applications/Google Chrome Beta.app", "/Applications/Google Chrome Dev.app",
    "/Applications/Chromium.app", "/Applications/Brave Browser.app",
    "/Applications/Microsoft Edge.app", "/Applications/Safari.app",
    "/Applications/Firefox.app", "/Applications/Firefox Developer Edition.app",
    "/Applications/Arc.app", "/Applications/Dia.app", "/Applications/Comet.app",
    path.join(home, "Applications", "Google Chrome.app"),
    path.join(home, "Library", "Caches", "ms-playwright"),
    path.join(home, ".cache", "puppeteer"),
  ];
  const extras = (env.CODEX_BRIDGE_EXTRA_DENY_EXEC_SUBPATHS ?? "")
    .split(path.delimiter).map((p) => p.trim()).filter((p) => p.length > 1 && path.isAbsolute(p));
  return [...new Set([...defaults, ...extras])].join(path.delimiter);
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  if (env.CODEX_BINARY && existsSync(env.CODEX_BINARY)) return env.CODEX_BINARY;
  const candidates = [
    path.join(home, ".codex-bridge", "bin", "codex"),
    "/Applications/Codex.app/Contents/Resources/codex",
    path.join(home, ".local", "bin", "codex"),
    path.join(home, ".codex", "packages", "standalone", "current", "bin", "codex"),
    "/opt/homebrew/bin/codex", "/usr/local/bin/codex",
    path.join(home, ".npm-global", "bin", "codex"),
    path.join(home, ".volta", "bin", "codex"),
    path.join(home, ".bun", "bin", "codex"),
  ];
  for (const c of candidates) if (isExecutableFile(c)) return c;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir && isExecutableFile(path.join(dir, "codex"))) return path.join(dir, "codex");
  }
  return "codex";
}

export const CODEX_BINARY = resolveCodexBinary();
export const CODEX_BINARY_REALPATH: string | undefined = (() => {
  try { return path.isAbsolute(CODEX_BINARY) ? realpathSync(CODEX_BINARY) : undefined; }
  catch { return undefined; }
})();

export function buildSafeEnv(keys: Set<string>): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const k of keys) if (process.env[k]) e[k] = process.env[k];
  e.PATH ||= "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  return e;
}

export function buildCodexEnv(opts?: { sandbox?: string; extraPathDirs?: string[] }): NodeJS.ProcessEnv {
  const e = buildSafeEnv(SAFE_ENV);
  const extraDirs = [...(opts?.extraPathDirs ?? [])];
  if (path.isAbsolute(CODEX_BINARY)) extraDirs.push(path.dirname(CODEX_BINARY));
  if (CODEX_BINARY_REALPATH) extraDirs.push(path.dirname(CODEX_BINARY_REALPATH));
  if (extraDirs.length && e.PATH) {
    const parts = e.PATH.split(path.delimiter).filter(Boolean);
    const seen = new Set(parts);
    const head = extraDirs.filter((d) => d && !seen.has(d) && seen.add(d));
    e.PATH = [...head, ...parts].join(path.delimiter);
  }
  const httpProxy = e.HTTP_PROXY || e.HTTPS_PROXY || e.http_proxy || e.https_proxy;
  if (httpProxy) {
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "WS_PROXY", "WSS_PROXY"] as const) {
      e[k] ||= httpProxy;
      e[k.toLowerCase()] ||= httpProxy;
    }
  }
  const noProxy = e.NO_PROXY || e.no_proxy;
  if (noProxy) { e.NO_PROXY ||= noProxy; e.no_proxy ||= noProxy; }
  if (process.platform === "darwin" && opts?.sandbox && opts.sandbox !== "danger-full-access") {
    e[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV] = buildDarwinDenyExecSubpaths();
  } else {
    delete e[CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV];
  }
  return e;
}

export function buildGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e = buildSafeEnv(SAFE_ENV);
  return { ...e, GIT_EXTERNAL_DIFF: "", GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...extra };
}

export function buildEvidenceGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return buildGitEnv({
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "codex-bridge", GIT_AUTHOR_EMAIL: "codex-bridge@local",
    GIT_COMMITTER_NAME: "codex-bridge", GIT_COMMITTER_EMAIL: "codex-bridge@local",
    ...extra,
  });
}

export const EVIDENCE_GIT_FLAGS = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false",
  "-c", "core.quotepath=false", "-c", "core.symlinks=true", "-c", "core.fileMode=true",
  "-c", "core.ignoreCase=false", "-c", "diff.external=",
];

const RAW_EVIDENCE_ATTRIBUTES = "* -text -filter -ident -working-tree-encoding\n";
const EVIDENCE_CONFIG_STANZA = [
  "[core]",
  "\tfsync = loose-object,pack,derived-metadata",
  "\tfsyncMethod = fsync",
  "\tautocrlf = false",
  "\tsafecrlf = false",
  "\tquotepath = false",
  "[gc]",
  "\tauto = 0",
  "",
].join("\n");
const SNAPSHOT_CONFIG_STANZA = [
  "[user]",
  "\temail = codex-bridge@local",
  "\tname = codex-bridge",
  "[commit]",
  "\tgpgsign = false",
  "[core]",
  "\tautocrlf = false",
  "\tsafecrlf = false",
  "",
].join("\n");

export function normalizeCwd(input: string): string {
  if (!path.isAbsolute(input)) throw new Error(`cwd must be absolute: ${input}`);
  const r = realpathSync(input);
  if (!statSync(r).isDirectory()) throw new Error(`cwd must be a directory: ${input}`);
  return r;
}

export function git(cwd: string, args: string[], envExtra: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", maxBuffer: MAX_GIT_BUFFER, env: buildGitEnv(envExtra), stdio: ["ignore", "pipe", "pipe"],
  });
}

export function gitBare(gitDir: string, args: string[], opts?: { input?: string | Buffer; env?: Record<string, string> }): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", [...EVIDENCE_GIT_FLAGS, "--git-dir", gitDir, ...args], {
    encoding: "utf8", maxBuffer: MAX_GIT_BUFFER, env: buildEvidenceGitEnv(opts?.env),
    input: opts?.input, stdio: ["pipe", "pipe", "pipe"],
  });
  if (r.error) throw r.error;
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export function gitBareBuffer(gitDir: string, args: string[], opts?: { input?: string | Buffer; env?: Record<string, string> }): Buffer {
  const r = spawnSync("git", [...EVIDENCE_GIT_FLAGS, "--git-dir", gitDir, ...args], {
    maxBuffer: MAX_GIT_BUFFER, env: buildEvidenceGitEnv(opts?.env),
    input: opts?.input, stdio: [opts?.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.slice(0, 3).join(" ")} failed (${r.status}): ${(r.stderr || "").toString("utf8").trim()}`);
  return r.stdout as Buffer;
}

export function readBlobsBatch(evidenceGitDir: string, oids: readonly string[]): Map<string, Buffer> {
  const unique = [...new Set(oids.filter(Boolean))];
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const raw = gitBareBuffer(evidenceGitDir, ["cat-file", "--batch"], { input: unique.join("\n") + "\n" });
  let offset = 0;
  while (offset < raw.length) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = raw.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const sp1 = header.indexOf(" ");
    const oid = sp1 > 0 ? header.slice(0, sp1) : header;
    const rest = sp1 > 0 ? header.slice(sp1 + 1) : "";
    if (rest === "missing" || rest.startsWith("missing ")) throw new Error(`Missing blob in evidence store: ${oid}`);
    const sp2 = rest.indexOf(" ");
    const size = Number(sp2 > 0 ? rest.slice(sp2 + 1) : "");
    if (!Number.isInteger(size) || size < 0 || offset + size > raw.length) {
      throw new Error(`Malformed cat-file --batch stream for ${oid} (header: ${header})`);
    }
    out.set(oid, Buffer.from(raw.subarray(offset, offset + size)));
    offset += size + 1;
  }
  return out;
}

export function isGitRepo(cwd: string): boolean {
  try { return git(cwd, ["rev-parse", "--is-inside-work-tree"]).trim() === "true"; } catch { return false; }
}
export function getGitRoot(cwd: string): string { return normalizeCwd(git(cwd, ["rev-parse", "--show-toplevel"]).trim()); }
export function getGitDir(cwd: string): string {
  const r = git(cwd, ["rev-parse", "--git-dir"]).trim();
  return path.isAbsolute(r) ? r : path.resolve(cwd, r);
}
export function resolveExecContext(cwd: string): ExecContext {
  const g = isGitRepo(cwd);
  return { runCwd: cwd, gitRoot: g ? getGitRoot(cwd) : cwd, gitRepo: g };
}

export function getWorktreeStatus(cwd: string): StatusFile[] {
  try {
    const p = git(cwd, ["status", "--porcelain=v1", "-z", "-uall"]).split("\0").filter(Boolean);
    const f: StatusFile[] = [];
    for (let i = 0; i < p.length; i++) {
      const xy = p[i].slice(0, 2), pp = p[i].slice(3);
      if (xy.includes("R") || xy.includes("C")) i++;
      f.push({ xy, path: pp });
    }
    return f;
  } catch { return []; }
}

export function getUntrackedStats(
  cwd: string,
  limit = Infinity,
  excludedTopDirs: readonly string[] = [],
): { count: number; totalBytes: number; largest: { path: string; bytes: number }[]; stoppedEarly: boolean } {
  let r = "";
  try { r = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]); }
  catch (e: any) { throw new Error(`Unable to enumerate untracked files; snapshot safety cannot be verified. ${String(e?.message || e).slice(0, 300)}`); }
  const excl = new Set(excludedTopDirs);
  const fs = r.split("\0").filter((p) => p && !excl.has(p.split("/")[0]));
  let tb = 0, se = false;
  const lg: { path: string; bytes: number }[] = [];
  for (const p of fs) {
    try {
      const s = statSync(path.join(cwd, p));
      if (!s.isFile()) continue;
      tb += s.size;
      lg.push({ path: p, bytes: s.size });
      if (tb > limit) { se = true; break; }
    } catch {}
  }
  lg.sort((a, b) => b.bytes - a.bytes);
  return { count: fs.length, totalBytes: tb, largest: lg.slice(0, 10), stoppedEarly: se };
}

export function assertSnapshotSafe(cwd: string, maxMb: number, maxFiles = 20_000, excludedTopDirs: readonly string[] = []) {
  const l = maxMb * 1024 * 1024;
  const s = getUntrackedStats(cwd, l, excludedTopDirs);
  if (s.count > maxFiles) throw new Error(`Untracked file count ${s.count} exceeds ${maxFiles}. Add to .gitignore or set allow_large_untracked_snapshot=true.`);
  if (s.totalBytes > l) throw new Error(`Untracked files exceed ${maxMb}MB. Add to .gitignore or set allow_large_untracked_snapshot=true. Largest: ${s.largest.slice(0, 3).map((x) => `${x.path}(${Math.round(x.bytes / 1024 / 1024)}MB)`).join(", ")}`);
}

function ensureRawAttributes(evidenceGitDir: string): void {
  const attrPath = path.join(evidenceGitDir, "info", "attributes");
  if (!existsSync(attrPath)) {
    ensureDir(path.dirname(attrPath));
    writeFileSync(attrPath, RAW_EVIDENCE_ATTRIBUTES, { mode: 0o600 });
  }
}

export function initEvidenceStore(evidenceGitDir: string): void {
  ensureDir(evidenceGitDir);
  const init = gitBare(evidenceGitDir, ["init", "--bare", "-q"]);
  if (init.status !== 0) throw new Error(`initEvidenceStore failed: ${init.stderr.trim()}`);
  appendFileSync(path.join(evidenceGitDir, "config"), "\n" + EVIDENCE_CONFIG_STANZA, { mode: 0o600 });
  ensureRawAttributes(evidenceGitDir);
}

function walkPlainFiles(rootDir: string, excludedTop: ReadonlySet<string>, prefix = ""): string[] {
  const out: string[] = [];
  let entries;
  try { entries = readdirSync(prefix ? path.join(rootDir, prefix) : rootDir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === ".git" || (!prefix && excludedTop.has(entry.name))) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkPlainFiles(rootDir, excludedTop, rel));
    else out.push(rel);
  }
  return out;
}

function hasNoSymlinkAncestor(rootDir: string, relPath: string, dirCache: Map<string, boolean>): boolean {
  const parts = relPath.split("/");
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    const cached = dirCache.get(cur);
    if (cached !== undefined) { if (!cached) return false; continue; }
    try {
      const isDir = lstatSync(cur).isDirectory();
      dirCache.set(cur, isDir);
      if (!isDir) return false;
    } catch { dirCache.set(cur, false); return false; }
  }
  return true;
}

function enumerateCapturePaths(dir: string, extraForcePaths: readonly string[] = [], excludedTopDirs: readonly string[] = []): string[] {
  const excludedTop = new Set(excludedTopDirs), forceSet = new Set(extraForcePaths);
  const dirCache = new Map<string, boolean>(), pathSet = new Set<string>();
  let fromGitLs = false;

  if (isGitRepo(dir)) {
    const r = spawnSync("git", ["-C", dir, "-c", "core.quotepath=false", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      encoding: "utf8", maxBuffer: MAX_GIT_BUFFER, env: buildGitEnv(), stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.status === 0 && r.stdout !== null) {
      fromGitLs = true;
      for (const p of r.stdout.split("\0")) {
        if (!p || p === ".git" || p.startsWith(".git/")) continue;
        if (excludedTop.has(p.split("/")[0]) && !forceSet.has(p)) continue;
        pathSet.add(p);
      }
    } else {
      for (const p of walkPlainFiles(dir, excludedTop)) pathSet.add(p);
    }
  } else {
    for (const p of walkPlainFiles(dir, excludedTop)) pathSet.add(p);
  }

  for (const p of extraForcePaths) {
    if (!p || p === ".git" || p.startsWith(".git/") || !hasNoSymlinkAncestor(dir, p, dirCache)) continue;
    try { lstatSync(path.join(dir, p)); pathSet.add(p); } catch {}
  }

  const valid: string[] = [];
  for (const rel of [...pathSet].sort()) {
    if ((!fromGitLs || forceSet.has(rel)) && !hasNoSymlinkAncestor(dir, rel, dirCache)) continue;
    try {
      const st = lstatSync(path.join(dir, rel));
      if (st.isFile() || st.isSymbolicLink()) valid.push(rel);
    } catch {}
  }
  return valid;
}

export function listTreePaths(evidenceGitDir: string, treeOid: string): string[] {
  if (treeOid === EMPTY_TREE_OID) return [];
  const r = gitBare(evidenceGitDir, ["ls-tree", "-r", "-z", "--name-only", treeOid]);
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * Capture exact raw disk bytes of `srcDir` into `evidenceGitDir` via a persistent raw index.
 * `$GIT_DIR/info/attributes` enforces `-text -filter -ident -working-tree-encoding`, while Git's
 * native stat + racy-git cache skips unchanged blobs in `O(N_stat + B_dirty)`.
 */
export function captureTreeIntoEvidence(
  srcDir: string,
  evidenceGitDir: string,
  pinRef: string,
  extraForcePaths: readonly string[] = [],
  excludedTopDirs: readonly string[] = [],
): string {
  ensureRawAttributes(evidenceGitDir);
  const realSrc = normalizeCwd(srcDir);
  const validPaths = enumerateCapturePaths(realSrc, extraForcePaths, excludedTopDirs);
  const rawIdx = path.join(evidenceGitDir, `raw-idx-${resourceKey(realSrc)}`);
  if (existsSync(`${rawIdx}.lock`)) { try { unlinkSync(`${rawIdx}.lock`); } catch {} }

  let treeOid = EMPTY_TREE_OID;
  if (validPaths.length === 0) {
    if (existsSync(rawIdx)) { try { unlinkSync(rawIdx); } catch {} }
  } else {
    const validSet = new Set(validPaths);
    if (existsSync(rawIdx)) {
      const prev = gitBare(evidenceGitDir, ["ls-files", "-z"], { env: { GIT_INDEX_FILE: rawIdx } });
      if (prev.status === 0 && prev.stdout) {
        const toRemove = prev.stdout.split("\0").filter((p) => p && !validSet.has(p));
        if (toRemove.length > 0) {
          const rmRes = gitBare(evidenceGitDir, ["--work-tree", realSrc, "update-index", "--force-remove", "-z", "--stdin"], {
            input: toRemove.map((p) => `${p}\0`).join(""), env: { GIT_INDEX_FILE: rawIdx },
          });
          if (rmRes.status !== 0) { try { unlinkSync(rawIdx); } catch {} }
        }
      } else if (prev.status !== 0) {
        try { unlinkSync(rawIdx); } catch {}
      }
    }
    const upd = gitBare(evidenceGitDir, ["--work-tree", realSrc, "update-index", "--add", "--replace", "-z", "--stdin"], {
      input: validPaths.map((p) => `${p}\0`).join(""), env: { GIT_INDEX_FILE: rawIdx },
    });
    if (upd.status !== 0) throw new Error(`update-index raw capture failed: ${upd.stderr.trim()}`);
    const wt = gitBare(evidenceGitDir, ["write-tree"], { env: { GIT_INDEX_FILE: rawIdx } });
    if (wt.status !== 0) throw new Error(`write-tree failed: ${wt.stderr.trim()}`);
    treeOid = wt.stdout.trim();
  }

  pinTreeInEvidence(evidenceGitDir, treeOid, pinRef);
  return treeOid;
}

export function pinTreeInEvidence(evidenceGitDir: string, treeOid: string, pinRef: string): void {
  const u = gitBare(evidenceGitDir, ["update-ref", pinRef, treeOid]);
  if (u.status !== 0) throw new Error(`update-ref pin failed: ${u.stderr.trim()}`);
}

function copyFileCowOrRegular(src: string, dst: string): void {
  ensureDir(path.dirname(dst));
  try { copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE); }
  catch { copyFileSync(src, dst); }
}

function repoUsesMonorepoOrInternalLinks(parentReal: string, parentNmReal: string): boolean {
  try {
    const pkgPath = path.join(parentReal, "package.json");
    if (existsSync(pkgPath) && JSON.parse(readFileSync(pkgPath, "utf8"))?.workspaces) return true;
  } catch {}
  try {
    const pnpmWs = path.join(parentReal, "pnpm-workspace.yaml");
    if (existsSync(pnpmWs) && /^\s*packages\s*:/m.test(readFileSync(pnpmWs, "utf8"))) return true;
  } catch {}

  const isInternalTarget = (entryPath: string): boolean => {
    let st;
    try { st = lstatSync(entryPath); } catch { return false; }
    if (!st.isSymbolicLink()) return false;
    try {
      const targetReal = realpathSync(entryPath);
      return (targetReal === parentReal || targetReal.startsWith(parentReal + path.sep))
        && !(targetReal === parentNmReal || targetReal.startsWith(parentNmReal + path.sep));
    } catch { return true; }
  };

  let entries;
  try { entries = readdirSync(parentNmReal, { withFileTypes: true }); } catch { return true; }
  for (const e of entries) {
    const full = path.join(parentNmReal, e.name);
    if (isInternalTarget(full)) return true;
    if (e.name.startsWith("@") && e.isDirectory()) {
      try { for (const sub of readdirSync(full)) if (isInternalTarget(path.join(full, sub))) return true; } catch {}
    }
  }
  return false;
}

function mountSafeNodeModules(parentGitRoot: string, srcDir: string, originPaths: readonly string[]): { status: DepsMountStatus; ephemeralTopDirs: string[] } {
  const parentNm = path.join(parentGitRoot, "node_modules");
  try { if (!lstatSync(parentNm).isDirectory()) return { status: "skipped_no_deps", ephemeralTopDirs: [] }; }
  catch { return { status: "skipped_no_deps", ephemeralTopDirs: [] }; }
  if (originPaths.some((p) => p === "node_modules" || p.startsWith("node_modules/")) || existsSync(path.join(srcDir, "node_modules"))) {
    return { status: "skipped_monorepo", ephemeralTopDirs: [] };
  }
  let parentReal: string, parentNmReal: string;
  try { parentReal = realpathSync(parentGitRoot); parentNmReal = realpathSync(parentNm); }
  catch { return { status: "skipped_no_deps", ephemeralTopDirs: [] }; }
  if (repoUsesMonorepoOrInternalLinks(parentReal, parentNmReal)) return { status: "skipped_monorepo", ephemeralTopDirs: [] };

  const dstNm = path.join(srcDir, "node_modules");
  mkdirSync(dstNm, { mode: 0o755 });
  mkdirSync(path.join(dstNm, ".vite"), { mode: 0o755 });
  mkdirSync(path.join(dstNm, ".cache"), { mode: 0o755 });
  for (const name of readdirSync(parentNmReal)) {
    if (name === ".vite" || name === ".cache" || name === ".DS_Store") continue;
    symlinkSync(path.join(parentNmReal, name), path.join(dstNm, name));
  }
  const infoExclude = path.join(srcDir, ".git", "info", "exclude");
  ensureDir(path.dirname(infoExclude));
  appendFileSync(infoExclude, "\n/node_modules/\n/.bridge-tmp/\n", { mode: 0o600 });
  return { status: "linked_node_modules", ephemeralTopDirs: ["node_modules", ".bridge-tmp"] };
}

export function createSnapshotWorkspace(
  parentGitRoot: string,
  workspaceId: string,
  baseSpec = "HEAD",
  opts?: { deps?: DepsMode; hasPrepare?: boolean },
): WorkspaceMeta {
  const wsRoot = workspaceDir(workspaceId), srcDir = path.join(wsRoot, "src"), evidenceGitDir = path.join(wsRoot, "evidence.git");
  ensureDir(wsRoot);
  ensureDir(srcDir);

  const depsMode: DepsMode = opts?.deps ?? "auto";
  const parentDirtyAtCreate = getWorktreeStatus(parentGitRoot).length > 0;
  let originCommit: string | null = null;
  try {
    originCommit = git(parentGitRoot, ["rev-parse", "--verify", `${baseSpec === "working_tree" ? "HEAD" : baseSpec}^{commit}`]).trim();
  } catch (e: any) {
    if (baseSpec !== "working_tree") {
      rmSync(wsRoot, { recursive: true, force: true });
      throw new Error(`Invalid base ref '${baseSpec}': ${String(e?.message || e).trim()}`);
    }
  }

  try {
    if (baseSpec === "working_tree") {
      for (const rel of enumerateCapturePaths(parentGitRoot)) {
        if (isSensitivePath(rel)) continue;
        const src = path.join(parentGitRoot, rel), dst = path.join(srcDir, rel);
        let st;
        try { st = lstatSync(src); } catch { continue; }
        if (st.isSymbolicLink()) { ensureDir(path.dirname(dst)); symlinkSync(readlinkSync(src), dst); }
        else if (st.isFile()) { copyFileCowOrRegular(src, dst); try { chmodSync(dst, (st.mode & 0o111) !== 0 ? 0o755 : 0o644); } catch {} }
      }
    } else if (originCommit) {
      const parentGitDir = getGitDir(parentGitRoot), tmpIdx = path.join(wsRoot, `checkout-idx-${process.pid}`);
      try {
        const rt = spawnSync("git", ["-C", parentGitRoot, "read-tree", originCommit], {
          encoding: "utf8", env: buildGitEnv({ GIT_INDEX_FILE: tmpIdx }), stdio: ["ignore", "pipe", "pipe"],
        });
        if (rt.status !== 0) throw new Error(`read-tree ${originCommit} failed: ${(rt.stderr || "").trim()}`);
        const co = spawnSync("git", ["--git-dir", parentGitDir, "--work-tree", srcDir, "checkout-index", "-a", "-f"], {
          encoding: "utf8", env: buildGitEnv({ GIT_INDEX_FILE: tmpIdx }), stdio: ["ignore", "pipe", "pipe"],
        });
        if (co.status !== 0) throw new Error(`checkout-index failed: ${(co.stderr || "").trim()}`);
      } finally { try { unlinkSync(tmpIdx); } catch {} }
    }

    initEvidenceStore(evidenceGitDir);
    const realEvidenceDir = realpathSync(evidenceGitDir);
    const originTree = captureTreeIntoEvidence(srcDir, realEvidenceDir, "refs/codex-bridge/origin");
    const originPaths = listTreePaths(realEvidenceDir, originTree);

    git(srcDir, ["init", "-q"]);
    appendFileSync(path.join(srcDir, ".git", "config"), "\n" + SNAPSHOT_CONFIG_STANZA, { mode: 0o600 });
    const altFile = path.join(srcDir, ".git", "objects", "info", "alternates");
    ensureDir(path.dirname(altFile));
    writeFileSync(altFile, path.join(realEvidenceDir, "objects") + "\n", { mode: 0o600 });

    if (originTree !== EMPTY_TREE_OID) {
      git(srcDir, ["read-tree", originTree]);
      spawnSync("git", ["-C", srcDir, "update-index", "-q", "--refresh"], { env: buildGitEnv(), stdio: "ignore" });
    }
    const baseCommit = git(srcDir, ["commit-tree", originTree, "-m", "codex-bridge snapshot base"]).trim();
    git(srcDir, ["update-ref", "HEAD", baseCommit]);

    let depsStatus: DepsMountStatus = "disabled", ephemeralTopDirs: string[] = [];
    if (depsMode === "auto") {
      if (opts?.hasPrepare) depsStatus = "skipped_prepare";
      else {
        const mounted = mountSafeNodeModules(parentGitRoot, srcDir, originPaths);
        depsStatus = mounted.status;
        ephemeralTopDirs = mounted.ephemeralTopDirs;
      }
    }

    const meta: WorkspaceMeta = {
      workspaceId, kind: "snapshot", parentGitRoot, srcDir: realpathSync(srcDir),
      evidenceGitDir: realEvidenceDir, baseSpec, originCommit, originTree, parentDirtyAtCreate,
      nextSeq: 1, ephemeralTopDirs, depsMode, depsStatus, appliedWatermarks: {}, createdAt: new Date().toISOString(),
    };
    writeWorkspaceMeta(meta);
    return meta;
  } catch (e) {
    try { rmSync(wsRoot, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

export function isSensitivePath(p?: string): boolean { return Boolean(p && SENSITIVE_RE.test(p)); }

export function sha256File(ap: string, max = SENSITIVE_HASH_MAX): { sha256: string; truncated: boolean } {
  const fd = openSync(ap, "r");
  try {
    const h = createHash("sha256"), b = Buffer.alloc(65536);
    let t = 0;
    while (t < max) {
      const n = readSync(fd, b, 0, Math.min(b.length, max - t), t);
      if (n <= 0) break;
      h.update(b.subarray(0, n));
      t += n;
    }
    return { sha256: h.digest("hex"), truncated: statSync(ap).size > max };
  } finally { closeSync(fd); }
}

export function fingerprintFile(ap: string): FileFingerprint {
  try {
    const s = statSync(ap);
    if (!s.isFile()) return { exists: true, size: s.size, mtimeMs: s.mtimeMs };
    const h = sha256File(ap);
    return { exists: true, size: s.size, mtimeMs: s.mtimeMs, sha256: h.sha256, hashTruncated: h.truncated };
  } catch { return { exists: false }; }
}

export function snapshotFsSentinel(cwd: string): FsSentinelResult {
  let r = "";
  try { r = git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...SENSITIVE_PATHSPECS]); }
  catch (e: any) { return { snapshot: {}, warnings: [`Sentinel scan failed; sensitive alias detection may be incomplete: ${String(e?.message || e).slice(0, 300)}`] }; }
  const o: FsSentinelSnapshot = {};
  for (const p of r.split("\0").filter(Boolean)) if (isSensitivePath(p)) o[p] = fingerprintFile(path.join(cwd, p));
  return { snapshot: o, warnings: [] };
}

export function diffFsSentinel(b: FsSentinelSnapshot, a: FsSentinelSnapshot): FsSentinelChange[] {
  const ch: FsSentinelChange[] = [];
  for (const p of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const x = b[p] || { exists: false }, y = a[p] || { exists: false };
    if (!x.exists && y.exists) ch.push({ path: p, kind: "created" });
    else if (x.exists && !y.exists) ch.push({ path: p, kind: "deleted" });
    else if (x.exists && y.exists && (x.size !== y.size || x.sha256 !== y.sha256 || x.mtimeMs !== y.mtimeMs)) ch.push({ path: p, kind: "modified" });
  }
  return ch;
}

export function hasTruncatedSensitiveFp(s: FsSentinelSnapshot): boolean {
  return Object.values(s).some((fp) => fp.exists && fp.hashTruncated);
}

function fpKey(fp: FileFingerprint | undefined): string | undefined {
  return (!fp?.exists || !fp.sha256 || fp.hashTruncated || fp.size === undefined) ? undefined : `${fp.size}:${fp.sha256}`;
}

export function isSensitiveDiffFile(f: DiffFile): boolean { return isSensitivePath(f.path) || isSensitivePath(f.from); }
export function sensitiveDisplayName(f: DiffFile): string { return f.from ? `${f.from} -> ${f.path}` : f.path; }
export function aliasDisplay(a: SensitiveAlias): string { return `${a.source} -> ${a.path} (${a.reason})`; }

export function detectAliases(cwd: string, files: DiffFile[], fsB: FsSentinelSnapshot, fsA: FsSentinelSnapshot): SensitiveAlias[] {
  const exactIdx = new Map<string, string[]>(), oversizedIdx = new Map<number, string[]>();
  const add = (src: string, fp: FileFingerprint | undefined) => {
    if (!fp?.exists || fp.size === undefined) return;
    if (fp.hashTruncated) oversizedIdx.set(fp.size, [...(oversizedIdx.get(fp.size) || []), src]);
    else if (fp.sha256) {
      const k = `${fp.size}:${fp.sha256}`;
      exactIdx.set(k, [...(exactIdx.get(k) || []), src]);
    }
  };
  for (const [p, fp] of Object.entries(fsB)) add(p, fp);
  for (const [p, fp] of Object.entries(fsA)) add(p, fp);
  for (const f of files) {
    if (!isSensitiveDiffFile(f)) continue;
    for (const p of [f.path, f.from].filter(Boolean) as string[]) add(p, fingerprintFile(path.join(cwd, p)));
  }
  if (exactIdx.size === 0 && oversizedIdx.size === 0) return [];

  const aliases: SensitiveAlias[] = [], seen = new Set<string>();
  const push = (p: string, src: string, reason: AliasReason) => {
    const id = `${src}\0${p}\0${reason}`;
    if (!seen.has(id)) { seen.add(id); aliases.push({ path: p, source: src, reason }); }
  };
  for (const f of files) {
    if (isSensitiveDiffFile(f) || f.status.startsWith("D")) continue;
    const abs = path.join(cwd, f.path);
    try {
      const sz = statSync(abs);
      if (!sz.isFile()) continue;
      if (sz.size > SENSITIVE_HASH_MAX) {
        const osrc = oversizedIdx.get(sz.size);
        if (osrc?.length) push(f.path, osrc[0], "matches_oversized_sensitive_size");
        continue;
      }
    } catch { continue; }
    const k = fpKey(fingerprintFile(abs));
    const srcs = k ? exactIdx.get(k) : undefined;
    if (srcs?.length) push(f.path, srcs[0], "matches_sensitive_content");
  }
  return aliases;
}

export function parseNameStatusZ(raw: string): DiffFile[] {
  const p = raw.split("\0").filter(Boolean), f: DiffFile[] = [];
  for (let i = 0; i < p.length;) {
    const s = p[i++];
    if (!s) break;
    if (s.startsWith("R") || s.startsWith("C")) {
      const fr = p[i++], to = p[i++];
      if (!fr || !to) break;
      f.push({ status: s, from: fr, path: to });
    } else {
      const pp = p[i++];
      if (!pp) break;
      f.push({ status: s, path: pp });
    }
  }
  return f;
}

function gitBareDiffToFile(evidenceGitDir: string, args: string[], out: string) {
  const fd = openSync(out, "w", 0o600);
  try {
    const r = spawnSync("git", [...EVIDENCE_GIT_FLAGS, "--git-dir", evidenceGitDir, ...args], {
      env: buildEvidenceGitEnv(), stdio: ["ignore", fd, "pipe"], encoding: "utf8", maxBuffer: 2 * 1024 * 1024,
    });
    if (r.error) throw r.error;
    if (r.status !== 0) {
      const se = typeof r.stderr === "string" ? r.stderr.trim() : "";
      throw new Error(`git ${args.slice(0, 3).join(" ")} failed (${r.status})${se ? `: ${se}` : ""}`);
    }
  } finally { closeSync(fd); }
}

export function readUtf8Prefix(fp: string, max: number): string {
  const fd = openSync(fp, "r");
  try {
    const b = Buffer.alloc(max + 4);
    const n = readSync(fd, b, 0, b.length, 0);
    const d = new StringDecoder("utf8");
    return d.write(b.subarray(0, n)) + d.end();
  } finally { closeSync(fd); }
}

export function readUtf8Tail(fp: string, maxBytes: number): string {
  try {
    if (!existsSync(fp)) return "";
    const st = statSync(fp);
    if (st.size === 0) return "";
    const len = Math.min(st.size, maxBytes), fd = openSync(fp, "r");
    try {
      const b = Buffer.alloc(len);
      const n = readSync(fd, b, 0, len, Math.max(0, st.size - len));
      const d = new StringDecoder("utf8");
      let txt = d.write(b.subarray(0, n)) + d.end();
      if (st.size > len) { const nl = txt.indexOf("\n"); if (nl >= 0) txt = txt.slice(nl + 1); }
      return txt.trim();
    } finally { closeSync(fd); }
  } catch { return ""; }
}

export function appendBounded(cur: string, add: string, max: number): { text: string; full: boolean } {
  if (cur.length >= max) return { text: cur, full: true };
  const room = max - cur.length;
  return { text: cur + add.slice(0, room), full: add.length > room };
}

function buildSmartPreviewCommon(
  renderFileDiff: (f: DiffFile) => string, files: DiffFile[], diffPath: string, maxC: number, aliases: SensitiveAlias[] = [],
): { text: string; truncated: boolean; mode: "full" | "review-prioritized" } {
  const fullB = statSync(diffPath).size;
  const aliasSet = new Set(aliases.map((a) => a.path));
  const isOmit = (f: DiffFile) => isSensitiveDiffFile(f) || aliasSet.has(f.path) || Boolean(f.from && aliasSet.has(f.from));
  const omitDisp = [...files.filter(isSensitiveDiffFile).map(sensitiveDisplayName), ...aliases.map(aliasDisplay)];
  const omitted = files.filter(isOmit), nonOmit = files.filter((f) => !isOmit(f));

  if (fullB === 0 && omitted.length > 0 && nonOmit.length === 0) {
    return { text: `Only sensitive files changed. Content intentionally omitted.\nSensitive files: ${omitDisp.join(", ")}`, truncated: false, mode: "review-prioritized" };
  }
  if (fullB <= maxC) {
    let t = readUtf8Prefix(diffPath, maxC + 16);
    if (omitDisp.length > 0) t += `\n\n[Sensitive file content omitted: ${omitDisp.join(", ")}]`;
    return { text: t, truncated: false, mode: "full" };
  }

  const primary = nonOmit.filter((f) => !LOW_VALUE_RE.test(f.path));
  const secondary = nonOmit.filter((f) => LOW_VALUE_RE.test(f.path));
  let out = "", hit = false;
  const add = (s: string) => { const r = appendBounded(out, s, maxC); out = r.text; hit = hit || r.full; };
  add([
    `Diff is large (${fullB} bytes). Review-prioritized preview.`,
    `Full patch: ${diffPath}`,
    omitDisp.length ? `Sensitive (content omitted): ${omitDisp.join(", ")}` : "",
    secondary.length && primary.length ? `Low-value deprioritized: ${secondary.slice(0, LOW_VALUE_HEADER_LIMIT).map((f) => f.path).join(", ")}` : "",
    "",
  ].filter(Boolean).join("\n"));
  const addFile = (f: DiffFile) => {
    if (hit || isOmit(f)) return;
    add(`\n===== ${f.status} ${f.from ? `${f.from} → ` : ""}${f.path} =====\n`);
    if (hit) return;
    try { add(renderFileDiff(f) || "[no textual diff]\n"); } catch { add("[per-file diff unavailable]\n"); }
  };
  for (const f of primary.slice(0, PRIMARY_PREVIEW_FILE_LIMIT)) addFile(f);
  if (primary.length === 0 && secondary.length > 0) {
    add("\nNo primary source diff. Showing low-value changes.\n");
    for (const f of secondary.slice(0, SECONDARY_PREVIEW_FILE_LIMIT)) addFile(f);
  }
  if (primary.length === 0 && secondary.length === 0 && omitted.length > 0) add("\nOnly sensitive files changed. Content intentionally omitted.\n");
  const notice = `\n\n...(preview truncated; full patch: ${diffPath})`;
  if (hit) out = out.length + notice.length <= maxC ? out + notice : out.slice(0, Math.max(0, maxC - notice.length)) + notice;
  return { text: out, truncated: hit, mode: "review-prioritized" };
}

const SENSITIVE_REF_RE = /(["'`])(?:\.\/)?(?:\.env(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_-]+\.env(?:\.[A-Za-z0-9_-]+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|[^"'`\s]+\.(pem|key|p12|pfx|crt))\1/g;

export function detectSensitivePathRefs(diffPath: string, maxBytes = 1_000_000): string[] {
  let text: string;
  try { text = readUtf8Prefix(diffPath, maxBytes); } catch { return []; }
  const refs = new Set<string>();
  SENSITIVE_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SENSITIVE_REF_RE.exec(text)) && refs.size < 20) refs.add(m[0].slice(1, -1));
  return [...refs];
}

export function buildRiskFlags(files: DiffFile[], fullB: number, aliases: SensitiveAlias[] = [], diffPath?: string): string[] {
  const fl: string[] = [];
  if (fullB > 1_000_000) fl.push("large_diff_over_1mb");
  const s = [...files.filter(isSensitiveDiffFile).map(sensitiveDisplayName), ...aliases.map(aliasDisplay)];
  if (s.length) fl.push(`sensitive_paths:${s.join(",")}`);
  const l = files.filter((f) => LOW_VALUE_RE.test(f.path)).map((f) => f.path);
  if (l.length) fl.push(`lockfile_or_generated:${l.slice(0, 5).join(",")}`);
  if (diffPath) {
    const refs = detectSensitivePathRefs(diffPath);
    if (refs.length) fl.push(`sensitive_path_references:${refs.slice(0, 5).join(",")}`);
  }
  return fl;
}

export function collectEvidenceDiff(
  evidenceGitDir: string, workDir: string, beforeTree: string, afterTree: string,
  runDir: string, maxPreview: number, preDirtyCount: number,
  fsB: FsSentinelSnapshot = {}, fsA: FsSentinelSnapshot = {},
): GitDiffResult {
  if (beforeTree === afterTree) {
    return { is_git_repo: true, changed: false, summary: "No changes detected", files: [], diff_preview: "", diff_preview_mode: "full", diff_truncated: false, full_diff_bytes: 0, preexisting_dirty_files: preDirtyCount, risk_flags: [] };
  }
  const dp = path.join(runDir, "changes.patch");
  const summary = gitBare(evidenceGitDir, ["diff-tree", "--no-ext-diff", "-r", "--stat", ...DIFF_RENDER_ARGS, beforeTree, afterTree, "--"]).stdout.trim();
  const files = parseNameStatusZ(gitBare(evidenceGitDir, ["diff-tree", "--no-ext-diff", "-r", "--name-status", "-z", ...DIFF_DETECT_ARGS, beforeTree, afterTree, "--"]).stdout);
  const aliases = existsSync(workDir) ? detectAliases(workDir, files, fsB, fsA) : [];
  const sensitiveFiles = files.filter(isSensitiveDiffFile);
  const spSet = new Set<string>();
  for (const f of sensitiveFiles) { if (f.from) spSet.add(f.from); spSet.add(f.path); }
  for (const a of aliases) spSet.add(a.path);
  const excl = spSet.size > 0 ? [".", ...[...spSet].map((p) => `:(exclude,literal)${p}`)] : [];
  const allDisp = [...sensitiveFiles.map(sensitiveDisplayName), ...aliases.map(aliasDisplay)];
  gitBareDiffToFile(evidenceGitDir, ["diff-tree", "-p", "--binary", "--no-ext-diff", "-r", ...DIFF_RENDER_ARGS, beforeTree, afterTree, "--", ...excl], dp);
  if (excl.length > 1) writeFileSync(path.join(runDir, "sensitive-omitted.txt"), allDisp.join("\n") + "\n", { mode: 0o600 });
  const fullB = statSync(dp).size;
  const preview = buildSmartPreviewCommon(
    (f) => gitBare(evidenceGitDir, ["diff-tree", "-p", "--no-ext-diff", "-r", ...DIFF_RENDER_ARGS, beforeTree, afterTree, "--", ...(f.from ? [f.from, f.path] : [f.path])]).stdout,
    files, dp, maxPreview, aliases,
  );
  return {
    is_git_repo: true, changed: true, summary: summary || `${files.length} files changed`,
    files, diff_preview: preview.text, diff_preview_mode: preview.mode, diff_truncated: preview.truncated,
    diff_path: dp, full_diff_bytes: fullB, preexisting_dirty_files: preDirtyCount,
    risk_flags: buildRiskFlags(files, fullB, aliases, dp),
    sensitive_diff_omitted: allDisp.length > 0 ? allDisp : undefined,
  };
}

export function killTree(proc: ChildProcess, sig: NodeJS.Signals = "SIGTERM") {
  if (!proc.pid) return;
  try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch {} }
}

export function killPidTree(pid: number, sig: NodeJS.Signals = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} }
}

export function reapProcessGroup(codexPid: number | undefined): void {
  if (!codexPid || process.platform === "win32") return;
  try { process.kill(-codexPid, "SIGTERM"); } catch { return; }
  setTimeout(() => { try { process.kill(-codexPid, "SIGKILL"); } catch {} }, 1500).unref?.();
}

export function checkJsonlHealth(ev: EventSummary, sessionId: string): string | undefined {
  const total = Object.values(ev.counts).reduce((a, b) => a + b, 0);
  if (total === 0) return undefined;
  const known = [...KNOWN_JSONL_TYPES].reduce((a, t) => a + (ev.counts[t] || 0), 0);
  const unknownRatio = 1 - known / total;
  if (!sessionId) return `Codex JSONL schema may have changed: no thread.started received (${total} events, ${known} recognized).`;
  if (unknownRatio > 0.5 && total >= 5) return `Codex JSONL schema may have changed: ${Math.round(unknownRatio * 100)}% of ${total} events are unrecognized types.`;
  return undefined;
}

export function readCapped(p: string, max: number): { text: string; truncated: boolean } | undefined {
  try {
    if (!existsSync(p)) return undefined;
    const s = statSync(p);
    if (s.size <= max) return { text: readUtf8Prefix(p, max), truncated: false };
    return { text: readUtf8Prefix(p, Math.max(0, max - TRUNCATED_HEAD_MARKER.length)) + TRUNCATED_HEAD_MARKER, truncated: true };
  } catch { return undefined; }
}

export function cmdOk(c: string, a: string[] = [], opts?: { env?: NodeJS.ProcessEnv; timeout?: number }) {
  try {
    const r = spawnSync(c, a, {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024,
      timeout: opts?.timeout ?? 10_000, ...(opts?.env ? { env: opts.env } : {}),
    });
    if (r.error) return { ok: false, error: r.error.message || String(r.error) };
    if (r.status !== 0) return { ok: false, error: (r.stderr || "").trim() || (r.stdout || "").trim() || `exit ${r.status}` };
    return { ok: true, output: (r.stdout || "").trim() || (r.stderr || "").trim() };
  } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
}

export {
  computeThreeWayMerge, observeTargetPath, gitBlobOidOfFile, planTreeMaterialization,
  prepareApplyIntent, executeOrRecoverApplyIntent, resolveWorkspaceFrontier,
  type ThreeWayMergeResult, type MaterializationPlan, type WorkspaceFrontier,
} from "./apply.js";
