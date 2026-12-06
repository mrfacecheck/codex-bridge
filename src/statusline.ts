import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "fs";
import { homedir } from "os";
import path from "path";
import { isTerminal } from "./types.js";
import { isGitRepo, getGitRoot } from "./evidence.js";
import { getLatestRunForProject, readProgress, readRunMeta, readReviewPacket, reconcileRunSync } from "./progress.js";

function getCwd(): string {
  try {
    if (!process.stdin.isTTY) {
      const raw = readFileSync(0, "utf8").trim();
      if (raw) {
        const p = JSON.parse(raw);
        return p.cwd || p.current_dir || p.currentDir || p.workspace?.current_dir || p.workspace?.currentDir
          || p.workspace?.project_dir || p.workspace?.projectDir || p.workspace?.path || process.cwd();
      }
    }
  } catch {}
  return process.cwd();
}

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function statusLine() {
  const cwd = getCwd();
  let gitRoot: string | null = null;
  try { if (isGitRepo(cwd)) gitRoot = getGitRoot(cwd); } catch {}
  const latest = gitRoot ? getLatestRunForProject(gitRoot) : null;
  if (!latest) { process.stdout.write("Codex idle\n"); return; }

  reconcileRunSync(latest.runDir);
  const progress = readProgress(latest.runDir);
  if (!progress) { process.stdout.write("Codex idle\n"); return; }
  const shortId = latest.runId.slice(0, 4);

  if (isTerminal(progress.status)) {
    const review = readReviewPacket(latest.runDir) as Record<string, any> | null;
    const elapsed = progress.elapsedMs ? formatElapsed(progress.elapsedMs) : "--:--";
    const effectiveStatus = (review?.status as string) || progress.status;
    const label = effectiveStatus === "completed" ? "done" : effectiveStatus;
    const detail = review?.git_diff?.changed
      ? (review.git_diff.summary || `${review.git_diff.files?.length || 0} files changed`)
      : (progress.message || "");
    process.stdout.write(`Codex ${shortId} ${label} ${elapsed}  ${detail}\n`);
    return;
  }

  const meta = readRunMeta(latest.runDir);
  const elapsed = meta ? formatElapsed(Date.now() - new Date(meta.createdAt).getTime()) : "--:--";
  process.stdout.write(`Codex ${shortId} running ${elapsed}  ${progress.message || progress.status}\n`);
}

function installStatusline() {
  const settingsDir = path.join(homedir(), ".claude"), settingsPath = path.join(settingsDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, "utf8")); } catch {}
  } else {
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    try { chmodSync(settingsDir, 0o700); } catch {}
  }
  settings.statusLine = { type: "command", command: "codex-bridge statusline", refreshInterval: 2 };
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  process.stdout.write(`Wrote statusLine config to ${settingsPath}\n`);
}

if (process.argv[2] === "install") installStatusline();
else statusLine();
