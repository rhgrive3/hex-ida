/* Behavioural value-shape aggregation for stripped binaries. */
export const SHAPE = { DECREASE: 1, INCREASE: 2, CLAMP: 4, CROSS: 8, SCALED: 16 };
export const AMOUNT = { NONE: 0, FIELD: 1, IMM: 2, CALL: 3 };

const CONTAINER_SPAN = 0x20;
const BIG_OBJECT = 0x80;
const BIG_RATIO = 0.25;
const ROLE_MARGIN = 1.25;
const EMPTY_ENTRIES = Object.freeze([]);
const FOLDED_INDEX_CACHE = new WeakMap();

function boundedLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function identityArray(scan, amount = false) {
  if (!scan) return null;
  return amount
    ? (scan.amtBaseIdentity || scan.amtBaseFamily || scan.amountBaseIdentity || null)
    : (scan.baseIdentity || scan.baseFamily || scan.objectIdentity || null);
}
function identityAt(values, index) {
  if (!values || index >= values.length) return null;
  const value = values[index];
  if (typeof value === 'string') return value === '' ? null : value;
  if (typeof value !== 'bigint' || value === 0xffffffffn) return null;
  return value.toString();
}
function keyOf(identity, offset, _site, role = 'target') {
  /*
   * Proven identities are always isolated by object family + displacement.
   * Legacy scans may not carry object identity at all. In that case retaining
   * displacement aggregation preserves useful recall, but every resulting
   * score is explicitly multiplied by provenancePenalty() (0.25) and evidence
   * carries `loc-object-identity-unknown`. This satisfies the fail-safe rule:
   * unknown identity can suggest a value, but cannot look as strong as a
   * provenance-separated observation.
   */
  return identity != null ? `${role}:${identity}:${offset}` : `${role}:unknown:${offset}`;
}
function newEntry(offset, size, identity, key) {
  return {
    key, offset, size, identity, identityKnown: identity != null,
    decreases: 0, increases: 0, clamped: 0, crossObject: 0, scaled: 0,
    decreaseCrossObject: 0, decreaseAmountFromCall: 0,
    amountFrom: new Map(), amountFromCall: 0, amountFromImm: 0, sites: [],
    usedAsAmount: 0, usedAgainst: new Map(), usedScaled: 0, usedCross: 0,
    objectSpan: 0, events: 0, inBigObject: 0,
  };
}

function peerEntry(folded, e) {
  if (!folded || !e || typeof folded.get !== 'function' || typeof e.key !== 'string') return null;
  const otherRole = e.key.startsWith('target:') ? 'amount' : (e.key.startsWith('amount:') ? 'target' : null);
  if (!otherRole) return null;
  return folded.get(keyOf(e.identity, e.offset, null, otherRole)) || null;
}

function decreaseCrossCount(e) {
  return typeof e?.decreaseCrossObject === 'number' ? e.decreaseCrossObject : (e?.crossObject || 0);
}
function decreaseCallCount(e) {
  return typeof e?.decreaseAmountFromCall === 'number' ? e.decreaseAmountFromCall : (e?.amountFromCall || 0);
}
function isPrimaryResourceDrain(e) {
  return decreaseCrossCount(e) > 0 || decreaseCallCount(e) > 0;
}
function isPureClampedDrain(e) {
  return (e?.clamped || 0) > 0 && (e?.decreases || 0) >= 2 && (e?.increases || 0) === 0;
}

