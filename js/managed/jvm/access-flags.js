// @ts-check
// Shared JVMS access bits. The meaning of other bits depends on the declaration kind.
export const ACC_PUBLIC = 0x0001;
export const ACC_PRIVATE = 0x0002;
export const ACC_PROTECTED = 0x0004;
export const ACC_STATIC = 0x0008;
export const ACC_FINAL = 0x0010;
export const ACC_INTERFACE = 0x0200;
export const ACC_ABSTRACT = 0x0400;
export const ACC_ENUM = 0x4000;

const VISIBILITY = ACC_PUBLIC | ACC_PRIVATE | ACC_PROTECTED;

export function knownMajor(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function hasSingleVisibility(flags) {
  const visibility = flags & VISIBILITY;
  return visibility === 0 || visibility === ACC_PUBLIC || visibility === ACC_PRIVATE || visibility === ACC_PROTECTED;
}
