import test from 'node:test';
import assert from 'node:assert/strict';
import { installSheetDom } from './helpers/sheet-dom.mjs';

/*
 * REG-DEBUG-DUMMY-SOURCE. In tests/.real-fixtures/bainary-test 46 of the 149
 * sampled functions that stopped on unmapped memory with zero arguments left
 * the debugger with a disabled button. Each case below is the shape of one of
 * them; the test presses the real buttons.
 */
const overlays = installSheetDom();
const { setLang } = await import('../js/i18n.js');
setLang('ja');
const { showDebugger } = await import('../js/tools-base.js');

const TEXT = 0x1000n;
const BSS = 0x9000n;
function app(lines, { bss = false, call = null } = {}) {
  const rows = lines.map((line) => { const [mn, ...ops] = line.split(' '); return { mn, ops:ops.join(' ') }; });
  const region = { id:'text', name:'__text', vmAddr:TEXT, fileOffset:0n, size:0x200n, exec:true };
  const regions = bss ? [region, { id:'bss', name:'__DATA,__bss', section:'__bss', vmAddr:BSS, size:0n, declaredSize:0x100n, zerofill:true, exec:false }] : [region];
  return {
    store:{ get:(key) => (key === 'architecture' ? 'arm64' : key === 'regions' ? regions : null) },
    symbols:{ nameAt:(a) => (a === 0x8000n ? call : null), label:(a) => (a === 0x8000n ? call ?? '_objc_msgSend' : null), functionAt:() => null },
    backend:{ readAt:async () => ({ found:false, bytes:null }), fetchChunk:async () => ({ mn:rows.map((r) => r.mn), ops:rows.map((r) => r.ops) }) },
  };
}

function debuggerFor(...args) {
  overlays.replaceChildren();
  showDebugger(app(...args), TEXT);
  const buttons = () => overlays.querySelectorAll('button').filter((b) => !b.hidden);
  const find = (text) => buttons().find((b) => b.textContent.includes(text));
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };
  return {
    text:() => overlays.textContent,
    offered:() => buttons().filter((b) => !b.disabled && /ダミー領域|0 で埋めて/.test(b.textContent)).map((b) => b.textContent),
    run:async () => { find('最後まで実行').click(); await settle(); return overlays.textContent; },
    press:async (text) => { const b = find(text); assert.ok(b && !b.disabled, `${text} can be pressed`); b.click(); await settle(); },
    find,
  };
}

test('a pointer that was NULL inside the first dummy buffer gets its own', async () => {
  const d = debuggerFor(['ldr x8, [x0]', 'ldr x0, [x8, #0x18]', 'ret']);
  assert.match(await d.run(), /引数 x0 が 0 です/);
  await d.press('ダミー領域を引数にセット (x0)');
  assert.match(await d.run(), /x8 は 0x[0-9a-f]+ から読んだポインタで、そこが 0 です。引数の値ではありません/);
  await d.press('読み出し元にダミー領域をセット');
  assert.match(await d.run(), /関数が正常に終了/);
});

test('an argument kept on the stack, passed on or moved by a constant is still the argument', async () => {
  for (const lines of [
    ['str x1, [sp, #-16]!', 'mov x1, #0', 'ldr x9, [sp], #16', 'ldr x0, [x9, #8]', 'ret'],
    ['mov x19, x30', 'mov x0, x1', 'bl #0x1014', 'mov x30, x19', 'ret', 'ldr x0, [x0, #0x68]', 'ret'],
    ['add x8, x1, #0x1000', 'ldr x0, [x8, #0x20]', 'ret'],
    ['sub x8, x1, #0x108', 'ldr x0, [x8]', 'ret'],
    ['mov x9, #0x30', 'ldr x0, [x1, x9]', 'ret'],
  ]) {
    const d = debuggerFor(lines);
    assert.match(await d.run(), /引数 x1 が 0 です/, lines.join('; '));
    await d.press('ダミー領域を引数にセット (x1)');
    assert.match(await d.run(), /関数が正常に終了/, lines.join('; '));
  }
});

test('x20, the self of a Swift method, can be given a buffer', async () => {
  const d = debuggerFor(['ldr x0, [x20, #0x10]', 'ret']);
  assert.match(await d.run(), /x20 は、呼び出し元が値を入れておくレジスタで、0 のままです（Swift では self）/);
  await d.press('ダミー領域を引数にセット (x20)');
  assert.match(await d.run(), /関数が正常に終了/);
});

