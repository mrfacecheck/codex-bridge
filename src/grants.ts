import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import { CODEX_BINARY, CODEX_BINARY_REALPATH, CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV, buildCodexEnv } from "./evidence.js";

export interface McpServerInfo { name: string; enabled: boolean; env: Record<string, unknown>; envVars: string[]; hasHttpSecrets: boolean }
export interface Grants { mcp: string[] }

const FORBIDDEN_NAME_RE = /(computer[-_]?use|cua[-_]?repl|node[-_]?repl|codex[-_]?app|codex[-_]?(dispatch|await|bridge|exec)|dispatch|osascript|applescript|seat[-_]?probe|desktop|shell|terminal|bash)/i;
const SECRET_VAR_RE = /(key|token|secret|passw|credential|auth|cookie|session)/i;
const SAFE_NAME_RE = /^[A-Za-z0-9_-]+$/;
export const SAFE_DEFAULT_KEYS = new Set([
  "model", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity",
  "service_tier", "model_provider", "chatgpt_base_url", "openai_base_url",
]);

export const SHADOW_DISABLED_FEATURES: readonly string[] = [
  "plugins", "remote_plugin", "plugin_discovery_prefetch", "plugin_sharing", "apps",
  "browser_use", "browser_use_external", "browser_use_full_cdp_access", "browser_annotation_api",
  "in_app_browser", "in_app_chat", "in_app_dictation", "in_app_local_automation", "in_app_updates", "in_app_voice",
  "computer_use", "daemon_auto_start", "daemon_updates", "hooks", "skill_mcp_dependency_install", "tui_workspace",
];

function realCodexHome(): string { return process.env.CODEX_HOME || path.join(homedir(), ".codex"); }

export class GrantRejection extends Error {
  constructor(public reasons: { server: string; reason: string }[]) {
    super(`grants.mcp rejected: ${reasons.map((r) => `${r.server}: ${r.reason}`).join("; ")}`);
  }
  toDetails() { return { code: "grant_rejected", rejected: this.reasons }; }
}

export function normalizeGrants(g?: { mcp?: string[] }): Grants {
  return { mcp: [...new Set((g?.mcp ?? []).map((s) => s.trim()).filter(Boolean))] };
}

export function gateGrantsStatic(grants: Grants): void {
  const bad: { server: string; reason: string }[] = [];
  for (const n of grants.mcp) {
    if (!SAFE_NAME_RE.test(n)) bad.push({ server: n, reason: "invalid server name" });
    else if (FORBIDDEN_NAME_RE.test(n)) bad.push({ server: n, reason: "forbidden class (delegation/desktop/exec/credential)" });
  }
  if (bad.length) throw new GrantRejection(bad);
}

export function listMcpServers(codexHome?: string, cwd?: string): McpServerInfo[] {
  const env = codexHome ? { ...buildCodexEnv(), CODEX_HOME: codexHome } : buildCodexEnv();
  const r = spawnSync(CODEX_BINARY, ["mcp", "list", "--json"], {
    encoding: "utf8", env, timeout: 30_000, ...(cwd && existsSync(cwd) ? { cwd } : {}),
  });
  if (r.status !== 0) throw new Error(`codex mcp list failed (exit ${r.status})`);
  const t = r.stdout ?? "", i = t.indexOf("[");
  if (i < 0) throw new Error("codex mcp list: no JSON array");
  return (JSON.parse(t.slice(i)) as any[]).map((s) => {
    const tr = s.transport ?? {};
    return {
      name: String(s.name), enabled: s.enabled !== false,
      env: tr.env && typeof tr.env === "object" ? tr.env : {},
      envVars: Array.isArray(tr.env_vars) ? tr.env_vars.map(String) : [],
      hasHttpSecrets: Boolean(tr.bearer_token_env_var || (tr.http_headers && Object.keys(tr.http_headers).length) || (tr.env_http_headers && Object.keys(tr.env_http_headers).length)),
    };
  });
}

export interface CliCapabilityProbe {
  binary: string; binaryIdentity: string; version: string | null;
  mcpListSupported: boolean; noDaemonSupported: boolean; darwinExecDenyEnforced: boolean | null;
}

