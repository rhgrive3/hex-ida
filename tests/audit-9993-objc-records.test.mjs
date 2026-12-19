// PR #9993 B198–200: tiny, synthetic Objective-C declarations.
// Top-level slots and child records have separate limits under #8691.
import test from 'node:test';
import assert from 'node:assert/strict';
import { methodList, parseObjcExtendedMetadata } from '../js/apple/objc-metadata.js';
import { buildAppleRuntimeIndex, resolveAppleCall } from '../js/apple/runtime.js';

function declarations() {
  const bytes = new Uint8Array(4096), view = new DataView(bytes.buffer);
  const word = (at, value) => view.setBigUint64(at, BigInt(value), true);
  const u32 = (at, value) => view.setUint32(at, value, true);
  const str = (at, text) => bytes.set(Buffer.from(text + '\0'), at);
  const read = async (addr, len) => bytes.subarray(Number(addr), Number(addr) + len);
  const slot = (at, count = 1) => ({ vmAddr: BigInt(at), size: BigInt(8 * count) });
  word(0x100, 0x200); word(0x108, 0x280);
  word(0x110, 0x300); word(0x118, 0x380);
  word(0x208, 0x600); word(0x288, 0x610);
  u32(0x240, 72); u32(0x2c0, 72);
  word(0x300, 0x620); word(0x380, 0x630);
  str(0x600, 'Printable'); str(0x610, 'Readable');
  str(0x620, 'Preview'); str(0x630, 'Archive');
  str(0x700, 'title'); str(0x720, 'v16@0:8');
  u32(0x400, 24); u32(0x404, 3);
  for (let i = 0; i < 3; i++) {
    word(0x408 + 24 * i, 0x700);
    word(0x410 + 24 * i, 0x720);
  }
  return { read, slot, word, u32 };
}

test('198 a temporarily unavailable selector is retried; successful strings are interned just once', async () => {
  const { read } = declarations();
  let selectors = 0, types = 0, admitted = 0;
  const get = async (addr, len) => {
    if (addr === 0x700n && ++selectors === 1) return null;
    if (addr === 0x720n) types++;
    return read(addr, len);
  };
  get.__objcExtended = {
    budget: { chargeRecords() { admitted++; return true; }, chargeStringBytes() { return true; } },
    names: new Map(), strings: new Map(),
  };
  const result = await methodList(get, 0x400n, 'Printable', false, 'protocol');
  assert.deepEqual(result.items.map(item => item.name), ['-[Printable title]', '-[Printable title]']);
  assert.deepEqual([selectors, types, admitted], [2, 1, 3]);
  assert.equal(result.completeness.invalidEntries, 1);
  assert.equal(result.completeness.complete, false);
});

test('198 every attempted method, including a missing selector, uses one record', async () => {
  const { read, word } = declarations();
  word(0x408, 0);
  let admissions = 0, reads = 0;
  const get = async (addr, len) => {
    if (len === 24) reads++;
    return read(addr, len);
  };
  get.__objcExtended = {
    budget: { chargeRecords: () => ++admissions <= 2, chargeStringBytes: () => true },
    names: new Map(), strings: new Map(),
  };
  const result = await methodList(get, 0x400n, 'Printable', false, 'protocol');
  assert.equal(reads, 2);
  assert.equal(result.completeness.scanned, 2);
  assert.equal(result.completeness.invalidEntries, 1);
  assert.equal(result.completeness.budgetExhausted, true);
  assert.equal(result.completeness.complete, false);
  assert.deepEqual(result.items.map(item => item.sel), ['title']);
});

for (const [id, sections, names] of [
  [198, slot => ({ protocolList: slot(0x100, 2) }), ['Printable', 'Readable']],
  [198, slot => ({ categoryList: slot(0x110, 2) }), ['Preview', 'Archive']],
  [199, slot => ({ protocolList: slot(0x100), categoryList: slot(0x110) }), ['Printable', 'Preview']],
]) {
  test(id + ' ' + names.join(' + ') + ' obey the shared top-level budget and exact bound', async () => {
    const { read, slot } = declarations();
    for (const limit of [1, 2]) {
      const result = await parseObjcExtendedMetadata(read, sections(slot), { pointerBytes: 8, maxObjcExtendedRecords: limit });
      assert.deepEqual([...result.protocols, ...result.categories].map(entry => entry.name), names.slice(0, limit));
      assert.equal(result.completeness.complete, limit === 2);
      assert.equal(!!result.completeness.budgetExhausted, limit === 1);
      if (limit === 1) assert.equal(result.completeness.budgetReason, 'objc-extended-metadata-record-budget');
    }
  });
}

