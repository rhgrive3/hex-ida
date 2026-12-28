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
const WINDOW_BYTES = 16384;
const MAX_WINDOWS = 256;

/**
 * @param {{
 *   read: (address: bigint, length: number) => Promise<Uint8Array | null>,
 *   resolveMany: (request: { addresses: BigUint64Array, raws: BigUint64Array }) =>
 *     Promise<{ resolved: Uint8Array, targets: BigUint64Array } | null>,
 *   resolveOne: (raw: bigint, context: any) => Promise<any>,
 *   boundsOf?: (address: bigint) => { start: bigint, end: bigint } | null,
 *   pointerBytes?: number,
 * }} io
 */
export function createPointerWindowResolver({ read, resolveMany, resolveOne, boundsOf = () => null, pointerBytes = 8 }) {
  /** @type {Map<bigint, Promise<Map<bigint, { raw: bigint, target: bigint | null }> | null>>} */
  const windows = new Map();

  async function load(base, length) {
    const bytes = await read(base, length).catch(error => {
      // Only a cancelled read ends the build. An unreadable
      // block says nothing about the single word.
      if (error?.name === 'AbortError' || error?.reason === 'aborted' || error?.reason === 'budget-exhausted') throw error;
      return null;
    });
    if (!bytes || bytes.length < pointerBytes) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const addresses = [], raws = [];
    for (let at = 0; at + pointerBytes <= bytes.length; at += pointerBytes) {
      const raw = pointerBytes === 4 ? BigInt(view.getUint32(at, true)) : view.getBigUint64(at, true);
      addresses.push(base + BigInt(at));
      raws.push(raw);
    }
    const reply = await resolveMany({ addresses:BigUint64Array.from(addresses), raws:BigUint64Array.from(raws) });
    if (!reply || reply.resolved?.length !== raws.length || reply.targets?.length !== raws.length) return null;
    return new Map(addresses.map((address, i) =>
      [address, { raw:raws[i], target:reply.resolved[i] ? reply.targets[i] : null }]));
  }

  return async function resolve(rawValue, context = {}) {
    const { address } = context;
    if (typeof rawValue !== 'bigint' || typeof address !== 'bigint' || address % BigInt(pointerBytes)) {
      return resolveOne(rawValue, context);
    }
    // A section can start or end inside the block. Never read across its edge:
    // the bytes there belong to nothing this address is part of.
    const section = boundsOf(address);
    let base = address - address % BigInt(WINDOW_BYTES), end = base + BigInt(WINDOW_BYTES);
    if (section) {
      if (section.start > base) base = section.start;
      if (section.end < end) end = section.end;
      if (base % BigInt(pointerBytes)) return resolveOne(rawValue, context);
    }
    let pending = windows.get(base);
    if (!pending) {
      pending = load(base, Number(end - base));
      windows.set(base, pending);
      if (windows.size > MAX_WINDOWS) windows.delete(windows.keys().next().value);
    }
    const row = (await pending)?.get(address);
    // Patched or relocated input: answer for the word the caller really read.
    return row && row.raw === rawValue ? row.target : resolveOne(rawValue, context);
  };
}
