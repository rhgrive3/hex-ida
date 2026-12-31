// REG-BRANCH-LANES: the arrows beside the assembly changed lane and shape while
// scrolling. Lanes were dealt out among the rows on screen, and an end outside
// the screen was pulled to its edge. Where an arrow stands must follow from the
// code alone: the same jump keeps its lane and its two ends at every offset.
import assert from 'node:assert/strict';
import test from 'node:test';

const VMA = 0x100000000n;
const ROWS = 1024 * 3;

class Node {
  constructor(tag, doc) {
    this.tagName = tag; this.ownerDocument = doc; this.nodeType = 1;
    this.children = []; this.style = {}; this.dataset = {}; this.attributes = {}; this.className = ''; this.textContent = '';
    const names = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      contains: name => names().has(name),
      toggle: (name, on) => { const all = names(); const next = on ?? !all.has(name); if (next) all.add(name); else all.delete(name); this.className = [...all].join(' '); return next; },
      add: name => this.classList.toggle(name, true), remove: name => this.classList.toggle(name, false),
    };
  }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { if (node.isFragment) this.children.push(...node.children); else this.children.push(node); return node; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener() {} removeEventListener() {} remove() {}
  querySelectorAll() { return []; } closest() { return null; }
  getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
}
const doc = {
  createElement: tag => new Node(tag, doc), createElementNS: (_ns, tag) => new Node(tag, doc),
  createTextNode: value => ({ nodeValue: value }),
  createDocumentFragment: () => { const node = new Node('#fragment', doc); node.isFragment = true; return node; },
  addEventListener() {}, removeEventListener() {},
};
globalThis.document = doc;
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};

const { CodeViewer } = await import('../../js/viewer.js');

const hex = row => '#0x' + (VMA + BigInt(row) * 4n).toString(16);
/** Loops inside loops, early exits, a border between two blocks, and a tail call. */
const JUMPS = new Map([
  [40, 12], [38, 20], [36, 30], [22, 41], [24, 41], [27, 41], [33, 60], [58, 14], [70, 8],
  [90, 160], [95, 158], [100, 140], [104, 139], [110, 138], [112, 137], [115, 136],
  [1010, 1040], [1045, 1005], [1015, 1020], [1060, 1050],
  [300, 2900],
]);
function chunk(c) {
  const mn = [], ops = [];
  for (let i = 0; i < 1024; i++) {
    const to = JUMPS.get(c * 1024 + i);
    mn.push(to == null ? 'nop' : to < c * 1024 + i ? 'b' : 'b.eq');
    ops.push(to == null ? '' : hex(to));
  }
  return { mn, ops, bytes: new Uint8Array(4096) };
}
function mount({ height = 600, chunks = new Map([0, 1, 2].map(c => [c, chunk(c)])), width = 900 } = {}) {
  const vp = new Node('div', doc), rows = new Node('div', doc);
  Object.assign(vp, { clientHeight: height, clientWidth: width, scrollTop: 0, scrollHeight: ROWS * 24 });
  const viewer = new CodeViewer({
    viewport: vp, rows,
    backend: { gen: 1, peek: (_id, c, asm) => (asm ? chunks.get(c) : chunks.get(c)) || null, request() {} },
  });
  viewer.setRegion({ id: 'text', vmAddr: VMA, size: BigInt(ROWS * 4), disasm: true, exec: true });
  return { viewer, vp };
}
const settle = viewer => { viewer.frame = 0; viewer._render(); };
/** What is drawn for the jump in each painted row, in pixels of the whole listing. */
function drawn(viewer) {
  const layer = viewer.branches, out = new Map();
  const top = parseFloat(layer.style.top) || 0;
  const rowOf = y => Math.floor((y + top) / viewer.rowH);
  for (const path of layer.children) {
    const d = path.getAttribute('d') || '';
    for (const m of d.matchAll(/M[-\d.]+ ([-\d.]+)H([-\d.]+)q[-\d. ]+V([-\d.]+)/g)) out.set(rowOf(Number(m[1])), { lane: m[2], end: Number(m[3]) + top });
    // A stub stands at its own line and only says up or down.
    for (const m of d.matchAll(/M([-\d.]+) ([-\d.]+)v([-\d.]+)/g)) out.set(rowOf(Number(m[2]) + Number(m[3]) / 2), { lane: m[1], end: Math.sign(Number(m[3])) });
  }
  return out;
}

