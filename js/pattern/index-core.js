import { deepFreeze, stableDigest } from '../core/identity/index.js';
import { fnv64ByteView, fnv64Hex } from '../core/identity/fnv64.js';
import { createResourceBudget } from '../phase12/resource-budget.js';

export const PATTERN_LANGUAGE_VERSION = 'hex-pattern-language-v1';
const PRIMITIVES = new Map([
  ['u8', { bytes: 1, read: (view, offset) => view.getUint8(offset) }], ['i8', { bytes: 1, read: (view, offset) => view.getInt8(offset) }],
  ['u16le', { bytes: 2, read: (view, offset) => view.getUint16(offset, true) }], ['u16be', { bytes: 2, read: (view, offset) => view.getUint16(offset, false) }],
  ['i16le', { bytes: 2, read: (view, offset) => view.getInt16(offset, true) }], ['i16be', { bytes: 2, read: (view, offset) => view.getInt16(offset, false) }],
  ['u32le', { bytes: 4, read: (view, offset) => view.getUint32(offset, true) }], ['u32be', { bytes: 4, read: (view, offset) => view.getUint32(offset, false) }],
  ['i32le', { bytes: 4, read: (view, offset) => view.getInt32(offset, true) }], ['i32be', { bytes: 4, read: (view, offset) => view.getInt32(offset, false) }],
  ['u64le', { bytes: 8, read: (view, offset) => view.getBigUint64(offset, true) }], ['u64be', { bytes: 8, read: (view, offset) => view.getBigUint64(offset, false) }],
  ['i64le', { bytes: 8, read: (view, offset) => view.getBigInt64(offset, true) }], ['i64be', { bytes: 8, read: (view, offset) => view.getBigInt64(offset, false) }],
  ['f32le', { bytes: 4, read: (view, offset) => view.getFloat32(offset, true) }], ['f32be', { bytes: 4, read: (view, offset) => view.getFloat32(offset, false) }],
  ['f64le', { bytes: 8, read: (view, offset) => view.getFloat64(offset, true) }], ['f64be', { bytes: 8, read: (view, offset) => view.getFloat64(offset, false) }],
]);

function text(value) { return String(value ?? ''); }
function list(value) { return Array.isArray(value) ? value : []; }

// #8841: pattern compilation admitted caller input only after recursive
// hashing/freezing/cloning, so a deep or wide object graph could exhaust the
// native stack or materialize huge transient state before any budget existed.
// One iterative bounded admission pass now precedes every canonicalizing
// recursion over caller-controlled pattern input.
export const PATTERN_COMPILE_MAX_NODES = 50_000;
export const PATTERN_COMPILE_MAX_DEPTH = 512;
export const PATTERN_COMPILE_MAX_CONTENT_BYTES = 4 * 1024 * 1024;
export const PATTERN_SOURCE_MAX_TEXT_BYTES = 256 * 1024;
export const PATTERN_SOURCE_MAX_TOKENS = 20_000;
export const PATTERN_TYPE_MAX_NESTING = 65;
export const PATTERN_SHAPE_MAX_CHILDREN = 10_000;

export function admitCompiledGraph(root) {
  const stack = [[root, 0]];
  const seen = new WeakSet();
  let nodes = 0;
  let contentBytes = 0;
  while (stack.length) {
    const [value, depth] = stack.pop();
    if (depth > PATTERN_COMPILE_MAX_DEPTH) fail('pattern-source-depth-exceeded');
    nodes += 1;
    if (nodes > PATTERN_COMPILE_MAX_NODES) fail('pattern-source-node-limit');
    const type = typeof value;
    if (type === 'string') {
      contentBytes += value.length;
      if (contentBytes > PATTERN_COMPILE_MAX_CONTENT_BYTES) fail('pattern-source-content-limit');
      continue;
    }
    if (value === null || type !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (ArrayBuffer.isView(value)) {
      contentBytes += value.byteLength;
      if (contentBytes > PATTERN_COMPILE_MAX_CONTENT_BYTES) fail('pattern-source-content-limit');
      continue;
    }
    if (value instanceof ArrayBuffer) {
      contentBytes += value.byteLength;
      if (contentBytes > PATTERN_COMPILE_MAX_CONTENT_BYTES) fail('pattern-source-content-limit');
      continue;
    }
    if (value instanceof Date || value instanceof Error) continue;
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) stack.push([value[index], depth + 1]);
      continue;
    }
    if (value instanceof Map) {
      for (const [key, entry] of value) { stack.push([key, depth + 1]); stack.push([entry, depth + 1]); }
      continue;
    }
    if (value instanceof Set) {
      for (const entry of value) stack.push([entry, depth + 1]);
      continue;
    }
    for (const key of Object.keys(value)) {
      contentBytes += key.length;
      if (contentBytes > PATTERN_COMPILE_MAX_CONTENT_BYTES) fail('pattern-source-content-limit');
      stack.push([value[key], depth + 1]);
    }
  }
}

