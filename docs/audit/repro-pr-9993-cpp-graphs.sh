#!/usr/bin/env bash
# Isolate the historical translation units on their matching base trees.
# No replacement implementation, no network/CI. Optional argument: directory
# containing separately materialized <rev>/cpp trees instead of Git objects.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ASAN_OPTIONS=detect_leaks=0
flags=(-std=c++20 -O0 -fno-omit-frame-pointer -fno-sanitize-recover=all -fsanitize=address,undefined -no-pie -ffunction-sections -fdata-sections -Wl,--gc-sections)
for driver in dom roots; do
  if [[ $driver == dom ]]; then
    base=fd1781379; source=72ed8f6a483e; units=(ir_structurer.cpp)
  else
    base=7fd4d3082; source=bdb70d2b81c6; units=(ir_decompile.cpp ir_ssa.cpp)
  fi
  if [[ $# == 0 ]]; then
    prefix=$tmp
    mkdir -p "$tmp/$base" "$tmp/$source/cpp/src/decompiler/ir"
    git archive "$base" cpp/include cpp/src/abi cpp/src/analysis/til_engine.hpp cpp/src/cfg cpp/src/decompiler cpp/src/semantics/resident_ir.hpp | tar -x -C "$tmp/$base"
    for unit in "${units[@]}"; do
      p=cpp/src/decompiler/ir/$unit
      git show "$source:$p" > "$tmp/$source/$p"
    done
  else
    prefix=$1
  fi
  for phase in 0 1 2; do
    case $phase in
      0) src=$prefix/$base/cpp/src; impl=$src;;
      1) src=$prefix/$base/cpp/src; impl=$prefix/$source/cpp/src;;
      2) src=cpp/src; impl=$src;;
    esac
    deps=()
    if [[ $driver == roots ]]; then
      deps=("$impl/decompiler/ir/ir_ssa.cpp" "$src/decompiler/ir/ir_call_abi.cpp"
            "$src/decompiler/ir/arm64_decode.cpp" "$src/abi/arm64_abi_classifier.cpp"
            "$src/cfg/cfg_engine.cpp" "$src/cfg/loop_engine.cpp")
    fi
    "${CXX:-g++}" "${flags[@]}" -DPHASE="$phase" -I"$impl" -I"$src" -I"$src/../include" \
      "docs/audit/repro-pr-9993-cpp-$driver.cpp" "${deps[@]}" -o "$tmp/probe"
    "$tmp/probe"
  done
done
