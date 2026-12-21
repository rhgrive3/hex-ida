// The assistant opens a term explanation, the xrefs and the value-flow panel
// from a lazily imported module. REG-ASSISTANT-LAZY-PANELS-REJECT (review,
// Dec 2026): a failed import (offline, a stale deploy) was an unhandled
// rejection, and the tap did nothing visible. Each entry point now records
// the fallback and shows a toast.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('showTerm handles a failed panels import with a toast', () => {
  const src = read('../../js/ai/ui/assistant.js');
  const start = src.indexOf('function showTerm(...args) {');
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(body, /panels\.then\(\(module\) => module\.showTerm\(\.\.\.args\), \(err\) => \{[\s\S]*?recordFallback\('ai-assistant:panels-import'\);[\s\S]*?toast\(/);
  assert.match(src, /import \{ recordFallback \} from '\.\.\/\.\.\/core\/wasm-telemetry\.js';/);
});

test('showXrefs and showValueFlow handle a failed panels import with a toast', () => {
  const src = read('../../js/ai/interaction/actions.js');
  assert.match(src, /function withPanels\(use\) \{\s*return panelsModule\(\)\.then\(use, \(err\) => \{[\s\S]*?recordFallback\('ai-actions:panels-import'\);[\s\S]*?toast\(/);
  assert.match(src, /const showXrefs = \(\.\.\.args\) => withPanels\(/);
  assert.match(src, /const showValueFlow = \(\.\.\.args\) => withPanels\(/);
  assert.doesNotMatch(src, /panelsModule\(\)\.then\(\(panels\) => panels\.show/, 'no unguarded panel import left');
});

test('#10108: assistant clicks report panel errors once and remain usable for later actions', async () => {
  const { createAssistantActionHandlers } = await import('../../js/ai/ui/assistant.js');
  const failures = [];
  const handlers = createAssistantActionHandlers(
    async (action) => {
      if (action.kind === 'open-function') return 'opened';
      throw new Error(action.kind);
    },
    (id) => { throw new Error(id); },
    (err) => failures.push(err.message),
  );
  await handlers.onAction({ kind: 'show-xrefs' });
  await handlers.onAction({ kind: 'trace-value' });
  await handlers.onTerm('term');
  assert.equal(await handlers.onAction({ kind: 'open-function' }), 'opened');
  assert.deepEqual(failures, ['show-xrefs', 'trace-value', 'term']);
  const src = read('../../js/ai/ui/assistant.js');
  assert.match(src, /\.\.\.createAssistantActionHandlers\(\(action\) => runAction\(action\), \(id\) => showTerm\(app, id\)\)/);
  assert.match(src, /recordFallback\('ai-assistant:action-failed'\);[\s\S]*?toast\(pick\(/);
});
