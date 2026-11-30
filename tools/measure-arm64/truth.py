#!/usr/bin/env python3
"""Ground truth from an UNSTRIPPED binary: function symbols and direct call edges.
Usage: python3 -I truth.py <binary> <out.json> [demangle.tsv]   (needs llvm-nm / llvm-objdump)"""
import json, re, subprocess, sys
binary, out = sys.argv[1], sys.argv[2]
demangle = {}
if len(sys.argv) > 3:  # optional TSV: mangled<TAB>demangled (e.g. from swift-demangle)
    for l in open(sys.argv[3], encoding="utf-8", errors="replace"):
        a, _, b = l.rstrip("\n").partition("\t")
        if b and b != a: demangle[a] = b
def run(*a): return subprocess.run(a, capture_output=True, text=True, check=True).stdout
names = {}
for line in run('llvm-nm', '--defined-only', '-n', binary).splitlines():
    p = line.split(None, 2)
    if len(p) != 3 or p[1] not in 'tTWw': continue
    name = p[2]
    if name.startswith(('$x', '$d', 'ltmp', 'l_')): continue
    names.setdefault(int(p[0], 16), set()).add(name)
    if name in demangle: names[int(p[0], 16)].add(demangle[name])
    if name.startswith('_') and name[1:] in demangle: names[int(p[0], 16)].add(demangle[name[1:]])
starts = set(names)
edges = set()
cur = None
fn_re = re.compile(r'^([0-9a-f]+) <(.*)>:$')
bl_re = re.compile(r'^\s*([0-9a-f]+):\s+bl\s+(?:0x)?([0-9a-f]+)')
for line in run('llvm-objdump', '-d', '--no-show-raw-insn', binary).splitlines():
    m = fn_re.match(line)
    if m:
        a = int(m.group(1), 16)
        cur = a if a in starts else cur
        continue
    m = bl_re.match(line)
    if m and cur is not None:
        edges.add((cur, int(m.group(2), 16)))
json.dump({'functions': [{'addr': hex(a), 'names': sorted(n)} for a, n in sorted(names.items())],
           'edges': [[hex(a), hex(b)] for a, b in sorted(edges)]}, open(out, 'w'))
print(f'truth: {len(names)} functions, {len(edges)} direct call edges')
