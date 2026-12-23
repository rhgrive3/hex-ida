#!/usr/bin/env bash
# Single source for the Phase 7 / Phase 8 ownership lanes (CI-LANE-SINGLE-SOURCE).
#
# .circleci/config.yml and .github/workflows/phase{7,8}-ownership.yml used to
# inline ~500 lines of per-branch routing each. The copies had drifted: ten
# Phase 7 routes and four Phase 8 routes existed on one provider only, and the
# GitHub copy turned an ownership violation into a notice (`|| echo`, the false
# pass that A10-12 removed from the CircleCI copy). All routes now live here and
# every route is fail-closed. Exact cross-lane branches come from the validated
# CROSS_LANE_ROUTES table, so a route cannot be declared without being wired.
# Regressions: tests/phase{7,8}/ownership/cross-lane-routing.test.mjs.
#
# Usage: phase-ownership.sh 7|8   (run at the repository root)
# Env:   OWNERSHIP_BRANCH (may be empty), OWNERSHIP_BASE_SHA, OWNERSHIP_HEAD_SHA
set -euo pipefail

phase="${1:-}"
[[ "$#" -eq 1 && ( "$phase" == 7 || "$phase" == 8 ) ]] || { echo 'usage: phase-ownership.sh 7|8' >&2; exit 2; }
: "${OWNERSHIP_BASE_SHA:?exact base SHA is required}" "${OWNERSHIP_HEAD_SHA:?exact head SHA is required}"
branch="${OWNERSHIP_BRANCH:-}"
# phase7-ownership.mjs selects its own exact inventories (e.g. PR #9961) by this name.
export CIRCLE_BRANCH="$branch"

validator="tools/validation/phase${phase}-ownership.mjs"
range=(--base-sha "$OWNERSHIP_BASE_SHA" --head-sha "$OWNERSHIP_HEAD_SHA")

changed_files() {
  git diff --name-only --diff-filter=ACMR "$OWNERSHIP_BASE_SHA...$OWNERSHIP_HEAD_SHA"
}

# exact_inventory <PR> <owned file> <every other expected file...>
# The complete changed-file inventory must match before the owned file is projected.
exact_inventory() {
  changed_files | node -e '
    const [pr, owned, ...others] = process.argv.slice(1);
    const actual = require("node:fs").readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean).sort();
    const expected = [owned, ...others].sort();
    if (actual.length !== expected.length || actual.some((file, i) => file !== expected[i])) {
      console.error(`PR ${pr} Phase 7 route inventory mismatch`);
      console.error(JSON.stringify({ actual, expected }));
      process.exit(1);
    }
    process.stdout.write(JSON.stringify([owned]));
  ' "$@"
}

node "$validator" --check-manifest

route=default
case "$branch" in
  feat/analysis-roadmap-v8-current-main-20260907|integration-candidate/local-handover-20260914|codex/analysis-remaining-20260914)
    route=roadmap ;;
  feat/scpa-functional-acceptance-20260912)
    route=scpa ;;
  fix/unlinked-demand-analysis-2502-2518|fix/unlinked-top10-r3-20260830|fix/close-audit-2520-2545-20260830|fix/reopened-audit-final-20260830|fix/open-issues-final-20260830-r4|fix/unlinked-batch-20260901-r2)
    if [[ "$phase" == 7 ]]; then route=aggregate; fi ;;
  codex/issue-campaign-20260914-lane-02-batch-03|codex/issue-campaign-20260914-lane-12-batch-02|codex/issue-campaign-20260914-lane-04-b01r)
    if [[ "$phase" == 7 ]]; then route=exact; fi ;;
esac
if [[ "$route" == default ]]; then
  # Any import failure stops the lane here; it never falls through to another route.
  # The module path goes through the environment: as argv[1] it would make the
  # inventory module believe it is the entry point and run its own CLI.
  route="$(ROUTES="tools/validation/phase${phase}/cross-lane-inventory.mjs" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { CROSS_LANE_ROUTES } = await import(pathToFileURL(process.env.ROUTES).href);
    process.stdout.write(Object.hasOwn(CROSS_LANE_ROUTES, process.env.CIRCLE_BRANCH) ? "cross-lane" : "default");
  ')"
fi

