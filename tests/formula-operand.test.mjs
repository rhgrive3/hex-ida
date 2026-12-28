// REG-FORMULA-OPERAND. A number confirms a function only when the text uses it
// in a calculation. The manual query and the automatic engine share the rule.
import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';
import { wasmVerifyCandidate } from '../js/analysis/auto-verify-wasm.js';
import { isFormulaOperand, pinpointFunction } from '../js/pinpoint/location-function.js';
import { goalFromPreset } from '../js/goals.js';

const rows = [['ldr', 'w8, [x0, #4]', 0xb9400408], ['add', 'w8, w8, #100', 0x11019108],
  ['str', 'w8, [x0, #4]', 0xb9000408], ['ret', '', 0xd65f03c0]].map(([mn, ops, word]) => ({ mn, ops, word }));
const { result: { model } } = await handlePinpointWorkerMessage({ id: 1, addr: 0x100001000n,
  options: { autoVerify: true }, rows });
const goal = goalFromPreset('speed');
const automatic = text => wasmVerifyCandidate(model, { evidence: [], strings: [{ text, users: 1 }] },
  { expects: { numeric: true } }, {}).verified;
async function manual(text) {
  const imm = value => ({ k: 'imm', value }), reg = { k: 'reg', cls: 'gp', num: 8, text: 'w8', reg: 'w8' };
  const pin = await pinpointFunction({ goal,
    ranked: [{ addr: 0x1000n, name: 'fn', reasons: [], strings: [{ text, addr: 0x2000n, users: 1, score: 1 }] }],
    analyze: async () => ({ instructions: [{ mnemonic: 'add', ops: [reg, reg, imm(100)] }] }) });
  return pin.top.evidence.some(e => e.code === 'fn-formula-verified');
}

const notOperands = ['# AI movement speed: 0 - 100', 'Enter the level to start from (1-100).  This is %d', 'speed = 100',
  'taking 100% as much damage: %d', 'volume %d of 100', '%d (100)', 'speed on 2024/12/100: %d', 'speed AES-100 %d',
  'c++100 %d', 'printf(%d, 100)', 'speed 100: %d'];
const operands = ['攻撃力アップ:%d 基ダ×(100+%d+[コンボ:%d])÷100', 'damage * 100', '基ダ×%d÷100', 'hp <= 100', 'x > 100',
  '(a + b) / 100', '100 - %d', '基ダ-100 (%d)', '%.2f / 100', '%-5d-100', 'min(%d, 100)', 'CLAMP((%d), 100, x)', '100×%d', '+100 speed'];

test('ranges, dates, settings, percentages and plain counts are not formula operands', async () => {
  for (const text of notOperands) {
    assert.equal(automatic(text), false, `automatic: ${text}`);
    assert.equal(await manual(text), false, `manual: ${text}`);
  }
});

test('real formulas still confirm the constant in the instructions', async () => {
  for (const text of operands) {
    assert.equal(automatic(text), true, `automatic: ${text}`);
    assert.equal(await manual(text), true, `manual: ${text}`);
  }
});

test('the engine and the manual rule agree on generated texts', () => {
  const parts = ['%d', '100', ' ', ' - ', '-', '/', '+', '×', '(', ')', '[', ']', 'min', 'max (', 'x', '%', '=', '<', '>', '<=', '攻', ', ', '7', '%-3.1f'];
  let seed = 7, checked = 0;
  const next = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 4000; i++) {
    // The leading conversion and product make every text formula-like, so only
    // the operand rule decides.
    let text = '%d*y;';
    for (let k = 2 + next(7); k--;) text += parts[next(parts.length)];
    const found = [...text.matchAll(/(?<![A-Za-z0-9_.])(\d+)(?![A-Za-z0-9_]|\.\d)/g)].filter(m => m[1] === '100');
    const expected = found.some(m => isFormulaOperand(text.trim(), m.index, m.index + 3));
    checked += found.length;
    assert.equal(automatic(text), expected, JSON.stringify(text));
  }
  assert.ok(checked > 500);
});
