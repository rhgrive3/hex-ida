#!/bin/bash
# The repository's own browser suites, on main or on main plus proposals.
# several variants in one job: each on a clean tree
if [[ "$VARIANT" == *" "* ]]; then for v in $VARIANT; do VARIANT=$v bash "$0"; git reset -q --hard; done; exit 0; fi
if [ "$VARIANT" != base ]; then for n in ${VARIANT//+/ }; do git apply --index lab/patches/$n-*.patch || exit 1; done; fi
mapfile -t T < <( { ls tests/ui/*.browser.mjs tests/ui/browser.mjs tests/ui/mobile-state.mjs tests/ui/accessibility.mjs tests/ui/analysis-navigation.mjs tests/browser.mjs; [ -f tests/ai-ui-launcher.mjs ] && echo tests/ai-ui-launcher.mjs; } | sort -u )
# with a filter every part runs the same files: four runs of each
if [ -n "$ONLY" ]; then mapfile -t T < <(printf '%s\n' "${T[@]}" | grep -E "$ONLY"); fi
i=0
for t in "${T[@]}"; do
  if [ -n "$ONLY" ] || [ $((i++ % 4)) = "$PART" ]; then
    HEX_ALLOW_EMPTY_REAL_FIXTURES=1 CI=1 UI_SHOTS=/tmp/s timeout 900 node $t > /tmp/o.txt 2>&1; c=$?
    echo "SUITE $VARIANT $t exit=$c fails=$(grep -c '^ *\(FAIL\|not ok\|✖\)' /tmp/o.txt)"
    [ $c = 0 ] || { grep '^ *\(FAIL\|not ok\|✖\)' /tmp/o.txt | cut -c1-500 | sed "s#^#FAILLINE $t #"; tail -12 /tmp/o.txt | cut -c1-300 | sed "s#^#TAIL $t #"; }
  fi
done
exit 0
