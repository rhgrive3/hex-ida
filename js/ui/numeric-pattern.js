/* Shared numeric search pattern helper (single owner for both search panels). */

export function numberPattern(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const isHex = /^-?0x[0-9a-f]+(?:[_,][0-9a-f]+)*$/i.test(trimmed);
  const isDec = !isHex && /^-?\d+(?:[_,]\d+)*$/.test(trimmed);
  if (!isHex && !isDec) return null;
  const t2 = trimmed.replace(/[_,]/g, '');
  let value;
  try {
    if (isHex) {
      // Split the sign before BigInt: it parses unsigned '0x'/'0X' bodies but
      // rejects signed '-0x'/'-0X' forms, and a case-sensitive prefix strip
      // would accept '-0x1' while rejecting the equivalent '-0X1'.
      const negative = t2[0] === '-';
      value = BigInt(negative ? t2.slice(1) : t2) * (negative ? -1n : 1n);
    }
    else value = BigInt(t2);
  } catch { return null; }
  if (value < -0x8000000000000000n || value > 0xFFFFFFFFFFFFFFFFn) return null;
  const wide = value < -0x80000000n || value > 0xFFFFFFFFn;
  const bytes = wide ? 8 : 4;
  const unsigned = BigInt.asUintN(bytes * 8, value);
  const out = [];
  for (let i = 0; i < bytes; i++) out.push(Number((unsigned >> BigInt(i * 8)) & 0xffn).toString(16).padStart(2, '0'));
  return out.join(' ');
}