function getShapeIndex(folded) {
  if (!(folded instanceof Map)) return null;
  const cacheable = Object.isFrozen(folded);
  let idx = cacheable ? FOLDED_INDEX_CACHE.get(folded) : null;
  if (idx && idx.size === folded.size) return idx;
  const byOffset = new Map();
  let byNumericOffset = null;
  for (const e of folded.values()) {
    if (!e) continue;
    let list = byOffset.get(e.offset);
    if (!list) {
      list = [];
      byOffset.set(e.offset, list);
    }
    list.push(e);
    if (typeof e.offset !== 'number') {
      if (!byNumericOffset) {
        byNumericOffset = new Map();
        for (const [off, arr] of byOffset.entries()) {
          const num = Number(off);
          if (!Number.isFinite(num)) continue;
          let existing = byNumericOffset.get(num);
          if (!existing) {
            existing = arr.slice();
            byNumericOffset.set(num, existing);
          } else {
            for (const item of arr) {
              if (!existing.includes(item)) existing.push(item);
            }
          }
        }
      } else {
        const num = Number(e.offset);
        if (Number.isFinite(num)) {
          let existing = byNumericOffset.get(num);
          if (!existing) { existing = []; byNumericOffset.set(num, existing); }
          existing.push(e);
        }
      }
    } else if (byNumericOffset) {
      let existing = byNumericOffset.get(e.offset);
      if (!existing) { existing = []; byNumericOffset.set(e.offset, existing); }
      existing.push(e);
    }
  }
  idx = {
    size: folded.size,
    byOffset,
    byNumericOffset,
    allResources: null,
    resources24: null,
    resourceKeys24: null,
    hasPrimaryDrain24: null,
    byGoalCache: new Map(),
  };
  if (cacheable) FOLDED_INDEX_CACHE.set(folded, idx);
  return idx;
}

/**
 * Record one add-and-write-back site in a field's bounded increase sample.
 * Sets `increaseSitesCapped` once a distinct site no longer fits.
 */
export function addIncreaseSite(entry, site) {
  const sites = entry.increaseSites ?? (entry.increaseSites = []);
  if (sites.some((sample) => sample.addr === site.addr)) return;
  if (sites.length < 8) sites.push(site);
  else entry.increaseSitesCapped = true;
}

/**
 * Aggregate by object-provenance + displacement when provenance is available.
 * Unknown-provenance scans retain low-confidence displacement aggregation for
 * backward compatibility, never full-strength cross-object evidence.
 * Returned Map carries `complete`/`capped` metadata from the worker scan.
 */
