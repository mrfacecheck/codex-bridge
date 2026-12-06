#!/usr/bin/env bash
# Reproducible builder for codex-bridge's private macOS kernel-patched codex suite.
# Never overwrites ~/.local/bin/codex; installs atomically to ${INSTALL_DIR} (default ~/.codex-bridge/bin).
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: Seatbelt kernel deny-exec build is macOS-only (detected $(uname -s))" >&2
  exit 1
fi

TAG="${1:-rust-v0.174.0}"
VER="${TAG#rust-}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PATCH_FILE="${PATCH_FILE:-${REPO_ROOT}/patches/codex-rs-${VER}-darwin-deny-exec.patch}"
BRIDGE_HOME="${CODEX_BRIDGE_HOME:-${HOME}/.codex-bridge}"
BUILD_ROOT="${BUILD_ROOT:-${BRIDGE_HOME}/build/codex-${VER}}"
INSTALL_DIR="${INSTALL_DIR:-${BRIDGE_HOME}/bin}"
INSTALL_BIN="${INSTALL_DIR}/codex"

export PATH="${HOME}/.cargo/bin:${PATH}"
# Avoid libgit2 SecureTransport failures fetching googlesource.com submodules on macOS.
export CARGO_NET_GIT_FETCH_WITH_CLI="${CARGO_NET_GIT_FETCH_WITH_CLI:-true}"
# Binaries are stripped right after linking; skip emitting gigabytes of DWARF debug tables.
export CARGO_PROFILE_RELEASE_DEBUG="${CARGO_PROFILE_RELEASE_DEBUG:-0}"

if ! command -v cargo >/dev/null 2>&1; then
  echo "error: cargo not found. Install rustup first: https://rustup.rs" >&2
  exit 1
fi

if [[ ! -f "${PATCH_FILE}" ]]; then
  echo "error: patch file missing: ${PATCH_FILE}" >&2
  exit 1
fi

mkdir -p "$(dirname "${BUILD_ROOT}")" "${INSTALL_DIR}"

if [[ ! -d "${BUILD_ROOT}/.git" ]]; then
  git clone --depth 1 --branch "${TAG}" https://github.com/openai/codex.git "${BUILD_ROOT}"
else
  git -C "${BUILD_ROOT}" reset --hard HEAD
  git -C "${BUILD_ROOT}" clean -fd
fi

git -C "${BUILD_ROOT}" apply --check "${PATCH_FILE}"
git -C "${BUILD_ROOT}" apply "${PATCH_FILE}"

(
  cd "${BUILD_ROOT}/codex-rs"
  cargo test --release -p codex-sandboxing --lib seatbelt
  cargo build --release -p codex-cli -p codex-exec-server-cli --bin codex --bin codex-exec-server
)

for bin in codex codex-exec-server; do
  src="${BUILD_ROOT}/codex-rs/target/release/${bin}"
  if [[ ! -f "${src}" ]]; then
    echo "error: expected built binary missing: ${src}" >&2
    exit 1
  fi
  tmp="${INSTALL_DIR}/${bin}.tmp.$$"
  cp "${src}" "${tmp}"
  chmod 0755 "${tmp}"
  if command -v strip >/dev/null 2>&1 && command -v codesign >/dev/null 2>&1; then
    strip -x "${tmp}"
    codesign --force --sign - "${tmp}"
  fi
  mv -f "${tmp}" "${INSTALL_DIR}/${bin}"
done

# Provision version-matched sibling codex-code-mode-host (links OpenAI's prebuilt rusty_v8 artifact).
# Never copy an unverified stale binary from standalone/current if its CLI version differs!
BUILT_VER_OUT="$("${INSTALL_BIN}" --version)"
OFFICIAL_STANDALONE_DIR="${HOME}/.codex/packages/standalone/current/bin"
OFFICIAL_CMH="${OFFICIAL_STANDALONE_DIR}/codex-code-mode-host"
STANDALONE_VER_OUT=""
if [[ -x "${OFFICIAL_STANDALONE_DIR}/codex" ]]; then
  STANDALONE_VER_OUT="$("${OFFICIAL_STANDALONE_DIR}/codex" --version 2>/dev/null || true)"
fi

if [[ -x "${OFFICIAL_CMH}" && "${STANDALONE_VER_OUT}" == "${BUILT_VER_OUT}" ]]; then
  tmp="${INSTALL_DIR}/codex-code-mode-host.tmp.$$"
  cp "${OFFICIAL_CMH}" "${tmp}"
  chmod 0755 "${tmp}"
  mv -f "${tmp}" "${INSTALL_DIR}/codex-code-mode-host"
