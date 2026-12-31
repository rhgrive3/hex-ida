import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyWasmUserOverlay,
  hasOverlayWork,
} from '../../js/decompiler/wasm-user-overlay.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OVERLAY_PATH = path.resolve(__dirname, '../../js/decompiler/wasm-user-overlay.js');

function makeSampleWasmResult() {
  const pseudocode = [
    'int64_t sub_1000(int64_t a1, int64_t a2)',
    '{',
    '    int64_t v1;',
    '    v1 = *(int32_t *)((uintptr_t)(a1) + 0x10);',
    '    sub_2000(a1, a2, 0xa1);',
    '    return v1;',
    '}',
  ].join('\n');

  const lines = [
    { kind: 'sig', indent: 0, text: 'int64_t sub_1000(int64_t a1, int64_t a2)', row: 0, addr: 0x1000n, address: 0x1000n, source: { addresses: [0x1000n], rows: [0] }, note: null },
    { kind: 'ctrl', indent: 0, text: '{', row: null, addr: null, address: null, source: { addresses: [], rows: [] }, note: null },
    { kind: 'decl', indent: 1, text: 'int64_t v1;', row: null, addr: null, address: null, source: { addresses: [], rows: [] }, note: null },
    { kind: 'stmt', indent: 1, text: 'v1 = *(int32_t *)((uintptr_t)(a1) + 0x10);', row: 1, addr: 0x1004n, address: 0x1004n, source: { addresses: [0x1004n], rows: [1] }, note: null },
    { kind: 'stmt', indent: 1, text: 'sub_2000(a1, a2, 0xa1);', row: 2, addr: 0x1008n, address: 0x1008n, source: { addresses: [0x1008n], rows: [2] }, note: null },
    { kind: 'stmt', indent: 1, text: 'return v1;', row: 3, addr: 0x100cn, address: 0x100cn, source: { addresses: [0x100cn], rows: [3] }, note: null },
    { kind: 'ctrl', indent: 0, text: '}', row: null, addr: null, address: null, source: { addresses: [], rows: [] }, note: null },
  ];

  const sourceMap = [
    { outputStartLine: 1, outputEndLine: 1, source: { addresses: [0x1000n], rows: [0] }, kind: 'sig' },
    { outputStartLine: 2, outputEndLine: 2, source: { addresses: [], rows: [] }, kind: 'ctrl' },
    { outputStartLine: 3, outputEndLine: 3, source: { addresses: [], rows: [] }, kind: 'decl' },
    { outputStartLine: 4, outputEndLine: 4, source: { addresses: [0x1004n], rows: [1] }, kind: 'stmt' },
    { outputStartLine: 5, outputEndLine: 5, source: { addresses: [0x1008n], rows: [2] }, kind: 'stmt' },
    { outputStartLine: 6, outputEndLine: 6, source: { addresses: [0x100cn], rows: [3] }, kind: 'stmt' },
    { outputStartLine: 7, outputEndLine: 7, source: { addresses: [], rows: [] }, kind: 'ctrl' },
  ];

  return { pseudocode, lines, sourceMap, wasmAccelerated: true };
}

test('INV-005 compliance: zero imports from js/targets/architecture/', () => {
  const src = fs.readFileSync(OVERLAY_PATH, 'utf8');
  assert.equal(/^\s*(?:import|export)\b[^;\n]*targets\/architecture/m.test(src), false);
  assert.equal(/\bimport\s*\([^)]*targets\/architecture/.test(src), false);
});

test('hasOverlayWork detects empty/null opts vs active notes/cxx/objc/beginner', () => {
  assert.equal(hasOverlayWork(), false);
  assert.equal(hasOverlayWork(null), false);
  assert.equal(hasOverlayWork({}), false);
  assert.equal(hasOverlayWork({
    notes: {
      names: new Map(),
      comments: new Map(),
      vars: new Map(),
      types: new Map(),
      structs: [],
      nameOf: () => null,
      typeOf: () => null,
      varName: () => null,
    },
  }), false);

  assert.equal(hasOverlayWork({ notes: { names: new Map([['0x1000', 'foo']]) } }), true);
  assert.equal(hasOverlayWork({ notes: { comments: new Map([[0x1004n, 'hi']]) } }), true);
  assert.equal(hasOverlayWork({ notes: { vars: new Map([['0x1000:a1', 'ctx']]) } }), true);
  assert.equal(hasOverlayWork({ notes: { types: new Map([['0x1000:ret', 'int']]) } }), true);
  assert.equal(hasOverlayWork({ notes: { structs: [{ name: 'S', members: [] }] } }), true);
  assert.equal(hasOverlayWork({ notes: { nameOf: () => 'foo' } }), true);
  assert.equal(hasOverlayWork({ notes: { typeOf: () => 'int' } }), true);
  assert.equal(hasOverlayWork({ notes: { varName: () => 'x' } }), true);
  assert.equal(hasOverlayWork({ cxxEvidence: { className: 'Player' } }), true);
  assert.equal(hasOverlayWork({ cxxEvidence: { receiver: { receiverRole: 'this' } } }), true);
  assert.equal(hasOverlayWork({ objcSyntax: 'c' }), true);
  assert.equal(hasOverlayWork({ objcSyntax: 'objc' }), false);
  assert.equal(hasOverlayWork({ beginner: true }), true);
  assert.equal(hasOverlayWork({ beginner: false }), false);
});

test('empty/null notes and null wasmResult are handled safely without mutation', () => {
  assert.equal(applyWasmUserOverlay(null, { beginner: true }), null);
  assert.equal(applyWasmUserOverlay(undefined, { beginner: true }), undefined);

  const sample = makeSampleWasmResult();
  const snap = JSON.stringify(sample, (_, v) => (typeof v === 'bigint' ? `${v}n` : v));
  const out = applyWasmUserOverlay(sample, {
    notes: {
      names: new Map(),
      comments: new Map(),
      vars: new Map(),
      types: new Map(),
      structs: [],
    },
  });
  assert.strictEqual(out, sample);
  assert.equal(JSON.stringify(sample, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)), snap);
});

test('standard Map/Array notes store: function name, callee rename, return type, var rename, var types, struct deref, comments', () => {
  const sample = makeSampleWasmResult();
  const notes = {
    names: new Map([
      [0x1000n, 'calc_player_hp'],
      ['0x2000', 'apply_damage'],
    ]),
    types: new Map([
      ['0x1000:ret', 'int32_t'],
      ['0x1000:a1', 'Player *'],
      ['0x1000:a2', 'uint32_t'],
      ['0x1000:v1', 'int32_t'],
    ]),
    vars: new Map([
      ['0x1000:a1', 'player'],
      ['0x1000:a2', 'damage'],
      ['0x1000:v1', 'hp'],
    ]),
    structs: [
      {
        name: 'Player',
        members: [
          { offset: 0x10, size: 4, type: 'int32_t', name: 'health' },
        ],
      },
    ],
    comments: new Map([
      [0x1004, 'read current HP'],
      ['0x1008', 'invoke damage handler'],
    ]),
  };

  const out = applyWasmUserOverlay(sample, { addr: 0x1000n, notes });

  assert.equal(out.lines.length, sample.lines.length);
  assert.equal(out.sourceMap.length, sample.sourceMap.length);
  assert.deepEqual(
    out.sourceMap.map((e) => [e.outputStartLine, e.outputEndLine]),
    sample.sourceMap.map((e) => [e.outputStartLine, e.outputEndLine]),
  );

  const expected = [
    'int32_t calc_player_hp(Player *player, uint32_t damage)',
    '{',
    '    int32_t hp;',
    '    hp = player->health; // read current HP',
    '    apply_damage(player, damage, 0xa1); // invoke damage handler',
    '    return hp;',
    '}',
  ].join('\n');

  assert.equal(out.pseudocode, expected);
  assert.equal(out.lines[0].text, 'int32_t calc_player_hp(Player *player, uint32_t damage)');
  assert.equal(out.lines[3].text, 'hp = player->health; // read current HP');
  assert.equal(out.lines[3].addr, 0x1004n);
  // Original sample must not be mutated
  assert.equal(sample.lines[0].text, 'int64_t sub_1000(int64_t a1, int64_t a2)');
});

