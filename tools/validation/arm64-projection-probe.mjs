import assert from 'node:assert/strict';

import '../../js/words.js';
import { buildSemanticModel } from '../../js/blocks.js';
import { buildValues, render } from '../../js/expr.js';
import { decompile as decompileLegacy, decompiledText, vectorByteStatement } from '../../js/decompile-legacy.js';

function modelOf(lines) {
  const base = 0x100000n;
  const raw = lines.map((t, row) => {
    const i = t.indexOf(' ');
    return { row, address: base + BigInt(row * 4), mn: i < 0 ? t : t.slice(0, i), ops: i < 0 ? '' : t.slice(i + 1) };
  });
  const rowByAddr = new Map(raw.map((r) => [r.address.toString(), r.row]));
  return buildSemanticModel(raw, {
    startRow: 0,
    endRow: raw.length - 1,
    rowOfAddress: (a) => rowByAddr.get(BigInt(a).toString()) ?? null,
    addrOfRow: (row) => raw[row]?.address ?? null,
    symbolFor: () => null,
    name: 'arm64_projection_probe',
  });
}

// #10101 REG-ARM64-VECTOR-BYTES. Independently encode all valid words,
// including every alias. Check the actual legacy projection, not a copy of
// its field decoder. Flipping any fixed bit must leave the accepted space.
const ctx = { usedVars:new Set() };
const statement = (text, { dst, reads }) => ({ text, dst, reads });
const project = (op, word) => vectorByteStatement(op, word, ctx, statement);
let count = 0;
for (const op of ['eor3', 'ext']) {
  const xor = op === 'eor3';
  const base = xor ? 0xce000000 : 0x6e000000;
  for (const bit of [15, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, ...(xor ? [] : [10])]) {
    assert.equal(project(op, base ^ (1 << bit)), null);
  }
  assert.equal(project(xor ? 'ext' : 'eor3', base), null);
  for (let n = 0; n < 32; ++n) for (let m = 0; m < 32; ++m) {
    for (let a = 0; a < (xor ? 32 : 16); ++a) {
      const shift = 8 * a;
      const expr = xor ? 'v' + n + ' ^ v' + m + ' ^ v' + a
        : !a ? 'v' + n : '((uint128)v' + n + ' >> ' + shift + ') | ((uint128)v' + m + ' << ' + (128 - shift) + ')';
      const inputs = xor ? ['v' + n, 'v' + m, 'v' + a] : ['v' + n, 'v' + m];
      for (let d = 0; d < 32; ++d) {
        const word = base + d + 32*n + 65536*m + (xor ? 1024 : 2048)*a;
        const out = project(op, word);
        assert.equal(out.dst, 'v' + d);
        assert.equal(out.reads.join(','), inputs.join(','));
        assert.equal(out.text, 'v' + d + ' = ' + expr + ';');
        ++count;
      }
    }
  }
}
assert.equal(count, 1572864);
function decoded(rows) {
  const model = modelOf(rows.map(r => r[0]));
  model.instructions.forEach((ins, i) => { ins.word = rows[i][1] >>> 0; });
  return model;
}
const eor = ['eor v0.8b, v1.8b, v0.8b', 0x2e201c20];
const fmov = ['fmov x0, d0', 0x9e660000];
const nop = ['nop', 0xd503201f];
const zero = ['movi v0.2d, #0', 0x6f00e400];
const insert = ['mov v0.b[0], w9', 0x4e011d20];
function verifyMove(rows, accepted) {
  const graph = buildValues(decoded(rows));
  const value = graph.defs.get(rows.length - 1).x0;
  assert.equal(value.op === 'uxt64', accepted, rows.map(r => r[0]).join('; '));
  if (accepted) assert.doesNotMatch(render(value), /double/);
}
function verifyInsert(rows, accepted) {
  const graph = buildValues(decoded(rows));
  const value = graph.defs.get(rows.length - 1)?.v0;
  assert.equal(Boolean(value && /& (255|0xFF)\b/i.test(render(value))), accepted);
}
for (let i = 0; i <= 4; ++i) verifyMove([eor, ...Array(i).fill(nop), fmov], i < 4);
verifyMove([eor, zero, fmov], false);
verifyMove([eor, ['bl #0x100808', 0x94000201], fmov], false);
verifyMove([['b.eq #0x100008', 0x54000040], eor, fmov], false);
verifyMove([['eor v1.8b, v1.8b, v0.8b', 0x2e201c21], fmov], false);
verifyInsert([zero, insert], true);
verifyInsert([zero, nop, insert], false);
verifyInsert([['movi v1.2d, #0', 0x6f00e401], insert], false);
for (const [row, first] of [[eor, 10], [fmov, 10], [insert, 10], [zero, 5]]) {
  for (let bit = first; bit < 32; ++bit) {
    if (row === eor && bit >= 16 && bit <= 20) continue;
    const bad = [row[0], row[1] ^ (1 << bit)];
    if (row === eor || row === fmov) verifyMove([row === eor ? bad : eor, row === fmov ? bad : fmov], false);
    else verifyInsert([row === zero ? bad : zero, row === insert ? bad : insert], false);
  }
}
console.log('ARM64 production matcher and expression checks:', count, 'EOR3/EXT words, FMOV/INS controls');

