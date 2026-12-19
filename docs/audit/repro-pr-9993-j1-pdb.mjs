// PR #9993 lane J1 replay: ledger rows 114 (B4), 115 (B6), 116 (B8), 117 (B9)
// for js/analysis/debug/pdb.js.
//
// Every expectation is executed against the live production module, against
// the exact historical batch base blob (pre-fix behaviour) and against the
// historical batch source blob (the original audit edit). The replay exits
// non-zero when any live expectation fails, or when a base blob does not
// diverge on the expectation group that its batch hunk fixed.
//
// Usage: node docs/audit/repro-pr-9993-j1-pdb.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/debug/pdb.js';

const tpi = (records, { firstIndex = 0x1000, lastIndex } = {}) => {
  const recordBytes = records.reduce((n, r) => n + r.length, 0);
  const bytes = new Uint8Array(56 + recordBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 20040203, true);
  view.setUint32(4, 56, true);
  view.setUint32(8, firstIndex, true);
  view.setUint32(12, lastIndex ?? firstIndex + records.length, true);
  view.setUint32(16, recordBytes, true);
  let at = 56;
  for (const r of records) { bytes.set(r, at); at += r.length; }
  return bytes;
};
// LF_FIELDLIST record wrapping raw sub-record bytes (length prefix covers leaf + body).
const fieldList = (body) => Uint8Array.from([(body.length + 2) & 0xff, (body.length + 2) >> 8, 0x03, 0x12, ...body]);
// LF_MEMBER attrs=0, type int32, offset numeric, name.
const member = (name, offset = 0) => [0x0d, 0x15, 0x00, 0x00, 0x74, 0x00, 0x00, 0x00, offset, 0x00, ...Buffer.from(name), 0x00];
const UNION = (memberCount) => Uint8Array.from([
  0x0e, 0x00, 0x06, 0x15, memberCount, 0x00, 0x00, 0x00, 0x01, 0x10, 0x00, 0x00, 0x04, 0x00, 0x55, 0x00,
]);

