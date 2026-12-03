# bainary UX Probe Summary

- **Timestamp**: 2026-12-02T15:57:20.281Z
- **Git SHA**: 4c50d85
- **Binary**: `/tmp/bainary-test/bainary-test` (44.3 MB (46,402,912 B))
- **Seed**: 1
- **Duration (load-io)**: 12000 ms

## Scenario Overview

| Scenario | Status | Key Metrics |
|---|---|---|
| `load-io` | OK | abortAdds=68,271, abortPeak=6, readAt=68,258, heapPeak=109.3 MB (114,616,668 B), objcReadyMs=null |
| `functions-search` | OK | early=(0 hits, 30,776 ms, zero-hits), late=(20 hits, 2,288 ms) |
| `strings-scan` | OK | rounds=1, final=20 (2/15), effective=false, heapPeak=64.0 MB (67,067,624 B) |
| `xrefs-stress` | OK | trials=20, staleErrors=0, empty=20, nonEmpty=0, medianMs=20 |
| `omnibox-matrix` | OK | cases=6, inconsistent=3, zeroHitJa=0 |
| `pinpoint` | OK | goals=19, dupAddrs=0, dupCatLabels=0, writeEvidence=0, maxHop=0 |
| `evidence` | OK | addr=0x1005b0554, evidenceRows=0, pinpointRows=0, contradictory=false |
| `counts` | OK | observations=22, conflicts=1, unlabeledAmbiguous=2 |
| `decompile-sample` | OK | sampled=200, fallback=200, objcClassFallback=0, preludeVisible=0 |

## load-io Details

Top `abort` listener stacks:
- `183` × `read (http://hex.test:33319/js/app.js:3576:35)`
- `5` × `read (http://hex.test:33319/js/app.js:3705:29)`
- `3` × `http://hex.test:33319/js/cache/artifact-orchestration.js:1170:12`
- `1` × `CodeViewer.attachScrubber (http://hex.test:33319/js/viewer.js:1043:39)`
- `1` × `http://hex.test:33319/js/analysis/shared-binary-identity.js:63:13`
- `1` × `#loadCapabilities (http://hex.test:33319/js/ai/provider/index.js:184:42)`
- `1` × `http://hex.test:33319/js/analysis/binary-identity-digest.js:46:30`
- `1` × `#request (http://hex.test:33319/js/core/scheduler/analysis-scheduler.js:287:23)`
- `1` × `http://hex.test:33319/js/core/scheduler/analysis-scheduler.js:364:53`
- `1` × `IndexedDbArtifactBackend.putAtomic (http://hex.test:33319/js/core/artifacts/backends.js:314:24)`

Worker ops:
- `open`: 2
- `cancel`: 2
- `probe`: 1
- `hash`: 1
- `chunk`: 2
- `sha256`: 1
- `analyze`: 2
- `readAt`: 68,258
- `resolvePointer`: 9,995

## omnibox-matrix Details

| Kind | Query | Top Item | Enter | Go | Consistent |
|---|---|---|---|---|---|
| `address` | `0x1000f056c` | sub_1000F056C () | /code/4295951724 [code] | /code/4295951724 [code] | true |
| `uniqueFunction` | `sub_10015f358` | sub_10015F358 () | /code/4296405848 [code] | /function/4296405848/pseudocode [function] | false |
| `goalJa` | `アイテム・所持品` | none | /investigate [sheet:Items] | /investigate [sheet:Items] | true |
| `goalEn` | `Server communication` | Auto-investigate "Server communication" () | /investigate [sheet:Server communication] | /explorer/functions?q=Server%20communication [explorer] | false |
| `japaneseFreeText` | `このプログラムの初期設定と通信処理を確認したい` | none | /investigate [sheet:Server communication] | /investigate [sheet:Server communication] | true |
| `externalSymbol` | `Foundation.URLResourceValues.fileSize   [getter]` | Auto-investigate "Foundation.URLResourceValues.fileSize   [getter]" () | /investigate [sheet:Foundation.URLResourceValues.fileSize   [getter]] | /explorer/functions?q=Foundation.URLResourceValues.fileSize%20%20%20%5Bgetter%5D [explorer] | false |

## counts Conflicts

- **セクションサイズ**: 28030100 bytes vs 21216 bytes vs 622016 bytes vs 864 bytes vs 553040 bytes vs 77897 bytes vs 917103 bytes vs 135068 bytes vs 2291270 bytes vs 760804 bytes vs 1793365 bytes vs 138884 bytes vs 83292 bytes vs 114148 bytes vs 7300 bytes vs 85303 bytes vs 16888 bytes vs 3280 bytes vs 26080 bytes vs 1100 bytes

## decompile-sample Fallback Reasons

- `unknown-call-arguments`: 33
- `Fallback decompiler`: 160
- `function-end-unproven`: 7
