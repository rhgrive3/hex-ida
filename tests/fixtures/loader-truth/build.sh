#!/bin/sh
# Rebuild the loader-truth fixtures (clang/lld/llvm 18, gcc 13).
# The committed .gz files are the evidence; the symbol table, DWARF and
# llvm-readobj/llvm-dwarfdump output of these files are the ground truth.
set -eu
cd "$(dirname "$0")"
OUT=${1:-.}
CXX="clang++-18 -std=c++17 -nostdinc -fno-ident -ffile-prefix-map=$PWD=."
so() { t=$1; n=$2; shift 2; $CXX --target=$t -fPIC -shared -nostdlib -fuse-ld=lld-18 -Wl,--build-id=none "$@" mini.cpp -o "$OUT/$n"; }
so aarch64-linux-android a64-bti.so -O2 -mbranch-protection=standard -Wl,-z,force-bti -Wl,-s
so aarch64_be-linux-gnu a64be.so -O2 -Wl,-s
so armv7a-linux-gnueabihf arm.so -O2 -Wl,-s
so i386-linux-gnu i386.so -O2 -Wl,-s
$CXX --target=i386-linux-gnu -fPIC -shared -nostdlib -fuse-ld=lld-18 -Wl,--build-id=none -O2 -fvisibility=hidden hook.cpp -Wl,-s -o "$OUT/i386-hook.so"
so x86_64-linux-gnu x64.so -O2 -Wl,-s
so x86_64-linux-gnu x64-ibt.so -O2 -fcf-protection=full -Wl,-s
so riscv64-linux-gnu rv64.so -O2 -march=rv64gc -mabi=lp64d -Wl,-s
# Debug information. -fdebug-types-section, -gz, split units and unlinked objects.
so aarch64-linux-gnu a64-dw5.so -O1 -g -gdwarf-5
so aarch64-linux-gnu a64-types-gz.so -O1 -g -gdwarf-4 -fdebug-types-section -gz
so armv7a-linux-gnueabihf arm-dw5.so -O1 -g -gdwarf-5
$CXX --target=aarch64-linux-gnu -fPIC -O1 -g -gdwarf-5 -c mini.cpp -o "$OUT/a64-dw5.o"
gcc-13 -ffile-prefix-map=$PWD=. -fno-ident -fPIC -O2 -g -gz -gdwarf-5 -c opt.c -o "$OUT/x64-gcc-gz.o"
$CXX --target=aarch64-linux-gnu -fPIC -O1 -g -c nodes.cpp -o "$OUT/nodes.o"
$CXX --target=i386-linux-gnu -O1 -g -gdwarf-5 -c mini.cpp -o "$OUT/i386-dw5.o"
$CXX --target=aarch64-linux-gnu -fPIC -O1 -g -c members.cpp -o "$OUT/members.o"
# One header, two compilers: clang writes the element count of an array, GCC the last index.
M=$(mktemp -d); clang-18 -ffile-prefix-map=$PWD=. -fno-ident --target=x86_64-linux-gnu -fPIC -O1 -g -gdwarf-5 -DFIRST -c arrays.c -o "$M/a.o"
gcc-13 -ffile-prefix-map=$PWD=. -fno-ident -fPIC -O1 -g -gdwarf-5 -c arrays.c -o "$M/b.o"
ld.lld-18 -shared --build-id=none "$M/a.o" "$M/b.o" -o "$OUT/arrays.so"; rm -r "$M"
# Unlinked objects: .eh_frame, constructor slots and thread variables still carry relocations.
for t in riscv64-linux-gnu i386-linux-gnu; do $CXX --target=$t -O2 -c ctor.cpp -o "$OUT/ctor-${t%%-*}.o"; done
for t in arm64-apple-macos11 x86_64-apple-macos11; do $CXX --target=$t -O2 -c ctor.cpp -o "$OUT/ctor-${t%%-*}.o"; done
g++-13 -fno-ident -fPIC -shared -nostdlib -O2 -s -Wl,--build-id=none abstract.cpp -o "$OUT/x64-gcc-abstract.so"
S=$(mktemp -d); (P=$PWD; cd "$S"
  for v in 4 5; do clang++-18 -std=c++17 -nostdinc -fno-ident -ffile-prefix-map=$P=. --target=aarch64-linux-gnu -fPIC -O1 -g -gdwarf-$v -gsplit-dwarf -c "$P/mini.cpp" -o split$v.o
    ld.lld-18 -shared --build-id split$v.o -o split$v.so; mv split$v.so split$v.dwo "$P/$OUT"; done)
$CXX --target=aarch64-linux-gnu -fPIC -shared -nostdlib -fuse-ld=lld-18 -Wl,--build-id -O1 -g mini.cpp -o "$S/full"
llvm-objcopy-18 --only-keep-debug "$S/full" "$OUT/full.debug"
llvm-objcopy-18 --strip-all "$S/full" "$OUT/full.stripped"
rm -r "$S"
LDM=$(mktemp -d); trap 'rm -rf "$LDM"' EXIT; ln -s "$(command -v ld64.lld-18 || command -v lld-18)" "$LDM/ld64.lld"
macho() { t=$1; a=$2; v=$3; n=$4; shift 4
  $CXX --target=$t -O2 -c mini.cpp -o "$LDM/m.o"
  # lld closes __unwind_info with a zero-length entry for a last function without unwind data.
  clang-18 --target=$t -O2 -fno-asynchronous-unwind-tables -fno-exceptions -c tail.c -o "$LDM/t.o"
  "$LDM/ld64.lld" -arch $a -platform_version macos $v $v -dylib -install_name @rpath/mini.dylib "$@" "$LDM/m.o" "$LDM/t.o" mini.tbd -o "$OUT/$n"; }
macho arm64-apple-macos13 arm64 13 m64.dylib -fixup_chains
macho x86_64-apple-macos10.13 x86_64 10.13 mx64.dylib -no_fixup_chains
clang++-18 --target=arm64-apple-macos11 -nostdinc -fno-ident -O2 -c abstract.cpp -o "$LDM/m.o"
"$LDM/ld64.lld" -arch arm64 -platform_version macos 11 11 -dylib -no_fixup_chains -install_name @rpath/a.dylib "$LDM/m.o" mini.tbd -undefined dynamic_lookup -o "$OUT/m64-abstract.dylib"
rm -rf "$LDM"/*.o
for f in "$OUT"/*.so "$OUT"/*.dylib "$OUT"/*.o "$OUT"/*.dwo "$OUT"/full.*; do case $f in *.gz) continue;; esac; [ -f "$f" ] && gzip -9nf "$f"; done