export function foldShapes(scan) {
  const out = new Map();
  const unsupported = scan?.unsupported === true;
  const isCapped = !!scan?.capped;
  const isExplicitlyIncomplete = scan?.complete === false || scan?.completeness?.complete === false;
  Object.defineProperties(out, {
    complete: { value: !scan?.capped && !unsupported && !isExplicitlyIncomplete, enumerable: false, configurable: true },
    capped: { value: !!scan?.capped, enumerable: false, configurable: true },
    unsupported: { value: unsupported, enumerable: false, configurable: true },
    incompleteReason: { value: scan?.incompleteReason || (unsupported ? 'unsupported-architecture' : (isCapped ? 'capped' : null)), enumerable: false, configurable: true },
  });
  if (!scan || !scan.count || unsupported) return out;
  const { disp, size, flags, amtKind, amtDisp, addr } = scan;
  const span = scan.span || null;
  const bases = identityArray(scan, false);
  const amountBases = identityArray(scan, true);

  for (let i = 0; i < scan.count; i++) {
    const d = disp[i];
    const identity = identityAt(bases, i);
    const key = keyOf(identity, d, addr[i], 'target');
    let e = out.get(key);
    if (!e) { e = newEntry(d, size[i], identity, key); out.set(key, e); }
    e.events++;
    if (span) {
      if (span[i] > e.objectSpan) e.objectSpan = span[i];
      if (span[i] >= BIG_OBJECT) e.inBigObject++;
    }
    const f = flags[i];
    const isDecrease = !!(f & SHAPE.DECREASE);
    if (isDecrease) e.decreases++;
    if (f & SHAPE.INCREASE) e.increases++;
    if (f & SHAPE.CLAMP) e.clamped++;
    if (f & SHAPE.CROSS) {
      e.crossObject++;
      if (isDecrease) e.decreaseCrossObject++;
    }
    if (f & SHAPE.SCALED) e.scaled++;
    if (e.sites.length < 8) e.sites.push({ addr: addr[i], flags: f });
    // An early run of decrements must not consume the entire sample for
    // increase-specific lookups. Allocate the second sample only on demand.
    if ((f & SHAPE.INCREASE) && !(f & SHAPE.CROSS)) {
      addIncreaseSite(e, { addr:addr[i] });
    }
    if (amtKind[i] === AMOUNT.FIELD) {
      const a = amtDisp[i];
      const amountIdentity = identityAt(amountBases, i);
      const sourceKey = amountIdentity != null ? `${amountIdentity}:${a}` : `unknown:${a}`;
      e.amountFrom.set(sourceKey, (e.amountFrom.get(sourceKey) || 0) + 1);
    } else if (amtKind[i] === AMOUNT.CALL) {
      e.amountFromCall++;
      if (isDecrease) e.decreaseAmountFromCall++;
    } else if (amtKind[i] === AMOUNT.IMM) e.amountFromImm++;
  }

  const amtSize = scan.amtSize || null;
  const amtSpan = scan.amtSpan || null;
  for (let i = 0; i < scan.count; i++) {
    if (amtKind[i] !== AMOUNT.FIELD || !(flags[i] & SHAPE.DECREASE)) continue;
    const a = amtDisp[i];
    const identity = identityAt(amountBases, i);
    const key = keyOf(identity, a, addr[i], 'amount');
    let src = out.get(key);
    if (!src) { src = newEntry(a, 0, identity, key); out.set(key, src); }
    if (!src.size && amtSize && amtSize[i]) src.size = amtSize[i];
    const sp = amtSpan ? amtSpan[i] : (span ? span[i] : 0);
    if (sp > src.objectSpan) src.objectSpan = sp;
    src.events++;
    if (sp >= BIG_OBJECT) src.inBigObject++;
    src.usedAsAmount++;
    if (src.sites.length < 8) src.sites.push({ addr: addr[i], flags: flags[i] });
    const targetIdentity = identityAt(bases, i);
    const againstKey = locKey(targetIdentity, disp[i]);
    src.usedAgainst.set(againstKey, (src.usedAgainst.get(againstKey) || 0) + 1);
    if (flags[i] & SHAPE.SCALED) src.usedScaled++;
    if (flags[i] & SHAPE.CROSS) src.usedCross++;
  }
  return out;
}

function looksLikeContainerHead(e) {
  if (e.offset >= CONTAINER_SPAN) return false;
  return (e.inBigObject || 0) / (e.events || 1) < BIG_RATIO;
}
function plausibleStatSize(e) { return !e.size || e.size === 4 || e.size === 2; }
function provenancePenalty(e) { return e.identityKnown ? 1 : 0.25; }
function locKey(identity, offset) { return identity != null ? `${identity}:${offset}` : `unknown:${offset}`; }

function resourceScore(e) {
  if (!e.decreases || looksLikeContainerHead(e) || !plausibleStatSize(e)) return 0;
  let s = Math.min(1, e.decreases / 6) * 0.4;
  if (e.increases) s += Math.min(1, e.increases / 4) * 0.25;
  if (e.clamped) s += Math.min(1, e.clamped / Math.max(1, e.decreases)) * 0.2;
  if (e.crossObject) s += Math.min(1, e.crossObject / 3) * 0.15;
  if ((e.inBigObject || 0) / (e.events || 1) >= 0.5) s = Math.min(1, s + 0.1);
  return Math.min(1, s) * provenancePenalty(e);
}

