// @ts-check

// PR #10186 (wasm-first-migration.test.mjs): sizeBytes: 8 on a 4-byte
// load must reach the native width guard. Conflicting aliases or coerced
// offsets such as [16] cannot establish a layout in either input format.
export function arm64FieldSize(field) {
  const size = field.size ?? field.bytes ?? field.sizeBytes ?? 0;
  if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) return null;
  return [field.size, field.bytes, field.sizeBytes].every(v => v == null || v === size) ? size : null;
}

export function arm64FieldOffset(field, key = null) {
  let offset = null;
  for (const raw of [field.offset, field.off, field.offsetBytes, field.byteOffset, key]) {
    if (raw == null) continue;
    if (typeof raw !== 'number' && typeof raw !== 'bigint' &&
        !(typeof raw === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(raw.trim()))) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff || (offset != null && offset !== n)) return null;
    offset = n;
  }
  return offset;
}
