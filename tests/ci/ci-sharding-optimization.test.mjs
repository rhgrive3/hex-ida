import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRegistries, loadTimings, selectEntries } from '../../tools/validation/run-registry.mjs';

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