const NUMBER_TOKEN_RE = /(?:0x[0-9a-f]+|[0-9]+)/iy;
const IDENTIFIER_TOKEN_RE = /[A-Za-z_][A-Za-z0-9_.-]*/y;
function tokenize(source) {
  const tokens = []; let i = 0;
  while (i < source.length) {
    if (tokens.length > PATTERN_SOURCE_MAX_TOKENS) fail('pattern-source-token-limit');
    if (/\s/.test(source[i])) { i++; continue; }
    if (source.startsWith('//', i)) { const end = source.indexOf('\n', i + 2); i = end < 0 ? source.length : end + 1; continue; }
    const char = source[i];
    if ('{}[]():;,*<>'.includes(char)) { tokens.push({ type: char, value: char }); i++; continue; }
    if (char === '"' || char === "'") { const quote = char; let value = ''; i++; while (i < source.length && source[i] !== quote) { if (source[i] === '\\') { i++; if (i >= source.length) throw new SyntaxError('pattern unterminated string'); } value += source[i++]; } if (source[i] !== quote) throw new SyntaxError('pattern unterminated string'); i++; tokens.push({ type: 'string', value }); continue; }
    NUMBER_TOKEN_RE.lastIndex = i;
    const number = NUMBER_TOKEN_RE.exec(source);
    if (number) { tokens.push({ type: 'number', value: number[0] }); i += number[0].length; continue; }
    IDENTIFIER_TOKEN_RE.lastIndex = i;
    const identifier = IDENTIFIER_TOKEN_RE.exec(source);
    if (identifier) { tokens.push({ type: 'identifier', value: identifier[0] }); i += identifier[0].length; continue; }
    throw new SyntaxError(`pattern unexpected character: ${char}`);
  }
  if (tokens.length > PATTERN_SOURCE_MAX_TOKENS) fail('pattern-source-token-limit');
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

// Deterministic, content-complete snapshot identity for a raw-byte source. It
// walks the byte view with indexed reads in constant space, so hashing an
// arbitrarily large buffer never boxes one JS number per byte nor builds a
// decimal JSON string (the pre-budget amplification removed by #8749). The
// two-limb structure mirrors `stableDigest` so a raw digest keeps the same
// hex-string shape used everywhere else, and every byte (including bytes the
// pattern never reads) feeds the result.
export function byteViewDigest(bytes) {
  const primary = fnv64ByteView(bytes);
  const secondary = fnv64ByteView(bytes, 0xcbf29ce4, 0x84222325);
  return fnv64Hex(primary.low, primary.high) + fnv64Hex(secondary.low, secondary.high);
}

// Pattern Language identity is derived before the evaluator/compile resource
// budget exists, so a caller-supplied structured AST/options value must not be
// handed to the materializing generic identity helper unmeasured (#8749). This
// is an O(nodes) early-bail accounting of raw binary/string payloads, not a
// repository-wide identity rewrite.
const PATTERN_IDENTITY_MAX_INPUT_BYTES = 8 * 1024 * 1024;
const PATTERN_IDENTITY_MAX_INPUT_NODES = 500_000;
function identityInputTooLarge(code, reason) {
  const error = new TypeError(code);
  error.code = code;
  error.patternIdentityStop = reason;
  throw error;
}
function assertBoundedIdentityInput(value, code) {
  let bytes = 0;
  let nodes = 0;
  const stack = [value];
  const seen = new WeakSet();
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      bytes += current.length;
      if (bytes > PATTERN_IDENTITY_MAX_INPUT_BYTES) identityInputTooLarge(code, 'bytes');
      continue;
    }
    if (ArrayBuffer.isView(current)) {
      bytes += current.byteLength;
      if (bytes > PATTERN_IDENTITY_MAX_INPUT_BYTES) identityInputTooLarge(code, 'bytes');
      continue;
    }
    if (current instanceof ArrayBuffer) {
      bytes += current.byteLength;
      if (bytes > PATTERN_IDENTITY_MAX_INPUT_BYTES) identityInputTooLarge(code, 'bytes');
      continue;
    }
    if (current && typeof current === 'object') {
      if (seen.has(current)) continue;
      seen.add(current);
      nodes += 1;
      if (nodes > PATTERN_IDENTITY_MAX_INPUT_NODES) identityInputTooLarge(code, 'nodes');
      if (Array.isArray(current)) {
        for (let index = current.length - 1; index >= 0; index -= 1) stack.push(current[index]);
      } else {
        for (const key in current) stack.push(current[key]);
      }
    }
  }
}

export function parsePattern(source) {
  if (source && typeof source === 'object') {
    assertBoundedIdentityInput(source, 'pattern-identity-input-too-large');
    admitCompiledGraph(source);
    return deepFreeze({ languageVersion: PATTERN_LANGUAGE_VERSION, ast: source, source: stableDigest(source) });
  }
  const raw = text(source).trim();
  if (!raw) throw new SyntaxError('pattern source is empty');
  if (raw.length > PATTERN_SOURCE_MAX_TEXT_BYTES) fail('pattern-source-text-limit');
  if (raw.startsWith('{') || raw.startsWith('[')) {
    let ast;
    try { ast = JSON.parse(raw); } catch (error) { throw new SyntaxError(`pattern JSON malformed: ${error.message}`); }
    admitCompiledGraph(ast);
    return deepFreeze({ languageVersion: PATTERN_LANGUAGE_VERSION, ast, source: raw });
  }
  const tokens = tokenize(raw); let cursor = 0;
  const peek = () => tokens[cursor];
  const take = (type, value = null) => { const token = tokens[cursor]; if (token.type !== type || value != null && token.value !== value) throw new SyntaxError(`pattern expected ${value || type}`); cursor++; return token; };
  const parseType = (depth = 0) => {
    if (depth > PATTERN_TYPE_MAX_NESTING) fail('pattern-type-nesting-too-deep');
    const base = take('identifier').value;
    let type = PRIMITIVES.has(base) ? { kind: 'primitive', name: base } : { kind: 'named', name: base };
    if (peek().type === '<') { take('<'); const target = parseType(depth + 1); take('>'); type = { kind: base === 'ptr' || base === 'pointer' ? 'pointer' : 'offset', space: 'file', target }; }
    if (peek().type === '[') { take('['); const count = peek().type === 'number' ? Number(take('number').value) : take('identifier').value; take(']'); type = { kind: 'array', element: type, count }; return type; }
    return type;
  };
  take('identifier', 'struct'); const name = take('identifier').value; take('{'); const fields = [];
  while (peek().type !== '}') { const fieldName = take('identifier').value; take(':'); const type = parseType(); take(';'); fields.push({ name: fieldName, type }); }
  take('}'); take('eof');
  return deepFreeze({ languageVersion: PATTERN_LANGUAGE_VERSION, ast: { kind: 'struct', name, fields }, source: raw });
}

