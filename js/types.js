/* Backward-compatible type facade plus Semantic IR type recovery. */
export * from './types-legacy.js';
export { inferSemanticTypes, semanticSignature, typeNameOf, mergeRecoveredTypes } from './decompiler/type-recovery.js';

import { inferTypes, typeFromAccess } from './types-legacy.js';
import { countObjcMethodTypeArgs, decodeTypeEncoding, validateObjcSelectorTypeArity } from './objc-legacy.js';

function registerType(encoding) {
  if (encoding === 'v') return 'void';
  const t = decodeTypeEncoding(encoding);
  switch (t.kind) {
    case 'int': return typeFromAccess(t.bytes, { signed:t.signed });
    case 'bool': return 'bool';
    // REG-OBJC-BLOCK-GP (decompile-engine-field.test.mjs): v24@0:8@?16
    // passes a block object in X2. Expose its object pointer to the GP
    // projection without inferring a callback prototype from @?.
    case 'block':
    case 'object': return 'id';
    case 'selector': return 'SEL';
    case 'class': return 'Class';
    case 'cstring': return 'char *';
    case 'pointer': return 'void *';
    default: return null;
  }
}

// REG-10194-OBJC (issue-5660-types-legacy-register-text-strict): an
// unused x2 does not remove the argument in v24@0:8@16. Only project
// unambiguous, verified declarations fitting the GP register bank.
export function objcDeclaration(app, address, { allowReturnOnly = false, includeParamEncodings = false } = {}) {
  const arch = app?.store?.get?.('architecture');
  if (!['arm64','arm64e','aarch64'].includes(arch)) return null;
  const runtime = app?.objcRuntime ?? app?.objcModel?.runtimeIndex;
  const entries = runtime?.methodsByIMP?.get?.(String(address));
  if (address == null || entries?.length !== 1) return null;
  const method = entries[0];
  if (method?.raw?.implementationProven !== true || String(method.imp) !== String(address)) return null;
  const arity = validateObjcSelectorTypeArity(method.selector, method.types);
  if (!arity.ok || arity.argCount == null) return null;
  const parsed = countObjcMethodTypeArgs(method.types);
  if (!parsed) return null;
  const [ret, ...params] = parsed;
  const types = params.map(registerType);
  const returnType = registerType(ret);
  if (!returnType || !['@','#'].includes(params[0]) || types.includes('void')) return null;
  // #10212 (decompile-engine-field): v24@0:8d16 proves void even
  // though the double cannot be assigned a GP slot. Keep incomplete
  // argument lists out of type inference and signature projection.
  const allGP = arity.argCount <= 6 && types.every(Boolean);
  if (!allGP && !(allowReturnOnly && (returnType === 'void' || returnType === 'id'))) return null;
  // REG-OBJC-MULTI-CLASS (decompile-engine-field): @ and @? both
  // project to id. Share the original parsed tokens for exact comparison.
  return {types:allGP ? types : null, returnType, encoding:method.types, name:method.raw.name,
    ...(includeParamEncodings && allGP ? {paramEncodings:params} : {})};
}

export function inferFunctionTypes(app, model) {
  const inferred = inferTypes(model);
  const declared = objcDeclaration(app, model?.startAddress);
  if (!declared) return inferred;
  const { types, returnType, encoding } = declared;
  const declaration = type => ({type, conf:1, source:'objc', why:[{why:'Objective-C · ' + encoding}]});
  return {
    ...inferred,
    args:types.map((type,index)=>({
      ...declaration(type), index, reg:'x' + index, name:['self','_cmd'][index] ?? 'a' + (index + 1),
    })),
    ret:declaration(returnType),
  };
}

// REG-10194-OBJC: the native getter fix can remove every live-in from
// its caller. The interactive declaration still has self, _cmd and the
// selector's parameters. Change only the single matching signature row,
// keeping parameter identifiers in use and instruction provenance intact.
export function objcDisplaySignature(value, declaration) {
  if (typeof declaration?.name !== 'string' || !declaration.name || !Array.isArray(value?.lines) || typeof value.pseudocode !== 'string') return value;
  const signatures = value.lines.filter(line => line?.kind === 'sig');
  if (signatures.length !== 1) return value;
  const sig = signatures[0];
  if (typeof sig.text !== 'string') return value;
  const {name, types, returnType} = declaration;
  const nativeName = name.replace(/[^a-zA-Z0-9_]/g, '_');
  const native = sig.text === 'void ' + nativeName + '(void)' && returnType === 'void';
  const explicit = types.slice(2).map((type,i)=>type + ' a' + (i+3));
  // REG-OBJC-GP-SIG (issue-5660-types-legacy-register-text-strict):
  // the native ARM64 dispatch signature spells B32@0:8@16@24 with
  // machine-width self/a2/a3/a4. Require the entire ordinal sequence,
  // keep live identifiers and leave any custom signature untouched.
  const machine = /^(?:u?int64_t|id|bool) /.exec(sig.text)?.[0];
  // REG-OBJC-BOOL-FORWARD (decompile-engine-field): a class load
  // overwrites X0, leaving the unused input named a1. A delegate that
  // only reads X3 also omits X4. Restore a trailing unused parameter
  // only for a decoded declaration, never a hole or a conflicting name.
  const body = value.pseudocode.replace(sig.text, '');
  const prefix = machine + name + '(';
  const params = sig.text.slice(prefix.length, -1).split(', ');
  const unusedSuffix = () => {
    if (!declaration.encoding) return false;
    for (const [, n] of body.matchAll(/\ba([3-8])\b/g)) {
      if (+n > params.length && +n <= types.length) return false;
    }
    return true;
  };
  const gpSelector = machine && types[1] === 'SEL' && returnType !== 'void' &&
    sig.text.startsWith(prefix) && sig.text.endsWith(')') &&
    params.length >= 2 && params.length <= types.length &&
    ['uint64_t self', 'uint64_t a1'].includes(params[0]) &&
    ['uint64_t _cmd', 'uint64_t a2'].includes(params[1]) &&
    params.slice(2).every((param, i) => param === 'uint64_t a' + (i + 3)) &&
    (params.length === types.length || unusedSuffix());
  const generic = explicit.map((_,i)=>'uint64 a' + (i+3)).join(', ') || 'void';
  if (!native && !gpSelector && sig.text !== 'uint64 ' + name + '(' + generic + ')') return value;
  if (!native && returnType === 'void') return value;
  if (native && /\b(?:self|_cmd|a[3-8])\b/.test(value.pseudocode)) return value;
  const cmd = gpSelector && params[1] === 'uint64_t a2' && /\b(?:a2|_cmd)\b/.test(body) ? 'a2' : '_cmd';
  const receiver = gpSelector && params[0] === 'uint64_t a1' && /\b(?:a1|self)\b/.test(body) ? 'a1' : 'self';
  const args = native || gpSelector ? [types[0] + ' ' + receiver, 'SEL ' + cmd, ...explicit] : explicit;
  const signature = returnType + ' ' + (native ? nativeName : name) + '(' + (args.join(', ') || 'void') + ')';
  const lines = value.pseudocode.split('\n');
  const index = lines.indexOf(sig.text);
  if (index < 0 || index !== lines.lastIndexOf(sig.text)) return value;
  lines[index] = signature;
  return {...value, signature, pseudocode:lines.join('\n'),
    lines:value.lines.map(line=>line === sig ? {...line,text:signature} : line)};
}
