import assert from 'node:assert/strict';
import test from 'node:test';

import { Store } from '../js/state.js';

const turn = () => new Promise((resolve) => setImmediate(resolve));

test('#9573 synchronous listener failure is isolated from later subscribers and caller', () => {
  const store = new Store();
  const seen = [];
  store.subscribe((state, patch) => {
    seen.push(['a', state.theme, patch.theme]);
    throw new Error('subscriber A exploded');
  });
  store.subscribe((state, patch) => seen.push(['b', state.theme, patch.theme]));
  store.subscribe((state, patch) => seen.push(['c', state.theme, patch.theme]));

  assert.doesNotThrow(() => store.set({ theme: 'dark' }));
  assert.equal(store.get('theme'), 'dark');
  assert.deepEqual(seen, [
    ['a', 'dark', 'dark'],
    ['b', 'dark', 'dark'],
    ['c', 'dark', 'dark'],
  ]);
});

test('#9573 rejected async listener is observed and later subscribers still run', async () => {
  const store = new Store();
  const seen = [];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    store.subscribe(async () => {
      seen.push('async');
      throw new Error('async subscriber rejected');
    });
    store.subscribe(() => seen.push('after'));

    assert.doesNotThrow(() => store.set({ theme: 'dark' }));
    await turn();
    await turn();

    assert.deepEqual(seen, ['async', 'after']);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('#9993 batch 7: nested state changes deliver patches in FIFO order', () => {
  const store = new Store();
  const seen = [];
  store.subscribe((_state, patch) => {
    seen.push(['first', Object.keys(patch)[0]]);
    if (patch.theme === 'dark') {
      store.set({ searchQuery: 'nested' });
      assert.equal(store.get('searchQuery'), 'nested', 'state mutation remains synchronous');
    }
  });
  store.subscribe((_state, patch) => seen.push(['second', Object.keys(patch)[0]]));
  store.set({ theme: 'dark' });
  assert.deepEqual(seen, [
    ['first', 'theme'], ['second', 'theme'],
    ['first', 'searchQuery'], ['second', 'searchQuery'],
  ]);
});

test('#9993 batch 7: reset shares stable listener snapshots with normal updates', () => {
  const store = new Store();
  const seen = [];
  let remove;
  store.set({ temporary: 123 });
  store.subscribe((_state, patch) => {
    seen.push(['first', Object.hasOwn(patch, 'temporary')]);
    if (Object.hasOwn(patch, 'temporary')) {
      remove();
      store.subscribe(() => seen.push(['new']));
      store.set({ searchQuery: 'after-reset' });
    }
  });
  remove = store.subscribe(() => seen.push(['removed']));
  store.subscribe((_state, patch) => seen.push(['last', Object.hasOwn(patch, 'temporary')]));
  store.reset();
  assert.equal(store.get('temporary'), undefined);
  assert.deepEqual(seen, [
    ['first', true], ['last', true],
    ['first', false], ['last', false], ['new'],
  ]);
});
