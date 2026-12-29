// @ts-check
export { mnemonicOrOpcode as mnemonicOf } from '../arm64/effects/common.js';

function splitOperands(text) {
  return String(text || '').split(',').map((part) => part.trim()).filter(Boolean);
}

export function effectOperands(decoded) {
  // Structured ARM64 decoders use `operands` when they publish a canonical
  // operand array, while the shared A64 path commonly carries the parsed
  // representation in `ops`. Prefer a non-empty canonical array, but do not
  // discard a structured `ops` array merely because an adapter supplied an
  // empty `operands` placeholder.
  if (Array.isArray(decoded?.operands) && decoded.operands.length > 0) return decoded.operands;
  if (Array.isArray(decoded?.ops)) return decoded.ops;
  if (Array.isArray(decoded?.operands)) return decoded.operands;
  if (typeof decoded?.operands === 'string') return splitOperands(decoded.operands);
  return splitOperands(decoded?.opStr ?? decoded?.op_str ?? decoded?.operandString ?? decoded?.args);
}

export function encodingOperands(decoded) {
  if (Array.isArray(decoded?.operands) && decoded.operands.length > 0) return decoded.operands;
  if (Array.isArray(decoded?.ops)) return decoded.ops;
  if (Array.isArray(decoded?.operands)) return decoded.operands;
  const text = decoded?.operands ?? decoded?.opStr ?? decoded?.op_str ?? decoded?.operandString ?? decoded?.args;
  return splitOperands(text);
}
