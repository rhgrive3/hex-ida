import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NotesIdbBackend } from '../js/platform/notes-idb.js';
import { findCxxClasses } from '../js/rtti.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('R2-T8-1: NotesIdbBackend.open does not poison _openPromise when indexedDB.open throws synchronously', async () => {
  let attempts = 0;
  const fakeDb = {
    close() {},
    objectStoreNames: { contains: () => true },
  };
  const mockFactory = {
    open() {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('Private browsing blocked');
        err.name = 'SecurityError';
        throw err;
      }
      const req = { result: fakeDb, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  const backend = new NotesIdbBackend({ indexedDB: mockFactory, dbName: 'notes-r2-t8-1' });
  await assert.rejects(() => backend.open(), /Private browsing blocked/);
  assert.equal(backend._openPromise, null, '_openPromise must remain null after synchronous open() throw');

  const db = await backend.open();
  assert.equal(db, fakeDb, 'subsequent open() must recover after synchronous throw');
  assert.equal(attempts, 2);
});

test('R2-T8-2: capstone-disasm-worker.js guards M._malloc(4) returning 0 for hp and out in getHandle', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/platform/capstone-disasm-worker.js'), 'utf8');
  assert.match(src, /const hp = M\._malloc\(4\);\s*\n\s*if \(!hp\) throw new Error\('Capstone handle allocation failed'\);/);
  assert.match(src, /out = M\._malloc\(4\);\s*\n\s*if \(!out\) throw new Error\('Capstone output pointer allocation failed'\);/);
});

test('R2-T8-3: js/worker-legacy.js guards M._malloc returning 0 in initCapstone and disasm before memory write', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/worker-legacy.js'), 'utf8');
  assert.match(src, /const hp = M\._malloc\(4\);\s*\n\s*if \(!hp\) \{/);
  assert.match(src, /const out = M\._malloc\(4\);\s*\n\s*if \(!out\) \{/);
  assert.match(src, /const nextBuf = M\._malloc\(whole\);\s*\n\s*if \(!nextBuf\) throw new Error\('Capstone buffer allocation failed\.'\);/);
  assert.match(src, /cs\.buf = nextBuf;\s*\n\s*cs\.bufSize = whole;/);
});

test('R2-T8-4: js/query/planner.js awaitBudget attaches catch handler before expired(b) early throw', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/query/planner.js'), 'utf8');
  const match = src.match(/async function awaitBudget\(promise, b\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'awaitBudget function must exist');
  const body = match[0];
  const catchIdx = body.indexOf('settled.catch(() => {});');
  const expiredIdx = body.indexOf('if (expired(b)) throw abortError(b);');
  assert.ok(catchIdx > 0 && expiredIdx > 0, 'both settled.catch and expired guard must be present');
  assert.ok(catchIdx < expiredIdx, 'settled.catch(() => {}) must execute before expired(b) early throw');
});

test('R2-T8-5: js/rtti.js and js/recognition/matcher.js use deterministic code-point sorting instead of localeCompare', () => {
  for (const rel of ['js/rtti.js', 'js/recognition/matcher.js']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\.localeCompare\(/, `${rel} must not use locale-dependent localeCompare()`);
  }
  const classes = findCxxClasses({
    names: ['__ZTV4aCls', '__ZTV4ZCls'],
    addrs: [0x1000n, 0x2000n],
  });
  assert.equal(classes.length, 2);
  assert.deepEqual(
    classes.map((c) => c.name),
    ['ZCls', 'aCls'],
    'code-point sort places uppercase ZCls before lowercase aCls regardless of ICU locale',
  );
});