else
  case "$(uname -m)" in
    arm64) RUST_TARGET="aarch64-apple-darwin" ;;
    x86_64) RUST_TARGET="x86_64-apple-darwin" ;;
    *) RUST_TARGET="" ;;
  esac
  if [[ -n "${RUST_TARGET}" ]]; then
    CMH_ASSET="codex-code-mode-host-${RUST_TARGET}.tar.gz"
    CMH_URL="https://github.com/openai/codex/releases/download/${TAG}/${CMH_ASSET}"
    CMH_STAGE="$(mktemp -d)"
    if curl -fsSL --retry 3 --retry-delay 2 -o "${CMH_STAGE}/${CMH_ASSET}" "${CMH_URL}"; then
      EXPECTED_DIGEST="$(curl -fsSL "https://api.github.com/repos/openai/codex/releases/tags/${TAG}" 2>/dev/null | python3 -c '
import json, os, sys
name = sys.argv[1]
data = json.load(sys.stdin)
for a in data.get("assets", []):
    if a.get("name") == name:
        d = str(a.get("digest", ""))
        if d.startswith("sha256:"):
            print(d.split(":", 1)[1])
        break
' "${CMH_ASSET}" 2>/dev/null || true)"
      if [[ -n "${EXPECTED_DIGEST}" ]]; then
        ACTUAL_DIGEST="$(shasum -a 256 "${CMH_STAGE}/${CMH_ASSET}" | awk '{print $1}')"
        if [[ "${ACTUAL_DIGEST}" != "${EXPECTED_DIGEST}" ]]; then
          rm -rf "${CMH_STAGE}"
          echo "error: SHA-256 mismatch for upstream ${CMH_ASSET}" >&2
          exit 1
        fi
      fi
      tar -xzf "${CMH_STAGE}/${CMH_ASSET}" -C "${CMH_STAGE}"
      CMH_BIN="${CMH_STAGE}/codex-code-mode-host-${RUST_TARGET}"
      if [[ -f "${CMH_BIN}" && ! -L "${CMH_BIN}" ]]; then
        tmp="${INSTALL_DIR}/codex-code-mode-host.tmp.$$"
        cp "${CMH_BIN}" "${tmp}"
        chmod 0755 "${tmp}"
        mv -f "${tmp}" "${INSTALL_DIR}/codex-code-mode-host"
      fi
    fi
    rm -rf "${CMH_STAGE}"
  fi
fi

# Live XNU Seatbelt kernel enforcement smoke test (matches src/grants.ts::probeDarwinExecDeny)
verify_seatbelt_exec_deny() {
  local bin="$1"
  local probe_out="" probe_err="" probe_rc=0
  local tmp_err
  tmp_err="$(mktemp)"
  set +e
  probe_out="$(CODEX_BRIDGE_DENY_EXEC_SUBPATHS=/bin/echo "${bin}" sandbox -- /bin/echo __cb_deny_probe__ 2>"${tmp_err}")"
  probe_rc=$?
  set -e
  probe_err="$(cat "${tmp_err}")"
  rm -f "${tmp_err}"

  if [[ "${probe_err}" == *"sandbox-exec: sandbox_apply: Operation not permitted"* ]]; then
    echo "note: nested sandbox prevents live sandbox-exec probe; unit test coverage passed"
    return 0
  fi
  if [[ "${probe_rc}" -eq 0 ]] || [[ "${probe_out}" == *"__cb_deny_probe__"* ]] || ! printf '%s' "${probe_err}" | grep -Eiq 'Operation not permitted|Permission denied|EPERM'; then
    echo "error: live Seatbelt deny-exec probe failed for ${bin} (rc=${probe_rc}, stderr=${probe_err})" >&2
    return 1
  fi
  if ! CODEX_BRIDGE_DENY_EXEC_SUBPATHS=/bin/echo "${bin}" sandbox -- /usr/bin/true >/dev/null 2>&1; then
    echo "error: live Seatbelt control probe (/usr/bin/true) failed for ${bin}" >&2
    return 1
  fi
  echo "verified: live XNU Seatbelt deny process-exec probe passed"
}

verify_seatbelt_exec_deny "${INSTALL_BIN}"

if [[ "${CLEAN_BUILD:-0}" == "1" ]]; then
  rm -rf "${BUILD_ROOT}"
fi

echo "Installed bridge-private codex suite into: ${INSTALL_DIR}"
ls -lh "${INSTALL_DIR}"
"${INSTALL_BIN}" --version
