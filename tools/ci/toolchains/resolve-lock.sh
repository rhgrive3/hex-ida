#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/snapshot-apt.sh"
snapshot_stage() {
  local rc=0
  "$@" || rc=$?
  if (( rc == 75 )); then echo 'HEX_SNAPSHOT_RETRYABLE' >&2; fi
  return "$rc"
}
snapshot_stage configure_snapshot "$1" /tmp/hex-apt-ca.pem
names=(clang-18 libclang-rt-18-dev lld-18 llvm-18 binaryen qemu-user gcc-aarch64-linux-gnu libc6-dev-arm64-cross ccache ninja-build git build-essential ca-certificates)
packages=()
for name in "${names[@]}"; do
  version="$(apt-cache policy "$name" | awk '/Candidate:/ {print $2;exit}')"
  [[ "$version" =~ ^[A-Za-z0-9.+:~_-]+$ && "$version" != '(none)' ]]
  packages+=("$name=$version")
done
snapshot_stage install_snapshot_packages "$1" /var/cache/apt/archives "${packages[@]}"
printf '%s ' "${packages[@]}" > /out/package-lock.txt
printf '\n' >> /out/package-lock.txt
installed_inventory > /out/packages.lock
sha256sum /out/packages.lock | cut -d' ' -f1 > /out/package-closure.sha256
