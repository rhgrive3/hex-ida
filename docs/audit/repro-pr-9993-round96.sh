#!/usr/bin/env bash
# PR9993 ledger round 96 replay (rows 1-10). Builds each replay against the
# historical base, the original-patch source and the current checkout ("live"),
# with g++ ASan/UBSan, and prints one line per case.
#
#   bash docs/audit/repro-pr-9993-round96.sh [outdir]
#
# A case whose build aborts under a sanitizer prints "<id> SANITIZER_ABORT".
set -euo pipefail
ROOT=$(git rev-parse --show-toplevel)
OUT=${1:-$(mktemp -d)}
AUD="$ROOT/docs/audit"
CXXFLAGS=(-std=c++20 -O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined -fno-sanitize-recover=undefined)
export ASAN_OPTIONS=detect_leaks=0

stage() {  # stage <rev|live> <dir> <path>...
  local rev=$1 dir=$2; shift 2
  for p in "$@"; do
    mkdir -p "$dir/$(dirname "$p")"
    if [ "$rev" = live ]; then cp "$ROOT/$p" "$dir/$p"; else git -C "$ROOT" show "$rev:$p" > "$dir/$p"; fi
  done
}
stage_includes() {  # stage_includes <rev|live> <dir>
  if [ "$1" = live ]; then mkdir -p "$2/cpp"; cp -r "$ROOT/cpp/include" "$2/cpp/";
  else git -C "$ROOT" archive "$1" cpp/include | tar -x -C "$2"; fi
}

# Rows 1-5: arm64_abi_classifier.cpp (B4, B5, B7, B8, B9).
abi_classifier() {
  local rev=$1 name=$2 d="$OUT/classifier-$2"
  rm -rf "$d"; mkdir -p "$d/abi"
  stage "$rev" "$d" cpp/src/abi/arm64_abi_classifier.cpp cpp/src/abi/arm64_abi_classifier.hpp cpp/include/hex_abi.hpp
  cp "$d/cpp/src/abi/"arm64_abi_classifier.* "$d/abi/"
  g++ "${CXXFLAGS[@]}" -I"$d" -I"$d/cpp/include" -I"$d/abi" "$AUD/repro-pr-9993-row1-5-abi-classifier.cpp" \
    "$d/abi/arm64_abi_classifier.cpp" -o "$d/bin"
  for t in T01 T02 T03 T04 T05 T06 T07 T09 T10 T11 T12 T13 T14 T15 T16; do
    if ! "$d/bin" "$t" > "$d/$t.txt" 2> "$d/$t.err"; then echo "${t}_$name SANITIZER_ABORT"; else sed "s/^/$name /" "$d/$t.txt"; fi
  done
}

# Rows 6-7: abi_param_scanner.cpp (B7, B9).
abi_scan() {
  local rev=$1 name=$2 d="$OUT/scan-$2"
  rm -rf "$d"; mkdir -p "$d"
  stage_includes "$rev" "$d"
  stage "$rev" "$d" cpp/src/analysis/abi_param_scanner.cpp
  g++ "${CXXFLAGS[@]}" -I"$d/cpp/include" -I"$d/cpp/src" "$AUD/repro-pr-9993-row6-7-abi-scan.cpp" \
    "$d/cpp/src/analysis/abi_param_scanner.cpp" -o "$d/bin"
  local rc=0
  "$d/bin" > "$d/out.txt" 2> "$d/err.txt" || rc=$?
  sed "s/^/$name /" "$d/out.txt"
  if [ "$rc" -ne 0 ]; then echo "$name SANITIZER_ABORT rc=$rc"; fi
}

# Rows 8-10: hexsig_engine.cpp (B4, B6, B8).
hexsig() {
  local rev=$1 name=$2 d="$OUT/hexsig-$2"
  rm -rf "$d"; mkdir -p "$d"
  stage_includes "$rev" "$d"
  stage "$rev" "$d" cpp/src/analysis/hexsig_engine.cpp
  g++ "${CXXFLAGS[@]}" -I"$d/cpp/include" -I"$d/cpp/src/analysis" "$AUD/repro-pr-9993-row8-10-hexsig.cpp" \
    "$d/cpp/src/analysis/hexsig_engine.cpp" -o "$d/bin"
  # The exit status decides the abort; the stderr excerpt is only a hint.
  # (T4 runs last, so revisions without the alignment guard abort after T1-T6.)
  local rc=0
  "$d/bin" > "$d/out.txt" 2> "$d/err.txt" || rc=$?
  sed "s/^/$name /" "$d/out.txt"
  if [ "$rc" -ne 0 ]; then
    echo "$name SANITIZER_ABORT rc=$rc $(grep -m1 -oE 'runtime error: [a-z ]*|AddressSanitizer: [a-z-]*' "$d/err.txt" || true)"
  fi
}

echo "# rows 1-5 abi classifier"
for pair in fd1781379:b4base 72ed8f6a483e:b4src 572e8e61e:b5base 5d087eddcdec:b5src 64aa023df:b7base 53890d15dd9f:b7src \
            7fd4d3082:b8base bdb70d2b81c6:b8src a9730140e:b9base a38f600c5983:b9src live:live; do
  abi_classifier "${pair%%:*}" "${pair##*:}"
done
echo "# rows 6-7 abi scanner"
for pair in 64aa023df:b7base 53890d15dd9f:b7src a9730140e:b9base a38f600c5983:b9src live:live; do
  abi_scan "${pair%%:*}" "${pair##*:}"
done
echo "# rows 8-10 hexsig"
for pair in fd1781379:b4base 72ed8f6a483e:b4src c0c2d426c:b6base 2544ec0872fd:b6src 7fd4d3082:b8base bdb70d2b81c6:b8src live:live; do
  hexsig "${pair%%:*}" "${pair##*:}"
done