function fail(code) { const error = new TypeError(code); error.code = code; throw error; }
function validateExpression(expression, depth = 0) {
  if (!expression || typeof expression !== 'object' || Array.isArray(expression) || depth > 32) fail('pattern-expression-invalid');
  const op = expression.op;
  if (!['const', 'ref', 'eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'and', 'or', 'not'].includes(op)) fail('pattern-expression-op-unsupported');
  if (op === 'const') return;
  if (op === 'ref') { if (typeof expression.path !== 'string' || !expression.path) fail('pattern-expression-ref-invalid'); return; }
  if (op === 'not') return validateExpression(expression.arg, depth + 1);
  if (['and', 'or'].includes(op)) { if (!Array.isArray(expression.args) || !expression.args.length || expression.args.length > PATTERN_SHAPE_MAX_CHILDREN) fail('pattern-expression-args-invalid'); expression.args.forEach((item) => validateExpression(item, depth + 1)); return; }
  validateExpression(expression.left, depth + 1); validateExpression(expression.right, depth + 1);
}

function validateType(type, depth = 0, names = new Set()) {
  if (!type || typeof type !== 'object' || depth > 64) fail('pattern-type-invalid');
  if (type.kind === 'primitive') { if (!PRIMITIVES.has(type.name)) fail('pattern-primitive-unsupported'); return; }
  if (type.kind === 'named') { if (!names.has(type.name)) fail(`pattern-type-unknown:${type.name}`); return; }
  if (type.kind === 'struct') { const fields = list(type.fields); if (!fields.length || fields.length > 10_000) fail('pattern-struct-fields-invalid'); for (const field of fields) { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field.name) || field.name === '__proto__' || field.name === 'constructor' || field.name === 'prototype') fail('pattern-field-name-invalid'); validateType(field.type, depth + 1, names); if (field.when) validateExpression(field.when); } return; }
  if (type.kind === 'array') {
    const countType = typeof type.count;
    if (countType === 'number') {
      if (!isArrayCountNumber(type.count)) fail('pattern-array-count-invalid');
    } else if (countType === 'string') {
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(type.count)) fail('pattern-array-count-ref-invalid');
    } else if (type.count && countType === 'object' && !Array.isArray(type.count)) {
      validateExpression(type.count);
      if (type.count.op === 'const' && !isArrayCountNumber(type.count.value)) fail('pattern-array-count-invalid');
    } else {
      fail('pattern-array-count-invalid');
    }
    validateType(type.element, depth + 1, names); return;
  }
  if (type.kind === 'pointer' || type.kind === 'offset') { if (typeof type.space !== 'string' || !type.space) fail('pattern-address-space-required'); validateType(type.target, depth + 1, names); return; }
  if (type.kind === 'conditional') { validateExpression(type.when); validateType(type.then, depth + 1, names); if (type.else) validateType(type.else, depth + 1, names); return; }
  if (type.kind === 'union') { const options = list(type.options); if (!options.length) fail('pattern-union-empty'); if (options.length > PATTERN_SHAPE_MAX_CHILDREN) fail('pattern-union-options-invalid'); options.forEach((item) => validateType(item, depth + 1, names)); return; }
  if (type.kind === 'enum') { validateType(type.base, depth + 1, names); return; }
  if (type.kind === 'bitfield') { validateType(type.base, depth + 1, names); if (!Array.isArray(type.fields) || type.fields.length > PATTERN_SHAPE_MAX_CHILDREN) fail('pattern-bitfield-fields-invalid'); return; }
  fail(`pattern-type-kind-unsupported:${type.kind}`);
}

export function typeCheckPattern(parsed) {
  const input = parsed?.ast ? parsed : parsePattern(parsed);
  const ast = input.ast;
  if (!ast || typeof ast !== 'object' || Array.isArray(ast)) fail('pattern-root-must-be-struct');
  let structs;
  if (ast.kind === 'module') {
    if (!Array.isArray(ast.structs) || !ast.structs.length || ast.structs.length > PATTERN_SHAPE_MAX_CHILDREN) {
      fail('pattern-module-structs-invalid');
    }
    structs = ast.structs;
  } else {
    structs = [ast];
  }
  // Named types form one namespace: the evaluator resolves duplicates
  // last-wins, so accepting them here would let definition order silently
  // decide the canonical layout of a shared type name.
  const names = new Set();
  for (const item of structs) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || item.kind !== 'struct') fail('pattern-root-must-be-struct');
    if (!item.name) {
      if (ast.kind === 'module') fail('pattern-module-struct-name-required');
      continue;
    }
    if (names.has(item.name)) fail(`pattern-duplicate-struct:${item.name}`);
    names.add(item.name);
  }
  for (const item of structs) { validateType(item, 0, names); }
  if (ast.kind === 'module' && ast.root != null && !names.has(ast.root)) fail('pattern-module-root-unknown');
  return deepFreeze(input);
}

