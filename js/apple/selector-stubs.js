/* Modern Objective-C selector/message stub resolution. */

const MACHO_STUB_PREFIX_RE = /^(?:imp___(?:stubs|auth_stubs|objc_stubs|got|auth_got|la_symbol_ptr|nl_symbol_ptr)__|__imp_|j_|stub\.)/;

// #10201 (decompile-engine-field.test.mjs): a Super stub receives an
// objc_super pointer. Only the entry point, never the selector after $,
// determines which dispatcher to emit in C.
export function objcMessageCallee(name) {
  const entry = typeof name === 'string' ? name.trim().replace(MACHO_STUB_PREFIX_RE, '') : '';
  // #10201 (faithful-emitter-hygiene.test.mjs): _objc_msgSend_stret
  // retains its suffix in C output, even when the selector is just "size".
  return /^_?(objc_msgSend(?:Super2?)?(?:_stret(?=(?:_debug|_fixup)?(?:\$|$)))?)(?=\$|_|$)/.exec(entry)?.[1] || 'objc_msgSend';
}

function selectorFromSymbol(name) {
  let n = typeof name === 'string' ? name : '';
  if (MACHO_STUB_PREFIX_RE.test(n)) {
    n = n.replace(MACHO_STUB_PREFIX_RE, '');
  }
  let m = n.match(/^_?objc_msgSend(?:Super2?|Super)?(?:_stret|_fpret|_fp2ret)?(?:_debug|_fixup)?\$([^\s]+)$/);
  if (m) return m[1];
  m = n.match(/^_?objc_msgSend(?:_fixup)?_([^\s$]+)$/);
  if (m && m[1] && !/^(fixup|stub|stret|fpret|fp2ret|debug|noarg)(?:_(?:fixup|stub|debug))?$/.test(m[1])) return m[1];
  return null;
}

function selectorAddressKey(address) {
  if (typeof address === 'bigint') return address >= 0n ? address.toString() : null;
  if (typeof address === 'number') return Number.isSafeInteger(address) && address >= 0 ? address.toString() : null;
  if (typeof address !== 'string') return null;
  const text = address.trim();
  return /^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(text) ? BigInt(text).toString() : null;
}

function isCallableResolverHook(value) {
  if (typeof value !== 'function') return false;
  try { return !/^class(?:\s|\{)/.test(Function.prototype.toString.call(value)); }
  catch { return false; }
}

export function buildSelectorIndex({ selectorRefs = [], stubs = [], fixups = [] } = {}) {
  const byAddress = new Map();
  const bySelector = new Map();
  const add = (addr, selector, source, extra = {}) => {
    if (addr == null || typeof selector !== 'string' || !selector) return;
    const key = selectorAddressKey(addr);
    if (key == null) return;
    const entry = { addr, selector, source, ...extra };
    let at = byAddress.get(key); if (!at) { at = []; byAddress.set(key, at); }
    if (at.some((x) => x.selector === selector && x.source === source)) return;
    at.push(entry);
    let ss = bySelector.get(selector); if (!ss) { ss = []; bySelector.set(selector, ss); }
    ss.push(entry);
  };

  const selectorRefList = Array.isArray(selectorRefs) ? selectorRefs : [];
  const stubList = Array.isArray(stubs) ? stubs : [];
  const fixupList = Array.isArray(fixups) ? fixups : [];

  for (const r of selectorRefList) {
    if (!r || typeof r !== 'object') continue;
    add(r.addr ?? r.address, r.selector || r.sel || r.name, 'selector-ref', { raw: r });
  }
  for (const s of stubList) {
    if (!s || typeof s !== 'object') continue;
    const selector = s.selector || s.sel || selectorFromSymbol(s.name);
    add(s.addr ?? s.address, selector, 'message-stub', { target: s.target ?? null, raw: s });
  }
  for (const f of fixupList) {
    if (!f || typeof f !== 'object') continue;
    const selector = f.selector || f.sel || selectorFromSymbol(f.name);
    add(f.addr ?? f.address, selector, 'chained-fixup', { target: f.target ?? null, raw: f });
  }
  return { byAddress, bySelector, count: [...byAddress.values()].reduce((n, a) => n + a.length, 0) };
}

/**
 * Resolve a selector stub using every available source. A single candidate is
 * returned only when all evidence agrees; otherwise candidates remain explicit.
 */
export function resolveSelectorStub({ address, symbol = null, symbolFor = null, selectorIndex = null, selectorFor = null } = {}) {
  const candidates = [];
  const add = (selector, source, confidence) => {
    if (typeof selector !== 'string' || !selector) return;
    const old = candidates.find((c) => c.selector === selector);
    if (old) { old.confidence = Math.max(old.confidence, confidence); old.sources.push(source); }
    else candidates.push({ selector, confidence, sources: [source] });
  };
  const sym = symbol || (isCallableResolverHook(symbolFor) && address != null ? symbolFor(address) : null);
  add(selectorFromSymbol(sym), 'stub symbol', 0.99);
  const addressKey = selectorAddressKey(address);
  if (selectorIndex && addressKey != null) {
    for (const e of selectorIndex.byAddress.get(addressKey) || []) { if (!e || typeof e !== 'object') continue; add(e.selector, e.source, e.source === 'message-stub' ? 0.96 : 0.9); }
  }
  if (isCallableResolverHook(selectorFor) && address != null) add(selectorFor(address), 'selector resolver', 0.9);
  candidates.sort((a, b) => b.confidence - a.confidence || (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0));
  return {
    address: address ?? null,
    selector: candidates.length === 1 ? candidates[0].selector : null,
    candidates,
    ambiguous: candidates.length > 1,
    confidence: candidates[0]?.confidence || 0,
  };
}

export { selectorFromSymbol };
