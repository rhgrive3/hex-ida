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