export function compilePattern(source, options = {}) {
  const parsed = typeCheckPattern(parsePattern(source));
  assertBoundedIdentityInput(parsed.ast, 'pattern-identity-input-too-large');
  const sourceHash = stableDigest(parsed.ast);
  const compileOptions = { targetAddressSpace: options.targetAddressSpace || 'file', semanticVersion: PATTERN_LANGUAGE_VERSION, options: options.compileOptions || {} };
  assertBoundedIdentityInput(compileOptions, 'pattern-identity-input-too-large');
  admitCompiledGraph(compileOptions.options);
  return deepFreeze({ languageVersion: PATTERN_LANGUAGE_VERSION, sourceHash, patternId: `pattern:${stableDigest({ sourceHash, compileOptions })}`, ast: parsed.ast, snapshotId: options.snapshotId || null, compileOptions });
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}
const READ_PRIMITIVE = Symbol('pattern-read-primitive');

function createSource(input, options = {}) {
  const bytes = toBytes(input);
  if (bytes) {
    const snapshotId = options.snapshotId || byteViewDigest(bytes);
    const sharedView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      snapshotId,
      size: bytes.byteLength,
      read(offset, length, space = 'file') {
        if (space !== 'file') throw new Error('pattern-address-space-unavailable');
        const at = Number(offset), n = Number(length);
        if (!Number.isSafeInteger(at) || !Number.isSafeInteger(n) || at < 0 || n < 0 || at + n > bytes.byteLength) throw new RangeError('pattern-read-out-of-range');
        return bytes.slice(at, at + n);
      },
      [READ_PRIMITIVE](offset, spec, typeName, space = 'file') {
        if (space !== 'file') throw new Error('pattern-address-space-unavailable');
        const at = Number(offset), n = spec.bytes;
        if (!Number.isSafeInteger(at) || at < 0 || at + n > bytes.byteLength) throw new RangeError('pattern-read-out-of-range');
        return primitiveValue(spec.read(sharedView, at), typeName);
      },
    };
  }
  if (input && typeof input.read === 'function') return {
    snapshotId: String(input.snapshotId || options.snapshotId || ''),
    size: input.size ?? null,
    read: (offset, length, space, signal = null) => input.read(offset, length, signal ? { space, signal } : { space }),
  };
  throw new TypeError('pattern ByteSource is required');
}
function safeNumber(value, code = 'pattern-integer-overflow') { const number = Number(value); if (!Number.isSafeInteger(number) || number < 0) fail(code); return number; }
function isArrayCountNumber(value) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
function arrayCountNumber(value) { if (!isArrayCountNumber(value)) fail('pattern-array-count-invalid'); return value; }
function primitiveValue(raw, name) { return typeof raw === 'bigint' && raw >= BigInt(Number.MIN_SAFE_INTEGER) && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : raw; }
function provenance(ctx, offset, length, space = 'file') { return { patternId: ctx.patternId, snapshotId: ctx.source.snapshotId, space, offset: String(offset), length: String(length) }; }
function fieldValue(type, value, ctx, offset, length, space = 'file', extra = {}) { return { type: type.kind === 'primitive' ? type.name : type.kind, value, provenance: provenance(ctx, offset, length, space), ...extra }; }
function valueAt(values, path) { let current = values; for (const part of String(path || '').split('.').filter(Boolean)) { if (current == null || (typeof current !== 'object' && typeof current !== 'function') || !Object.prototype.hasOwnProperty.call(current, part)) return undefined; const next = current[part]; current = next && typeof next === 'object' && Object.prototype.hasOwnProperty.call(next, 'value') ? next.value : next; } return current; }
function equalPatternValues(left, right) {
  if (left === right) return true;
  if (typeof left === 'bigint' && typeof right === 'number' && Number.isInteger(right)) return left === BigInt(right);
  if (typeof right === 'bigint' && typeof left === 'number' && Number.isInteger(left)) return BigInt(left) === right;
  return false;
}
function evaluateExpression(expression, values) {
  if (!expression) return true;
  if (expression.op === 'const') return expression.value;
  if (expression.op === 'ref') return valueAt(values, expression.path);
  if (expression.op === 'not') return !evaluateExpression(expression.arg, values);
  if (expression.op === 'and') return expression.args.every((item) => evaluateExpression(item, values));
  if (expression.op === 'or') return expression.args.some((item) => evaluateExpression(item, values));
  const left = evaluateExpression(expression.left, values), right = evaluateExpression(expression.right, values);
  if (expression.op === 'eq') return equalPatternValues(left, right); if (expression.op === 'ne') return !equalPatternValues(left, right); if (expression.op === 'lt') return left < right; if (expression.op === 'lte') return left <= right; if (expression.op === 'gt') return left > right; return left >= right;
}

function knownValueAt(values, path) {
  let current = values;
  for (const part of String(path || '').split('.').filter(Boolean)) {
    if (current == null || (typeof current !== 'object' && typeof current !== 'function')
      || !Object.prototype.hasOwnProperty.call(current, part)) return { known: false };
    current = current[part];
    if (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, 'value')) current = current.value;
  }
  return { known: true, value: current };
}

