// @ts-check
// Shared by ES modules and the classic ARM64 worker loaded via importScripts.
(function installStringScanCore(root) {
  'use strict';

  function printableCodePoint(cp) {
    if (cp === 9) return true;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
    return cp <= 0x10ffff;
  }
  const FATAL_DECODERS = { utf8: null, utf16le: null, utf16be: null };
  function decodeFatal(encoding, bytes) {
    let dec = FATAL_DECODERS[encoding];
    if (!dec) {
      const label = encoding === 'utf16le' ? 'utf-16le' : encoding === 'utf16be' ? 'utf-16be' : 'utf-8';
      dec = new TextDecoder(label, { fatal: true });
      FATAL_DECODERS[encoding] = dec;
    }
    return dec.decode(bytes);
  }
  function utf8AtPacked(bytes, p, end = bytes.length) {
    const b0 = bytes[p];
    if (b0 < 0x80) return (b0 << 3) | 1;
    let n;
    let min;
    let cp;
    if (b0 >= 0xc2 && b0 <= 0xdf) { n = 2; min = 0x80; cp = b0 & 0x1f; }
    else if (b0 >= 0xe0 && b0 <= 0xef) { n = 3; min = 0x800; cp = b0 & 0x0f; }
    else if (b0 >= 0xf0 && b0 <= 0xf4) { n = 4; min = 0x10000; cp = b0 & 0x07; }
    else return -1;
    if (p + n > end) return -1;
    for (let i = 1; i < n; i++) {
      const b = bytes[p + i];
      if ((b & 0xc0) !== 0x80) return -1;
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
    return (cp << 3) | n;
  }

  function utf16AtPacked(bytes, p, end, be) {
    if (p + 2 > end) return -1;
    const u = be ? (bytes[p] << 8) | bytes[p + 1] : bytes[p] | (bytes[p + 1] << 8);
    if (u >= 0xd800 && u <= 0xdbff) {
      if (p + 4 > end) return -1;
      const v = be ? (bytes[p + 2] << 8) | bytes[p + 3] : bytes[p + 2] | (bytes[p + 3] << 8);
      if (v < 0xdc00 || v > 0xdfff) return -1;
      return ((0x10000 + ((u - 0xd800) << 10) + (v - 0xdc00)) << 3) | 4;
    }
    if (u >= 0xdc00 && u <= 0xdfff) return -1;
    return (u << 3) | 2;
  }

  function overlapsSortedRanges(ranges, s, e) {
    if (!ranges || !ranges.length) return null;
    let lo = 0, hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const r = ranges[mid];
      if (r[1] <= s) lo = mid + 1;
      else if (r[0] >= e) hi = mid - 1;
      else return r;
    }
    return null;
  }

  function insertSortedRange(ranges, s, e) {
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid][0] < s) lo = mid + 1;
      else hi = mid;
    }
    ranges.splice(lo, 0, [s, e]);
  }

  // REG-WIDE-POINTER-TEXT: mirrors wide_script() and WideScripts in
  // cpp/src/binary/string_scanner.cpp for the manual mode.
  const U16_SCRIPTS = [[0xc0, 0], [0x200, 1], [0x218, -1], [0x250, 1], [0x370, 0], [0x400, 2], [0x530, 4], [0x590, 8], [0x600, 16], [0x700, 32], [0x750,
    -1], [0x780, 32], [0x900, -1], [0xe00, 64], [0xf00, 128], [0x1000, 4096], [0x10a0, 8192], [0x1100, 256], [0x1200, 1024], [0x13a0, 16384], [0x1780,
    -1], [0x1800, 512], [0x1e00, -1], [0x1f00, 1], [0x2000, 2], [0x2c00, 0], [0x2e80, -1], [0x3000, 2048], [0x3005, 0], [0x3006, 2048], [0x3040, 0],
    [0x30fb, 2048], [0x30fc, 0], [0x3130, 2048], [0x3190, 1024], [0xa000, 2048], [0xac00, -1], [0xd7a4, 1024], [0xf900, -1], [0xfb00, 2048], [0xfb50, -1], [0xfe00, 32], [0xfe70, 0],
    [0xfeff, 32], [0xff66, 0], [0xffa0, 2048], [0xffdd, 1024], [0xffe0, -1], [0xffe7, 0], [0xfffd, -1], [0xfffe, 0], [0x1d400, -1], [0x1d800, 0],
    [0x1f000, -1], [0x1fb00, 0], [0x20000, -1], [0x32000, 2048], [0xe0000, -1], [0xe01f0, 0], [0x110000, -1]];
  function u16Script(cp) {
    let lo = 0, hi = U16_SCRIPTS.length - 1;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (cp < U16_SCRIPTS[mid][0]) hi = mid; else lo = mid + 1; }
    return U16_SCRIPTS[lo][1];
  }
  const u16Borrowed = both => (both & 2048) !== 0 && !(both & ~(2048 | 1 | 2 | 4));

  // The manual worker also evaluates script changes and supports aligned-only
  // scans. The resident path keeps its stricter byte-order test.
  function scanWideStrings(bytes, encodings, minLength, maxLength, limit, excludeRanges, interpreter, base, mode) {
    const worker = mode !== 'resident';
    const excl = Array.isArray(excludeRanges) && excludeRanges.length
      ? [...excludeRanges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
      : null;
    const windows = interpreter?.wideWindows(base, 0, bytes.length, i => overlapsSortedRanges(excl, i, i + 1))
      ?? [[0, bytes.length]];
    const candidates = [];
    for (const encoding of encodings) {
      const be = encoding === 'utf16be';
      for (let parity = 0; parity < (mode === 'only' ? 1 : 2); parity++) for (const [start, end] of windows) {
        let p = start + ((parity - start) & 1);
        while (p + 1 < end) {
          if (excl) {
            const hitExcl = overlapsSortedRanges(excl, p, p + 2);
            if (hitExcl) {
              p = hitExcl[1] + ((parity - (hitExcl[1] & 1) + 2) & 1);
              continue;
            }
          }
          const first = utf16AtPacked(bytes, p, end, be);
          if (first < 0 || !printableCodePoint(first >>> 3)) { p += 2; continue; }
          const s = p;
          let q = p, chars = 0, asciiCount = 0, wrongEndianCount = 0, lastScript = 0, changes = 0, rare = 0, signs = 0;
          while (q + 1 < end && chars < maxLength) {
            const x = utf16AtPacked(bytes, q, end, be);
            if (x < 0 || !printableCodePoint(x >>> 3)) break;
            const cp = x >>> 3;
            if (worker) {
              const script = (cp & 0xfffe) === 0xfffe ? -2 : u16Script(cp);
              if (script) {
                if (script < 0) rare += script < -1 ? 400 : 1;
                if (lastScript && lastScript !== script && !u16Borrowed(lastScript | script)) changes++;
                lastScript = script;
              } else signs++;
            }
            if (cp < 0x100) asciiCount++;
            else if ((cp & 0xff) === 0 && (cp >>> 8) >= 0x20 && (cp >>> 8) <= 0x7e) wrongEndianCount++;
            q += x & 7;
            chars++;
          }
          const nullTerm = q + 1 < end && bytes[q] === 0 && bytes[q + 1] === 0;
          const enoughText = asciiCount >= Math.min(chars, 2) || (nullTerm && chars >= Math.max(3, minLength));
          const plausible = mode === 'only' || (enoughText && (worker
            ? (wrongEndianCount <= asciiCount || 2 * wrongEndianCount < chars)
              && (signs >= changes ? 5 : 10) * changes <= chars && 3 * rare <= chars
            : wrongEndianCount <= asciiCount));
          if (chars >= minLength && plausible && (!excl || !overlapsSortedRanges(excl, s, q))) {
            const score = wrongEndianCount > asciiCount ? 0 : (asciiCount * 2 >= chars ? 2 : 1);
            candidates.push({ s, q, encoding, score });
          }
          p = Math.max(chars >= maxLength ? q : q + (q < end ? 2 : 0), p + 2);
        }
      }
    }
    if (!candidates.length) return [];
    candidates.sort((a, b) => (b.score - a.score) || ((b.q - b.s) - (a.q - a.s)) || ((a.s & 1) - (b.s & 1)) || (a.s - b.s) || (a.encoding === 'utf16le' ? -1 : 1));
    const claimed = [];
    const out = [];
    for (let i = 0; i < candidates.length && out.length < limit; i++) {
      const c = candidates[i];
      if (overlapsSortedRanges(claimed, c.s, c.q)) continue;
      let text;
      try { text = decodeFatal(c.encoding, bytes.subarray(c.s, c.q)); } catch { continue; }
      insertSortedRange(claimed, c.s, c.q);
      // REG-ELF-LOAD-STRINGS: loader-only candidates retain their claim
      // but never spend a ranked slot before the final address sort.
      if (interpreter?.exclude(base + BigInt(c.s), c.q - c.s, true)) continue;
      out.push({ offset: c.s, byteLength: c.q - c.s, text, encoding: c.encoding });
    }
    out.sort((a, b) => a.offset - b.offset);
    return out;
  }

  root.HexStringScanCore = Object.freeze({
    printableCodePoint, utf8AtPacked, utf16AtPacked, overlapsSortedRanges, decodeFatal, scanWideStrings,
  });
})(globalThis);
