/* Shared numeric search input for both search panels. */
export function numberQuery(text, architecture = '') {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const arm64 = /^arm64e?$/i.test(architecture);
  // REG-NUMERIC-SEARCH (tests/ui/issue-5511-numeric-pattern.test.mjs):
  // 250.0 means IEEE-754, while 250 keeps the established integer search.
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:e[+-]?\d+)?$/i.test(trimmed) && /[.e]/i.test(trimmed)) {
    const value = Number(trimmed);
    if (!Number.isFinite(value) || (value === 0 && /[1-9]/.test(trimmed.split(/e/i)[0]))) return null;
    const data = new DataView(new ArrayBuffer(8));
    data.setFloat64(0, value, true);
    const wide = data.getBigUint64(0, true);
    const rounded = Math.fround(value);
    data.setFloat32(0, rounded, true);
    const narrow = Number.isFinite(rounded) && (rounded !== 0 || value === 0) ? data.getUint32(0, true) : null;
    return { narrow, wide, float:true, arm64 };
  }
  if (!/^-?(?:0x[0-9a-f]+(?:[_,][0-9a-f]+)*|\d+(?:[_,]\d+)*)$/i.test(trimmed)) return null;
  const negative = trimmed[0] === '-';
  const value = BigInt(trimmed.replace(/^-/,'').replace(/[_,]/g, '')) * (negative ? -1n : 1n);
  if (value < -0x8000000000000000n || value > 0xFFFFFFFFFFFFFFFFn) return null;
  const narrow = value < -0x80000000n || value > 0xFFFFFFFFn ? null : Number(BigInt.asUintN(32, value));
  return { narrow, wide:BigInt.asUintN(64, value), float:false, arm64 };
}

export function numberPattern(text) {
  const q = numberQuery(text);
  if (!q) return null;
  const bytes = q.narrow == null ? 8 : 4;
  const unsigned = q.narrow == null ? q.wide : BigInt(q.narrow);
  const out = [];
  for (let i = 0; i < bytes; i++) out.push(Number((unsigned >> BigInt(i * 8)) & 0xffn).toString(16).padStart(2, '0'));
  return out.join(' ');
}