test('the 0 of an external call is named, and the call can return a buffer instead', async () => {
  const d = debuggerFor(['mov x19, x30', 'bl #0x8000', 'ldr x0, [x0, #8]', 'mov x30, x19', 'ret']);
  assert.match(await d.run(), /x0 は外部関数 _objc_msgSend の戻り値 0 です。引数の値ではありません/);
  await d.press('戻り値にダミー領域をセット');
  assert.match(await d.run(), /関数が正常に終了/);
  assert.match(d.text(), /指定された仮の領域/, 'the note says that the value was chosen');
  await d.press('追加した仮の領域を外す（1）');
  assert.match(await d.run(), /戻り値 0 です/, 'removing it brings the stop back');
});

test('__bss is offered as the zeros it starts with', async () => {
  const d = debuggerFor(['mov x8, #0x9000', 'ldr x0, [x8, #0x40]', 'ret'], { bss:true });
  assert.match(await d.run(), /ここは __bss です。起動時に 0 で始まる区画/);
  await d.press('この区画を 0 で埋めて使う');
  assert.match(await d.run(), /関数が正常に終了/);
});

test('a stop that no buffer can repair says why and offers none', async () => {
  const stored = debuggerFor(['str xzr, [sp]', 'ldr x8, [sp]', 'ldr x0, [x8]', 'ret']);
  assert.match(await stored.run(), /この関数が 0x1000 で書き込んだ 0 です。ダミー領域では直りません。0x1000 にブレークポイントを置き/);
  assert.deepEqual(stored.offered(), []);

  const unknown = debuggerFor(['mov x8, #0', 'ldr x0, [x8]', 'ret']);
  assert.match(await unknown.run(), /引数との対応は確認できません/);
  assert.deepEqual(unknown.offered(), []);
  assert.doesNotMatch(unknown.text(), /戻り値 x0 =/, 'a run that failed halfway has no return value');

  const two = debuggerFor(['ldr x0, [x0, x1]', 'ret']);
  assert.match(await two.run(), /引数との対応は確認できません/, 'either register may be the pointer');
  assert.deepEqual(two.offered(), []);

  // x1 is an index of 0 here; the address of the missing section is in x9.
  const global = debuggerFor(['mov x9, #0x90000', 'add x8, x1, x9', 'ldr x0, [x8]', 'ret']);
  assert.doesNotMatch(await global.run(), /引数 x1 が 0/);
  const indexed = debuggerFor(['mov x9, #0x90000', 'ldr x0, [x1, x9]', 'ret']);
  assert.doesNotMatch(await indexed.run(), /引数 x1 が 0/);

  const far = debuggerFor(['add x8, x0, #0x100, lsl #12', 'ldr x0, [x8]', 'ret']);
  assert.match(await far.run(), /仮の領域（64 KiB）に収まりません/);
  assert.deepEqual(far.offered(), []);
});

test('a slot that the run clears again is not offered a second time', async () => {
  const d = debuggerFor(['mov x9, x0', 'mov x10, #0', 'ldr x8, [x9]', 'cbz x8, #0x1014', 'str w10, [x9]', 'str w10, [x9, #4]', 'ldr x8, [x9]', 'ldr x0, [x8, #0x18]', 'ret']);
  await d.run();
  await d.press('ダミー領域を引数にセット (x0)');
  await d.run();
  await d.press('読み出し元にダミー領域をセット');
  assert.match(await d.run(), /実行中に 0 へ戻されました。ダミー領域では直りません/);
  assert.deepEqual(d.offered(), []);
});

test('a pair store and the memory functions name the pointer they were given', async () => {
  const around = ['mov x19, x30', 'bl #0x8000', 'mov x30, x19', 'ret'];
  for (const [lines, call, x] of [
    [['stp xzr, xzr, [x0]', 'ret'], undefined, 'x0'],
    [['stp x2, x3, [x1, #0x10]', 'ret'], undefined, 'x1'],
    [around, '_strlen', 'x0'],
    [['mov x2, #8', ...around], '_memset', 'x0'],
    [['mov x2, #8', 'add x1, sp, #0', ...around], '_memcpy', 'x0'],
    [['mov x2, #8', 'add x0, sp, #0', ...around], '_memmove', 'x1'],
  ]) {
    const d = debuggerFor(lines, call && { call });
    assert.match(await d.run(), new RegExp(`引数 ${x} が 0 です`), `${call} ${lines[0]}`);
    await d.press(`ダミー領域を引数にセット (${x})`);
    assert.match(await d.run(), /関数が正常に終了/, `${call} ${lines[0]}`);
  }
});
