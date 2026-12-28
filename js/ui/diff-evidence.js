// @ts-check
/**
 * @typedef {object} RangeFingerprint
 * @property {string} [name]
 * @property {string} [architecture]
 * @property {bigint | string | number} [address]
 * @property {number} [size]
 * @property {string} [schema]
 * @property {number} [version]
 * @property {string} [evidenceProfile]
 * @property {string} [evidenceCompleteness]
 * @property {string} [exactBytesHash]
 */
// REG-DIFF-RANGE-EVIDENCE: a UI-only observation for the existing unique
// name grouping. Never promote an unresolved record to a matched function.
/** @param {{changeType?: string, before?: RangeFingerprint | null, after?: RangeFingerprint | null} | null | undefined} record */
export function observedRangeBytesDiffer(record) {
  if (record?.changeType !== 'unresolved') return false;
  const { before, after } = record;
  if (!before || !after || !before.name || before.name !== after.name ||
      !before.architecture || before.architecture === 'unknown' || before.architecture !== after.architecture ||
      typeof before.address !== 'bigint' || before.address < 0n || before.address !== after.address ||
      !Number.isSafeInteger(before.size) || before.size <= 0 || before.size !== after.size) return false;
  // The symmetric producer fingerprints the complete raw range, or marks a
  // missing/short read partial. Unequal raw hashes rule out byte equality;
  // equal hashes alone are not proof in the other direction.
  /** @param {RangeFingerprint} side */
  const exact = (side) => side.schema === 'hex.function-fingerprint' &&
    Number.isSafeInteger(side.version) && side.version > 0 &&
    side.evidenceProfile === `canonical-code-evidence/v${side.version}` &&
    side.evidenceCompleteness === 'complete' &&
    typeof side.exactBytesHash === 'string' && /^[0-9a-f]{16}$/.test(side.exactBytesHash);
  return exact(before) && exact(after) && before.version === after.version &&
    before.exactBytesHash !== after.exactBytesHash;
}
