#!/usr/bin/env python3
"""Prepare clean ARM64 real-world C functions from davish007/ExeBench-FHD.

Reads the pinned `test_real` Parquet shard, filters out records with any
fidelity warning flags (trivial_function, no_return, truncated_funcs, dummy_udt)
or missing ARM64 linked assembly, and writes a deterministic JSON corpus.
"""
import argparse
import hashlib
import json
import os
import sys

DATASET = 'davish007/ExeBench-FHD'
REVISION = '041c19b7239e07c629bba439dfc19a6f6860a5f5'
SHARD = 'test_real-00000-of-00001.parquet'
SHARD_SHA256 = '3e74eb64fce4456eb7fb8130d6c2dc12e69352d3facb4786d9a06fe52f04dda9'
SCHEMA = 'hex-exebench-fhd-corpus/v1'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--parquet', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--force', action='store_true')
    a = ap.parse_args()

    data = open(a.parquet, 'rb').read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != SHARD_SHA256:
        sys.exit(f'parquet sha256 mismatch: {digest} != {SHARD_SHA256}')
    if os.path.exists(a.out) and not a.force:
        sys.exit(f'refusing to overwrite {a.out}')

    import pyarrow.parquet as pq
    pt = pq.read_table(
        a.parquet,
        columns=[
            'path', 'fname', 'func_def', 'real_deps', 'real_io_pairs',
            'real_exe_wrapper', 'objdump_asm', 'trivial_function',
            'no_return', 'truncated_funcs', 'dummy_udt',
        ],
    )
    rows = pt.to_pylist()
    tasks = []
    for idx, r in enumerate(rows):
        asm = r.get('objdump_asm')
        if not isinstance(asm, dict) or not asm.get('ARM64'):
            continue
        if r.get('trivial_function') or r.get('no_return') or r.get('truncated_funcs') or r.get('dummy_udt'):
            continue
        io = r.get('real_io_pairs')
        if not isinstance(io, dict) or not io.get('input') or not io.get('output'):
            continue
        wrapper = r.get('real_exe_wrapper')
        if not isinstance(wrapper, str) or '#include' not in wrapper:
            continue
        tasks.append({
            'id': f'eb-{idx:04d}',
            'path': r.get('path') or '',
            'funcName': r['fname'],
            'realDeps': r.get('real_deps') or '',
            'funcDef': r['func_def'],
            'realExeWrapper': wrapper,
            'realIoPairs': {
                'input': io['input'],
                'output': io['output'],
            },
        })
        if a.limit > 0 and len(tasks) >= a.limit:
            break

    corpus = {
        'schema': SCHEMA,
        'suite': 'exebench-fhd-test-real-aarch64',
        'source': {
            'dataset': DATASET,
            'revision': REVISION,
            'shard': SHARD,
            'url': f'https://huggingface.co/datasets/{DATASET}/resolve/{REVISION}/{SHARD}',
            'sha256': SHARD_SHA256,
        },
        'taskCount': len(tasks),
        'tasks': tasks,
    }
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    tmp = a.out + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(corpus, f, ensure_ascii=False, indent=1)
        f.write('\n')
    os.replace(tmp, a.out)
    print(f'prepared {len(tasks)} clean ARM64 ExeBench-FHD tasks -> {a.out}')


if __name__ == '__main__':
    main()
