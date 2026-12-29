// @ts-check
// Shared x86-64 physical state aliases and type spellings. Each caller
// supplies its own volatile registers and argument/return policy.
export const RFLAGS_CLOBBERS = Object.freeze([
  'RFLAGS.CF','RFLAGS.PF','RFLAGS.AF','RFLAGS.ZF','RFLAGS.SF','RFLAGS.OF','RFLAGS.DF',
]);
export const VECTOR_YMM_ALL = Object.freeze(Array.from({ length:16 }, (_value, index) => `ymm${index}`));
export const VECTOR_ZMMH_ALL = Object.freeze(Array.from({ length:16 }, (_value, index) => `zmmh${index}`));
export const FLOATING_SCALAR_TYPE_RE = /(?:^|\s)(?:float|floating|double|_float16|__fp16|f16|fp16|half|f32|f64)(?:\s|$)|\bfp\b/;

export function normalizeX64ClobberStateIds(clobbers) {
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (typeof id !== 'string' || !id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const raw of Array.isArray(clobbers) ? clobbers : []) {
    if (typeof raw !== 'string' || !raw) continue;
    const lower = raw.trim().toLowerCase();
    const xmmMatch = /^xmm([0-9]|1[0-5])$/.exec(lower);
    if (xmmMatch) {
      add(`ymm${xmmMatch[1]}`);
      add(`zmmh${xmmMatch[1]}`);
      continue;
    }
    if (lower === 'rflags' || lower === 'eflags' || lower === 'flags') {
      add('rflags');
      for (const flag of RFLAGS_CLOBBERS) add(flag);
      continue;
    }
    if (/^rflags\.(?:cf|pf|af|zf|sf|of|df)$/.test(lower)) {
      add(raw.trim().toUpperCase());
      continue;
    }
    add(lower);
  }
  return Object.freeze(out);
}

export function normalizedType(type) {
  return String(type || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// #10045: a new explicit builtin return type replaces inherited pointer
// classification, but a repeated opaque typedef retains its proven metadata.
// See tests/semantic-v2/x86-abi-floating-scalar.test.mjs.
export function isExplicitBuiltinReturnType(explicitType) {
  const bareExplicitType = String(explicitType || '').toLowerCase()
    .replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g, '').replace(/\s+/g, ' ').trim();
  return /^(?:(?:signed |unsigned )?(?:char|short(?: int)?|int|long(?: int| long(?: int)?)?|__int128(?:_t)?)|u?int(?:8|16|32|64|128)(?:_t)?|[iu](?:8|16|32|64)|bool|_bool|byte|half|fp16|f16|_float16|__fp16|float|double|long double|f32|f64|__m(?:128|256|512)(?:i|d)?|ptr|pointer)$/.test(bareExplicitType);
}
