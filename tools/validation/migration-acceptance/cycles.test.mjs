import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = path.join(root, 'js');
const production = readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
  .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
production.push('worker-entry.js', 'worker.js', 'capstone.js', 'scripts/hex-ida-mcp.mjs');

function staticGraph(files, read) {
  assert.equal(typeof vm.SourceTextModule, 'function', 'run Node with --experimental-vm-modules');
  const graph = new Map(files.map((file) => [file, []]));
  for (const file of files) {
    const module = new vm.SourceTextModule(read(file), { identifier: file });
    const specifiers = module.moduleRequests?.map(({ specifier }) => specifier) ?? module.dependencySpecifiers;
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const dependency = path.normalize(path.join(path.dirname(file), specifier));
      if (graph.has(dependency)) graph.get(file).push(dependency);
    }
  }
  return graph;
}

// Tarjan's SCC algorithm. Report full member sets so a cycle through a newly
// added intermediary is visible even when the old direct import is gone.
function cyclicGroups(graph) {
  const indices = new Map();
  const open = new Set();
  const stack = [];
  const groups = [];
  function visit(file) {
    const state = { index: indices.size, low: indices.size };
    indices.set(file, state);
    open.add(file);
    stack.push(file);
    for (const next of graph.get(file)) {
      if (!indices.has(next)) {
        visit(next);
        state.low = Math.min(state.low, indices.get(next).low);
      } else if (open.has(next)) {
        state.low = Math.min(state.low, indices.get(next).index);
      }
    }
    if (state.index !== state.low) return;
    const group = [];
    let next;
    do {
      next = stack.pop();
      open.delete(next);
      group.push(next);
    } while (next !== file);
    if (group.length > 1 || graph.get(file).includes(file)) groups.push(group.sort());
  }
  for (const file of graph.keys()) if (!indices.has(file)) visit(file);
  return groups;
}

const baseline = JSON.parse(readFileSync(new URL('./cycle-baseline.json', import.meta.url), 'utf8'));
const observed = cyclicGroups(staticGraph(production, (file) => readFileSync(path.join(root, file), 'utf8')));

test('module graph detects a cycle through a re-export and side-effect import', () => {
  const sources = {
    'first.js': 'export * from "./second.js";',
    'second.js': 'import "./third.js";',
    'third.js': 'import "./first.js";',
    'isolated.js': 'export const text = "import ./first.js";',
  };
  const parse = () => cyclicGroups(staticGraph(Object.keys(sources), (file) => sources[file]));
  assert.deepEqual(parse(), [['first.js', 'second.js', 'third.js']]);
  sources['third.js'] = 'export const value = 1;';
  assert.deepEqual(parse(), []);
});

for (const [name, files] of Object.entries(baseline)) {
  test(`cycle retirement ${name}`, () => {
    const relevant = observed.filter((group) => group.some((file) => files.includes(file)));
    assert.ok(relevant.length === 0, relevant.map((group) => group.join(', ')).join('\n'));
  });
}

test('migration adds no new or expanded cyclic group', () => {
  const unexpected = observed.filter((group) =>
    !Object.values(baseline).some((files) => group.every((file) => files.includes(file))));
  assert.deepEqual(unexpected, []);
});
