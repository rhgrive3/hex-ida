#!/usr/bin/env bash
# Compile the historical expression TU against its own batch base. Optional argument
# is an offline folder with <rev>/cpp trees for the listed base/source pairs.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ASAN_OPTIONS=detect_leaks=0
flags=(-std=c++20 -O0 -fno-omit-frame-pointer -fno-sanitize-recover=all -fsanitize=address,undefined -no-pie -ffunction-sections -fdata-sections -Wl,--gc-sections)
for batch in 7 9 0; do
  phases=(0 1)
  case $batch in
    7) base=64aa023df; source=53890d15dd9f;;
    9) base=a9730140e; source=a38f600c5983;;
    0) phases=(2);;
  esac
  if [[ $batch != 0 && $# == 0 ]]; then
    prefix=$tmp
    mkdir -p "$tmp/$base" "$tmp/$source/cpp/src/decompiler/ir"
    git archive "$base" cpp/include cpp/src/decompiler/ir cpp/src/decompiler/mba_simplifier.cpp | tar -x -C "$tmp/$base"
    git show "$source:cpp/src/decompiler/ir/ir_expr_simplify.cpp" > "$tmp/$source/cpp/src/decompiler/ir/ir_expr_simplify.cpp"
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
      docs/audit/repro-pr-9993-cpp-expr.cpp "$impl/decompiler/ir/ir_expr_simplify.cpp" \
      "$src/decompiler/mba_simplifier.cpp" -o "$tmp/probe"
    "$tmp/probe" > "$tmp/identity.smt2"
  done
done

# Timeout, unknown, a missing proof, or a different solver result fails.
z3 -T:30 -in < "$tmp/identity.smt2" > "$tmp/verdicts"
awk '$0 != "unsat" {exit 1} END {if (NR != 132) exit 1}' "$tmp/verdicts"
echo '64/66: 130 operator/width tuples + 2 MBA widths: UNSAT'
python3 tools/validation/magic-division-proof.py
