/* Browser-backed navigation for canonical product screens. */

import { recordFallback } from '../core/wasm-telemetry.js';
function sameCanonicalPath(a, b) {
  if (a === b) return true;
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const strip = (p) => {
    const q = p.indexOf('?');
    const pn = q >= 0 ? p.slice(0, q) : p;
    const qs = q >= 0 ? p.slice(q) : '';
    return (pn.length > 1 && pn.endsWith('/') ? pn.slice(0, -1) : pn) + qs;
  };
  return strip(a) === strip(b);
}

function normalize(path) {
  let value = String(path || '/investigate').trim();
  if (value.startsWith('#')) value = value.slice(1);
  const queryIndex = value.indexOf('?');
  const search = queryIndex >= 0 ? value.slice(queryIndex) : '';
  let pathname = queryIndex >= 0 ? value.slice(0, queryIndex) : value;
  if (!pathname.startsWith('/')) pathname = '/' + pathname;
  pathname = pathname.replace(/\/{2,}/g, '/');
  return pathname + search;
}

function escapeSegment(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function compile(pattern) {
  const names = [];
  const parts = normalize(pattern).split('/').filter(Boolean);
  let source = '';
  for (const part of parts) {
    if (!part.startsWith(':')) { source += '/' + escapeSegment(part); continue; }
    const optional = part.endsWith('?');
    names.push(part.slice(1, optional ? -1 : undefined));
    source += optional ? '(?:/([^/]+))?' : '/([^/]+)';
  }
  if (!source) source = '/';
  return { names, re: new RegExp('^' + source + '/?$') };
}

function decodeSegment(value) { try { return decodeURIComponent(value || ''); } catch { return null; } }

// Matcher cache lives in router-private state, never on the published route
// objects: canonical registry entries are frozen, and a cached matcher must
// not survive a definition change as a split-brain contradiction.
const MATCHERS = new WeakMap();
function matcherFor(route) {
  let matcher = MATCHERS.get(route);
  if (!matcher) {
    matcher = compile(route.pattern);
    MATCHERS.set(route, matcher);
  }
  return matcher;
}
export function matchRoute(routes, rawPath) {
  const path = normalize(rawPath).split('?')[0];
  for (const route of routes) {
    const matcher = matcherFor(route);
    const hit = matcher.re.exec(path);
    if (!hit) continue;
    const params = {};
    let valid = true;
    matcher.names.forEach((name, index) => { const raw = hit[index + 1]; if (raw === undefined) { params[name] = undefined; return; } const value = decodeSegment(raw); if (value == null) valid = false; else params[name] = value; });
    if (!valid) continue;
    return { route, params, path };
  }
  return null;
}

function queryOf(rawPath) { const i = String(rawPath || '').indexOf('?'); return new URLSearchParams(i >= 0 ? String(rawPath).slice(i + 1) : ''); }

function ownedState(state) {
  return !!state && state.hexUi === true && Number.isSafeInteger(state.depth) && state.depth >= 0;
}

/* `srcdoc` documents inherit the embedding document's base URL for resolving
   relative URLs even though their own location is `about:srcdoc`. WebKit
   therefore resolves `'# /code'`-style History API URLs against chatgpt.com and
   rejects the cross-origin replaceState/pushState. Always derive the history URL
   from the document's actual location instead of its inherited base URL. */
export function routeHistoryUrl(path, locationRef = globalThis.location) {
  const route = normalize(path);
  try {
    const href = String(locationRef?.href || '');
    if (href) return `${href.split('#')[0]}#${route}`;
  } catch { recordFallback('router:catch_L74'); }
  return '#' + route;
}

export function createChildTaskScope(parentSignal) {
  let currentController = null;
  let removeParentAbort = null;
  const detachParent = () => { removeParentAbort?.(); removeParentAbort = null; };
  return {
    get signal() { return currentController?.signal ?? null; },
    spawn(reason = 'new-task-started') {
      currentController?.abort(reason);
      detachParent();
      const controller = currentController = new AbortController();
      if (parentSignal) {
        if (parentSignal.aborted) controller.abort(parentSignal.reason);
        else {
          const onParentAbort = () => controller.abort(parentSignal.reason);
          parentSignal.addEventListener('abort', onParentAbort, { once:true });
          removeParentAbort = () => parentSignal.removeEventListener('abort', onParentAbort);
        }
      }
      return controller.signal;
    },
    abort(reason = 'task-scope-aborted') {
      currentController?.abort(reason);
      currentController = null;
      detachParent();
    },
  };
}

const MAX_STACK_ENTRIES = 40;

export class ProductRouter {
  constructor(routes, { defaultPath = '/investigate', onRoute, onState, onError } = {}) {
    this.routes = routes; this.defaultPath = normalize(defaultPath); this.onRoute = onRoute || (() => null); this.onState = onState || (() => {}); this.onError = onError || (() => {});
    this.current = null; this.view = null; this.serial = 0; this.started = false; this._stopped = false; this.renderGeneration = 0; this.depth = 0; this.maxDepth = 0;
    this.routeController = null;
    this._stack = new Map();
    this._fileScope = null;
    this._deferFilePop = false;
    this._heldFilePop = null;
    this._pendingPath = null;
    this._pendingRestore = false;
    this._pendingHistoryDelta = 0;
    this._commitGeneration = 0;
    this._navDepth = 0;
    this._uncommittedBaseDepth = null;
    this._uncommittedBaseMaxDepth = null;
    this._uncommittedBaseStack = null;
    this._pendingNavigationCommit = null;
    this._popRecovery = null;
    this._lastPopPath = null;
    this._lastPopKey = null;
    const syncExternalHash = (path) => {
      if (!this.current || this.current.fullPath === path) {
        this._pendingHistoryDelta = 0;
        return;
      }
      const delta = this._pendingHistoryDelta;
      this._pendingHistoryDelta = 0;
      if (delta !== 0) {
        this.depth = Math.max(0, this.depth + delta);
        if (this.depth > this.maxDepth) this.maxDepth = this.depth;
      } else if (this.depth > 0 && this._stack.get(this.depth - 1)?.path === path) {
        this.depth -= 1;
      } else if (this.depth < this.maxDepth && this._stack.get(this.depth + 1)?.path === path) {
        this.depth += 1;
      } else {
        let matchedDepth = -1;
        for (let d = this.depth - 1; d >= 0; d--) {
          if (this._stack.get(d)?.path === path) { matchedDepth = d; break; }
        }
        if (matchedDepth >= 0) {
          this.depth = matchedDepth;
        } else {
          this.depth += 1;
          this.maxDepth = this.depth;
          for (const d of [...this._stack.keys()]) {
            if (d > this.depth) this._stack.delete(d);
          }
        }
      }
      try {
        history.replaceState({ ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: this.depth, viewState: null }, '', routeHistoryUrl(path, window.location));
      } catch { recordFallback('router:catch_L124'); }
    };
    this.onPop = () => {
      const path = this.locationPath();
      const raw = history.state;
      if (this._holdFilePop(path, raw) || this._discardForeignFileEntry(raw)) return;
      const state = ownedState(raw) ? raw : null;
      if (this._popRecovery) {
        const recovery = this._popRecovery;
        this._popRecovery = null;
        if (state?.depth === recovery.depth && sameCanonicalPath(path, recovery.path)) {
          this._lastPopPath = path;
          this._lastPopKey = state.key ?? null;
          return;
        }
      }
      const prevDepth = this.depth;
      const prevMaxDepth = this.maxDepth;
      const prevStack = new Map(this._stack);
      const prevPath = this.current?.fullPath ?? null;
      const commitBefore = this._commitGeneration;
      if (state) {
        this._pendingHistoryDelta = 0;
        this.depth = state.depth;
        if (this.depth > this.maxDepth) this.maxDepth = this.depth;
      } else {
        syncExternalHash(path);
      }
      const rendered = this._render(path, { historyNavigation: true });
      if (!rendered && this._commitGeneration === commitBefore) {
        this.depth = prevDepth;
        this.maxDepth = prevMaxDepth;
        this._stack = prevStack;
        this._lastPopPath = null;
        this._lastPopKey = null;
        if (!prevPath) return;
        const restoreUrl = () => {
          try { history.replaceState({ ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: prevDepth, viewState: null }, '', routeHistoryUrl(prevPath, window.location)); }
          catch { recordFallback('router:pop_rollback'); }
        };
        if (state && state.depth !== prevDepth && typeof history.go === 'function') {
          // Return to the previous native entry, without overwriting the failed
          // destination or pushing a duplicate. Ignore its paired hash event.
          const recovery = { path: prevPath, depth: prevDepth };
          this._popRecovery = recovery;
          try {
            history.go(prevDepth - state.depth);
            // clock-ok: browser-history recovery watchdog only; no analysis result depends on it.
            if (typeof setTimeout === 'function') setTimeout(() => {
              if (this._popRecovery !== recovery) return;
              this._popRecovery = null;
              restoreUrl();
            }, 1000);
            return;
          } catch { this._popRecovery = null; }
        }
        restoreUrl();
        return;
      }
      // REG-ROUTER-FORWARD-RELOAD: a Back destination predates the entries
      // ahead of it. Remember the live bound only on this verified native entry.
      const entry = history.state;
      if (rendered && state && entry?.key === state.key && entry.depth === this.depth
          && this.current?.fullPath === path && entry.maxDepth !== this.maxDepth) {
        try { history.replaceState({ ...entry, maxDepth: this.maxDepth }, '', window.location.href); }
        catch { recordFallback('router:retain-forward-depth'); }
      }
      this._lastPopPath = path;
      this._lastPopKey = history.state?.key ?? null;
    };
    this.onHash = () => {
      if (this._popRecovery) return;
      const path = this.locationPath();
      if (this._holdFilePop(path, history.state) || this._discardForeignFileEntry(history.state)) return;
      const duplicatePop = this._lastPopPath === path && ownedState(history.state)
        && (this._lastPopKey == null || history.state.key === this._lastPopKey);
      this._lastPopPath = null;
      this._lastPopKey = null;
      if (duplicatePop || sameCanonicalPath(this.current?.fullPath, path)) return;
      const prevDepth = this.depth;
      const prevMaxDepth = this.maxDepth;
      const prevStack = new Map(this._stack);
      const prevPath = this.current?.fullPath ?? null;
      const generationBefore = this.renderGeneration;
      const raw = history.state;
      if (ownedState(raw)) {
        this.depth = raw.depth;
        this.maxDepth = Math.max(this.maxDepth, this.depth);
      } else {
        syncExternalHash(path);
      }
      const rendered = this._render(path, { historyNavigation: true, hashNavigation: true });
      if (!rendered && (this.renderGeneration === generationBefore || this.renderGeneration === generationBefore + 1)) {
        this.depth = prevDepth;
        this.maxDepth = prevMaxDepth;
        this._stack = prevStack;
        if (prevPath) {
          try { history.replaceState({ ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: prevDepth, viewState: null }, '', routeHistoryUrl(prevPath, window.location)); }
          catch { recordFallback('router:hash_rollback'); }
        }
      }
    };
  }

  // After a reload, old history is only a candidate until the content id
  // has been verified. Don't render old paths or viewState during that window.
  deferFileHistory() {
    this._deferFilePop = true;
    this._heldFilePop = null;
  }

  _holdFilePop(path, state) {
    if (!this._deferFilePop || !ownedState(state)) return false;
    this._heldFilePop = { path, key: state.key, scope: state.hexFileScope };
    return true;
  }

  resumeFileHistory({ replay = false } = {}) {
    const held = this._heldFilePop;
    this._deferFilePop = false;
    this._heldFilePop = null;
    const state = history.state;
    // An intentional navigation may already have replaced the native entry.
    if (replay && held && held.path === this.locationPath() && ownedState(state)
        && held.key === state.key && held.scope === state.hexFileScope) this.onPop();
  }

  _scopeTag() { return this._fileScope == null ? {} : { hexFileScope: this._fileScope }; }

  // Browser history cannot be deleted. Start a fresh logical stack and reject
  // old native Back/Forward destinations rather than resolving an old address
  // (or restoring its scroll) against a newly opened file.
  resetFileHistory(path = '/code') {
    this.resumeFileHistory();
    this._fileScope = globalThis.crypto?.randomUUID?.() || String(Date.now()) + ':' + (++this.serial);
    this._resetFileEntry(path);
  }

  _resetFileEntry(path) {
    this.depth = this.maxDepth = this._pendingHistoryDelta = 0;
    this._stack.clear();
    this._popRecovery = this._lastPopPath = this._lastPopKey = null;
    try {
      history.replaceState({ ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: 0, viewState: null }, '', routeHistoryUrl(path, window.location));
    } catch { recordFallback('router:file_entry'); }
    this._render(path, { replace: true, restoredState: null });
  }

  _discardForeignFileEntry(state) {
    if (!ownedState(state) || this._fileScope == null || state.hexFileScope === this._fileScope) return false;
    this._resetFileEntry('/code');
    return true;
  }

  locationPath() { const hash = window.location.hash.replace(/^#/, ''); return normalize(hash || this.defaultPath); }

  _setStackEntry(depth, path, label = null) {
    if (!Number.isSafeInteger(depth) || depth < 0) return;
    const cleanLabel = label == null ? null : (String(label).trim() || null);
    this._stack.set(depth, { path, label: cleanLabel });
    while (this._stack.size > MAX_STACK_ENTRIES) {
      let victim = null;
      let maxDist = -1;
      for (const k of this._stack.keys()) {
        if (k === depth) continue;
        const dist = Math.abs(k - depth);
        if (dist > maxDist || (dist === maxDist && (victim == null || k < victim))) {
          maxDist = dist;
          victim = k;
        }
      }
      if (victim == null) break;
      this._stack.delete(victim);
    }
  }

  setCurrentLabel(label) {
    const path = this._pendingPath || this.current?.fullPath || this.locationPath();
    this._setStackEntry(this.depth, path, label);
  }

  backLabel() {
    if (!this.canBack()) return null;
    const entry = this._stack.get(this.depth - 1);
    return entry ? (entry.label || entry.path) : null;
  }

  forwardLabel() {
    if (!this.canForward()) return null;
    const entry = this._stack.get(this.depth + 1);
    return entry ? (entry.label || entry.path) : null;
  }

  historyEntries() {
    // The retained stack is bounded; browser depth need not be.
    const backDepths = [];
    const forwardDepths = [];
    for (const d of this._stack.keys()) {
      if (d >= 0 && d < this.depth) backDepths.push(d);
      else if (d > this.depth && d <= this.maxDepth) forwardDepths.push(d);
    }
    backDepths.sort((a, b) => b - a);
    forwardDepths.sort((a, b) => a - b);
    const entryAt = d => {
      const entry = this._stack.get(d);
      return { delta: d - this.depth, path: entry.path, label: entry.label || entry.path };
    };
    const back = backDepths.map(entryAt);
    const forward = forwardDepths.map(entryAt);
    return { back, forward };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this._stopped = false;
    this._popRecovery = null;
    this._lastPopPath = null;
    this._lastPopKey = null;
    window.addEventListener('popstate', this.onPop);
    window.addEventListener('hashchange', this.onHash);
    const path = this.locationPath();
    const raw = history.state;
    const state = raw && ownedState(raw) ? raw : null;
    this._fileScope = state?.hexFileScope ?? null;
    if (!state) { this.depth = 0; this.maxDepth = 0; try { history.replaceState({ ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: 0, viewState: null }, '', routeHistoryUrl(path, window.location)); } catch { recordFallback('router:catch_L209'); } }
    else { this.serial = Math.max(this.serial, Number(state.key) || 0); this.depth = state.depth; this.maxDepth = Math.max(state.depth, Number.isSafeInteger(state.maxDepth) ? state.maxDepth : 0); }
    this._render(path, { replace: true, historyNavigation: true });
  }

  stop() {
    if (!this.started) return;
    this.capture();
    window.removeEventListener('popstate', this.onPop); window.removeEventListener('hashchange', this.onHash);
    this.routeController?.abort('router-stopped');
    this.routeController = null;
    this._pendingRestore = false;
    this.disposeView(); this.started = false; this._stopped = true; this.renderGeneration++;
    this._popRecovery = null;
    this._lastPopPath = null;
    this._lastPopKey = null;
  }

  capture() {
    if (!this.view || typeof this.view.getState !== 'function') return;
    if (this._pendingRestore || this._navDepth > 0 || this._popRecovery) return;
    const raw = history.state;
    if (ownedState(raw) && raw.depth !== this.depth) return;
    const current = raw && raw.hexUi ? raw : { ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: this.depth };
    let viewState;
    try { viewState = this.view.getState(); } catch (error) { this._handleError(error, { phase: 'capture', current: this.current }); return; }
    try { history.replaceState({ ...current, depth: this.depth, viewState }, '', window.location.href); } catch { recordFallback('router:catch_L228'); }
  }

  navigate(rawPath, { replace = false, forcePush = false } = {}) {
    if (this._stopped || this._popRecovery) return false;
    this._lastPopPath = null;
    this._lastPopKey = null;
    const requestedPath = normalize(rawPath);
    const path = matchRoute(this.routes, requestedPath) ? requestedPath : this.defaultPath;
    if (!forcePush && this.current && this.current.fullPath === path) return false;
    const isOuter = this._navDepth === 0;
    if (isOuter) this.capture();
    const previousDepth = this.depth;
    const previousMaxDepth = this.maxDepth;
    const baseDepth = isOuter ? previousDepth : this._uncommittedBaseDepth;
    const nextDepth = replace ? baseDepth : baseDepth + 1;
    const baseMaxDepth = isOuter ? previousMaxDepth : this._uncommittedBaseMaxDepth;
    const nextMaxDepth = replace ? Math.max(baseMaxDepth, nextDepth) : nextDepth;
    const prevStack = new Map(this._stack);

    // Build the destination before committing browser history. If the route
    // renderer throws, the current view, URL and history stack must remain one
    // coherent state instead of leaving a dead entry that only looks opened.
    const commitGenerationBefore = this._commitGeneration;
    if (isOuter) {
      this._uncommittedBaseDepth = previousDepth;
      this._uncommittedBaseMaxDepth = previousMaxDepth;
      this._uncommittedBaseStack = prevStack;
      this._pendingNavigationCommit = null;
    }
    this._navDepth += 1;
    this._stack = new Map(this._uncommittedBaseStack);
    this.depth = nextDepth;
    this.maxDepth = nextMaxDepth;
    try {
      const rendered = this._render(path, { replace, forcePush, restoredState: null, deferState: true });
      if (!rendered || this._commitGeneration === commitGenerationBefore) {
        if (this._commitGeneration === commitGenerationBefore) {
          this.depth = previousDepth;
          this.maxDepth = previousMaxDepth;
          this._stack = prevStack;
        }
        return false;
      }
      if (!this._stopped && this._commitGeneration === commitGenerationBefore + 1 && this.current?.fullPath === path) {
        this._pendingNavigationCommit = { replace, path, depth: nextDepth, generation: this._commitGeneration };
      }
      return true;
    } catch (error) {
      if (this._commitGeneration === commitGenerationBefore) {
        this.depth = previousDepth;
        this.maxDepth = previousMaxDepth;
        this._stack = prevStack;
      }
      throw error;
    } finally {
      this._navDepth -= 1;
      if (this._navDepth === 0) {
        const pending = this._pendingNavigationCommit;
        this._uncommittedBaseDepth = null;
        this._uncommittedBaseMaxDepth = null;
        this._uncommittedBaseStack = null;
        this._pendingNavigationCommit = null;
        // Only the final successful destination of a synchronous redirect chain
        // owns a browser-history entry. Intermediate views never create one.
        if (pending && !this._stopped && pending.generation === this._commitGeneration && this.current?.fullPath === pending.path) {
          const state = { ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: pending.depth, maxDepth: this.maxDepth, viewState: null };
          try { history[pending.replace ? 'replaceState' : 'pushState'](state, '', routeHistoryUrl(pending.path, window.location)); }
          catch { window.location.hash = pending.path; }
          // REG-ROUTER-COMMITTED-AFFORDANCE (static-product-reliability):
          // the first Settings → Help push changes native canGoBack only
          // after history commits. Announce once, after that commit, so the
          // chrome and owned entry agree without duplicate route-shown work.
          this._notifyState();
        }
      }
    }
  }

  back() { if (this._popRecovery || !this.canBack()) return false; this.capture(); this._pendingHistoryDelta = -1; history.back(); return true; }
  forward() { if (this._popRecovery || !this.canForward()) return false; this.capture(); this._pendingHistoryDelta = 1; history.forward(); return true; }
  // REG-BROWSER-HISTORY-EXHAUSTED (tests/ui/static-product-reliability.test.mjs):
  // Browsers can discard old session-history entries (Chromium retains 50).
  // The app's logical depth is still useful for ownership, but it cannot make
  // a discarded entry traversable. Where supported, intersect it with the
  // browser's actual traversal availability; never use browser availability
  // alone to navigate outside our app. Older browsers keep the depth check.
  // REG-OPAQUE-ROUTER-HISTORY: Chromium exposes Navigation API in an opaque
  // srcdoc frame with a null currentEntry and false traversal flags, even
  // though the owned History API entries still work. Only trust the flags
  // when Navigation API entries/events are enabled (a current entry exists).
  _browserAllowsHistory(direction) {
    try {
      const navigation = window.navigation;
      return !navigation?.currentEntry || navigation[direction] !== false;
    } catch { return true; }
  }
  canBack() { return this.depth > 0 && this._browserAllowsHistory('canGoBack'); }
  canForward() { return this.depth < this.maxDepth && this._browserAllowsHistory('canGoForward'); }

  disposeView(view = this.view) { if (view && typeof view.dispose === 'function') { try { view.dispose(); } catch (error) { this._handleError(error, { phase: 'dispose' }); } } if (view === this.view) { this.view = null; this._pendingRestore = false; } }
  _handleError(error, meta = {}) { try { this.onError(error, meta); } catch { recordFallback('router:catch_L273'); } }

  _render(rawPath, meta = {}) {
    const requestedPath = normalize(rawPath);
    let resolved = matchRoute(this.routes, requestedPath);
    let fullPath = requestedPath;
    let fallbackRoute = false;
    if (!resolved) {
      fallbackRoute = true;
      resolved = matchRoute(this.routes, this.defaultPath);
      fullPath = this.defaultPath;
      if (!resolved) { const error = new Error('No route for ' + requestedPath); this._handleError(error, { phase: 'match', requestedPath }); throw error; }
      const state = history.state?.hexUi ? { ...history.state, depth: this.depth, viewState: null } : { ...this._scopeTag(), hexUi: true, key: ++this.serial, depth: this.depth, viewState: null };
      try { history.replaceState(state, '', routeHistoryUrl(fullPath, window.location)); } catch { recordFallback('router:catch_L284'); }
    }

    const nextCurrent = { ...resolved, fullPath, query: queryOf(fullPath) };
    const state = fallbackRoute
      ? null
      : (Object.hasOwn(meta, 'restoredState')
        ? meta.restoredState
        : (history.state && history.state.hexUi ? history.state.viewState : null));
    const previousView = this.view;
    const previousController = this.routeController;
    const controller = new AbortController();
    const routeGeneration = ++this.renderGeneration;
    let nextView;
    const prevPending = this._pendingPath;
    this._pendingPath = fullPath;
    try {
      nextView = this.onRoute(nextCurrent, {
        ...meta,
        restoredState: state,
        signal: controller.signal,
        routeGeneration,
      }) || null;
    }
    catch (error) {
      this._pendingPath = prevPending;
      controller.abort('route-render-failed');
      this._handleError(error, { phase: 'render', current: nextCurrent });
      return false;
    }
    this._pendingPath = prevPending;
    if (routeGeneration !== this.renderGeneration) {
      controller.abort('route-superseded');
      if (nextView && nextView !== this.view) this.disposeView(nextView);
      return true;
    }

    if (previousController && previousController !== controller) {
      previousController.abort('route-changed');
    }
    this.routeController = controller;
    this.current = nextCurrent;
    const commitGeneration = ++this._commitGeneration;
    this.view = nextView;
    this._pendingRestore = false;
    if (!meta.historyNavigation && !meta.replace) {
      for (const d of [...this._stack.keys()]) {
        if (d > this.depth) this._stack.delete(d);
      }
    }
    const existing = this._stack.get(this.depth);
    if (!existing || existing.path !== fullPath) {
      this._setStackEntry(this.depth, fullPath, null);
    }
    if (previousView && previousView !== nextView) this.disposeView(previousView);
    if (commitGeneration === this._commitGeneration && this.view === nextView &&
        state && nextView && typeof nextView.restoreState === 'function') {
      this._pendingRestore = true;
      requestAnimationFrame(() => {
        if (commitGeneration !== this._commitGeneration || this.view !== nextView) return;
        this._pendingRestore = false;
        try { nextView.restoreState(state); } catch (error) { this._handleError(error, { phase: 'restore', current: nextCurrent }); }
      });
    }
    if (!meta.deferState) this._notifyState(meta);
    return true;
  }

  _notifyState(meta = {}) {
    try {
      this.onState({
        current: this.current,
        canBack: this.canBack(),
        canForward: this.canForward(),
        backLabel: this.backLabel(),
        forwardLabel: this.forwardLabel(),
      }, meta);
    } catch (error) { this._handleError(error, { phase: 'state', current: this.current }); }
  }
}