function knownExpression(expression, values) {
  if (!expression) return { known: true, value: true };
  if (expression.op === 'const') return { known: true, value: expression.value };
  if (expression.op === 'ref') return knownValueAt(values, expression.path);
  if (expression.op === 'not') {
    const item = knownExpression(expression.arg, values);
    return item.known ? { known: true, value: !item.value } : { known: false };
  }
  if (expression.op === 'and' || expression.op === 'or') {
    let unknown = false;
    for (const item of expression.args) {
      const state = knownExpression(item, values);
      if (state.known && expression.op === 'and' && !state.value) return { known: true, value: false };
      if (state.known && expression.op === 'or' && state.value) return { known: true, value: true };
      if (!state.known) unknown = true;
    }
    return unknown ? { known: false } : { known: true, value: expression.op === 'and' };
  }
  const left = knownExpression(expression.left, values), right = knownExpression(expression.right, values);
  if (!left.known || !right.known) return { known: false };
  if (expression.op === 'eq') return { known: true, value: equalPatternValues(left.value, right.value) };
  if (expression.op === 'ne') return { known: true, value: !equalPatternValues(left.value, right.value) };
  if (expression.op === 'lt') return { known: true, value: left.value < right.value };
  if (expression.op === 'lte') return { known: true, value: left.value <= right.value };
  if (expression.op === 'gt') return { known: true, value: left.value > right.value };
  return { known: true, value: left.value >= right.value };
}

function staticSize(type, ctx, values = {}, resolving = new Set(), memo = new Map(), budget = { steps: 0 }) {
  if (++budget.steps > 100_000) return null;
  if (type.kind === 'primitive') return BigInt(PRIMITIVES.get(type.name).bytes);
  if (type.kind === 'pointer' || type.kind === 'offset') return 8n;
  if (type.kind === 'named') {
    if (resolving.has(type.name)) return null;
    if (memo.has(type.name)) return memo.get(type.name);
    const target = ctx.types?.get(type.name);
    if (!target) return null;
    const next = new Set(resolving);
    next.add(type.name);
    const computed = staticSize(target, ctx, values, next, memo, budget);
    memo.set(type.name, computed);
    return computed;
  }
  if (type.kind === 'enum' || type.kind === 'bitfield') return staticSize(type.base, ctx, values, resolving, memo, budget);
  if (type.kind === 'array' && Number.isSafeInteger(type.count)) {
    if (type.count === 0) return 0n;
    const item = staticSize(type.element, ctx, values, resolving, memo, budget); return item == null ? null : item * BigInt(type.count);
  }
  if (type.kind === 'struct') {
    let total = 0n;
    for (const field of type.fields) {
      if (field.when) {
        const state = knownExpression(field.when, values);
        if (!state.known) return null;
        if (!state.value) continue;
      }
      const size = staticSize(field.type, ctx, values, resolving, memo, budget);
      if (size == null) return null;
      if (field.at == null) total += size;
    }
    return total;
  }
  if (type.kind === 'conditional') {
    const state = knownExpression(type.when, values);
    if (!state.known) return null;
    if (state.value) return staticSize(type.then, ctx, values, resolving, memo, budget);
    return type.else ? staticSize(type.else, ctx, values, resolving, memo, budget) : 0n;
  }
  if (type.kind === 'union') {
    // A fixed-alternative union occupies at least its largest alternative
    // (#5913). Unknown (dynamic) alternative sizes keep the union
    // unsizeable so callers fail closed instead of advancing 0 bytes.
    let max = null;
    for (const option of type.options) {
      const size = staticSize(option, ctx, values, resolving, memo, budget);
      if (size == null) return null;
      if (max == null || size > max) max = size;
    }
    return max;
  }
  return null;
}

const ARRAY_CONSUMED_SIZE = Symbol('pattern-array-consumed-size');

function consumedSize(type, result, ctx, values) {
  if (typeof result?.[ARRAY_CONSUMED_SIZE] === 'function') return result[ARRAY_CONSUMED_SIZE]();
  const length = result?.provenance?.length;
  if (typeof length === 'string' && /^\d+$/.test(length)) return { size: BigInt(length) };
  const size = staticSize(type, ctx, values);
  return size == null ? null : { size };
}

async function consumedSizeAsync(type, result, ctx, values) {
  if (typeof result?.[ARRAY_CONSUMED_SIZE] === 'function') return await result[ARRAY_CONSUMED_SIZE]();
  const length = result?.provenance?.length;
  if (typeof length === 'string' && /^\d+$/.test(length)) return { size: BigInt(length) };
  const size = staticSize(type, ctx, values);
  return size == null ? null : { size };
}

