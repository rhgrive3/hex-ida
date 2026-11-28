#!/usr/bin/env python3
"""Freeze the HumanEval-Decompile C corpus for the Hex re-executability lane.

Input: the pinned LLM4Binary/decompile-eval `humaneval` Arrow shard (CC0-1.0).
Output: benchmarks/public/humaneval-decompile/corpus.json (sorted, deterministic).

The script refuses an input whose SHA-256 differs from the pinned digest, refuses
to overwrite an existing corpus unless --force is given, and checks that every
task has exactly one identical (func_dep, func, test) triple across O0..O3.

Usage (pyarrow required, run with -I):
  python3 -I tools/validation/reexec/prepare.py --arrow data-00000-of-00001.arrow \
      --out benchmarks/public/humaneval-decompile/corpus.json
"""
import argparse
import hashlib
import json
import os
import sys

DATASET = 'LLM4Binary/decompile-eval'
REVISION = 'b9271fae3c556e46948559f4176ffa6f8b4f9491'
SHARD = 'humaneval/data-00000-of-00001.arrow'
SHARD_SHA256 = '9134d4b6f83d251bac6d1175fe0d1ae5c797b568a13ebd5deb6ac11e607f102c'
OPTS = ('O0', 'O1', 'O2', 'O3')
SCHEMA = 'hex-reexec-corpus/v1'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--arrow', required=True)
    ap.add_argument('--out', required=True)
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
    rows = table.select(['index', 'func_name', 'func_dep', 'func', 'test', 'opt', 'language', 'ida_pseudo']).to_pylist()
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
        tasks.append({
            'id': f'he-{k:03d}',
            'funcName': g0['func_name'],
            'funcDep': g0['func_dep'],
            'func': g0['func'],
            'test': g0['test'],
            'idaX86_64Pseudo': {o: by_opt[o][k]['ida_pseudo'] for o in OPTS},
        })
    corpus = {
        'schema': SCHEMA,
        'source': {
            'dataset': DATASET,
            'revision': REVISION,
            'shard': SHARD,
            'url': f'https://huggingface.co/datasets/{DATASET}/resolve/{REVISION}/{SHARD}',
            'sha256': SHARD_SHA256,
            'license': 'CC0-1.0',
            'language': 'c',
            'note': 'idaX86_64Pseudo is the published IDA Pro (Hex-Rays) output for the dataset x86-64 GCC build; it is not an ARM64 artifact.',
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
