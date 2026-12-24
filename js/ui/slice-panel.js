import { prettyName } from './symbol-label.js';
/*
 * Track 10 (§13 / §19): Contextual Backward/Forward Value-Slice Drawer Panel.
 *
 * Displays cross-function provenance chain steps, source VA jump links,
 * and deobfuscation overlay badges (CFF, MBA, MiniArm64Emu, stack/XOR strings).
 * Pure ESM, zero external runtime dependencies, strictly XSS-safe DOM
 * construction (`textContent` only, never `innerHTML`).
 */

import { pick, t } from '../i18n.js';

export const SLICE_DIRECTIONS = Object.freeze(['backward', 'forward']);

export const DEOBF_BADGE_KINDS = Object.freeze({
  cff: 'CFF Unflattened',
  mba: 'MBA Simplified',
  'emu-str': 'Emu Decoded String',
  'xor-str': 'XOR Decoded',
  'stack-str': 'Stack String',
  'const-fold': 'Const Folded',
});

const VALID_STEP_ROLES = new Set([
  'source',
  'transform',
  'call-arg',
  'call-ret',
  'mem-load',
  'mem-store',
  'sink',
]);

export function formatVaHex(va) {
  if (typeof va === 'bigint') return va >= 0n ? `0x${va.toString(16)}` : '0x0';
  if (typeof va === 'number' && Number.isSafeInteger(va) && va >= 0) {
    return `0x${va.toString(16)}`;
  }
  if (typeof va !== 'string') return '0x0';
  const s = va.trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return s.toLowerCase();
  if (/^\d+$/.test(s)) return `0x${BigInt(s).toString(16)}`;
  return '0x0';
}

function normalizeDeobfBadge(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const kind = Object.hasOwn(DEOBF_BADGE_KINDS, raw) ? raw : 'const-fold';
    return Object.freeze({
      kind,
      label: DEOBF_BADGE_KINDS[kind] ?? raw,
      detail: '',
    });
  }
  if (typeof raw === 'object') {
    const kind = Object.hasOwn(DEOBF_BADGE_KINDS, raw.kind) ? raw.kind : 'const-fold';
    return Object.freeze({
      kind,
      label: String(raw.label ?? DEOBF_BADGE_KINDS[kind] ?? kind),
      detail: String(raw.detail ?? ''),
      originalExpr: raw.originalExpr != null ? String(raw.originalExpr) : null,
      simplifiedExpr: raw.simplifiedExpr != null ? String(raw.simplifiedExpr) : null,
    });
  }
  return null;
}

function normalizeStep(raw, index) {
  const step = raw && typeof raw === 'object' ? raw : {};
  const role = VALID_STEP_ROLES.has(step.role) ? step.role : 'transform';
  const badges = Array.isArray(step.deobfBadges)
    ? step.deobfBadges.map(normalizeDeobfBadge).filter(Boolean)
    : [];
  return Object.freeze({
    index,
    va: formatVaHex(step.va),
    funcVa: formatVaHex(step.funcVa ?? step.va),
    funcName: String(step.funcName ?? `sub_${formatVaHex(step.funcVa ?? step.va).slice(2)}`),
    expr: String(step.expr ?? ''),
    role,
    depth: Number.isSafeInteger(step.depth) && step.depth >= 0 ? step.depth : 0,
    confidence: typeof step.confidence === 'number' && Number.isFinite(step.confidence)
      ? Math.max(0, Math.min(1, step.confidence))
      : 1.0,
    deobfBadges: Object.freeze(badges),
  });
}

function summarizeDeobfBadges(steps) {
  const counts = Object.create(null);
  let total = 0;
  for (const step of steps) {
    for (const b of step.deobfBadges) {
      counts[b.kind] = (counts[b.kind] ?? 0) + 1;
      total += 1;
    }
  }
  return Object.freeze({ total, byKind: Object.freeze(counts) });
}

/**
 * Pure controller for the contextual Value-Slice Panel.
 */
