/* Browser instrumentation injected via page.addInitScript + CDP heap polling. */
import fs from 'node:fs';

/** Private resident memory of every process below this one, 0 where /proc is missing. */
export function browserPrivateBytes(rootPid = process.pid) {
  let pids;
  try { pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)); } catch { return 0; }
  const children = new Map();
  for (const pid of pids) {
    try {
      const parent = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) \S+ /s, '').split(' ')[0]);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(Number(pid));
    } catch { /* the process has ended */ }
  }
  let total = 0;
  for (const queue = [...(children.get(rootPid) || [])]; queue.length;) {
    const pid = queue.pop();
    queue.push(...(children.get(pid) || []));
    try {
      const rows = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      for (const [, kb] of rows.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+) kB/gm)) total += Number(kb) * 1024;
    } catch { /* the process has ended */ }
  }
  return total;
}

export function buildInitScript() {
  return () => {
    if (globalThis.__hexUxProbe) return;

    const fallbacks = Object.create(null);
    if (typeof BroadcastChannel === 'function') {
      new BroadcastChannel('hex-probe-fallbacks').onmessage = ({ data }) => { fallbacks[data] = (fallbacks[data] || 0) + 1; };
    }

    const state = {
      abortListenerAdds: 0,
      abortListenerRemoves: 0,
      abortListenerCurrent: 0,
      abortListenerPeak: 0,
      stackSampleCount: 0,
      stackFrameCounts: new Map(),
      workerOps: Object.create(null),
      readAtCalls: 0,
    };

    const MAX_STACK_SAMPLES = 200;
    const listenerMap = new WeakMap();

    function normalizeListener(listener) {
      if (typeof listener === 'function' || (listener && typeof listener === 'object')) return listener;
      return null;
    }

    function captureMode(options) {
      if (typeof options === 'boolean') return options;
      if (options && typeof options === 'object') return Boolean(options.capture);
      return false;
    }

    function extractCallerFrame(stack) {
      if (typeof stack !== 'string') return 'unknown';
      const lines = stack.split('\n').slice(1);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.includes('__hexUxProbe') || line.includes('addEventListener')) continue;
        return line.replace(/^at\s+/, '').slice(0, 180);
      }
      return 'unknown';
    }

    const origAdd = EventTarget.prototype.addEventListener;
    const origRemove = EventTarget.prototype.removeEventListener;

    EventTarget.prototype.addEventListener = function addEventListenerProbe(type, listener, options) {
      if (type === 'abort') {
        const norm = normalizeListener(listener);
        const cap = captureMode(options);
        if (norm) {
          let byCap = listenerMap.get(this);
          if (!byCap) {
            byCap = { true: new Set(), false: new Set() };
            listenerMap.set(this, byCap);
          }
          const set = cap ? byCap.true : byCap.false;
          if (!set.has(norm)) {
            set.add(norm);
            state.abortListenerAdds += 1;
            state.abortListenerCurrent += 1;
            if (state.abortListenerCurrent > state.abortListenerPeak) {
              state.abortListenerPeak = state.abortListenerCurrent;
            }
            if (state.stackSampleCount < MAX_STACK_SAMPLES) {
              state.stackSampleCount += 1;
              const frame = extractCallerFrame(new Error().stack);
              state.stackFrameCounts.set(frame, (state.stackFrameCounts.get(frame) || 0) + 1);
            }
          }
        }
      }
      return origAdd.call(this, type, listener, options);
    };

    EventTarget.prototype.removeEventListener = function removeEventListenerProbe(type, listener, options) {
      if (type === 'abort') {
        const norm = normalizeListener(listener);
        const cap = captureMode(options);
        const byCap = norm ? listenerMap.get(this) : null;
        const set = byCap ? (cap ? byCap.true : byCap.false) : null;
        if (set && set.has(norm)) {
          set.delete(norm);
          state.abortListenerRemoves += 1;
          state.abortListenerCurrent = Math.max(0, state.abortListenerCurrent - 1);
        }
      }
      return origRemove.call(this, type, listener, options);
    };

    if (typeof Worker !== 'undefined' && Worker.prototype && typeof Worker.prototype.postMessage === 'function') {
      const origPostMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function postMessageProbe(message, transfer) {
        let op = 'unknown';
        if (message && typeof message === 'object') {
          op = String(message.t ?? message.op ?? message.type ?? 'unknown');
        } else if (message !== undefined) {
          op = typeof message;
        }
        state.workerOps[op] = (state.workerOps[op] || 0) + 1;
        if (op === 'readAt') state.readAtCalls += 1;
        return origPostMessage.call(this, message, transfer);
      };
    }

    globalThis.__hexUxProbe = {
      fallbacks: () => ({ ...fallbacks }),
      snapshot() {
        const topStacks = Array.from(state.stackFrameCounts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([frame, count]) => ({ frame, count }));
        return {
          abortListenerAdds: state.abortListenerAdds,
          abortListenerRemoves: state.abortListenerRemoves,
          abortListenerCurrent: state.abortListenerCurrent,
          abortListenerPeak: state.abortListenerPeak,
          abortListenerTopStacks: topStacks,
          workerOps: { ...state.workerOps },
          readAtCalls: state.readAtCalls,
        };
      },
      reset() {
        state.abortListenerAdds = 0;
        state.abortListenerRemoves = 0;
        state.abortListenerCurrent = 0;
        state.abortListenerPeak = 0;
        state.stackSampleCount = 0;
        state.stackFrameCounts.clear();
        state.workerOps = Object.create(null);
        state.readAtCalls = 0;
      },
    };
  };
}