// Match the exact emitted operands before proving NZCV in the Python runner.
for (const bits of [32, 64]) {
  const reg = bits === 32 ? 'w' : 'x';
  const a = '__hex_adds_l0', b = '__hex_adds_r0';
  const u = x => '(uint' + bits + ')(' + x + ')';
  const s = x => '(int' + bits + ')(' + x + ')';
  const sum = '(' + a + ' + ' + b + ')';
  const usum = '(' + u(a) + ' + ' + u(b) + ')';
  const neg = '(int' + bits + ')' + usum;
  const overflow = s('~(' + a + ' ^ ' + b + ') & (' + a + ' ^ ' + sum + ')');
  const lt = '((' + s(a) + ' < 0 && ' + s(b) + ' < 0) || ((' + s(a) + ' < 0 || ' + s(b) + ' < 0) && ' + neg + ' < 0))';
  const forms = {
    eq:sum + ' == 0', ne:sum + ' != 0', mi:neg + ' < 0', pl:neg + ' >= 0',
    cs:'(' + usum + ' < ' + u(a) + ')', cc:'(' + usum + ' >= ' + u(a) + ')',
    hi:'(' + sum + ' < ' + a + ' && ' + sum + ' != 0)', ls:'(' + sum + ' >= ' + a + ' || ' + sum + ' == 0)',
    vs:overflow + ' < 0', vc:overflow + ' >= 0', lt, ge:'!(' + lt + ')',
    le:'(' + usum + ' == 0 || ' + lt + ')', gt:'(' + usum + ' != 0 && !(' + lt + '))',
  };
  for (const [cc, expected] of Object.entries(forms)) {
    const model = modelOf(['adds ' + reg + '10, ' + reg + '9, ' + reg + '10',
      'crc32' + reg + ' w11, w1, ' + reg + '10', 'add ' + reg + '10, ' + reg + '2, #16',
      'crc32' + reg + ' w12, w1, ' + reg + '10', 'b.' + cc + ' #0x100000', 'mov x0, x12', 'ret']);
    const code = decompiledText(decompileLegacy(model, { addr:0x100000n, name:'flag_probe' }));
    assert.ok(code.includes('uint' + bits + '_t ' + a + ', ' + b + ';'), code);
    assert.ok(code.includes('x10 = ' + a + ' + ' + b + ';'), code);
    assert.ok(code.includes('while (' + expected + ');'), code);
  }
}
console.log('ADDS: 28 emitted branch predicates with intervening writes');
