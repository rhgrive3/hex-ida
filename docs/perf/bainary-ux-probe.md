# bainary-ux-probe (Lane L0 Measurement Harness)

Playwright-based headless Chromium probe for quantitatively measuring I/O, search, string scanning, xrefs stability, omnibox consistency, pinpoint ranking, evidence/overview consistency, count consistency, and decompiler fallback behavior without modifying product code.

## Usage

```sh
node tests/perf/bainary-ux-probe.mjs \
  --binary=/tmp/bainary-test/bainary-test \
  --scenario=load-io,functions-search,strings-scan,xrefs-stress,omnibox-matrix,pinpoint,evidence,counts,decompile-sample \
  --out=/tmp/probe-out \
  [--seed=1] \
  [--duration-ms=12000] \
  [--timeout-ms=600000]
```

### Options

- `--binary=<path>`: Target binary file to upload into `#file-input`.
- `--scenario=<list|all>`: Comma-separated scenario names or `all` (default: `all`).
- `--out=<dir>`: Output directory for `probe.json` and `probe-summary.md`.
- `--seed=<int>`: Seed for runtime target selection (default: `1`).
- `--duration-ms=<int>`: Observation window in ms for `load-io` (default: `12000`).
- `--timeout-ms=<int>`: Per-scenario timeout in ms (default: `600000`).

### Environment

- `CHROMIUM_PATH`: Optional path to Chromium executable. Falls back to `/usr/bin/chromium` if present, otherwise Playwright's bundled Chromium.

## Output Files

- `<out>/probe.json`: Structured JSON with `meta` and `scenarios.<name>`. If a scenario fails, `scenarios.<name>.error` records the error and remaining scenarios continue.
- `<out>/probe-summary.md`: Human-readable Markdown summary table and key breakdowns.

## Scenarios & Output Keys

1. **`load-io`**
   - `abortListenerAdds`: Total `addEventListener('abort', ...)` registrations during `--duration-ms`.
   - `abortListenerPeak`: Peak simultaneous active `'abort'` listeners.
   - `abortListenerTopStacks`: Top 10 caller frames from up to 200 sampled stacks (`[{ frame, count }]`).
   - `workerOps`: `Worker.prototype.postMessage` counts keyed by `t`/`op`/`type`.
   - `readAtCalls`: Count of `'readAt'` worker messages.
   - `heapPeakBytes`: Peak JS heap `usedSize` via CDP `Runtime.getHeapUsage`.
   - `objcReadyMs`: Milliseconds from file input until ObjC-derived function names appear in Explorer -> Functions (`null` if not observed within `--duration-ms`).

2. **`functions-search`**
   - `earlySearch`: `{ query, hits, ms, uiState }` immediately after file load.
   - `lateSearch`: `{ query, hits, ms }` after ObjC reflection settles.

3. **`strings-scan`**
   - `rounds`: `[{ scannedRegions, totalRegions, count }]` per scan/continue round (up to 20).
   - `finalCount`, `finalScanned`, `finalTotal`, `continueButtonEffective`, `heapPeakBytes`.

4. **`xrefs-stress`**
   - `trials`, `staleErrors`, `emptyResults`, `nonEmptyResults`, `medianMs` across 20 seeded strings.

5. **`omnibox-matrix`**
   - `cases`: `[{ kind, query, topItem, enter, go, consistent }]` for 6 dynamically constructed query types (`address`, `uniqueFunction`, `goalJa`, `goalEn`, `japaneseFreeText`, `externalSymbol`).
   - `inconsistentCount`, `zeroHitJapaneseCount`.

6. **`pinpoint`**
   - `goals`: `[{ goalId, ms, top10: [{ address, name, reasons }], duplicateAddresses, distinctFunctions, writeEvidenceCount, maxHop }]`.
   - `duplicateCategoryLabels`.

7. **`evidence`**
   - `opened`: `{ address }`.
   - `evidenceRows`, `pinpointReasonRows`, `overview: { classification, status }`, `contradictory`.

8. **`counts`**
   - `observations`: `[{ route, label, value }]` collected across routes.
   - `conflicts`: `[{ label, values }]`.
   - `unlabeledAmbiguous`.

9. **`decompile-sample`**
   - `sampled`, `fallbackCount`, `fallbackByReason`, `objcClassMethodFallbackCount`, `preludeVisibleByDefault`.
