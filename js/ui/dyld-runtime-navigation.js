import { recordFallback } from '../core/wasm-telemetry.js';
import { normalizeDyldRuntimeAddress, normalizeDyldRuntimeSlide } from '../binary/dyld-runtime.js';
import { addrHex } from '../format.js';
import { pick } from '../i18n.js';
import { alertDialog, toast } from '../ui.js';

function abortError() {
  const error = new Error('dyld runtime lookup aborted');
  error.name = 'AbortError';
  return error;
}

function askExactInteger(message, initial, normalize) {
  if (typeof globalThis.prompt !== 'function') throw new Error('browser prompt is unavailable');
  const value = globalThis.prompt(message, initial);
  if (value == null) return null;
  return normalize(value);
}

function workerLookup(file, slide, runtimeAddress, { signal, timeoutMs = 30000 } = {}) {
  if (signal?.aborted) return Promise.reject(abortError());
  const worker = new Worker(new URL('./dyld-runtime-worker.js', import.meta.url), { type:'module' });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      try { signal?.removeEventListener?.('abort', onAbort); } catch { recordFallback('dyld-runtime-navigation:cleanup_abort'); }
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
      } catch { recordFallback('dyld-runtime-navigation:cleanup_handlers'); }
      try { worker.terminate(); } catch { recordFallback('dyld-runtime-navigation:cleanup_terminate'); }
    };
    signal?.addEventListener?.('abort', onAbort, { once:true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        cleanup();
        reject(new Error('dyld runtime lookup timed out'));
      }, timeoutMs);
    }
    const requestId = 1;
    worker.onmessage = (event) => {
      if (settled) return;
      const message = event.data || {};
      // #9993 batch 9: a worker response must echo the request ID, including errors.
      // Missing IDs cannot complete a pending lookup (fe-sweep-r1-track-06).
      if (message.id !== requestId) return;
      cleanup();
      if (message.ok) resolve(message);
      else reject(new Error(message.error || 'dyld runtime lookup failed'));
    };
    worker.onerror = (event) => {
      if (settled) return;
      cleanup();
      reject(event?.error || new Error(event?.message || 'dyld runtime worker failed'));
    };
    worker.onmessageerror = () => {
      if (settled) return;
      cleanup();
      reject(new Error('dyld runtime worker message error'));
    };
    try {
      worker.postMessage({ id:requestId, file, slide:String(slide), address:String(runtimeAddress) });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function isDyldCache(app) {
  const info = app?.store?.get?.('fileInfo');
  return info?.formatId === 'dyld-shared-cache' || info?.productDescriptor?.formatId === 'dyld-shared-cache';
}

function runtimeLabel(result) {
  const runtime = BigInt(result.runtimeAddress);
  const unslid = result.unslidAddress == null ? null : BigInt(result.unslidAddress);
  const rebase = result.rebase?.role === 'storage'
    ? pick(' · rebase 格納位置', ' · rebase storage')
    : result.rebase?.role === 'target'
      ? pick(' · rebase 参照先', ' · rebase target')
      : '';
  return unslid == null
    ? `${addrHex(runtime)}${rebase}`
    : `${addrHex(runtime)} → ${addrHex(unslid)}${rebase}`;
}

export function installDyldRuntimeNavigation(app) {
  if (!app || document.getElementById('btn-dyld-runtime')) return null;
  const open = document.getElementById('btn-open-2') || document.getElementById('btn-open');
  const host = open?.parentElement || document.querySelector('.titlebar');
  if (!host) return null;

  const button = document.createElement('button');
  button.id = 'btn-dyld-runtime';
  button.type = 'button';
  button.className = open?.className || 'tb-btn';
  const updateLabels = () => {
    if (!button.disabled) button.textContent = pick('実行時アドレス', 'Runtime address');
    button.title = pick('dyld 共有キャッシュの実行時アドレスを開く', 'Open a runtime address in a dyld shared cache');
  };
  updateLabels();
  button.hidden = !isDyldCache(app);
  host.insertBefore(button, open?.nextSibling || null);
  document.addEventListener('hex:language-changed', updateLabels);

  let lastSlide = 0n;
  let lastFile = app.store.get('file');
  let activeController = null;
  let disposed = false;
  const cancelActiveLookup = () => {
    activeController?.abort();
    activeController = null;
  };
  const sync = (_state, patch = {}) => {
    const file = app.store.get('file');
    if (Object.hasOwn(patch, 'file') && file !== lastFile) {
      cancelActiveLookup();
      lastFile = file;
      lastSlide = 0n;
    }
    button.hidden = !isDyldCache(app);
  };
  const unsubscribe = app.store.subscribe(sync);
  sync();

  const onClick = async () => {
    if (disposed) return;
    const file = app.store.get('file');
    if (!file || !isDyldCache(app)) return;
    let slide;
    let runtimeAddress;
    try {
      slide = askExactInteger(
        pick('この実行で使用された dyld 共有キャッシュの slide 値を入力してください。\n例: 0x180d8000\n0 を入力すると通常のキャッシュアドレスに戻ります。',
             'Enter the dyld shared-cache slide used by this run.\nExample: 0x180d8000\nUse 0 for unslid cache addresses.'),
        `0x${lastSlide.toString(16)}`,
        normalizeDyldRuntimeSlide,
      );
      if (slide == null) return;
      runtimeAddress = askExactInteger(
        pick('クラッシュログやデバッガ等で確認した実行時アドレスを入力してください。',
             'Enter the runtime address from a crash log, debugger, or trace.'),
        '',
        normalizeDyldRuntimeAddress,
      );
      if (runtimeAddress == null) return;
    } catch (error) {
      alertDialog(pick('実行時アドレスを開けません', 'Could not open runtime address'), String(error?.message || error));
      return;
    }

    if (disposed || app.store.get('file') !== file) return;
    cancelActiveLookup();
    const controller = new AbortController();
    activeController = controller;
    button.disabled = true;
    button.textContent = pick('照合中…', 'Mapping…');
    try {
      const response = await workerLookup(file, slide, runtimeAddress, { signal:controller.signal });
      if (disposed || controller.signal.aborted || app.store.get('file') !== file) return;
      lastSlide = slide;
      const result = response.result;
      if (!result?.mapped) {
        alertDialog(
          pick('指定したアドレスはキャッシュの範囲外です。', 'Address is outside this cache'),
          pick('入力した slide 値と実行時アドレスを確認してください。', 'Check the runtime slide and address.'),
        );
        return;
      }
      const unslid = result.unslidAddress == null ? null : BigInt(result.unslidAddress);
      let opened = false;
      if (unslid != null) {
        const target = (app.store.get('regions') || []).find((region) => {
          if (region?.size == null || region?.vmAddr == null) return false;
          try {
            const size = typeof region.size === 'bigint' ? region.size : BigInt(region.size);
            const vmAddr = typeof region.vmAddr === 'bigint' ? region.vmAddr : BigInt(region.vmAddr);
            return size > 0n && unslid >= vmAddr && unslid < vmAddr + size;
          } catch { return false; }
        });
        if (target) {
          app.selectRegion(target, { silent:true });
          opened = app.goToAddress(unslid, { announce:true, label:pick('実行時アドレス', 'Runtime address') });
        }
      }
      if (!opened) app.goToFileOffset(BigInt(result.fileOffset));
      const cache = response.cache || {};
      const extra = cache.uuid ? ` · UUID ${cache.uuid}` : '';
      toast(`${runtimeLabel(result)}${extra}`);
    } catch (error) {
      if (disposed || controller.signal.aborted || error?.name === 'AbortError' || app.store.get('file') !== file) return;
      alertDialog(pick('実行時アドレスを開けません', 'Could not open runtime address'), String(error?.message || error));
    } finally {
      if (activeController === controller) activeController = null;
      if (!disposed && !activeController) {
        button.disabled = false;
        updateLabels();
      }
    }
  };
  button.addEventListener('click', onClick);

  const dispose = () => {
    disposed = true;
    cancelActiveLookup();
    unsubscribe?.();
    document.removeEventListener('hex:language-changed', updateLabels);
    button.removeEventListener('click', onClick);
    button.remove();
  };

  return Object.freeze({ button, sync, dispose });
}
