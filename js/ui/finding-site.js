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
      const list = Number(site.stores) > 0 ? writes : others, store = toAddress(site.firstStore) ?? toAddress(site.storeCall);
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

/**
 * The instruction a function finding was recognised by, inside that function.
 * REG-ANSWER-PATCH-SITE (tests/answer-patch-site.test.mjs): the HP answer of
 * battlecats, 0x1002215B4, was chosen for its write at 0x1002215B8, but only
 * read-modify-write evidence was used here, so it opened at the function start.
 */
function functionSites(top, start) {
  const out = [];
  const form = listOf(top?.evidence).filter((entry) => entry?.code === 'fn-value-form');
  const key = listOf(top?.evidence).filter((entry) => entry?.code === 'fn-state-key' && entry.detail?.writes && !entry.detail.serializer);
  for (const entry of [...form.filter((item) => item.detail?.answers), ...form, ...key]) {
    const at = toAddress(entry.detail?.site);
    if (at != null) out.push({ address: at, functionStart: start });
  }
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

/** The reasons of a ranked candidate, under the codes the evidence of an answer uses. */
function reasonEvidence(candidate) {
  return listOf(candidate?.reasons).map((reason) => ({ code: `fn-${reason?.code}`, detail: reason?.detail }));
}

/**
 * The instruction the answer screen offers to edit: what the reasons of the
 * answer name, else the start of the function. `argument` is the register that
 * carries the value when that instruction is a call.
 * @param {any} top @param {bigint | null} start function the answer opens
 * @param {{ ownerStart?: (address: bigint) => (bigint | null) }} [options]
 * @returns {{ address: bigint, argument: number, recorded: boolean } | null}
 */
export function answerInstruction(top, start, { ownerStart = () => null } = {}) {
  if (start == null) return null;
  const place = listOf(top?.sites).find((site) => toAddress(site?.addr) === start);
  // A ranked candidate shown as the answer names its place in `reasons`.
  const named = { evidence: [...listOf(top?.evidence), ...reasonEvidence(top)] };
  const recorded = [
    toAddress(place?.firstStore), toAddress(place?.storeCall),
    ...(place ? [] : functionSites(named, start).map((site) => site.address)),
  ].find((address) => address != null && (place != null || ownerStart(address) === start));
  const masked = listOf(top?.evidence).concat(listOf(top?.reasons)).find((entry) => entry?.detail?.masked)?.detail.masked;
  const argument = Number.isInteger(masked?.parameter) && masked.parameter >= 0 && masked.parameter < 8 ? masked.parameter : 1;
  return { address: recorded ?? start, argument, recorded: recorded != null };
}

/**
 * The instruction named by the reasons of a listed candidate, or null.
 * REG-CANDIDATE-SITE (tests/answer-patch-site.test.mjs): the first row of the
 * coin answer opened sub_1001A5384 at line 1; the write is at line 255.
 * @param {any} candidate
 * @param {{ ownerStart?: (address: bigint) => (bigint | null) }} [options]
 * @returns {bigint | null}
 */
export function candidateInstruction(candidate, { ownerStart = () => null } = {}) {
  const start = toAddress(candidate?.addr);
  if (start == null) return null;
  return functionSites({ evidence: reasonEvidence(candidate) }, start).map((site) => site.address)
    .find((address) => address !== start && ownerStart(address) === start) ?? null;
}