case "$route" in
  roadmap)
    files="$(node tools/validation/analysis-roadmap/ownership.mjs --branch "$branch" --phase "phase${phase}" "${range[@]}")" ;;
  scpa)
    # Validate the complete registered integration before projecting this phase;
    # foreign owner paths are never filter-skipped.
    node --test tests/ci/scpa-integration-ownership.test.mjs
    files="$(node tools/validation/scpa-integration-ownership.mjs --branch "$branch" --phase "$phase" "${range[@]}")" ;;
  cross-lane)
    # Rejects every undeclared foreign path, then returns only the owned subset.
    files="$(node "tools/validation/phase${phase}/cross-lane-inventory.mjs" --branch "$branch" "${range[@]}")" ;;
  aggregate)
    # These issue batches pair Phase 7 producers with UI/binary/diff consumers;
    # aggregate truth/release gates keep responsibility for the other lanes.
    files="$(changed_files | node -e '
      const files = require("node:fs").readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
      process.stdout.write(JSON.stringify(files.filter((file) =>
        file.startsWith("js/analysis/") ||
        file === "js/semantics/compat/index.js" ||
        file.startsWith("tests/phase7/") ||
        file.startsWith("tools/validation/phase7/") ||
        file === "tools/validation/phase7-ownership.mjs" ||
        file === "tools/validation/phase-ownership/phase7.json" ||
        file.startsWith("reports/phase7/") ||
        file === ".github/workflows/phase7-ownership.yml")));
    ')"
    if [[ "$files" == '[]' ]]; then
      echo 'Phase 7 aggregate validation found no Phase 7-owned changes' >&2
      exit 1
    fi ;;
  exact)
    case "$branch" in
      codex/issue-campaign-20260914-lane-02-batch-03)
        files="$(exact_inventory '#8995' \
          tests/phase7/analysis/issue-8788-evidence-source-binding-structured-identity.test.mjs \
          .circleci/config.yml \
          js/ai/evidence.js \
          js/core/artifacts/contracts.js \
          js/core/artifacts/storage/integrity.js \
          js/debug/remote-protocol.js \
          js/runtime/provider-protocol.js \
          tests/phase10/debug/issue-8654-low-rss-child.mjs \
          tests/phase10/debug/issue-8654-remote-packet-pre-admission-budget.test.mjs \
          tests/phase10/debug/issue-8654-review-wire-byte-equivalence.test.mjs \
          tests/phase4/store/issue-8808-upstream-envelope-identity.test.mjs)" ;;
      codex/issue-campaign-20260914-lane-12-batch-02)
        files="$(exact_inventory '#8939' \
          js/analysis/summary/interprocedural.js \
          .circleci/config.yml \
          js/apple/objc-runtime.js \
          js/controlflow.js \
          js/decompiler/semantic-core.js \
          tests/performance/issue-8872-nested-escape-provenance-budget.test.mjs \
          tests/performance/issue-8872-summary-resident-payload-budget.test.mjs \
          tests/performance/issue-8887-natural-loop-membership-budget.test.mjs \
          tests/performance/issue-8899-objc-category-protocol-merge-linear.test.mjs \
          tools/validation/phase8/cross-lane-inventory.mjs)" ;;
      codex/issue-campaign-20260914-lane-04-b01r)
        files="$(exact_inventory '#9014' \
          js/semantics/compat/index.js \
          .circleci/config.yml \
          js/semantics/ir/from-machine-effects.js \
          js/semantics/ir/nodes.js \
          js/semantics/ssa/validate.js \
          tests/semantic-v2/lowering-memory-control.test.mjs)" ;;
      *) echo "no exact inventory for $branch" >&2; exit 1 ;;
    esac ;;
  default)
    files='' ;;
  *)
    echo "unknown ownership route: $route" >&2
    exit 1 ;;
esac

if [[ "$route" == default ]]; then
  node "$validator" "${range[@]}"
else
  node "$validator" --files-json "$files"
fi

# A gate that silently stops rejecting is worse than no gate.
reject() {
  if node "$validator" --files-json "[\"$1\"]"; then
    echo "Phase $phase ownership gate accepted $2 path" >&2
    exit 1
  fi
}
if [[ "$phase" == 7 ]]; then
  reject js/semantics/ir/nodes.js 'a forbidden'
else
  reject js/semantics/ssa/build.js 'a forbidden'
  reject js/ui/product.js 'an out-of-lane'
fi
