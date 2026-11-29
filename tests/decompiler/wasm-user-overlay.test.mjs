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
