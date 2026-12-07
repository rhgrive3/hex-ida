---
name: independent-verify
description: Verify that HEX-IDA ARM64 decompiler output is semantically equivalent to the original machine code (differential execution on QEMU + Z3 proofs), find and minimise mis-decompilations, and check a decompiler change for new silent defects. Use when asked whether decompiled code is correct, to measure a decompiler PR's semantic impact, or to turn a mis-decompilation into a regression fixture.
---

# Independent semantic verification (token-efficient workflow)

Tool: `tools/validation/independent-verify` (`python3 -m iv`, run from that
directory). Every command prints only a JSON summary; per-function detail is
in files. Read summaries first and drill into single records with `jq`; never
cat whole `results.jsonl` / `smt.jsonl` files into the context.

## Check a decompiler build (e.g. a PR's WASM)

```
python3 -m iv corpus --per-category 16 --jobs 4 --out /tmp/iv/c --wasm PATH/hex_engine.wasm
python3 -m iv smt --run /tmp/iv/c --out /tmp/iv/s --jobs 4
```

- `verdicts.mismatch` = silent mis-decompilations (decompiler reported no loss).
- `mismatch-declared-loss` = wrong output the decompiler flagged as lossy.
- `ub-sensitive`, `fp-contraction-dependent`, `abi-profile-dependent`,
  `abi-ambiguous` are NOT silent bugs; report them separately.
- `inconclusive` (e.g. `timeout-budget`, `no-normal-domain-vector`) is
  neither pass nor bug.
- SMT: only `equivalent` is a proof; `nonequivalent-confirmed` was replayed
  concretely; `unknown` / `nonequivalent-unconfirmed` are never success and
  never bugs.

Compare two builds by diffing verdicts per id:
`jq -r '[.id,.verdict]|@tsv' A/results.jsonl > a; jq -r '[.id,.verdict]|@tsv' B/results.jsonl > b; diff a b`

## Drill into one failure

`jq -c 'select(.id=="ID") | {verdict, decompile, counterexample: .counterexample.diffs}' /tmp/iv/c/results.jsonl`

Then minimise it (prints a summary; fixture in `OUT/fixtures/ID.json`):
`python3 -m iv reduce --run /tmp/iv/c --id ID --out /tmp/iv/r`

A fixture worth keeping goes to `regressions/` (frozen-detection is checked by
the nightly self-test).

## Health of the verifier itself

`python3 -m iv selftest --out /tmp/iv/st` (identity must pass, mutants and
fixtures must be detected, lifter classes must agree with Unicorn).
`python3 -m iv corpus ... --wasm identity` measures false positives.
