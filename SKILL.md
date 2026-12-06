---
name: codex-bridge
description: Delegate implementation, multi-file edits, test authoring, or second-opinion review to OpenAI Codex CLI via the codex-bridge MCP server with isolated snapshot repos, raw-index Git tree evidence, receipt-projected 3-way merge apply, wait-any orchestration, and macOS Seatbelt kernel browser protection. Use when collaborating with Codex or orchestrating Codex workers.
---

# codex-bridge v3.3 Workflow

`codex-bridge` is a run-scoped MCP execution and evidence kernel between a planning/review agent and OpenAI Codex CLI (`codex_exec`, `codex_resume`, `codex_sessions`).

## 0. Scope & Triage

- **Use `codex-bridge`** for parallel multi-worker runs, multi-file isolated writes, concurrent point-in-time read-only audits, long background tasks, or second-opinion reviews requiring verified filesystem diffs.
- **Skip `codex-bridge`** for trivial one-line shell checks or pure live-browser/UI verification (run browser QA on the host outside Seatbelt).

## 1. Pre-flight (`doctor`)

On first use in a session or after any environment error, run:

```json
codex_sessions({ "action": "doctor" })
```

Verify:
- `codex_version.ok`, `codex_auth.ok`, `git_version.ok`, `cli_probe.mcpListSupported`, and `bridge_home_writable`.
- On **macOS**, check `darwin_exec_deny_enforced`:
  - `true`: bridge-private patched `codex` (`~/.codex-bridge/bin/codex`) is active and enforces XNU Seatbelt `deny process-exec` for GUI browsers.
  - `false`: bridge-layer mitigations (contract + `rules/` + `sandbox_gui_crash` attention) are active; run `scripts/install-patched-codex.sh` (or `scripts/build-patched-codex.sh`) when full kernel blocking is required.

## 2. Launching Work (`codex_exec`)

- **Self-contained `task`**: Codex has zero memory of the current chat. Include exact file paths, constraints, target behavior, and verification commands.
- **Explicit contract**: Always fill `acceptance` (concrete checks Codex must run before finishing) and `non_goals` (hard scope boundaries).
- **`cwd`**: Absolute path to the repository root.
- **Prefer `isolation: "worktree"`** for write tasks **and** concurrent read-only audits:
  - Creates a standalone snapshot repository + self-contained out-of-band `evidence.git` (raw-byte persistent Git stat index, immune to parent `git gc`, `.gitattributes` filters/CRLF, agent `git commit`/`reset`, or `.gitignore` tampering).
  - Default `base: "HEAD"` starts from a clean commit; pass `base: "working_tree"` to freeze current uncommitted parent edits as `origin_tree`.
  - **Zero-copy single-package `node_modules` mount (`deps: "auto"`, default)**: Automatically mounts external single-package `node_modules` into the snapshot with real writable `node_modules/.vite` and `node_modules/.cache` directories (`0 MB` disk cost, Seatbelt-safe, excluded from `evidence.git`). Automatically skips monorepo self-links and Python `.venv` (`deps_status` reported on handle/summary) — pass explicit `prepare` for monorepos or Python environments.
- **Optional model-free `prepare`**: Pass `prepare: { command, args, timeout_seconds }` to install/build workspace dependencies deterministically before invoking Codex (fails fast with zero model tokens spent).
- **Idempotency (`idempotency_key`)**: Pass a unique `idempotency_key` on retryable `codex_exec`, `codex_resume`, or `apply` calls for linearizable at-most-once admission.
- **Attention-only default (no silent auto-kill)**: Both `timeout` and `idle_timeout` default to `null`. By default, `idle_attention_seconds: 900` raises a 1-shot `attention` signal (reporting any in-flight command) waking `wait_for="terminal"` so you decide whether to continue or `stop`.
- **Zero-MCP security (`grants_mcp`)**: Leave omitted unless explicitly needed (zero MCP surface by default; repo-injected `.codex/config.toml` servers fail closed).
- **macOS browser / visual QA boundary**: Sandboxed macOS workers (`read-only` / `workspace-write`) do **not** provide GUI browser or live screenshot execution. Never ask a sandboxed macOS worker to launch Chrome, Safari, Playwright, or Puppeteer; if a worker reports `HOST_VISUAL_QA_REQUIRED` or raises `sandbox_gui_crash`, run visual QA on the host.

### Execution Mode Matrix

