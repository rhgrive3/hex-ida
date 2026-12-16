#!/usr/bin/env python3
"""PR #9993: prove 64-bit byte-offset equality on real array-pass output.

Run from repository root with Python 3, C++20 and z3. This proves the
integer calculation, not pointer bounds. No generated pointer is accessed.
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile

DRIVER = r'''
#include "arm64_ptr_array_pass.hpp"
#include <iostream>
#include <string>
using namespace hex::decompiler;
int main() {
  unsigned bytes;
  bool readable;
  std::string offset;
  while (std::cin >> bytes >> readable && std::getline(std::cin, offset)) {
    const std::string t = "uint" + std::to_string(bytes * 8) + "_t";
    const std::string src = "uint64_t get(" + t + " *p, uint32_t x, uint64_t y) {\n"
        "    return *(" + t + " *)((uintptr_t)p +" + offset + ");\n}\n";
    char out[1024]{};
    uint32_t n = 0;
    auto st = rewrite_typed_pointers_c_ex(src.c_str(), src.size(), out, sizeof out, &n, readable);
    if (st == PtrArrayRewriteStatus::Unchanged) {
      std::cout << "-\n";
    } else {
      const std::string text(out, n);
      const auto pos = text.find("return p[");
      if (st != PtrArrayRewriteStatus::Rewritten || pos == std::string::npos ||
          !text.ends_with("];\n}\n")) return 1;
      std::cout << text.substr(pos + 9, text.find(']', pos) - pos - 9) << '\n';
    }
  }
}
'''


def extend(width, signed):
    kind = 'sign' if signed else 'zero'
    return f'((_ {kind}_extend {64-width}) ((_ extract {width-1} 0) y))'


def times(value, n):
    return f'(bvmul {value} (_ bv{n} 64))'


# The operand grammar is deliberately closed. Only low-word signed inputs,
# never unrestricted signed 64-bit products, occur in positive fixtures.
wide = {'y': 'y', '(uint64_t)x': '((_ zero_extend 32) x)'}
scalar = {'x': wide['(uint64_t)x']}
for bits in (8, 16, 32):
    for signed in (False, True):
        name = f"({'' if signed else 'u'}int{bits}_t)y"
        scalar[name] = extend(bits, signed)
        wide['(uint64_t)' + name] = scalar[name]
        if signed:
            wide['(int64_t)' + name] = scalar[name]
scalar.update(wide)


def decode(index):
    if index in scalar:
        return scalar[index]
    m = re.fullmatch(r'(y|\(.+\)) \* ([0-9]+)', index)
    if m:
        # Requiring the cast on any residual product rules out W arithmetic.
        lhs = m[1] if m[1] == 'y' else m[1][1:-1]
        if lhs in wide:
            return times(wide[lhs], int(m[2]))
    raise ValueError('Unexpected index: ' + index)


cases = []
for mode in (0, 1):
    for size in (2, 4, 8):
        for op, value in wide.items():
            for q in (1, 2, 3, 8):
                scale = size * q
                for expr in (f'({op} * {scale})', f'({scale} * {op})'):
                    cases.append((size, mode, expr, times(value, scale)))
    for op, value in scalar.items():
        # Strict byte mode declines cast-bearing offsets.
        cases.append((1, mode, op, value if mode or op in ('x', 'y') else None))
    cases.append((4, mode, '(0100 * y)', times('y', 64)))
    cases.append((4, mode, '(8ULL * y)', times('y', 8)))
    for op in ('(x * 4)', '(4 * (uint32_t)y)', '(x * 8ULL)', '((int64_t)y * 8ULL)',
               '(8 * ((uint64_t)x ? (uint32_t)y : 0))', '(8 * ((uint64_t)x, (uint32_t)y))',
               '(((uint64_t)x ? (uint32_t)y : 0) << 2)',
               '(8 * (uint64_t)x / 2)', '(8 * (uint64_t)x % 6)'):
        cases.append((4, mode, op, None))

with tempfile.TemporaryDirectory() as temp:
    driver = Path(temp, 'emit.cpp')
    driver.write_text(DRIVER)
    exe = Path(temp, 'emit')
    subprocess.run([os.environ.get('CXX', 'c++'), '-std=c++20', '-O1', '-Icpp/src/decompiler',
                    '-Icpp/include', '-Icpp/src', str(driver),
                    'cpp/src/decompiler/arm64_ptr_array_pass.cpp', '-o', str(exe)], check=True)
    data = ''.join(f'{s} {m} {o}\n' for s, m, o, _ in cases)
    actual = subprocess.check_output([str(exe)], text=True, input=data).splitlines()
if len(actual) != len(cases):
    raise ValueError('Dropped emitter output')
mismatch = []
for (s, mode, expr, source), index in zip(cases, actual):
    if (source is None) != (index == '-'):
        raise ValueError((s, mode, expr, index))
    if source is not None:
        mismatch.append(f'(distinct {source} {times(decode(index), s)})')
# A known bad untruncated result MUST expose a counterexample first.
smt = f'''(set-logic QF_BV)
(declare-const x (_ BitVec 32))
(declare-const y (_ BitVec 64))
(push 1)
(assert (= y #x0000000100000001))
(assert (distinct {times(extend(32, False), 4)} {times("y", 4)}))
(check-sat)
(pop 1)
(assert (or {' '.join(mismatch)}))
(check-sat)
'''
answer = subprocess.check_output(['z3', '-in', '-T:20'], input=smt, text=True).split()
if answer != ['sat', 'unsat']:
    raise ValueError(answer)
print(f'control=sat offsets=unsat ({len(mismatch)} folds, {len(cases)-len(mismatch)} guards)')
