#!/usr/bin/env bash
# R2-I-02: a generated-only commit may advance, but never replace or recreate,
# the exact PR ref whose detached source snapshot produced its contents.
set -euo pipefail

expected_sha=${1:?event head SHA is required}
target_ref=refs/heads/${2:?event head branch is required}
[[ "$expected_sha" =~ ^[0-9a-f]{40}$ ]]
git check-ref-format "$target_ref"
read -r local_oid parent_oid extra <<< "$(git rev-list --parents -n 1 HEAD)"
if [[ "${parent_oid:-}" != "$expected_sha" || -n "${extra:-}" ]]; then
  echo 'Generated commit is not a direct child of the exact PR event head.' >&2
  exit 1
fi

# A separate ls-remote/fetch check alone races Git's subsequent advertisement.
# Check the old value advertised for this *same* plain fast-forward push.
# Git's remote ref update then compares that value when taking the ref lock.
# Use only this temporary hook, never hooks supplied by a checked-out branch.
hook_dir="$(mktemp -d)"
trap 'rm -rf -- "$hook_dir"' EXIT
cat > "$hook_dir/pre-push" <<'PRE_PUSH'
#!/usr/bin/env bash
set -euo pipefail
if ! read -r source new_oid target old_oid extra ||
   [[ "$source" != HEAD || "$target" != "$AUTOFIX_TARGET_REF" ||
      "$new_oid" != "$AUTOFIX_LOCAL_OID" || "$old_oid" != "$AUTOFIX_EXPECTED_SHA" ||
      -n "${extra:-}" ]] ||
   read -r _; then
  echo 'PR head moved or disappeared during autofix; refusing stale push.' >&2
  exit 1
fi
PRE_PUSH
chmod 700 "$hook_dir/pre-push"
AUTOFIX_TARGET_REF="$target_ref" AUTOFIX_LOCAL_OID="$local_oid" AUTOFIX_EXPECTED_SHA="$expected_sha" \
  git -c core.hooksPath="$hook_dir" push origin "HEAD:$target_ref"
