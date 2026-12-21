#!/usr/bin/env bash
# Compile the historical SSA TU against its own batch base. Optional argument
# is an offline folder with <rev>/cpp trees for the listed base/source pairs.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ASAN_OPTIONS=detect_leaks=0
flags=(-std=c++20 -O0 -fno-omit-frame-pointer -fno-sanitize-recover=all -fsanitize=address,undefined -no-pie -ffunction-sections -fdata-sections -Wl,--gc-sections)
for batch in 4 7 8 0; do
  phases=(0 1)
  case $batch in
    4) base=fd1781379; source=72ed8f6a483e;;
    7) base=64aa023df; source=53890d15dd9f;;
    8) base=7fd4d3082; source=bdb70d2b81c6;;
    0) phases=(2);;
  esac
  if [[ $batch != 0 && $# == 0 ]]; then
    prefix=$tmp
    mkdir -p "$tmp/$base" "$tmp/$source/cpp/src/decompiler/ir"
    git archive "$base" cpp/include cpp/src/abi cpp/src/analysis/til_engine.hpp cpp/src/cfg cpp/src/decompiler cpp/src/semantics/resident_ir.hpp | tar -x -C "$tmp/$base"
    git show "$source:cpp/src/decompiler/ir/ir_ssa.cpp" > "$tmp/$source/cpp/src/decompiler/ir/ir_ssa.cpp"
  else
    prefix=${1:-}
  fi
  for phase in "${phases[@]}"; do
    case $phase in
      0) src=$prefix/$base/cpp/src; impl=$src;;
      1) src=$prefix/$base/cpp/src; impl=$prefix/$source/cpp/src;;
      2) src=cpp/src; impl=$src;;
    esac
    "${CXX:-g++}" "${flags[@]}" -DPHASE="$phase" -DBATCH="$batch" -I"$src" -I"$src/../include" \
      docs/audit/repro-pr-9993-cpp-ssa.cpp "$impl/decompiler/ir/ir_ssa.cpp" \
      "$src/decompiler/ir/arm64_decode.cpp" "$src/cfg/cfg_engine.cpp" "$src/cfg/loop_engine.cpp" -o "$tmp/probe"
    "$tmp/probe"
  done
done