test('method-based notes store (nameOf, typeOf, varName, comment) works identically and resists throwing callbacks', () => {
  const sample = makeSampleWasmResult();
  const notes = {
    nameOf(addr) {
      const n = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (n === 0x1000n) return 'update_entity';
      if (n === 0x2000n) return 'sync_state';
      return null;
    },
    typeOf(addr, slot) {
      const n = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (n !== 0x1000n) return null;
      if (slot === 'ret') return 'void';
      if (slot === 'a1') return 'Entity *';
      return null;
    },
    varName(addr, reg) {
      const n = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (n !== 0x1000n) return null;
      if (reg === 'a1') return 'ent';
      return null;
    },
    comment(addr) {
      const n = typeof addr === 'bigint' ? addr : BigInt(addr);
      if (n === 0x1004n) throw new Error('simulated store failure');
      return n === 0x100cn ? 'done' : null;
    },
  };

  const out = applyWasmUserOverlay(sample, { addr: 0x1000n, notes });
  assert.match(out.pseudocode, /^void update_entity\(Entity \*ent, int64_t a2\)/);
  assert.match(out.pseudocode, /sync_state\(ent, a2, 0xa1\);/);
  assert.match(out.pseudocode, /return v1; \/\/ done/);
});

test('BigInt, hex string (upper/lower/padded), and number address keys all resolve consistently', () => {
  const sample = makeSampleWasmResult();
  const notes = {
    names: new Map([
      ['0X00001000', 'fn_hex_upper'],
      [0x2000, 'callee_num'],
    ]),
    vars: new Map([
      ['4096:a1', 'arg_dec'],
      ['0x001000:a2', 'arg_hex'],
    ]),
    comments: new Map([
      [0x1004n, 'bigint key'],
      ['4104', 'decimal string key'],
      [0x100c, 'number key'],
    ]),
  };

  const out = applyWasmUserOverlay(sample, { addr: '0x1000', notes });
  assert.match(out.pseudocode, /fn_hex_upper\(int64_t arg_dec, int64_t arg_hex\)/);
  assert.match(out.pseudocode, /callee_num\(arg_dec, arg_hex, 0xa1\); \/\/ decimal string key/);
  assert.match(out.pseudocode, /\/\/ bigint key/);
  assert.match(out.pseudocode, /return v1; \/\/ number key/);
});

test('strict identifier boundary safety: never renames inside strings, comments, hex literals, sub-words, or member fields', () => {
  const pseudocode = [
    'int64_t sub_1000(int64_t a1, int64_t a10)',
    '{',
    '    const char *msg = "a1 sub_2000 0xa1 \\"a1\\"";',
    '    /* multi-line block comment with a1',
    '       and sub_2000 inside comment */',
    '    int64_t x = a1 + a10 + my_a1 + 0xa1 + obj->a1 + s.a1; // trailing a1 sub_2000',
    '    return sub_2000(a1);',
    '}',
  ].join('\n');

  const notes = {
    names: new Map([[0x2000n, 'renamed_fn']]),
    vars: new Map([['0x1000:a1', 'ctx']]),
  };

  const out = applyWasmUserOverlay({ pseudocode }, { addr: 0x1000n, notes });
  const lines = out.pseudocode.split('\n');
  assert.equal(lines[0], 'int64_t sub_1000(int64_t ctx, int64_t a10)');
  assert.equal(lines[2], '    const char *msg = "a1 sub_2000 0xa1 \\"a1\\"";');
  assert.equal(lines[3], '    /* multi-line block comment with a1');
  assert.equal(lines[4], '       and sub_2000 inside comment */');
  assert.equal(lines[5], '    int64_t x = ctx + a10 + my_a1 + 0xa1 + obj->a1 + s.a1; // trailing a1 sub_2000');
  assert.equal(lines[6], '    return renamed_fn(ctx);');
});

test('struct field deref rewriting supports multiple cast patterns, zero-offset, LHS and RHS, and skips strings/comments', () => {
  const pseudocode = [
    'void sub_3000(int64_t a1)',
    '{',
    '    *(int32_t *)(a1) = 1;',
    '    *(int32_t *)(a1 + 0x8) = *(int32_t *)((uintptr_t)(a1) + 12);',
    '    *(uint64_t *)((char *)a1 + 0x10) = 0;',
    '    const char *s = "*(int32_t *)(a1 + 0x8)"; // *(int32_t *)(a1 + 0x8)',
    '}',
  ].join('\n');

  const notes = {
    types: new Map([['0x3000:a1', 'struct Node *']]),
    structs: [
      {
        name: 'Node',
        members: [
          { offset: 0, name: 'tag' },
          { offset: 8, name: 'left' },
          { offset: 12, name: 'right' },
          { offset: 16, name: 'next' },
        ],
      },
    ],
  };

  const out = applyWasmUserOverlay({ pseudocode }, { addr: 0x3000n, notes });
  const lines = out.pseudocode.split('\n');
  assert.equal(lines[0], 'void sub_3000(struct Node *a1)');
  assert.equal(lines[2], '    a1->tag = 1;');
  assert.equal(lines[3], '    a1->left = a1->right;');
  assert.equal(lines[4], '    a1->next = 0;');
  assert.equal(lines[5], '    const char *s = "*(int32_t *)(a1 + 0x8)"; // *(int32_t *)(a1 + 0x8)');
});

test('C++ evidence renames receiver to this, types it with className, and rewrites member offsets', () => {
  const pseudocode = [
    'int32_t sub_4000(int64_t a1, int32_t a2)',
    '{',
    '    *(int32_t *)((uintptr_t)(a1) + 0x18) += a2;',
    '    return *(int32_t *)(a1 + 24);',
    '}',
  ].join('\n');

  const cxxEvidence = {
    className: 'Widget',
    receiver: { receiverRole: 'this', abiBinding: { register: 'x0', argumentIndex: 0 } },
    members: [
      { offsetBytes: 24n, name: 'm_width', accessProven: true },
    ],
  };

  const out = applyWasmUserOverlay({ pseudocode }, { addr: 0x4000n, cxxEvidence });
  const expected = [
    'int32_t sub_4000(Widget *this, int32_t a2)',
    '{',
    '    this->m_width += a2;',
    '    return this->m_width;',
    '}',
  ].join('\n');
  assert.equal(out.pseudocode, expected);
});

test('C++ evidence handles x0 receiver directly and respects explicit user varName override', () => {
  const pseudocode = [
    'int64_t sub_4100(int64_t x0)',
    '{',
    '    return *(int64_t *)(x0 + 8);',
    '}',
  ].join('\n');

  const out = applyWasmUserOverlay({ pseudocode }, {
    addr: 0x4100n,
    cxxEvidence: {
      receiver: { receiverRole: 'this', abiBinding: { register: 'x0' } },
      members: [{ offset: 8, fieldName: 'vptr' }],
    },
  });
  assert.match(out.pseudocode, /sub_4100\(int64_t this\)/);
  assert.match(out.pseudocode, /return this->vptr;/);

  const outOverride = applyWasmUserOverlay({ pseudocode }, {
    addr: 0x4100n,
    notes: { vars: new Map([['0x4100:x0', 'selfObj']]) },
    cxxEvidence: {
      className: 'Actor',
      receiver: { receiverRole: 'this', abiBinding: { register: 'x0' } },
      members: [{ offset: 8, fieldName: 'vptr' }],
    },
  });
  assert.match(outOverride.pseudocode, /sub_4100\(Actor \*selfObj\)/);
  assert.match(outOverride.pseudocode, /return selfObj->vptr;/);
});

test('ObjC C syntax (objcSyntax === "c") rewrites bracket sends including nested, multi-key, and ternary args while preserving C subscripts/strings/comments', () => {
  const pseudocode = [
    'id sub_5000(id a1, id a2, int *arr, int flag)',
    '{',
    '    int x = arr[0] + ((int *)arr)[1];',
    '    id obj = [[NSString alloc] initWithUTF8String:"[a1 ignored:1]"];',
    '    [a1 setObject:flag ? obj : a2 forKey:a2]; // [a1 commentCall]',
    '    return [obj copy];',
    '}',
  ].join('\n');

  const out = applyWasmUserOverlay({ pseudocode }, { objcSyntax: 'c' });
  const lines = out.pseudocode.split('\n');
  assert.equal(lines[2], '    int x = arr[0] + ((int *)arr)[1];');
  assert.equal(lines[3], '    id obj = objc_msgSend(objc_msgSend(NSString, "alloc"), "initWithUTF8String:", "[a1 ignored:1]");');
  assert.equal(lines[4], '    objc_msgSend(a1, "setObject:forKey:", flag ? obj : a2, a2); // [a1 commentCall]');
  assert.equal(lines[5], '    return objc_msgSend(obj, "copy");');
});

