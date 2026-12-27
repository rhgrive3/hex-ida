import assert from 'node:assert/strict';
import { graphRoutingDiagnostics, layoutNodes } from '../js/graph-routing.js';
import { callGraph, renderGraph } from '../js/graphview-base.js';
import { cfgGraph } from '../js/graphview.js';

// REG-FLOW-CALL: the canonical projection and the row-based CFG share
// exact target resolution. Text alone and indirect calls are not proof.
const target = 0x101ac1ca8n;
const direct = { mnemonic: 'bl', operands: '#0x101ac1ca8', callTarget: target };
const instructions = [
  direct,
  { ...direct, callTarget: null },
  { ...direct, callTarget: target + 4n, operands: '#0x101ac1cac' },
  { mnemonic: 'blr', operands: 'x0', callTarget: target },
].map((inst, row) => ({ ...inst, row }));
for (const model of [
  { instructions, basicBlocks: [{ index: 0, rows: [0, 1, 2, 3], startRow: 0, endRow: 3 }] },
  { __canonicalCfg: { blocks: [{ id: 'entry' }] }, blocks: [{ semanticBlockId: 'entry', insts: instructions }] },
]) {
  const graph = cfgGraph(model, { nameAt: addr => addr === target ? '_NSSearchPathForDirectoriesInDomains' : null });
  assert.deepEqual(graph.nodes[0].lines, [
    'bl _NSSearchPathForDirectoriesInDomains', 'bl #0x101ac1ca8', 'bl #0x101ac1cac', 'blr x0',
  ]);
}

const emptyLayout = layoutNodes([], [], new Map());
assert.equal(emptyLayout.width, 252);
assert.ok(Number.isFinite(emptyLayout.height) && emptyLayout.height > 0, 'empty layouts need a positive canvas height');
const emptyGraph = graphRoutingDiagnostics([], []);
assert.equal(emptyGraph.routes.length, 0);
assert.ok(Number.isFinite(emptyGraph.height) && emptyGraph.height > 0, 'empty graph diagnostics need a positive canvas height');

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = new Map();
    this.style = {};
    this.clientWidth = 320;
    this.clientHeight = 320;
    this.scrollLeft = 0;
    this.scrollTop = 0;
  }
  append(...children) { this.children.push(...children); }
  addEventListener() {}
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) || null; }
  getBoundingClientRect() { return { left:0, top:0, width:this.clientWidth, height:this.clientHeight }; }
}

const previousDocument = globalThis.document;
const previousAnimationFrame = globalThis.requestAnimationFrame;
globalThis.document = {
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_namespace, tag) => new FakeElement(tag),
};
globalThis.requestAnimationFrame = (callback) => { callback(); return 0; };
try {
  const emptyRendered = renderGraph([], []);
  const svg = emptyRendered.children.find((node) => node.tag === 'svg');
  assert.ok(svg, 'empty graph rendering must create an SVG');
  assert.equal(svg.getAttribute('height'), String(emptyLayout.height));
  assert.match(svg.getAttribute('viewBox'), /^0 0 \d+ [1-9]\d*$/);

  // PR #10210: a wide Call Graph name needs its full label even though
  // this graph does not tokenize instructions.
  const name = '呼び出し先の関数名'.repeat(3);
  const calls = callGraph({
    callersOf: () => [{ addr: 1n }],
    functionRange: () => null,
  }, null, 2n, { label: addr => addr === 2n ? name : 'bl caller' });
  const rendered = renderGraph(calls.nodes, calls.edges);
  const graph = rendered.children.find(node => node.tag === 'svg');
  const line = id => graph.children.find(node => node.getAttribute('data-node-id') === id)
    .children.find(node => node.getAttribute('class') === 'g-line');
  assert.match(line('2').textContent, /…$/);
  assert.equal(line('2').children.find(node => node.tag === 'title')?.textContent, name);
  assert.equal(line('1').children.some(node => node.tag === 'title'), false);
} finally {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
  if (previousAnimationFrame === undefined) delete globalThis.requestAnimationFrame;
  else globalThis.requestAnimationFrame = previousAnimationFrame;
}

