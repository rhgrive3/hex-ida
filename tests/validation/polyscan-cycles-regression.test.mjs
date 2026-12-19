import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CYCLES_TEST = path.join(REPO_ROOT, 'tools/validation/migration-acceptance/cycles.test.mjs');

test('lane2-cycles-001: retired cycle groups stay acyclic and no new cyclic group exists', () => {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--test-reporter=tap', CYCLES_TEST],
    { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  for (const name of ['panels', 'macho', 'scheduler', 'arm64e', 'taint']) {
    assert.match(out, new RegExp(`^ok \\d+ - cycle retirement ${name}$`, 'm'), `expected ${name} cycle to be retired:\n${out}`);
  }
  assert.match(out, /^ok \d+ - migration adds no new or expanded cyclic group$/m, `unexpected new/expanded cycle:\n${out}`);
});

test('lane2-macho-no-global-hook: apple/knowledge.js breaks macho cycle without mutable registration hook', () => {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      const knowledge = await import('./js/apple/knowledge.js');
      assert.equal('registerMachOImageAuthorityResolver' in knowledge, false);
      for (const name of [
        'APPLE_CODE_SIGNATURE_SCHEMA',
        'DYLD_SHARED_CACHE_SCHEMA',
        'parseDyldSharedCache',
        'authoritativeDyldSharedCacheBase',
        'dyldCacheAuthority',
        'malformedAppleCodeSignature',
        'parseAppleCodeSignature',
        'assessAppleSigningImpact',
        'probeAppleLanguageMetadata',
        'buildAppleKnowledge',
      ]) {
        assert.equal(name in knowledge, true, 'missing export ' + name);
      }
      await assert.rejects(
        () => knowledge.probeAppleLanguageMetadata({ sections: [] }, 'objc'),
        /apple-language-image-unissued/,
      );
      const forged = knowledge.buildAppleKnowledge({
        image: { sections: [] },
        dyldCache: { status: 'supported', complete: true, header: { dyldBaseAddress: 0x180000000n } },
      });
      assert.equal(forged.identity.authoritative, false);
      assert.equal(forged.cells.dyldCache.status, 'malformed');
      assert.deepEqual(forged.cells.dyldCache.reasons, ['dyld-cache-evidence-unissued']);
      console.log('OK');
      `,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(out.trim(), 'OK');
});

test('lane2-cycles-002: extracted leaf modules preserve exact exported identities', async () => {
  const arm64eEffects = await import('../../js/targets/architecture/arm64e/effects.js');
  const arm64eIdentity = await import('../../js/targets/architecture/arm64e/identity.js');
  assert.equal(arm64eEffects.ARM64E_PAUTH_KEYS, arm64eIdentity.ARM64E_PAUTH_KEYS);
  assert.equal(Object.isFrozen(arm64eIdentity.ARM64E_PAUTH_KEYS), true);

  const schedIndex = await import('../../js/core/scheduler/index.js');
  const schedImpl = await import('../../js/core/scheduler/analysis-scheduler.js');
  const schedContracts = await import('../../js/core/scheduler/contracts.js');
  assert.equal(schedIndex.ANALYSIS_PRIORITY, schedContracts.ANALYSIS_PRIORITY);
  assert.equal(schedImpl.ANALYSIS_PRIORITY, schedContracts.ANALYSIS_PRIORITY);
  assert.equal(schedIndex.SchedulerCycleError, schedContracts.SchedulerCycleError);
  assert.equal(schedImpl.SchedulerCycleError, schedContracts.SchedulerCycleError);
  assert.equal(schedIndex.SchedulerDependencyError, schedContracts.SchedulerDependencyError);
  assert.equal(schedIndex.SchedulerDependencyIdentityError, schedContracts.SchedulerDependencyIdentityError);

  const taintQuery = await import('../../js/symbolic/query/taint.js');
  const taintToken = await import('../../js/symbolic/taint/result-token.js');
  assert.equal(taintQuery.isTaintQueryResult, taintToken.isTaintQueryResult);
  assert.equal(taintToken.isTaintQueryResult({ identity: null, modelIdentity: null }), false);

  const panelsBaseSrc = fs.readFileSync(path.join(REPO_ROOT, 'js/panels-base.js'), 'utf8');
  const panelsSrc = fs.readFileSync(path.join(REPO_ROOT, 'js/panels.js'), 'utf8');
  assert.doesNotMatch(panelsBaseSrc, /export\s*\{\s*showSettings\s*\}\s*from\s*['"]\.\/ui\/panels\/settings\.js['"]/);
  assert.match(panelsSrc, /export\s*\{\s*showSettings\s*\}\s*from\s*['"]\.\/ui\/panels\/settings\.js['"]/);
});
