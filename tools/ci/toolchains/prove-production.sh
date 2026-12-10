#!/usr/bin/env bash
# This expensive equivalence proof runs only when building/publishing a new
# toolchain, not in ordinary PR gates. Fetch public fixtures on the host first.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_WORKSPACE:?}"
lock="$1"
image="$2"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
out="$RUNNER_TEMP/hex-toolchain-work/production-proof"
mkdir -p "$out"
export HEX_CI_TOOLCHAIN_IMAGE="$image" HEX_CI_TOOLCHAIN_BUILD_PROOF=1
export HEX_CI_TOOLCHAIN_DIGEST="$image"
export CXX=clang++-18 CC=clang-18 HEX_QUALITY_CLANG=clang-18
npm ci --no-audit --no-fund
npm run fixtures:large
node tools/decompiler/corpus/build-corpus.mjs --verify-sha
unset HEX_CI_CCACHE HEX_CI_SPLIT_NATIVE HEX_CI_QUALITY_CACHE_DIR HEX_CI_QUALITY_CACHE_SCOPE HEX_CI_QUALITY_PROVENANCE
for mode in native sanitize; do
  args=()
  if [[ "$mode" == sanitize ]]; then args+=(--sanitize); fi
  export CCACHE_DIR="$RUNNER_TEMP/hex-toolchain-work/$mode-ccache"
  mkdir -p "$CCACHE_DIR"
  unset HEX_CI_CCACHE
  time bash tools/ci/toolchains/run-in-toolchain.sh node scripts/run-cpp-native-tests.mjs "${args[@]}" | tee "$out/$mode-reference.log"
  export HEX_CI_CCACHE=1
  time bash tools/ci/toolchains/run-in-toolchain.sh node scripts/run-cpp-native-tests.mjs "${args[@]}" | tee "$out/$mode-cold.log"
  bash tools/ci/toolchains/run-in-toolchain.sh ccache --zero-stats
  time bash tools/ci/toolchains/run-in-toolchain.sh node scripts/run-cpp-native-tests.mjs "${args[@]}" | tee "$out/$mode-warm.log"
  bash tools/ci/toolchains/run-in-toolchain.sh ccache --print-stats > "$out/$mode-cache-stats.tsv"
  awk '$1=="direct_cache_hit" || $1=="preprocessed_cache_hit" {hits+=$2} END {exit !(hits>0)}' "$out/$mode-cache-stats.tsv"
  for stage in reference cold warm; do
    sed -n 's/^  \[PASS\] \([^ ]*\) (.*/\1/p' "$out/$mode-$stage.log" | LC_ALL=C sort > "$out/$mode-$stage.tests"
    test -s "$out/$mode-$stage.tests"
    test "$(wc -l < "$out/$mode-$stage.tests")" = "$(find cpp/tests -maxdepth 1 -name '*_native.cpp' | wc -l)"
    test "$(sort -u "$out/$mode-$stage.tests" | wc -l)" = "$(wc -l < "$out/$mode-$stage.tests")"
  done
  cmp "$out/$mode-reference.tests" "$out/$mode-cold.tests"
  cmp "$out/$mode-reference.tests" "$out/$mode-warm.tests"
done
export CCACHE_DIR="$RUNNER_TEMP/hex-toolchain-work/quality-ccache"
mkdir -p "$CCACHE_DIR"
unset HEX_CI_CCACHE HEX_CI_SPLIT_NATIVE
corpus=tools/decompiler/corpus/corpus-v1.json
sha="$(git rev-parse HEAD)"
measure() {
  time bash tools/ci/toolchains/run-in-toolchain.sh node tools/decompiler/quality/measure.mjs --function-evidence --corpus "$corpus" --native-bin "$out/quality-$1-runner" --sha "$sha" --out "$out/quality-$1.json" > /dev/null
}
measure reference
export HEX_CI_CCACHE=1 HEX_CI_SPLIT_NATIVE=1
export HEX_CI_QUALITY_CACHE_DIR="$RUNNER_TEMP/hex-toolchain-work/quality-proof-cache" HEX_CI_QUALITY_CACHE_SCOPE="toolchain-proof-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
measure cold
bash tools/ci/toolchains/run-in-toolchain.sh ccache --zero-stats
measure warm
bash tools/ci/toolchains/run-in-toolchain.sh ccache --print-stats > "$out/quality-cache-stats.tsv"
awk '$1=="direct_cache_hit" || $1=="preprocessed_cache_hit" {hits+=$2} END {exit !(hits>0)}' "$out/quality-cache-stats.tsv"
node --input-type=module - "$out" "$lock" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const [out,lock]=process.argv.slice(2);
const read=p=>fs.readFileSync(path.join(out,p));
const digest=p=>createHash('sha256').update(read(p)).digest('hex');
const [a,b,c]=['reference','cold','warm'].map(k=>JSON.parse(read('quality-'+k+'.json')));
assert.equal(a.totalFunctions,5000);
assert.equal(a.functionEvidence.length,5000);
assert.equal(new Set(a.functionEvidence.map(f=>f.idx)).size,5000);
assert.deepEqual(b,a);
assert.deepEqual(c,a);
const proof={schema:'hex-toolchain-production-proof-v1',head:a.commitSha,nativeCount:read('native-reference.tests').toString().trim().split('\n').length,sanitizeCount:read('sanitize-reference.tests').toString().trim().split('\n').length,qualityCount:a.totalFunctions,nativeDigest:digest('native-reference.tests'),sanitizeDigest:digest('sanitize-reference.tests'),qualityDigest:digest('quality-reference.json')};
assert.equal(proof.nativeCount,proof.sanitizeCount);
fs.writeFileSync(path.join(lock,'production-proof.json'),JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
JS
printf 'productionProof=%s\n' "$(sha256sum "$lock/production-proof.json" | cut -d ' ' -f 1)" >> "$lock/image-lock.txt"
