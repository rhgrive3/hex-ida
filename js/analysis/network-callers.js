// @ts-check
import { isWasmEngineAvailable, recordFallback } from '../core/hex-engine-bridge.js';
import { encodeLexicon, selectorMaskBatch } from './auto-rank-text.js';

// Raw symbol spellings only. A rename, selector string or class containing
// "request" does not establish a call. Keep the same vocabulary in JS mode.
const apiNames = [
  /^_?(?:connect|send|sendto|sendmsg|recv|recvfrom|recvmsg|socket|getaddrinfo|curl_easy_perform|SSL_read|SSL_write)$/,
  /^_?objc_msgSend\$(?:dataTaskWithRequest|dataTaskWithURL|downloadTaskWithRequest|downloadTaskWithURL):(?:completionHandler:)?$/,
  /^_?objc_msgSend\$uploadTaskWithRequest:(?:fromData|fromFile):(?:completionHandler:)?$/,
];
const dictionary = encodeLexicon(apiNames.map((pattern, id) => [7, id, pattern]));

// REG-NETWORK-CALL (tests/wasm-auto-rank.test.mjs): _send lives outside
// __text. Constrain callers, not targets, to the selected region. Read
// ProgramIndex's proven edges only and keep a single witness per caller.
export function* networkCallers(symbols, program, lo, hi, automatic) {
  const names = symbols?.names;
  if (!names?.length || !symbols.addrs || !program?.callersOf) return;
  let masks = null;
  if (automatic || isWasmEngineAvailable()) {
    try {
      masks = selectorMaskBatch(dictionary, names, true);
    } catch (error) {
      // A pre-mode-20 engine can still serve a manual investigation.
      // Automatic analysis must propagate AUTO_WASM_REQUIRED.
      if (automatic || error?.code !== 'AUTO_WASM_REQUIRED') throw error;
      recordFallback('network-callers:manual-lexicon');
    }
  }
  const callers = new Set(), targets = new Set();
  for (let i = 0; i < names.length && targets.size < 128; ++i) {
    const name = names[i];
    if (!(masks ? masks[i] : apiNames.some(pattern => pattern.test(name)))) continue;
    const addr = symbols.addrs[i];
    if (addr == null || targets.has(addr)) continue;
    targets.add(addr);
    for (const edge of program.callersOf(addr, 256)) {
      const caller = edge.addr;
      if (caller == null || caller === addr || edge.site == null || callers.has(caller)) continue;
      if (lo != null && (caller < lo || caller >= hi)) continue;
      callers.add(caller);
      yield { caller, detail: { name, addr, site: edge.site } };
    }
  }
}
