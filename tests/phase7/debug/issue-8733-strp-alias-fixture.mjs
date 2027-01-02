/**
 * Shared fixture for the #8733 strp-alias regressions.
 *
 * DWARF string forms are offsets into a shared table, so an input can alias one
 * physical string from arbitrarily many DIEs. These builders produce that shape
 * without depending on the parser under test.
 */

/**
 * One DWARF4 compile unit whose children each carry `DW_AT_name` as
 * `DW_FORM_strp` pointing at one of the supplied `.debug_str` offsets.
 */
export function strpAliasSections({ offsets, stringBytes }) {
  const debugAbbrev = Uint8Array.of(
    1, 0x11, 0x01, 0x00, 0x00,
    2, 0x34, 0x00, 0x03, 0x0e, 0x00, 0x00,
    0x00,
  );
  // #8733: the heap probe includes fixture construction. Write directly
  // into the DWARF32 section so temporary per-DIE arrays do not count as
  // provider allocations on Node 22. Both abbreviation codes fit one byte.
  const debugInfo = new Uint8Array(12 + 5 * offsets.length + 1);
  const view = new DataView(debugInfo.buffer);
  view.setUint32(0, debugInfo.length - 4, true);
  view.setUint16(4, 4, true); // version 4, abbreviation offset zero
  debugInfo[10] = 8; // address size
  debugInfo[11] = 1; // compile unit
  let at = 12;
  for (const offset of offsets) {
    debugInfo[at++] = 2;
    view.setUint32(at, offset, true);
    at += 4;
  }
  // The final zero byte terminates the unit's children.
  return {
    debug_info: debugInfo,
    debug_abbrev: debugAbbrev,
    debug_str: Uint8Array.from(stringBytes),
  };
}

/** A single long NUL-terminated string of `length` filler bytes. */
export function singleLongString(length, filler = 0x41) {
  const bytes = new Uint8Array(length + 1).fill(filler);
  bytes[length] = 0;
  return bytes;
}

/** `count` NUL-terminated strings of `length` bytes each, laid out back to back. */
export function distinctStrings(count, length, filler = 0x42) {
  const bytes = new Uint8Array(count * (length + 1));
  const offsets = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * (length + 1);
    bytes.fill(filler, start, start + length);
    bytes[start + length] = 0;
    offsets.push(start);
  }
  return { bytes, offsets };
}

/**
 * The issue's reproducer: one ~64 KiB string aliased by many DIEs.
 */
export function strpAliasReproducer({ aliases = 1000, stringLength = 65_535 } = {}) {
  return strpAliasSections({
    offsets: Array.from({ length: aliases }, () => 0),
    stringBytes: singleLongString(stringLength),
  });
}