function damageSourceScore(e, resourceKeys, peer = null) {
  if (!e.usedAsAmount || looksLikeContainerHead(e) || !plausibleStatSize(e)) return 0;
  let s = Math.min(1, e.usedAsAmount / 4) * 0.45;
  if (e.usedCross) s += Math.min(1, e.usedCross / 3) * 0.25;
  if (e.usedScaled) s += Math.min(1, e.usedScaled / 3) * 0.15;
  let againstResource = 0;
  for (const [key, n] of e.usedAgainst) {
    if (resourceKeys.has(key)) { againstResource += n; continue; }
    if (key.startsWith('unknown:') && resourceKeys.has(key.slice('unknown:'.length))) againstResource += n;
  }
  if (againstResource) s += Math.min(1, againstResource / 3) * 0.25;
  const selfChanges = (e.decreases || 0) + (e.increases || 0)
    + (peer ? ((peer.decreases || 0) + (peer.increases || 0)) : 0);
  if (selfChanges > e.usedAsAmount) s *= 0.3;
  return Math.min(1, s) * provenancePenalty(e);
}

function assignRoles(folded) {
  if (folded.__roles) return folded.__roles;
  const roles = new Map();
  const draft = new Set();
  for (const e of folded.values()) if (resourceScore(e) > 0) { draft.add(locKey(e.identity, e.offset)); if (e.identity == null) draft.add(String(e.offset)); }
  for (const e of folded.values()) {
    const peer = peerEntry(folded, e);
    const res = Math.max(resourceScore(e), peer ? resourceScore(peer) : 0);
    const dmg = Math.max(damageSourceScore(e, draft, peer), peer ? damageSourceScore(peer, draft, e) : 0);
    let role = null;
    if (res > 0 || dmg > 0) {
      if (res >= dmg * ROLE_MARGIN) role = 'resource';
      else if (dmg >= res * ROLE_MARGIN) role = 'damage-source';
      else role = 'ambiguous';
    }
    roles.set(e.key, { role, resource: res, damage: dmg });
  }
  try { Object.defineProperty(folded, '__roles', { value: roles, enumerable: false }); } catch { /* frozen */ }
  return roles;
}

function entriesAt(folded, offset) {
  const idx = getShapeIndex(folded);
  if (idx) return idx.byOffset.get(offset) || EMPTY_ENTRIES;
  const out = [];
  for (const e of folded?.values?.() || []) if (e.offset === offset) out.push(e);
  return out;
}

export function entriesAtOffset(folded, offset) {
  if (!folded || typeof folded.values !== 'function' || offset == null) return [];
  const wanted = Number(offset);
  if (!Number.isFinite(wanted)) return [];
  const idx = getShapeIndex(folded);
  if (idx) {
    const found = idx.byNumericOffset ? idx.byNumericOffset.get(wanted) : idx.byOffset.get(wanted);
    return found ? found.slice() : [];
  }
  const out = [];
  for (const e of folded.values()) {
    if (e && Number(e.offset) === wanted) out.push(e);
  }
  return out;
}

function bestAt(folded, offset) {
  const entries = entriesAt(folded, offset);
  if (!entries.length) return null;
  let best = entries[0];
  let bestEvents = best.events || 0;
  for (let i = 1; i < entries.length; i++) {
    const ev = entries[i].events || 0;
    if (ev > bestEvents) {
      best = entries[i];
      bestEvents = ev;
    }
  }
  return best;
}

function getAllResources(folded, idx) {
  if (idx && idx.allResources) return idx.allResources;
  const roles = assignRoles(folded), out = [];
  for (const e of folded.values()) {
    const r = roles.get(e.key);
    if (r?.role === 'resource' && resourceScore(e) > 0) out.push(Object.assign({}, e, { score: r.resource, role: 'resource', roles: r, complete: folded.complete !== false }));
  }
  out.sort((a, b) => b.score - a.score || (b.decreases + b.increases) - (a.decreases + a.increases));
  if (idx) idx.allResources = out;
  return out;
}

function getResources24(folded, idx) {
  if (idx && idx.resources24) return idx.resources24;
  const res = getAllResources(folded, idx).slice(0, 24);
  if (idx) idx.resources24 = res;
  return res;
}

function getResourceKeys24(folded, idx) {
  if (idx && idx.resourceKeys24) return idx.resourceKeys24;
  const res = getResources24(folded, idx);
  const resourceKeys = new Set();
  for (const r of res) {
    resourceKeys.add(locKey(r.identity, r.offset));
    if (r.identity == null) resourceKeys.add(String(r.offset));
  }
  if (idx) idx.resourceKeys24 = resourceKeys;
  return resourceKeys;
}

