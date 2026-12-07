#!/usr/bin/env bash
set -euo pipefail
snapshot="$1"
lock="$2"
closure="$3"
[[ "$closure" =~ ^[a-f0-9]{64}$ ]]
read -r -a packages <<< "$lock"
(( ${#packages[@]} > 0 ))
for package in "${packages[@]}"; do
  [[ "$package" =~ ^[a-z0-9][a-z0-9+.-]*=[A-Za-z0-9.+:~_-]+$ ]]
done
source "$(dirname "$0")/snapshot-apt.sh"
configure_snapshot "$snapshot" /tmp/hex-apt-ca.pem
apt-get "${APT_OPTS[@]}" install -y --no-install-recommends "${packages[@]}"
installed_inventory > /hex-toolchain-packages.lock
printf '%s  %s\n' "$closure" /hex-toolchain-packages.lock | sha256sum -c -
for tool in clang-18 clang++-18 ld.lld-18 llvm-objdump-18 llvm-mc-18 llvm-objcopy-18 wasm-opt qemu-aarch64 aarch64-linux-gnu-gcc ccache ninja git; do
  command -v "$tool" >/dev/null
  "$tool" --version >/dev/null
done
version="$(clang-18 --version)"
grep -Eq 'clang version 18[.]' <<< "$version"
rm -rf /var/lib/apt/lists/*
