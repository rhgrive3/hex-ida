// @ts-check
// Shared by the module scanner and the classic ARM64 worker (importScripts).
(function installElfStringWindows(root) {
  'use strict';

  // REG-ELF-LOAD-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
  // PT_INTERP can share either boundary with UTF-16 (世界語文Q, KEEP-TAIL).
  // Keep the decoder's actual spans and terminators. A narrow alias needs
  // a qualifying prefix, unlike the one-byte Z in /bin/ctr's build ID.
  async function interpreterFilter(region, decodePrefix) {
    const range = region.stringMetadataRanges?.find(r => r.interpreter);
    if (!range) return null;
    const base = BigInt(region.fileOffset ?? region.foff);
    const start = range.start - base, end = range.end - base;
    if (end <= 0n || start >= BigInt(region.size)) return null;
    const prefix = range.prefix;
    let alias = false;
    if (start > 0n && prefix?.length) {
      const bytes = prefix.subarray(Math.max(0, prefix.length - Number(start)));
      const rows = await decodePrefix(bytes);
      alias = rows.some(row => Number(row.offset ?? row.fileOffset) + row.byteLength === bytes.length);
    }
    return {
      start, end,
      // Worker spans are disjoint. At most one result per path byte can
      // be removed, even if an embedded separator starts a second run.
      reserve: Number(end - start),
      // A wide candidate may start before a narrow path and swallow
      // the following literal before the decoder rejects the overlap.
      // Split only at actual narrow claims touching PT_INTERP. Unclaimed
      // path bytes (including its NUL) can belong to a wide literal.
      wideWindows(base, from, to, claimAt) {
        const windows = [];
        const limit = Math.min(to, Number(end - base));
        for (let i = Math.max(from, Number(start - base)); i < limit;) {
          const claim = claimAt(i);
          if (!claim) { ++i; continue; }
          if (from < claim[0]) windows.push([from, claim[0]]);
          from = i = claim[1];
        }
        if (from < to) windows.push([from, to]);
        return windows;
      },
      exclude(offset, byteLength, wide) {
        if (offset >= end) return false;
        const stop = offset + BigInt(byteLength);
        if (offset >= start) return stop <= end;
        return !wide && !alias && stop > start;
      },
    };
  }

  // Dynamic table bytes are still terminators in a private scan window.
  // Raw files and the original bytes used for interpreter aliases stay intact.
  function programStringWindow(region, fileOffset, bytes) {
    if (!region.stringMetadataRanges?.length) return bytes;
    const limit = fileOffset + BigInt(bytes.length);
    let window = bytes;
    for (const { start, end, interpreter } of region.stringMetadataRanges) {
      if (interpreter || end <= fileOffset || start >= limit) continue;
      if (window === bytes) window = new Uint8Array(bytes);
      window.fill(0, start <= fileOffset ? 0 : Number(start - fileOffset),
        end >= limit ? window.length : Number(end - fileOffset));
    }
    return window;
  }

  root.HexElfStringWindows = Object.freeze({ programStringWindow, interpreterFilter });
})(globalThis);
