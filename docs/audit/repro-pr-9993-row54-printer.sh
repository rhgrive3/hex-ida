#!/usr/bin/env bash
# B4 printer built against its own historical header set. Optional argument
# is a directory of offline <rev>/cpp trees (source can be just the TU).
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ASAN_OPTIONS=detect_leaks=0
base=fd1781379 source=72ed8f6a483e tu=decompiler/ir/c_printer.cpp
flags=(-std=c++20 -O0 -fno-omit-frame-pointer -fsanitize=address,undefined -fno-sanitize-recover=all -no-pie)
if (( $# )); then
  hist=$1
else
  hist=$tmp
  mkdir -p "$hist/$base" "$hist/$source/cpp/src/decompiler/ir"
  git archive "$base" cpp/include cpp/src/decompiler/c_emitter.hpp cpp/src/decompiler/ir | tar -x -C "$hist/$base"
  git show "$source:cpp/src/$tu" > "$hist/$source/cpp/src/$tu"
fi
for phase in 0 1 2; do
  case $phase in
    0) src=$hist/$base/cpp/src; impl=$src;;
    1) src=$hist/$base/cpp/src; impl=$hist/$source/cpp/src;;
    2) src=cpp/src; impl=$src;;
  esac
  "${CXX:-g++}" "${flags[@]}" -DPHASE=$phase -I"$src" -I"$src/../include" \
    docs/audit/repro-pr-9993-row54-printer.cpp "$impl/$tu" -o "$tmp/probe"
  "$tmp/probe" > "$tmp/sample.c"
  if (( phase )); then
    "${CC:-cc}" -std=c11 -pedantic-errors -fsyntax-only "$tmp/sample.c"
  fi
done
