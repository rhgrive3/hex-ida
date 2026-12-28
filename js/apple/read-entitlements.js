// @ts-check
import { RangeReader, normalizeSafeOffset } from '../bytesource/range-reader.js';
import { SparseByteBuffer } from '../binary/source-reader.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { parseAppleCodeSignature } from './code-signature.js';

// The platform loader can defer large signatures. Reuse the same parser on
// demand, reading only the selected slice's LC_CODE_SIGNATURE range.
export async function readSliceEntitlements(file, slice, signal) {
  const command = slice.info?.codeSignature;
  if (!command?.valid) throw new RangeError('invalid-signature-range');
  const base = normalizeSafeOffset(slice.offset);
  const size = normalizeSafeOffset(slice.size);
  const start = normalizeSafeOffset(command.dataoff);
  const length = normalizeSafeOffset(command.datasize);
  if (length > size - start || size > file.size - base) throw new RangeError('invalid-signature-range');
  if (length > 16 * 1024 * 1024) {
    recordFallback('entitlements:size-limit');
    throw new RangeError('signature-size-limit');
  }
  const reader = RangeReader.fromBlob(file.slice(base + start, base + start + length));
  const bytes = await reader.read(0, length, { signal });
  // Preserve the original slice-relative dataOffset for CodeDirectory limits.
  const backing = new SparseByteBuffer(BigInt(size));
  backing.add(BigInt(start), bytes);
  const signature = parseAppleCodeSignature(backing, {
    dataOffset: start, dataSize: length,
    containerOffset: BigInt(base), commandOffset: BigInt(base + command.commandOffset),
  });
  if (!signature.entitlements) throw new Error(signature.reasons[0] || 'unreadable-signature');
  return signature.entitlements;
}
