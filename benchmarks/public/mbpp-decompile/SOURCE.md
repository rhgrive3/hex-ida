# MBPP-Decompile C corpus (frozen)

- Dataset: `LLM4Binary/decompile-eval`, split `mbpp`, revision `b9271fae3c556e46948559f4176ffa6f8b4f9491`
- Shard: `mbpp/data-00000-of-00001.arrow`, SHA-256 `e31d66e22da45ac441b17a2447e91962c13ebad3991ee3efebb2d38a246ebb92`
- License: CC0-1.0 (dataset card). MBPP is Apache-2.0.
- Content: 974 C tasks (`funcDep`, `func`, `test`, `funcName`) across O0–O3 (3,896 cases).
- Regenerate: `python3 -I tools/validation/reexec/prepare-mbpp.py --arrow <shard> --out benchmarks/public/mbpp-decompile/corpus.json --force` (pyarrow required). Add `--include-reference` to also embed published x86-64 `ida_pseudo` and `ghidra_pseudo` baselines.
