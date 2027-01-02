// @ts-check
/*
 * The screen after a reload.
 *
 * The address bar and history.state survive a reload, but they do not say which
 * file the screen belonged to. This keeps a small note of that per tab
 * (sessionStorage) and shows the screen again only once the opened file has the
 * same content id and the same slice. Until then the screen says that it is
 * being restored. A different file opens as usual.
 *
 * REG-RELOAD-SCREEN (tests/reload-resume.test.mjs): reload on /results showed
 * /code for 4.7 s first, and /explorer/classes?q=Layer never came back, because
 * opening the file always moved to /code and the last saved route was older.
 */
import { recordFallback } from '../core/wasm-telemetry.js';
import { h, uiButton, loadingState } from './primitives.js';

// REG-RESUME-CHOICE (reload-resume.browser): show the cached file before
// opening it. A manual open or disposal must supersede the pending choice.
export function offerCachedFile(app, name, text) {
  const signal = app._lifecycleController?.signal;
  return new Promise(resolve => {
    const notice = h('section', 'ui-cache-resume');
    const title = text('前回のファイルを再開', 'Resume last file');
    notice.setAttribute('aria-label', title);
    const message = h('div');
    message.setAttribute('role', 'status');
    const detail = h('span');
    message.append(h('strong', '', name), detail);
    const actions = h('div', 'ui-cache-actions');
    let timer;
    let paused = false;
    const stop = () => finish(false);
    const unsubscribe = app.store.subscribe?.(() => {
      if (app.store.get('fileLoading') || app.store.get('fileInfo')) stop();
    });
    function finish(open) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      document.removeEventListener('visibilitychange', schedule);
      unsubscribe?.();
      notice.remove();
      resolve(open);
    }
    function schedule() {
      clearTimeout(timer);
      if (document.hidden || paused) return;
      // clock-ok: UI grace period only. Hidden tabs cannot consume the choice.
      timer = setTimeout(() => finish(true), 6000);
    }
    function pause() {
      paused = true;
      clearTimeout(timer);
      detail.textContent = text('キャッシュを使って再開しますか？', 'Resume using cached data?');
    }
    detail.textContent = text('6秒後にキャッシュを使って再開します。', 'Resuming with cached data in 6 seconds.');
    actions.append(
      uiButton(text('開かない', 'Skip'), {cls:'ui-secondary-action', onClick:stop}),
      uiButton(text('今すぐ再開', 'Resume now'), {cls:'ui-primary-action', onClick:() => finish(true)}),
    );
    notice.addEventListener('focusin', pause);
    notice.addEventListener('pointerdown', pause);
    notice.append(message, actions);
    document.body.append(notice);
    signal?.addEventListener('abort', stop, {once:true});
    document.addEventListener('visibilitychange', schedule);
    schedule();
  });
}

const KEY = 'hex-screen-v1';
const VERSION = 1;