function getHasPrimaryDrain24(folded, idx) {
  if (idx && idx.hasPrimaryDrain24 !== null) return idx.hasPrimaryDrain24;
  const hasPrimary = getResources24(folded, idx).some(isPrimaryResourceDrain);
  if (idx) idx.hasPrimaryDrain24 = hasPrimary;
  return hasPrimary;
}

export function roleOf(folded, offset) {
  if (!folded?.size) return null;
  const entries = entriesAt(folded, offset);
  if (!entries.length) return null;
  const roles = assignRoles(folded);
  const values = entries.map((e) => roles.get(e.key)).filter(Boolean);
  if (!values.length) return null;
  if (values.length === 1) return values[0];
  const nonNullNames = new Set(values.map((r) => r.role).filter((r) => r != null));
  if (nonNullNames.size > 1 || nonNullNames.has('ambiguous')) {
    return {
      role: 'ambiguous',
      resource: Math.max(...values.map((r) => r.resource)),
      damage: Math.max(...values.map((r) => r.damage)),
      multipleObjects: true,
    };
  }
  return values.sort((a, b) => (b.role != null ? 1 : 0) - (a.role != null ? 1 : 0) || Math.max(b.resource, b.damage) - Math.max(a.resource, a.damage))[0];
}

export function resources(folded, limit = 12) {
  const safeLimit = boundedLimit(limit, 12);
  const idx = getShapeIndex(folded);
  return getAllResources(folded, idx).slice(0, safeLimit);
}

export function damageSources(folded, res, limit = 12) {
  const safeLimit = boundedLimit(limit, 12);
  const resourceKeys = new Set();
  for (const r of res || []) { resourceKeys.add(locKey(r.identity, r.offset)); if (r.identity == null) resourceKeys.add(String(r.offset)); }
  const roles = assignRoles(folded), out = [];
  for (const e of folded.values()) {
    const r = roles.get(e.key);
    if (r?.role !== 'damage-source') continue;
    const score = damageSourceScore(e, resourceKeys, peerEntry(folded, e));
    if (score > 0) out.push(Object.assign({}, e, { score, role: 'damage-source', roles: r, complete: folded.complete !== false }));
  }
  out.sort((a, b) => b.score - a.score || b.usedAsAmount - a.usedAsAmount);
  return out.slice(0, safeLimit);
}

// The same groups as `goalMasks` in analysis/auto-shapes-wasm.js.
const DRAINED_GOALS = new Set(['hp', 'stamina', 'mp', 'ammo', 'lives']);
const OWNED_GOALS = new Set(['money', 'score', 'item', 'level', 'resource']);

