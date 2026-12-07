#!/usr/bin/env bash
# Use a compatible immutable image only from a successful main publisher.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_ENV:?}" "${GITHUB_REPOSITORY:?}"
identity="$(bash tools/ci/toolchains/source-identity.sh)"
tmp="$(mktemp -d "$RUNNER_TEMP/hex-toolchain-select.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
fallback() {
  echo "::notice::Toolchain image unavailable ($1); full host LLVM 18 path, WASM split disabled."
  {
    echo 'HEX_CI_TOOLCHAIN_IMAGE='
    echo 'HEX_CI_TOOLCHAIN_DIGEST=host-llvm18'
    echo 'HEX_CI_TOOLCHAIN_PROVIDER=host'
  } >> "$GITHUB_ENV"
  exit 0
}
[[ "$GITHUB_REPOSITORY" == rhgrive3/hex-ida ]] || fallback 'not canonical repository'
[[ -n "${GH_TOKEN:-}" ]] || fallback 'read token absent'
api() { timeout 45s gh api --method GET "$1"; }
if ! api "repos/$GITHUB_REPOSITORY/actions/workflows/toolchain-image.yml/runs?branch=main&status=success&per_page=10" > "$tmp/runs.json"; then
  fallback 'producer lookup failed'
fi
jq -r '.workflow_runs[] | select(.head_branch=="main" and .status=="completed" and .conclusion=="success" and (.event=="push" or .event=="workflow_dispatch") and .head_repository.full_name=="rhgrive3/hex-ida" and .repository.full_name=="rhgrive3/hex-ida") | .id' "$tmp/runs.json" > "$tmp/ids"
while IFS= read -r id; do
  [[ "$id" =~ ^[0-9]+$ ]] || continue
  api "repos/$GITHUB_REPOSITORY/actions/runs/$id" > "$tmp/run.json" || continue
  jq -e '.head_branch=="main" and .status=="completed" and .conclusion=="success" and (.event=="push" or .event=="workflow_dispatch") and .head_repository.full_name=="rhgrive3/hex-ida" and .repository.full_name=="rhgrive3/hex-ida" and (.path|split("@")[0])==".github/workflows/toolchain-image.yml"' "$tmp/run.json" >/dev/null || continue
  attempt="$(jq -er '.run_attempt' "$tmp/run.json")" || continue
  head="$(jq -er '.head_sha' "$tmp/run.json")" || continue
  [[ "$attempt" =~ ^[0-9]+$ && "$head" =~ ^[a-f0-9]{40}$ ]] || continue
  api "repos/$GITHUB_REPOSITORY/actions/runs/$id/attempts/$attempt" > "$tmp/attempt.json" || continue
  jq -e --argjson attempt "$attempt" --arg head "$head" '.run_attempt==$attempt and .head_sha==$head and .status=="completed" and .conclusion=="success"' "$tmp/attempt.json" >/dev/null || continue
  started="$(jq -er '.run_started_at' "$tmp/attempt.json")" || continue
  completed="$(jq -er '.updated_at' "$tmp/attempt.json")" || continue
  [[ "$started" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T && "$completed" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T && "$completed" > "$started" ]] || continue
  api "repos/$GITHUB_REPOSITORY/actions/runs/$id/artifacts?per_page=100" > "$tmp/artifacts.json" || continue
  jq -ec --arg head "$head" --arg started "$started" --arg completed "$completed" --argjson id "$id" '[.artifacts[] | select(.name=="hex-toolchain-lock-published" and .expired==false and .workflow_run.id==$id and .workflow_run.head_sha==$head and .created_at >= $started and .created_at <= $completed and (.digest|test("^sha256:[a-f0-9]{64}$")))] | select(length==1) | .[0]' "$tmp/artifacts.json" > "$tmp/artifact.json" || continue
  artifact="$(jq -er '.id' "$tmp/artifact.json")" || continue
  digest="$(jq -er '.digest' "$tmp/artifact.json")" || continue
  [[ "$artifact" =~ ^[0-9]+$ ]] || continue
  api "repos/$GITHUB_REPOSITORY/actions/artifacts/$artifact/zip" > "$tmp/lock.zip" || continue
  printf '%s  %s\n' "${digest#sha256:}" "$tmp/lock.zip" | sha256sum -c - >/dev/null || continue
  unzip -p "$tmp/lock.zip" image-lock.txt > "$tmp/lock.txt" || continue
  field() { awk -v key="$1=" 'index($0,key)==1 {n++; value=substr($0,length(key)+1)} END {if(n!=1)exit 1;print value}' "$tmp/lock.txt"; }
  actual_identity="$(field toolchainSource)" || continue
  [[ "$actual_identity" == "$identity" ]] || continue
  image="$(field publishedDigest)" || continue
  closure="$(field packageClosure)" || continue
  proof="$(field wasmEquivalence)" || continue
  production="$(field productionProof)" || continue
  [[ "$image" =~ ^ghcr\.io/rhgrive3/hex-ida-toolchain@sha256:[a-f0-9]{64}$ && "$closure" =~ ^[a-f0-9]{64}$ && "$proof" =~ ^[a-f0-9]{64}$ && "$production" =~ ^[a-f0-9]{64}$ ]] || continue
  unzip -p "$tmp/lock.zip" wasm-reference.json > "$tmp/wasm-reference.json" || continue
  printf '%s  %s\n' "$proof" "$tmp/wasm-reference.json" | sha256sum -c - >/dev/null || continue
  for stage in cold warm; do
    unzip -p "$tmp/lock.zip" "wasm-$stage.json" > "$tmp/wasm-$stage.json" || continue 2
  done
  node tools/ci/wasm-inventory.mjs "$tmp/wasm-reference.json" "$tmp/wasm-cold.json" "$tmp/wasm-warm.json" || continue
  unzip -p "$tmp/lock.zip" production-proof.json > "$tmp/production-proof.json" || continue
  printf '%s  %s\n' "$production" "$tmp/production-proof.json" | sha256sum -c - >/dev/null || continue
  jq -e --arg head "$head" '.schema=="hex-toolchain-production-proof-v1" and .head==$head and .qualityCount==5000 and .nativeCount>0 and .sanitizeCount==.nativeCount and ([.nativeDigest,.sanitizeDigest,.qualityDigest]|all(test("^[a-f0-9]{64}$")))' "$tmp/production-proof.json" >/dev/null || continue
  api "repos/$GITHUB_REPOSITORY/actions/runs/$id" > "$tmp/final.json" || continue
  jq -e --argjson attempt "$attempt" --arg head "$head" '.run_attempt==$attempt and .head_sha==$head and .status=="completed" and .conclusion=="success"' "$tmp/final.json" >/dev/null || continue
  mkdir -p "$tmp/docker"
  if ! printf '%s' "$GH_TOKEN" | docker --config "$tmp/docker" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin >/dev/null; then fallback 'registry authentication failed'; fi
  if ! timeout 180s docker --config "$tmp/docker" pull --platform linux/amd64 "$image"; then fallback 'registry pull failed'; fi
  actual="$(docker run --rm --network none --pull never "$image" /bin/bash -euc 'dpkg-query -W -f=\'\''${binary:Package}=${Version}\\n\'\'' | LC_ALL=C sort | sha256sum' | cut -d ' ' -f 1)"
  [[ "$actual" == "$closure" ]] || { echo '::error::Published toolchain package closure mismatch'; exit 1; }
  {
    echo "HEX_CI_TOOLCHAIN_IMAGE=$image"
    echo "HEX_CI_TOOLCHAIN_DIGEST=${image##*@}"
    echo 'HEX_CI_TOOLCHAIN_PROVIDER=image'
  } >> "$GITHUB_ENV"
  echo "Verified toolchain $image from main run $id attempt $attempt"
  exit 0
done < "$tmp/ids"
fallback 'no successful compatible main publication'