function readType(type, offset, space, ctx, values, depth = 0) {
  if (!ctx.budget.checkDepth(depth) || !ctx.budget.consumeNodes()) return { status: 'partial', reason: ctx.budget.stopped?.reason || 'resource-limit' };
  if (!ctx.budget.checkpoint()) return { status: 'partial', reason: ctx.budget.stopped?.reason || 'cancelled' };
  if (type.kind === 'primitive') {
    const spec = PRIMITIVES.get(type.name); if (!spec) fail('pattern-primitive-unsupported');
    if (!ctx.budget.consumeBytes(spec.bytes)) return { status: 'partial', reason: ctx.budget.stopped.reason };
    let value; if (typeof ctx.source[READ_PRIMITIVE] === 'function') { value = ctx.source[READ_PRIMITIVE](offset, spec, type.name, space); } else { const bytes = ctx.source.read(offset, spec.bytes, space); const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); value = primitiveValue(spec.read(view, 0), type.name); }
    return fieldValue(type, value, ctx, offset, spec.bytes, space);
  }
  if (type.kind === 'named') {
    const target = ctx.types.get(type.name);
    if (!target) fail(`pattern-type-unknown:${type.name}`);
    return readType(target, offset, space, ctx, values, depth + 1);
  }
  if (type.kind === 'enum') { const result = readType(type.base, offset, space, ctx, values, depth + 1); return result.status ? result : { ...result, type: 'enum', enumName: type.name || null }; }
  if (type.kind === 'bitfield') { const result = readType(type.base, offset, space, ctx, values, depth + 1); return result.status ? result : { ...result, type: 'bitfield', fields: type.fields }; }
  if (type.kind === 'conditional') return evaluateExpression(type.when, values) ? readType(type.then, offset, space, ctx, values, depth + 1) : type.else ? readType(type.else, offset, space, ctx, values, depth + 1) : fieldValue(type, null, ctx, offset, 0, space, { absent: true });
  if (type.kind === 'pointer' || type.kind === 'offset') {
    const pointer = readType({ kind: 'primitive', name: 'u64le' }, offset, space, ctx, values, depth + 1); if (pointer.status) return pointer;
    const address = pointer.value; const targetSpace = type.space;
    const out = fieldValue(type, address, ctx, offset, 8, space, { targetSpace, lazy: true });
    out.dereference = () => readType(type.target, address, targetSpace, ctx, values, depth + 1);
    return out;
  }
  if (type.kind === 'array') {
    const countValue = typeof type.count === 'number' ? type.count : typeof type.count === 'string' ? valueAt(values, type.count) : evaluateExpression(type.count, values);
    const count = arrayCountNumber(countValue);
    const out = fieldValue(type, null, ctx, offset, 0, space, { length: count, lazy: true, materialized: [] });
    const elementSize = staticSize(type.element, ctx, values);
    const elementOffsets = [];
    const elementLengths = [];
    const ensureElements = (through) => {
      let next = BigInt(offset);
      for (let j = 0; j <= through; j++) {
        if (out.materialized[j]) {
          if (elementSize == null) next = elementOffsets[j] + elementLengths[j];
          continue;
        }
        if (!ctx.budget.consumeEntries()) return ctx.budget.partial();
        const at = elementSize == null ? next : BigInt(offset) + BigInt(j) * elementSize;
        const item = readType(type.element, at, space, ctx, values, depth + 1);
        if (item.status) return item;
        const measured = consumedSize(type.element, item, ctx, values);
        if (measured?.status) return measured;
        if (measured?.size == null) return { status: 'partial', reason: 'pattern-array-layout-unknown' };
        out.materialized[j] = item;
        elementOffsets[j] = at;
        elementLengths[j] = measured.size;
        if (elementSize == null) next = at + measured.size;
      }
      return out.materialized[through] || null;
    };
    out[ARRAY_CONSUMED_SIZE] = () => {
      if (count === 0) return { size: 0n };
      if (elementSize != null) return { size: elementSize * BigInt(count) };
      const result = ensureElements(count - 1);
      if (result?.status) return result;
      return { size: elementOffsets[count - 1] + elementLengths[count - 1] - BigInt(offset) };
    };
    out.expand = (index) => {
      const i = safeNumber(index, 'pattern-array-index-invalid');
      if (i >= count) throw new RangeError('pattern-array-index-out-of-range');
      if (out.materialized[i]) return out.materialized[i];
      return ensureElements(i);
    };
    return out;
  }
  if (type.kind === 'union') {
    const options = type.options.map((item) => readType(item, offset, space, ctx, values, depth + 1));
    const partial = options.find((item) => item?.status);
    if (partial) return partial;
    // Provenance length covers the whole union layout (largest alternative),
    // not just the first option's span (#5913). With no provable layout size
    // (a dynamically sized alternative) the union must fail closed: returning
    // a complete 0-byte-consumed field would misplace every following field.
    const unionSize = staticSize(type, ctx, values);
    if (unionSize == null) return { status: 'partial', reason: 'pattern-union-size-unproven' };
    return fieldValue(type, options[0]?.value ?? null, ctx, offset, unionSize, space, { alternatives: options });
  }
  if (type.kind === 'struct') {
    const fields = {}; let cursor = BigInt(offset); const localValues = Object.assign(Object.create(null), values);
    for (const field of type.fields) {
      if (field.when && !evaluateExpression(field.when, localValues)) { Object.defineProperty(fields, field.name, { value: fieldValue(field.type, null, ctx, cursor, 0, space, { absent: true }), enumerable: true, configurable: true, writable: true }); continue; }
      const relative = field.at == null ? 0 : safeNumber(typeof field.at === 'number' ? field.at : valueAt(localValues, field.at), 'pattern-field-offset-invalid');
      const fieldOffset = cursor + BigInt(relative); const result = readType(field.type, fieldOffset, space, ctx, localValues, depth + 1); Object.defineProperty(fields, field.name, { value: result, enumerable: true, configurable: true, writable: true }); if (result.status) return result; const measured = field.at == null ? consumedSize(field.type, result, ctx, localValues) : null; if (measured?.status) return measured; localValues[field.name] = result; if (field.at == null) { if (measured?.size == null) return { status: 'partial', reason: 'pattern-field-size-unproven' }; cursor += measured.size; }
    }
    const size = cursor - BigInt(offset); return fieldValue(type, fields, ctx, offset, size, space, { fields });
  }
  fail('pattern-type-unsupported');
}


