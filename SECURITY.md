# Security Architecture & Threat Model

This document describes the technical threat model, data locality guarantees, and sandbox boundaries of Hex-IDA when parsing and analyzing untrusted binaries in a browser or WebAssembly runtime.

## 1. Threat Model: Untrusted Binary Analysis

Hex-IDA parses hostile or malformed inputs—including Mach-O (single-arch, universal/fat, dyld shared cache slices), ELF, PE, raw binaries, DWARF/metadata blobs, C headers, and ZIP archives—directly on the client.

Primary adversary goals considered in scope:
- **DOM / XSS injection via binary strings and symbols**: Crafted symbol names, C++ demangled templates (`<`, `>`, `&`, quotes), Objective-C selectors, Swift mangled names, section names, or string literals attempting to execute script in the host origin when rendered in disassembly, decompiler, class tree, xref, or popover views.
- **Memory corruption & out-of-bounds access in native parsing/decompilation**: Truncated headers, integer overflows in segment/section/relocation counts, malformed instruction streams, or deeply nested CFG/AST structures targeting the C++20 WebAssembly engine (`wasm/hex_engine.wasm`).
- **Resource exhaustion (DoS / OOM / archive bombs)**: Mega-functions, adversarial CFG/decompiler expressions, oversized metadata tables, or ZIP bomb / path-traversal archives designed to exhaust browser heap or freeze the UI thread.
- **Unauthorized network exfiltration or local persistence leakage**: Unintended transmission of analyzed binaries off-device, or residual binary/session data remaining in browser storage on shared or sensitive workstations.

Out of scope:
- Browser engine zero-days (V8 / SpiderMonkey / JavaScriptCore JIT or WASM runtime bugs).
- Compromised OS, malicious browser extensions, or user-configured third-party AI endpoints when the user explicitly opts into remote AI queries.

## 2. Local-Only Processing & Ephemeral Mode

- **Client-side execution**: Binary parsing, disassembly, CFG/IR construction, decompilation, symbolic/pattern analysis, and search execute locally in the browser (JS + `wasm/hex_engine.wasm`). Loaded binary bytes are not uploaded to a backend for analysis.
- **Default local resume cache**: By default, `js/app.js` caches the last opened binary and session metadata (e.g., symbols) in browser IndexedDB (`analysisResume.saveLastFile`, `updateLastFileMeta`, `persistAnalysisSession`) so sessions can resume after reload.
- **Ephemeral mode (`?ephemeral=1` or `?noLocalSave=1`)**: Setting either query parameter causes `_isEphemeralMode()` in `js/app.js` to return `true`, disabling IndexedDB binary caching (`saveLastFile`), file metadata updates (`updateLastFileMeta`), and session symbol persistence (`persistAnalysisSession`). All binary bytes and analysis state remain strictly in volatile memory and are discarded when the tab closes.

## 3. Sandbox & Isolation Boundaries

### 3.1 WebAssembly Engine (`wasm/hex_engine.wasm`)
- **Zero external imports**: `wasm/hex_engine.wasm` is compiled as freestanding C++20 with **0** `WebAssembly.Module.imports` (`WebAssembly.instantiate(mod, {})` in `js/core/hex-engine-wasm.js`). It has no access to the DOM, network (`fetch`/`XHR`), filesystem, timers, `eval`, or JS host functions.
- **Linear memory & bounded arenas**: Binary input bytes and intermediate structures live inside WASM linear memory with explicit bounds checks, arena OOM guards, and work/line budgets (e.g., mega-line bailouts and decompiler step budgets) to fail closed instead of trapping or hanging unboundedly.

### 3.2 Strict Content Security Policy (`index.html`)
`index.html` enforces a restrictive CSP meta policy:
- `default-src 'self'`
- `script-src 'self' 'wasm-unsafe-eval' blob: 'sha256-...'` — disallows `'unsafe-eval'` and arbitrary inline scripts; permits only self-hosted scripts, WebAssembly compilation (`'wasm-unsafe-eval'`), worker blobs, and the hashed bootstrap script.
- `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-src 'self'`
- `worker-src 'self' blob:` — restricts Worker creation to same-origin or blob scripts.

### 3.3 Web Worker Isolation
Heavy or untrusted workloads—including binary/metadata parsing (`parseMetadataFileInWorker`), dyld runtime navigation (`js/ui/dyld-runtime-worker.js`), diffing (`runDiffInWorker`), pinpoint analysis (`js/ui/pinpoint-runtime.js`), symbolic solving (`js/symbolic/solver/worker-backend.js`), and x86_64 decoder revalidation—run inside dedicated Web Workers, isolating computation from the main UI thread and allowing abort/termination via `AbortSignal` / `worker.terminate()`.

### 3.4 Zero-Eval & No-Unsafe-HTML Policy
- **Zero dynamic code evaluation**: No `eval(...)` or `new Function(...)` calls exist anywhere under `js/` (all `new Function*` identifiers in `js/` are static class constructors such as `FunctionSandbox`, `FunctionMatchIndex`, `FunctionSummaryCache`, and `FunctionLoader`).
- **Safe DOM construction**: All application UI rendering—including disassembly, decompiler output, class trees, popovers, panels, and AI answers—uses `document.createElement` / `document.createElementNS` and `textContent` / `setAttribute`. `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `createContextualFragment`, `DOMParser`, and inline `on*` attribute setters are disallowed in UI modules and verified by automated Gate-E sink checks (`tools/validation/public-benchmark/gate-e-scorecard.mjs`, `tests/v6-track10-ui-gate-e.test.mjs`).
- **Userscript isolation**: In userscript embeds (`js/userscript/entry.js`), the default `SANDBOX_MODE` isolates the UI inside a CSP-nonce-protected `srcdoc` iframe with MessagePort RPC. The only remaining `innerHTML` assignment in `js/` is the legacy fallback mount (`js/userscript/entry.js:180`, `host.innerHTML = PROTECTED_HOST.html`), which injects only the build-time static `index.html` body template and never interpolates runtime or binary data.
