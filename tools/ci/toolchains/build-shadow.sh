#!/usr/bin/env bash
# Reproducible snapshot-pinned toolchain image builder and offline smoke tester.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
out="$(realpath "$1")"
snapshot="$2"
tag="${3:-hex-ci-toolchain-shadow}"
[[ "$snapshot" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
[[ -d "$out" ]]
[[ -s /etc/ssl/certs/ca-certificates.crt ]]
docker pull --platform linux/amd64 ubuntu:24.04
base="$(docker image inspect --format '{{index .RepoDigests 0}}' ubuntu:24.04)"
[[ "$base" =~ ^(ubuntu|docker.io/library/ubuntu)@sha256:[a-f0-9]{64}$ ]]
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT
mkdir -p "$context/tools/ci/toolchains"
cp "$root/tools/ci/toolchains/"{Dockerfile,install.sh,snapshot-apt.sh,resolve-lock.sh} "$context/tools/ci/toolchains/"
cp /etc/ssl/certs/ca-certificates.crt "$context/tools/ci/toolchains/apt-ca.pem"
ca="$(sha256sum "$context/tools/ci/toolchains/apt-ca.pem" | cut -d' ' -f1)"
docker run --rm --platform linux/amd64 --pull never \
  -v "$context/tools/ci/toolchains:/hex-scripts:ro" \
  -v "$context/tools/ci/toolchains/apt-ca.pem:/tmp/hex-apt-ca.pem:ro" \
  -v "$out:/out" "$base" /bin/bash /hex-scripts/resolve-lock.sh "$snapshot"
lock="$(cat "$out/package-lock.txt")"
closure="$(cat "$out/package-closure.sha256")"
[[ "$closure" =~ ^[a-f0-9]{64}$ ]]
build_log="$context/build.log"
if ! docker build --progress=plain --platform linux/amd64 --pull=false \
  --build-arg "BASE_IMAGE=$base" --build-arg "APT_SNAPSHOT=$snapshot" \
  --build-arg "PACKAGE_LOCK=$lock" --build-arg "PACKAGE_CLOSURE_SHA256=$closure" \
  --build-arg "APT_CA_SHA256=$ca" \
  -f "$context/tools/ci/toolchains/Dockerfile" -t "$tag" "$context" 2>&1 | tee "$build_log"; then
  if grep -Eq '^(#[0-9]+ [0-9.]+ )?HEX_SNAPSHOT_RETRYABLE "$tag" /bin/bash -euc '
  printf "int main(void){return 0;}\n" > /tmp/native.cpp
  clang++-18 -std=c++20 /tmp/native.cpp -o /tmp/native
  /tmp/native
  clang++-18 -std=c++20 -fsanitize=address,undefined /tmp/native.cpp -o /tmp/native-san
  ASAN_OPTIONS=detect_leaks=0 /tmp/native-san
  printf "int main(void){return 0;}\n" > /tmp/arm.c
  aarch64-linux-gnu-gcc -static /tmp/arm.c -o /tmp/arm
  qemu-aarch64 /tmp/arm
  printf "int f(void){return 42;}\n" > /tmp/wasm.c
  clang-18 --target=wasm32 -nostdlib -Wl,--no-entry -Wl,--export=f /tmp/wasm.c -o /tmp/test.wasm
  wasm-opt -O3 /tmp/test.wasm -o /tmp/test.opt.wasm
  test -s /tmp/test.opt.wasm
  ar --version >/dev/null
  ccache --version >/dev/null
  sha256sum /hex-toolchain-packages.lock
'
image="$(docker image inspect --format '{{.Id}}' "$tag")"
printf 'base=%s\nsnapshot=%s\npackageClosure=%s\ncaDigest=%s\nimageId=%s\n' "$base" "$snapshot" "$closure" "$ca" "$image" > "$out/image-lock.txt"
cp "$context/tools/ci/toolchains/apt-ca.pem" "$out/apt-ca.pem"
cat "$out/image-lock.txt"
 "$build_log"; then exit 75; fi
  exit 1
fi
docker run --rm --network none "$tag" /bin/bash -euc '
  printf "int main(void){return 0;}\n" > /tmp/native.cpp
  clang++-18 -std=c++20 /tmp/native.cpp -o /tmp/native
  /tmp/native
  clang++-18 -std=c++20 -fsanitize=address,undefined /tmp/native.cpp -o /tmp/native-san
  ASAN_OPTIONS=detect_leaks=0 /tmp/native-san
  printf "int main(void){return 0;}\n" > /tmp/arm.c
  aarch64-linux-gnu-gcc -static /tmp/arm.c -o /tmp/arm
  qemu-aarch64 /tmp/arm
  printf "int f(void){return 42;}\n" > /tmp/wasm.c
  clang-18 --target=wasm32 -nostdlib -Wl,--no-entry -Wl,--export=f /tmp/wasm.c -o /tmp/test.wasm
  wasm-opt -O3 /tmp/test.wasm -o /tmp/test.opt.wasm
  test -s /tmp/test.opt.wasm
  ar --version >/dev/null
  ccache --version >/dev/null
  sha256sum /hex-toolchain-packages.lock
'
image="$(docker image inspect --format '{{.Id}}' "$tag")"
printf 'base=%s\nsnapshot=%s\npackageClosure=%s\ncaDigest=%s\nimageId=%s\n' "$base" "$snapshot" "$closure" "$ca" "$image" > "$out/image-lock.txt"
cp "$context/tools/ci/toolchains/apt-ca.pem" "$out/apt-ca.pem"
cat "$out/image-lock.txt"