function storageOf(storage) {
  if (storage !== undefined) return storage;
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

export function readScreenNote(storage) {
  try {
    const note = JSON.parse(storageOf(storage)?.getItem(KEY) || 'null');
    return note?.v === VERSION && typeof note.path === 'string' && note.path.startsWith('/')
      && typeof note.binaryId === 'string' && note.binaryId && Number.isSafeInteger(note.sliceIndex) ? note : null;
  } catch { recordFallback('screen-restore:read'); return null; }
}

function writeScreenNote(storage, note) {
  try {
    if (note) storageOf(storage)?.setItem(KEY, JSON.stringify(note));
    else storageOf(storage)?.removeItem(KEY);
  } catch { recordFallback('screen-restore:write'); }
}

/**
 * What identifies the open file and screen, or null when there is nothing to come back to.
 * @param {any} app @param {string|null} path @param {any} [sheet]
 */
export function captureScreenNote(app, path, sheet = null) {
  const info = app.store?.get?.('fileInfo');
  const binaryId = app.backend?.binaryId;
  if (!info || !binaryId || !path || app.sampleOpen || app._isEphemeralMode?.()) return null;
  const file = app.backend?.file ?? app.store.get('file');
  return {
    v:VERSION,
    path,
    binaryId,
    sliceIndex:app.store.get('sliceIndex') ?? -1,
    name:String(file?.name ?? info.name ?? ''),
    size:Number(file?.size ?? 0),
    version:app.analysisResume?.analysisIdentity ?? null,
    sheet:sheet?.kind === 'class' && sheet.name ? { kind:'class', name:String(sheet.name), type:sheet.type ?? null } : null,
  };
}

/**
 * @param {any} app
 * @param {any} router
 * @param {{ routeHost:HTMLElement, noteHost:HTMLElement, text:(ja:string, en:string) => string,
 *   resolvePath:(path:string) => string|null, currentSheet:() => any, openSheet:(sheet:any) => void,
 *   openPicker:() => void, onSettled:() => void, didNavigate?:() => boolean, storage?:Storage|null }} ui
 */
export function createScreenRestore(app, router, ui) {
  const { text } = ui;
  const here = router.locationPath();
  const saved = readScreenNote(ui.storage);
  let note = saved?.path === here ? saved : null;
  // Read before router.start() draws the empty screen over it.
  const raw = globalThis.history?.state;
  const viewState = note && raw?.hexUi ? raw.viewState ?? null : null;
  /** @type {string} 'opening', 'checking', 'missing' or 'done' */
  let phase = note ? 'opening' : 'done';
  let heldPath = here;
  let disposed = false;
  let firstFileOpened = true;
  let stopChecking = null;
  /** @type {number|null} */
  let shownEpoch = null;

  const banner = h('div', 'ui-delta-strip ui-resume-note');
  banner.setAttribute('role', 'status');
  banner.hidden = true;
  ui.noteHost.after(banner);

  const holds = () => note != null && note.path !== '/code';
  const hold = () => {
    if (!holds()) return;
    ui.routeHost.hidden = false;
    const state = loadingState(text('前回の画面を戻しています…', 'Restoring your last screen…'));
    state.classList.add('ui-screen-restoring');
    ui.routeHost.replaceChildren(state);
  };
  const settle = (shown) => {
    stopChecking?.();
    stopChecking = null;
    phase = 'done';
    note = null;
    banner.hidden = true;
    if (shown) shownEpoch = app.backend?.gen ?? null;
    ui.onSettled();
  };
  const showMissing = () => {
    phase = 'missing';
    if (holds() && router.current) router._render(router.current.fullPath, { replace:true, historyNavigation:true, restoredState:null });
    const actions = h('div', 'ui-delta-strip-actions');
    actions.append(uiButton(text('ファイルを選ぶ', 'Choose file'), { cls:'ui-primary-action', onClick:ui.openPicker }));
    banner.replaceChildren(
      h('span', 'ui-delta-strip-text', text(
        `「${note.name}」をもう一度選んでください。ブラウザーがファイルを自動で開けませんでした。同じファイルを選ぶと、前回の続きに戻ります。`,
        `Choose "${note.name}" again. The browser could not reopen it by itself. With the same file you continue where you were.`,
      )),
      actions,
    );
    banner.hidden = false;
  };

  const show = () => {
    const { path, sheet, version } = note;
    const target = ui.resolvePath(path);
    // View details of another app version may have another shape; the screen
    // itself is still the right one.
    const state = version === (app.analysisResume?.analysisIdentity ?? null) ? viewState : null;
    let shown = false;
    if (path === '/code') shown = true;
    else if (target === router.current?.fullPath) {
      shown = router._render(target, { replace:true, historyNavigation:true, restoredState:state }) !== false;
    } else if (target) shown = router.navigate(target, { replace:true }) !== false;
    settle(shown);
    if (shown && sheet) ui.openSheet(sheet);
    return shown;
  };

  const discard = () => {
    // Never replay native history from the unverified file. Explicit UI navigation wins.
    const target = ui.didNavigate?.() ? router.current?.fullPath : null;
    settle(false);
    router.resetFileHistory(target || '/code');
  };
  const check = async (epoch) => {
    await Promise.resolve(app.analysisResumeReady).catch(() => false);
    if (disposed || phase !== 'checking') return;
    if (epoch !== app.backend?.gen) { discard(); return; }
    const same = app.backend.binaryId === note.binaryId && app.store.get('sliceIndex') === note.sliceIndex;
    if (!same) {
      discard();
      return;
    }
    router.resumeFileHistory?.({ replay: true });
    if (router.current?.fullPath !== heldPath) { settle(true); return; }
    if (show()) return;
    if (router.current?.fullPath === heldPath) router.navigate('/code', { replace:true });
  };

  return {
    /** True while the saved screen waits for its file. */
    get pending() { return phase !== 'done'; },
    /** True when the route of the older saved session must not move the screen. */
    get ownsRoute() { return phase !== 'done' || (shownEpoch != null && shownEpoch === app.backend?.gen); },
    /** Call after router.start(). */
    begin() {
      if (phase !== 'opening') return;
      hold();
      Promise.resolve(app.startupRestoreReady).catch(() => false).then(() => {
        if (disposed || phase !== 'opening') return;
        // A file that is still opening reports itself through fileOpened().
        if (app.store.get('fileInfo') || app.store.get('fileLoading')) return;
        if (app.startupRestoreSkipped) {
          settle(false);
          router.resetFileHistory('/code');
          return;
        }
        showMissing();
      });
    },
    /** Returns true when the saved screen may belong to this file, so /code must not replace it. */
    fileOpened({ sample = false } = {}) {
      const firstOpen = firstFileOpened;
      firstFileOpened = false;
      if (phase === 'done') {
        if (!firstOpen) return false;
        // Missing, incompatible or unreadable screen notes cannot authorize
        // inherited history from whichever binary previously used this tab.
        router.resetFileHistory('/code');
        return true;
      }
      const file = app.backend?.file ?? app.store.get('file');
      if (sample || phase === 'checking' || file?.name !== note.name || Number(file?.size) !== note.size) {
        settle(false);
        router.resetFileHistory('/code');
        return true;
      }
      phase = 'checking';
      banner.hidden = true;
      heldPath = router.current?.fullPath ?? here;
      router.deferFileHistory?.();
      hold();
      const epoch = app.backend.gen;
      // REG-RELOAD-SLICE-CANCEL: selecting a slice advances the generation
      // without a file-opened notification. Don't wait for the obsolete task.
      stopChecking = app.store.subscribe?.((_state, patch) => {
        if (app.backend.gen === epoch || !patch || !('backendGeneration' in patch || 'sliceIndex' in patch)) return;
        queueMicrotask(() => { if (!disposed && phase === 'checking') discard(); });
      });
      void check(epoch);
      return true;
    },
    save() {
      // An unfinished restore keeps its note, so a second reload still works.
      if (phase !== 'done') return;
      writeScreenNote(ui.storage, captureScreenNote(app, router.current?.fullPath ?? null, ui.currentSheet()));
    },
    dispose() { disposed = true; stopChecking?.(); stopChecking = null; router.resumeFileHistory?.(); banner.remove(); },
  };
}