| Task Type | `execution_mode` | `wait_budget_seconds` | `return_view` | `idle_timeout` | `timeout` |
| --- | --- | ---: | --- | --- | --- |
| Read-only audit / focused lookup | `auto` | `45` | `summary` | omit (`null`) | omit (`null`) |
| Small single-file patch | `auto` | `60` | `summary` | omit (`null`) | omit (`null`) |
| Feature implementation / test run | `async` | — | — | omit (`null`) | omit (`null`) |
| Unattended cost-capped batch job | `async` | — | — | explicit (e.g. `900`) | explicit (e.g. `1800`) |

## 3. Waiting & Parallel Orchestration (`action="get"`)

Treat `wait_seconds` as an **event-driven long-poll quantum** (recommended `90s` per slice): `fs.watch` wakes in `<5ms` on completion or attention, while `90s` slices stay safely inside standard MCP host RPC timeouts (`120s–180s`) and preserve full state on retry via idempotent `cursor`.

- **Single worker**:
  ```json
  codex_sessions({ "action": "get", "run_id": "<run_id>", "view": "summary", "wait_seconds": 90 })
  ```
- **Parallel workers (native wait-any multiplexer)**:
  ```json
  codex_sessions({
    "action": "get",
    "run_ids": ["<r1>", "<r2>", "<r3>"],
    "cursor": { "<r1>": 12, "<r2>": 7 },
    "view": "summary",
    "wait_seconds": 90
  })
  ```
  Returns `ready` (full requested `view`), compact low-token status for still-running non-ready items, and updated idempotent `cursor`.
- Run on-demand session-rooted garbage collection anytime via `codex_sessions({ "action": "gc" })`.

### Attention & Recovery Matrix

| Signal | Meaning | Coordinator Action |
| --- | --- | --- |
| `attention.code = "idle_silence"` | Observed active silence hit `idle_attention_seconds` (includes in-flight command info; host sleep excluded) | Inspect `view: "status"` / `commands`; keep waiting if legitimately reasoning/testing, else `stop` |
| `attention.code = "repeated_failure"` | Identical command failed 3+ times with same exit code | Inspect failure via `view: "status"` / `output`; steer via `stop` + `codex_resume` |
| `attention.code = "no_response"` | Zero Codex JSONL events after 30s (includes sanitized `stderr` tail) | Check API connectivity / proxy / auth (`doctor`), then `stop` if wedged |
| `attention.code = "sandbox_gui_crash"` | Sandboxed macOS worker hit browser execution denial or `SIGABRT` | Non-retryable — finish code review and run visual QA on host |
| `liveness = "unknown"` | Worker exited while Codex child may still be writing | Do **not** force-cleanup or resume; wait or call `action="stop"` first. Reconcile streams full logs and seals disk tree once writer exits |

## 4. Progressive Review & Linearizable 3-Way Apply

Once `review_ready: true`:

1. **`view: "summary"`**: inspect `status`, `outcome`, `evidence`, `git_diff.files`, `recovered_errors` (transient stream reconnects automatically healed during a completed turn), `risk_flags`, `warnings`, `commands`, `reported_usage`, `output_tail`, and `next_action`.
2. **`view: "diff"`** (`max_chars: 60000`) / **`view: "output"`** (`max_chars: 10000`) on demand.
3. **Preview & apply via private-store 3-way merge (`merge-tree`) + receipt-projected frontiers**:
   ```json
   codex_sessions({ "action": "apply", "run_id": "<run_id>", "dry_run": true })
   codex_sessions({ "action": "apply", "run_id": "<run_id>", "cleanup": true })
   ```
   - Preserves parent `.git/index` bit-for-bit and merges disjoint parent edits cleanly; conflicts leave zero writes in parent.
   - Multi-turn `codex_resume` applies project monotonic frontiers from `COMMITTED` receipts (`scope="run"` cherry-picks never skip unapplied earlier turns, and superseded older runs cannot regress newer applies).
   - Distinguishes genuine missing paths from symlinks/directories during recovery, batches blob reads via `git cat-file --batch`, and rejects symlinks, gitlinks, escapes, and sensitive aliases.

## 5. Multi-Turn Iteration (`codex_resume`)

- Pass `session_id` (not `run_id`) to continue in the same isolated workspace with inherited `evidence.git`, `origin_tree`, **resolved `model` & `effort`**, budgets, and shadow `CODEX_HOME`.
- Start an unrelated task with a fresh `codex_exec`.