async function readTypeAsync(type, offset, space, ctx, values, depth = 0) {
  if (!ctx.budget.checkDepth(depth) || !ctx.budget.consumeNodes()) return { status: 'partial', reason: ctx.budget.stopped?.reason || 'resource-limit' };
  if (!ctx.budget.checkpoint()) return { status: 'partial', reason: ctx.budget.stopped?.reason || 'cancelled' };
  if (type.kind === 'primitive') {
    const spec = PRIMITIVES.get(type.name); if (!spec) fail('pattern-primitive-unsupported');
    if (!ctx.budget.consumeBytes(spec.bytes)) return { status: 'partial', reason: ctx.budget.stopped.reason };
    let value;
    if (typeof ctx.source[READ_PRIMITIVE] === 'function') {
      value = ctx.source[READ_PRIMITIVE](offset, spec, type.name, space);
      if (!ctx.budget.checkpoint()) return { status: 'partial', reason: ctx.budget.stopped?.reason || 'cancelled' };
    } else {
      const bytes = await ctx.source.read(offset, spec.bytes, space, ctx.signal);
      if (!ctx.budget.checkpoint()) return { status: 'partial', reason: ctx.budget.stopped?.reason || 'cancelled' };
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      value = primitiveValue(spec.read(view, 0), type.name);
    }
    return fieldValue(type, value, ctx, offset, spec.bytes, space);
  }
  if (type.kind === 'named') {
    const target = ctx.types.get(type.name);
    if (!target) fail(`pattern-type-unknown:${type.name}`);
    return readTypeAsync(target, offset, space, ctx, values, depth + 1);
  }
  if (type.kind === 'enum') { const result = await readTypeAsync(type.base, offset, space, ctx, values, depth + 1); return result.status ? result : { ...result, type: 'enum', enumName: type.name || null }; }
  if (type.kind === 'bitfield') { const result = await readTypeAsync(type.base, offset, space, ctx, values, depth + 1); return result.status ? result : { ...result, type: 'bitfield', fields: type.fields }; }
  if (type.kind === 'conditional') return evaluateExpression(type.when, values) ? readTypeAsync(type.then, offset, space, ctx, values, depth + 1) : type.else ? readTypeAsync(type.else, offset, space, ctx, values, depth + 1) : fieldValue(type, null, ctx, offset, 0, space, { absent: true });
  if (type.kind === 'pointer' || type.kind === 'offset') {
    const pointer = await readTypeAsync({ kind: 'primitive', name: 'u64le' }, offset, space, ctx, values, depth + 1); if (pointer.status) return pointer;
    const address = pointer.value; const targetSpace = type.space;
    const out = fieldValue(type, address, ctx, offset, 8, space, { targetSpace, lazy: true });
    out.dereference = () => readTypeAsync(type.target, address, targetSpace, ctx, values, depth + 1);
    return out;
  }
  if (type.kind === 'array') {
    const countValue = typeof type.count === 'number' ? type.count : typeof type.count === 'string' ? valueAt(values, type.count) : evaluateExpression(type.count, values);
    const count = arrayCountNumber(countValue);
    const out = fieldValue(type, null, ctx, offset, 0, space, { length: count, lazy: true, materialized: [] });
    const elementSize = staticSize(type.element, ctx, values);
    const elementOffsets = [];
    const elementLengths = [];
    const ensureElements = async (through) => {
      let next = BigInt(offset);
      for (let j = 0; j <= through; j++) {
        if (out.materialized[j]) {
          if (elementSize == null) next = elementOffsets[j] + elementLengths[j];
          continue;
        }
        if (!ctx.budget.consumeEntries()) return ctx.budget.partial();
        const at = elementSize == null ? next : BigInt(offset) + BigInt(j) * elementSize;
        const item = await readTypeAsync(type.element, at, space, ctx, values, depth + 1);
        if (item.status) return item;
        const measured = await consumedSizeAsync(type.element, item, ctx, values);
        if (measured?.status) return measured;
        if (measured?.size == null) return { status: 'partial', reason: 'pattern-array-layout-unknown' };
        out.materialized[j] = item;
        elementOffsets[j] = at;
        elementLengths[j] = measured.size;
        if (elementSize == null) next = at + measured.size;
      }
      return out.materialized[through] || null;
    };
    let expansionTail = Promise.resolve();
    const serializeExpansion = (work) => {
      const result = expansionTail.then(work, work);
      expansionTail = result.then(() => undefined, () => undefined);
      return result;
    };
    out[ARRAY_CONSUMED_SIZE] = () => serializeExpansion(async () => {
      if (count === 0) return { size: 0n };
      if (elementSize != null) return { size: elementSize * BigInt(count) };
      const result = await ensureElements(count - 1);
      if (result?.status) return result;
      return { size: elementOffsets[count - 1] + elementLengths[count - 1] - BigInt(offset) };
    });
    out.expand = (index) => {
      const i = safeNumber(index, 'pattern-array-index-invalid');
      if (i >= count) throw new RangeError('pattern-array-index-out-of-range');
      if (out.materialized[i]) return Promise.resolve(out.materialized[i]);
      return serializeExpansion(() => ensureElements(i));
    };
    return out;
  }
  if (type.kind === 'union') {
    const options = [];
    for (const item of type.options) options.push(await readTypeAsync(item, offset, space, ctx, values, depth + 1));
    const partial = options.find((item) => item?.status);
    if (partial) return partial;
    const unionSize = staticSize(type, ctx, values);
    if (unionSize == null) return { status: 'partial', reason: 'pattern-union-size-unproven' };
    return fieldValue(type, options[0]?.value ?? null, ctx, offset, unionSize, space, { alternatives: options });
  }
  if (type.kind === 'struct') {
    const fields = {}; let cursor = BigInt(offset); const localValues = Object.assign(Object.create(null), values);
    for (const field of type.fields) {
      if (field.when && !evaluateExpression(field.when, localValues)) { Object.defineProperty(fields, field.name, { value: fieldValue(field.type, null, ctx, cursor, 0, space, { absent: true }), enumerable: true, configurable: true, writable: true }); continue; }
      const relative = field.at == null ? 0 : safeNumber(typeof field.at === 'number' ? field.at : valueAt(localValues, field.at), 'pattern-field-offset-invalid');
      const fieldOffset = cursor + BigInt(relative); const result = await readTypeAsync(field.type, fieldOffset, space, ctx, localValues, depth + 1); Object.defineProperty(fields, field.name, { value: result, enumerable: true, configurable: true, writable: true }); if (result.status) return result; const measured = field.at == null ? await consumedSizeAsync(field.type, result, ctx, localValues) : null; if (measured?.status) return measured; localValues[field.name] = result; if (field.at == null) { if (measured?.size == null) return { status: 'partial', reason: 'pattern-field-size-unproven' }; cursor += measured.size; }
    }
    const size = cursor - BigInt(offset); return fieldValue(type, fields, ctx, offset, size, space, { fields });
  }
  fail('pattern-type-unsupported');
}

