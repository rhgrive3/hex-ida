#!/usr/bin/env bash
# Shared by CircleCI `ai-eval-contract` and .github/workflows/ai-eval-contract.yml.
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
node tests/ai-eval/workflow-trigger.mjs
node tests/ai-eval/selftest.mjs
node tests/ai-eval/grade.mjs tests/ai-eval/results.example.jsonl "$work/report.json"
# Release mode must reject an incomplete corpus.
if node tests/ai-eval/grade.mjs tests/ai-eval/results.example.jsonl "$work/partial.json" --require-all; then
  echo 'Expected --require-all to reject a one-case trace.' >&2
  exit 1
fi
