// @ts-check
/**
 * Resolve metadata pointers a window at a time.
 *
 * REG-POINTER-ROUND-TRIPS (tests/swift-pointer-window.test.mjs): witness tables
 * and indirect references are read one word after another, and each word was a
 * message of its own to the worker that holds the loader's fixup sites. Opening
 * a 44 MB Mach-O took 9,995 round trips. The worker now answers for all words
 * of the block that holds the requested one. Its answer depends only on the
 * image, the raw word and the storage address, so a neighbour's answer is the
 * one its own request would have given.
 */
import { recordFallback } from '../core/wasm-telemetry.js';

const WINDOW_BYTES = 16384;
const MAX_WINDOWS = 256;

/**
 * @param {{
 *   read: (address: bigint, length: number) => Promise<Uint8Array | null>,
 *   resolveMany: (request: { addresses: BigUint64Array, raws: BigUint64Array }) =>
 *     Promise<{ resolved: Uint8Array, targets: BigUint64Array, imports?: [number, string][], complete?: boolean, partial?: boolean, truncated?: boolean, stablePass?: boolean } | null>,
 *   resolveOne: (raw: bigint, context: any) => Promise<any>,
 *   importOne?: (raw: bigint, context: any) => Promise<string | null>,
 *   boundsOf?: (address: bigint) => { start: bigint, end: bigint } | null,
 *   pointerBytes?: number,
 * }} io
 */
export function createPointerWindowResolver({ read, resolveMany, resolveOne, importOne = async () => null, boundsOf = () => null, pointerBytes = 8 }) {
  /** @type {Map<bigint, ReturnType<typeof load>>} */
  const windows = new Map();

  // Only a cancellation ends the build. Any other failure says nothing about
  // the single word, so that word is asked for by itself.
  const unlessCancelled = error => {
    if (error?.name === 'AbortError' || error?.reason === 'aborted' || error?.reason === 'budget-exhausted') throw error;
    recordFallback('pointer-window:block_error', error);
    return null;
  };

  async function load(base, length) {
    const bytes = await read(base, length).catch(unlessCancelled);
    if (!bytes || bytes.length < pointerBytes) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const addresses = [], raws = [];
    for (let at = 0; at + pointerBytes <= bytes.length; at += pointerBytes) {
      const raw = pointerBytes === 4 ? BigInt(view.getUint32(at, true)) : view.getBigUint64(at, true);
      addresses.push(base + BigInt(at));
      raws.push(raw);
    }
    const reply = await resolveMany({ addresses:BigUint64Array.from(addresses), raws:BigUint64Array.from(raws) }).catch(unlessCancelled);
    if (!reply || reply.resolved?.length !== raws.length || reply.targets?.length !== raws.length) return null;
    const names = reply.imports ? new Map(reply.imports) : null;
    const complete = reply.complete !== false && !reply.partial && !reply.truncated;
    const rows = new Map();
    for (let i = 0; i < addresses.length; i++) {
      // REG-T3-WINDOW (tests/swift-pointer-window.test.mjs): a cut chain
      // gives no negative answer for an unresolved target or import.
      if (!complete && !reply.resolved[i] && !names?.has(i)) continue;
      rows.set(addresses[i], { raw:raws[i], target:reply.resolved[i] ? reply.targets[i] : null,
        name:names ? names.get(i) ?? null : undefined });
    }
    // REG-SWIFT-POINTER-PASS (tests/swift-pointer-window.test.mjs):
    // 0x1026ec000 can have 1,281 targets and 360 imports in a cut pass.
    // Only keep known words for the lifetime of this resolver. Missing
    // or changed words still take the single-word path on every request.
    return { rows, reusable:complete || reply.stablePass === true };
  }

  // The block's answer for this storage word, or null when it has none.
  /** @param {bigint} rawValue @param {{ address?: bigint }} context */
  async function rowFor(rawValue, { address }) {
    if (typeof rawValue !== 'bigint' || typeof address !== 'bigint' || address % BigInt(pointerBytes)) return null;
    // A section can start or end inside the block. Never read across its edge:
    // the bytes there belong to nothing this address is part of.
    const section = boundsOf(address);
    let base = address - address % BigInt(WINDOW_BYTES), end = base + BigInt(WINDOW_BYTES);
    if (section) {
      if (section.start > base) base = section.start;
      if (section.end < end) end = section.end;
      if (base % BigInt(pointerBytes)) return null;
    }
    let pending = windows.get(base);
    if (!pending) {
      pending = load(base, Number(end - base));
      windows.set(base, pending);
      const forget = () => { if (windows.get(base) === pending) windows.delete(base); };
      pending.then(result => { if (!result?.reusable) forget(); }, forget);
      if (windows.size > MAX_WINDOWS) windows.delete(windows.keys().next().value);
    }
    const row = (await pending)?.rows.get(address);
    // Patched or relocated input: answer for the word the caller really read.
    return row && row.raw === rawValue ? row : null;
  }

  return {
    /** @param {bigint} rawValue @param {any} context */
    async resolve(rawValue, context = {}) {
      const row = await rowFor(rawValue, context);
      return row ? row.target : resolveOne(rawValue, context);
    },
    /**
     * Name of the import the storage word is bound to, or null.
     * @param {bigint} rawValue @param {any} context
     */
    async importName(rawValue, context = {}) {
      const row = await rowFor(rawValue, context);
      return row && row.name !== undefined ? row.name : importOne(rawValue, context);
    },
  };
}
