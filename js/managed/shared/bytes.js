// @ts-check
function byteView(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return null;
}

export function normalizeManagedBytes(bytes) {
  if (!bytes) return null;
  return byteView(bytes) ?? (Array.isArray(bytes) ? Uint8Array.from(bytes) : null);
}

// JVM and the internal CIL metadata reader also accept array-like input.
export function asUint8Array(bytes) {
  return byteView(bytes) ?? new Uint8Array(bytes);
}
