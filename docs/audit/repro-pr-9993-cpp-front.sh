#!/usr/bin/env bash
# Run at a full checkout, including the historical PR commits, or supply
# a directory with their separately materialized <rev>/cpp source trees.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ASAN_OPTIONS=detect_leaks=0
flags=(-std=c++20 -O1 -fno-omit-frame-pointer -fno-sanitize-recover=all -fsanitize=address,undefined -no-pie -ffunction-sections -fdata-sections -Wl,--gc-sections)
for row in 30 43 50; do
  case $row in
    30) revs=(a9730140e a38f600c5983 live); files=(decompiler/arm64_ptr_array_pass.cpp);;
    43) revs=(64aa023df 53890d15dd9f live); files=(decompiler/ida_stages_wasm.cpp);;
    50) revs=(64aa023df 53890d15dd9f live); files=(decompiler/ida_webs_cfg.cpp analysis/type_arena.cpp);;
  esac
  for phase in 0 1 2; do
    rev=${revs[phase]}
    if [[ $rev == live ]]; then
      d=.
    elif [[ $# == 1 ]]; then
      d=$1/$rev
    else
      d=$tmp/$rev
      if [[ ! -d $d ]]; then
        mkdir -p "$d"
        git archive "$rev" cpp/include cpp/src/decompiler cpp/src/analysis/type_arena.cpp | tar -x -C "$d"
      fi
    fi
    "${CXX:-g++}" "${flags[@]}" -DROW="$row" -DPHASE="$phase" \
      -I"$d/cpp/src/decompiler" -I"$d/cpp/include" -I"$d/cpp/src" \
      docs/audit/repro-pr-9993-cpp-front.cpp "${files[@]/#/$d/cpp/src/}" -o "$tmp/probe"
    "$tmp/probe"
  done
done