export function evaluatePattern(compiled, byteSource, options = {}) {
  const pattern = compiled?.patternId ? compiled : compilePattern(compiled, options);
  const source = createSource(byteSource, options);
  if (pattern.snapshotId && pattern.snapshotId !== source.snapshotId) throw new Error('pattern-source-snapshot-mismatch');
  const budget = options.budget || createResourceBudget({ maxBytes: options.maxBytes || 4 * 1024 * 1024, maxNodes: options.maxNodes || 50_000, maxEntries: options.maxEntries || 50_000, maxDepth: options.maxDepth || 64, signal: options.signal });
  const structs = pattern.ast.kind === 'module' ? pattern.ast.structs : [pattern.ast];
  const typeMap = new Map(structs.filter((item) => item?.name).map((item) => [item.name, item]));
  const root = pattern.ast.kind === 'module' ? typeMap.get(pattern.ast.root || structs[0]?.name) : pattern.ast;
  if (!root) fail('pattern-module-root-unknown');
  const ctx = { patternId: pattern.patternId, source, budget, types: typeMap };
  const initialValues = pattern.ast.constants && typeof pattern.ast.constants === 'object' ? { constants: pattern.ast.constants } : {};
  const result = readType(root, 0n, options.addressSpace || 'file', ctx, initialValues, 0);
  if (result.status === 'partial' || budget.stopped) return { status: 'partial', reason: result.reason || budget.stopped.reason, patternId: pattern.patternId, snapshotId: source.snapshotId, value: null, budget: budget.snapshot() };
  return { status: 'complete', patternId: pattern.patternId, snapshotId: source.snapshotId, value: result, budget: budget.snapshot() };
}

export async function evaluatePatternAsync(compiled, byteSource, options = {}) {
  const pattern = compiled?.patternId ? compiled : compilePattern(compiled, options);
  const source = createSource(byteSource, options);
  if (pattern.snapshotId && pattern.snapshotId !== source.snapshotId) throw new Error('pattern-source-snapshot-mismatch');
  const budget = options.budget || createResourceBudget({ maxBytes: options.maxBytes || 4 * 1024 * 1024, maxNodes: options.maxNodes || 50_000, maxEntries: options.maxEntries || 50_000, maxDepth: options.maxDepth || 64, signal: options.signal });
  const structs = pattern.ast.kind === 'module' ? pattern.ast.structs : [pattern.ast];
  const typeMap = new Map(structs.filter((item) => item?.name).map((item) => [item.name, item]));
  const root = pattern.ast.kind === 'module' ? typeMap.get(pattern.ast.root || structs[0]?.name) : pattern.ast;
  if (!root) fail('pattern-module-root-unknown');
  const ctx = { patternId: pattern.patternId, source, budget, types: typeMap, signal: options.signal || null };
  const initialValues = pattern.ast.constants && typeof pattern.ast.constants === 'object' ? { constants: pattern.ast.constants } : {};
  const result = await readTypeAsync(root, 0n, options.addressSpace || 'file', ctx, initialValues, 0);
  if (result.status === 'partial' || budget.stopped) return { status: 'partial', reason: result.reason || budget.stopped.reason, patternId: pattern.patternId, snapshotId: source.snapshotId, value: null, budget: budget.snapshot() };
  return { status: 'complete', patternId: pattern.patternId, snapshotId: source.snapshotId, value: result, budget: budget.snapshot() };
}

export function patternSupportTruth() { return Object.freeze({ parser: 'supported', evaluator: 'bounded', mutation: 'unsupported', network: 'unsupported', arbitraryJavaScript: 'unsupported', authority: 'L2-evidence' }); }
