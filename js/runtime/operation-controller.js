import { currentSignalAborted, externalSignalAuthority, invalidExternalSignal } from './validation.js';
import { DebugAdapterError } from '../debug/adapter.js';

// Compose caller cancellation into a session-owned controller. The returned
// signal is always owned by the session, so newEpoch()/close() can abort an
// in-flight backend request even when the caller supplied no signal (#5696).
// #8692: the helper also carries the single lifecycle/freshness authority for
// an operation: `startedEpoch` is captured synchronously at creation, and
// `isStale()`/`throwIfStale()` let every mutation wrapper fail closed before
// a side-effecting backend invocation (pre-abort, close, or epoch change) in
// addition to the retained completion-time check.
export function createRuntimeOperationController(session, externalSignal = null) {
  const authority = externalSignalAuthority(externalSignal);
  const controller = session.controller();
  const startedEpoch = session.epoch;
  let listener = null;
  const detach = () => {
    if (!authority || !listener) return;
    try { Reflect.apply(authority.removeEventListener, authority.signal, ['abort', listener]); } catch {}
    listener = null;
  };
  try {
    if (authority) {
      listener = () => {
        let reason = 'cancelled';
        try { reason = authority.signal.reason ?? reason; } catch {}
        if (!controller.signal.aborted) controller.abort(reason);
      };
      if (authority.aborted) listener();
      else {
        Reflect.apply(authority.addEventListener, authority.signal, ['abort', listener, { once: true }]);
        if (currentSignalAborted(authority)) listener();
      }
    }
  } catch (error) {
    detach();
    session.releaseController(controller);
    if (error instanceof DebugAdapterError && error.code === 'invalid-signal') throw error;
    throw invalidExternalSignal();
  }
  return {
    signal: controller.signal,
    startedEpoch,
    isStale() {
      return controller.signal.aborted || session.closed || session.epoch !== startedEpoch;
    },
    throwIfStale(message = 'runtime operation is no longer current') {
      if (controller.signal.aborted || session.closed || session.epoch !== startedEpoch) {
        throw new DebugAdapterError('runtime-session-stale', message, {
          startedEpoch, currentEpoch: session.epoch,
        });
      }
    },
    release() {
      detach();
      session.releaseController(controller);
    },
  };
}

