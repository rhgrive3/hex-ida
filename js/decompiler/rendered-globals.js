// @ts-check
/*
 * Ledger of global identifiers a C renderer spelled under a symbol name.
 *
 * REG-NAMED-GLOBAL-STORAGE / REG-NAMED-GLOBAL-ADDRESS (found by using the app
 * on static ARM64 ELFs). An unnamed global is spelled `global_X` (its value) or
 * `&global_X` (its address), and the public C closure recognises both. Under a
 * symbol name both spellings collapse to a bare identifier, so the closure
 * could not tell the name from an undeclared temporary and declared it as an
 * uninitialised function local: `g_counter++` became a dead local write (the
 * IDA view then dropped it) and `((uint32_t *)garr)[i] = v` stored through
 * garbage. The renderer is the only authority that knows what the identifier
 * denotes, so every renderer records it here and the result publishes the
 * ledger in `result.ctx` (an internal field) for `closeFunctionOutput`.
 *
 * REG-GLOBAL-WINDOW-ALIAS: value spellings are recorded for unnamed
 * `global_X` too, so the closure knows the access width of a global that lies
 * inside another global's storage window (`garr[3]` read as `global_22018C`
 * while `garr` is stored through) and can alias it instead of inventing
 * separate storage.
 *
 * Regression: tests/reg-named-global-storage.test.mjs.
 */

function toAddress(value) {
  if (typeof value === 'bigint') return value;
  if (Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

/** Records `name` as the spelling of the global value stored at `address`. */
export function recordRenderedGlobalValue(ledger, name, address, size) {
  const addr = toAddress(address);
  if (!(ledger?.values instanceof Map) || !name || addr == null) return;
  const bytes = Number(size ?? 0);
  const prior = ledger.values.get(name);
  if (!prior) ledger.values.set(name, { address: addr, sizes: new Set(bytes > 0 ? [bytes] : []), conflict: false });
  else if (prior.address === addr) { if (bytes > 0) prior.sizes.add(bytes); }
  else prior.conflict = true;
}

/** Records `name` as the spelling of the address `address` (not its value). */
export function recordRenderedGlobalAddress(ledger, name, address) {
  const addr = toAddress(address);
  if (!(ledger?.addresses instanceof Map) || !name || addr == null) return;
  if (!ledger.addresses.has(name)) ledger.addresses.set(name, addr);
  else if (ledger.addresses.get(name) !== addr) ledger.addresses.set(name, null);
}

export function createRenderedGlobalLedger() {
  return { values: new Map(), addresses: new Map() };
}

/*
 * Frozen publication merged with an earlier renderer's publication (`prior`
 * is a previous `result.ctx`). Conflicting addresses for one name publish a
 * null address: the name still is not a local, but no declaration is invented.
 */
export function publishRenderedGlobals(ledger, prior = null) {
  const values = new Map();
  // `mixedSize`: a prior publication that already saw several widths (size null).
  const addValue = (name, address, sizes, conflict, mixedSize) => {
    const cur = values.get(name);
    if (!cur) { values.set(name, { address, sizes: new Set(sizes), conflict, mixedSize }); return; }
    if (cur.address !== address) cur.conflict = true;
    for (const s of sizes) cur.sizes.add(s);
    cur.conflict ||= conflict;
    cur.mixedSize ||= mixedSize;
  };
  for (const entry of prior?.renderedGlobals || []) {
    addValue(entry.name, entry.address, entry.size != null ? [entry.size] : [], entry.address == null, entry.size == null);
  }
  for (const [name, entry] of ledger?.values || []) addValue(name, entry.address, entry.sizes, entry.conflict, false);
  const addresses = new Map();
  const addAddress = (name, address) => {
    if (!addresses.has(name)) addresses.set(name, address);
    else if (addresses.get(name) !== address) addresses.set(name, null);
  };
  for (const entry of prior?.renderedGlobalAddresses || []) addAddress(entry.name, entry.address);
  for (const [name, address] of ledger?.addresses || []) addAddress(name, address);
  return {
    renderedGlobals: Object.freeze([...values].map(([name, entry]) => Object.freeze({
      name,
      address: entry.conflict ? null : entry.address,
      size: !entry.conflict && !entry.mixedSize && entry.sizes.size === 1 ? [...entry.sizes][0] : null,
    }))),
    renderedGlobalAddresses: Object.freeze([...addresses].map(([name, address]) => Object.freeze({ name, address }))),
  };
}
