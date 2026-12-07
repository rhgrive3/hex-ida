#!/usr/bin/env bash
set -euo pipefail
git ls-tree -r HEAD -- tools/ci/toolchains .github/workflows/toolchain-image.yml scripts/build-wasm.mjs tools/ci/compiler-cache.mjs tools/ci/wasm-inventory.mjs | sha256sum | cut -d ' ' -f 1