// Expectation groups keyed by the batch whose hunk introduced them.
const groups = {
  // B4 / row 114: a 0xf1..0xff byte at an aligned field-list position is not
  // padding, and padding never runs past the next 4-byte boundary (HEX-381).
  4: (m) => {
    const out = [];
    // member "x" ends exactly aligned (12 bytes); f3 f2 f1 there is invalid.
    const alignedPad = tpi([fieldList([...member('x'), 0xf3, 0xf2, 0xf1, ...member('yyyyy', 4)])]);
    let fl = m.parseTpiStream(alignedPad).types.get(0x1000);
    out.push(['aligned-pad-rejected', fl?.kind === 'field-list' && fl.complete === false]);
    // member "abc" ends at rem 2: exactly two pads are legal, a third is not.
    const overrun = tpi([fieldList([...member('abc'), 0xf2, 0xf1, 0xf1, ...member('y', 4), 0xf1])]);
    fl = m.parseTpiStream(overrun).types.get(0x1000);
    out.push(['pad-overrun-rejected', fl?.kind === 'field-list' && fl.complete === false]);
    // Negative control: properly padded list stays complete in every version.
    const ok = tpi([fieldList([...member('abc'), 0xf2, 0xf1, ...member('y', 4)])]);
    fl = m.parseTpiStream(ok).types.get(0x1000);
    out.push(['legal-padding-complete', fl?.complete === true && fl.members.length === 2]);
    return out;
  },
  // B6 / row 115: non-canonical type indices fail closed; LF_POINTER mode and
  // qualifier bits are rendered, unsupported modes (2/3 member pointers, 5..7) are incomplete.
  6: (m) => {
    const out = [];
    const types = new Map([[2 ** 32 + 0x1000, { kind: 'aggregate', keyword: 'struct', name: 'Wide', memberCount: 0, fieldList: 0, sizeBytes: 4 }]]);
    const neg = m.describeTypeIndex(-1, new Map());
    out.push(['negative-index-unknown', neg.name === 'unknown' && neg.class !== 'pointer' && neg.complete !== true]);
    const big = m.describeTypeIndex(2 ** 32 + 0x1000, types);
    out.push(['over-u32-index-unknown', big.name === 'unknown' && big.complete !== true]);
    const ptr = (mode, extra = 0) => new Map([[0x1000, { kind: 'pointer', referent: 0x74, attributes: 0x0c | (mode << 5) | (8 << 13) | extra }]]);
    const r = (mode, extra) => m.describeTypeIndex(0x1000, ptr(mode, extra));
    out.push(['mode0-pointer', r(0).name === 'int *' && r(0).complete === true && r(0).widthBits === 64]);
    out.push(['mode1-lvalue-ref', r(1).name === 'int&' && r(1).complete === true]);
    out.push(['mode4-rvalue-ref', r(4).name === 'int&&' && r(4).complete === true]);
    let modesIncomplete = true;
    for (const mode of [2, 3, 5, 6, 7]) modesIncomplete &&= r(mode).complete === false;
    out.push(['unsupported-modes-incomplete', modesIncomplete]);
    out.push(['const-volatile-qualifiers', r(0, 0x0400 | 0x0200).name === 'int * const volatile']);
    out.push(['unaligned-restrict-qualifiers', r(0, 0x0800 | 0x1000).name === 'int * unaligned restrict']);
    return out;
  },
  // B8 / row 116: the simple-type mode is bits 8..11 (0x0f00), so 0x0c74 is not
  // a 32-bit pointer; an aggregate is complete only when its field list holds
  // exactly memberCount members and no enumerators.
  8: (m) => {
    const out = [];
    let hiModesUnknown = true;
    for (const index of [0x0c74, 0x0d74, 0x0e74, 0x0f74]) {
      const d = m.describeTypeIndex(index, new Map());
      hiModesUnknown &&= d.name === 'unknown' && d.complete !== true;
    }
    out.push(['simple-mode-high-bit-unknown', hiModesUnknown]);
    const ptr = m.describeTypeIndex(0x0474, new Map());
    out.push(['simple-near32-still-pointer', ptr.name === 'int *' && ptr.widthBits === 32 && ptr.complete === true]);
    const mismatch = m.parseTpiStream(tpi([UNION(2), fieldList(member('x'))], { lastIndex: 0x1002 }));
    out.push(['member-count-mismatch-incomplete', m.describeTypeIndex(0x1000, mismatch.types).complete === false]);
    const match = m.parseTpiStream(tpi([UNION(1), fieldList(member('x'))], { lastIndex: 0x1002 }));
    out.push(['member-count-match-complete', m.describeTypeIndex(0x1000, match.types).complete === true]);
    const enumList = new Map([
      [0x1000, { kind: 'aggregate', keyword: 'struct', name: 'S', memberCount: 1, fieldList: 0x1001, sizeBytes: 4, knownProperties: true }],
      [0x1001, { kind: 'field-list', complete: true, members: [{ name: 'x', typeIndex: 0x74, offset: 0 }], enumerators: [{ name: 'E', value: 1 }] }],
    ]);
    out.push(['aggregate-with-enumerators-incomplete', m.describeTypeIndex(0x1000, enumList).complete === false]);
    return out;
  },
  // B9 / row 117: a TPI header whose TypeIndexBegin is inside the simple-type
  // range (< 0x1000) is malformed and publishes no types.
  9: (m) => {
    const out = [];
    const low = m.parseTpiStream(tpi([UNION(1), fieldList(member('x'))], { firstIndex: 0x0800, lastIndex: 0x0802 }));
    out.push(['first-index-below-0x1000-incomplete', low.complete === false && low.types.size === 0]);
    const ok = m.parseTpiStream(tpi([UNION(1), fieldList(member('x'))], { lastIndex: 0x1002 }));
    out.push(['first-index-0x1000-complete', ok.complete === true && ok.types.size === 2]);
    // B9 also tolerated a missing memberCount; B8/live deliberately keep the
    // stricter rule (missing count is not evidence of completeness).
    const noCount = new Map([[0x1000, { kind: 'aggregate', keyword: 'struct', name: 'S', fieldList: 0, sizeBytes: 4, knownProperties: true }]]);
    out.push(['missing-member-count-fails-closed', m.describeTypeIndex(0x1000, noCount).complete === false]);
    return out;
  },
};

const live = await loadLive(PATH);
const summary = { path: PATH, liveBlob: liveBlob(PATH), batches: {} };
let failed = false;
const evalGroup = (m, b) => { try { return groups[b](m); } catch (e) { return [['threw', false, String(e)]]; } };
for (const b of [4, 6, 8, 9]) {
  const { base, source } = BATCH[b];
  const baseMod = await loadHistorical(base, PATH);
  const srcMod = await loadHistorical(source, PATH);
  const liveRes = evalGroup(live, b);
  const baseRes = evalGroup(baseMod, b);
  const srcRes = evalGroup(srcMod, b);
  const count = (rs) => rs.filter(([, ok]) => ok).length;
  summary.batches[b] = {
    baseBlob: gitBlob(base, PATH), originalBlob: gitBlob(source, PATH),
    cases: liveRes.length,
    live: count(liveRes), base: count(baseRes), original: count(srcRes),
    liveFailures: liveRes.filter(([, ok]) => !ok).map(([n]) => n),
    baseFailures: baseRes.filter(([, ok]) => !ok).map(([n]) => n),
    originalFailures: srcRes.filter(([, ok]) => !ok).map(([n]) => n),
  };
  if (count(liveRes) !== liveRes.length) failed = true;
  if (count(baseRes) === baseRes.length) failed = true; // base must diverge
}
console.log(JSON.stringify(summary, null, 1));
assert.equal(failed, false, 'live must pass every case and every batch base must diverge');