export function evidenceFor(folded, offset, goalId) {
  if (!folded?.size) return null;
  const e = bestAt(folded, offset);
  if (!e) return null;
  const peer = peerEntry(folded, e);
  const codes = [];
  if (folded.capped) codes.push({ code: 'loc-scan-capped', strength: 1, detail: { offset, complete: false } });
  if (!e.identityKnown) codes.push({ code: 'loc-object-identity-unknown', strength: 1, detail: { offset } });
  if (looksLikeContainerHead(e)) {
    codes.push({ code: 'loc-container-head', strength: 1, detail: { offset, events: e.events, objectSpan: e.objectSpan } });
    return { codes, shape: e, complete: folded.complete !== false };
  }
  const idx = getShapeIndex(folded);
  const offsetRole = roleOf(folded, offset);
  if (offsetRole?.role === 'ambiguous') {
    codes.push({
      code: 'loc-role-conflict',
      strength: 1,
      detail: {
        offset,
        resource: offsetRole.resource,
        damage: offsetRole.damage,
        ...(offsetRole.multipleObjects ? { multipleObjects: true } : {}),
      },
    });
    return { codes, shape: e, complete: folded.complete !== false };
  }
  const role = assignRoles(folded).get(e.key) || { role: null };
  if (goalId === 'attack' || goalId === 'damage') {
    const resourceKeys = getResourceKeys24(folded, idx);
    const dmgEntry = e.usedAsAmount > 0 ? e : (peer && peer.usedAsAmount > 0 ? peer : e);
    const dmgPeer = peerEntry(folded, dmgEntry);
    const s = role.role === 'damage-source' ? damageSourceScore(dmgEntry, resourceKeys, dmgPeer) : 0;
    if (s > 0) codes.push({ code: 'loc-damage-source', strength: s, detail: { offset, usedAsAmount: dmgEntry.usedAsAmount, crossObject: dmgEntry.usedCross, scaled: dmgEntry.usedScaled, against: Array.from(dmgEntry.usedAgainst.keys()).slice(0, 3), identityKnown: dmgEntry.identityKnown } });
  } else if (DRAINED_GOALS.has(goalId)) {
    const resEntry = e.decreases > 0 ? e : (peer && peer.decreases > 0 ? peer : e);
    const decCross = decreaseCrossCount(resEntry);
    const hasPrimary = getHasPrimaryDrain24(folded, idx);
    const matchesDrain = isPrimaryResourceDrain(resEntry) || (!hasPrimary && isPureClampedDrain(resEntry));
    if (role.role === 'resource' && matchesDrain) {
      codes.push({ code: 'loc-resource-drain', strength: resourceScore(resEntry), detail: { offset, decreases: resEntry.decreases, increases: resEntry.increases, clamped: resEntry.clamped, crossObject: decCross, identityKnown: resEntry.identityKnown } });
    }
  } else if (goalId === 'cooldown') {
    const resEntry = e.decreases > 0 ? e : (peer && peer.decreases > 0 ? peer : e);
    if (role.role === 'resource' && (resEntry.clamped || 0) > 0 && (resEntry.decreases || 0) > 0) {
      codes.push({ code: 'loc-self-resource', strength: resourceScore(resEntry), detail: { offset, decreases: resEntry.decreases, increases: resEntry.increases, clamped: resEntry.clamped, identityKnown: resEntry.identityKnown } });
    }
  } else if (OWNED_GOALS.has(goalId)) {
    const resEntry = e.decreases > 0 ? e : (peer && peer.decreases > 0 ? peer : e);
    if (role.role === 'resource' && resEntry.crossObject === 0) codes.push({ code: 'loc-self-resource', strength: resourceScore(resEntry), detail: { offset, decreases: resEntry.decreases, increases: resEntry.increases, clamped: resEntry.clamped, identityKnown: resEntry.identityKnown } });
  }
  return { codes, shape: e, complete: folded.complete !== false };
}

export function byGoal(folded, goalId, limit = 8) {
  const safeLimit = boundedLimit(limit, 8);
  const idx = getShapeIndex(folded);
  if (idx && idx.byGoalCache.has(goalId)) {
    return idx.byGoalCache.get(goalId).slice(0, safeLimit);
  }
  const res = getResources24(folded, idx);
  let full;
  switch (goalId) {
    case 'attack': case 'damage': full = damageSources(folded, res, Number.MAX_SAFE_INTEGER); break;
    case 'hp': case 'stamina': case 'mp': case 'ammo': case 'lives': {
      const primary = res.filter(isPrimaryResourceDrain);
      full = primary.length ? primary : res.filter(isPureClampedDrain);
      break;
    }
    case 'cooldown': full = res.filter((e) => (e.clamped || 0) > 0 && (e.decreases || 0) > 0); break;
    case 'money': case 'score': full = res.filter((e) => e.crossObject === 0); break;
    case 'level': case 'item': case 'resource': full = res; break;
    default: full = EMPTY_ENTRIES; break;
  }
  if (idx) idx.byGoalCache.set(goalId, full);
  return full.slice(0, safeLimit);
}
