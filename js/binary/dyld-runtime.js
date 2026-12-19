const MAX_U64 = (1n << 64n) - 1n;

function exactU64(value, label) {
  let out;
  if (typeof value === 'bigint') out = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(`${label} must be an exact integer`);
    out = BigInt(value);
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) {
      throw new TypeError(`${label} must be hexadecimal (0x...) or decimal`);
    }
    out = BigInt(text);
  } else {
    throw new TypeError(`${label} must be an exact integer`);
  }
  if (out < 0n || out > MAX_U64) throw new RangeError(`${label} is outside the 64-bit address range`);
  return out;
}

/**
 * Normalize a browser/API supplied dyld shared-cache runtime slide.
 * @param {any} value
 * @returns {bigint}
 */
export function normalizeDyldRuntimeSlide(value) {
  return exactU64(value, 'dyld runtime slide');
}

/** Normalize a runtime address copied from a crash log, debugger, or trace. */
export function normalizeDyldRuntimeAddress(value) {
  return exactU64(value, 'dyld runtime address');
}

/**
 * Translate one runtime address through an already slide-aware production
 * BinaryImage. The image's segment addresses are runtime addresses when it was
 * opened with `{ slide }`, so no duplicate dyld mapping rules live in the UI.
 */
export function mapDyldRuntimeAddress(image, value, slideValue = null) {
  if (!image || image.format !== 'dyld-shared-cache') throw new TypeError('dyld shared-cache BinaryImage required');
  const runtimeAddress = normalizeDyldRuntimeAddress(value);
  const metadata = image.metadata?.dyldSharedCache || {};
  const imageSlide = normalizeDyldRuntimeSlide(metadata.slide ?? 0n);
  const slide = normalizeDyldRuntimeSlide(slideValue ?? imageSlide);
  const unslidAddress = runtimeAddress >= slide ? runtimeAddress - slide : null;
  const lookupAddress = slide === imageSlide
    ? runtimeAddress
    : (unslidAddress != null && unslidAddress <= MAX_U64 - imageSlide ? unslidAddress + imageSlide : null);
  const segment = lookupAddress == null ? null : ((image.segments || []).find((entry) => {
    const start = BigInt(entry.address ?? 0n);
    const size = BigInt(entry.fileSize ?? entry.size ?? 0n);
    return size > 0n && lookupAddress >= start && lookupAddress < start + size;
  }) || null);
  if (!segment) return Object.freeze({ mapped:false, runtimeAddress, slide, reason:'runtime-address-unmapped' });

  const segmentAddress = BigInt(segment.address);
  const fileOffset = BigInt(segment.fileOffset ?? 0n) + (lookupAddress - segmentAddress);
  const slideDelta = slide - imageSlide;
  const shiftRebaseAddress = (baseAddr, preserveNull = false) => {
    const base = BigInt(baseAddr);
    if (preserveNull && base === 0n) return 0n;
    const shifted = base + slideDelta;
    if (shifted < 0n || shifted > MAX_U64) {
      throw new RangeError('dyld runtime rebase address is outside the 64-bit address range');
    }
    return shifted;
  };
  let rebase = null;
  for (const mapping of metadata.mappingWithSlide || []) {
    for (const record of mapping?.slideInfo?.rebases || []) {
      const isNullTarget = record.targetAddress === 0n;
      if (record.runtimeStorageAddress === lookupAddress) {
        const nextStorage = shiftRebaseAddress(record.runtimeStorageAddress, false);
        const nextTarget = isNullTarget ? 0n : shiftRebaseAddress(record.runtimeTargetAddress, false);
        rebase = { role:'storage', storageAddress:record.storageAddress, targetAddress:record.targetAddress,
          runtimeStorageAddress:nextStorage, runtimeTargetAddress:nextTarget,
          authenticated:record.authenticated === true };
        break;
      }
      if (!isNullTarget && record.runtimeTargetAddress === lookupAddress) {
        const nextStorage = shiftRebaseAddress(record.runtimeStorageAddress, false);
        const nextTarget = shiftRebaseAddress(record.runtimeTargetAddress, false);
        rebase = { role:'target', storageAddress:record.storageAddress, targetAddress:record.targetAddress,
          runtimeStorageAddress:nextStorage, runtimeTargetAddress:nextTarget,
          authenticated:record.authenticated === true };
        break;
      }
    }
    if (rebase) break;
  }

  return Object.freeze({
    mapped:true,
    runtimeAddress,
    unslidAddress,
    fileOffset,
    slide,
    segment:Object.freeze({ name:segment.name || null, address:segmentAddress, size:BigInt(segment.size ?? segment.fileSize ?? 0n) }),
    rebase:rebase ? Object.freeze(rebase) : null,
  });
}
