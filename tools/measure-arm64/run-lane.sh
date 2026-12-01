#!/usr/bin/env bash
# One measurement lane. Inputs in $FX (fixtures), results in $OUT. Usage: run-lane.sh <lane>
set -uo pipefail
lane=$1; M=tools/measure-arm64; mkdir -p "$OUT"
sel=$(printf "%s" "${COMMIT_MSG:-}" | grep -o "\[lanes:[^]]*\]" || true)
if [ -n "$sel" ] && ! printf "%s" "$sel" | grep -q "$lane"; then echo "lane $lane not selected"; exit 0; fi
NODE="node --max-old-space-size=12288"
timed() { local tag=$1; shift; /usr/bin/time -v -o "$OUT/$tag.time" timeout 5400 "$@" > "$OUT/$tag.log" 2>&1; echo "$tag exit=$?" | tee -a "$OUT/exits.txt"; tail -c 1500 "$OUT/$tag.log"; grep -E 'Maximum resident|Elapsed' "$OUT/$tag.time" || true; }
names() { local tag=$1 full=$2 strip=$3 tsv=${4:-}; python3 -I $M/truth.py "$full" "$OUT/$tag.truth.json" $tsv;
  timed "$tag.names-full" $NODE $M/m-names.mjs "$full" "$OUT/$tag.truth.json" "$OUT/$tag.names-full.json";
  timed "$tag.names-stripped" $NODE $M/m-names.mjs "$strip" "$OUT/$tag.truth.json" "$OUT/$tag.names-stripped.json"; }
case "$lane" in
  names-glibc-static) names glibc "$FX/linux/glibc_static" "$FX/linux/glibc_static.stripped" ;;
  names-codefuse-stripped) for b in "$FX"/linux/codefuse/*.bin; do n=$(basename "$b" .bin); names "cf-$n" "$b" "$FX/linux/codefuse/$n.stripped"; done ;;
  names-objc) names objc "$FX/apple/objc_arm64" "$FX/apple/objc_arm64.stripped";
    timed objc.apple-stripped $NODE $M/m-apple.mjs "$FX/apple/objc_arm64.stripped" "$OUT/objc.apple-stripped.json" 6 ;;
  names-arm64e-swift) names objce "$FX/apple/objc_arm64e" "$FX/apple/objc_arm64e.stripped";
    timed objce.apple-stripped $NODE $M/m-apple.mjs "$FX/apple/objc_arm64e.stripped" "$OUT/objce.apple-stripped.json" 3;
    names swift "$FX/apple/swift_arm64" "$FX/apple/swift_arm64.stripped" "$FX/apple/swift.tsv";
    timed swift.apple-stripped $NODE $M/m-apple.mjs "$FX/apple/swift_arm64.stripped" "$OUT/swift.apple-stripped.json" 6 ;;
  scale-zstd) timed zstd.scale $NODE $M/m-scale.mjs "$FX/linux/zstd.so" 200 "$OUT/zstd.scale.json";
    names zstd "$FX/linux/zstd.so" "$FX/linux/zstd.so.stripped" ;;
  scale-arrow) timed arrow.scale $NODE $M/m-scale.mjs "$FX/linux/libarrow.so" 200 "$OUT/arrow.scale.json" ;;
  scale-llvmlite) timed llvmlite.scale $NODE $M/m-scale.mjs "$FX/linux/libllvmlite.so" 200 "$OUT/llvmlite.scale.json" ;;
  scale-swift-frontend) timed swiftfe.scale $NODE $M/m-scale.mjs "$FX/apple/swift-frontend.arm64" 200 "$OUT/swiftfe.scale.json" ;;
  ui-zstd) timed zstd.ui node $M/m-ui.mjs "$FX/linux/zstd.so" "$OUT/zstd.ui.json" "$OUT/shots-zstd" ;;
  ui-objc) timed objc.ui node $M/m-ui.mjs "$FX/apple/objc_arm64.stripped" "$OUT/objc.ui.json" "$OUT/shots-objc";
    timed small.ui node $M/m-ui.mjs "$(ls "$FX"/linux/codefuse/*.bin | head -1)" "$OUT/small.ui.json" "$OUT/shots-small" ;;
  *) echo "unknown lane $lane"; exit 2 ;;
esac
exit 0
