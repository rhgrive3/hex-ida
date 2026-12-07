#!/usr/bin/env bash
set -euo pipefail
[[ "$#" -gt 0 ]] || exit 2
image="${HEX_CI_TOOLCHAIN_IMAGE:-}"
if [[ -z "$image" ]]; then exec "$@"; fi
if [[ ! "$image" =~ ^ghcr\.io/rhgrive3/hex-ida-toolchain@sha256:[a-f0-9]{64}$ ]]; then
  [[ "${HEX_CI_TOOLCHAIN_BUILD_PROOF:-}" == 1 && "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'invalid toolchain image reference' >&2; exit 2; }
fi
: "${RUNNER_TEMP:?}" "${GITHUB_WORKSPACE:?}"
workspace="$(realpath "$GITHUB_WORKSPACE")"
mkdir -p "$RUNNER_TEMP/hex-toolchain-work"
temp="$(realpath "$RUNNER_TEMP/hex-toolchain-work")"
node="$(realpath "$(command -v node)")"
node_root="$(dirname "$(dirname "$node")")"
[[ "$node_root" != / && "$workspace" != / && "$temp" != / ]]
home="$temp/hex-toolchain-home"
mkdir -p "$home"
# Same paths preserve worktree metadata and cache paths; no host HOME or token.
args=(run --rm --pull never --network none --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges
  --mount "type=bind,src=$workspace,dst=$workspace"
  --mount "type=bind,src=$temp,dst=$temp"
  --mount "type=bind,src=$node_root,dst=$node_root,readonly"
  --workdir "$PWD" --env "HOME=$home" --env "TMPDIR=$temp" --env "RUNNER_TEMP=$temp"
  --env "PATH=$node_root/bin:/usr/local/bin:/usr/lib/llvm-18/bin:/usr/bin:/bin")
for name in GITHUB_WORKSPACE GITHUB_SHA GITHUB_EVENT_NAME CI GITHUB_ACTIONS CXX CC HEX_QUALITY_CLANG HEX_CI_CCACHE HEX_CI_SPLIT_NATIVE HEX_CI_SPLIT_WASM HEX_CI_WASM_INVENTORY HEX_CI_QUALITY_PROVENANCE HEX_CI_QUALITY_CACHE_DIR HEX_CI_QUALITY_CACHE_SCOPE HEX_CI_TOOLCHAIN_DIGEST CCACHE_DIR BASE_DIR BASE_BIN HEAD_BIN ASAN_OPTIONS UBSAN_OPTIONS LC_ALL LANG; do
  if [[ -v "$name" ]]; then args+=(--env "$name"); fi
done
exec docker "${args[@]}" "$image" "$@"
