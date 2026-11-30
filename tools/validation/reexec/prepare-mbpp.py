#!/usr/bin/env python3
"""Freeze the MBPP-Decompile C corpus for the Hex re-executability lane.

Input: the pinned LLM4Binary/decompile-eval `mbpp` Arrow shard (CC0-1.0).
Output: benchmarks/public/mbpp-decompile/corpus.json (sorted, deterministic).

By default emits only source/test fields (~1.1 MB) to keep the repository lean.
Pass --include-reference in CI or locally to include published x86-64 IDA and
Ghidra decompiler outputs for baseline comparison via `run-ida.mjs`.
"""
import argparse
import hashlib
import json
import os
import sys

DATASET = 'LLM4Binary/decompile-eval'
REVISION = 'b9271fae3c556e46948559f4176ffa6f8b4f9491'
SHARD = 'mbpp/data-00000-of-00001.arrow'
SHARD_SHA256 = 'e31d66e22da45ac441b17a2447e91962c13ebad3991ee3efebb2d38a246ebb92'
OPTS = ('O0', 'O1', 'O2', 'O3')
SCHEMA = 'hex-reexec-corpus/v1'
SUITE = 'mbpp-decompile-c-aarch64'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--arrow', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--include-reference', action='store_true')
    ap.add_argument('--force', action='store_true')
    a = ap.parse_args()

    data = open(a.arrow, 'rb').read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != SHARD_SHA256:
        sys.exit(f'arrow sha256 mismatch: {digest} != {SHARD_SHA256}')
    if os.path.exists(a.out) and not a.force:
        sys.exit(f'refusing to overwrite {a.out}')

    import pyarrow as pa
    reader = pa.ipc.open_stream(pa.py_buffer(data))
    table = reader.read_all()
    cols = ['index', 'func_name', 'func_dep', 'func', 'test', 'opt', 'language']
    if a.include_reference:
        cols.extend(['ida_pseudo', 'ghidra_pseudo'])
    rows = table.select(cols).to_pylist()
    rows = [r for r in rows if r['language'] == 'c']
    by_opt = {o: [r for r in rows if r['opt'] == o] for o in OPTS}
    counts = {o: len(v) for o, v in by_opt.items()}
    if len(set(counts.values())) != 1:
        sys.exit(f'uneven opt groups: {counts}')
    n = counts['O0']
    tasks = []
    for k in range(n):
        group = [by_opt[o][k] for o in OPTS]
        triple = {(g['func_dep'], g['func'], g['test'], g['func_name']) for g in group}
        if len(triple) != 1:
            sys.exit(f'task {k}: source differs across opts')
        g0 = group[0]
        entry = {
            'id': f'mbpp-{k:04d}',
            'funcName': g0['func_name'],
            'funcDep': g0['func_dep'],
            'func': g0['func'],
            'test': g0['test'],
        }
        if a.include_reference:
            entry['idaX86_64Pseudo'] = {o: by_opt[o][k]['ida_pseudo'] for o in OPTS}
            entry['ghidraX86_64Pseudo'] = {o: by_opt[o][k]['ghidra_pseudo'] for o in OPTS}
        tasks.append(entry)
    corpus = {
        'schema': SCHEMA,
        'suite': SUITE,
        'source': {
            'dataset': DATASET,
            'revision': REVISION,
            'shard': SHARD,
            'url': f'https://huggingface.co/datasets/{DATASET}/resolve/{REVISION}/{SHARD}',
            'sha256': SHARD_SHA256,
            'license': 'CC0-1.0',
            'language': 'c',
            'note': 'MBPP-Decompile C subset (974 tasks x O0-O3). Reference IDA/Ghidra outputs are x86-64 GCC builds.',
        },
        'opts': list(OPTS),
        'taskCount': len(tasks),
        'tasks': tasks,
    }
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    tmp = a.out + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(corpus, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write('\n')
    os.replace(tmp, a.out)
    print(f'froze {len(tasks)} tasks x {len(OPTS)} opts -> {a.out}')


if __name__ == '__main__':
    main()