test('a jump keeps its lane and both ends at every scroll offset', () => {
  const { viewer, vp } = mount();
  const seen = new Map();
  const offsets = [];
  for (let row = 0; row <= 170; row += 3) offsets.push(row * viewer.rowH + (row % 5));
  for (let row = 970; row <= 1080; row += 3) offsets.push(row * viewer.rowH);
  for (const offset of [...offsets, ...offsets.reverse()]) {
    vp.scrollTop = offset;
    settle(viewer);
    const first = Math.ceil(offset / viewer.rowH), last = Math.floor((offset + vp.clientHeight) / viewer.rowH) - 1;
    const arrows = drawn(viewer);
    for (const row of JUMPS.keys()) {
      if (row < first || row > last) continue;
      const arrow = arrows.get(row);
      assert.ok(arrow, `the jump in row ${row} is drawn at offset ${offset}`);
      const known = seen.get(row);
      if (known) assert.deepEqual(arrow, known, `row ${row} at offset ${offset}`);
      else seen.set(row, arrow);
    }
  }
  assert.deepEqual([...seen.keys()].sort((a, b) => a - b), [...JUMPS.keys()].filter(row => row !== 300).sort((a, b) => a - b));
});

test('which other blocks are in memory does not move an arrow', () => {
  const all = mount();
  const alone = mount({ chunks: new Map([[1, chunk(1)]]) });
  for (const { viewer, vp } of [all, alone]) { vp.scrollTop = 1024 * viewer.rowH; settle(viewer); }
  const expected = drawn(all.viewer), actual = drawn(alone.viewer);
  for (const row of [1045, 1060]) assert.deepEqual(actual.get(row), expected.get(row), `row ${row}`);
});

test('ordinary scroll frames leave the drawing alone', () => {
  const { viewer, vp } = mount();
  vp.scrollTop = 70 * viewer.rowH; settle(viewer);
  let writes = 0;
  for (const path of viewer.branches.children) {
    const set = path.setAttribute.bind(path);
    path.setAttribute = (...args) => { writes++; set(...args); };
  }
  for (let i = 1; i <= 8; i++) { vp.scrollTop = 70 * viewer.rowH + i * 7; settle(viewer); }
  assert.equal(writes, 0);
});

test('a shorter listing of the same code does not keep a drawing that reaches past its end', () => {
  // PR #10210 (workbench-boundaries): the overhang became scroll range.
  const { viewer } = mount();
  settle(viewer);
  viewer.setRegion({ ...viewer.region, size: 19n * 4n });
  settle(viewer);
  const layer = viewer.branches;
  assert.ok(parseFloat(layer.style.top) + parseFloat(layer.style.height) <= 19 * viewer.rowH, layer.style.height);
});