const capabilityProbeCache = new Map<string, CliCapabilityProbe>();

function probeDarwinExecDeny(binary: string, baseEnv: NodeJS.ProcessEnv): boolean | null {
  if (process.platform !== "darwin") return null;
  try {
    const probeEnv: NodeJS.ProcessEnv = { ...baseEnv, [CODEX_BRIDGE_DENY_EXEC_SUBPATHS_ENV]: "/bin/echo" };
    const denied = spawnSync(binary, ["sandbox", "--", "/bin/echo", "__cb_deny_probe__"], { encoding: "utf8", env: probeEnv, timeout: 10_000 });
    const blocked = denied.status !== 0 && !(denied.stdout ?? "").includes("__cb_deny_probe__")
      && /Operation not permitted|Permission denied|EPERM/i.test(denied.stderr ?? "");
    if (!blocked) return false;
    return spawnSync(binary, ["sandbox", "--", "/usr/bin/true"], { encoding: "utf8", env: probeEnv, timeout: 10_000 }).status === 0;
  } catch { return false; }
}

export function probeCodexCapabilities(): CliCapabilityProbe {
  const target = CODEX_BINARY_REALPATH || CODEX_BINARY;
  let identity = target;
  try { const st = statSync(target); identity = `${target}:${st.size}:${Math.floor(st.mtimeMs)}`; } catch {}
  const cached = capabilityProbeCache.get(identity);
  if (cached) return cached;

  const env = buildCodexEnv();
  const ver = spawnSync(CODEX_BINARY, ["--version"], { encoding: "utf8", env, timeout: 10_000 });
  const version = ver.status === 0 ? ((ver.stdout || ver.stderr || "").trim() || null) : null;
  let mcpListSupported = false;
  try { listMcpServers(); mcpListSupported = true; } catch {}
  const noDaemonSupported = spawnSync(CODEX_BINARY, ["--no-daemon", "exec", "--help"], { encoding: "utf8", env, timeout: 5_000 }).status === 0;
  const probe: CliCapabilityProbe = {
    binary: CODEX_BINARY, binaryIdentity: identity, version, mcpListSupported, noDaemonSupported,
    darwinExecDenyEnforced: probeDarwinExecDeny(CODEX_BINARY, env),
  };
  capabilityProbeCache.set(identity, probe);
  return probe;
}

export function gateGrantsAgainstServers(grants: Grants, servers: McpServerInfo[]): void {
  const bad: { server: string; reason: string }[] = [];
  const byName = new Map(servers.map((s) => [s.name, s]));
  for (const n of grants.mcp) {
    const s = byName.get(n);
    if (!s) bad.push({ server: n, reason: "unknown server" });
    else if (Object.keys(s.env).length) bad.push({ server: n, reason: "carries env table (credential-adjacent)" });
    else if (s.envVars.some((v) => SECRET_VAR_RE.test(v))) bad.push({ server: n, reason: "forwards secret-named env vars" });
    else if (s.hasHttpSecrets) bad.push({ server: n, reason: "carries http auth material" });
  }
  if (bad.length) throw new GrantRejection(bad);
}

function createTomlTracker() {
  let mode: "none" | "basic" | "literal" = "none", depth = 0;
  return {
    isTopLevel: () => depth === 0 && mode === "none",
    advance(line: string): void {
      let i = 0;
      while (i < line.length) {
        if (mode !== "none") {
          const q = mode === "basic" ? '"' : "'";
          if (mode === "basic" && line[i] === "\\") { i += 2; continue; }
          if (line.startsWith(q + q + q, i)) {
            i += 3;
            for (let extra = 0; extra < 2 && line[i] === q; extra++) i++;
            mode = "none";
            continue;
          }
          i++;
          continue;
        }
        const c = line[i];
        if (c === "#") break;
        if (line.startsWith('"""', i)) { mode = "basic"; i += 3; continue; }
        if (line.startsWith("'''", i)) { mode = "literal"; i += 3; continue; }
        if (c === '"') { i++; while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1; i++; continue; }
        if (c === "'") { const e = line.indexOf("'", i + 1); i = e < 0 ? line.length : e + 1; continue; }
        if (c === "[") depth++; else if (c === "]") depth--;
        i++;
      }
      if (depth < 0) depth = 0;
    },
  };
}

