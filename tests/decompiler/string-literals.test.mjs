import test from 'node:test';
import assert from 'node:assert/strict';

import { decodeCString, cStringLiteral, literalAddresses, loadStringLiterals, stringLookup, stringRegionFor } from '../../js/decompiler/string-literals.js';
import { idaStyleText } from '../../js/decompiler/ida-style.js';
import { explainDecompiledLine } from '../../js/decompiler/line-notes.js';

const enc = (s) => new TextEncoder().encode(s);

test('decodeCString accepts only NUL-terminated printable text', () => {
  assert.equal(decodeCString(enc('push %d=%d\n\0junk')), 'push %d=%d\n');
  assert.equal(decodeCString(enc('=== 测试 ===\0')), '=== 测试 ===');
  assert.equal(decodeCString(enc('no terminator')), null);
  assert.equal(decodeCString(new Uint8Array([0x01, 0x02, 0x41, 0])), null);
  assert.equal(decodeCString(new Uint8Array([0])), null);
  assert.equal(decodeCString(enc('---\0')), null, 'punctuation-only bytes are not treated as text');
  assert.equal(decodeCString(new Uint8Array([0xff, 0xfe, 0x41, 0])), null, 'invalid UTF-8 is rejected');
});

test('cStringLiteral escapes like C source', () => {
  assert.equal(cStringLiteral('a"b\\c\n\t'), '"a\\"b\\\\c\\n\\t"');
});

test('literalAddresses finds hex literals and global_ names', () => {
  const got = literalAddresses(['x8 = 0x3B8ULL;', 'puts((const char *)&global_1F65);', 'x = 0x10;']);
  assert.deepEqual(got, [0x3B8n, 0x1F65n]);
});

test('strings come only from read-only, non-executable, file-backed regions', async () => {
  const file = new Uint8Array(0x100);
  file.set(enc('hello %s\0'), 0x40);
  file.set(enc('code\0'), 0x80);
  const regions = [
    { vmAddr: 0x1040n, size: 0x20n, fileOffset: 0x40n, exec: false, write: false },
    { vmAddr: 0x1080n, size: 0x20n, fileOffset: 0x80n, exec: true, write: false },
  ];
  assert.ok(stringRegionFor(regions, 0x1040n));
  assert.equal(stringRegionFor(regions, 0x1080n), null);
  const map = await loadStringLiterals(file, regions, ['f(0x1040ULL, 0x1080ULL);']);
  assert.deepEqual([...map], [[0x1040n, 'hello %s']]);
  const at = stringLookup(map);
  assert.equal(at('0x1040ULL'), 'hello %s');
  assert.equal(at('&global_1040'), 'hello %s');
  assert.equal(at('0x1080'), null);
});

test('IDA style shows string arguments and comments other string addresses', () => {
  const at = (lit) => (/1A10|3B8/i.test(lit) ? 'value: %d\n' : null);
  const out = idaStyleText(`void f(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x8 = 0;
    printf((const char *)(uintptr_t)&global_1A10, (int32_t)21);
    __printf_chk(1, (uint64)(uintptr_t)&global_1A10, 5);
    x8 = 0x3B8ULL;
    *(uint64 *)(uintptr_t)x0 = x8;
}`, { stringAt: at }).code;
  assert.match(out, /printf\("value: %d\\n", 21\);/);
  assert.match(out, /__printf_chk\(1, "value: %d\\n", 5\);/);
  assert.match(out, /= 0x3B8;? ?\/\/ "value: %d\\n"|0x3B8; \/\/ "value: %d\\n"/);
});

test('line notes name the string an address points at', () => {
  const n = explainDecompiledLine('x8 = 0x3B8ULL;', { stringAt: () => 'push %d\n' });
  assert.equal(n.ja, 'x8 に 0x3B8 を入れる（0x3B8ULL は文字列 "push %d\\n"）');
});
