// REG-ARM64-ADRP-MEM-NAME: in an ARM64 ELF, `adrp x8, #0x220000` followed by
// `ldr w9, [x8, #1080]` reads g_counter (0x220438), but the instruction
// explanation said only "Read 4 bytes from x8 + 1080". Expected: the explanation
// names g_counter (0x220438) and exposes dataTarget, while unrelated base
// registers, indexed / post-indexed accesses and unlinked objects stay as before.
import assert from 'node:assert/strict';
import test from 'node:test';

import { explain } from '../js/arm64.js';
import { setLang, lang as getLang } from '../js/i18n.js';

const ctx = {
  prev: { mn: 'adrp', ops: 'x8, #0x220000', address: 0x2101b0n },
  symbolFor: (a) => (a === 0x220438n ? 'g_counter' : null),
};
const AT = 0x2101b4n;

function withLang(lang, fn) {
  const before = getLang();
  setLang(lang);
  try { return fn(); } finally { setLang(before); }
}

test('REG-ARM64-ADRP-MEM-NAME: adrp+ldr/str names the global', () => {
  withLang('en', () => {
    const ld = explain('ldr', 'w9, [x8, #1080]', AT, ctx);
    assert.equal(ld.summary, 'Read 4 bytes from g_counter (0x220438) into w9.');
    assert.equal(ld.dataTarget, 0x220438n);
    assert.equal(ld.handlerError, undefined);
    const st = explain('str', 'w9, [x8, #0x438]', AT, ctx);
    assert.equal(st.summary, 'Write 4 bytes from w9 to g_counter (0x220438).');
    assert.equal(st.dataTarget, 0x220438n);
    // Unnamed address still resolves to the absolute address.
    assert.equal(explain('ldr', 'w9, [x8]', AT, ctx).summary, 'Read 4 bytes from 0x220000 into w9.');
  });
  withLang('ja', () => {
    assert.match(explain('ldr', 'w9, [x8, #1080]', AT, ctx).summary, /^g_counter（0x220438）/);
  });
});

test('REG-ARM64-ADRP-MEM-NAME: negative controls keep the register form', () => {
  withLang('en', () => {
    const cases = [
      ['ldr', 'w9, [x9, #1080]', ctx, 'Read 4 bytes from x9 + 1080 into w9.'],
      ['ldr', 'w9, [x8, x1]', ctx, 'Read 4 bytes from x8 + x1 into w9.'],
      ['ldr', 'w9, [x8], #4', ctx, null],
      ['ldr', 'w9, [x8, #1080]', { ...ctx, prev: { mn: 'add', ops: 'x8, x8, #1', address: 0x2101b0n } }, 'Read 4 bytes from x8 + 1080 into w9.'],
      ['ldr', 'w9, [x8, #1080]', { ...ctx, prev: { mn: 'adrp', ops: 'x10, #0x220000', address: 0x2101b0n } }, 'Read 4 bytes from x8 + 1080 into w9.'],
      ['ldr', 'w9, [x8, #1080]', { ...ctx, isRelocatableObject: true }, 'Read 4 bytes from x8 + 1080 into w9.'],
      ['ldr', 'w9, [x8, #1080]', {}, 'Read 4 bytes from x8 + 1080 into w9.'],
    ];
    for (const [mn, ops, c, summary] of cases) {
      const e = explain(mn, ops, AT, c);
      assert.equal(e.dataTarget, undefined, `${mn} ${ops}`);
      if (summary) assert.equal(e.summary, summary, `${mn} ${ops}`);
      assert.doesNotMatch(e.summary, /g_counter|0x220/, `${mn} ${ops}`);
    }
  });
});

