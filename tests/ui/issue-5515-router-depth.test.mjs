import assert from 'node:assert/strict';
import test from 'node:test';

import { ProductRouter } from '../../js/ui/router.js';

const routes = [{ pattern: '/investigate' }];

function installHistory(initial) {
  const realWindow = globalThis.window;
  const realHistory = globalThis.history;
  const store = { state: initial ?? null };
  globalThis.window = {
    location: { hash: '', href: 'http://localhost/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.history = {
    get state() { return store.state; },
    replaceState(state) { store.state = state; },
    pushState(state) { store.state = state; },
    back() {},
    forward() {},
  };
  return {
    store,
    restore() {
      if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow;
      if (realHistory === undefined) delete globalThis.history; else globalThis.history = realHistory;
    },
  };
}

function createRouter() {
  return new ProductRouter(routes.map((route) => ({ ...route })), {
    onRoute: () => null,
    onState: () => {},
    onError: () => {},
  });
}

test('start normalizes a non-finite history depth instead of adopting it', () => {
  const env = installHistory({ hexUi: true, key: 1, depth: Infinity, viewState: null });
  try {
    const router = createRouter();
    router.start();
    assert.equal(router.depth, 0);
    assert.equal(router.canBack(), false);
    assert.equal(env.store.state.depth, 0);
  } finally {
    env.restore();
  }
});

test('start normalizes an unsafe-integer history depth', () => {
  const env = installHistory({ hexUi: true, key: 1, depth: 2 ** 53, viewState: null });
  try {
    const router = createRouter();
    router.start();
    assert.ok(Number.isSafeInteger(router.depth));
  } finally {
    env.restore();
  }
});

test('start keeps adopting a valid history depth', () => {
  const env = installHistory({ hexUi: true, key: 3, depth: 2, viewState: null });
  try {
    const router = createRouter();
    router.start();
    assert.equal(router.depth, 2);
    assert.equal(router.canBack(), true);
  } finally {
    env.restore();
  }
});

test('popstate with an invalid depth leaves the current depth alone', () => {
  const env = installHistory({ hexUi: true, key: 3, depth: 2, viewState: null });
  try {
    const router = createRouter();
    router.start();
    assert.equal(router.depth, 2);
    env.store.state = { hexUi: true, key: 4, depth: Infinity, viewState: null };
    router.onPop();
    assert.equal(router.depth, 2);
    assert.equal(router.canBack(), true);
  } finally {
    env.restore();
  }
});

test('route views preserve their state and restore content before the saved scroll offset', async () => {
  const { wrapRouteView } = await import('../../js/ui/primitives.js');
  const host = { scrollTop: 12 };
  const view = {
    root: {},
    getState: () => ({ tab: 'details', routeScroll: 3 }),
    restoreState(state) { this.tab = state.tab; host.scrollTop = 0; },
  };
  const wrapped = wrapRouteView(view, host);
  assert.equal(wrapped.root, view.root);
  assert.deepEqual(wrapped.getState(), { tab: 'details', routeScroll: 12 });
  wrapped.restoreState({ tab: 'overview', routeScroll: '24' });
  assert.equal(view.tab, 'overview');
  assert.equal(host.scrollTop, 24);
  const deferred = [];
  const base = wrapRouteView(view, host, offset => deferred.push([host.scrollTop, offset]));
  base.restoreState({ tab: 'details', routeScroll: '42' });
  assert.deepEqual(deferred, [[0, 42]]);
  assert.equal(host.scrollTop, 0);
  host.scrollTop = 7;
  wrapRouteView({}, host).restoreState(null);
  assert.equal(host.scrollTop, 0);
});

test('REG-ROUTER-FORWARD-RELOAD: back → reload → forward; a new branch and a file change drop the old future', () => {
  const env = installHistory(null);
  try {
    const entries = [];
    let pos = -1, router;
    const apply = ({ state, url }) => {
      env.store.state = state;
      window.location.href = url;
      window.location.hash = new URL(url).hash;
    };
    const history = globalThis.history;
    history.replaceState = (state, _, url) => { pos = Math.max(0, pos); apply(entries[pos] = { state, url }); };
    history.pushState = (state, _, url) => { entries.splice(++pos); apply(entries[pos] = { state, url }); };
    const move = delta => {
      if (!entries[pos + delta]) return;
      pos += delta; apply(entries[pos]); router.onPop();
    };
    history.back = () => move(-1); history.forward = () => move(1);
    const make = () => new ProductRouter(['/code','/results','/explorer','/settings'].map(pattern => ({ pattern })), { defaultPath:'/code' });
    const reload = () => { router.stop(); router = make(); router.start(); };
    router = make(); router.start(); router.resetFileHistory('/code');
    router.navigate('/results'); router.navigate('/explorer');
    assert.equal(router.back(), true); assert.equal(router.current.fullPath, '/results');
    reload();
    assert.equal(router.canForward(), true);
    assert.equal(router.forward(), true); assert.equal(router.current.fullPath, '/explorer');
    assert.equal(router.canForward(), false);
    router.back(); router.back();
    router.navigate('/settings');
    reload(); assert.equal(router.canForward(), false);
    router.back(); reload();
    assert.equal(router.forward(), true); assert.equal(router.current.fullPath, '/settings');
    router.back(); router.resetFileHistory('/code'); reload();
    assert.equal(router.canForward(), false);
  } finally { env.restore(); }
});
