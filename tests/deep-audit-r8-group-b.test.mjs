import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { normalizeUnifiedMetadata } from '../js/analysis/apple/unified-metadata-normalizer.js';
import { explainDecompiledLine } from '../js/decompiler/line-notes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeFastByFunction(rows) {
  const byVa = new Map();
  for (const row of rows) {
    byVa.set(row.va, {
      primaryOwner: row.primaryOwner,
      rttiVa: row.rttiVa ?? 0n,
      slotIndex: row.slotIndex ?? 0,
      isShared: row.isShared ?? false,
      sharedOwners: row.sharedOwners ?? null,
      isVtableRef: row.isVtableRef ?? false,
    });
  }
  return {
    get(va) { return byVa.get(va); },
    has(va) { return byVa.has(va); },
    entries() { return byVa.entries(); },
    _forEachPrimaryDetailed(cb) {
      for (const [va, r] of byVa.entries()) {
        cb(va, r.primaryOwner, r.rttiVa, r.slotIndex, r.isShared, r.sharedOwners, r.isVtableRef);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// R8-T04-1: backingActiveCount must ignore sharedOwners containing only blanks
// ---------------------------------------------------------------------------
test('R8-T04-1: byFunction with empty/null primaryOwner and blank-only sharedOwners keeps size/totalMethods/has/get/entries in sync', () => {
  const res = normalizeUnifiedMetadata({
    cxxRtti: {
      classes: [],
      byFunction: makeFastByFunction([
        { va: 0x1000n, primaryOwner: null, sharedOwners: ['', '  ', '\u00A0\u3000'] },
        { va: 0x2000n, primaryOwner: '   ', sharedOwners: ['', '\t\n', null] },
      ]),
    },
  });

  assert.equal(res.methodsByFn.size, 0);
  assert.equal(res.stats.totalMethods, 0);
  assert.equal(res.methodsByFn.has(0x1000n), false);
  assert.equal(res.methodsByFn.has(0x2000n), false);
  assert.equal(res.methodsByFn.get(0x1000n), undefined);
  assert.equal(res.methodsByFn.get(0x2000n), undefined);
  assert.deepEqual([...res.methodsByFn.entries()], []);

  // Positive control: a valid sharedOwner still counts and resolves
  const resValid = normalizeUnifiedMetadata({
    cxxRtti: {
      classes: [],
      byFunction: makeFastByFunction([
        { va: 0x3000n, primaryOwner: null, sharedOwners: ['', '  MyClass  '] },
      ]),
    },
  });
  assert.equal(resValid.methodsByFn.size, 1);
  assert.equal(resValid.stats.totalMethods, 1);
  assert.equal(resValid.methodsByFn.has(0x3000n), true);
  assert.deepEqual(resValid.methodsByFn.get(0x3000n)?.sharedOwners, ['MyClass']);
  assert.equal([...resValid.methodsByFn.entries()].length, 1);
});

// ---------------------------------------------------------------------------
// R8-T04-2: normalizeNonEmptyString must trim Unicode whitespace properly
// ---------------------------------------------------------------------------
test('R8-T04-2: Unicode whitespace-only names are rejected and boundary Unicode whitespace is trimmed', () => {
  const res = normalizeUnifiedMetadata({
    cxxRtti: {
      classes: [
        { className: '\u00A0\u3000\uFEFF' },
        { className: '\u00A0Alpha\u3000' },
        { className: '\uFEFFBeta\u00A0' },
      ],
      byFunction: makeFastByFunction([
        { va: 0x4000n, primaryOwner: '\u00A0\u3000\uFEFF', sharedOwners: ['\u00A0', '\u3000'] },
        { va: 0x5000n, primaryOwner: '\u00A0Alpha\u3000' },
      ]),
    },
  });

  const classNames = new Set(res.classes.map((c) => c.className));
  assert.equal(classNames.has('\u00A0\u3000\uFEFF'), false);
  assert.equal(classNames.has('\u00A0Alpha\u3000'), false);
  assert.equal(classNames.has('Alpha'), true);
  assert.equal(classNames.has('Beta'), true);
  assert.equal(res.methodsByFn.has(0x4000n), false);
  assert.equal(res.methodsByFn.size, 1);
  assert.equal(res.stats.totalMethods, 1);
  assert.equal(res.methodsByFn.get(0x5000n)?.className, 'Alpha');
});

// ---------------------------------------------------------------------------
// R8-T09-1: x86_64 semantic-revalidation-worker fail-closed OOM guards
// ---------------------------------------------------------------------------
function loadWorkerHarness({ mallocBehavior, csOpenRc = 0 }) {
  const workerPath = path.join(ROOT, 'js/targets/architecture/x86_64/semantic-revalidation-worker.js');
  const source = fs.readFileSync(workerPath, 'utf8')
    .replace("import('./runtime-provenance.js')", 'Promise.resolve({ markReceiverRevalidatedX86Row: (x) => x })')
    .replace("import('./semantic-function.js')", 'Promise.resolve({ analyzeDecodedSemanticFunction: async (x) => x })');

  const log = {
    mallocCalls: [],
    freeCalls: [],
    csCloseCalls: [],
    writeCalls: [],
    posted: [],
  };

  let mallocIdx = 0;
  const mockModule = {
    ARCH_X86: 3,
    MODE_64: 8,
    MODE_LITTLE_ENDIAN: 0,
    OPT_SKIPDATA: 5,
    OPT_DETAIL: 2,
    OPT_OFF: 0,
    OPT_ON: 3,
    _malloc(size) {
      const ptr = mallocBehavior(mallocIdx++, size);
      log.mallocCalls.push({ size, ptr });
      return ptr;
    },
    _free(ptr) {
      log.freeCalls.push(ptr);
    },
    getValue() {
      return 1234;
    },
    writeArrayToMemory(bytes, ptr) {
      log.writeCalls.push({ bytes, ptr });
    },
    ccall(name, _ret, _types, args) {
      if (name === 'cs_open') return csOpenRc;
      if (name === 'cs_option') return 0;
      if (name === 'cs_close') {
        log.csCloseCalls.push(args[0]);
        return 0;
      }
      return 0;
    },
  };

  const sandbox = {
    URL,
    Uint8Array,
    BigInt,
    Set,
    Map,
    Error,
    TypeError,
    Promise,
    Object,
    Array,
    Number,
    String,
    Boolean,
    importScripts() {},
    MCapstone: async () => mockModule,
    HexX86CapstoneStructured: {
      verifyVersion() {},
      parseInstruction() { return { rawBytes: new Uint8Array([0x90]) }; },
    },
    self: {
      location: { href: 'https://example.test/js/targets/architecture/x86_64/semantic-revalidation-worker.js' },
      postMessage(msg) { log.posted.push(msg); },
      onmessage: null,
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: workerPath });
  return { sandbox, log };
}

async function sendRevalidate(sandbox, log, id = 'req-1') {
  sandbox.self.onmessage({
    data: {
      t: 'semanticFunction',
      id,
      input: {
        architecture: 'x86_64',
        instructions: [{ address: 0x1000n, length: 1, rawBytes: new Uint8Array([0x90]) }],
      },
    },
  });
  for (let i = 0; i < 50 && log.posted.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(log.posted.length, 1, 'worker must post a response');
  return log.posted[0];
}

test('R8-T09-1: decoder() and revalidateAndAnalyze() fail closed on _malloc OOM with zero NULL writes/closes/frees', async () => {
  // Case 1: handlePointer OOM (1st _malloc returns 0)
  {
    const { sandbox, log } = loadWorkerHarness({ mallocBehavior: () => 0 });
    const msg = await sendRevalidate(sandbox, log, 'oom-handle');
    assert.equal(msg.ok, false);
    assert.equal(msg.error, 'x86-semantic-revalidation-alloc-failed');
    assert.deepEqual(log.csCloseCalls, [], 'must not call cs_close when handlePointer is 0');
    assert.deepEqual(log.freeCalls, [], 'must not call _free(0)');
    assert.deepEqual(log.writeCalls, [], 'must not write to address 0');
  }

  // Case 2: cs_open fails (rc !== 0) -> must free handlePointer but NOT call cs_close
  {
    const { sandbox, log } = loadWorkerHarness({ mallocBehavior: () => 0x100, csOpenRc: 2 });
    const msg = await sendRevalidate(sandbox, log, 'open-fail');
    assert.equal(msg.ok, false);
    assert.match(msg.error, /x86-semantic-function-capstone-open:2/);
    assert.deepEqual(log.csCloseCalls, [], 'must not call cs_close when cs_open failed');
    assert.deepEqual(log.freeCalls, [0x100], 'must free allocated handlePointer');
  }

  // Case 3: outputPointer OOM (1st _malloc succeeds, 2nd returns 0) -> must cs_close & free handlePointer only
  {
    const { sandbox, log } = loadWorkerHarness({ mallocBehavior: (idx) => (idx === 0 ? 0x100 : 0) });
    const msg = await sendRevalidate(sandbox, log, 'oom-output');
    assert.equal(msg.ok, false);
    assert.equal(msg.error, 'x86-semantic-revalidation-alloc-failed');
    assert.deepEqual(log.csCloseCalls, [0x100], 'must close opened Capstone handle');
    assert.deepEqual(log.freeCalls, [0x100], 'must free handlePointer and not _free(0)');
    assert.deepEqual(log.writeCalls, []);
  }

  // Case 4: revalidateAndAnalyze() buffer OOM (3rd _malloc returns 0) -> zero writes to address 0, zero _free(0)
  {
    const { sandbox, log } = loadWorkerHarness({
      mallocBehavior: (idx) => (idx === 0 ? 0x100 : idx === 1 ? 0x200 : 0),
    });
    const msg = await sendRevalidate(sandbox, log, 'oom-buffer');
    assert.equal(msg.ok, false);
    assert.equal(msg.error, 'x86-semantic-revalidation-alloc-failed');
    assert.deepEqual(log.writeCalls, [], 'must not call writeArrayToMemory(..., 0)');
    assert.equal(log.freeCalls.includes(0), false, 'must never call _free(0)');
  }
});

// ---------------------------------------------------------------------------
// R8-T09-2: line-notes.js must not catastrophically backtrack on many `;`
// ---------------------------------------------------------------------------
test('R8-T09-2: explainDecompiledLine avoids ReDoS on repeated semicolons and preserves guard/return note', () => {
  const adversarial = 'if (a1) { ' + 'x=1;'.repeat(40) + ' y=2 }';
  const t0 = performance.now();
  const advNote = explainDecompiledLine(adversarial);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 100, `expected <100ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.ok(advNote && typeof advNote.en === 'string');

  const retNote = explainDecompiledLine('if (a1) { x=1; return 0; }');
  assert.ok(retNote);
  assert.match(retNote.en, /return 0/i);
  assert.match(retNote.ja, /0 を返して/);
});
