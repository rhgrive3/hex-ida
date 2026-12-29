// @ts-check
export function cpEntry(jvmClass, index) {
  const pool = jvmClass?.constantPool;
  if (!Array.isArray(pool) || !Number.isInteger(index) || index <= 0 || index >= pool.length) return null;
  return pool[index] ?? null;
}

function utf8Value(jvmClass, index) {
  const entry = cpEntry(jvmClass, index);
  return entry?.tag === 1 && typeof entry.value === 'string' ? entry.value : null;
}

export function validUnqualifiedName(name) {
  return typeof name === 'string'
    && name.length > 0
    && !name.includes('.')
    && !name.includes(';')
    && !name.includes('[')
    && !name.includes('/');
}

// JVMS §4.2.1. Check separators and forbidden characters without splitting
// long internal names into arrays (#7162, #8718).
export function isValidJvmBinaryName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (name[0] === '/' || name[name.length - 1] === '/') return false;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (ch === '.' || ch === '[' || ch === ';') return false;
    if (ch === '/' && name[i + 1] === '/') return false;
  }
  return true;
}

// Shared checked `CONSTANT_Class` resolver for `new` (#8845), `instanceof`
// (#8848) and `checkcast` (#4810 baseline / #8848 req 7). Enforces range,
// tag, and nested Utf8 name authority — same posture as the checked `ldc`
// path hardened in #8004, extended to opcodes that consume a class operand.
// Returns `null` on any invalid slot; callers must fail closed.
export function resolveJvmClassRefName(jvmClass, cpIndex) {
  const pool = jvmClass?.constantPool;
  if (!Array.isArray(pool) || !Number.isInteger(cpIndex) || cpIndex <= 0 || cpIndex >= pool.length) return null;
  const entry = pool[cpIndex];
  if (!entry || entry.tag !== 7 || !Number.isInteger(entry.nameIndex)) return null;
  const name = pool[entry.nameIndex];
  return name?.tag === 1 && typeof name.value === 'string' && name.value.length > 0 ? name.value : null;
}

// The caller validates the reference tag and the descriptor grammar.
export function memberRefParts(jvmClass, ref) {
  const ownerClass = cpEntry(jvmClass, ref.classIndex);
  const nameAndType = cpEntry(jvmClass, ref.nameAndTypeIndex);
  if (ownerClass?.tag !== 7 || nameAndType?.tag !== 12) return null;

  const owner = utf8Value(jvmClass, ownerClass.nameIndex);
  const name = utf8Value(jvmClass, nameAndType.nameIndex);
  const descriptor = utf8Value(jvmClass, nameAndType.descriptorIndex);
  return { owner, name, descriptor };
}
