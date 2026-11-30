<!-- graft:start -->
## Graft — repo context graph (optional, local cache only)

`graft/` is a local, regenerable graph cache excluded via `.gitignore` (not committed to git).

- **When `graft/` exists locally and the `graft` CLI is installed:** you may use the graph for fast context lookup before grepping or opening source files:
  - `graft map` — token-budgeted orientation (dir clusters, hubs, hotspots), no LLM, no key.
  - `graft ask "<your question>" --source` — ranked nodes with relevant code spans inlined (`--full` for whole definitions). For exhaustive searches ("every occurrence / every caller"), use `graft grep "<literal>"` instead, falling back to raw `grep -rn` for unindexed files.
  - `graft skeleton <file>` — every definition's signature + span to skim an API surface.
  - `graft callers <symbol>` — precomputed exact edges (`--direction out`, `--depth N`).
  - `graft/INDEX.md` — local node index when built.
  - After big code changes, refresh the local cache with `graft build` (deterministic, no API key, $0).
  - If a returned span is truncated ("+N more lines"), open the file at that exact range before finalizing.
- **When `graft/` or the `graft` CLI is absent (default in fresh clones / CI):** do **not** install, invoke, emulate, or block on Graft. Use normal repository inspection and search tools instead (consistent with `AGENTS.md` and `GEMINI.md`).
<!-- graft:end -->
