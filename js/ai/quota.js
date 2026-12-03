export const AI_QUOTA = Object.freeze({
  windowMs: 60_000,
  ipRateLimit: 30,
  sessionRateLimit: 30,
  ipConcurrencyLimit: 4,
  sessionConcurrencyLimit: 2,
  leaseMs: 120_000,
});

export function normalizeQuotaSessionId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || 'anonymous';
}

function finiteInt(value, fallback = 0) {
  // Quota rate/concurrency/lease authorities adopt only primitive finite
  // numbers; numeric strings, arrays, and booleans never become the
  // enforcement value (#5429).
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function setOwn(object, key, value) {
  Object.defineProperty(object, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function normalizedSession(raw, windowStarted) {
  // Persisted session windows are numeric authorities too: a structured or
  // non-matching windowStarted is corrupt state and starts fresh (#5429).
  if (!raw || typeof raw.windowStarted !== 'number' || raw.windowStarted !== windowStarted) return { windowStarted, count: 0 };
  return { windowStarted, count: finiteInt(raw.count) };
}

// clock-ok: rate-limit quota window clock
export function normalizeQuotaState(raw, now = Date.now(), config = AI_QUOTA) {
  const t = finiteInt(now);
  const windowMs = finiteInt(config.windowMs, AI_QUOTA.windowMs) || AI_QUOTA.windowMs;
  const leaseMs = finiteInt(config.leaseMs, AI_QUOTA.leaseMs) || AI_QUOTA.leaseMs;
  let windowStarted = finiteInt(raw?.windowStarted, t);
  let count = finiteInt(raw?.count);
  let sessions = {};
  if (raw?.sessions && typeof raw.sessions === 'object') {
    for (const [sessionId, session] of Object.entries(raw.sessions)) {
      if (!sessionId) continue;
      // Session windows are numeric authorities as well: structured or
      // non-matching windowStarted values are corrupt state and start fresh
      // instead of laundering into the canonical state (#5429).
      if (typeof session?.windowStarted !== 'number' || session.windowStarted !== windowStarted) {
        setOwn(sessions, sessionId, { windowStarted, count: 0 });
        continue;
      }
      setOwn(sessions, sessionId, { windowStarted, count: finiteInt(session.count) });
    }
  }
  const hadPriorWindow = raw?.windowStarted != null;
  const isRollback = hadPriorWindow && t < windowStarted;
  if (t - windowStarted >= windowMs) {
    windowStarted = t;
    count = 0;
    sessions = {};
  } else if (isRollback) {
    // Clock rollback: keep the prior window/counters so a backward correction
    // alone never re-grants rate budget.
  } else if (!hadPriorWindow) {
    windowStarted = t;
  }

  // Use the persisted window as the rollback anchor and cap survivor leases
  // against the current clock when t + leaseMs still exceeds the anchor. Under
  // a deep rollback (t + leaseMs <= windowStarted), cap against
  // effectiveNow + leaseMs so newly issued and active leases are not discarded.
  const effectiveNow = isRollback ? windowStarted : t;
  const expiryThreshold = effectiveNow;
  const expiryCap = t + leaseMs > expiryThreshold ? t + leaseMs : effectiveNow + leaseMs;
  const leases = {};
  if (raw?.leases && typeof raw.leases === 'object') {
    for (const [token, lease] of Object.entries(raw.leases)) {
      const expiresAt = finiteInt(lease?.expiresAt);
      if (!token || expiresAt <= expiryThreshold) continue;
      const capped = Math.min(expiresAt, expiryCap);
      if (capped <= expiryThreshold) continue;
      setOwn(leases, token, {
        sessionId: normalizeQuotaSessionId(lease?.sessionId),
        expiresAt: capped,
      });
    }
  }
  return { windowStarted, count, sessions, leases };
}

function activeForSession(leases, sessionId) {
  let n = 0;
  for (const lease of Object.values(leases || {})) if (lease.sessionId === sessionId) n++;
  return n;
}

function firstLeaseExpiry(leases, sessionId = null) {
  let min = null;
  for (const lease of Object.values(leases || {})) {
    if (sessionId != null && lease.sessionId !== sessionId) continue;
    if (min == null || lease.expiresAt < min) min = lease.expiresAt;
  }
  return min;
}

export function acquireQuotaState(raw, request = {}, config = AI_QUOTA) {
  // clock-ok: rate-limit quota window clock
  const now = finiteInt(request.now, Date.now());
  const state = normalizeQuotaState(raw, now, config);
  const sessionId = normalizeQuotaSessionId(request.sessionId);
  const session = normalizedSession(state.sessions[sessionId], state.windowStarted);
  const windowMs = finiteInt(config.windowMs, AI_QUOTA.windowMs) || AI_QUOTA.windowMs;
  const ipRateLimit = finiteInt(config.ipRateLimit, AI_QUOTA.ipRateLimit);
  const sessionRateLimit = finiteInt(config.sessionRateLimit, AI_QUOTA.sessionRateLimit);
  const ipConcurrencyLimit = finiteInt(config.ipConcurrencyLimit, AI_QUOTA.ipConcurrencyLimit);
  const sessionConcurrencyLimit = finiteInt(config.sessionConcurrencyLimit, AI_QUOTA.sessionConcurrencyLimit);
  const leaseMs = finiteInt(config.leaseMs, AI_QUOTA.leaseMs) || AI_QUOTA.leaseMs;
  const active = Object.keys(state.leases).length;
  const sessionActive = activeForSession(state.leases, sessionId);
  // A rollback uses the persisted window as the effective quota clock.
  const effectiveNow = state.windowStarted > now ? state.windowStarted : now;

  if (state.count >= ipRateLimit || session.count >= sessionRateLimit) {
    const retryAfterMs = Math.max(1, state.windowStarted + windowMs - effectiveNow);
    return { state, result: { allowed: false, reason: 'rate', retryAfterMs, active, sessionActive } };
  }
  if (active >= ipConcurrencyLimit || sessionActive >= sessionConcurrencyLimit) {
    const expiry = active >= ipConcurrencyLimit
      ? firstLeaseExpiry(state.leases)
      : firstLeaseExpiry(state.leases, sessionId);
    return {
      state,
      result: {
        allowed: false,
        reason: 'concurrency',
        retryAfterMs: Math.max(1, (expiry ?? (effectiveNow + leaseMs)) - effectiveNow),
        active,
        sessionActive,
      },
    };
  }

  const token = typeof request.token === 'string' ? request.token.trim() : '';
  if (!token) throw new TypeError('quota acquisition requires a lease token');
  const existingLease = hasOwn(state.leases, token) ? state.leases[token] : null;
  if (existingLease) {
    return {
      state,
      result: {
        allowed: false,
        reason: 'concurrency',
        retryAfterMs: Math.max(1, existingLease.expiresAt - effectiveNow),
        active,
        sessionActive,
      },
    };
  }
  state.count++;
  session.count++;
  setOwn(state.sessions, sessionId, session);
  const leaseExpiresAt = now + leaseMs > effectiveNow ? now + leaseMs : effectiveNow + leaseMs;
  setOwn(state.leases, token, { sessionId, expiresAt: leaseExpiresAt });
  return {
    state,
    result: {
      allowed: true,
      token,
      retryAfterMs: 0,
      remaining: Math.max(0, ipRateLimit - state.count),
      active: active + 1,
      sessionActive: sessionActive + 1,
    },
  };
}

// clock-ok: rate-limit quota window clock
export function releaseQuotaState(raw, token, now = Date.now(), config = AI_QUOTA) {
  const state = normalizeQuotaState(raw, now, config);
  const key = typeof token === 'string' ? token.trim() : '';
  const released = !!(key && hasOwn(state.leases, key));
  if (released) delete state.leases[key];
  return { state, released };
}