function tableKeyUnder(headerPath: string, prefix: string): string | null {
  if (!headerPath.startsWith(prefix)) return null;
  const rest = headerPath.slice(prefix.length);
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const q = rest[0], e = rest.indexOf(q, 1);
    return e > 0 ? rest.slice(1, e) : null;
  }
  const e = rest.search(/[.\s]/);
  return (e < 0 ? rest : rest.slice(0, e)) || null;
}

function extractSectionsUnder(configToml: string, prefix: string): Map<string, string> {
  const tracker = createTomlTracker(), blocks = new Map<string, string[]>();
  let cur: string | null = null;
  for (const line of configToml.split("\n")) {
    const m = tracker.isTopLevel() ? line.match(/^\s*\[+\s*([^\]]+)\]+/) : null;
    if (m) {
      cur = tableKeyUnder(m[1].trim(), prefix);
      if (cur) { if (!blocks.has(cur)) blocks.set(cur, []); blocks.get(cur)!.push(line); }
      continue;
    }
    if (cur) blocks.get(cur)!.push(line);
    tracker.advance(line);
  }
  return new Map([...blocks].map(([k, v]) => [k, v.join("\n").trimEnd()]));
}

export function extractServerBlocks(configToml: string): Map<string, string> {
  return extractSectionsUnder(configToml, "mcp_servers.");
}

export function extractSafeCodexDefaults(configToml: string): { topLevelLines: string[]; providerName?: string; providerBlock?: string } {
  const tracker = createTomlTracker(), topLevelLines: string[] = [];
  let providerName: string | undefined;
  for (const line of configToml.split("\n")) {
    if (tracker.isTopLevel() && /^\s*\[+\s*([^\]]+)\]+/.test(line)) break;
    if (tracker.isTopLevel()) {
      const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/);
      if (kv && SAFE_DEFAULT_KEYS.has(kv[1])) {
        const val = kv[2];
        if (!val.startsWith("[") && !val.startsWith("{") && !val.startsWith('"""') && !val.startsWith("'''")) {
          topLevelLines.push(line.trim());
          if (kv[1] === "model_provider") {
            const pm = val.match(/^"([^"]+)"|^'([^']+)'/);
            if (pm) providerName = pm[1] ?? pm[2];
          }
        }
      }
    }
    tracker.advance(line);
  }
  const providerBlock = providerName ? extractSectionsUnder(configToml, "model_providers.").get(providerName) : undefined;
  return { topLevelLines, providerName, providerBlock };
}

const DARWIN_BROWSER_DENY_BINARIES: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Safari.app/Contents/MacOS/Safari",
  "/Applications/Firefox.app/Contents/MacOS/firefox",
  "/Applications/Arc.app/Contents/MacOS/Arc",
];

const DARWIN_BROWSER_RULE_JUSTIFICATION =
  "HOST_VISUAL_QA_REQUIRED: macOS sandboxed codex-bridge workers do not provide browser execution. Do not retry with alternate flags or Node/Python spawn; report HOST_VISUAL_QA_REQUIRED with target URLs/viewports to the parent.";

function buildDarwinNoBrowserRules(): string {
  return [
    "# Managed by codex-bridge (macOS Seatbelt browser capability boundary).",
    ...DARWIN_BROWSER_DENY_BINARIES.map((bin) => `prefix_rule(pattern=[${JSON.stringify(bin)}], decision="forbidden", justification=${JSON.stringify(DARWIN_BROWSER_RULE_JUSTIFICATION)})`),
    `prefix_rule(pattern=["open", "-a"], decision="forbidden", justification=${JSON.stringify(DARWIN_BROWSER_RULE_JUSTIFICATION)})`,
    `prefix_rule(pattern=["/usr/bin/open", "-a"], decision="forbidden", justification=${JSON.stringify(DARWIN_BROWSER_RULE_JUSTIFICATION)})`,
  ].join("\n") + "\n";
}

