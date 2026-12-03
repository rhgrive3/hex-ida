const PROTOCOL = 'hex.dev.bootstrap-host-v1';
const MAX_HANDOFF_BYTES = 16 * 1024;

export function installDevBootstrapHost({ host, runtimeIdentity, authorize = null, windowRef = globalThis.window } = {}) {
  if (!host || typeof host.reload !== 'function') throw new TypeError('Dev bootstrap host requires a reloadable sandbox host.');
  const identity = normalizeRuntimeIdentity(runtimeIdentity);
  let handoff = null;
  let reloadAccepted = false;
  let closed = false;

  function currentFrameIdentity() {
    const iframe = host.iframe;
    if (!iframe?.contentWindow) return null;
    return {
      iframe,
      generation: String(iframe.dataset?.hexGeneration || ''),
      sandboxToken: String(iframe.dataset?.hexSandboxToken || '').toLowerCase(),
    };
  }

  let authorizationPending = false;
  function onMessage(event) {
    if (!authorize) { handleMessage(event); return; }
    const current = currentFrameIdentity();
    if (closed || authorizationPending || event?.origin !== 'null' || !current || event.source !== current.iframe.contentWindow || event.data?.protocol !== PROTOCOL || !['hex.dev.bootstrap.handoff-request', 'hex.dev.bootstrap.reload-request'].includes(event.data?.type)) return;
    authorizationPending = true;
    void Promise.resolve().then(() => authorize()).then(() => handleMessage(event)).catch(() => {}).finally(() => { authorizationPending = false; });
  }

  function postToOpaqueSandbox(targetWindow, payload) {
    if (!payload.generation || !payload.sandboxToken) return;
    // Security boundary: dev bootstrap targets the opaque 'null'-origin sandboxed iframe
    // (verified via event.origin === 'null' and event.source === current.iframe.contentWindow).
    // Per HTML spec, postMessage to an opaque origin requires targetOrigin '*'; every reply is
    // authenticated with the verified generation and per-iframe sandboxToken.
    targetWindow.postMessage(payload, '*');
  }

  function handleMessage(event) {
    if (closed || event?.origin !== 'null') return;
    const current = currentFrameIdentity();
    if (!current || event.source !== current.iframe.contentWindow) return;
    const data = event.data;
    if (!isRecord(data) || data.protocol !== PROTOCOL) return;
    if (!current.generation || String(data.generation || '') !== current.generation) return;
    if (!current.sandboxToken || !constantTimeEqual(String(data.sandboxToken || '').toLowerCase(), current.sandboxToken)) return;

    if (data.type === 'hex.dev.bootstrap.handoff-request') {
      postToOpaqueSandbox(current.iframe.contentWindow, {
        protocol: PROTOCOL,
        type: 'hex.dev.bootstrap.handoff-response',
        generation: current.generation,
        sandboxToken: current.sandboxToken,
        handoff,
        runtimeIdentity: identity,
      });
      return;
    }

    if (data.type === 'hex.dev.bootstrap.reload-request') {
      if (reloadAccepted) {
        try {
          postToOpaqueSandbox(current.iframe.contentWindow, {
            protocol: PROTOCOL,
            type: 'hex.dev.bootstrap.reload-rejected',
            generation: current.generation,
            sandboxToken: current.sandboxToken,
            reason: 'reload-already-accepted',
          });
        } catch {}
        return;
      }
      const next = normalizeHandoff(data.handoff);
      reloadAccepted = true;
      handoff = next;
      const attempt = {
        frame: current.iframe,
        generation: current.generation,
        sandboxToken: current.sandboxToken,
      };
      postToOpaqueSandbox(current.iframe.contentWindow, {
        protocol: PROTOCOL,
        type: 'hex.dev.bootstrap.reload-accepted',
        generation: attempt.generation,
        sandboxToken: attempt.sandboxToken,
      });
      setTimeout(() => {
        if (!closed) startReload(attempt);
      }, 0);
    }
  }

  function startReload(attempt) {
    let pending;
    try {
      pending = host.reload();
    } catch {
      settleReload(attempt, false);
      return;
    }
    Promise.resolve(pending).then(
      () => settleReload(attempt, true),
      () => settleReload(attempt, false),
    );
  }

  function settleReload(attempt, succeeded) {
    if (closed || succeeded || !reloadAccepted) return;
    reloadAccepted = false;
    const current = currentFrameIdentity();
    if (!current || current.iframe !== attempt.frame || current.generation !== attempt.generation || !constantTimeEqual(current.sandboxToken, attempt.sandboxToken)) return;
    try {
      postToOpaqueSandbox(attempt.frame.contentWindow, {
        protocol: PROTOCOL,
        type: 'hex.dev.bootstrap.reload-failed',
        generation: attempt.generation,
        sandboxToken: attempt.sandboxToken,
      });
    } catch {}
  }

  windowRef.addEventListener('message', onMessage);
  return Object.freeze({
    protocol: PROTOCOL,
    identity,
    close() {
      if (closed) return;
      closed = true;
      windowRef.removeEventListener('message', onMessage);
      handoff = null;
    },
  });
}

function normalizeRuntimeIdentity(value) {
  if (!isRecord(value)) throw new TypeError('Dev bootstrap runtime identity is required.');
  const commit = String(value.commit || '').trim().toLowerCase();
  const buildId = String(value.buildId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new TypeError('Dev bootstrap commit identity is invalid.');
  if (!/^[0-9a-f]{24}$/.test(buildId)) throw new TypeError('Dev bootstrap build identity is invalid.');
  return Object.freeze({ commit, buildId });
}

function normalizeHandoff(value) {
  if (!isRecord(value)) throw new TypeError('Dev bootstrap handoff must be a plain object.');
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).length > MAX_HANDOFF_BYTES) throw new TypeError('Dev bootstrap handoff is too large.');
  const cloned = JSON.parse(text);
  if (!isRecord(cloned) || !isRecord(cloned.checkpoint)) throw new TypeError('Dev bootstrap handoff checkpoint is required.');
  return deepFreeze(cloned);
}

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
