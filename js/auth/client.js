import { recordFallback } from '../core/wasm-telemetry.js';
import { ANONYMOUS_IDENTITY, safeIdentity } from './capabilities.js';
import { createAuthTransport } from './transport.js';
const STORAGE_KEY = 'hex.auth.userscript.session.v1';
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const PRIVATE_STORAGE_TIMEOUT_MS = 5000;
const PRIVATE_STORAGE_MUTATIONS = new WeakMap();

/** Synchronous reads for existing controls; refresh/authorization are async. */
export class SessionAdminAuthProvider {
  constructor(client) { this.client = client; }
  getIdentity() { return this.client.getIdentity(); }
  refresh() { return this.client.refresh(); }
  subscribe(listener) { return this.client.subscribe(listener); }
  authorize(policy) { return this.client.authorize(policy); }
}
export function createSessionClient({ apiOrigin, privilegedManifest, manager = null, fetchRef, web = false, timeoutMs } = {}) {
  let bearer = null, storageGeneration = null, identity = ANONYMOUS_IDENTITY, closed = false, epoch = 0, sequence = 0, applied = 0;
  let pendingWebLogout = 0;
  const listeners = new Set();
  const request = createAuthTransport({ apiOrigin, manager, fetchRef, web, timeoutMs, token: () => bearer });
  const emit = (value) => {
    const next = safeIdentity(value);
    if (identity.authenticated && (!next.authenticated || next.discordId !== identity.discordId || next.role !== identity.role || (identity.admin && !next.admin))) epoch++;
    identity = next;
    for (const listener of listeners) { try { listener(identity); } catch { recordFallback('client:catch_L24'); } }
    return identity;
  };
  const invalidate = () => { epoch++; return emit(ANONYMOUS_IDENTITY); };
  // In-flight older responses cannot resurrect a demoted/logged-out identity.
  // Concurrent successful reads do not invalidate one another's Dev operations.
  const readAuthority = async (operation) => {
    if (closed) throw new Error('HEX session closed.');
    const current = epoch, order = ++sequence;
    try {
      const value = await operation();
      if (closed || current !== epoch) throw new Error('Dev authorization changed.');
      if (order >= applied) { applied = order; emit(value); }
      return identity;
    } catch (error) {
      // Any authority failure from the current epoch is security-relevant. A
      // slower, older request can observe a demotion after a newer request has
      // already succeeded, so sequence order must never suppress fail-closed
      // invalidation. Invalidating the epoch also prevents concurrent stale
      // successes from restoring the prior Admin identity.
      if (!closed && current === epoch) { applied = Math.max(applied, order); invalidate(); }
      throw error;
    }
  };
  const readAccount = async (signal) => {
    try {
      return await readAuthority(async () => {
        const value = await request('/api/auth/me', { signal });
        if (signal?.aborted) throw new Error('Login was cancelled.');
        return value;
      });
    } catch { return identity; }
  };
  const refresh = async () => {
    if (closed) return ANONYMOUS_IDENTITY;
    // REG-ORDINARY-LOGOUT-RECEIPT: a cookie-backed read started while logout
    // awaits its receipt may describe the old session. Keep the local display
    // anonymous until that mutation settles; pre-existing reads already have
    // their epoch invalidated. No server authorization semantics change.
    if (pendingWebLogout) return ANONYMOUS_IDENTITY;
    if (!web && !bearer) return emit(ANONYMOUS_IDENTITY);
    return readAccount();
  };
  let mutationTail = Promise.resolve(), mutationCount = 0;
  function mutation(path, body, { tokenOverride } = {}) {
    // A web CSRF token is rotated by the server; serialize fetch-token + mutate
    // within this client, rather than racing simultaneous privileged RPC calls.
    if (mutationCount >= 16) return Promise.reject(new Error('HEX authorization is busy.'));
    mutationCount++;
    const transport = tokenOverride === undefined
      ? request
      : createAuthTransport({ apiOrigin, manager, fetchRef, web, timeoutMs, token: () => tokenOverride });
    const run = async () => {
      if (closed) throw new Error('HEX session closed.');
      const csrf = web ? (await transport('/api/auth/csrf')).csrfToken : null;
      return transport(path, { method: 'POST', body, csrf });
    };
    const result = mutationTail.then(run, run);
    mutationTail = result.then(() => {}, () => {});
    return result.finally(() => { mutationCount--; });
  }
  const client = Object.freeze({
    getIdentity: () => identity,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async initialize() {
      const current = epoch;
      if (!web) {
        try {
          if (!manager || ['getValue', 'setValue', 'deleteValue', 'xmlHttpRequest'].some((name) => typeof manager[name] !== 'function')) throw new Error('GM private storage unavailable');
          const stored = await privateStorage(() => manager.getValue(STORAGE_KEY, null));
          if (!closed && current === epoch && typeof stored === 'string' && SECRET.test(stored)) {
            bearer = stored;
            // A read proves the token value, not ownership of the latest
            // mutation generation. Logout will therefore fall back to a
            // serialized compare-before-delete.
            storageGeneration = null;
          }
        } catch { if (!closed && current === epoch) { bearer = null; storageGeneration = null; } }
      }
      return refresh();
    },
    refresh,
    aiCapability: () => mutation('/api/auth/ai-capability', {}),
    async authorize(policy = 'normal') {
      if (closed || !['normal', 'yolo'].includes(policy) || !privilegedManifest?.buildId) throw new Error('Dev authorization denied.');
      const latest = await readAuthority(() => mutation('/api/auth/dev/authorize', { buildId: privilegedManifest.buildId, policy }));
      if (!latest.capabilities.canUseDevAgent || (policy === 'yolo' && !latest.capabilities.canUseDevYolo)) throw new Error('Dev authorization denied.');
      return latest;
    },
    async source(kind) {
      if (!['parent', 'child'].includes(kind) || closed) throw new Error('Invalid privileged extension.');
      const latest = await refresh();
      if (!latest.capabilities.canFetchPrivilegedDevSource || !privilegedManifest?.buildId) throw new Error('Dev authorization denied.');
      const current = epoch;
      try {
        const result = await request(`/_privileged/dev/${privilegedManifest.buildId}/${kind}.js`, { source: true });
        if (result.buildId !== privilegedManifest.buildId) throw new Error('Privileged build changed.');
        const expected = privilegedManifest[`${kind}Hash`];
        await verifySource(result.source, expected);
        if (closed || current !== epoch || !identity.capabilities.canFetchPrivilegedDevSource) throw new Error('Privileged authorization changed.');
        return Object.freeze({ source: result.source, hash: expected, buildId: result.buildId });
      } catch (error) { if (current === epoch) invalidate(); throw error; }
    },
    async logout() {
      // Capture the local/storage ownership before invalidation. Another live
      // client may publish a newer token through the same userscript manager
      // while this revoke is in flight.
      const token = bearer;
      const generation = storageGeneration;
      if (web) pendingWebLogout++;
      bearer = null;
      storageGeneration = null;
      invalidate();
      try { await mutation('/auth/logout', {}, { tokenOverride: token }); }
      finally {
        try {
          if (token && bearer === token) { bearer = null; storageGeneration = null; invalidate(); }
          if (!web && token && manager?.deleteValue) await privateStorageDeleteIfValue(manager, generation, token);
        } finally { if (web) pendingWebLogout--; }
      }
    },
    // Parent-only pairing API. It is never exposed through the child RPC.
    startPairing: (openerOrigin, signal) => request('/api/auth/userscript/start', { method: 'POST', body: { openerOrigin }, signal }),
    pollPairing: (transactionId, pollSecret, signal) => request('/api/auth/userscript/poll', { method: 'POST', body: { transactionId, pollSecret }, signal }),
    async completePairing(transactionId, pollSecret, completionProof, signal) {
      if (web || closed || !manager?.setValue) throw new Error('Userscript private storage unavailable.');
      const current = ++epoch;
      const result = await request('/api/auth/userscript/complete', { method: 'POST', body: { transactionId, pollSecret, completionProof }, signal });
      if (typeof result?.token !== 'string' || !SECRET.test(result.token)) throw new Error('Invalid HEX session.');
      if (closed || signal?.aborted || current !== epoch) {
        try { await mutation('/auth/logout', {}, { tokenOverride: result.token }); } catch { recordFallback('client:catch_L137'); }
        throw new Error('Login was cancelled.');
      }
      const token = result.token;
      const pairingEpoch = ++epoch;
      bearer = token;
      const persistence = privateStorageMutation(manager, () => manager.setValue(STORAGE_KEY, token));
      storageGeneration = persistence.generation;
      try { await persistence.done; }
      catch {
        // A timed-out GM write keeps running.  Cleanup is ordered behind that
        // physical write, but only while this pairing still owns the newest
        // storage generation.  A newer pairing must never be deleted by an
        // older failure path.
        try { if (bearer === token) await mutation('/auth/logout', {}, { tokenOverride: token }); }
        finally {
          if (bearer === token) {
            bearer = null;
            if (storageGeneration === persistence.generation) storageGeneration = null;
            invalidate();
          }
          try { await privateStorageCleanup(manager, persistence.generation, () => manager.deleteValue(STORAGE_KEY)); } catch { recordFallback('client:catch_L158'); }
        }
        throw new Error('Unable to save the private HEX session.');
      }
      const cancelStoredPairing = async () => {
        // Cancellation during asynchronous GM storage must not survive reload,
        // unless a newer lifecycle generation already owns the same storage.
        if (bearer === token) {
          bearer = null;
          if (storageGeneration === persistence.generation) storageGeneration = null;
          invalidate();
        }
        try { await mutation('/auth/logout', {}, { tokenOverride: token }); } catch { recordFallback('client:catch_L165'); }
        try { await privateStorageCleanup(manager, persistence.generation, () => manager.deleteValue(STORAGE_KEY)); }
        finally {
          if (bearer === token) {
            bearer = null;
            if (storageGeneration === persistence.generation) storageGeneration = null;
            invalidate();
          }
        }
        throw new Error('Login was cancelled.');
      };
      if (closed || signal?.aborted || pairingEpoch !== epoch) await cancelStoredPairing();
      // REG-ORDINARY-LOGIN-CANCEL-READ: completion is not accepted until the
      // final account read settles. Keep this existing ordinary read bound to
      // the dialog's cancellation, then apply the same owned-token cleanup.
      await readAccount(signal);
      if (closed || signal?.aborted) await cancelStoredPairing();
    },
    close() { closed = true; bearer = null; storageGeneration = null; invalidate(); listeners.clear(); },
  });
  return client;
}
function privateStorageMutation(manager, operation) {
  let state = PRIVATE_STORAGE_MUTATIONS.get(manager);
  if (!state) {
    state = { generation: 0, tail: Promise.resolve() };
    PRIVATE_STORAGE_MUTATIONS.set(manager, state);
  }
  const generation = ++state.generation;
  const actual = state.tail.then(
    () => Promise.resolve().then(operation),
    () => Promise.resolve().then(operation),
  );
  // Caller timeouts do not release ordering authority: a late physical GM
  // mutation must settle before any newer mutation against the same manager.
  state.tail = actual.then(() => {}, () => {});
  return { generation, done: privateStorage(() => actual) };
}
async function privateStorageCleanup(manager, generation, operation) {
  const state = PRIVATE_STORAGE_MUTATIONS.get(manager);
  if (!state || state.generation !== generation) return false;
  await privateStorageMutation(manager, operation).done;
  return true;
}
async function privateStorageDeleteIfValue(manager, generation, expected) {
  const state = PRIVATE_STORAGE_MUTATIONS.get(manager);
  if (generation != null && (!state || state.generation !== generation)) return false;
  return privateStorageMutation(manager, async () => {
    const stored = await manager.getValue(STORAGE_KEY, null);
    if (stored !== expected) return false;
    await manager.deleteValue(STORAGE_KEY);
    return true;
  }).done;
}
async function privateStorage(operation) {
  let timer;
  const op = Promise.resolve().then(operation);
  op.catch(() => {});
  try { return await Promise.race([op, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Private storage timed out.')), PRIVATE_STORAGE_TIMEOUT_MS); })]); }
  finally { clearTimeout(timer); }
}
export async function verifySource(source, expected) {
  if (typeof source !== 'string' || !/^[a-f0-9]{64}$/.test(expected || '')) throw new Error('Privileged source identity missing.');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  const actual = [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== expected) throw new Error('Privileged source integrity mismatch.');
}
