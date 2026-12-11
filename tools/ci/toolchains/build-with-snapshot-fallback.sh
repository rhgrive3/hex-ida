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
  [[ "$requested" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || { echo "::error::Invalid snapshot; expected YYYYMMDDTHHMMSSZ"; exit 1; }
  snapshots=("$requested")
else
  # A different recent timestamp can recover a missing historical pool
  # object or an unavailable index without relaxing signed package checks.
  # Try the older snapshot second to avoid correlated missing objects at
  # adjacent timestamps; the newest is a separate last-resort candidate.
  snapshots=("$(date -u -d '2 days ago' +%Y%m%dT000000Z)" "$(date -u -d '7 days ago' +%Y%m%dT000000Z)" "$(date -u -d '1 day ago' +%Y%m%dT000000Z)")
fi
scratch="$(mktemp -d "$out/.snapshot-attempt.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
for snapshot in "${snapshots[@]}"; do
  attempt="$scratch/$snapshot"
  mkdir "$attempt"
  log="$scratch/$snapshot.log"
  echo "Building pinned toolchain snapshot $snapshot"
  set +e
  bash "$script_dir/build-shadow.sh" "$attempt" "$snapshot" "$tag" 2>&1 | tee "$log"
  statuses=("${PIPESTATUS[@]}")
  set -e
  (( statuses[1] == 0 )) || exit 1
  if (( statuses[0] == 0 )); then
    [[ "$(grep -c '^snapshot=' "$attempt/image-lock.txt")" == 1 ]]
    grep -Fxq "snapshot=$snapshot" "$attempt/image-lock.txt"
    cp -a "$attempt/." "$out/"
    exit 0
  fi
  # Only a recognized transient upstream fetch failure permits trying the
  # next default snapshot; signature, lock, smoke and other failures are fatal.
  if [[ -n "$requested" ]] || (( statuses[0] != 75 )); then
    exit 1
  fi
  echo "::warning::Ubuntu snapshot $snapshot returned a transient HTTP error; trying another pinned snapshot if available."
done
exit 1
