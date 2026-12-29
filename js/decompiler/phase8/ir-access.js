// @ts-check

export function originIdsOf(node) {
  const ids = node?.origin?.instructionIds;
  return Array.isArray(ids) ? ids : [];
}

export function listOf(collection) {
  if (collection == null) return [];
  if (Array.isArray(collection)) return [...collection];
  if (typeof collection[Symbol.iterator] === 'function') return [...collection];
  return [];
}

export function terminatorOf(block) {
  const insts = block?.insts ?? [];
  for (let index = insts.length - 1; index >= 0; index -= 1) {
    const op = insts[index]?.op;
    if (op === 'cbr' || op === 'br' || op === 'ret' || op === 'switch') return insts[index];
  }
  return null;
}

export function asAddress(value) {
  if (value == null) return null;
  try { return typeof value === 'bigint' ? value : BigInt(value); }
  catch { return null; }
}
