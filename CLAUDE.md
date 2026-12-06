# codex-bridge Maintainer & Agent Guide

`codex-bridge` v3.3 is a run-scoped MCP execution and evidence kernel bridging MCP coding agents (Antigravity, Claude Code, Cursor, OpenCode, custom MCP SDKs) and OpenAI Codex CLI.

## Core Invariants (Never Regress)

1. **Self-contained raw-index Git evidence**: Isolated runs (`isolation: "worktree"`, honored for both write and `read-only` runs) execute inside a standalone snapshot repository with an immutable `origin_tree` sealed into a self-contained `evidence.git` (zero alternates to parent repo; persistent raw-byte index with `info/attributes` `-text -filter -ident -working-tree-encoding`). Parent `git gc`, `.gitattributes` filters/CRLF, or agent `git commit`/`reset`/`.gitignore` edits must never corrupt or hide diff evidence.
2. **Single-authority 3-way apply & monotonic frontier**: `codex_sessions(action="apply")` acquires a server-identity target lease via zero-0-byte-window `link(2)` publication, computes merges inside `evidence.git` via `git merge-tree --write-tree`, batches blob reads via `git cat-file --batch`, distinguishes `missing` from symlinks/directories via `ObservedPath`, projects cumulative source frontiers solely from `COMMITTED` `ApplyIntent` receipts, and leaves parent `.git/index` bit-for-bit untouched.
3. **Isomorphic causal JSONL stream reducer**: `src/events.ts` is the sole parser for both live direct-FD tailing (`src/worker.ts`) and full-file streaming crash replay (`src/progress.ts`, arbitrary file sizes `>16 MiB`). Intra-turn transient `error` events closed by `turn.completed` + `exit 0` promote to `recovered_errors`, and late post-completion cancel files never rewrite `completed` into `cancelled`.
4. **Safe external dependency mounting**: `deps: "auto"` mounts single-package `node_modules` with real writable `.vite`/`.cache` subdirectories inside the snapshot (excluded from `evidence.git`), while refusing monorepo workspace self-links and Python `.venv` to prevent split-brain resolution.
5. **Full EffectiveInvocation inheritance & process-group hygiene**: `codex_resume` inherits the session's resolved `model` and `effort` unless explicitly overridden, surfaces sanitized `stderr` tails on attachment failure, and reaps detached helper descendants (`-codexPid`) after recording CLI exit status.
6. **Zero-MCP default surface & macOS Seatbelt browser boundary**: Workers run inside a shadow `CODEX_HOME` exposing only explicitly granted MCP servers; sandboxed macOS workers enforce P0 contract + P1 XNU Seatbelt `deny process-exec` (`~/.codex-bridge/bin/codex`) + P2 shadow `rules/darwin-no-browser.rules`.

## Repository Layout

```
src/
├── index.ts        MCP server, protocol instructions, progressive views, wait-any, whole-RPC budgets
├── worker.ts       Detached worker: lease → prepare → raw snapshot → Codex → seal → review packet
├── events.ts       Single causal JSONL stream framing & reducer (live stream === crash replay)
├── evidence.ts     Codex discovery, raw-index evidence.git, snapshots, safe node_modules mount, batch blobs
├── apply.ts        Private 3-way merge-tree, ObservedPath recovery, COMMITTED receipt frontier projection
├── grants.ts       Shadow CODEX_HOME, darwin rules, cached capability & kernel exec-deny probe
├── state.ts        link(2) exclusive leases & idempotency, tombstones, observer clock, session-rooted GC
├── progress.ts     Durable run state, streaming log replay, shared fs.watch wait-any multiplexer
├── types.ts        Shared types and constants
└── statusline.ts   CLI terminal statusline
bin/
└── codex-bridge.mjs  Entrypoint (prefers compiled dist/, falls back to tsx for dev)
patches/
└── codex-rs-v0.174.0-darwin-deny-exec.patch  Minimal Seatbelt process-exec deny patch
scripts/
├── install-patched-codex.sh  Fail-closed prebuilt installer (SHA-256 + live Seatbelt probe)
└── build-patched-codex.sh    Reproducible builder for ~/.codex-bridge/bin/ private codex suite
test/
├── properties.test.mjs       6 fixed-seed deterministic property-based & counterexample suites + E2E regressions
├── chaos.test.mjs            Kernel chaos & security invariant matrix
├── bridge.test.mjs           MCP stdio protocol regression suite
└── *.test.mjs                Module unit suites (evidence, grants, progress, statusline, worker, scripts)
SKILL.md            Operational agent playbook
```

## Development Commands

```bash
pnpm build                         # Compile TypeScript to dist/
pnpm test                          # Run full deterministic, chaos, and seeded property test suite
pnpm exec tsc --noEmit             # Type-check without emitting
./scripts/install-patched-codex.sh # macOS arm64: install prebuilt kernel-patched codex (~5s)
./scripts/build-patched-codex.sh   # macOS: build/update bridge-private kernel-patched codex from source
```

## Release & Commit Hygiene

- Use Conventional Commits (`feat(...)`, `fix(...)`, `docs(...)`, `chore(...)`).
- Never commit personal hostnames, SSH keys, local paths, or test scratch files.
- Keep `SKILL.md`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, and `SERVER_INSTRUCTIONS` in `src/index.ts` aligned whenever behavior or defaults change.
