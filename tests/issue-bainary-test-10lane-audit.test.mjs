import test from 'node:test';
import assert from 'node:assert/strict';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { formatCleanViewLines } from '../js/decompiler/clean-view.js';
import { createGlobalDataResolver } from '../js/decompiler/c-output-closure.js';
import { signatureOf } from '../js/types-legacy.js';
import { knownCallPrototype } from '../js/decompiler/call-prototypes.js';
import { replaceVoidTailReturn } from '../js/core/hex-engine-bridge.js';

test('idaStyleLines does not narrow unused 64-bit parameters to unsigned int', () => {
  const raw = [
    { kind: 'sig', indent: 0, text: 'uint64 sub_1010C9474(uint64 a1, uint64 a2, uint64 a3)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: 'return sub_101AC397C(a1 + 16, a3);' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const out = idaStyleLines(raw, { hideCompilePrelude: false });
  const sig = out.lines.find((l) => l.kind === 'sig')?.text || '';
  assert.doesNotMatch(sig, /unsigned int a2\b/, `unused 64-bit param a2 should not be narrowed: ${sig}`);
});

test('idaStyleLines does not narrow 64-bit pointer local assigned &global_ to uint32_t', () => {
  const raw = [
    { kind: 'sig', indent: 0, text: 'uint64 sub_100850074(uint64 a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: 'uint64 v7 = 0;' },
    { kind: 'stmt', indent: 1, text: 'v7 = (uintptr_t)&global_102032106;' },
    { kind: 'ctrl', indent: 1, text: 'return (uint32_t)v7;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const out = idaStyleLines(raw, { hideCompilePrelude: false });
  const text = out.lines.map((l) => l.text).join('\n');
  assert.doesNotMatch(text, /\b(?:uint32_t|unsigned int)\s+v7\b/, `64-bit pointer local v7 should not be narrowed: ${text}`);
});

test('formatCleanViewLines does not corrupt extern ARC prototypes into extern uint64 uint64;', () => {
  const raw = [
    { kind: 'decl', indent: 0, text: 'extern uint64 _objc_retainAutoreleasedReturnValue(uint64);' },
    { kind: 'sig', indent: 0, text: 'uint64 sub_1015952F0(uint64 a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: 'return _objc_retainAutoreleasedReturnValue(a1);' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const clean = formatCleanViewLines(raw, { hideTypedefPrelude: false, refineAppleSwift: true });
  const text = clean.lines.map((l) => l.text).join('\n');
  assert.doesNotMatch(text, /extern uint64 uint64;/, `extern prototype must not be folded: ${text}`);
});

test('createGlobalDataResolver treats Mach-O __DATA,__common (zerofill / fileSize=0) as uninitialized BSS', () => {
  const fakeFile = new Uint8Array([0x1f, 0x01, 0x40, 0xf2, 0x28, 0x01, 0x8a, 0x9a]);
  const resolver = createGlobalDataResolver(null, {
    fileBytes: fakeFile,
    sections: [
      { name: '__DATA,__common', vmAddr: 0x102abe060n, size: 0x40000n, fileOffset: 0n, fileSize: 0n, zerofill: true },
    ],
  });
  const val = resolver.readBytesAt ? resolver.readBytesAt(0x102aefa90n, 8) : null;
  assert.equal(val, null, 'zerofill __common section must not read bytes from fileOffset 0');
});

test('call-prototypes registers ObjC ARC fixed-arity runtime functions and signatureOf fills ABI parameter gaps', () => {
  assert.equal(knownCallPrototype('objc_storeStrong')?.arity, 2);
  assert.equal(knownCallPrototype('objc_storeWeak')?.arity, 2);
  assert.equal(knownCallPrototype('objc_release')?.arity, 1);
  const sig = signatureOf('PionPRUIAttributes_setMarginRight', {
    ret: { type: 'uint64' },
    args: [{ index: 0, type: 'int64' }, { index: 2, type: 'int64' }],
  });
  assert.equal(sig, 'uint64 PionPRUIAttributes_setMarginRight(int64 a1, int64 a2, int64 a3)');
});

test('replaceVoidTailReturn wraps braceless if/else void tail-returns in braces so trailing code is not orphaned', () => {
  const src = '    if (x8 == 0) return sub_101AC2620(x0);\n    return sub_101AC2620(x0);';
  const out = replaceVoidTailReturn(src, 'sub_101AC2620(x0)', '__ZdlPv(x0)', 'return 0;');
  assert.equal(out, '    if (x8 == 0) {\n      __ZdlPv(x0);\n      return 0;\n    }\n    __ZdlPv(x0);\n    return 0;');
});