export function createSlicePanelController(options = {}) {
  const onJumpToVa = typeof options.onJumpToVa === 'function' ? options.onJumpToVa : null;
  const onDirectionChange = typeof options.onDirectionChange === 'function' ? options.onDirectionChange : null;

  // The first snapshot has literal defaults. Later snapshots preserve the
  // same shape with the selected direction, step, filters and budget.
  /** @type {Readonly<{
   *   open: boolean, direction: 'backward' | 'forward', selectedStepIndex: number,
   *   rootTarget: Readonly<{va: string, funcVa: string, funcName: string, varName: string, expr: string}> | null,
   *   steps: ReadonlyArray<ReturnType<typeof normalizeStep>>,
   *   filter: Readonly<{onlyDeobfuscated: boolean, maxDepth: number | null, search: string}>,
   *   budgetStatus: Readonly<{visitedNodes: number, maxNodes: number, depth: number, maxDepth: number, truncated: boolean}>,
   *   deobfSummary: ReturnType<typeof summarizeDeobfBadges>
   * }>} */
  const initialState = Object.freeze({
    open: false,
    direction: 'backward',
    rootTarget: null,
    steps: Object.freeze([]),
    filter: Object.freeze({ onlyDeobfuscated: false, maxDepth: null, search: '' }),
    selectedStepIndex: -1,
    budgetStatus: Object.freeze({ visitedNodes: 0, maxNodes: 256, depth: 0, maxDepth: 4, truncated: false }),
    deobfSummary: Object.freeze({ total: 0, byKind: Object.freeze({}) }),
  });
  let state = initialState;

  const listeners = new Set();

  function emit() {
    const snap = getState();
    for (const fn of listeners) fn(snap);
  }

  function getVisibleSteps() {
    const { onlyDeobfuscated, maxDepth, search } = state.filter;
    const q = search.trim().toLowerCase();
    return state.steps.filter((step) => {
      if (onlyDeobfuscated && step.deobfBadges.length === 0) return false;
      if (maxDepth != null && step.depth > maxDepth) return false;
      if (q) {
        const hay = `${step.funcName} ${step.expr} ${step.va} ${step.deobfBadges.map((b) => `${b.label} ${b.detail}`).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function getState() {
    return Object.freeze({
      ...state,
      visibleSteps: Object.freeze(getVisibleSteps()),
    });
  }

  function openSlice({ direction = 'backward', rootTarget = null, steps = [], budgetStatus = null } = {}) {
    const dir = direction === 'forward' ? 'forward' : 'backward';
    const normalizedSteps = Object.freeze((Array.isArray(steps) ? steps : []).map(normalizeStep));
    const normalizedRoot = rootTarget && typeof rootTarget === 'object'
      ? Object.freeze({
        va: formatVaHex(rootTarget.va),
        funcVa: formatVaHex(rootTarget.funcVa ?? rootTarget.va),
        funcName: String(rootTarget.funcName ?? ''),
        varName: String(rootTarget.varName ?? ''),
        expr: String(rootTarget.expr ?? ''),
      })
      : null;

    const finiteOr = (val, fallback) => {
      if (val == null || typeof val === 'boolean') return fallback;
      if (typeof val === 'string' && val.trim() === '') return fallback;
      const n = Number(val);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const budget = budgetStatus && typeof budgetStatus === 'object'
      ? Object.freeze({
        visitedNodes: finiteOr(budgetStatus.visitedNodes, normalizedSteps.length),
        maxNodes: finiteOr(budgetStatus.maxNodes, 256),
        depth: finiteOr(budgetStatus.depth, 0),
        maxDepth: finiteOr(budgetStatus.maxDepth, 4),
        truncated: Boolean(budgetStatus.truncated),
      })
      : Object.freeze({
        visitedNodes: normalizedSteps.length,
        maxNodes: 256,
        depth: normalizedSteps.reduce((m, s) => Math.max(m, s.depth), 0),
        maxDepth: 4,
        truncated: false,
      });

    state = {
      ...state,
      open: true,
      direction: dir,
      rootTarget: normalizedRoot,
      steps: normalizedSteps,
      selectedStepIndex: normalizedSteps.length > 0 ? 0 : -1,
      budgetStatus: budget,
      deobfSummary: summarizeDeobfBadges(normalizedSteps),
    };
    emit();
    return getState();
  }

  function close() {
    if (!state.open) return getState();
    state = { ...state, open: false };
    emit();
    return getState();
  }

  // PR #9993: close retains filters for the same document; a switch
  // must discard them and all old rows (tests/fe-sweep-r2-track-07.test.mjs).
  function reset() {
    state = initialState;
    emit();
    return getState();
  }

  function setDirection(direction) {
    const nextDir = direction === 'forward' ? 'forward' : 'backward';
    if (nextDir === state.direction) return getState();
    state = { ...state, direction: nextDir };
    if (onDirectionChange) onDirectionChange(nextDir, state.rootTarget);
    emit();
    return getState();
  }

  function setFilter(partial = {}) {
    let nextMaxDepth = state.filter.maxDepth;
    if (partial.maxDepth !== undefined) {
      if (partial.maxDepth == null || (typeof partial.maxDepth === 'string' && partial.maxDepth.trim() === '')) {
        nextMaxDepth = null;
      } else {
        const parsed = Number(partial.maxDepth);
        nextMaxDepth = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      }
    }
    const nextFilter = Object.freeze({
      onlyDeobfuscated: partial.onlyDeobfuscated != null ? Boolean(partial.onlyDeobfuscated) : state.filter.onlyDeobfuscated,
      maxDepth: nextMaxDepth,
      search: partial.search != null ? String(partial.search) : state.filter.search,
    });
    state = { ...state, filter: nextFilter };
    emit();
    return getState();
  }

  function selectStep(index) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= state.steps.length) {
      return null;
    }
    state = { ...state, selectedStepIndex: index };
    emit();
    return state.steps[index];
  }

  function jumpToStep(index) {
    const step = selectStep(index);
    if (!step) return { ok: false, reason: 'invalid_step_index' };
    const payload = { va: step.va, funcVa: step.funcVa, funcName: step.funcName, step };
    if (onJumpToVa) onJumpToVa(payload);
    return { ok: true, ...payload };
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    openSlice,
    close,
    reset,
    setDirection,
    setFilter,
    selectStep,
    jumpToStep,
    getVisibleSteps,
    getState,
    subscribe,
  };
}

/**
 * Renders the contextual Value-Slice Drawer Panel using strictly safe DOM APIs
 * (`textContent` only; zero `innerHTML`).
 */
export function renderSlicePanel(controller, options = {}) {
  const doc = options.document ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('renderSlicePanel requires a document with createElement');
  }

  const ac = new AbortController();
  const { signal } = ac;

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  };

  const root = el('aside', 'hex-drawer hex-slice-panel');
  root.setAttribute('role', 'complementary');
  root.setAttribute('data-panel', 'slice-drawer');
  root.setAttribute('aria-label', pick('値スライスの由来', 'Value Slice Provenance'));

  const header = el('div', 'hex-drawer-header');
  const titleEl = el('h3', 'hex-drawer-title', pick('値スライス', 'Value Slice'));
  const targetMeta = el('div', 'hex-slice-root-meta', '');
  const closeBtn = el('button', 'hex-drawer-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', pick('閉じる', 'Close'));
  const prevFocus = doc.activeElement ?? null;
  let destroyed = false;
  let destroy = () => {};
  const restoreFocusIfMissing = () => {
    if (options.restoreFocus === false) return;
    const active = doc.activeElement;
    const lost = !active || active === doc.body || active === doc.documentElement || (typeof root.contains === 'function' && root.contains(active));
    if (lost && prevFocus && prevFocus.isConnected !== false && typeof prevFocus.focus === 'function') {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
  const closeDrawer = () => {
    controller.close();
    destroy();
    if (typeof options.onClose === 'function') options.onClose();
    restoreFocusIfMissing();
  };
  closeBtn.addEventListener('click', closeDrawer, { signal });
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', (ev) => {
      if (ev?.isComposing || ev?.keyCode === 229) return;
      if (ev?.key !== 'Escape' || ev.defaultPrevented) return;
      if (!controller.getState().open) return;
      ev.preventDefault?.();
      closeDrawer();
    }, { signal });
  }
  header.appendChild(titleEl);
  header.appendChild(targetMeta);
  header.appendChild(closeBtn);

  const controls = el('div', 'hex-slice-controls');
  const backBtn = el('button', 'hex-slice-dir-btn', pick('後方スライス', 'Backward'));
  backBtn.type = 'button';
  backBtn.setAttribute('data-dir', 'backward');
  backBtn.addEventListener('click', () => controller.setDirection('backward'), { signal });

  const fwdBtn = el('button', 'hex-slice-dir-btn', pick('前方スライス', 'Forward'));
  fwdBtn.type = 'button';
  fwdBtn.setAttribute('data-dir', 'forward');
  fwdBtn.addEventListener('click', () => controller.setDirection('forward'), { signal });

  const deobfOnlyLabel = el('label', 'hex-slice-filter-toggle');
  const deobfOnlyCheck = el('input', 'hex-slice-deobf-only');
  deobfOnlyCheck.type = 'checkbox';
  deobfOnlyCheck.addEventListener('change', () => {
    controller.setFilter({ onlyDeobfuscated: Boolean(deobfOnlyCheck.checked) });
  }, { signal });
  deobfOnlyLabel.appendChild(deobfOnlyCheck);
  deobfOnlyLabel.appendChild(el('span', '', pick('難読化解除のみ', 'Deobfuscated only')));

  const summaryBadge = el('span', 'hex-slice-deobf-summary', '');
  const directions = el('div', 'ui-segmented');
  directions.appendChild(backBtn);
  directions.appendChild(fwdBtn);
  controls.appendChild(directions);
  controls.appendChild(deobfOnlyLabel);
  controls.appendChild(summaryBadge);

  const budgetBanner = el('div', 'hex-slice-budget-banner', '');
  budgetBanner.setAttribute('data-role', 'budget-banner');

  const listEl = el('ol', 'hex-slice-step-list');
  listEl.setAttribute('data-role', 'step-list');

  // Event delegation for VA jump buttons (zero per-step listener churn)
  listEl.addEventListener('click', (ev) => {
    let target = ev?.target ?? null;
    if (target && typeof target.closest === 'function') {
      target = target.closest('[data-va]');
    } else {
      while (target && target !== listEl && target.getAttribute?.('data-va') == null) {
        target = target.parentNode ?? null;
      }
    }
    if (!target || target === listEl) return;
    const idxAttr = target.getAttribute?.('data-step-index');
    if (idxAttr == null) return;
    const stepIndex = Number.parseInt(idxAttr, 10);
    if (Number.isSafeInteger(stepIndex)) {
      controller.jumpToStep(stepIndex);
    }
  }, { signal });

  root.appendChild(header);
  root.appendChild(controls);
  root.appendChild(budgetBanner);
  root.appendChild(listEl);

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function sync(snap) {
    root.setAttribute('data-open', snap.open ? 'true' : 'false');
    root.setAttribute('data-direction', snap.direction);
    backBtn.setAttribute('aria-pressed', String(snap.direction === 'backward'));
    fwdBtn.setAttribute('aria-pressed', String(snap.direction === 'forward'));
    deobfOnlyCheck.checked = snap.filter.onlyDeobfuscated;

    if (snap.rootTarget) {
      const targetName = snap.rootTarget.varName || snap.rootTarget.expr;
      targetMeta.textContent = [targetName, prettyName(snap.rootTarget.funcName), snap.rootTarget.va].filter(Boolean).join(' · ');
    } else {
      targetMeta.textContent = '';
    }

    summaryBadge.hidden = !snap.deobfSummary.total;
    summaryBadge.textContent = snap.deobfSummary.total > 0
      ? t('slice.deobfOverlays', { n: snap.deobfSummary.total })
      : t('slice.noDeobfOverlays');

    if (snap.budgetStatus.truncated) {
      budgetBanner.textContent = t('slice.budgetCap', {
        visited: snap.budgetStatus.visitedNodes,
        max: snap.budgetStatus.maxNodes,
        depth: snap.budgetStatus.depth,
        maxDepth: snap.budgetStatus.maxDepth,
      });
      budgetBanner.setAttribute('data-truncated', 'true');
    } else {
      budgetBanner.textContent = '';
      budgetBanner.setAttribute('data-truncated', 'false');
    }

    clearChildren(listEl);
    for (const step of snap.visibleSteps) {
      const li = el('li', 'hex-slice-step');
      li.setAttribute('data-step-index', String(step.index));
      if (step.index === snap.selectedStepIndex) {
        li.setAttribute('data-selected', 'true');
      }

      const rowHead = el('div', 'hex-slice-step-head');
      const role = { source: '入力', transform: '計算', 'call-arg': '引数', 'call-ret': '戻り値', 'mem-load': '読み込み', 'mem-store': '書き込み', sink: '出力' };
      const roleSpan = el('span', 'hex-slice-step-role', pick(role[step.role] || step.role, step.role));
      const vaBtn = el('button', 'hex-slice-va-link', step.va);
      vaBtn.type = 'button';
      vaBtn.setAttribute('data-va', step.va);
      vaBtn.setAttribute('data-step-index', String(step.index));

      const fnSpan = el('span', 'hex-slice-func-name', prettyName(step.funcName));
      rowHead.appendChild(roleSpan);
      rowHead.appendChild(vaBtn);
      rowHead.appendChild(fnSpan);

      const exprCode = el('code', 'hex-slice-expr', /^use @ 0x[0-9a-f]+$/i.test(step.expr) ? pick('この位置で使用', 'Used here') : step.expr);
      li.appendChild(rowHead);
      li.appendChild(exprCode);

      if (step.deobfBadges.length > 0) {
        const badgeRow = el('div', 'hex-slice-deobf-badges');
        for (const badge of step.deobfBadges) {
          const b = el('span', `hex-deobf-badge hex-deobf-${badge.kind}`, badge.detail ? `${badge.label}: ${badge.detail}` : badge.label);
          b.setAttribute('data-deobf-badge', badge.kind);
          badgeRow.appendChild(b);
        }
        li.appendChild(badgeRow);
      }

      listEl.appendChild(li);
    }
  }

  sync(controller.getState());
  const unsubscribe = controller.subscribe(sync);
  if (
    options.container
    && typeof options.container.appendChild === 'function'
    && !root.isConnected
    && root.parentNode !== options.container
  ) {
    options.container.appendChild(root);
  }
  destroy = () => {
    if (destroyed) return;
    destroyed = true;
    unsubscribe();
    ac.abort();
    root.remove?.();
  };

  return {
    element: root,
    destroy,
    sync: () => sync(controller.getState()),
  };
}
