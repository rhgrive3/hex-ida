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
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

/** Records `name` as the spelling of the global value stored at `address`. */
export function recordRenderedGlobalValue(ledger, name, address, size) {
  const addr = toAddress(address);
  if (!(ledger?.values instanceof Map) || !name || addr == null) return;
  const bytes = (typeof size === 'number' && Number.isSafeInteger(size) && size > 0) ? size : 0;
  const prior = ledger.values.get(name);
  if (!prior) ledger.values.set(name, { address: addr, addresses: new Set([addr]), sizes: new Set(bytes > 0 ? [bytes] : []), conflict: false });
  else if (prior.address === addr) { if (bytes > 0) prior.sizes.add(bytes); }
  else { prior.conflict = true; prior.addresses.add(addr); }
}

/** Records `name` as the spelling of the address `address` (not its value). */
export function recordRenderedGlobalAddress(ledger, name, address) {
  const addr = toAddress(address);
  if (!(ledger?.addresses instanceof Map) || !name || addr == null) return;
  if (!ledger.addresses.has(name)) {
    ledger.addresses.set(name, addr);
    return;
  }
  const prev = ledger.addresses.get(name);
  if (prev !== addr) {
    ledger.addresses.set(name, null);
    if (ledger.conflictAddresses instanceof Set) {
      if (prev != null) ledger.conflictAddresses.add(prev);
      ledger.conflictAddresses.add(addr);
    }
  }
}


export const C_STANDARD_MACRO_NAMES = new Set([
  'errno', 'EOF', 'stdin', 'stdout', 'stderr', 'NULL', 'NAN', 'INFINITY',
  'HUGE_VAL', 'HUGE_VALF', 'HUGE_VALL', 'defined', 'linux', 'unix',
]);

export function createRenderedGlobalLedger() {
  return { values: new Map(), addresses: new Map(), conflictAddresses: new Set() };
}

/*
 * Frozen publication merged with an earlier renderer's publication (`prior`
 * is a previous `result.ctx`). Conflicting addresses for one name publish a
 * null address. `mixedSize` is tracked explicitly so an unobserved size
 * (`size: null, mixedSize: false`) does not clobber a concrete size observed
 * by a later renderer.
 */
export function publishRenderedGlobals(ledger, prior = null) {
  const values = new Map();
  const addValue = (name, address, sizes, conflict, mixedSize) => {
    const cur = values.get(name);
    if (!cur) { values.set(name, { address, sizes: new Set(sizes), conflict, mixedSize }); return; }
    if (cur.address !== address) cur.conflict = true;
    for (const s of sizes) cur.sizes.add(s);
    cur.conflict ||= conflict;
    cur.mixedSize ||= mixedSize;
  };
  for (const entry of prior?.renderedGlobals || []) {
    const entryMixed = entry.mixedSize === true;
    addValue(entry.name, entry.address, entry.size != null ? [entry.size] : [], entry.address == null, entryMixed);
  }
  for (const [name, entry] of ledger?.values || []) {
    addValue(name, entry.address, entry.sizes, entry.conflict, entry.sizes.size > 1);
  }
  const addresses = new Map();
  const addAddress = (name, address) => {
    if (!addresses.has(name)) addresses.set(name, address);
    else if (addresses.get(name) !== address) addresses.set(name, null);
  };
  for (const entry of prior?.renderedGlobalAddresses || []) addAddress(entry.name, entry.address);
  for (const [name, address] of ledger?.addresses || []) addAddress(name, address);
  return {
    renderedGlobals: Object.freeze([...values].map(([name, entry]) => {
      const mixedSize = !entry.conflict && (entry.mixedSize || entry.sizes.size > 1);
      return Object.freeze({
        name,
        address: entry.conflict ? null : entry.address,
        size: !entry.conflict && !mixedSize && entry.sizes.size === 1 ? [...entry.sizes][0] : null,
        mixedSize,
      });
    })),
    renderedGlobalAddresses: Object.freeze([...addresses].map(([name, address]) => Object.freeze({ name, address }))),
  };
}

const POINTER_CALL_ARG_INDICES = {
  memset: [0],
  strlen: [0],
  free: [0],
  memcpy: [0, 1],
  memmove: [0, 1],
  memcmp: [0, 1],
  strcpy: [0, 1],
  strncpy: [0, 1],
  strcat: [0, 1],
  strncat: [0, 1],
  strcmp: [0, 1],
  strncmp: [0, 1],
  sprintf: [0, 1],
  snprintf: [0, 2],
  read: [1],
  write: [1],
  send: [1],
  recv: [1],
};
const POINTER_CALL_RE = /\b(memcpy|memmove|memset|memcmp|strcpy|strncpy|strcat|strncat|strcmp|strncmp|strlen|sprintf|snprintf|free|read|write|send|recv)\s*\(/g;

function hasPointerCallArg(cText, name, nameWordRe) {
  POINTER_CALL_RE.lastIndex = 0;
  let m;
  while ((m = POINTER_CALL_RE.exec(cText)) !== null) {
    const ptrIndices = POINTER_CALL_ARG_INDICES[m[1]];
    if (!ptrIndices) continue;
    const args = [];
    let depth = 1;
    let start = POINTER_CALL_RE.lastIndex;
    let inStr = null;
    for (let i = start; i < cText.length && depth > 0; i++) {
      const ch = cText[i];
      if (inStr) {
        if (ch === '\\') { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) args.push(cText.slice(start, i));
      } else if (ch === ',' && depth === 1) {
        args.push(cText.slice(start, i));
        start = i + 1;
      }
    }
    for (const idx of ptrIndices) {
      const arg = args[idx];
      if (!arg || !nameWordRe.test(arg)) continue;
      // Ignore dereferenced scalar loads like `*g_ptr` (only bare/cast/offset address uses).
      if (new RegExp(`\\*\\s*\\(?\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(arg)) continue;
      return true;
    }
  }
  return false;
}

export function isRenderedGlobalUsedAsAddress(cText, name) {
  if (typeof cText !== 'string' || !cText || typeof name !== 'string' || !name) return false;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Pointer/uintptr_t casts (including multi-word types like `const void *`, `unsigned int *`, `struct S *`),
  // array subscripting, or passing as a pointer argument to memory/string calls.
  const re = new RegExp(
    `\\(\\s*(?:u?intptr_t|(?:(?:const|volatile|restrict|unsigned|signed|struct|union|enum)\\s+)*[A-Za-z_][A-Za-z0-9_]*\\s*\\*+)\\s*\\)\\s*\\(?\\s*${esc}\\b` +
    `|\\b${esc}\\s*\\[`,
  );
  if (re.test(cText)) return true;
  if (hasPointerCallArg(cText, name, new RegExp(`\\b${esc}\\b`))) return true;
  // Bare `return name;` is only an address use when the function itself returns a pointer;
  // otherwise a scalar load folded from `adr` + `ldr` (`return garr;`) would false-positive.
  const braceIdx = cText.indexOf('{');
  const sigHead = braceIdx >= 0 ? cText.slice(0, braceIdx) : cText;
  const sigTail = sigHead.slice(sigHead.lastIndexOf(';') + 1);
  const hasPointerReturn = /^[A-Za-z_][A-Za-z0-9_ \t]*\*[ \t*]*[A-Za-z_][A-Za-z0-9_]*[ \t]*\(/m.test(sigTail);
  if (hasPointerReturn && new RegExp(`\\breturn\\s+\\(?\\s*${esc}\\s*\\)?\\s*;`).test(cText)) return true;
  return false;
}
