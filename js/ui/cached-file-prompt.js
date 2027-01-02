// @ts-check
import { h, uiButton } from './primitives.js';
import { uiRoot } from '../ui-root.js';

// REG-RESUME-CHOICE (reload-resume.browser): show the cached file before
// opening it. A manual open or disposal must supersede the pending choice.
export function offerCachedFile(app, name, text) {
  const signal = app._lifecycleController?.signal;
  return new Promise(resolve => {
    const notice = h('section', 'ui-cache-resume');
    // REG-RESUME-ROOT (#10313, reload-resume.browser): a body child
    // is behind the legacy private UI host and outside its scoped CSS.
    const root = uiRoot();
    const privateRoot = root && root !== document.documentElement ? root : null;
    const message = h('div');
    message.setAttribute('role', 'status');
    const detail = h('span');
    message.append(h('strong', '', name), detail);
    const actions = h('div', 'ui-cache-actions');
    let timer;
    let paused = false;
    let finished = false;
    const stop = () => finish(false);
    const unsubscribe = app.store.subscribe?.(() => {
      if (app.store.get('fileLoading') || app.store.get('fileInfo')) stop();
    });
    function finish(open) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      rootObserver?.disconnect();
      signal?.removeEventListener('abort', stop);
      document.removeEventListener('visibilitychange', schedule);
      document.removeEventListener('hex:language-changed', renderLabels);
      unsubscribe?.();
      notice.remove();
      resolve(open);
    }
    const visible = () => !document.hidden && (!privateRoot
      || (!privateRoot.hidden && privateRoot.getAttribute('aria-hidden') !== 'true'
        && getComputedStyle(privateRoot).visibility === 'visible'
        && getComputedStyle(privateRoot).display !== 'none'));
    function schedule() {
      if (finished) return;
      if (!visible() || paused) {
        clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (timer != null) return;
      // clock-ok: UI grace period only. A hidden tab or not-yet-shown
      // legacy UI host cannot consume the user's choice.
      timer = setTimeout(() => {
        timer = undefined;
        if (visible() && !paused) finish(true);
      }, 6000);
    }
    function pause() {
      paused = true;
      clearTimeout(timer);
      timer = undefined;
      renderLabels();
    }
    const skip = uiButton('', {cls:'ui-secondary-action', onClick:stop});
    const resume = uiButton('', {cls:'ui-primary-action', onClick:() => finish(true)});
    // REG-RESUME-ROUTE-LOCALE (#10313): update accessible names and text
    // in place, without replacing focus or restarting/consuming the timer.
    function renderLabels() {
      notice.setAttribute('aria-label', text('前回のファイルを再開', 'Resume last file'));
      detail.textContent = paused
        ? text('キャッシュを使って再開しますか？', 'Resume using cached data?')
        : text('6秒後にキャッシュを使って再開します。', 'Resuming with cached data in 6 seconds.');
      skip.textContent = text('開かない', 'Skip');
      resume.textContent = text('今すぐ再開', 'Resume now');
    }
    renderLabels();
    actions.append(skip, resume);
    notice.addEventListener('focusin', pause);
    notice.addEventListener('pointerdown', pause);
    notice.append(message, actions);
    (privateRoot || document.body).append(notice);
    const rootObserver = privateRoot && typeof MutationObserver === 'function'
      ? new MutationObserver(schedule) : null;
    rootObserver?.observe(privateRoot, {attributes:true, attributeFilter:['style','class','hidden','aria-hidden']});
    signal?.addEventListener('abort', stop, {once:true});
    document.addEventListener('visibilitychange', schedule);
    document.addEventListener('hex:language-changed', renderLabels);
    if (signal?.aborted || app.store.get('fileLoading') || app.store.get('fileInfo')) stop();
    else schedule();
  });
}
