# WO-5 Memory & Timing Baseline (`tools/perf/large-binary-memory.mjs`)

- Node.js: `v18.20.4`
- Measured with unified `RangeReader` (64 KiB pages, 64 MiB LRU cap)

## Summary

| Binary | Size (MiB) | SHA-256 (prefix) | First Screen (ms) | Peak RSS (MiB) | Peak Heap (MiB) | Peak ArrayBuf (MiB) | B1 Limit (MiB) | B1 | B2 (<10s) |
|---|---:|---|---:|---:|---:|---:|---:|---|---|
| battlecats | 26.85 | `567234909b2a` | 2392.6 | 240.94 | 130.72 | 17.88 | 282.85 | PASS | PASS |
| TsumTsum | 44.25 | `b722a2a9c516` | 1131.8 | 286.11 | 178.23 | 18.89 | 300.25 | PASS | PASS |
| YWP | 60.52 | `cd1c72a30ba2` | 753.6 | 450.78 | 330.74 | 15.2 | 316.52 | FAIL | PASS |
| synthetic-170MiB-macho | 170 | `088a5c5387c4` | 13.1 | 322.18 | 150.55 | 65.71 | 426 | PASS | PASS |

## Stage-by-Stage Breakdown

### battlecats (26.85 MiB, SHA-256 `567234909b2a33d62548257c4148290d9215d7edf414fa17c6b06fcf8c7cdf13`)

| Stage | Time (ms) | RSS (MiB) | Heap (MiB) | ArrayBuf (MiB) | External (MiB) | Details |
|---|---:|---:|---:|---:|---:|---|
| 0_pre_open | 0 | 94.94 | 25.21 | 5.88 | 7.45 |  |
| 1_openBinarySource | 2390.2 | 198.12 | 90.14 | 9.04 | 10.6 | functions=102852, symbols=3119, imports=3079, readerBytesReadMiB=2.44, readerCachedMiB=2.44 |
| 2_describeBinaryImage | 2.5 | 198.12 | 90.27 | 9.04 | 10.6 | regions=64 |
| 3_scanSourceStrings | 675.3 | 240.94 | 130.72 | 17.88 | 19.45 | strings=0, readerBytesReadMiB=9.1, readerCachedMiB=9.1 |

### TsumTsum (44.25 MiB, SHA-256 `b722a2a9c5162eb1a9972e8636ea94f00ba7cb5674c3352ab3247a2ec79431b8`)

| Stage | Time (ms) | RSS (MiB) | Heap (MiB) | ArrayBuf (MiB) | External (MiB) | Details |
|---|---:|---:|---:|---:|---:|---|
| 0_pre_open | 0 | 240.94 | 130.89 | 18.89 | 20.46 |  |
| 1_openBinarySource | 1131.2 | 286.11 | 178.15 | 3.78 | 11.74 | functions=153492, symbols=0, imports=0, readerBytesReadMiB=1.75, readerCachedMiB=1.75 |
| 2_describeBinaryImage | 0.6 | 286.11 | 178.23 | 3.78 | 11.74 | regions=67 |
| 3_scanSourceStrings | 412.5 | 237.76 | 109.23 | 11.81 | 13.37 | strings=0, readerBytesReadMiB=7.88, readerCachedMiB=7.88 |

### YWP (60.52 MiB, SHA-256 `cd1c72a30ba29f423a670f9e534c8865689ca09890769a95822869c162d240a6`)

| Stage | Time (ms) | RSS (MiB) | Heap (MiB) | ArrayBuf (MiB) | External (MiB) | Details |
|---|---:|---:|---:|---:|---:|---|
| 0_pre_open | 0 | 238.01 | 109.42 | 12.82 | 14.39 |  |
| 1_openBinarySource | 752.9 | 450.78 | 330.66 | 13.58 | 15.15 | functions=246931, symbols=2946, imports=2841, readerBytesReadMiB=0.88, readerCachedMiB=0.88 |
| 2_describeBinaryImage | 0.7 | 450.78 | 330.74 | 13.58 | 15.15 | regions=61 |
| 3_scanSourceStrings | 412.1 | 270.55 | 149.99 | 15.2 | 16.76 | strings=0, readerBytesReadMiB=11.63, readerCachedMiB=11.63 |

### synthetic-170MiB-macho (170 MiB, SHA-256 `088a5c5387c43b6c5be5bea4e1c9e7a5e0c989c90527e10e40f59980e058df65`)

| Stage | Time (ms) | RSS (MiB) | Heap (MiB) | ArrayBuf (MiB) | External (MiB) | Details |
|---|---:|---:|---:|---:|---:|---|
| 0_pre_open | 0 | 270.55 | 150.44 | 16.23 | 17.8 |  |
| 1_openBinarySource | 12.8 | 270.55 | 150.54 | 16.48 | 18.05 | functions=0, symbols=0, imports=0, readerBytesReadMiB=0.13, readerCachedMiB=0.13 |
| 2_describeBinaryImage | 0.2 | 270.55 | 150.55 | 16.48 | 18.05 | regions=3 |
| 3_scanSourceStrings | 153 | 322.18 | 148.87 | 65.71 | 67.27 | strings=0, readerBytesReadMiB=42.13, readerCachedMiB=42.13 |

## Prioritized Fix Order (Largest Memory Consumers First)

1. **Whole-file `file.arrayBuffer()` copies**: `js/app.js:1417` (ObjC resolver + 64 MiB silent/fallback cap), `js/app.js:3777`, `js/platform/worker.js:317` (SHA-256 whole-file buffer <= 64 MiB), `js/analysis/wasm-input-builder.js` (whole-slice read <= 32 MiB).
2. **ObjC stripped method resolver (`js/analysis/apple/objc-method-resolver.js`)**: currently requires full-file `Uint8Array`; migrate to `RangeReader` section-only prefetch and remove the 64 MiB file-size cap.
3. **Binary parsers & auxiliary scanners**: unify `js/binary/{macho,elf,dyld}*.js`, `js/scan-*.js`, `js/names.js`, `js/chained.js`, and `js/platform/worker.js` onto `RangeReader` with bounded LRU cache (64 MiB default / 32 MiB iPad).
4. **WASM ImageStore & `wasm-input-builder.js`**: stream/pack only required section slices and per-function code windows within 64 MiB hard cap with explicit reason codes.
5. **Size-limit reason-code audit (B4) & Fuzz/Safari gates (B5/B6/B7)**.
