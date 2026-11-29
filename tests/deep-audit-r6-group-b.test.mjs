import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ARM64_A64_MEMORY_LOCKED_CORPUS_SHA256,
  arm64A64MemoryCorpusSha256,
} from '../tools/validation/machine-effects/arm64-a64-memory-denominator.mjs';
import {
  ARM64_A64_SIMD_LOCKED_CORPUS_SHA256,
  arm64A64SimdCorpusSha256,
} from '../tools/validation/machine-effects/arm64-a64-simd-denominator.mjs';
import { createCorpus } from '../tools/validation/machine-effects/oracle-corpus.mjs';
import { INDEPENDENT_ORACLE_CASE_FIXTURES } from './machine-effects/fixtures/independent-oracle-cases.mjs';
import { sortedUnique } from '../tools/validation/semantic-v2/core.mjs';
import { countFunctionStates } from '../tools/validation/public-benchmark/outcome.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FIXED_FILES = [
  'tools/validation/module-boundaries.mjs',
  'tools/validation/machine-effects/oracle-corpus.mjs',
  'tools/validation/phase7/checkpoint.mjs',
  'tools/validation/machine-effects/arm64-a64-memory-denominator.mjs',
  'tools/validation/semantic-v2/architecture-neutrality.mjs',
  'tools/validation/machine-effects/arm64-a64-simd-denominator.mjs',
  'tools/validation/semantic-v2/core.mjs',
  'tools/validation/public-benchmark/outcome.mjs',
  'tools/validation/public-benchmark/prepare.mjs',
  'tools/validation/legacy-evidence-writers.mjs',
  'tools/validation/machine-effects/coverage-model.mjs',
  'tools/validation/machine-effects/oracle-schema.mjs',
  'tools/validation/machine-effects/x86-long64-decoder-denominator.mjs',
  'tools/validation/phase8/checkpoint.mjs',
  'tools/validation/semantic-v2/ssa-oracle.mjs',
];

test('R6-Group-B: locked ARM64 A64 memory and SIMD corpus SHA-256 hashes match code-unit order', () => {
  assert.equal(arm64A64MemoryCorpusSha256(), ARM64_A64_MEMORY_LOCKED_CORPUS_SHA256);
  assert.equal(arm64A64SimdCorpusSha256(), ARM64_A64_SIMD_LOCKED_CORPUS_SHA256);
  assert.equal(
    ARM64_A64_SIMD_LOCKED_CORPUS_SHA256,
    '85918c723035608ba20975371dce17ddb42baf605d6ea76fbb2769747ce17728',
  );
  const inventory = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'tests/machine-effects/a2-denominator-inventory.json'), 'utf8'),
  );
  assert.equal(
    JSON.stringify(inventory).includes(ARM64_A64_SIMD_LOCKED_CORPUS_SHA256),
    true,
    'a2-denominator-inventory.json must carry the synchronized SIMD corpus SHA-256',
  );
});

test('R6-Group-B: createCorpus sorts caseIds in deterministic UTF-16 code-unit order', () => {
  assert.ok(INDEPENDENT_ORACLE_CASE_FIXTURES.length >= 2);
  const forward = createCorpus(INDEPENDENT_ORACLE_CASE_FIXTURES);
  const reversed = createCorpus([...INDEPENDENT_ORACLE_CASE_FIXTURES].reverse());
  const expectedIds = [...forward.caseIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(forward.caseIds, expectedIds);
  assert.deepEqual(reversed.caseIds, expectedIds);
  assert.equal(reversed.corpusId, forward.corpusId);
});

test('R6-Group-B: sortedUnique and countFunctionStates use deterministic UTF-16 code-unit order', () => {
  assert.deepEqual(sortedUnique(['ä', 'z', 'Z', 'a', 'Z']), ['Z', 'a', 'z', 'ä']);
  const counts = countFunctionStates([
    { state: 'ä_state' },
    { state: 'z_state' },
    { state: 'Z_state' },
    { state: 'a_state' },
  ]);
  assert.deepEqual(Object.keys(counts), ['Z_state', 'a_state', 'z_state', 'ä_state']);
});

test('R6-Group-B: zero remaining .localeCompare( calls across all 15 Group B validation files', () => {
  for (const rel of FIXED_FILES) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      content.includes('.localeCompare('),
      false,
      `${rel} must not contain .localeCompare(`,
    );
  }
});