export async function attachPageCollectors(page) {
  let staleErrors = 0;
  const consoleErrors = [];

  const onConsole = (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text() || '';
    if (text.includes('AnalysisSnapshotStaleError')) staleErrors += 1;
    if (consoleErrors.length < 50) consoleErrors.push(text.slice(0, 300));
  };

  const onPageError = (err) => {
    const text = String(err?.stack || err?.message || err || '');
    if (text.includes('AnalysisSnapshotStaleError')) staleErrors += 1;
    if (consoleErrors.length < 50) consoleErrors.push(text.slice(0, 300));
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);

  let cdp = null;
  let heapPeakBytes = 0;
  let browserPeakBytes = 0;
  let timer = null;
  // The JS heap of the page leaves out workers and WASM memories. Sum the
  // resident private memory of this browser's processes as well (Linux only).
  const sampleBrowser = () => {
    const bytes = browserPrivateBytes();
    if (bytes > browserPeakBytes) browserPeakBytes = bytes;
  };

  try {
    cdp = await page.context().newCDPSession(page);
    const sampleHeap = async () => {
      if (!cdp) return;
      try {
        const usage = await cdp.send('Runtime.getHeapUsage');
        const used = Number(usage?.usedSize || 0);
        if (Number.isFinite(used) && used > heapPeakBytes) heapPeakBytes = used;
      } catch {
        /* page may be closing or navigating */
      }
    };
    await sampleHeap();
    timer = setInterval(() => { void sampleHeap(); sampleBrowser(); }, 1000);
  } catch {
    cdp = null;
  }

  return {
    getStaleErrors: () => staleErrors,
    getConsoleErrors: () => consoleErrors.slice(),
    getHeapPeakBytes: () => heapPeakBytes,
    resetHeapPeak: () => { heapPeakBytes = 0; browserPeakBytes = 0; },
    getBrowserPeakBytes: () => browserPeakBytes || null,
    // A page that cannot answer must not count as a page without fallbacks.
    getFallbacks: () => page.evaluate(() => {
      if (!window.__hexUxProbe?.fallbacks) throw new Error('the page lost its fallback counter');
      return window.__hexUxProbe.fallbacks();
    }),
    async sampleHeapNow() {
      if (!cdp) return heapPeakBytes;
      try {
        const usage = await cdp.send('Runtime.getHeapUsage');
        const used = Number(usage?.usedSize || 0);
        if (Number.isFinite(used) && used > heapPeakBytes) heapPeakBytes = used;
      } catch {
        /* ignore */
      }
      return heapPeakBytes;
    },
    async dispose() {
      if (timer) clearInterval(timer);
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      try { await cdp?.detach(); } catch { /* ignore */ }
      cdp = null;
    },
  };
}
