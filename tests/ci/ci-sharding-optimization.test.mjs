import test from 'node:test';
import assert from 'node:assert/strict';
import { entryWeight, lptAssign, loadRegistries, loadTimings, selectEntries } from '../../tools/validation/run-registry.mjs';

const identity = (e) => `${e.registry}::${e.owner}::${e.lane}::${e.runner}::${e.path}`;

test('LPT sharding preserves exact coverage, disjointness, and determinism for all candidate counts (1..4)', () => {
  const registries = loadRegistries();
  const timings = loadTimings();
  assert.equal(timings.ok, true, `timing table must be valid: ${timings.reason}`);
  assert.ok(timings.durations.size >= 4000, 'timing table should cover active registry tests');

  for (const lane of ['pr-fast', 'pr-full']) {
    const full = selectEntries({ lane, registries, timings });
    const expectedIds = full.map(identity).sort();
    assert.ok(expectedIds.length > 0, `lane ${lane} must not be empty`);
    assert.equal(new Set(expectedIds).size, expectedIds.length, `lane ${lane} must have unique entries`);

    const expectedSerial = full.filter((e) => e.serial).map(identity).sort();
    for (const total of [1, 2, 3, 4]) {
      const seen = new Set();
      const collected = [];
      const serialCollected = [];
      for (let i = 1; i <= total; i += 1) {
        const first = selectEntries({ lane, shard: `${i}/${total}`, registries, timings });
        const second = selectEntries({ lane, shard: `${i}/${total}`, registries, timings });
        assert.deepEqual(first.map(identity), second.map(identity), `non-deterministic shard ${i}/${total} in ${lane}`);
        for (const e of first) {
          const id = identity(e);
          assert.equal(seen.has(id), false, `duplicate entry ${id} in ${lane} shard ${i}/${total}`);
          seen.add(id);
          collected.push(id);
          if (e.serial) serialCollected.push(id);
        }
      }
      collected.sort();
      serialCollected.sort();
      assert.deepEqual(collected, expectedIds, `coverage mismatch for ${lane} with ${total} shards`);
      assert.deepEqual(serialCollected, expectedSerial, `serial entry mismatch for ${lane} with ${total} shards`);
    }
  }
});

test('pr-full consolidated 1/1 shard matches unsharded pr-full exactly', () => {
  const unsharded = selectEntries({ lane: 'pr-full' }).map(identity);
  const singleShard = selectEntries({ lane: 'pr-full', shard: '1/1' }).map(identity);
  assert.deepEqual(singleShard, unsharded);
});

// REG-CI-CORPUS: run 52820230466 ran the same 25 commands in shards 2 and 3.
// G-REGISTERED verifies the real imports. The serial host checks the final
// report and propagates failures from both execution modes.
test('the Phase 3 corpus group owns all five checks and their scheduling cost once', () => {
  const entries = new Map(selectEntries({ lane: 'pr-fast' }).map(e => [e.path, e]));
  const timings = loadTimings();
  const host = entries.get('tests/semantic-v2/current-corpus-group.mjs');
  assert.equal(host.runner, 'node-script');
  assert.equal(host.serial, true);
  assert.equal(host.suiteHost, undefined);
  assert.ok(entryWeight(host, timings) > 0);
  for (const name of ['current-corpus', 'final-evidence', 'memory', 'release-report', 'zz-current-corpus-gate']) {
    const child = entries.get('tests/semantic-v2/integration-' + name + '.test.mjs');
    assert.equal(child.suiteHost, host.path);
    assert.equal(entryWeight(child, timings), 0);
  }
});

// REG-CI-USERSCRIPT-AFFINITY: #10278 rebuilt private assets on two
// runners for two serial readers. No build output can leave its runner.
test('all serial userscript readers share a single pr-fast build', () => {
  for (const count of [2, 3, 4]) {
    const shards = Array.from({length:count}, (_, i) => selectEntries({lane:'pr-fast',shard:(i+1)+'/'+count}));
    const readers = shards.map(entries => entries.filter(e => e.needs?.includes('userscript-build')));
    assert.equal(readers.filter(entries => entries.length).length, 1);
    assert.ok(readers.flat().every(e => e.serial));
    for (const path of ['tests/auth/build-acceptance.mjs','tests/userscript-host.mjs']) {
      assert.equal(readers.flat().filter(e => e.path === path).length, 1);
    }
  }
});

// REG-CI-SETUP-WEIGHT (#10281): browser setup (27 s) and a private
// userscript build (21 s) occupy all four registry slots before tests start.
test('LPT charges browser setup and a single private build before filling shards', () => {
  const entries = [
    {path:'tests/machine-effects/x86-long64-closure-matrix.test.mjs'},
    ...['a','b'].map(path => ({path, serial:true, needs:['userscript-build']})),
    ...Array.from({length:120}, (_, i) => ({path:'task-'+i})),
  ].map(e => ({lane:'pr-fast', ...e}));
  const table = {durations:new Map(), fallbackMs:2000};
  const assigned = lptAssign(entries, 3, table);
  assert.equal(assigned[1], assigned[2]);
  const loads = [0,0,0];
  assigned.forEach((shard, i) => { loads[shard] += entryWeight(entries[i],table) / 4; });
  loads[assigned[0]] += 27000;
  loads[assigned[1]] += 21000;
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 500, loads.join(', '));
});
