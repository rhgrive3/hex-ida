// @ts-check
import { h, uiButton } from './primitives.js';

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