for (const [kind, field] of [['empty', 'invalidEntries'], ['missing', 'unreadableSlots']]) {
  test('199 ' + kind + ' slots consume allowance even without a retained declaration', async () => {
    const { read, slot } = declarations();
    const result = await parseObjcExtendedMetadata(kind === 'empty' ? read : async () => null, {
      protocolList: slot(0x800, 4), categoryList: slot(0x110),
    }, { pointerBytes: 8, maxObjcExtendedRecords: 2 });
    assert.equal(result.completeness.complete, false);
    assert.equal(result.completeness.budgetExhausted, true);
    assert.equal(result.completeness.protocols[field], 2);
    assert.equal(result.completeness.protocols.budgetExhausted, true);
    assert.equal(result.completeness.categories.scanned, 0);
    assert.deepEqual(result.categories, []);
  });
}

test('199 bounded child output preserves its owner and never reports an incomplete prefix as complete', async () => {
  const { read, word, slot } = declarations();
  word(0x218, 0x400);
  for (const limit of [2, 3]) {
    const result = await parseObjcExtendedMetadata(read, { protocolList: slot(0x100) }, {
      pointerBytes: 8, maxObjcExtendedRecords: limit,
    });
    assert.equal(result.protocols.length, 1);
    assert.equal(result.protocols[0].name, 'Printable');
    assert.deepEqual(result.protocols[0].methods.map(row => row.sel), Array(limit).fill('title'));
    assert.equal(result.protocols[0].completeness.complete, limit === 3);
    assert.equal(result.completeness.complete, limit === 3);
    assert.equal(!!result.completeness.budgetExhausted, limit === 2);
  }
});

// B200: use two equally named declarations at distinct addresses. This makes
// a wrong class/instance fallback visible even when the label looks plausible.
function cardIndex() {
  return buildAppleRuntimeIndex({
    objc: {
      classes: [{ name: 'Card', superName: null, methods: [{ sel: 'title', addr: 8n }],
        classMethods: [{ sel: 'title', addr: 16n }] }],
      categories: [], protocols: [],
      runtimeCompleteness: {
        complete: true, classes: { complete: true }, categories: { complete: true }, protocols: { complete: true },
      },
    },
    selectorStubs: [{ address: 24n, selector: 'title' },
      { address: 32n, selector: 'title' }, { address: 32n, selector: 'name' }],
  });
}

test('200 unmatched optional pointer cannot erase an explicit message label or a resolved stub', () => {
  const index = cardIndex();
  for (const classMethod of [true, false]) {
    for (const target of [{ impTarget: 48n }, { functionPointer: 48n }]) {
      for (const reference of [{ selector: 'title' }, { stubAddress: 24n }]) {
        const result = resolveAppleCall(index, { kind: 'message', receiver: 'card', receiverType: 'Card',
          classMethod, ...target, ...reference });
        assert.equal(result.kind, 'message');
        assert.equal(result.message.text, '[card title]');
        assert.equal(result.resolved.imp, classMethod ? 16n : 8n);
        assert.equal(result.resolved.classMethod, classMethod);
      }
    }
  }
});

test('200 ambiguous message stub keeps both labels without selecting a declaration', () => {
  const result = resolveAppleCall(cardIndex(), {
    kind: 'message', stubAddress: 32n, receiver: 'card', classMethod: false, impTarget: 48n,
  });
  assert.equal(result.kind, 'message');
  assert.equal(result.message, null);
  assert.equal(result.resolved, null);
  assert.equal(result.selectorResolution.ambiguous, true);
  assert.deepEqual(result.candidates.map(c => c.selector).sort(), ['name', 'title']);
});

test('200 direct evidence with a contradictory method kind never borrows the other address', () => {
  const index = cardIndex();
  for (const classMethod of [false, true]) {
    for (const kind of ['imp', 'function-pointer']) {
      const result = resolveAppleCall(index, { runtime: 'objc', kind, selector: 'title',
        classMethod, receiverType: 'Card', target: classMethod ? 8n : 16n });
      assert.equal(result.kind, 'imp');
      assert.equal(result.text, null);
      assert.equal(result.resolved, null);
      assert.deepEqual(result.candidates, []);
    }
  }
});

test('200 matching direct declarations and named message entry points retain distinct labels', () => {
  const index = cardIndex();
  for (const classMethod of [false, true]) {
    const input = { runtime: 'objc', selector: 'title', receiver: 'card', receiverType: 'Card',
      classMethod, impTarget: classMethod ? 16n : 8n };
    const direct = resolveAppleCall(index, input);
    assert.equal(direct.kind, 'imp');
    assert.equal(direct.text, (classMethod ? '+' : '-') + '[Card title]');
    assert.equal(direct.resolved.imp, input.impTarget);
    const named = resolveAppleCall(index, { ...input, name: '_objc_msgSend' });
    assert.equal(named.kind, 'message');
    assert.equal(named.message.text, '[card title]');
    assert.equal(named.resolved.imp, input.impTarget);
  }
});
