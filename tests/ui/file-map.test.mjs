/*
 * REG-WORKBENCH-FRAME: the map of the code. Its columns must name the function
 * their first byte belongs to, also above 2^53 and for starts outside the region.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFileMap, floorIndex, mapColumns } from '../../js/ui/file-map.js';

const columns = (starts, from, size, width) => [...mapColumns({ starts: BigUint64Array.from(starts), from, size, width })];

test('each column shows the function that holds its first byte', () => {
  assert.deepEqual(columns([0x100n, 0x120n, 0x180n], 0x100n, 0x100n, 8), [0, 1, 1, 1, 2, 2, 2, 2]);
});

test('bytes before the first function belong to none, even after another section', () => {
  assert.deepEqual(columns([0x10n, 0x140n], 0x100n, 0x80n, 4), [-1, -1, 1, 1]);
});

test('addresses above 2^53 are not rounded', () => {
  const base = 0xffff_fff0_0000_0000n;
  assert.deepEqual(columns([base, base + 3n], base, 4n, 4), [0, 0, 0, 1]);
});

test('no functions, no room and no bytes draw nothing', () => {
  assert.deepEqual(columns([], 0n, 16n, 3), [-1, -1, -1]);
  assert.deepEqual(columns([0n], 0n, 16n, 0), []);
  assert.deepEqual(columns([0n], 0n, 0n, 2), [-1, -1]);
  assert.equal(floorIndex([], 1n), -1);
});

test('the cost follows the width, not the number of functions', () => {
  let reads = 0;
  const count = 1_000_000;
  const starts = new Proxy({ length: count }, { get: (target, key) => (key === 'length' ? count : (reads++, BigInt(Number(key)) * 16n)) });
  mapColumns({ starts, from: 0n, size: BigInt(count) * 16n, width: 1000 });
  assert.ok(reads <= 1001 * 21, String(reads));
});

test('REG-MAP-RANGES: bounded searches match the last in-region start at every sampled byte', () => {
  const base = 0xffff_fff0_0000_0000n;
  const list = [0n, 2n, 2n, 3n, 7n, 8n, 14n, 23n].map(offset => base + offset);
  for (let from = base; from <= base + 24n; from++) {
    for (const size of [1n, 7n, 26n]) {
      for (const width of [1, 2, 3, 8, 31]) {
        const expected = Array.from({ length: width }, (_, x) => {
          const byte = from + size * BigInt(x) / BigInt(width);
          return list.findLastIndex(start => start >= from && start <= byte);
        });
        assert.deepEqual(columns(list, from, size, width), expected);
      }
    }
  }
});

test('REG-MAP-RANGES: neighbouring columns narrow the search on sparse and dense tracks', () => {
  const reads = [4, 1_000_000].map(length => {
    let count = 0;
    const starts = new Proxy({ length }, {
      get: (_, key) => key === 'length' ? length : (count++, BigInt(key) * 16n),
    });
    const result = mapColumns({ starts, from: 0n, size: BigInt(length) * 16n, width: 1000 });
    assert.deepEqual([...result], Array.from({ length: 1000 }, (_, x) => Math.floor(x * length / 1000)));
    return count;
  });
  assert.ok(reads[0] < 100 && reads[1] < 13_000, String(reads));
});

function mountMap(t) {
  const state = { starts: [0n, 50n], area: { vmAddr: 0n, size: 100n }, current: null, name: 'main' };
  const fills = [], opened = [];
  const work = { boxes: 0, labels: 0, positions: 0 };
  const context = {
    fillRect(...rect) { fills.push([this.fillStyle, ...rect]); },
    clearRect() { fills.length = 0; },
  };
  const canvas = {
    clientWidth: 100, clientHeight: 4, getContext: () => context,
    getBoundingClientRect() { work.boxes++; return { left: 10, width: this.clientWidth }; },
  };
  const root = Object.assign(new EventTarget(), {
    offsetWidth: 120, append() {}, remove() {}, setAttribute(k, v) { this[k] = v; },
    dataset: new Proxy({}, {
      set(target, key, value) { work.labels++; return Reflect.set(target, key, value); },
      deleteProperty(target, key) { work.labels++; return Reflect.deleteProperty(target, key); },
    }),
    style: {
      setProperty(key, value) { work.positions++; this[key] = value; },
      getPropertyValue(key) { return this[key] || ''; },
    },
  });
  const doc = Object.assign(new EventTarget(), {
    documentElement: { dataset: { theme: 'dark' } },
    createElement: tag => tag === 'canvas' ? canvas : root,
  });
  let map;
  t.after(() => map?.destroy());
  for (const [key, value] of Object.entries({ document: doc, getComputedStyle: () => root.style })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    globalThis[key] = value;
  }
  map = createFileMap({
    starts: () => state.starts, region: () => state.area, nameAt: () => state.name,
    currentFunction: () => state.current, bookmarks: () => [75n], open: address => opened.push(address),
  });
  const point = (type, x) => root.dispatchEvent(Object.assign(new Event(type), { clientX: x + 10, offsetX: x }));
  return { map, root, canvas, state, fills, opened, point, work };
}

test('REG-MAP-REDRAW: reuse storage but repaint changed starts, theme, selection and dimensions', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { map, state, canvas, fills, opened, point } = mountMap(t);
  const allocations = t.mock.method(globalThis, 'Int32Array');
  map.setVisible(true);
  point('click', 55);
  for (let i = 0; i < 99; i++) map.draw();
  const sameWidth = allocations.mock.callCount();
  state.starts[1] = 60n;
  state.current = 60n;
  document.documentElement.dataset.theme = 'light';
  fills.length = 0;
  map.markCurrent();
  map.invalidate();
  t.mock.timers.tick(249);
  assert.equal(fills.length, 0);
  t.mock.timers.tick(1);
  point('click', 55);
  assert.deepEqual(fills, [
    ['#f2f5fb', 0, 0, 100, 4], ['#6f86ee', 0, 0, 60, 4], ['#93a5f5', 60, 0, 40, 4],
    ['#0b9d77', 60, 0, 40, 4], ['#d98a00', 75, 0, 2, 4],
  ]);
  canvas.clientWidth = 200;
  map.draw();
  point('click', 119);
  point('click', 120);
  assert.deepEqual(opened, [50n, 0n, 0n, 60n]);
  assert.equal(sameWidth, 1);
  assert.equal(allocations.mock.callCount(), 2);
});

test('REG-MAP-POINTER: move the label independently of its text and keep live names', t => {
  const { map, root, state, point, work } = mountMap(t);
  map.setVisible(true);
  assert.equal(root['aria-hidden'], 'true');
  const initial = root.title;
  for (let i = 0; i < 100; i++) point('pointermove', 5);
  point('pointermove', 10);
  assert.equal(root.dataset.location, 'main  0x0');
  assert.equal(root.style['--map-x'], '10px');
  state.name = 'renamed';
  point('pointermove', 10);
  assert.match(root.title, /^renamed\n0x0\n/);
  assert.equal(root.dataset.location, 'renamed  0x0');
  point('pointerleave', 10);
  point('pointerleave', 10);
  assert.equal(root.title, initial);
  assert.equal(root.dataset.location, undefined);
  assert.deepEqual(work, { boxes: 102, labels: 3, positions: 2 });
});

test('REG-MAP-RELEASE: ignore stale, empty, hidden and detached hits before reading layout', t => {
  const { map, root, state, point, work, opened } = mountMap(t);
  map.setVisible(true);
  point('pointermove', 0);
  state.starts = [10n, 40n];
  point('click', 60);
  state.area = null;
  map.draw();
  assert.equal(root.dataset.location, undefined);
  point('click', 60);
  state.area = { vmAddr: 0n, size: 100n };
  map.draw();
  point('click', 0);
  point('click', 110);
  map.resetFile();
  point('click', 60);
  map.draw();
  map.setVisible(false);
  point('click', 60);
  map.setVisible(true);
  point('click', 10);
  map.destroy();
  point('click', 60);
  assert.deepEqual(opened, [40n, 10n]);
  assert.equal(work.boxes, 4);
});

test('REG-MAP-RELEASE: CSS-hidden maps drop hits without scheduling same-function redraws', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { map, root, state, point, opened } = mountMap(t);
  state.current = 50n;
  map.setVisible(true);
  let reads = 0;
  Object.defineProperty(root, 'offsetWidth', { get() { reads++; return 0; } });
  map.draw();
  point('click', 60);
  for (let i = 0; i < 10; i++) {
    map.markCurrent();
    t.mock.timers.tick(250);
  }
  assert.deepEqual(opened, []);
  assert.equal(reads, 1);

  map.setVisible(false);
  state.current = 0n;
  map.setVisible(true);
  map.markCurrent();
  t.mock.timers.tick(250);
  assert.equal(reads, 2, 'a map that starts hidden only checks its width once');
});

test('REG-MAP-RELEASE: reset clears a hidden canvas once and repeated empty draws leave it alone', t => {
  const { map, canvas, root, state, fills, point, opened } = mountMap(t);
  const contexts = t.mock.method(canvas, 'getContext');
  map.resetFile();
  assert.equal(contexts.mock.callCount(), 0);
  map.setVisible(true);
  point('pointermove', 20);
  state.area.size = 0n;
  map.draw();
  point('click', 20);
  assert.equal(root.dataset.location, undefined);
  assert.deepEqual(opened, []);
  state.area.size = 100n;
  map.draw();
  point('click', 20);
  assert.deepEqual(opened, [0n]);
  map.invalidate();
  map.setVisible(false);
  map.resetFile();
  assert.deepEqual(fills, []);
  state.starts = [];
  const before = contexts.mock.callCount();
  map.setVisible(true);
  for (let i = 0; i < 99; i++) map.draw();
  assert.equal(contexts.mock.callCount() - before, 0);
});
