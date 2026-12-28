// @ts-check
/**
 * One native `abort` listener per signal, however many reads wait for it.
 *
 * REG-ABORT-LISTENER-CHURN (tests/bytesource/abort-hub.test.mjs): every page
 * miss of a range reader and every metadata read added and removed a listener
 * of its own. Opening a 44 MB Mach-O added 68,271 of them within 12 seconds in
 * 4c50d85, and still one per page afterwards.
 */

/** @type {WeakMap<AbortSignal, { waiters: Set<() => void>, attached: boolean, idle: boolean, fire: () => void }>} */
const hubs = new WeakMap();

/**
 * Run `callback` once when `signal` aborts. Returns the release function.
 * An already aborted signal calls back at once, like the code it replaces.
 * @param {AbortSignal} signal
 * @param {() => void} callback
 * @returns {() => void}
 */
export function onSignalAbort(signal, callback) {
  if (signal.aborted) {
    callback();
    return () => {};
  }
  let hub = hubs.get(signal);
  if (!hub) {
    const created = {
      waiters: new Set(), attached: false, idle: false,
      fire() {
        created.attached = false;
        // A callback may release a sibling. Visit only the ones still waiting.
        for (const waiter of created.waiters) {
          created.waiters.delete(waiter);
          waiter();
        }
      },
    };
    hub = created;
    hubs.set(signal, hub);
  }
  // Two waiters may share one callback, so give each an identity of its own.
  const waiter = () => callback();
  hub.waiters.add(waiter);
  if (!hub.attached) {
    hub.attached = true;
    signal.addEventListener('abort', hub.fire, { once: true });
  }
  const { waiters } = hub;
  const current = hub;
  return () => {
    if (!waiters.delete(waiter) || waiters.size || !current.attached || current.idle) return;
    // Sequential reads leave the hub empty between two pages. Detach only when
    // no successor arrived by the next turn, so nothing outlives the work.
    current.idle = true;
    setTimeout(() => {
      current.idle = false;
      if (waiters.size || !current.attached) return;
      current.attached = false;
      signal.removeEventListener('abort', current.fire);
    }, 0);
  };
}
