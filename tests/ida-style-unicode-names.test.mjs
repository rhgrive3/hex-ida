/** REG-IDA-UNICODE-NAMES: a function keeps its reading style under a name in any script. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { idaStyleLines } from '../js/decompiler/ida-style.js';

const source = (name, callee) => [
  `uint64_t ${name}(void* a1, uint32_t a2)`, '{', '    uint32_t v1;', '    v1 = *(uint32_t*)((uintptr_t)a1 + 8);',
  '    if (v1 < a2) {', `        ${callee}(a1, "コイン", v1);  // コイン`, '    }', '    return v1;', '}'];
const text = result => result.lines.map(line => line.text ?? line).join('\n');

test('Japanese, Korean and accented names style like an ASCII name', () => {
  const plain = idaStyleLines(source('addCoin', 'showCoin'));
  assert.match(text(plain), /__int64|unsigned int/);
  for (const [name, callee] of [['コイン加算', '表示する'], ['코인_추가', 'añadir'], ['コイン', 'コイン加算2'], ['コイン・追加', 'Ⅷ章'], ['a·b名', '名‿前'], ['コイン①', 'x²']]) {
    const styled = idaStyleLines(source(name, callee));
    assert.equal(styled.applied, plain.applied);
    assert.equal(text(styled), text(plain).replace('addCoin(', name + '(').replace('showCoin(', callee + '('));
  }
});

test('text and comments are not names, and a clashing identifier is left alone', () => {
  const lines = source('addCoin', 'hexname_0_');
  assert.equal(text(idaStyleLines(lines)).includes('hexname_0_('), true);
  const mixed = text(idaStyleLines(source('コイン', 'hexname_0_')));
  assert.ok(mixed.includes('hexname_0_(') && mixed.includes('コイン(') && !mixed.includes('hexnamex'));
  assert.match(mixed, /__int64|unsigned int/);
});