test('REG-ARM64-ADRP-MEM-NAME: pair load/store, continuity, pre-indexed, branch target, and xzr nop', () => {
  withLang('en', () => {
    const ldp = explain('ldp', 'x0, x1, [x8, #0x438]', AT, ctx);
    assert.equal(ldp.dataTarget, 0x220438n);
    assert.match(ldp.summary, /g_counter \(0x220438\)/);
    const stp = explain('stp', 'x0, x1, [x8, #0x438]', AT, ctx);
    assert.equal(stp.dataTarget, 0x220438n);
    assert.match(stp.summary, /g_counter \(0x220438\)/);

    // Pre-indexed addressing writes back the base register and must not pair.
    const pre = explain('ldr', 'w9, [x8, #1080]!', AT, ctx);
    assert.equal(pre.dataTarget, undefined);
    assert.doesNotMatch(pre.summary, /g_counter|0x220/);

    // Non-contiguous previous instruction (gap > 4 bytes) must not pair.
    const gap = explain('ldr', 'w9, [x8, #1080]', AT, { ...ctx, prev: { mn: 'adrp', ops: 'x8, #0x220000', address: 0x2101a0n } });
    assert.equal(gap.dataTarget, undefined);

    // Branch target breaks fall-through from adrp and must not pair.
    const br = explain('ldr', 'w9, [x8, #1080]', AT, { ...ctx, isBranchTarget: true });
    assert.equal(br.dataTarget, undefined);

    // Zero-register no-op moves are classified cleanly without throwing.
    const movXzr = explain('mov', 'xzr, xzr', AT, {});
    assert.equal(movXzr.handlerError, undefined);
    const orrXzr = explain('orr', 'x0, xzr, xzr', AT, {});
    assert.equal(orrXzr.handlerError, undefined);
  });
});

test('REG-ARM64-ADRP-MEM-NAME: relocationFor suppresses adrp pairing on current or prev instruction', () => {
  withLang('en', () => {
    const curReloc = explain('ldr', 'w9, [x8, #1080]', AT, { ...ctx, relocationFor: (a) => a === AT });
    assert.equal(curReloc.dataTarget, undefined);
    assert.doesNotMatch(curReloc.summary, /g_counter|0x220/);
    const prevReloc = explain('ldr', 'w9, [x8, #1080]', AT, { ...ctx, relocationFor: (a) => a === ctx.prev.address });
    assert.equal(prevReloc.dataTarget, undefined);
    assert.doesNotMatch(prevReloc.summary, /g_counter|0x220/);
  });
});

test('REG-ARM64-ADRP-MEM-NAME: isBranchTarget predicate function suppresses only matching targets', () => {
  const ctxNotTarget = {
    symbolFor: (a) => (BigInt(a) === 0x220438n ? 'g_counter' : null),
    prev: { mn: 'adrp', ops: 'x8, #0x220000', address: 0x210344n },
    isBranchTarget: (a) => BigInt(a) === 0x210399n,
  };
  const resolved = explain('ldr', 'w9, [x8, #0x438]', 0x210348n, ctxNotTarget);
  assert.equal(resolved.dataTarget, 0x220438n);
  assert.match(resolved.summary, /g_counter/);

  const ctxIsTarget = {
    ...ctxNotTarget,
    isBranchTarget: (a) => BigInt(a) === 0x210348n,
  };
  const suppressed = explain('ldr', 'w9, [x8, #0x438]', 0x210348n, ctxIsTarget);
  assert.equal(suppressed.dataTarget ?? null, null);
  assert.doesNotMatch(suppressed.summary, /g_counter/);
});

test('REG-ARM64-ADRP-MEM-NAME: CodeViewer._asmBranchTargets handles tbz/tbnz hex bit indices and bl targets', async () => {
  const { CodeViewer } = await import('../js/viewer.js');
  const targets = CodeViewer.prototype._asmBranchTargets({
    mn: ['tbz', 'tbnz', 'bl', 'b.eq'],
    ops: ['w0, #0x5, 0x210348', 'x1, #0x1f, #0x210350', '0x210360', '0x210370'],
  });
  assert.equal(targets.has(0x5n.toString()), false);
  assert.equal(targets.has(0x1fn.toString()), false);
  assert.equal(targets.has(0x210348n.toString()), true);
  assert.equal(targets.has(0x210350n.toString()), true);
  assert.equal(targets.has(0x210360n.toString()), true);
  assert.equal(targets.has(0x210370n.toString()), true);
});

