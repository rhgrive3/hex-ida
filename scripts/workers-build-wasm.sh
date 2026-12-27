#!/bin/sh
# Workers Builds runs on Ubuntu 24.04 x86_64 without a system LLVM SDK.
# Extract only the CI toolchain into this build's scratch directory, without
# installing system packages or executing package-maintainer scripts.
set -eu
cd "$(dirname "$0")/.."
root=$PWD
sdk=$(mktemp -d "$root/.tmp-workers-XXXXXXXX")
trap 'rm -rf -- "$sdk"' EXIT

while read -r digest package; do
  curl --fail --silent --show-error --retry 3 --connect-timeout 15 --max-time 120 \
    "https://archive.ubuntu.com/ubuntu/pool/$package" -o "$sdk/package.deb"
  echo "$digest  $sdk/package.deb" | sha256sum --check --status
  dpkg-deb --extract "$sdk/package.deb" "$sdk"
done <<'PACKAGES'
628b16701014ef7ad648380b20ea74b90dd543857f933b3e34d2fc042783de25 universe/l/llvm-toolchain-18/clang-18_18.1.3-1ubuntu1_amd64.deb
d41631bb752815a8196261d1030c096591c59678c8adfbf2e6a740a691b49e80 universe/l/llvm-toolchain-18/libclang-common-18-dev_18.1.3-1ubuntu1_amd64.deb
e91eda104813ee0468d145d010a4a4e142401f3f17f9a65596c66d416298d018 main/l/llvm-toolchain-18/libclang-cpp18_18.1.3-1ubuntu1_amd64.deb
af6197096ce3b89aab86de59f01c1b5feb008b2ae1514a03906c0664edb8b0b1 main/l/llvm-toolchain-18/libllvm18_18.1.3-1ubuntu1_amd64.deb
c574594d714bf445f4c2323fa99374c05b79be09a3899edbf9d4b7265c9ccc57 universe/l/llvm-toolchain-18/lld-18_18.1.3-1ubuntu1_amd64.deb
ef81caebd1cc28028cc5a3054cdebf500c3c1c6243438d224dd8c1614ff90644 universe/b/binaryen/binaryen_108-1_amd64.deb
3afbc8ddf835049dd4d88275b9d13680e4c4cdd59e191cbd63424152cc08e00e main/libe/libedit/libedit2_3.1-20230828-1build1_amd64.deb
637e6a7744de08cd331a41f4efd0d24e6ea9064843dea9d1c6ca87bdb5f038a2 main/libf/libffi/libffi8_3.4.6-1build1_amd64.deb
f3857b0863ac5cfd4263e9bf6cfb1d4be88d5321e4070d5bc2b62b0949e6c86f main/libb/libbsd/libbsd0_0.12.1-1build1.1_amd64.deb
e5ba01d3c41f256aaf57ec59aa0554857162e3e7f97cdfbff1ed2c0e8d720ee7 main/libm/libmd/libmd0_1.1.0-2build1.1_amd64.deb
PACKAGES

# REG-WORKERS-MAIN: never dirty the source checkout. Even the generated
# loader and release state would invalidate the deployment commit guard.
mkdir "$sdk/source"
git archive --format=tar --output="$sdk/source.tar" HEAD
tar -xf "$sdk/source.tar" -C "$sdk/source"
cd "$sdk/source"
ln -s "$root/node_modules" node_modules

export PATH="$sdk/usr/lib/llvm-18/bin:$sdk/usr/bin:$PATH"
export LD_LIBRARY_PATH="$sdk/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export HEX_WASM_EXPECT_CLANG_VERSION='Ubuntu clang version 18.1.3 (1ubuntu1)'
export HEX_WASM_EXPECT_WASM_LD_VERSION='Ubuntu LLD 18.1.3'
export HEX_WASM_EXPECT_WASM_OPT_VERSION='wasm-opt version 108'
# Inventory mode removes stale outputs first, then verifies the WASM and
# wrappers were produced by this invocation. Never publish a stale bundle.
HEX_CI_WASM_INVENTORY="$sdk/outputs.json" "$1" scripts/build-wasm.mjs
test -s "$sdk/outputs.json"
"$1" --test tests/wasm-phase1-bridge-parity.test.mjs

# Invoke the library entry point once, without recursively running the
# Workers CLI hook. The caller holds the normal publication/rollback locks.
"$1" --input-type=module -e 'import { buildUserscript } from "./scripts/build-userscript.mjs"; await buildUserscript()'
# Verify the freshly generated template and release together before moving
# only the deployment outputs back to the checkout.
"$1" tests/auth/build-acceptance.mjs
mv dist .runtime-build "$root/"
mv js/userscript/deployment-identity.generated.js "$root/js/userscript/"
test -s "$root/dist/userscript/hex.user.template.js"
test -s "$root/.runtime-build/runtime-secrets.js"
test -s "$root/js/userscript/deployment-identity.generated.js"
