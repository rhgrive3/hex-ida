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
  snapshots=("$(date -u -d '2 days ago' +%Y%m%dT000000Z)" "$(date -u -d '7 days ago' +%Y%m%dT000000Z)")
fi
# APT can say "not signed" when the same suite's InRelease was never
# downloaded. Never accept that diagnostic for an unrelated suite.
transient_snapshot_failure() {
  local snapshot="$1" log="$2"
  awk -v snap="$snapshot" '
    BEGIN { origin="https://snapshot.ubuntu.com/ubuntu/" snap }
    /NO_PUBKEY|BADSIG|EXPKEYSIG|Hash Sum mismatch|checksum mismatch|signature verification|GPG error|invalid signature|unauthenticated/ { bad=1 }
    /Failed to fetch / {
      line=$0; sub(/^.*Failed to fetch /,"",line); split(line,f,/[[:space:]]+/)
      if(index(f[1],origin "/") != 1 || f[2] !~ /^50[0234]$/) { bad=1; next }
      count++
      if(f[1] ~ /\/dists\/[^/]+\/InRelease$/) {
        suite=f[1]; sub(/^.*\/dists\//,"",suite); sub(/\/InRelease$/,"",suite)
        failed[suite]=1
      }
    }
    /not signed/ {
      line=$0; sub(/^.*repository \047/,"",line); sub(/\047.*$/,"",line)
      split(line,r,/[[:space:]]+/)
      if(r[1]!=origin || r[2] !~ /^noble(-updates|-security)?$/ || r[3]!="InRelease") bad=1
      else unsigned[r[2]]=1
    }
    END {
      for (s in unsigned) if(!failed[s]) bad=1
      exit !(count>0 && !bad)
    }
  ' "$log"
}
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
  if [[ -n "$requested" ]] || ! transient_snapshot_failure "$snapshot" "$log"; then
    exit 1
  fi
  echo "::warning::Ubuntu snapshot $snapshot returned a transient HTTP error; trying another pinned snapshot if available."
done
exit 1
