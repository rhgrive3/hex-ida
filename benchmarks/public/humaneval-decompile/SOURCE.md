# HumanEval-Decompile C corpus (frozen)

- Dataset: `LLM4Binary/decompile-eval`, split `humaneval`, revision `b9271fae3c556e46948559f4176ffa6f8b4f9491`
- Shard: `humaneval/data-00000-of-00001.arrow`, SHA-256 `9134d4b6f83d251bac6d1175fe0d1ae5c797b568a13ebd5deb6ac11e607f102c`
- License: CC0-1.0 (dataset card). HumanEval-Decompile is derived from OpenAI HumanEval (MIT).
- Content: the 164 C tasks (`func_dep`, `func`, `test`) and the published IDA Pro x86-64 pseudo-C (`ida_pseudo`) per O0–O3.
- Regenerate: `python3 -I tools/validation/reexec/prepare.py --arrow <shard> --out benchmarks/public/humaneval-decompile/corpus.json --force` (pyarrow required). The script refuses a shard with a different SHA-256.