const nodes = Array.from({ length: 7 }, (_, id) => ({
  id,
  title: `B${id}`,
  lines: [`op_${id}`],
}));

const edges = [
  { from: 0, to: 1, kind: 'true', label: 'T' },
  { from: 0, to: 2, kind: 'false', label: 'F' },
  { from: 1, to: 3, kind: 'jump' },
  { from: 2, to: 3, kind: 'jump' },
  { from: 3, to: 4, kind: 'jump' },
  { from: 0, to: 4, kind: 'jump' },
  { from: 1, to: 5, kind: 'jump' },
  { from: 4, to: 6, kind: 'jump' },
  { from: 5, to: 6, kind: 'jump' },
  { from: 6, to: 1, kind: 'back', label: 'loop' },
];

const graph = graphRoutingDiagnostics(nodes, edges);
assert.equal(graph.routes.length, edges.length);
assert.ok(graph.width > 0 && graph.height > 0);

const routesFrom0 = graph.routes.filter((route) => route.edge.from === 0);
assert.equal(
  new Set(routesFrom0.map((route) => route.points[0].x.toFixed(3))).size,
  routesFrom0.length,
  'fan-out edges must use distinct source ports',
);

const routesInto6 = graph.routes.filter((route) => route.edge.to === 6);
assert.equal(
  new Set(routesInto6.map((route) => route.points.at(-1).x.toFixed(3))).size,
  routesInto6.length,
  'fan-in edges must use distinct target ports',
);

const longForward = graph.routes.find((route) => route.edge.from === 0 && route.edge.to === 4);
assert.equal(longForward?.external, true, 'long forward edge must use an external lane');

const backEdge = graph.routes.find((route) => route.edge.kind === 'back');
assert.equal(backEdge?.external, true, 'back edge must use an external lane');