test('REG-ARM64-ADRP-MEM-NAME (U21/U22): cross-chunk, CFG, ProgramIndex, and stripped function-start branch targets suppress pairing', async () => {
  const { CodeViewer } = await import('../js/viewer.js');
  const makeViewer = () => {
    const v = Object.create(CodeViewer.prototype);
    v.region = { id: 'text', vmAddr: 0x100000n, size: 0x20000n, exec: true };
    v.totalRows = 0x8000;
    v.totalRowsBig = 0x8000n;
    v.symbols = { nameAt: () => null, isFunctionStart: () => false };
    v.rowOfAddress = (addr) => Number((BigInt(addr) - 0x100000n) / 4n);
    v._regionBranchTargets = new Set();
    v._regionBranchTargetsId = 'text';
    v._cfgBranchTargets = null;
    v._program = null;
    v.pool = [];
    v.invalidate = () => {};
    return v;
  };

  // 1. Cross-chunk witness (U22): chunk 0 row 0 has `cbz x0, 0x101004`;
  //    chunk 1 row 1024 has `adrp x8, #0x220000`; row 1025 (0x101004) has `ldr w9, [x8, #0x438]`.
  const chunk0 = { mn: ['cbz'], ops: ['x0, 0x101004'] };
  const chunk1 = { mn: ['adrp', 'ldr'], ops: ['x8, #0x220000', 'w9, [x8, #0x438]'] };
  let chunks = new Map([[0, chunk0], [1, chunk1]]);
  const v1 = makeViewer();
  v1.backend = { peek: (_id, c, wantAsm) => (wantAsm ? chunks.get(c) || null : null) };
  assert.equal(v1._isBranchTarget(0x101004n, chunk1), true, 'branch from chunk 0 must be detected in chunk 1');
  // Even after chunk 0 is evicted from backend LRU, accumulated region targets retain it.
  chunks = new Map([[1, chunk1]]);
  assert.equal(v1._isBranchTarget(0x101004n, chunk1), true, 'cross-chunk target must survive chunk 0 LRU eviction');
  // Negative control: unrelated address with no incoming branch stays false.
  assert.equal(v1._isBranchTarget(0x101008n, chunk1), false);

  // 2. Whole-function CFG branch target (20 chunks away, chunk 0 never loaded in viewer).
  const v2 = makeViewer();
  v2.backend = { peek: () => null };
  v2.setBlockOverlay('text', new Map([[1025, { pos: 'first' }]]), {
    blocks: [{ instructions: [{ branchTarget: 0x108004n }] }],
  });
  assert.equal(v2._isBranchTarget(0x108004n, chunk1), true, 'CFG branch target across distant chunks must suppress pairing');
  assert.equal(v2._isBranchTarget(0x108008n, chunk1), false);

  // 3. Whole-binary ProgramIndex call target (`bl`) and code ref target (`refSitesTo`).
  const v3 = makeViewer();
  v3.backend = { peek: () => null };
  v3.setProgram({
    callersOf: (addr) => (BigInt(addr) === 0x109004n ? [{ site: 0x100010n }] : []),
    refSitesTo: (addr) => (BigInt(addr) === 0x109104n ? [{ site: 0x100020n }] : []),
  });
  assert.equal(v3._isBranchTarget(0x109004n, chunk1), true, 'ProgramIndex call target must suppress pairing');
  assert.equal(v3._isBranchTarget(0x109104n, chunk1), true, 'ProgramIndex code ref target must suppress pairing');
  assert.equal(v3._isBranchTarget(0x109008n, chunk1), false);

  // 4. ARMv8.8 hinted conditional branch `bc.<cond>` is scanned as a branch target (B-NEW-2).
  const bcTargets = CodeViewer.prototype._asmBranchTargets({ mn: ['bc.eq'], ops: ['0x10b004'] });
  assert.equal(bcTargets.has(0x10b004n.toString()), true);

  // 5. Relocation on prev adrp still suppresses pairing even when prev.address is omitted (B-NEW-1).
  const omittedPrevAddr = explain('ldr', 'w9, [x8, #0x438]', 0x2101b4n, {
    prev: { mn: 'adrp', ops: 'x8, #0x220000' },
    symbolFor: (a) => (BigInt(a) === 0x220438n ? 'g_counter' : null),
    relocationFor: (a) => BigInt(a) === 0x2101b0n,
  });
  assert.equal(omittedPrevAddr.dataTarget, undefined);

  // 6. Unnamed stripped function start. SymbolIndex exposes isFunctionStart();
  // the viewer used to call a non-existent `isFunction`, so a stripped
  // function start never suppressed the pairing (typecheck TS2551).
  const v4 = makeViewer();
  v4.backend = { peek: () => null };
  v4.symbols = { nameAt: () => null, isFunctionStart: (a) => BigInt(a) === 0x10a004n };
  assert.equal(v4._isBranchTarget(0x10a004n, chunk1), true, 'stripped function start must suppress pairing');
  const suppressed = explain('ldr', 'w9, [x8, #0x438]', 0x10a004n, {
    prev: { mn: 'adrp', ops: 'x8, #0x220000', address: 0x10a000n },
    symbolFor: (a) => (BigInt(a) === 0x220438n ? 'g_counter' : null),
    isBranchTarget: (a) => v4._isBranchTarget(a, chunk1),
  });
  assert.equal(suppressed.dataTarget, undefined);
});

