import test from 'node:test';
import assert from 'node:assert/strict';

import { ProductRouter } from '../js/ui/router.js';
import { ROUTES } from '../js/ui/registry.js';

test('R3-T3-01: ProductRouter.start() still renders initial route when history.replaceState throws', () => {
  const prevWindow = globalThis.window;
  const prevHistory = globalThis.history;
  const listeners = new Map();
  const rendered = [];
  const stateUpdates = [];
  const errors = [];

  globalThis.window = {
    location: {
      href: 'about:srcdoc',
      hash: '#/code',
    },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  globalThis.history = {
    state: null,
    replaceState() {
      const err = new Error('The operation is insecure.');
      err.name = 'SecurityError';
      throw err;
    },
    pushState() {
      const err = new Error('The operation is insecure.');
      err.name = 'SecurityError';
      throw err;
    },
  };

  try {
    const router = new ProductRouter(ROUTES, {
      defaultPath: '/code',
      onRoute(route) {
        rendered.push(route.fullPath);
        return { dispose() {} };
      },
      onState(info) {
        stateUpdates.push(info.current?.fullPath);
      },
      onError(err) {
        errors.push(err);
      },
    });

    assert.doesNotThrow(() => router.start());
    assert.equal(router.started, true);
    assert.equal(router.depth, 0);
    assert.equal(router.maxDepth, 0);
    assert.equal(router.current?.fullPath, '/code');
    assert.deepEqual(rendered, ['/code']);
    assert.deepEqual(stateUpdates, ['/code']);
    assert.deepEqual(errors, []);

    router.stop();
    assert.equal(router.started, false);
    assert.equal(listeners.size, 0);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevHistory === undefined) delete globalThis.history;
    else globalThis.history = prevHistory;
  }
});
