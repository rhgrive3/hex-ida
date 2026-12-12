#!/usr/bin/env bash
set -euo pipefail
git ls-tree -r HEAD -- tools/ci/toolchains .github/workflows/toolchain-image.yml scripts/build-wasm.mjs tools/ci/compiler-cache.mjs tools/ci/local-quality-cache.mjs tools/ci/cache-contract.mjs tools/ci/wasm-inventory.mjs scripts/run-cpp-native-tests.mjs tools/decompiler/quality/measure.mjs tools/fetch-large-fixtures.mjs tests/large-fixtures.json | sha256sum | cut -d ' ' -f 1
