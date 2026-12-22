#!/usr/bin/env bash
# Shared by CircleCI `universal-platform-verify` (PRs) and
# .github/workflows/universal-platform.yml (main). Runs every suite, then fails
# if any failed.
set -uo pipefail
failures=()
node tests/capability-maturity.mjs || failures+=(capability-maturity)
node tests/issue-495-elf-relocation-budget.mjs || failures+=(elf-relocation-budget)
node tests/issue-513-elf-symbol-budget.mjs || failures+=(elf-symbol-budget)
npm run binary:test || failures+=(binary)
HEX_ALLOW_EMPTY_REAL_FIXTURES=1 npm run binary:gate || failures+=(binary-gate)
if [ "${#failures[@]}" -ne 0 ]; then
  printf 'Universal validation failed: %s\n' "${failures[*]}" >&2
  exit 1
fi