test('REG-ARM64-ADRP-MEM-NAME (U18): file-backed byte range excludes zerofill tails and resolves overlapping sections', async () => {
  const { regionHasFileBackedBytesAt, fileBackedRegionForAddress } = await import('../js/binary/region-lookup.js');
  const peData = { id: '.data', vmAddr: 0x220000n, size: 0x200n, declaredSize: 0x1000n, zerofill: false, read: true, write: true, exec: false };
  assert.equal(regionHasFileBackedBytesAt(peData, 0x220100n), true, 'inside file-backed bytes');
  assert.equal(regionHasFileBackedBytesAt(peData, 0x2201ffn), true, 'last file-backed byte');
  assert.equal(regionHasFileBackedBytesAt(peData, 0x220200n), false, 'first byte of zerofill tail');
  assert.equal(regionHasFileBackedBytesAt(peData, 0x220438n), false, 'deep inside zerofill tail');
  assert.equal(fileBackedRegionForAddress([peData], 0x220438n), null);
  assert.equal(fileBackedRegionForAddress([peData], 0x220100n), peData);

  // Overlapping segment (zerofill tail) + file-backed section: resolves the file-backed section.
  const extraSec = { id: '__data2', vmAddr: 0x220200n, size: 0x200n, declaredSize: 0x200n, zerofill: false, read: true, write: true, exec: false };
  assert.equal(fileBackedRegionForAddress([peData, extraSec], 0x220250n), extraSec);
});

