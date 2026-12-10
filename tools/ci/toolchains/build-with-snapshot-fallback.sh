#!/usr/bin/env bash
# Default selection may try an older signed snapshot on a transient upstream
# failure. An explicit timestamp remains strict. Every successful candidate
# still runs build-shadow's complete lock, closure and offline smoke checks.
set -euo pipefail
out="$(realpath "$1")"
requested="$2"
tag="$3"
[[ -d "$out" && -z "$(find "$out" -mindepth 1 -print -quit)" ]]
script_dir="$(cd "$(dirname "$0")" && pwd)"
if [[ -n "$requested" ]]; then
  [[ "$requested" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
  snapshots=("$requested")
else
  snapshots=("$(date -u -d '2 days ago' +%Y%m%dT000000Z)" "$(date -u -d '7 days ago' +%Y%m%dT000000Z)")
fi
scratch="$(mktemp -d "$out/.snapshot-attempt.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
for snapshot in "${snapshots[@]}"; do
  attempt="$scratch/$snapshot"
  mkdir "$attempt"
  log="$scratch/$snapshot.log"
  echo "Building pinned toolchain snapshot $snapshot"
  if bash "$script_dir/build-shadow.sh" "$attempt" "$snapshot" "$tag" 2>&1 | tee "$log"; then
    [[ "$(grep -c '^snapshot=' "$attempt/image-lock.txt")" == 1 ]]
    grep -Fxq "snapshot=$snapshot" "$attempt/image-lock.txt"
    cp -a "$attempt/." "$out/"
    exit 0
  fi
  # Only a recognized transient upstream fetch failure permits trying the
  # next default snapshot; signature, lock, smoke and other failures are fatal.
  if [[ -n "$requested" ]] || ! grep -Eq 'Failed to fetch https://snapshot\.ubuntu\.com/ubuntu/[^[:space:]]+[[:space:]]+50[0234]([[:space:]]|$)' "$log"; then
    exit 1
  fi
  if grep -Eqi 'NO_PUBKEY|BADSIG|EXPKEYSIG|not signed|Hash Sum mismatch|checksum mismatch|signature verification' "$log"; then
    exit 1
  fi
  echo "::warning::Ubuntu snapshot $snapshot returned a transient HTTP error; trying another pinned snapshot if available."
done
exit 1
