#!/usr/bin/env bash
# Full history required. Tests host-side decoder metadata only.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
flags=(-std=c++20 -O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined
       -fno-sanitize-recover=undefined -no-pie -Icpp/include -Icpp/src -Icpp/src/targets)
run() {
  local mode="$1" rev="$2" rv=cpp/src/targets/riscv64_decode.cpp x=cpp/src/targets/x86_64_decode.cpp
  if [[ "$mode" != live ]]; then
    git show "$rev:$x" >"$tmp/x.cpp"; x="$tmp/x.cpp"
    if [[ "$mode" == b4* ]]; then git show "$rev:$rv" >"$tmp/rv.cpp"; rv="$tmp/rv.cpp"; fi
  fi
  echo "$mode $rev"
  "${CXX:-g++}" "${flags[@]}" "$rv" "$x" docs/audit/repro-pr-9993-row99-101-decode.cpp -o "$tmp/check"
  "$tmp/check" "$mode"
}
run b4base fd1781379
run b4src 72ed8f6a483e
run b8base 7fd4d3082
run b8src bdb70d2b81c6
run live HEAD
