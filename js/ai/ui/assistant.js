/*
 * The assistant surface.
 *
 * Owns the launcher, the panel, the session, and the wiring between an answer
 * and the workbench. Everything else in js/ai/ui is a part this file composes.
 *
 * Install order matters: the launcher exists from boot so the assistant is one
 * tap away with no file open, while the engine (and therefore the AI core) is
 * only touched on the first question.
 */
import { pick, isJa } from '../../i18n.js';
import { toast } from '../../ui.js';
import { recordFallback } from '../../core/wasm-telemetry.js';
import { AiSession } from './session.js';
import { createPanel } from './panel.js';
import { createLauncher } from './launcher.js';
import { launcherStateForSessionEvent } from './launcher-state.js';
import { createAiEngine } from './bridge.js';
import { assistantFunctionAddress, functionNameOf, workbenchContext } from './workbench.js';
import { detectTask } from '../prompts/task.js';
import { createActionRunner } from '../interaction/actions.js';
import { renderProposal } from '../render/proposal.js';
import { uiRoot } from '../../ui-root.js';
import { createAssistantExtensionHost, installAccountControl } from '../../auth/assistant-host.js';

// The panels facade (panels-base + ui/panels/*) is loaded on first use, like
// every other panel entry point (app.js panelsModule, product-base
// lazyProductPanel), so the assistant does not pull it into startup.
let _panelsPromise = null;
function showTerm(...args) {
  const panels = _panelsPromise ||= import('../../panels.js').catch((err) => {
    _panelsPromise = null;
    throw err;
  });
  return panels.then((module) => module.showTerm(...args), (err) => {
    // Only the lazy import can fail here (offline, a stale deploy): say so
    // instead of leaving an unhandled rejection behind a tap that did nothing.
    recordFallback('ai-assistant:panels-import');
    console.error(err);
    toast(pick('説明を開けませんでした。ページを再読み込みしてから再試行してください。', 'Could not open the explanation. Reload the page and try again.'));
    return null;
  });
}

function reportActionFailure(error) {
  recordFallback('ai-assistant:action-failed');
  console.error(error);
  toast(pick('操作を完了できませんでした。再試行してください。', 'Could not complete the action. Try again.'));
}

// Panel imports have their own retry message. A method that fails after
// loading still needs a handler at the UI boundary, even for a fire-and-forget tap.
export function createAssistantActionHandlers(runAction, openTerm, onFailure = reportActionFailure) {
  const invoke = async (operation, value) => {
    try {
      return await operation(value);
    } catch (error) {
      onFailure(error);
    }
  };
  return {
    onAction: (action) => invoke(runAction, action),
    onTerm: (id) => invoke(openTerm, id),
  };
}

const DOCK_MIN_WIDTH = 900;
const SHEET_MIN_WIDTH = 600;
const CONTEXT_STORE_KEYS = new Set([
  'fileInfo', 'fileLoading', 'regions', 'currentRegion', 'architecture', 'symbolsReady', 'symbolsGen',
  'selectedRow', 'selectionStart', 'selectionEnd', 'patches',
]);

function storePatchAffectsContext(patch) {
  // Older/custom stores may only pass the current state to listeners. Keep
  // those stores fail-open rather than silently leaving the context stale.
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return true;
  return Object.keys(patch).some((key) => CONTEXT_STORE_KEYS.has(key));
}

function layoutFor(width) {
  if (width >= DOCK_MIN_WIDTH) return 'dock';
  if (width >= SHEET_MIN_WIDTH) return 'sheet';
  return 'full';
}

export function suggestionsFor(app, route = null) {
  const info = app.store.get('fileInfo');
  if (!info) {
    return [
      pick('Hex の主な機能', 'What can Hex do?'),
      pick('解析の始め方', 'How do I start an investigation?'),
    ];
  }
  const name = functionNameOf(app, assistantFunctionAddress(app, route));
  return [
    name ? pick(name + ' の役割', 'What does ' + name + ' do?') : pick('この関数の役割', 'What does this function do?'),
    pick('簡潔に説明', 'Explain this simply'),
    pick('パッチ（書き換え）方法', 'How can I patch this?'),
  ];
}