export function ensureDarwinNoBrowserRules(codexHome: string | undefined, sandbox?: string): void {
  if (!codexHome || process.platform !== "darwin" || sandbox === "danger-full-access") return;
  try {
    const rulesDir = path.join(codexHome, "rules");
    mkdirSync(rulesDir, { recursive: true, mode: 0o700 });
    const ruleFile = path.join(rulesDir, "darwin-no-browser.rules");
    if (!existsSync(ruleFile)) writeFileSync(ruleFile, buildDarwinNoBrowserRules(), { mode: 0o444 });
  } catch {}
}

export function resolveMcpHome(
  grants: Grants, runCwd: string, runDir: string, opts?: { sandbox?: string },
): { codexHome: string; probe: { name: string; enabled: boolean }[] } {
  gateGrantsStatic(grants);
  const home = realCodexHome(), realConfig = path.join(home, "config.toml");
  const rawConfig = existsSync(realConfig) ? readFileSync(realConfig, "utf8") : "";

  let blocks = new Map<string, string>();
  if (grants.mcp.length > 0) {
    gateGrantsAgainstServers(grants, listMcpServers());
    blocks = rawConfig ? extractServerBlocks(rawConfig) : new Map<string, string>();
    const missing = grants.mcp.filter((n) => !blocks.has(n));
    if (missing.length) throw new GrantRejection(missing.map((n) => ({ server: n, reason: "not defined in config.toml (plugin or unknown)" })));
  }

  const safeDefaults = rawConfig ? extractSafeCodexDefaults(rawConfig) : { topLevelLines: [] };
  const codexHome = path.join(runDir, "mcp-home");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const auth = path.join(home, "auth.json"), authDest = path.join(codexHome, "auth.json");
  if (existsSync(auth) && !existsSync(authDest)) symlinkSync(auth, authDest);

  const sections: string[] = ["check_for_update_on_startup = false\ninclude_apps_instructions = false"];
  if (safeDefaults.topLevelLines.length) sections.push(safeDefaults.topLevelLines.join("\n"));
  if (safeDefaults.providerBlock) sections.push(safeDefaults.providerBlock);
  sections.push(`[features]\n${SHADOW_DISABLED_FEATURES.map((f) => `${f} = false`).join("\n")}`);
  sections.push(`[projects.${JSON.stringify(runCwd)}]\ntrust_level = "trusted"`);
  for (const n of grants.mcp) sections.push(blocks.get(n)!);
  writeFileSync(path.join(codexHome, "config.toml"), sections.join("\n\n") + "\n", { mode: 0o600 });
  ensureDarwinNoBrowserRules(codexHome, opts?.sandbox);

  const granted = new Set(grants.mcp);
  const projectCodexConfig = path.join(runCwd, ".codex", "config.toml");
  if (existsSync(projectCodexConfig)) {
    try {
      const ungrantedProj = [...extractServerBlocks(readFileSync(projectCodexConfig, "utf8")).keys()].filter((n) => !granted.has(n));
      if (ungrantedProj.length > 0) {
        throw new GrantRejection(ungrantedProj.map((n) => ({ server: n, reason: "project .codex/config.toml injects ungranted MCP server" })));
      }
    } catch (e) { if (e instanceof GrantRejection) throw e; }
  }

  const probe = listMcpServers(codexHome, runCwd).map((s) => ({ name: s.name, enabled: s.enabled }));
  const leaked = probe.filter((p) => !granted.has(p.name)).map((p) => p.name);
  const dropped = grants.mcp.filter((n) => !probe.some((p) => p.name === n && p.enabled));
  if (leaked.length || dropped.length) {
    throw new GrantRejection([
      ...leaked.map((n) => ({ server: n, reason: "leaked into shadow home" })),
      ...dropped.map((n) => ({ server: n, reason: "grant not effective in shadow home" })),
    ]);
  }
  return { codexHome, probe };
}
