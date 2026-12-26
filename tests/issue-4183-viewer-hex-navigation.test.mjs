import assert from 'node:assert/strict';
import { CodeViewer } from '../js/viewer.js';

function makeViewer(mode = 'hex', fixedInstructionSize = 4, {
  size = 0x20n,
  windowRows = null,
} = {}) {
  const viewer = Object.create(CodeViewer.prototype);
  viewer.region = {
    id:'cstring',
    vmAddr:0x1000n,
    size,
    disasm:true,
    capability:{
      architecture:'arm64',
      fixedInstructionSize,
      capabilities:{ decode:'exact' },
    },
  };
  viewer.mode = mode;
  viewer.backend = null;
  viewer.variableRows = Object.freeze([]);
  viewer.variableError = null;
  viewer.totalRows = mode === 'hex'
    ? Number((size + 3n) / 4n)
    : Number((size + BigInt(fixedInstructionSize - 1)) / BigInt(fixedInstructionSize));
  viewer.windowRows = windowRows ?? viewer.totalRows;
  viewer.maxBase = Math.max(0, viewer.totalRows - viewer.windowRows);
  viewer.baseRow = 0;
  viewer.rowH = 24;
  viewer.vp = { clientHeight:240, scrollTop:0 };
  viewer.invalidate = () => {};
  return viewer;
}

{
  const viewer = makeViewer('hex');
  assert.equal(viewer.rowOfAddress(0x1000n), 0);
  assert.equal(viewer.rowOfAddress(0x1001n), 0);
  assert.equal(viewer.rowOfAddress(0x1003n), 0);
  assert.equal(viewer.rowOfAddress(0x1004n), 1);
  assert.equal(viewer.rowOfAddress(0x101fn), 7);
  assert.equal(viewer.rowOfAddress(0x1020n), null);
  assert.equal(viewer.rowAddress(viewer.rowOfAddress(0x1003n)), 0x1000n);
}

{
  const viewer = makeViewer('hex', 4, { size:0x400n, windowRows:40 });
  let navigated = null;
  const goToRow = viewer.goToRow;
  viewer.goToRow = function (row, where) {
    navigated = { row, where };
    return goToRow.call(this, row, where);
  };

  assert.equal(viewer.goToAddress(0x1183n), true);
  assert.deepEqual(navigated, { row:96, where:'third' });
  assert.equal(viewer.baseRow, 76);
  assert.equal(viewer.vp.scrollTop, 408);
  assert.equal(viewer.topRow(), 93);
  assert.equal(viewer.rowAddress(96), 0x1180n);
}

for (const fixedInstructionSize of [2, 8]) {
  const viewer = makeViewer('hex', fixedInstructionSize);
  assert.equal(viewer.rowOfAddress(0x1003n), 0);
  assert.equal(viewer.rowOfAddress(0x1004n), 1);
  assert.equal(viewer.rowAddress(1), 0x1004n);
}

{
  const viewer = makeViewer('asm');
  assert.equal(viewer.rowOfAddress(0x1000n), 0);
  assert.equal(viewer.rowOfAddress(0x1001n), null);
}

{
  const viewer = makeViewer('asm', 8);
  assert.equal(viewer.rowOfAddress(0x1004n), null);
  assert.equal(viewer.rowOfAddress(0x1008n), 1);
}

// REG-HEX-WORDS: a four-word line is still selected one word at a time.
// Reveal the whole line at the bottom and keep the selected word on return.
for (const words of [2, 4]) {
  const viewer = makeViewer('hex', 4, { size: 0x800n });
  viewer.wordsPerLine = words;
  viewer.rowH = 24 / words;
  viewer.vp.clientHeight = 480;
  for (let column = 0; column < words; column++) {
    viewer.vp.scrollTop = 0;
    viewer.revealRow(20 * words + column);
    assert.equal(viewer.topRow(), words);
    viewer.revealRow(column);
    assert.equal(viewer.topRow(), 0);
  }
  viewer.selAnchor = viewer.selFocus = 10 * words + 1;
  const address = viewer.rowAddress(viewer.selectedRow);
  viewer.markedRow = -1;
  viewer.pool = [];
  viewer.rowsEl = { style: {} };
  viewer.vp.classList = { toggle() {} };
  viewer.setMode('asm');
  assert.equal(viewer.rowAddress(viewer.selectedRow), address);
  assert.equal(viewer.selectedRow - viewer.topRow(), 10);
}

// REG-JUMP-LABEL (#10182): a recycled row that showed "b #0x2000" must not keep
// loc_2000 when it is painted as "bl #0x2000", nor the other way round.
{
  const viewer = makeViewer('asm', 4, { size: 0x800n });
  viewer.symbols = { functionCount: 0, nameAt: () => '' };
  const node = () => ({ dataset: {}, classList: { add() {} }, children: [], textContent: '', appendChild(child) { this.children.push(child); return child; } });
  const before = globalThis.document;
  globalThis.document = { createElement: node, createTextNode: (text) => ({ textContent: text }) };
  try {
    const row = { _o: node() };
    const label = (mn) => { row._o.children = []; viewer._setOps(row, '#0x2000', mn); return row._o.children[0]?.textContent; };
    assert.equal(label('b'), 'loc_2000');
    assert.equal(label('bl'), 'sub_2000');
    assert.equal(label('b'), 'loc_2000');

    // REG-X86-GOT-LABEL: only a complete destination operand is a link.
    const render = (mn, operands) => {
      const cell = node();
      viewer._setOps({ _o: cell }, operands, mn);
      return cell.children;
    };
    viewer.symbols.nameAt = addr => addr === 0x2f1bn ? 'unrelated' : '';
    for (const [mn, operands] of [
      ['call', 'qword ptr [rip + 0x2f1b]'],
      ['call', 'qword ptr [rip + 0x2f4b]'],
      ['jmp', 'qword ptr [rax + rcx*8 + 0x20]'],
      ['callq', 'qword ptr [0x1234]'],
    ]) {
      const nodes = render(mn, operands);
      assert.equal(nodes.map(child => child.textContent).join(''), operands);
      assert.ok(nodes.every(child => !child.dataset?.targetAddr));
    }
    assert.equal(render('call', '0x2f1b')[0].textContent, 'unrelated');
    assert.equal(render('call', '0x1129')[0].textContent, 'sub_1129');
    assert.equal(render('jmp', '0x1000')[0].textContent, 'loc_1000');
    const tbz = render('tbz', 'w1, #0x1, #0x2000');
    assert.deepEqual(tbz.flatMap(child => child.dataset?.targetAddr || []), ['0x2000']);
  } finally { globalThis.document = before; }
}

console.log('Issue #4183 viewer hex navigation regression passed');