export function installAssistant(app, ui) {
  if (!app || typeof document === 'undefined') return null;
  const existing = document.getElementById('ai-launcher');
  if (existing && existing !== ui?.launcher?.root) return window.__hexAi || null;

  const getRoute = () => ui?.router?.current ?? null;
  const engine = createAiEngine(app, { getRoute });
  app.aiRuntime = engine;
  const extensionHost = createAssistantExtensionHost(engine);
  const sessionEngine = extensionHost.engine;
  const session = new AiSession({ engine: sessionEngine });
  let open = false;
  let unread = 0;
  let focusFrame = 0;

  /* Bound after the instance exists: an action may collapse the panel it was
     dispatched from, so the runner needs the finished assistant, not a half
     constructed one. */
  let runAction = (_action) => {};

  const handlers = {
    onMode(mode) { session.setMode(mode); panel.update({ stick: false }); },
    onStyle(style) { session.setStyle(style); panel.update({ stick: false }); },
    onScope(scope) { session.setScope(scope); panel.update({ stick: false }); },
    onClose() { close(); },
    onCancel() { session.cancel(); },
    onAsk(question) {
      /* Refuse rather than silently swallow: the composer keeps the text. */
      if (session.busy) { toast(pick('現在の回答が完了してから操作してください。', 'Wait for the current answer to finish.')); return false; }
      ask(question);
      return true;
    },
    onRetry(turn) {
      const context = workbenchContext(app, getRoute());
      const turns = session.turns || [];
      let idx = turn ? turns.indexOf(turn) : -1;
      if (idx === -1 && turn?.id) idx = turns.findIndex((t) => t.id === turn.id);
      const start = idx !== -1 ? idx - 1 : turns.length - 1;
      let question = '';
      for (let i = start; i >= 0; i--) {
        if (turns[i]?.role === 'user' && turns[i].text) { question = String(turns[i].text).trim(); break; }
      }
      if (question && context.state) {
        const task = detectTask(question, { selection: context.selection ? context.selection.kind : null });
        if (task) context.state = { ...context.state, task };
      }
      session.retry({ context, targetTurn: turn });
    },
    onFollowup(text) { ask(text); },
    ...createAssistantActionHandlers((action) => runAction(action), (id) => showTerm(app, id)),
    onVerify(hypothesis) {
      ask(pick(`次の仮説を確かめてください: ${hypothesis.claim}`, `Verify this hypothesis: ${hypothesis.claim}`), { mode: 'agent' });
    },
    onContextTap() {
      const context = workbenchContext(app, getRoute());
      if (context.function && context.function.addressValue != null) {
        handlers.onAction({ kind: 'open-function', address: context.function.addressValue, target: context.function.address });
      } else if (context.selection && context.selection.addressValue != null) {
        handlers.onAction({ kind: 'open-address', address: context.selection.addressValue, target: context.selection.address });
      }
    },
    contextLabel() {
      const context = workbenchContext(app, getRoute());
      if (!context.binary) return { label: pick('ファイル未選択', 'No file open'), actionable: false };
      if (context.selection) {
        const label = [context.selection.address, context.selection.text].filter(Boolean).join(' · ') || context.binary.name || '';
        const actionable = context.function?.addressValue != null || context.selection.addressValue != null;
        return { label, actionable, name: context.function?.name };
      }
      if (context.function) return { label: context.function.name, actionable: context.function.addressValue != null };
      return { label: context.binary.name, actionable: false };
    },
    proposalsFor(response) {
      const store = engine.proposals();
      if (!store) return [];
      const nodes = [];
      for (const action of response.actions) {
        if (action.kind !== 'review-proposal' || !action.target) continue;
        const proposal = typeof store.get === 'function' ? store.get(action.target) : null;
        if (!proposal) continue;
        nodes.push(renderProposal(proposal, {
          onApply: (item) => applyProposal(item),
          onReject: (item) => { try { store.reject(item.id); } catch { /* already settled */ } },
        }));
      }
      return nodes;
    },
  };

  const panel = createPanel({ session, handlers });
  let lastSuggestions = [];
  function syncSuggestions() {
    const next = suggestionsFor(app, getRoute());
    if (next.length === lastSuggestions.length && next.every((item, i) => item === lastSuggestions[i])) return;
    panel.setSuggestions(next);
    lastSuggestions = next;
  }
  const accountControl = installAccountControl(panel);
  extensionHost.mount(panel, session);
  const launcher = ui?.launcher || createLauncher({ onToggle: () => (open ? close() : openPanel()) });
  syncSuggestions();

  const root = uiRoot();
  const host = root === document.documentElement ? document.body : root;
  host.append(panel.root);
  // The launcher can be mounted before the lazy panel exists (#10172).
  launcher.root.setAttribute('aria-controls', panel.root.id);
  if (!ui?.launcher) host.append(launcher.root);

  /* ── proposals ────────────────────────────────────────── */
  async function applyProposal(proposal) {
    // `proposals()` is an established UI/test integration seam. Pass the
    // currently exposed store explicitly so custom persistence adapters keep
    // the same approval semantics as AIRuntime-owned stores.
    const executor = engine.proposalExecutor?.(engine.proposals?.());
    if (!executor) throw new Error(pick('提案を適用できる状態ではありません。', 'No proposal executor is available.'));
    await executor.approveAndApply(proposal.id);
    toast(pick('変更を適用しました', 'Change applied'));
  }

  /* ── open / close ─────────────────────────────────────── */
  function applyLayout() {
    const layout = layoutFor(window.innerWidth);
    panel.root.dataset.layout = layout;
    if (layout === 'dock') {
      panel.root.removeAttribute('aria-modal');
      panel.root.removeAttribute('role');
      panel.root.setAttribute('role', 'complementary');
    } else if (open) {
      panel.root.setAttribute('role', 'dialog');
      panel.root.setAttribute('aria-modal', 'true');
    }
    uiRoot()?.classList.toggle('ai-docked', open && layout === 'dock');
  }

  function openPanel({ focus = true, mode = null, style = null, scope = null } = {}) {
    if (mode) session.setMode(mode);
    if (style) session.setStyle(style);
    if (scope) session.setScope(scope);
    if (open) {
      if (mode || style || scope) panel.update({ stick: false });
      return;
    }
    open = true;
    unread = 0;
    launcher.setUnread(0);
    if (!session.busy) launcher.setState('idle');
    panel.root.hidden = false;
    uiRoot()?.classList.add('ai-open');
    applyLayout();
    launcher.setOpen(true);
    syncSuggestions();
    panel.update();
    if (focus && typeof requestAnimationFrame === 'function') {
      if (focusFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(focusFrame);
      focusFrame = requestAnimationFrame(() => {
        focusFrame = 0;
        if (open) panel.focusComposer();
      });
    }
  }

  function close() {
    if (!open) return;
    open = false;
    if (focusFrame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(focusFrame);
      focusFrame = 0;
    }
    panel.root.hidden = true;
    uiRoot()?.classList.remove('ai-open', 'ai-docked');
    launcher.setOpen(false);
    // On a phone the launcher waits in the source list: the button that opens the list stands for it.
    const waiting = launcher.root.getClientRects?.().length === 0;
    const back = waiting ? launcher.root.getRootNode().querySelector('.nt-side-button') : null;
    (back || launcher.root).focus({ preventScroll: true });
  }

  function ask(question, options = {}) {
    if (session.busy) {
      toast(pick('現在の回答が完了してから操作してください。', 'Wait for the current answer to finish.'));
      return null;
    }
    if (!open) openPanel({ focus: false });
    if (options.mode) session.setMode(options.mode);
    if (options.style) session.setStyle(options.style);
    if (options.scope) session.setScope(options.scope);
    panel.update({ stick: false });
    const context = workbenchContext(app, getRoute());
    const task = options.task || detectTask(question, { selection: context.selection ? context.selection.kind : null });
    if (task && context.state) {
      context.state = { ...context.state, task };
    }
    if (options.untrustedTarget != null) context.untrustedTarget = options.untrustedTarget;
    return session.ask(question, { context });
  }

  const unsubscribeSession = session.on((event) => {
    const launcherState = launcherStateForSessionEvent(event.type, session.busy);
    if (launcherState) launcher.setState(launcherState);
    if (event.type === 'settled' && launcherState === 'idle' && !open && event.turn?.status !== 'cancelled') {
      unread += 1;
      launcher.setUnread(unread);
      launcher.setState('attention');
    }
    panel.update();
  });

  /*
   * Escape closes one thing at a time, innermost first.
   *
   * This runs in the capture phase so it can see a transient menu or sheet
   * that the app's own bubble-phase handler is about to close: without that
   * ordering, dismissing a scope menu also closed the panel behind it.
   */
  const onKey = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Escape' || !open) return;
    if (document.querySelector('#overlays .sheet:not(.parked), #overlays .menu, #overlays .dialog, .hex-popover:not([data-open="false"]), .hex-drawer:not([data-open="false"]), .hex-modal:not([data-open="false"])')) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  document.addEventListener('keydown', onKey, true);

  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    // clock-ok: UI resize debounce timer
    resizeTimer = setTimeout(applyLayout, 100);
  };
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', onResize, { passive: true });

  /* Keep the context chip honest as the user navigates the code. */
  const unsubscribe = typeof app.store.subscribe === 'function'
    ? app.store.subscribe((_state, patch) => {
      if (!open || !storePatchAffectsContext(patch)) return;
      syncSuggestions();
      panel.update({ stick: false });
    })
    : null;
  const onSymbolRenamed = () => {
    if (open) { syncSuggestions(); panel.update({ stick: false }); }
  };
  const onLanguageChanged = () => {
    panel.root.dataset.locale = isJa() ? 'ja' : 'en';
    panel.refreshLanguage?.();
    launcher.refreshLanguage?.(open);
    syncSuggestions();
    panel.update({ stick: false });
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('hex:symbol-renamed', onSymbolRenamed);
    document.addEventListener('hex:language-changed', onLanguageChanged);
  }

  function api() {
    return {
      session,
      panel,
      launcher,
      engine,
      get dev() { return extensionHost.dev; },
      open: (options) => openPanel(options),
      close,
      // Asks for the width only when there is something to close: on opening a
      // file that question alone laid out the whole page (30 ms).
      collapse: () => { if (open && window.innerWidth < DOCK_MIN_WIDTH) close(); },
      toggle: () => (open ? close() : openPanel()),
      isOpen: () => open,
      ask,
      focusProposal: (id) => { openPanel({ focus: false }); panel.scrollToProposal(id); },
      contextFor: () => workbenchContext(app, getRoute()),
      refresh: () => { syncSuggestions(); panel.update({ stick: false }); },
      destroy() {
        // A queued resize debounce must not fire after teardown, or
        // applyLayout() would re-add `ai-docked` to the UI root for an
        // assistant that no longer exists.
        open = false;
        if (focusFrame && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(focusFrame);
          focusFrame = 0;
        }
        clearTimeout(resizeTimer);
        resizeTimer = 0;
        session.cancel();
        session.flushSave();
        document.removeEventListener('keydown', onKey, true);
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('hex:symbol-renamed', onSymbolRenamed);
          document.removeEventListener('hex:language-changed', onLanguageChanged);
        }
        window.removeEventListener('resize', onResize);
        window.removeEventListener('orientationchange', onResize);
        if (unsubscribeSession) unsubscribeSession();
        if (unsubscribe) unsubscribe();
        extensionHost.destroy();
        accountControl.destroy();
        if (typeof panel.destroy === 'function') panel.destroy();
        else panel.root.remove();
        launcher.destroy();
        uiRoot()?.classList.remove('ai-open', 'ai-docked');
        if (window.__hexAi && window.__hexAi.panel === panel) delete window.__hexAi;
        if (app.aiRuntime === engine) app.aiRuntime = null;
      },
    };
  }

  const instance = api();
  runAction = createActionRunner(app, { ui, assistant: instance });
  launcher.setState('idle');
  panel.root.dataset.locale = isJa() ? 'ja' : 'en';
  window.__hexAi = instance;
  return instance;
}

export default installAssistant;
