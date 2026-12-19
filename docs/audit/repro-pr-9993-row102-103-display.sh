#!/usr/bin/env bash
# Pin the surrounding host and decoder; vary only the ledger file.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
flags=(-std=c++20 -O0 -g0 -fno-omit-frame-pointer -fsanitize=address,undefined
       -fno-sanitize-recover=undefined -no-pie -Icpp/include -Icpp/src -Icpp/src/targets)
objs=()
for f in cpp/src/targets/x86_64_decode.cpp cpp/src/decompiler/{c_emitter,user_context,user_context_apply}.cpp \
         cpp/src/cfg/{loop_engine,cfg_engine}.cpp docs/audit/repro-pr-9993-row102-103-display.cpp; do
  o="$tmp/${f##*/}.o"; objs+=("$o")
  "${CXX:-g++}" "${flags[@]}" -c "$f" -o "$o"
done
run() {
  local mode=$1 rev=$2 file=cpp/src/targets/x86_64_decomp.cpp
  local out="$tmp/$mode"
  mkdir "$out"
  if [[ "$mode" != live ]]; then
    git show "$rev:$file" >"$out/decomp.cpp"; file="$out/decomp.cpp"
  fi
  "${CXX:-g++}" "${flags[@]}" "${objs[@]}" "$file" -o "$out/check"
  "$out/check" "$mode" "$out"
  if [[ "$mode" != b4* ]]; then
    for f in "$out"/case*.c; do
      "${CC:-cc}" -std=c11 -O1 -Wno-tautological-compare "$f" -o "$out/eval"
      "$out/eval" || { echo "$mode ${f##*/}: unexpected value" >&2; exit 1; }
    done
    echo "$mode: 14 arithmetic displays x 121 C comparisons PASS"
  fi
}
run b4base fd1781379
run b4src 72ed8f6a483e
run b8base 7fd4d3082
run b8src bdb70d2b81c6
run live HEAD
