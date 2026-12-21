// Startup weight guards: the page entry points (index.html loads js/app.js and
// js/ux.js) must reach heavy, on-demand code only through dynamic import(), so
// it is fetched and parsed on first use instead of before the UI boots.
// The walk follows static `import ... from` / `export ... from` edges only.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STATIC_EDGE = /(?:^|[\s;}])(?:import|export)\s*(?:[^'"`;()]*?\sfrom\s*)?['"](\.[^'"]+)['"]/gm;

function staticGraph(entries) {
  const parent = new Map();
  const queue = [];
  for (const entry of entries) { parent.set(entry, null); queue.push(entry); }
  while (queue.length) {
    const file = queue.shift();
    let source;
    try { source = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { continue; }
    source = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const match of source.matchAll(STATIC_EDGE)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      if (!parent.has(target)) { parent.set(target, file); queue.push(target); }
    }
  }
  return parent;
}

function chain(graph, file) {
  const out = [];
  for (let node = file; node; node = graph.get(node)) out.unshift(node);
  return out.join(' -> ');
}

const startup = staticGraph(['js/app.js', 'js/ux.js']);

test('the panels facade is not in the startup import graph (AI assistant opens it lazily)', () => {
  for (const file of ['js/panels.js', 'js/panels-base.js']) {
    assert.equal(startup.has(file), false, `${file} is imported statically: ${chain(startup, file)}`);
  }
});

test('the AI assistant is not in the startup import graph (product-base installs it after the shell)', () => {
  const file = 'js/ai/ui/assistant.js';
  assert.equal(startup.has(file), false, `${file} is imported statically: ${chain(startup, file)}`);
});

test('the file worker does not statically import non-ELF format parsers', () => {
  // js/platform/worker.js parses every opened file; source-loaders.js imports
  // the PE / Mach-O / dyld shared cache / managed parsers after detectBinary().
  const worker = staticGraph(['js/platform/worker.js']);
  assert.equal(worker.has('js/binary/source-loaders.js'), true, 'the worker still opens files through source-loaders.js');
  for (const file of ['js/managed/index.js', 'js/binary/pe.js', 'js/binary/macho.js', 'js/binary/dyld-shared-cache.js']) {
    assert.equal(worker.has(file), false, `${file} is imported statically: ${chain(worker, file)}`);
  }
});