test('REG-ARM64-ADRP-MEM-NAME (B-R2-1/B-R2-2/B-R2-4): binary switch & patch clear branch targets, merge is O(1) on cache hit, and goToAddress handles mixed BigInt/Number bounds', async () => {
  const { CodeViewer } = await import('../js/viewer.js');
  const { App } = await import('../js/app.js');

  // B-R2-1: Switching binaries with the SAME region.id ('.text') must NOT leak old branch targets.
  const v = Object.create(CodeViewer.prototype);
  v.vp = { scrollTop: 0 };
  v.pool = [];
  v.variableNavigation = 0;
  v._abortVariableNavigation = () => {};
  v.variableIndex = { configureRegion: () => {} };
  v._setTotalRows = () => {};
  v._recomputeWindow = () => {};
  v.invalidate = () => {};
  v.onRangeChange = () => {};
  v.fixedInstructionSize = () => 4;
  v.mode = 'asm';
  v.symbols = { nameAt: () => null, isFunctionStart: () => false };
  v.backend = { gen: 1, peek: () => null };
  const regA = { id: '.text', vmAddr: 0x1000n, size: 0x200n, exec: true };
  v.setRegion(regA);
  const chunkA = { mn: ['b'], ops: ['0x1040'] };
  assert.equal(v._isBranchTarget(0x1040n, chunkA), true);

  // B-R2-2: Repeated cache-hit calls do NOT re-iterate/re-add into _regionBranchTargets.
  let addCalls = 0;
  const origAdd = v._regionBranchTargets.add.bind(v._regionBranchTargets);
  v._regionBranchTargets.add = (x) => { addCalls += 1; return origAdd(x); };
  v._asmBranchTargets(chunkA);
  v._asmBranchTargets(chunkA);
  assert.equal(addCalls, 0, 'cache-hit _asmBranchTargets must not re-add into _regionBranchTargets');

  // Now open Binary B with a new region object having the SAME id '.text' and backend.gen = 2.
  v.backend = { gen: 2, peek: () => null };
  const regB = { id: '.text', vmAddr: 0x1000n, size: 0x200n, exec: true };
  v.setRegion(regB);
  assert.equal(v._isBranchTarget(0x1040n, { mn: ['nop'], ops: [''] }), false, 'branch target from Binary A must not leak into Binary B');

  // Live patch invalidation via clearBranchTargets() clears stale branch targets.
  v._asmBranchTargets(chunkA);
  assert.equal(v._isBranchTarget(0x1040n, { mn: ['nop'], ops: [''] }), true);
  v.clearBranchTargets();
  assert.equal(v._isBranchTarget(0x1040n, { mn: ['nop'], ops: [''] }), false, 'clearBranchTargets must drop stale targets after live patch edits');

  // B-R2-4: goToAddress handles mixed Number vmAddr + BigInt size without TypeError.
  const app = Object.create(App.prototype);
  const mixedReg = { id: '.data', vmAddr: 0x220000, size: 0x100n, exec: false, read: true, write: true };
  let jumpedTo = null;
  app.store = { get: (k) => (k === 'currentRegion' ? mixedReg : k === 'regions' ? [mixedReg] : null) };
  app.viewer = { goToAddress: (a) => { jumpedTo = a; return true; } };
  app.navigation = { visit: () => {} };
  app.navigationEntry = (a) => ({ addr: a });
  assert.equal(app.goToAddress(0x220010n, { history: false }), true);
  assert.equal(jumpedTo, 0x220010n);
});

test('REG-ARM64-ADRP-MEM-NAME (A->B-2): direct bl callTarget in semantic model suppresses fall-through ADRP+LDR pairing', async () => {
  const { CodeViewer } = await import('../js/viewer.js');
  const v = Object.create(CodeViewer.prototype);
  v.pool = [];
  v.invalidate = () => {};
  v.region = { id: '.text', vmAddr: 0x100000n, size: 0x1000n, exec: true };
  v.symbols = { nameAt: () => null, isFunctionStart: () => false };
  v.backend = { gen: 1, peek: () => null };
  v.mode = 'asm';

  const model = {
    blocks: [
      {
        instructions: [
          { addr: 0x100000n, mn: 'bl', callTarget: 0x100084n, branchTarget: null },
        ],
      },
    ],
  };
  v.setBlockOverlay('.text', new Map([[0, { id: 0 }]]), model);
  const chunk = { mn: ['adrp', 'ldr'], ops: ['x8, #0x220000', 'w9, [x8, #0x438]'] };
  assert.equal(v._isBranchTarget(0x100084n, chunk), true, 'direct bl callTarget must be treated as a control-flow target');
  const res = explain('ldr', 'w9, [x8, #0x438]', 0x100084n, {
    prev: { mn: 'adrp', ops: 'x8, #0x220000', address: 0x100080n },
    symbolFor: (a) => (BigInt(a) === 0x220438n ? 'g_counter' : null),
    isBranchTarget: (a) => v._isBranchTarget(a, chunk),
  });
  assert.equal(res.dataTarget, undefined, 'ADRP+LDR pairing must be suppressed at a direct bl call target');
});

