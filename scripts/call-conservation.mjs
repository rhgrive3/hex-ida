/**
 * Call conservation: every call in the machine code is a call in the shown text.
 *
 * REG-AUDIT-CALL-CONSERVATION: 0x1016f94f0 of bainary-test calls
 * `setSdkPackage:`, `setActivityKind:` and `parameters` (twice), and the view
 * showed none of them. The audit only noticed when *every* call of a function
 * was gone, so the loss passed. This check counts per target.
 * Test: tests/issue-bainary-call-conservation.test.mjs.
 *
 * Pure functions; no binary, no decompiler import.
 */

/**
 * Callees the view is allowed not to show, one reason each. Anything else that
 * goes missing is a finding.
 */
export const INTENDED_FOLDS = Object.freeze([
  // The names ARC_PASSTHROUGH_FNS and ARC_DROP_STMT_RE fold (apple-arc-swift-pass.js), plus their register stubs.
  { re: /^objc_(?:(?:retain|release)(?:_x\d+)?|(?:retain|claim|unsafeClaim)AutoreleasedReturnValue|(?:retainA|a)utoreleaseReturnValue|retainAutorelease|destroyWeak)$/, why: 'ARC bookkeeping, folded by clean-view (counted in its summary line)' },
  { re: /^objc_storeStrong$/, why: 'clean-view folds the release form `objc_storeStrong(&x, 0)`; a count cannot tell the forms apart' },
  { re: /^swift_(?:retain|release|(?:bridgeObject|unknownObject)(?:Retain|Release)|errorRelease)$/, why: 'Swift reference counting, folded by clean-view' },
  { re: /^stack_chk_fail$/, why: 'stack protector, folded by dropStackProtector' },
  { re: /^chkstk_darwin$/, why: 'stack probe, no source-level call' },
  { re: /^(?:Unwind_Resume|clang_call_terminate)$/, why: 'exception plumbing; landing pads are not decompiled by every engine' },
  { re: /^objc_opt_(?:self|class|new|respondsToSelector|isKindOfClass)$/, why: 'runtime shortcut, shown as the message it stands for' },
  { re: /^objc_msgSend(?:Super2?)?$/, why: 'the selector is a run-time value here; shown as `[recv sel]` when known' },
]);

const bareSymbol = (name) => String(name).replace(/^_+/, '');

/**
 * What to look for in the text for one call target.
 * @returns {{ kind: 'selector'|'function'|'operator', key: string } | { kind: 'folded', why: string } | { kind: 'unchecked', why: string }}
 */
export function callKey(address, symbol) {
  const name = symbol ? bareSymbol(symbol) : '';
  const stub = /^objc_msgSend(?:Super2?)?\$(.+)$/.exec(name);
  if (stub) return { kind: 'selector', key: stub[1].split(':')[0] };
  if (!name) return { kind: 'function', key: `sub_${BigInt(address).toString(16).toUpperCase()}` };
  const fold = INTENDED_FOLDS.find((f) => f.re.test(name));
  if (fold) return { kind: 'folded', why: fold.why };
  const op = /^Z(dl|da|nw|na)(?=[A-Z]|[a-z])/.exec(name);
  if (op) return { kind: 'operator', key: { dl: 'delete', da: 'delete[]', nw: 'new', na: 'new[]' }[op[1]] };
  // Mangled names are shown demangled in several spellings; counting them needs the demangler.
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || /^(?:Z|\$[sS]|T0)[A-Z0-9]/.test(name)) return { kind: 'unchecked', why: 'mangled or unusual symbol' };
  return { kind: 'function', key: name };
}

/** The text without comments, string contents, prototypes and signatures: only code that runs. */
export function executableText(text) {
  const noText = String(text)
    .replace(/"(?:\\.|[^"\\\n])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => (m[0] === '"' ? '""' : ' '));
  const lines = noText.split('\n');
  return lines.filter((line, i) => {
    const t = line.trim();
    if (/^(?:extern|typedef|#)/.test(t) || /\b__HEX_ANY_ARGS\b/.test(t)) return false;
    // a signature: `T name(args)` followed by its `{`, or ending in one
    if (/^(?:static\s+)?(?:inline\s+)?[A-Za-z_][\w\s*]*?[\s*][A-Za-z_]\w*\s*\([^;]*\)\s*\{?$/.test(t)
      && !/^(?:return|else|if|while|for|switch|do)\b/.test(t)) {
      if (t.endsWith('{')) return false;
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (next?.trim() === '{') return false;
    }
    return true;
  }).join('\n');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Occurrences of one target in `executableText` output. */
export function countCalls(code, { kind, key }) {
  if (kind === 'operator') {
    // `operator delete(p)`, `operator_delete(p)` or still mangled: `_ZdlPv(p)`
    const word = key.replace('[]', '');
    const code2 = { delete: 'dl', 'delete[]': 'da', new: 'nw', 'new[]': 'na' }[key];
    const array = key.endsWith('[]') ? '\\s*\\[\\]' : '';
    return (code.match(new RegExp(`\\boperator[ _]${word}${array}\\s*\\(|(?<![\\w$])_*Z${code2}[A-Za-z]\\w*\\s*\\(`, 'g')) || []).length;
  }
  const k = escapeRe(key);
  const re = kind === 'selector'
    ? new RegExp(`(?<=[\\s\\])])${k}(?=\\s*[:\\]])`, 'g')
    : new RegExp(`(?<![\\w$])_*${k}(?=\\s*\\()`, /^sub_/.test(key) ? 'gi' : 'g');
  return (code.match(re) || []).length;
}

/**
 * Compares the calls of the machine code with the decompiler's text and the
 * text shown to the reader.
 *
 * @param {{ calls: Array<{ target: bigint|number|string|null, symbol?: string|null }>, rawText: string, finalText: string }} input
 * @returns {{ lostInDisplay: any[], lostBeforeDisplay: any[], checked: number, folded: number, unchecked: number }}
 */
export function auditCallConservation({ calls, rawText, finalText }) {
  const want = new Map();
  let folded = 0;
  let unchecked = 0;
  for (const c of calls) {
    if (c.target == null) { unchecked += 1; continue; }
    const key = callKey(c.target, c.symbol);
    if (key.kind === 'folded') { folded += 1; continue; }
    if (key.kind === 'unchecked') { unchecked += 1; continue; }
    const id = `${key.kind}:${key.key}`;
    const e = want.get(id) ?? { ...key, asm: 0 };
    e.asm += 1;
    want.set(id, e);
  }
  const raw = executableText(rawText);
  const final = executableText(finalText);
  const lostInDisplay = [];
  const lostBeforeDisplay = [];
  let checked = 0;
  for (const e of want.values()) {
    checked += e.asm;
    const row = { key: e.key, kind: e.kind, asm: e.asm, raw: countCalls(raw, e), final: countCalls(final, e) };
    if (row.final < Math.min(row.asm, row.raw)) lostInDisplay.push(row);
    if (row.raw < row.asm) lostBeforeDisplay.push(row);
  }
  return { lostInDisplay, lostBeforeDisplay, checked, folded, unchecked };
}