test('x86: a jump keeps its lane when more instructions are decoded around it', () => {
  // Two-byte jumps and three-byte fillers: rows are not a fixed number of bytes.
  const decode = (from, to) => {
    const rows = [];
    for (let i = from; i < to; i++) {
      const address = VMA + BigInt(i) * 3n;
      const target = i === 40 ? 30 : i === 44 ? 25 : i === 26 ? 50 : null;
      rows.push({ address, length: 3, bytes: new Uint8Array(3), mnemonic: target == null ? 'nop' : i === 44 ? 'jmp' : 'jne', opStr: target == null ? '' : '0x' + (VMA + BigInt(target) * 3n).toString(16) });
    }
    return Object.freeze(rows);
  };
  const lanes = (from, to) => {
    const { viewer } = mount();
    const blocks = (viewer.variableRows = decode(from, to), viewer._variableBranchBlocks('x86_64'));
    return Object.fromEntries(blocks.flatMap(({ at, layout }) => layout.lines.map(line => [String(viewer.variableRows[at + line.from[0]].address), line.lane])));
  };
  const alone = lanes(0, 80);
  assert.equal(Object.keys(alone).length, 3);
  assert.deepEqual(lanes(0, 1200)[String(VMA + 120n)], alone[String(VMA + 120n)]);
  assert.deepEqual(Object.entries(lanes(0, 1200)).slice(0, 3), Object.entries(alone).slice(0, 3));
});

test('REG-BRANCH-CONDITION: a jump is dashed when it depends on a condition, whatever its way and its neighbours', () => {
  // b.ne up at the end of a loop; b.eq and b that meet in row 20; b up.
  const jumps = new Map([[12, ['b.ne', 4]], [15, ['b.eq', 20]], [17, ['b', 20]], [30, ['b', 26]]]);
  const mn = [], ops = [];
  for (let i = 0; i < 1024; i++) { const [name, to] = jumps.get(i) ?? ['nop', null]; mn.push(name); ops.push(to == null ? '' : hex(to)); }
  const { viewer } = mount({ chunks: new Map([[0, { mn, ops, bytes: new Uint8Array(4096) }]]) });
  settle(viewer);
  const [solid, dashed] = viewer.branches.children.map(path => [...path.getAttribute('d').matchAll(/M[-\d.]+ ([-\d.]+)H[-\d.]+q/g)]
    .map(m => Math.floor((Number(m[1]) + (parseFloat(viewer.branches.style.top) || 0)) / viewer.rowH)).sort((a, b) => a - b));
  assert.deepEqual({ solid, dashed }, { solid: [17, 30], dashed: [12, 15] });
  // Two dashed starts on one line fall on each other: a row is a whole number of dashes.
  const dash = Number(viewer.branches.children[1].style.strokeDasharray);
  assert.ok(dash > 2 && dash < 4 && Math.abs(viewer.rowH / (2 * dash) % 1) < 1e-9, String(dash));
});

test('lanes never overlap, and far or leaving jumps are stubs', async () => {
  const { layoutBranches, BRANCH_REACH, UP_LANE, DOWN_LANE } = await import('../../js/viewer/architecture-presentation.js');
  // 1024 deterministic jumps, most of them more crowded than any real function.
  let seed = 7;
  const next = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const jumps = Array.from({ length: 400 }, (_, i) => {
    const from = i * 2, to = from - 200 + next(400);
    return { from, to, down: to > from, always: next(2) === 0 };
  }).filter(jump => jump.from !== jump.to);
  jumps.push({ from: 1001, to: null, down: true, always: true });
  const { lines, stubs } = layoutBranches(jumps, 1024);
  assert.equal(lines.reduce((n, line) => n + line.from.length, 0) + stubs.length, jumps.length, 'every jump is shown once');
  assert.ok(stubs.some(jump => jump.from === 1001));
  for (const line of lines) {
    assert.ok(line.high - line.low <= BRANCH_REACH);
    assert.equal(line.lane === UP_LANE, line.to < 0);
    assert.equal(line.lane === DOWN_LANE, line.to >= 1024);
    for (const other of lines) {
      if (other === line || other.lane !== line.lane) continue;
      assert.ok(other.high < line.low || other.low > line.high, JSON.stringify([line, other]));
    }
  }
  // A short loop inside a longer one stands nearer to the text.
  const nested = layoutBranches([{ from: 50, to: 10, down: false, always: true }, { from: 30, to: 20, down: false, always: true }], 1024).lines;
  assert.ok(nested.find(line => line.to === 20).lane < nested.find(line => line.to === 10).lane);
});
