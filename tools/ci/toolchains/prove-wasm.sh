#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_WORKSPACE:?}"
out="$1"
image="$2"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
export HEX_CI_TOOLCHAIN_IMAGE="$image" HEX_CI_TOOLCHAIN_BUILD_PROOF=1
export CCACHE_DIR="$RUNNER_TEMP/hex-toolchain-work/wasm-ccache"
mkdir -p "$CCACHE_DIR"
unset HEX_CI_CCACHE HEX_CI_SPLIT_WASM
export HEX_CI_WASM_INVENTORY="$out/wasm-reference.json"
time bash tools/ci/toolchains/run-in-toolchain.sh node scripts/build-wasm.mjs
export HEX_CI_CCACHE=1 HEX_CI_SPLIT_WASM=1
export HEX_CI_WASM_INVENTORY="$out/wasm-cold.json"
time bash tools/ci/toolchains/run-in-toolchain.sh node scripts/build-wasm.mjs
bash tools/ci/toolchains/run-in-toolchain.sh ccache --zero-stats
export HEX_CI_WASM_INVENTORY="$out/wasm-warm.json"
time bash tools/ci/toolchains/run-in-toolchain.sh node scripts/build-wasm.mjs
bash tools/ci/toolchains/run-in-toolchain.sh ccache --show-stats
bash tools/ci/toolchains/run-in-toolchain.sh ccache --print-stats > "$out/wasm-warm-cache-stats.tsv"
awk '$1=="direct_cache_hit" || $1=="preprocessed_cache_hit" {hits+=$2} END {exit !(hits>0)}' "$out/wasm-warm-cache-stats.tsv"
node tools/ci/wasm-inventory.mjs "$out/wasm-reference.json" "$out/wasm-cold.json" "$out/wasm-warm.json"
printf 'toolchainSource=%s\nwasmEquivalence=%s\n' "$(bash tools/ci/toolchains/source-identity.sh)" "$(sha256sum "$out/wasm-reference.json" | cut -d ' ' -f 1)" >> "$out/image-lock.txt"
