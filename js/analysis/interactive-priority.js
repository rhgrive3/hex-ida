// @ts-check
export { interactiveQuery, waitForInteractive } from './producer-wait.js';

// REG-CALLS-MODE (scan-parallel-equivalence.test.mjs): a manual scan
// also sets programBusy. Only its producer knows whether WASM is required.
const programModes = new WeakMap();
export function registerProgramMode(attempt, autoWasm) {
  programModes.set(attempt, autoWasm === true);
}
export function programAutoWasm(app) {
  const attempt = app.programBusy;
  if (!attempt) return app.program?.__hexAutoWasm === true;
  if (app._programBusyControl?.promise === attempt) return app._programBusyControl.autoWasm === true;
  return programModes.get(attempt) ?? true;
}

// REG-CALLS-JOIN (scan-parallel-equivalence.test.mjs): wait for the
// producer itself first. On a stale attempt any live waiter
// can publish the retry, even if another waiter has already cancelled.
const publications = new WeakMap();
export function trackProgramPublication(attempt, publication) {
  if (!attempt) return;
  let pending = publications.get(attempt);
  if (!pending) {
    pending = new Set();
    publications.set(attempt, pending);
  }
  pending.add(publication);
  const remove = () => pending.delete(publication);
  publication.then(remove, remove);
}
export function programPublication(attempt) {
  return attempt.catch(error => {
    const pending = publications.get(attempt);
    if (!pending?.size) throw error;
    return Promise.any(pending);
  });
}