test('Beginner mode adds concise Japanese comments on entry, deref, loop, and return without breaking C syntax', () => {
  const pseudocode = [
    'int32_t sub_6000(int32_t *a1, int32_t n)',
    '{',
    '    int32_t sum = 0;',
    '    int32_t i = 0;',
    '    while (i < n) {',
    '        sum += *(int32_t *)(a1 + i);',
    '        i += 1;',
    '    }',
    '    return sum;',
    '}',
  ].join('\n');

  const out = applyWasmUserOverlay({ pseudocode }, { beginner: true });
  const lines = out.pseudocode.split('\n');
  assert.match(lines[1], /^\{ \/\/ 関数の開始:/);
  assert.match(lines[4], /while \(i < n\) \{ \/\/ ループ:/);
  assert.match(lines[5], /sum \+= \*\(int32_t \*\)\(a1 \+ i\); \/\/ メモリの参照:/);
  assert.match(lines[8], /return sum; \/\/ 呼び出し元へ結果を返して関数を終了します/);
  const opens = (out.pseudocode.match(/\{/g) || []).length;
  const closes = (out.pseudocode.match(/\}/g) || []).length;
  assert.equal(opens, closes);
});

test('multi-variable local declarations preserve line count when one variable has a type override', () => {
  const sample = {
    pseudocode: [
      'void sub_7000(void)',
      '{',
      '    int64_t v1, v2, v3;',
      '    return;',
      '}',
    ].join('\n'),
    lines: [
      { kind: 'sig', indent: 0, text: 'void sub_7000(void)', addr: 0x7000n },
      { kind: 'ctrl', indent: 0, text: '{', addr: null },
      { kind: 'decl', indent: 1, text: 'int64_t v1, v2, v3;', addr: null },
      { kind: 'stmt', indent: 1, text: 'return;', addr: 0x7004n },
      { kind: 'ctrl', indent: 0, text: '}', addr: null },
    ],
    sourceMap: [
      { outputStartLine: 1, outputEndLine: 1, source: { addresses: [0x7000n], rows: [0] }, kind: 'sig' },
      { outputStartLine: 2, outputEndLine: 2, source: { addresses: [], rows: [] }, kind: 'ctrl' },
      { outputStartLine: 3, outputEndLine: 3, source: { addresses: [], rows: [] }, kind: 'decl' },
      { outputStartLine: 4, outputEndLine: 4, source: { addresses: [0x7004n], rows: [1] }, kind: 'stmt' },
      { outputStartLine: 5, outputEndLine: 5, source: { addresses: [], rows: [] }, kind: 'ctrl' },
    ],
  };

  const out = applyWasmUserOverlay(sample, {
    addr: 0x7000n,
    notes: { types: new Map([['0x7000:v2', 'double']]) },
  });
  assert.equal(out.pseudocode.split('\n').length, 5);
  assert.equal(out.lines.length, 5);
  assert.equal(out.lines[2].text, 'double v2; int64_t v1, v3;');
});

test('sourceMap-only address comments work even with prelude lines', () => {
  const sample = {
    pseudocode: [
      '/* generated by wasm */',
      'int64_t sub_8000(int64_t a1)',
      '{',
      '    return a1 + 1;',
      '}',
    ].join('\n'),
    sourceMap: [
      { outputStartLine: 1, outputEndLine: 1, source: { addresses: [0x8000n], rows: [0] }, kind: 'sig' },
      { outputStartLine: 2, outputEndLine: 2, source: { addresses: [], rows: [] }, kind: 'ctrl' },
      { outputStartLine: 3, outputEndLine: 3, source: { addresses: [0x8004n], rows: [1] }, kind: 'stmt' },
      { outputStartLine: 4, outputEndLine: 4, source: { addresses: [], rows: [] }, kind: 'ctrl' },
    ],
  };

  const out = applyWasmUserOverlay(sample, {
    notes: { comments: new Map([[0x8004n, 'increment argument']]) },
  });
  assert.equal(out.pseudocode.split('\n')[3], '    return a1 + 1; // increment argument');
});

test('combined overlay (user notes + C++ evidence + ObjC C syntax + beginner mode) is deterministic', () => {
  const sample = {
    pseudocode: [
      'void *sub_9000(int64_t a1, id a2)',
      '{',
      '    id res = [a2 describeWithValue:*(int32_t *)(a1 + 0x4)];',
      '    return res;',
      '}',
    ].join('\n'),
    lines: [
      { kind: 'sig', indent: 0, text: 'void *sub_9000(int64_t a1, id a2)', addr: 0x9000n, note: null },
      { kind: 'ctrl', indent: 0, text: '{', addr: null, note: null },
      { kind: 'stmt', indent: 1, text: 'id res = [a2 describeWithValue:*(int32_t *)(a1 + 0x4)];', addr: 0x9004n, note: null },
      { kind: 'stmt', indent: 1, text: 'return res;', addr: 0x9008n, note: null },
      { kind: 'ctrl', indent: 0, text: '}', addr: null, note: null },
    ],
  };

  const opts = {
    addr: 0x9000n,
    notes: {
      names: new Map([[0x9000n, 'format_score']]),
      comments: new Map([[0x9004n, 'format via ObjC']]),
    },
    cxxEvidence: {
      className: 'Score',
      members: [{ offset: 4, name: 'points' }],
    },
    objcSyntax: 'c',
    beginner: true,
  };

  const out1 = applyWasmUserOverlay(sample, opts);
  const out2 = applyWasmUserOverlay(sample, opts);
  assert.deepEqual(out1, out2);

  const lines = out1.pseudocode.split('\n');
  assert.equal(lines[0], 'void *format_score(Score *this, id a2)');
  assert.match(lines[1], /^\{ \/\/ 関数の開始:/);
  assert.match(lines[2], /id res = objc_msgSend\(a2, "describeWithValue:", this->points\); \/\/ format via ObjC \| メモリの参照:/);
  assert.match(lines[3], /return res; \/\/ 呼び出し元へ結果を返して関数を終了します/);
});

// #9993 B271, batch 8: the overlay receives already-rendered text. A variable
// rename must not change the type occupying a different part of the signature.
// An override on a line containing a block marker must not damage the comment.
function checkDisplayNameCase(before, expected, renames, overrides) {
  const lines = before.split('\n').map((text, row) => ({
    kind: row === 0 ? 'sig' : text.startsWith('    ') ? 'decl' : 'ctrl',
    indent: text.startsWith('    ') ? 1 : 0, text: text.trimStart(), row, note: '保持' + row,
  }));
  const sourceMap = lines.map(({ kind, row }) => ({
    kind, outputStartLine: row + 1, outputEndLine: row + 1, source: { rows: [row] },
  }));
  const expectedLines = expected.split('\n').map((text, row) => ({ ...lines[row], text: text.trimStart() }));
  for (const mode of ['map', 'methods', 'lines']) {
    const vars = new Map(Object.entries(renames));
    const types = new Map(Object.entries(overrides));
    const notes = mode === 'methods'
      ? { varName: (_, key) => vars.get(key), typeOf: (_, key) => types.get(key) }
      : { vars, types };
    const input = { lines, sourceMap, caption: 'fixed' };
    if (mode !== 'lines') input.pseudocode = before;
    const original = structuredClone(input);
    const output = applyWasmUserOverlay(input, { addr: 100n, notes });
    assert.deepEqual(input, original, mode);
    assert.deepEqual([...vars], Object.entries(renames), mode);
    assert.deepEqual([...types], Object.entries(overrides), mode);
    assert.equal(output.pseudocode, expected, mode);
    assert.deepEqual(output.lines, expectedLines, mode);
    assert.deepEqual(output.sourceMap, original.sourceMap, mode);
    assert.equal(output.caption, 'fixed', mode);
  }
}

function checkSignature(label, before, expected, vars, types = {}, body = '    int local;', expectedBody = body) {
  test('#9993 B271: ' + label, () => {
    checkDisplayNameCase('int show(' + before + ')\n{\n' + body + '\n}',
      'int show(' + expected + ')\n{\n' + expectedBody + '\n}', vars, types);
  });
}

checkSignature('same-name type and argument', 'Widget Widget, const Widget *other',
  'Widget tile, const Widget *other', { Widget: 'tile' }, {}, '    return Widget;', '    return tile;');
checkSignature('pointer parameter only', 'Widget *v, const Widget *other',
  'Widget *named, const Widget *other', { Widget: 'tile', v: 'named' });
checkSignature('distinct type tags', 'struct Widget *v, enum Widget j',
  'struct Widget *named, enum Widget j', { Widget: 'tile', v: 'named' });
checkSignature('qualified parameter', 'const Widget *Widget', 'const Widget *tile', { Widget: 'tile' });
checkSignature('two arrays', 'Widget a[4], Widget Widget[2]', 'Widget a[4], Widget tile[2]', { Widget: 'tile' });
checkSignature('array expression and ellipsis', 'Widget *v[Widget], ...',
  'Widget *named[Widget], ...', { Widget: 'tile', v: 'named' });
checkSignature('nested type commas', 'Foo<int, Widget> *v, Widget x',
  'Foo<int, Widget> *named, Widget x', { Widget: 'tile', v: 'named' });
checkSignature('type-only collision', 'Widget v, Widget *other', 'Widget v, Widget *other', { Widget: 'tile' });
checkSignature('partial names', 'Widget value, Widget value2', 'Widget count, Widget value2', { value: 'count' });
checkSignature('type replacement and rename', 'Widget value', 'Amount count',
  { Widget: 'tile', value: 'count' }, { value: 'Amount' });
checkSignature('untyped parameter', 'v, v2', 'named, v2', { v: 'named' });
checkSignature('varargs', 'int value, ...', 'int count, ...', { value: 'count' });
for (const [label, params] of [['no parameter names', 'unsigned int'], ['void list', 'void'], ['empty list', '']]) {
  checkSignature(label, params, params, { local: 'tag' }, {}, '    int local;', '    int tag;');
}
checkSignature('no user rename', 'Widget *v, Widget v2', 'Widget *v, Widget v2',
  {}, { local: 'Count' }, '    int local;', '    Count local;');

for (const [label, body, expected = body] of [
  ['inline comment', '    int field = 5 /*keep*/;'],
  ['block before line comment', '    int field = 5 /*keep*/; // label'],
  ['multiple declarators with comment', '    int field = 5 /*keep*/ , tag = 9;'],
  ['inside block followed by valid line', '    /* previous\n    int field = 5 */;\n    int tag = 6;',
    '    /* previous\n    int field = 5 */;\n    Count tag = 6;'],
  ['real block across lines', '    /* previous\n    int field;\n    */\n    int tag;',
    '    /* previous\n    int field;\n    */\n    Count tag;'],
  ['marker in string opener', '    int field = "/*";'],
  ['marker in string closer', '    int field = "*/";'],
  ['line comment opener is inert', '    int field = 5; // keep /*\n    int tag = 1;',
    '    Widget field = 5; // keep /*\n    Count tag = 1;'],
  ['line comment closer is inert', '    int field = 5; // */', '    Widget field = 5; // */'],
  ['trailing block', '    int field; /* caption */'],
  ['normal multi', '    int field = 7, tag = 8;', '    Widget field = 7; Count tag = 8;'],
  ['normal array', '    int field[4];', '    Widget field[4];'],
]) {
  checkSignature(label, 'void', 'void', {}, { field: 'Widget', tag: 'Count' }, body, expected);
}

// #9993 B269, batch 5: user-supplied display labels and commented selectors.
// The newer capture-list checks must exclude non-messages without blocking a
// legitimate receiver whose nested expression contains a comma.
const reservedDisplayNames = (
  'auto break case char const continue default do double else enum extern float for goto if inline ' +
  'int long register restrict return short signed sizeof static struct switch typedef union unsigned ' +
  'void volatile while _Bool _Complex _Imaginary bool true false NULL nil nullptr class namespace template'
).split(' ');

test('#9993 B269: reserved names cannot replace a parameter or its references', () => {
  const text = 'int show(int v)\n{\n    return v;\n}';
  for (const word of reservedDisplayNames) {
    checkDisplayNameCase(text, text, { v: '  ' + word + '  ' }, {});
  }
});

test('#9993 B269: whole identifiers only, not keyword prefixes', () => {
  for (const word of reservedDisplayNames) {
    const name = word + '_caption';
    checkDisplayNameCase('int show(int v)\n{\n    return v;\n}',
      'int show(int ' + name + ')\n{\n    return ' + name + ';\n}', { v: name }, {});
  }
});

test('#9993 B269: unnamed type keywords are not variable slots', () => {
  for (const p of ['int', 'unsigned int', 'signed char', 'long long', 'const bool', 'const _Bool', 'double']) {
    const text = 'int show(' + p + ')\n{\n}';
    checkDisplayNameCase(text, text, {}, { [p.split(' ').at(-1)]: 'Amount' });
  }
  checkDisplayNameCase('int show(Widget v, int Widget)\n{\n    return Widget;\n}',
    'int show(Widget title, int spot)\n{\n    return spot;\n}', { Widget: 'spot', v: 'title' }, {});
});

function checkSelectorLabel(expression, expected = expression) {
  const wrap = s => 'int show(void)\n{\n    ' + s + ';\n}';
  const input = { pseudocode: wrap(expression) };
  assert.equal(applyWasmUserOverlay(input, { objcSyntax: 'c' }).pseudocode, wrap(expected), expression);
  assert.equal(applyWasmUserOverlay(input, {}).pseudocode, wrap(expression), expression);
  assert.deepEqual(input, { pseudocode: wrap(expression) });
}

test('#9993 B269: receiver and label can be separated by adjacent comments', () => {
  for (const gap of [' ', '\t', '/*a*/', ' /*a*/', '/*a*/ ', '/*a*//*b*/', '\t/*a*/ /*b*/\t', '/* ] ? : */']) {
    checkSelectorLabel('[box' + gap + 'title]', 'objc_msgSend(box, "title")');
    checkSelectorLabel('[box' + gap + 'set:x forKey:y]', 'objc_msgSend(box, "set:forKey:", x, y)');
  }
  checkSelectorLabel('[(choose(a, b))/*ok*/title]', 'objc_msgSend((choose(a, b)), "title")');
  checkSelectorLabel('[(x /*nested*/ + y) title]', 'objc_msgSend((x /*nested*/ + y), "title")');
  checkSelectorLabel('[[box/*node*/child] /*outer*/title]', 'objc_msgSend(objc_msgSend(box, "child"), "title")');
  checkSelectorLabel('["/*literal*/" /*bad:*/name]', 'objc_msgSend("/*literal*/", "name")');
});

test('#9993 B269: a real next selector after */ wins over fake labels inside the comment', () => {
  for (const gap of ['/**/', '/* fake: ]*/', '/*one*//*two*/', '/* ? : */', '/*( { [*/']) {
    checkSelectorLabel('[box set:x' + gap + 'forKey:y]', 'objc_msgSend(box, "set:forKey:", x' + gap + ', y)');
  }
  checkSelectorLabel('[box set:choice ? a : b/*]*/forKey:y]', 'objc_msgSend(box, "set:forKey:", choice ? a : b/*]*/, y)');
  checkSelectorLabel('[box set:"/*x:*/"/*gap*/forKey:"key"]', 'objc_msgSend(box, "set:forKey:", "/*x:*/"/*gap*/, "key")');
  checkSelectorLabel('[box set:[other /*inner*/ name]/*x*/forKey:k]',
    'objc_msgSend(box, "set:forKey:", objc_msgSend(other, "name")/*x*/, k)');
});

test('#9993 B269: malformed labels, quoted text, comments and array subscripts stay literal', () => {
  for (const expr of ['[box /* broken title]', '[box set:x /* broken]', '[box /**/]', '[box/*a*/]',
    '[box value:]', 'table[i /*preserve*/ + j]', '"[box/*tag*/title]"', '/* [box title] */',
    'value // [box title]']) {
    checkSelectorLabel(expr);
  }
});

test('#9993 B269: keep capture lists and partial capture text out of the selector display', () => {
  for (const expr of ['[left, right]() { return left; }', '[left, right]', '[left,/*note*/right]',
    '[= /*note*/ item]', '[&/*note*/item]', '[=, &item]() { return item; }']) {
    checkSelectorLabel(expr);
  }
});

// #9993 B272: only the supplied display text and its one-based line labels.
test('#9993 B272: note placement follows the displayed signature, or absolute rows without one', () => {
  for (const n of [0, 1, 3]) {
    const title = Array.from({ length: n }, (_, i) => '// title ' + i);
    for (const anchor of [null, n + 1, 1, ...(n ? [19] : [])]) {
      const raw = [...title, 'int show(void)', '{', '    red;', '    green;', '    blue;', '}'];
      const at = anchor ?? n + 1;
      const sourceMap = [
        ...(anchor == null ? [] : [{ kind: 'sig', outputStartLine: anchor }]),
        { kind: 'stmt', outputStartLine: at + 2, outputEndLine: at + 3, source: { addresses: [41, '41'] } },
        { kind: 'stmt', outputStartLine: at + 3, source: { addresses: [42] } },
      ];
      const input = { pseudocode: raw.join('\n'), sourceMap };
      const before = structuredClone(input);
      const out = applyWasmUserOverlay(input, { notes: { comments: new Map([[41n, '赤'], [42n, 'green']]) } });
      raw[n + 2] += ' // 赤';
      raw[n + 3] += ' // green';
      assert.equal(out.pseudocode, raw.join('\n'), 'title=' + n + ', anchor=' + anchor);
      assert.deepEqual(out.sourceMap, before.sourceMap);
      assert.deepEqual(input, before);
    }
  }
});

test('#9993 B272: cast labels and control headings do not turn into array suffixes', () => {
  const wrap = value => 'int show(void)\n{\n    ' + value + ';\n}';
  for (const prefix of ['(Widget *)', 'return (id)', 'case (long long) ', 'else (unsigned int)',
    'if (visible(")")) ', 'for (;;) ', 'while (ready()) ', 'switch (item) ']) {
    const input = { pseudocode: wrap(prefix + '[box count]') };
    assert.equal(applyWasmUserOverlay(input, { objcSyntax: 'c' }).pseudocode,
      wrap(prefix + 'objc_msgSend(box, "count")'), prefix);
  }
  for (const prefix of ['items()', 'a[i]', '(p + 1)', '(item)', 'return (choice)', 'else (value)', 'case (key)']) {
    const text = wrap(prefix + '[box count]');
    assert.equal(applyWasmUserOverlay({ pseudocode: text }, { objcSyntax: 'c' }).pseudocode, text);
  }
});

test('#9993 B272: explicit prelude aliases work in both nested arguments and receivers', () => {
  for (const alias of ['typedef int FruitType;', 'typedef Widget *FruitType;', 'typedef id /* label */ FruitType;']) {
    const heading = [alias, 'int show(void)', '{'];
    const raw = [...heading, '    [box set:(FruitType)[box count]];',
      '    [(FruitType)[box count] title];', '    return (FruitType)[box count];', '}'];
    const expected = [...heading, '    objc_msgSend(box, "set:", (FruitType)objc_msgSend(box, "count")); // count',
      '    objc_msgSend((FruitType)objc_msgSend(box, "count"), "title");',
      '    return (FruitType)objc_msgSend(box, "count");', '}'];
    const lines = raw.map((text, row) => ({ row, indent: text.startsWith('    ') ? 1 : 0,
      text: text.trimStart(), kind: row === 1 ? 'sig' : 'other' }));
    const input = { lines, sourceMap: [{ kind: 'sig', outputStartLine: 2 },
      { kind: 'stmt', outputStartLine: 4, source: { addresses: [41] } }] };
    const before = structuredClone(input);
    const out = applyWasmUserOverlay(input, { objcSyntax: 'c', notes: { comments: new Map([[41n, 'count']]) } });
    assert.equal(out.pseudocode, expected.join('\n'));
    assert.deepEqual(out.lines, lines.map((l, i) => ({ ...l, text: expected[i].trimStart() })));
    assert.deepEqual(input, before);
    assert.equal(applyWasmUserOverlay({ pseudocode: raw.join('\n') }, {}).pseudocode, raw.join('\n'));
  }
});

test('#9993 B272: hidden, conditional or shadowed aliases do not disambiguate a bare name', () => {
  const alias = 'typedef int FruitType;';
  for (const [pre, param = 'void', local = ''] of [
    ['// ' + alias], ['/*\n' + alias + '\n*/'], ['#if 0\n' + alias + '\n#endif'], ['typedef int FruitTypeOther;'],
    [alias, 'int FruitType'], [alias, 'int (*FruitType)()'], [alias, 'void', '    int FruitType[3];\n'],
    [alias, 'void', '    int /* local */ FruitType;\n'],
  ]) {
    const raw = pre + '\nint show(' + param + ')\n{\n' + local + '    (FruitType)[box count];\n}';
    assert.equal(applyWasmUserOverlay({ pseudocode: raw }, { objcSyntax: 'c' }).pseudocode, raw);
  }
});

test('#9993 B272: only declarations, not member names or label mentions, shadow a type', () => {
  const wrap = (lead, params, cast) => [
    'typedef int FruitType;', 'int show(' + params + ')', '{', '    ' + lead, '    return (FruitType)' + cast + ';', '}',
  ].join('\n');
  for (const [lead, params = 'void', shadowed = false] of [
    ['box.FruitType = 1;'], ['read(box.FruitType, label);'], ['page->/* label */FruitType;'],
    ['goto /* label */ FruitType;'], ['FruitType:'], ['output = sizeof(FruitType);'],
    ['/*\n    int FruitType;\n    */'], ['label("int FruitType;");'], ['FruitType item;'], ['item;', 'FruitType item'],
    ['int /* split\n    */ FruitType;', 'void', true], ['int (*FruitType)[3];', 'void', true],
    ['item;', 'int FruitType /* note */', true], ['int a, /* note */ FruitType;', 'void', true],
  ]) {
    const raw = wrap(lead, params, '[box count]');
    const expected = shadowed ? raw : wrap(lead, params, 'objc_msgSend(box, "count")');
    assert.equal(applyWasmUserOverlay({ pseudocode: raw }, { objcSyntax: 'c' }).pseudocode, expected, lead);
  }
});

test('#9993 B272: a long comment keeps only the surrounding declaration visible', () => {
  const visible = '    (FruitType)[box count];';
  const rendered = '    (FruitType)objc_msgSend(box, "count");';
  for (const [start, filler, end, after] of [
    ['int /*', '    */ /*', '*/ FruitType;', visible],
    ['int FruitType; /*', '    note', '*/', visible],
    ['int /*', '    int FruitType;', '*/ item;', rendered],
    ['/*', '    int FruitType;', '*/', rendered],
  ]) {
    const lines = ['typedef int FruitType;', 'int show(void)', '{', start, ...Array(512).fill(filler), end, visible, '}'];
    const input = { pseudocode: lines.join('\n') };
    lines[lines.length - 2] = after;
    assert.equal(applyWasmUserOverlay(input, { objcSyntax: 'c' }).pseudocode, lines.join('\n'));
  }
});

// #9993 B270: display text, notes and source labels, not executable output.
test('#9993 B270: preserve the entire suffix of a renamed signature', () => {
  for (const list of ['int v', 'int (*cb)(int, int), int v']) {
    for (const suffix of ['{', ' {', '   { // caption', '\t{ /* label */', '  // label', ' \t /* owner */', '']) {
      const rest = (suffix.includes('{') ? '' : '\n{') + '\n    return v;\n}';
      const text = 'int show(' + list + ')' + suffix + rest;
      const expected = 'int show(' + list.replace('int v', 'int item') + ')' + suffix + rest.replace('return v', 'return item');
      checkDisplayNameCase(text, expected, { v: 'item' }, {});
    }
  }
});

test('#9993 B270: B271 keeps block-marked declarations intact, including mixed suffixes', () => {
  for (const suffix of [' /* tag */', '/* tag */ // note', ' /* left */ /* right */']) {
    const before = 'int show(void)\n{\n    int field;' + suffix + '\n    int next; // label\n}';
    checkDisplayNameCase(before, before.replace('int next', 'Count next'), {}, { field: 'Widget', next: 'Count' });
  }
});

test('#9993 B270: return *p does not declare a pointer; typed pointers retain their stride', () => {
  const notes = {
    types: new Map([['p', 'Entry *']]),
    structs: [{ name: 'Entry', members: [{ offset: 4, name: 'value' }] }],
  };
  for (const type of ['char', 'int', 'unsigned long', 'Widget']) {
    for (const local of [false, true]) {
      const lines = ['int show(' + (local ? 'void' : type + ' *p') + ')', '{',
        ...(local ? ['    ' + type + ' *p = get_value();'] : []),
        '    int first = *(int *)(p + 4);', '    int second = *(int *)((char *)p + 4);', '    return *p;', '}'];
      const out = applyWasmUserOverlay({ pseudocode: lines.join('\n') }, { addr: 100n, notes }).pseudocode.split('\n');
      assert.equal(out.at(-4), type === 'char' ? '    int first = p->value;' : lines.at(-4));
      assert.equal(out.at(-3), '    int second = p->value;');
      assert.equal(out.at(-2), '    return *p;');
    }
  }
});

test('#9993 B270: C++ capture lists and ObjC receivers with nested commas are distinct', () => {
  for (const expr of ['[x, y] { return x + y; }', '[=, &x](int n) mutable { return x + n; }',
    '[x, y](int a) noexcept -> int { return x + y + a; }', '[&x, y](int n) constexpr { return n + y; }']) {
    checkSelectorLabel(expr);
  }
  checkSelectorLabel('[(pick(left, right)) title]', 'objc_msgSend((pick(left, right)), "title")');
  checkSelectorLabel('[box format:@"%d", count]', 'objc_msgSend(box, "format:", @"%d", count)');
});

test('#9993 B270: overlapping source ranges keep address order and refresh between renders', () => {
  const raw = ['// heading', 'void show(void)', '{', ...Array(100).fill('    next();'), '}'];
  const sourceMap = [
    { kind: 'sig', outputStartLine: 19 },
    { outputStartLine: 21, outputEndLine: 120, source: { addresses: [41, 43] } },
    { outputStartLine: 21, source: { addresses: [42, '41'] } },
    { outputStartLine: 26, source: { addresses: [44] } },
  ];
  const lines = raw.map((text, i) => ({ kind: i === 1 ? 'sig' : 'stmt', text: text.trimStart(),
    addr: i === 3 ? 40 : null, indent: text.startsWith('    ') ? 1 : 0 }));
  const input = { lines, sourceMap };
  const notes = { comments: new Map([[40, 'meta'], [41, 'first'], [42, 'second'], [43, 'third'], [44, 'last']]) };
  for (const row of [3, 5]) {
    sourceMap[1].outputStartLine = 18 + row;
    const before = structuredClone(input);
    const out = applyWasmUserOverlay(input, { notes });
    const expected = raw.slice();
    expected[3] += row === 3 ? ' // meta | first | third | second' : ' // meta | second | first';
    if (row === 5) expected[5] += ' // third';
    expected[8] += ' // last';
    assert.equal(out.pseudocode, expected.join('\n'));
    assert.deepEqual(out.lines.map(l => l.text), expected.map(s => s.trimStart()));
    assert.deepEqual(out.sourceMap, before.sourceMap);
    assert.deepEqual(input, before);
  }
});

test('#9993 B270: source ranges are indexed once per display, not rescanned per line', () => {
  const raw = ['// heading', 'void show(void)', '{', ...Array(192).fill('    next();'), '}'];
  let reads = 0;
  const sourceMap = raw.map((_, i) => ({
    kind: i === 1 ? 'sig' : 'stmt',
    get outputStartLine() { reads += 1; return i + 1; },
    source: { addresses: [i + 100] },
  }));
  const notes = { comments: new Map([[280, 'here']]) };
  const out = applyWasmUserOverlay({ pseudocode: raw.join('\n'), sourceMap }, { addr: 101, notes });
  assert.equal(out.pseudocode.split('\n')[180], '    next(); // here');
  assert.ok(reads <= 4 * raw.length, 'sourceMap start reads: ' + reads);
});

test('#9993 B270: comment callbacks see each covered line in source order through the inclusive end', () => {
  const pseudocode = '// header\nvoid show(void)\n{\n    a();\n    b();\n    c();\n    d();\n}';
  const sourceMap = [
    { kind: 'sig', outputStartLine: 10 },
    { outputStartLine: 13, outputEndLine: 14, source: { addresses: [11] } },
    { outputStartLine: 12, outputEndLine: 13, source: { addresses: [12, '12'] } },
    { outputStartLine: 14, source: { addresses: [13] } },
  ];
  const seen = [];
  const notes = { comment(addr) { if (typeof addr === 'bigint') seen.push(addr); } };
  const out = applyWasmUserOverlay({ pseudocode, sourceMap }, { addr: 7, notes });
  assert.deepEqual(seen, [12n, 11n, 12n, 11n, 13n]);
  assert.equal(out.pseudocode, pseudocode);
});

test('REG-DWARF-STRUCT-ARG restores a proven struct parameter without capturing locals or members', () => {
  const input = { pseudocode: [
    'int read(struct Node *a1)', '{',
    '    int saved = a1->a1; // keep a1',
    '    return saved + a1->n;', '}',
  ].join('\n') };
  const opts = (name, regIdx = 0) => ({
    addr: 4096n,
    functionPrototype: { name: 'read', returnType: 'int', params: [{ name, type: 'Node *' }] },
    functionDwarfTypes: { params: { [name]: {
      name, paramIndex: 0, regIdx, isPointer: true, type: 'struct Node *', structName: 'Node',
    } } },
  });
  const out = applyWasmUserOverlay(input, opts('node')).pseudocode;
  assert.match(out, /struct Node \*node\)/);
  assert.match(out, /saved = node->a1; \/\/ keep a1/);
  assert.match(out, /return saved \+ node->n;/);
  for (const invalid of [opts('saved'), opts('while'), opts('node', 1),
    { ...opts('node'), functionPrototype: { ...opts('node').functionPrototype, name: 'other' } }]) {
    assert.equal(applyWasmUserOverlay(input, invalid).pseudocode, input.pseudocode);
  }
  const user = { ...opts('node'), notes: { vars: new Map([['4096:a1', 'marked']]) } };
  assert.match(applyWasmUserOverlay(input, user).pseudocode, /struct Node \*marked\)/);
});

test('#10186 manual ARM64 overlays only substitute fields with a proven scalar access', () => {
  const pseudocode = [
    'uint32_t f(uint64_t a1)', '{',
    '    *(uint32_t*)((uint64_t)a1 + 16) = 1;',
    '    return *(uint32_t*)(a1);', '}',
  ].join('\n');
  const run = (field, format) => {
    const members = format([[0, field], [16, field]]);
    return applyWasmUserOverlay({ pseudocode }, {
      arch: 'arm64', cxxEvidence: { receiver: 'x0', className: 'Player', members },
    }).pseudocode;
  };
  for (const format of [entries => new Map(entries), Object.fromEntries,
    entries => entries.map(([offset, field]) => ({ offset, ...field }))]) {
    const field = { name: 'hp', type: 'uint32_t', sizeBytes: 4 };
    const good = run(field, format);
    assert.match(good, /this->hp = 1;/);
    assert.match(good, /return this->hp;/);
    for (const change of [{ type: 'uint64_t', sizeBytes: 8 }, { sizeBytes: 8 }, { bytes: 8 },
      { sizeBytes: '4' }, { type: 'float' }, { type: 'struct Nested' }, { type: undefined }]) {
      const raw = run({ ...field, ...change }, format);
      assert.doesNotMatch(raw, /->hp/);
      assert.match(raw, /\*\(uint32_t\*\)\(\(uint64_t\)this \+ 16\) = 1;/);
      assert.match(raw, /return \*\(uint32_t\*\)\(this\);/);
    }
  }
});

test('#10186 ARM64 retains byte offsets when only some receiver fields can be named', () => {
  const pseudocode = [
    'int32_t f(int64_t a1)', '{',
    '    *(int32_t *)(a1 + 8) = *(int32_t *)((a1) + 0x10);',
    '    return *(int32_t *)(a1 + 24); // a1 + 24', '}',
  ].join('\n');
  const run = (members, notes) => applyWasmUserOverlay({ pseudocode }, {
    addr: 4096n, arch: 'arm64', notes, cxxEvidence: { receiver: 'x0', className: 'Widget', members },
  }).pseudocode;
  const mixed = run([
    { offset: 8, name: 'height', type: 'int32_t' },
    { offset: 16, name: 'wide', type: 'uint64_t' },
    { offset: 24, name: 'width' },
  ]);
  assert.ok(mixed.includes('Widget *this'));
  assert.ok(mixed.includes('this->height = *(int32_t *)(((int64_t)this) + 0x10);'));
  assert.ok(mixed.includes('return *(int32_t *)((int64_t)this + 24); // a1 + 24'));
  const missing = run([], { vars: new Map([['4096:a1', 'selfObj']]) });
  assert.ok(missing.includes('*(int32_t *)((int64_t)selfObj + 8) ='));
  assert.ok(missing.includes('return *(int32_t *)((int64_t)selfObj + 24);'));
  const unchanged = run([], { types: new Map([['4096:a1', 'int64_t']]) });
  assert.ok(unchanged.includes('return *(int32_t *)(this + 24);'));
});

test('#10186 ARM64 byte arithmetic is independent of constant field matching', () => {
  const pseudocode = [
    'int32_t f(int64_t a1, int32_t i)', '{',
    '    *(int32_t *)(a1 - 8) = *(int32_t *)(a1 + 8);',
    '    *(int32_t *)(i + (a1)) = *(int32_t *)((a1) - (i << 2));',
    '    use(a1 /* base */ + i, (uint8_t *)a1 + i, (uintptr_t)(a1) - i);',
    '    log("a1 + i", helper(a1) + i, obj.a1 + i); // a1 - 8',
    '    return *(int32_t *)(a1 + i);', '}',
  ].join('\n');
  const run = (members) => applyWasmUserOverlay({ pseudocode }, {
    arch: 'arm64', cxxEvidence: { receiver: 'x0', className: 'Widget', members },
  }).pseudocode;
  for (const members of [[], [{ offset: 8, name: 'height', type: 'int32_t' }]]) {
    const result = run(members);
    assert.ok(result.includes('return *(int32_t *)((int64_t)this + i);'), result);
    assert.ok(result.includes('*(int32_t *)((int64_t)this - 8) = ' +
      (members.length ? 'this->height;' : '*(int32_t *)((int64_t)this + 8);')));
    assert.ok(result.includes('*(int32_t *)(i + ((int64_t)this)) = *(int32_t *)(((int64_t)this) - (i << 2));'));
    assert.ok(result.includes('use((int64_t)this /* base */ + i, (uint8_t *)this + i, (uintptr_t)(this) - i);'));
    assert.ok(result.includes('log("a1 + i", helper(this) + i, obj.a1 + i); // a1 - 8'));
  }
});

test('#10186 ARM64 does not name a partial dereference inside a dynamic address', () => {
  const pseudocode = [
    'int32_t f(int64_t a1, int32_t i)', '{',
    '    *(int32_t *)((a1) + i) = *(int32_t *)((a1 + 16) - i);',
    '    return *(int32_t *)((a1)) + *(int32_t *)((a1) + 16);', '}',
  ].join('\n');
  const output = applyWasmUserOverlay({ pseudocode }, {
    arch: 'arm64', cxxEvidence: { className: 'Widget', receiver: 'x0', members: [
      { offset: 0, type: 'int32_t', name: 'first' },
      { offset: 16, type: 'int32_t', name: 'last' },
    ] },
  }).pseudocode;
  assert.ok(output.includes('*(int32_t *)(((int64_t)this) + i) = *(int32_t *)(((int64_t)this + 16) - i);'), output);
  assert.ok(output.includes('return this->first + this->last;'), output);
});

test('#10186 ARM64 keeps an updated integer receiver assignable with its original byte stride', () => {
  const run = (body, notes) => applyWasmUserOverlay({
    pseudocode: ['int64_t f(int64_t a1, int32_t i)', '{', body, '    return *(int32_t *)(a1 + 8);', '}'].join('\n'),
  }, {
    arch: 'arm64', addr: 4096n, notes, cxxEvidence: {
      receiver: 'x0', className: 'Widget', members: [{ offset: 8, name: 'height', type: 'int32_t' }],
    },
  }).pseudocode;
  const notes = { vars: new Map([['4096:a1', 'selfObj']]) };
  for (const expr of ['a1 += 8', 'a1 -= i', '++a1', 'a1++', '--(a1)', '(a1)--',
    '(a1) /* step */ += i', 'a1 = a1 + i', 'a1\n    -= 4']) {
    const out = run('    use(' + expr + ');', notes);
    assert.ok(out.includes('int64_t f(int64_t selfObj, int32_t i)'), out);
    assert.ok(out.includes('use(' + expr.replaceAll('a1', 'selfObj') + ');'), out);
    assert.ok(out.includes('return *(int32_t *)(selfObj + 8);'), out);
  }
  assert.ok(run('    a1++;').includes('int64_t f(int64_t a1, int32_t i)'));
  assert.ok(run('    if (i) a1 += 4;').includes('int64_t f(int64_t a1, int32_t i)'));
  const plain = run('    use("a1++", obj.a1++, a1 == 0); // a1 -= 8');
  assert.ok(plain.includes('Widget *this'));
  assert.ok(plain.includes('return this->height;'));
});

test('#10186 grouped ARM64 writes after statement keywords preserve integer storage', () => {
  const run = body => applyWasmUserOverlay({
    pseudocode: ['int64_t f(int64_t a1, int i)', '{', '    ' + body, '    return a1;', '}'].join('\n'),
  }, {
    arch: 'arm64', addr: 4096n, notes: { vars: new Map([['4096:a1', 'selfObj']]) },
    cxxEvidence: { receiver: 'x0', className: 'Widget' },
  }).pseudocode;
  for (const body of ['if (i) use(i); else (a1) += 8;', 'do ((a1))++; while (i--);',
    'use(*(int32_t *)a1++);', 'use(i * a1--);']) {
    const out = run(body);
    assert.ok(out.includes('int64_t f(int64_t selfObj, int i)'), out);
    assert.ok(out.includes(body.replaceAll('a1', 'selfObj')), out);
  }
  const indirect = run('*(int32_t *)(a1) += 8;');
  assert.ok(indirect.includes('Widget *selfObj'), indirect);
  assert.ok(indirect.includes('*(int32_t *)(selfObj) += 8;'));
});

test('#10194 manual ARM64 receivers use the full GP parameter range and respect explicit types', () => {
  const render = (receiver, param, notes = {}) => applyWasmUserOverlay({
    pseudocode: `int32_t sub_1000(int64_t ${param})\n{\n    return *(int32_t *)(${param} + 16);\n}`,
  }, {
    addr: 0x1000n, arch: 'arm64', notes,
    cxxEvidence: { receiver, className: 'Player',
      members: new Map([[16, { name: 'hp', type: 'int32_t', size: 4 }]]) },
  }).pseudocode;
  const conflict = render('x0', 'a1', { types: { a1: 'uint32_t *' } });
  assert.match(conflict, /uint32_t\s*\*\s*this/);
  assert.doesNotMatch(conflict, /->hp/);
  assert.match(conflict, /\(int64_t\)this\s*\+\s*16/);
  for (const type of ['Player **', 'int64_t', 'Other *']) {
    assert.doesNotMatch(render('x0', 'a1', { vars: { a1: 'self' }, types: { self: type } }), /->hp/);
  }
  assert.match(render('x0', 'a1', { types: { a1: 'const struct Player *' } }), /this->hp/);
  for (let i = 0; i < 8; ++i) {
    const param = `a${i + 1}`;
    const byReg = render(`x${i}`, param);
    assert.equal(byReg, render(param, param));
    assert.match(byReg, /return this->hp;/);
  }
  assert.match(render('x20', 'swift_self'), /return this->hp;/);
});

const playerField = { offset: 16, name: 'hp', type: 'int32_t', size: 4 };
function renderArm64Alias(i, before, notes = {}, fieldBase = 'x' + i) {
  const param = 'a' + (i + 1);
  const pseudocode = [
    `int32_t sub_1000(int64_t ${param})`, '{', '    ' + before,
    `    return *(int32_t *)(${fieldBase} + 16);`, '}',
  ].join('\n');
  return applyWasmUserOverlay({ pseudocode }, {
    addr: 0x1000n, arch: 'arm64',
    cxxEvidence: { receiver: 'x' + i, className: 'Player', members: new Map([[16, playerField]]) },
    notes: { structs: [{ name: 'Player', members: [playerField] }], ...notes },
  }).pseudocode;
}

test('#10200 ARM64 receiver aliases stop at register writes, declarations and type conflicts', () => {
  for (let i = 0; i < 8; ++i) {
    const reg = 'x' + i;
    const param = 'a' + (i + 1);
    assert.ok(renderArm64Alias(i, `// ${reg}++;`).includes(`return ${reg}->hp;`));
    for (const before of [`${reg} = value;`, `(${reg}) += 8;`, `${reg}++;`, `int64_t ${reg};`,
      `int64_t ${reg} = ${param};\n    ${reg} = value;`]) {
      assert.doesNotMatch(renderArm64Alias(i, before), /->hp/);
    }
    const rename = { vars: { [reg]: 'other' } };
    assert.doesNotMatch(renderArm64Alias(i, `${reg} = value;`, rename), /->hp/);
    for (const key of [reg, 'other']) {
      assert.doesNotMatch(renderArm64Alias(i, '', { ...rename, types: { [key]: 'Other *' } }), /->hp/);
    }
    assert.match(renderArm64Alias(i, `${reg} = value;`, {}, param), /return this->hp;/);
  }
});

test('#10200 ARM64 struct lookup requires a single pointer even with an explicit layout', () => {
  for (const type of ['Player **', 'Player * const *', 'Player']) {
    const out = renderArm64Alias(0, '', { types: { a1: type } }, 'a1');
    assert.doesNotMatch(out, /->hp/);
    if (type.includes('*')) assert.match(out, /\(int64_t\)this\s*\+\s*16/);
  }
  const notes = { types: { a1: 'const struct Other *' },
    structs: [{ name: 'Other', members: [{ ...playerField, name: 'score' }] }] };
  assert.match(renderArm64Alias(0, '', notes, 'a1'), /return this->score;/);
  assert.match(renderArm64Alias(4, '', { ...notes, types: { x4: 'Other *' } }), /return x4->score;/);
});

test('#10212 manual IMP renames distinguish _cmd and self selectors from operands', () => {
  const pseudocode = [
    'id -[Bag last](id self, SEL _cmd, id a3)',
    '{',
    '    [self _cmd];',
    '    [[self self] self:_cmd _cmd:self];',
    '    [a3 self:self ? _cmd : a3 /* gap */ _cmd:a3[self]];',
    '    return [self /* alias */ self];',
    '}',
  ].join('\n');
  const notes = {vars:new Map([['a1','customer'], ['a2','selName'], ['a3','items']])};
  const result = applyWasmUserOverlay({pseudocode}, {arch:'arm64', notes});
  assert.equal(result.pseudocode, [
    'id -[Bag last](id customer, SEL selName, id items)',
    '{',
    '    [customer _cmd];',
    '    [[customer self] self:selName _cmd:customer];',
    '    [items self:customer ? selName : items /* gap */ _cmd:items[customer]];',
    '    return [customer /* alias */ self];',
    '}',
  ].join('\n'));
});

test('#10212 manual IMP renames reserve locals and requested suffixes', () => {
  const pseudocode = [
    'id -[Bag last](id self, SEL _cmd, id a3)',
    '{',
    '    id v2 = self;',
    '    return [v2 self:_cmd other:a3];',
    '}',
  ].join('\n');
  const notes = {vars:new Map([['a1','v2'], ['a2','v2'], ['a3','v2_1']])};
  const result = applyWasmUserOverlay({pseudocode}, {arch:'arm64', notes});
  assert.equal(result.pseudocode, [
    'id -[Bag last](id v2_2, SEL v2_3, id v2_1)',
    '{',
    '    id v2 = v2_2;',
    '    return [v2 self:v2_3 other:v2_1];',
    '}',
  ].join('\n'));
});

test('#10212 manual IMP renames also disambiguate methods with no live hidden parameters', () => {
  const pseudocode = 'id -[Bag pair:with:](id a3, id a4)\n{\n    return [a3 pair:a4];\n}';
  const notes = {vars:new Map([['a3','a4']])};
  const result = applyWasmUserOverlay({pseudocode}, {arch:'arm64', notes});
  assert.equal(result.pseudocode, 'id -[Bag pair:with:](id a4, id a4_1)\n{\n    return [a4 pair:a4_1];\n}');
});

test('#10212 a generated operand suffix is independent of a commented selector', () => {
  const pseudocode = 'id -[Bag last](id self, SEL _cmd)\n{\n    return [self /* key_1 */ key_1:_cmd];\n}';
  const notes = {vars:new Map([['a1','key'], ['a2','key']])};
  const result = applyWasmUserOverlay({pseudocode}, {arch:'arm64', notes});
  assert.equal(result.pseudocode, 'id -[Bag last](id key, SEL key_1)\n{\n    return [key /* key_1 */ key_1:key_1];\n}');
});

test('#10212 selector offsets skip intervening comments without skipping operands', () => {
  const pseudocode = [
    'id -[Bag last](id self, SEL _cmd)',
    '{',
    '    [  self/*self:_cmd*/ /* ] */ self:_cmd /* gap */ _cmd:self  ];',
    '    return [self /* self */ self /* end */];',
    '}',
  ].join('\n');
  const notes = {vars:new Map([['a1','buyer'], ['a2','action']])};
  const result = applyWasmUserOverlay({pseudocode}, {arch:'arm64', notes});
  assert.equal(result.pseudocode, [
    'id -[Bag last](id buyer, SEL action)',
    '{',
    '    [  buyer/*self:_cmd*/ /* ] */ self:action /* gap */ _cmd:buyer  ];',
    '    return [buyer /* self */ self /* end */];',
    '}',
  ].join('\n'));
});

test('#10212 selector keywords and generated variable suffixes have separate bindings', () => {
  const pseudocode = 'id -[Bag update:](id self, id a3)\n{\n    return [self a3_1:a3];\n}';
  const notes = {vars:new Map([['a1','a3']])};
  const render = objcSyntax => applyWasmUserOverlay({pseudocode}, {arch:'arm64', notes, objcSyntax}).pseudocode;
  assert.equal(render('objc'), 'id -[Bag update:](id a3, id a3_1)\n{\n    return [a3 a3_1:a3_1];\n}');
  assert.equal(render('c'), 'id -[Bag update:](id a3, id a3_1)\n{\n    return objc_msgSend(a3, "a3_1:", a3_1);\n}');
});

test('REG-OVERLAY-NOTES: scope separators and reserved tokens cannot turn a rename into syntax', async () => {
  const { nativeOverlayOptions } = await import('../../js/decompiler/wasm-user-overlay.js');
  for (const bad of ['return', 'delete', '_Atomic', '1bad', 'bad:name', 'bad::', 'bad:::name', 'bad::1name', '-[Game\nsetScore:]']) {
    const notes = { names:new Map([[0x1000n, bad], [0x2000n, 'Game::apply']]), vars:new Map([['a1', bad]]) };
    const out = applyWasmUserOverlay(makeSampleWasmResult(), { addr:0x1000n, notes });
    assert.match(out.pseudocode, /int64_t sub_1000\(int64_t a1,/, bad);
    assert.match(out.pseudocode, /Game::apply\(a1,/);
    const wire = nativeOverlayOptions({ autoWasm:true, notes }, 0x1000n).notes;
    assert.deepEqual([...wire.names], [[0x2000n, 'Game::apply']]);
    assert.equal(wire.vars.size, 0);
  }
});

test('REG-OVERLAY-NOTES: a trailing line splice in a note must leave the following call executable', async () => {
  const { nativeOverlayOptions } = await import('../../js/decompiler/wasm-user-overlay.js');
  for (const tail of ['\\', '??/']) {
    const raw = 'one\r\ntwo\u2028three */ ' + tail;
    const notes = { comments:new Map([[0x1004n, raw]]) };
    const out = applyWasmUserOverlay(makeSampleWasmResult(), { addr:0x1000n, notes });
    const comment = out.pseudocode.split('\n')[3].split('// ')[1];
    assert.match(comment, /^one two three \*\//);
    assert.doesNotMatch(comment, /(?:\\|\?\?\/)\s*$/);
    assert.equal(nativeOverlayOptions({ autoWasm:true, notes }, 0x1000n).notes.comments.get(0x1004n), comment);
    assert.equal(notes.comments.get(0x1004n), raw);
    assert.equal(out.pseudocode.split('\n')[4], '    sub_2000(a1, a2, 0xa1);');
  }
});

test('REG-PRIMARY-ALIAS: validate every qualified and selector component in both overlays', async () => {
  const { nativeOverlayOptions } = await import('../../js/decompiler/wasm-user-overlay.js');
  for (const alias of ['Box<>bad', 'Box<return>', 'Game::~return', '-[Game setScore::]', '-[Game a:2bad:]', 'Game::Box<int>::get', 'Game::~Game', '-[Game setScore:forPlayer:]']) {
    const notes = { names:new Map([[0x1000n, alias]]) };
    const valid = ['Game::Box<int>::get', 'Game::~Game', '-[Game setScore:forPlayer:]'].includes(alias);
    const out = applyWasmUserOverlay(makeSampleWasmResult(), { addr:0x1000n, notes });
    assert.equal(out.pseudocode.includes('sub_1000('), !valid, alias);
    assert.equal(nativeOverlayOptions({ autoWasm:true, notes }, 0x1000n).notes.names.has(0x1000n), valid, alias);
  }
});