function crossesRectInterior(a, b, rect) {
  const epsilon = 0.5;
  const left = rect.x + epsilon;
  const right = rect.x + rect.w - epsilon;
  const top = rect.y + epsilon;
  const bottom = rect.y + rect.h - epsilon;

  if (Math.abs(a.x - b.x) < 1e-6) {
    if (!(a.x > left && a.x < right)) return false;
    const low = Math.min(a.y, b.y);
    const high = Math.max(a.y, b.y);
    return high > top && low < bottom;
  }
  if (Math.abs(a.y - b.y) < 1e-6) {
    if (!(a.y > top && a.y < bottom)) return false;
    const low = Math.min(a.x, b.x);
    const high = Math.max(a.x, b.x);
    return high > left && low < right;
  }
  throw new Error(`non-orthogonal segment: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
}

function collinearOverlap(a, b) {
  const aHorizontal = Math.abs(a.a.y - a.b.y) < 1e-6;
  const bHorizontal = Math.abs(b.a.y - b.b.y) < 1e-6;
  if (aHorizontal !== bHorizontal) return 0;

  if (aHorizontal) {
    if (Math.abs(a.a.y - b.a.y) > 1e-6) return 0;
    const low = Math.max(Math.min(a.a.x, a.b.x), Math.min(b.a.x, b.b.x));
    const high = Math.min(Math.max(a.a.x, a.b.x), Math.max(b.a.x, b.b.x));
    return high - low;
  }

  if (Math.abs(a.a.x - b.a.x) > 1e-6) return 0;
  const low = Math.max(Math.min(a.a.y, a.b.y), Math.min(b.a.y, b.b.y));
  const high = Math.min(Math.max(a.a.y, a.b.y), Math.max(b.a.y, b.b.y));
  return high - low;
}

function assertRoutingGeometry(routed, name) {
  const segments = [];
  routed.routes.forEach((route, routeIndex) => {
    for (let i = 1; i < route.points.length; i++) {
      const a = route.points[i - 1];
      const b = route.points[i];
      assert.ok(
        Math.abs(a.x - b.x) < 1e-6 || Math.abs(a.y - b.y) < 1e-6,
        `${name}: all routing segments must remain orthogonal`,
      );
      segments.push({ routeIndex, a, b });

      for (const [id, rect] of routed.nodes) {
        if (id === route.edge.from || id === route.edge.to) continue;
        assert.equal(
          crossesRectInterior(a, b, rect),
          false,
          `${name}: edge ${route.edge.from}->${route.edge.to} crosses node ${id}`,
        );
      }
    }
  });

  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      if (segments[i].routeIndex === segments[j].routeIndex) continue;
      assert.ok(
        collinearOverlap(segments[i], segments[j]) <= 0.5,
        `${name}: separate edges must not share a visible line segment`,
      );
    }
  }
}

assertRoutingGeometry(graph, 'basic');

/* Regression: dense fan-out + long forward + multiple back edges used to share tracks. */
const denseNodes = Array.from({ length: 9 }, (_, id) => ({ id, title: `B${id}`, lines: [`op_${id}`] }));
const denseEdges = [
  { from: 0, to: 1, kind: 'true' }, { from: 0, to: 2, kind: 'false' }, { from: 0, to: 3, kind: 'jump' },
  { from: 1, to: 4, kind: 'jump' }, { from: 2, to: 4, kind: 'jump' }, { from: 3, to: 5, kind: 'jump' },
  { from: 4, to: 6, kind: 'jump' }, { from: 5, to: 6, kind: 'jump' }, { from: 0, to: 6, kind: 'jump' },
  { from: 1, to: 7, kind: 'jump' }, { from: 2, to: 7, kind: 'jump' }, { from: 6, to: 8, kind: 'jump' },
  { from: 7, to: 8, kind: 'jump' }, { from: 8, to: 1, kind: 'back' }, { from: 7, to: 2, kind: 'back' },
];
assertRoutingGeometry(graphRoutingDiagnostics(denseNodes, denseEdges), 'dense corridors');

/* Regression: many edges leaving one block used to overlap on the first horizontal jog. */
const fanNodes = [
  8, 7, 10, 15, 11, 19, 13, 9, 31, 7,
].map((length, id) => ({ id, title: `B${id}`, lines: ['x'.repeat(length)] }));
const fanEdges = [
  { from: 0, to: 1, kind: 'jump' }, { from: 0, to: 4, kind: 'jump' }, { from: 0, to: 8, kind: 'true' },
  { from: 1, to: 2, kind: 'jump' }, { from: 1, to: 3, kind: 'true' }, { from: 1, to: 5, kind: 'true' },
  { from: 1, to: 6, kind: 'true' }, { from: 1, to: 7, kind: 'true' }, { from: 1, to: 9, kind: 'true' },
  { from: 2, to: 3, kind: 'jump' }, { from: 2, to: 8, kind: 'true' }, { from: 3, to: 4, kind: 'jump' },
  { from: 3, to: 7, kind: 'jump' }, { from: 4, to: 5, kind: 'jump' }, { from: 5, to: 6, kind: 'jump' },
  { from: 5, to: 7, kind: 'true' }, { from: 6, to: 7, kind: 'jump' }, { from: 6, to: 8, kind: 'true' },
  { from: 6, to: 9, kind: 'jump' }, { from: 7, to: 8, kind: 'jump' }, { from: 8, to: 9, kind: 'jump' },
  { from: 6, to: 3, kind: 'back' }, { from: 9, to: 2, kind: 'back' },
];
assertRoutingGeometry(graphRoutingDiagnostics(fanNodes, fanEdges), 'fan-out jogs');

console.log('graph-routing: ok');
