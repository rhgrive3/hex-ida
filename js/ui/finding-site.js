// @ts-check
/*
 * Where a finding's code is.
 *
 * REG-FINDING-TO-CODE (tests/ui/finding-to-code.test.mjs): a field finding
 * such as BattleManager._hp has no address of its own, so its detail page had
 * no way to the code, although the evidence that confirmed it names the exact
 * instruction (applyDamage: 0x1000004AC). Only sites recorded with the finding
 * itself count: another ranked function's address must not be borrowed
 * (T5-01, REG-RESULT-INVESTIGATION).
 */

function toAddress(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value.trim())) return BigInt(value.trim());
  return null;
}

const listOf = (value) => (Array.isArray(value) ? value : []);

function updateAddress(update) {
  return toAddress(update?.store?.address) ?? toAddress(update?.from?.address);
}

/** Recorded sites of a field or location, strongest first: an update, a write, any access. */
function memberSites(top) {
  const updates = [];
  const writes = [];
  const others = [];
  for (const site of listOf(top?.sites)) {
    const fn = toAddress(site?.addr);
    if (fn == null) continue;
    const at = listOf(site.rmw).map(updateAddress).find((a) => a != null);
    if (at != null) updates.push({ address: at, functionStart: fn });
    else {
      // The write when its owner is known, else the start of the function.
      const list = Number(site.stores) > 0 ? writes : others, store = toAddress(site.firstStore);
      if (store != null) list.push({ address: store, functionStart: fn });
      list.push({ address: fn, functionStart: fn });
    }
  }
  for (const entry of listOf(top?.evidence)) {
    if (!/^(?:rmw|access|guard|getter|setter)-verified$/.test(entry?.code || '')) continue;
    const fn = toAddress(entry.detail?.addr);
    if (fn == null) continue;
    const at = toAddress(entry.detail.address);
    if (at != null) updates.push({ address: at, functionStart: fn });
    else (entry.code === 'setter-verified' || Number(entry.detail.stores) > 0 ? writes : others).push({ address: fn, functionStart: fn });
  }
  for (const update of listOf(top?.updates)) {
    const at = updateAddress(update);
    if (at != null) updates.push({ address: at, functionStart: null });
  }
  return [...updates, ...writes, ...others];
}

/** The update a function finding was recognised by, inside that function. */
function functionSites(top, start) {
  const out = [];
  for (const entry of listOf(top?.evidence)) {
    if (!/^fn-field-rmw/.test(entry?.code || '')) continue;
    for (const field of listOf(entry.detail?.fields)) {
      const at = toAddress(field?.storeAddr) ?? toAddress(field?.loadAddr);
      if (at != null) out.push({ address: at, functionStart: start });
    }
  }
  return out;
}

/**
 * @param {any} claim canonical claim (`address`, `source`)
 * @param {{ ownerStart?: (address: bigint) => (bigint | null) }} [options]
 *   `ownerStart` returns the start of the function that contains an address.
 * @returns {{ address: bigint, functionStart: bigint } | null}
 */
export function findingCodeSite(claim, { ownerStart = () => null } = {}) {
  const top = claim?.source?.top;
  const start = toAddress(claim?.address);
  const member = top?.kind === 'field' || top?.kind === 'location';
  if (start != null && !member) {
    // A recorded address outside the function (stale or merged) is not its code.
    return functionSites(top, start).find((site) => ownerStart(site.address) === start)
      ?? { address: start, functionStart: start };
  }
  if (!member) return null;
  for (const site of memberSites(top)) {
    const owner = ownerStart(site.address);
    if (owner == null || (site.functionStart != null && owner !== site.functionStart)) continue;
    return { address: site.address, functionStart: owner };
  }
  return null;
}
