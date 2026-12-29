import { fail } from '../../core/validation.js';
import { isValidJvmBinaryName } from './constant-pool.js';

export const JVM_MANAGED_HEAP_REFERENCE_TYPE = Object.freeze({
  kind: 'address',
  widthBits: 32,
  addressSpace: 'managed-heap',
});

// Storage width is a separate axis from operand-stack value width. JVMS §4.3.1
// plus §2.11.1/§6.5 keep `B`/`Z` in one byte and `C`/`S` in two while every
// stack value they take part in is a 32-bit `int`, and `J`/`D` occupy eight
// bytes as one category-2 stack pair. Publishing only the value width let the
// shared bridge default every field access to four bytes (#8799).
const PRIMITIVE_FIELD_DESCRIPTORS = Object.freeze(Object.assign(Object.create(null), {
  B: Object.freeze({ bits: 32, storageBits: 8, category: 1, valueKind: 'int' }),
  C: Object.freeze({ bits: 32, storageBits: 16, category: 1, valueKind: 'int' }),
  F: Object.freeze({ bits: 32, storageBits: 32, category: 1, valueKind: 'float' }),
  I: Object.freeze({ bits: 32, storageBits: 32, category: 1, valueKind: 'int' }),
  J: Object.freeze({ bits: 64, storageBits: 64, category: 2, valueKind: 'long' }),
  S: Object.freeze({ bits: 32, storageBits: 16, category: 1, valueKind: 'int' }),
  Z: Object.freeze({ bits: 32, storageBits: 8, category: 1, valueKind: 'int' }),
  D: Object.freeze({ bits: 64, storageBits: 64, category: 2, valueKind: 'double' }),
}));

export function jvmPrimitiveDescriptor(tag) {
  return PRIMITIVE_FIELD_DESCRIPTORS[tag];
}

function parameterSlotWidth(type) {
  return type.kind === 'base' && (type.tag === 'J' || type.tag === 'D') ? 2 : 1;
}

function parseFieldType(descriptor, start, code) {
  if (typeof descriptor !== 'string' || start >= descriptor.length) fail(code);
  const tag = descriptor[start];
  if (jvmPrimitiveDescriptor(tag)) return { next: start + 1, type: Object.freeze({ kind: 'base', tag }) };
  if (tag === 'L') {
    const end = descriptor.indexOf(';', start + 1);
    if (end <= start + 1) fail(code);
    const className = descriptor.slice(start + 1, end);
    if (!isValidJvmBinaryName(className)) fail(code);
    return {
      next: end + 1,
      type: Object.freeze({ kind: 'object', className }),
    };
  }
  if (tag === '[') {
    let dimensions = 0;
    let pos = start;
    while (descriptor[pos] === '[') {
      dimensions++;
      if (dimensions > 255) fail(code);
      pos++;
    }
    const component = parseFieldType(descriptor, pos, code);
    return {
      next: component.next,
      type: Object.freeze({ kind: 'array', dimensions, component: component.type }),
    };
  }
  fail(code);
}

export function parseJvmFieldDescriptor(descriptor) {
  const code = 'jvm-invalid-field-descriptor';
  if (typeof descriptor !== 'string' || descriptor.length === 0) fail(code);
  const parsed = parseFieldType(descriptor, 0, code);
  if (parsed.next !== descriptor.length) fail(code);
  return Object.freeze({ kind: 'field', descriptor, type: parsed.type });
}

export function isValidJvmArrayDescriptor(descriptor) {
  if (typeof descriptor !== 'string' || !descriptor.startsWith('[')) return false;
  try {
    const parsed = parseJvmFieldDescriptor(descriptor);
    return parsed?.type?.kind === 'array' && parsed.type.dimensions >= 1 && parsed.type.dimensions <= 255;
  } catch {
    return false;
  }
}

export function parseJvmMethodDescriptor(descriptor) {
  const code = 'jvm-invalid-method-descriptor';
  if (typeof descriptor !== 'string' || descriptor[0] !== '(') fail(code);
  let pos = 1;
  let parameterSlots = 0;
  const parameters = [];
  while (pos < descriptor.length && descriptor[pos] !== ')') {
    const parsed = parseFieldType(descriptor, pos, code);
    parameterSlots += parameterSlotWidth(parsed.type);
    if (parameterSlots > 255) fail(code);
    parameters.push(parsed.type);
    pos = parsed.next;
  }
  if (pos >= descriptor.length || descriptor[pos] !== ')') fail(code);
  pos++;
  if (pos >= descriptor.length) fail(code);
  let returnType = null;
  if (descriptor[pos] === 'V') pos++;
  else {
    const parsed = parseFieldType(descriptor, pos, code);
    returnType = parsed.type;
    pos = parsed.next;
  }
  if (pos !== descriptor.length) fail(code);
  return Object.freeze({ kind: 'method', descriptor, parameters: Object.freeze(parameters), returnType });
}
