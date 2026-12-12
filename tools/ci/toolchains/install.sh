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
# Docker's CLI flattens the RUN exit status. Emit a stage-specific marker
# only when the currently failed APT operation returns its typed code.
snapshot_stage() {
  local rc=0
  "$@" || rc=$?
  if (( rc == 75 )); then echo 'HEX_SNAPSHOT_RETRYABLE' >&2; fi
  return "$rc"
}
snapshot_stage configure_snapshot "$snapshot" /tmp/hex-apt-ca.pem
snapshot_stage install_snapshot_packages "$snapshot" /var/cache/apt/archives "${packages[@]}"
installed_inventory > /hex-toolchain-packages.lock
printf '%s  %s\n' "$closure" /hex-toolchain-packages.lock | sha256sum -c -
ln -sf /usr/bin/clang-18 /usr/local/bin/clang
ln -sf /usr/bin/clang++-18 /usr/local/bin/clang++
ln -sf /usr/bin/ld.lld-18 /usr/local/bin/ld.lld
ln -sf /usr/lib/llvm-18/bin/wasm-ld /usr/local/bin/wasm-ld
ln -sf /usr/bin/llvm-objdump-18 /usr/local/bin/llvm-objdump
ln -sf /usr/bin/llvm-mc-18 /usr/local/bin/llvm-mc
ln -sf /usr/bin/llvm-objcopy-18 /usr/local/bin/llvm-objcopy
for tool in clang-18 clang++-18 ld.lld-18 llvm-objdump-18 llvm-mc-18 llvm-objcopy-18 wasm-opt qemu-aarch64 aarch64-linux-gnu-gcc ccache ninja git ar; do
  command -v "$tool" >/dev/null
  "$tool" --version >/dev/null
done
version="$(clang-18 --version)"
grep -Eq 'clang version 18[.]' <<< "$version"
for runtime in libclang_rt.asan-x86_64.a libclang_rt.asan_cxx-x86_64.a; do
  runtime_path="$(clang++-18 --print-file-name="$runtime")"
  [[ "$runtime_path" = /* && -s "$runtime_path" ]]
done
rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/*
