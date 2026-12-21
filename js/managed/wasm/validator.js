import { decodeSleb128, decodeSleb128_64, decodeUleb128 } from './parser.js';
import { createVMEffectBudgetTracker } from '../shared/vm-effects.js';
import { createWasmMemoryValidationContext, decodeWasmMemarg, validateWasmMemoryInstruction } from './memory-validation.js';
import { wasmModuleIndex } from './module-index.js';

function fail(code) { throw new TypeError(code); }

const I32 = 0x7f;
const I64 = 0x7e;
const F32 = 0x7d;
const F64 = 0x7c;
const UNKNOWN = Symbol('wasm-unknown-stack-type');
const VALUE_TYPES = new Set([I32, I64, F32, F64, 0x7b, 0x70, 0x6f]);
const PLAIN_SELECT_TYPES = new Set([I32, I64, F32, F64, 0x7b]);
const EMPTY_TYPES = Object.freeze([]);

function checkpoint(options) {
  if (options?.signal?.aborted) {
    const error = new Error('wasm-validation-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}

function sameTypes(a, b) {
  return a.length === b.length && a.every((type, index) => type === b[index]);
}

function decodeBlockType(bytecode, pos, wasmModule, budget = null) {
  if (pos >= bytecode.length) fail('wasm-truncated-blocktype');
  const first = bytecode[pos];
  if (first === 0x40) return { params: EMPTY_TYPES, results: EMPTY_TYPES, nextOffset: pos + 1 };
  if (VALUE_TYPES.has(first)) return { params: EMPTY_TYPES, results: [first], nextOffset: pos + 1 };
  const result = decodeSleb128(bytecode, pos);
  if (result.value < 0 || result.value >= wasmModule.types.length) fail('wasm-invalid-block-type-index');
  const type = wasmModule.types[result.value];
  // #8946: a typed block indexes the shared Type section, so every reference
  // re-traverses the same signature. Admission precedes traversal, and the
  // canonical (parser-frozen) vectors are retained by reference — repeated
  // block references must never clone or retain O(signatureWidth) copies.
  if (budget) budget.chargeValues(type.params.length + type.results.length);
  return { params: type.params, results: type.results, nextOffset: result.nextOffset };
}

function isTable64(tableType) {
  if (!tableType) return false;
  if (tableType.is64 === true) return true;
  if (tableType.addressType === 'i64' || tableType.addressType === I64) return true;
  if (tableType.indexType === 'i64' || tableType.indexType === I64) return true;
  if (Number.isSafeInteger(tableType.flags) && (tableType.flags & 0x04) !== 0) return true;
  return false;
}

function functionTypeForIndex(wasmModule, funcIndex, moduleIndex = wasmModuleIndex(wasmModule)) {
  if (!Number.isSafeInteger(funcIndex) || funcIndex < 0) fail('wasm-invalid-callee-index');
  const typeIndex = funcIndex < moduleIndex.importedFunctionCount
    ? moduleIndex.functionTypeIndices[funcIndex]
    : wasmModule.functions[funcIndex - moduleIndex.importedFunctionCount];
  const type = wasmModule.types[typeIndex];
  if (!type) fail('wasm-invalid-callee-type-index');
  return type;
}

export function validateWasmFunctionTypes(funcIndex, wasmModule, options = {}) {
  if (!Number.isSafeInteger(funcIndex) || funcIndex < 0) fail('wasm-invalid-function-index');
  const moduleIndex = wasmModuleIndex(wasmModule);
  if (funcIndex < moduleIndex.importedFunctionCount) return Object.freeze({ complete: true });

  const internalIndex = funcIndex - moduleIndex.importedFunctionCount;
  if (internalIndex < 0 || internalIndex >= wasmModule.functions.length || internalIndex >= wasmModule.codeBodies.length) {
    fail('wasm-invalid-function-index');
  }
  const funcType = wasmModule.types[wasmModule.functions[internalIndex]];
  if (!funcType) fail('wasm-invalid-function-type-index');
  const codeBody = wasmModule.codeBodies[internalIndex];
  const bytecode = codeBody.bytecode;
  const localParams = funcType.params;
  const localDecls = codeBody.locals;
  const localParamCount = localParams.length;
  const localTotalCount = localParamCount + localDecls.length;
  const localTypeAt = (index) => (index < localParamCount ? localParams[index] : localDecls[index - localParamCount]);
  const globals = moduleIndex.globals;
  const tables = moduleIndex.tables;
  const memoryContext = createWasmMemoryValidationContext(wasmModule);
  // #8946: the validator receives hostile functions before the lifter, so it
  // must enforce the same shared VMEffect resource authority rather than
  // traversing/cloning attacker-referenced signature vectors unbounded.
  const budget = createVMEffectBudgetTracker(options);
  const stack = [];
  const frames = [{ kind: 'function', height: 0, params: EMPTY_TYPES, results: funcType.results, polymorphic: false, elseSeen: false }];
  const selectTypes = new Map();
  let pos = 0;
  let complete = true;

  const currentFrame = () => frames[frames.length - 1];
  const matches = (actual, expected) => actual === UNKNOWN || expected === UNKNOWN || actual === expected;
  /** @param {any} [expected] @param {string} [underflowCode] @param {string} [mismatchCode] */
  const pop = (expected = UNKNOWN, underflowCode = 'wasm-stack-underflow', mismatchCode = 'wasm-stack-type-mismatch') => {
    const frame = currentFrame();
    if (!frame) fail('wasm-invalid-control-stack');
    if (stack.length === frame.height && frame.polymorphic) return expected;
    if (stack.length <= frame.height) fail(underflowCode);
    const actual = stack.pop();
    if (!matches(actual, expected)) fail(mismatchCode);
    return actual;
  };
  const popTypes = (types, underflowCode = 'wasm-stack-underflow', mismatchCode = 'wasm-stack-type-mismatch') => {
    // #8946: no call site consumes a materialized copy of the popped types, so
    // the traversal is allocation-free even for multi-million-entry vectors.
    for (let i = types.length - 1; i >= 0; i--) pop(types[i], underflowCode, mismatchCode);
  };
  const pushTypes = (types) => { for (const type of types) stack.push(type); };
  const assertSuffix = (types, underflowCode = 'wasm-stack-underflow', mismatchCode = 'wasm-stack-type-mismatch') => {
    const frame = currentFrame();
    let index = stack.length - 1;
    for (let i = types.length - 1; i >= 0; i--, index--) {
      if (index < frame.height) {
        if (frame.polymorphic) continue;
        fail(underflowCode);
      }
      if (!matches(stack[index], types[i])) fail(mismatchCode);
    }
  };
  const markUnreachable = () => {
    const frame = currentFrame();
    stack.length = frame.height;
    frame.polymorphic = true;
  };
  const finishFrame = (frame, code) => {
    popTypes(frame.results, code, 'wasm-stack-type-mismatch');
    if (stack.length !== frame.height) fail(code);
    stack.length = frame.height;
  };
  const labelTypes = (frame) => frame.kind === 'loop' ? frame.params : frame.results;

  while (pos < bytecode.length) {
    checkpoint(options);
    budget.chargeOperation();
    const opcode = bytecode[pos++];
    switch (opcode) {
      case 0x00:
        markUnreachable();
        break;
      case 0x01:
        break;
      case 0x02: case 0x03: case 0x04: {
        const blockType = decodeBlockType(bytecode, pos, wasmModule, budget);
        pos = blockType.nextOffset;
        const kind = opcode === 0x02 ? 'block' : opcode === 0x03 ? 'loop' : 'if';
        if (kind === 'if') pop(I32, 'wasm-stack-underflow-if-condition');
        popTypes(blockType.params, 'wasm-stack-underflow-block-params');
        const height = stack.length;
        pushTypes(blockType.params);
        frames.push({ kind, height, params: blockType.params, results: blockType.results, polymorphic: false, elseSeen: false });
        break;
      }
      case 0x05: {
        const frame = currentFrame();
        if (!frame || frame.kind !== 'if' || frame.elseSeen) fail('wasm-invalid-else');
        finishFrame(frame, 'wasm-invalid-if-then-stack');
        frame.elseSeen = true;
        frame.polymorphic = false;
        pushTypes(frame.params);
        break;
      }
      case 0x0b: {
        const frame = currentFrame();
        if (!frame) fail('wasm-unmatched-end');
        if (frame.kind === 'if' && !frame.elseSeen && !sameTypes(frame.params, frame.results)) {
          fail('wasm-invalid-if-without-else-type');
        }
        finishFrame(frame, 'wasm-invalid-block-result-stack');
        frames.pop();
        if (frame.kind === 'function') {
          if (pos !== bytecode.length) fail('wasm-trailing-bytes-after-function-end');
        } else {
          pushTypes(frame.results);
        }
        break;
      }
      case 0x0c: case 0x0d: {
        const depth = decodeUleb128(bytecode, pos); pos = depth.nextOffset;
        if (depth.value >= frames.length) fail('wasm-invalid-branch-depth');
        if (opcode === 0x0d) pop(I32, 'wasm-stack-underflow-branch-condition');
        const target = frames[frames.length - 1 - depth.value];
        const targetTypes = labelTypes(target);
        budget.chargeValues(targetTypes.length);
        if (opcode === 0x0d) {
          popTypes(targetTypes, 'wasm-stack-underflow-branch-values');
          pushTypes(targetTypes);
        } else {
          assertSuffix(targetTypes, 'wasm-stack-underflow-branch-values');
          markUnreachable();
        }
        break;
      }
      case 0x0e: {
        const count = decodeUleb128(bytecode, pos); pos = count.nextOffset;
        // #8945: branch-table edge cardinality is attacker-controlled inside
        // one admitted opcode; the target vector is pre-admitted before it is
        // materialized and long walks keep bounded cancellation latency.
        budget.chargeValues(count.value + 1);
        const depths = [];
        for (let i = 0; i < count.value; i++) { const depth = decodeUleb128(bytecode, pos); pos = depth.nextOffset; depths.push(depth.value); if ((i & 0x3ff) === 0x3ff) budget.checkpoint(); }
        const fallback = decodeUleb128(bytecode, pos); pos = fallback.nextOffset; depths.push(fallback.value);
        if (depths.some((depth) => depth >= frames.length)) fail('wasm-invalid-branch-depth');
        pop(I32, 'wasm-stack-underflow-branch-table-index');
        const expected = labelTypes(frames[frames.length - 1 - depths[0]]);
        const frame = currentFrame();
        for (const depth of depths) {
          budget.chargeValues(expected.length);
          const actual = labelTypes(frames[frames.length - 1 - depth]);
          if (actual.length !== expected.length) fail('wasm-branch-table-type-mismatch');
          if (!frame.polymorphic && !sameTypes(actual, expected)) fail('wasm-branch-table-type-mismatch');
          assertSuffix(actual, 'wasm-stack-underflow-branch-values', frame.polymorphic ? 'wasm-branch-table-type-mismatch' : 'wasm-stack-type-mismatch');
        }
        markUnreachable();
        break;
      }
      case 0x0f:
        budget.chargeValues(funcType.results.length);
        assertSuffix(funcType.results, 'wasm-stack-underflow-return');
        markUnreachable();
        break;
      case 0x10: {
        const callee = decodeUleb128(bytecode, pos); pos = callee.nextOffset;
        const type = functionTypeForIndex(wasmModule, callee.value);
        budget.chargeValues(type.params.length + type.results.length);
        popTypes(type.params, 'wasm-stack-underflow-call');
        pushTypes(type.results);
        break;
      }
      case 0x11: {
        const typeIndex = decodeUleb128(bytecode, pos); pos = typeIndex.nextOffset;
        const type = wasmModule.types[typeIndex.value];
        if (!type) fail('wasm-invalid-call-indirect-type-index');
        const table = decodeUleb128(bytecode, pos); pos = table.nextOffset;
        const tableType = tables[table.value];
        if (!tableType) fail('wasm-invalid-call-indirect-table-index');
        if (tableType.elemType !== 0x70) fail('wasm-invalid-call-indirect-table-type');
        const selectorType = isTable64(tableType) ? I64 : I32;
        budget.chargeValues(1 + type.params.length + type.results.length);
        pop(selectorType, 'wasm-stack-underflow-call-indirect');
        popTypes(type.params, 'wasm-stack-underflow-call-indirect');
        pushTypes(type.results);
        break;
      }
      case 0x1a:
        pop(UNKNOWN);
        break;
      case 0x1b: {
        const opOffset = pos - 1;
        pop(I32, 'wasm-stack-underflow-select');
        const rhs = pop(UNKNOWN, 'wasm-stack-underflow-select');
        const lhs = pop(UNKNOWN, 'wasm-stack-underflow-select');
        if (!matches(lhs, rhs)) fail('wasm-stack-type-mismatch');
        const resultType = lhs === UNKNOWN ? rhs : lhs;
        if (resultType !== UNKNOWN && !PLAIN_SELECT_TYPES.has(resultType)) fail('wasm-invalid-select-type');
        stack.push(resultType);
        if (resultType !== UNKNOWN) selectTypes.set(opOffset, resultType);
        break;
      }
      case 0x20: {
        const local = decodeUleb128(bytecode, pos); pos = local.nextOffset;
        if (local.value >= localTotalCount) fail('wasm-invalid-local-index');
        stack.push(localTypeAt(local.value));
        break;
      }
      case 0x21: case 0x22: {
        const local = decodeUleb128(bytecode, pos); pos = local.nextOffset;
        if (local.value >= localTotalCount) fail('wasm-invalid-local-index');
        const localType = localTypeAt(local.value);
        pop(localType);
        if (opcode === 0x22) stack.push(localType);
        break;
      }
      case 0x23: case 0x24: {
        const global = decodeUleb128(bytecode, pos); pos = global.nextOffset;
        if (global.value >= globals.length) fail('wasm-invalid-global-index');
        if (opcode === 0x23) stack.push(globals[global.value].valType);
        else {
          if (globals[global.value].mutable !== true) fail('wasm-write-immutable-global');
          pop(globals[global.value].valType);
        }
        break;
      }
      case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d: case 0x2e: case 0x2f: case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: {
        const memarg = decodeWasmMemarg(bytecode, pos); pos = memarg.nextOffset;
        const memory = validateWasmMemoryInstruction(memoryContext, opcode, memarg.align, memarg.memoryIndex);
        pop(memory.addressType, 'wasm-stack-underflow-load');
        const resultType = (opcode === 0x29 || (opcode >= 0x30 && opcode <= 0x35)) ? I64 : opcode === 0x2a ? F32 : opcode === 0x2b ? F64 : I32;
        stack.push(resultType);
        break;
      }
      case 0x1c: {
        const count = decodeUleb128(bytecode, pos); pos = count.nextOffset;
        if (count.value !== 1) fail('wasm-invalid-select-arity');
        if (pos >= bytecode.length || !VALUE_TYPES.has(bytecode[pos])) fail('wasm-invalid-select-value-type');
        const t = bytecode[pos++];
        pop(I32, 'wasm-stack-underflow-select');
        pop(t, 'wasm-stack-underflow-select');
        pop(t, 'wasm-stack-underflow-select');
        stack.push(t);
        break;
      }
      case 0x36: case 0x37: case 0x38: case 0x39: case 0x3a: case 0x3b: {
        const memarg = decodeWasmMemarg(bytecode, pos); pos = memarg.nextOffset;
        const memory = validateWasmMemoryInstruction(memoryContext, opcode, memarg.align, memarg.memoryIndex);
        const valueType = opcode === 0x37 ? I64 : opcode === 0x38 ? F32 : opcode === 0x39 ? F64 : I32;
        pop(valueType, 'wasm-stack-underflow-store');
        pop(memory.addressType, 'wasm-stack-underflow-store');
        break;
      }
      case 0x3c: case 0x3d: case 0x3e: {
        const memarg = decodeWasmMemarg(bytecode, pos); pos = memarg.nextOffset;
        const naturalAlign = opcode === 0x3c ? 0 : opcode === 0x3d ? 1 : 2;
        const mem = memoryContext?.memories?.[memarg.memoryIndex];
        if (!mem) fail('wasm-invalid-memory-index');
        if (!Number.isSafeInteger(memarg.align) || memarg.align < 0 || memarg.align > naturalAlign) fail('wasm-invalid-memory-alignment');
        pop(I64, 'wasm-stack-underflow-store');
        pop(mem.addressType === 'i64' || mem.addressType === I64 ? I64 : I32, 'wasm-stack-underflow-store');
        break;
      }
      case 0x3f: case 0x40: {
        const memIdx = decodeUleb128(bytecode, pos); pos = memIdx.nextOffset;
        const mem = memoryContext.memories?.[memIdx.value];
        if (!mem) fail('wasm-invalid-memory-index');
        const addrType = (mem.addressType === 'i64' || mem.addressType === I64 || (Number.isSafeInteger(mem.flags) && (mem.flags & 0x04) !== 0)) ? I64 : I32;
        if (opcode === 0x40) pop(addrType);
        stack.push(addrType);
        break;
      }
      case 0x3c: case 0x3d: case 0x3e: {
        const memarg = decodeWasmMemarg(bytecode, pos); pos = memarg.nextOffset;
        const naturalAlign = opcode === 0x3c ? 0 : opcode === 0x3d ? 1 : 2;
        const mem = memoryContext?.memories?.[memarg.memoryIndex];
        if (!mem) fail('wasm-invalid-memory-index');
        if (!Number.isSafeInteger(memarg.align) || memarg.align < 0 || memarg.align > naturalAlign) fail('wasm-invalid-memory-alignment');
        pop(I64, 'wasm-stack-underflow-store');
        pop(mem.addressType === 'i64' || mem.addressType === I64 ? I64 : I32, 'wasm-stack-underflow-store');
        break;
      }
      case 0x41: {
        const value = decodeSleb128(bytecode, pos); pos = value.nextOffset; stack.push(I32); break;
      }
      case 0x42: {
        const value = decodeSleb128_64(bytecode, pos); pos = value.nextOffset; stack.push(I64); break;
      }
      case 0x45:
        pop(I32); stack.push(I32); break;
      case 0x50:
        pop(I64); stack.push(I32); break;
      case 0x46: case 0x47: case 0x48: case 0x49: case 0x4a: case 0x4b: case 0x4c: case 0x4d:
        pop(I32); pop(I32); stack.push(I32); break;
      case 0x6a: case 0x6b: case 0x6c: case 0x6d: case 0x6e: case 0x6f: case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76:
        pop(I32); pop(I32); stack.push(I32); break;
      case 0x7c: case 0x7d: case 0x7e:
        pop(I64); pop(I64); stack.push(I64); break;
      default: {
        complete = false;
        // Skip unsupported opcode immediate and continue validating subsequent instructions
        // for index, alignment, and arity errors instead of bailing out early.
        const elemCount = (wasmModule.elements || []).length;
        const dataCount = wasmModule.dataCount ?? (wasmModule.dataSegments || []).length;
        const memCount = (memoryContext.memories || []).length;
        const tableCount = tables.length;
        if (opcode === 0x43) { if (pos + 4 > bytecode.length) return Object.freeze({ complete: false, selectTypes }); pos += 4; }
        else if (opcode === 0x44) { if (pos + 8 > bytecode.length) return Object.freeze({ complete: false, selectTypes }); pos += 8; }
        else if (opcode === 0x25 || opcode === 0x26) {
          const ti = decodeUleb128(bytecode, pos); pos = ti.nextOffset;
          if (ti.value >= tableCount) fail('wasm-invalid-table-index');
        } else if (opcode === 0xd0) {
          if (pos >= bytecode.length) fail('wasm-invalid-ref-null-type');
          const b = bytecode[pos];
          if (b >= 0x69 && b <= 0x74) pos++;
          else { const r = decodeSleb128(bytecode, pos); pos = r.nextOffset; if (r.value < 0 || r.value >= wasmModule.types.length) fail('wasm-invalid-ref-null-type'); }
        } else if (opcode === 0xd2) {
          const fi = decodeUleb128(bytecode, pos); pos = fi.nextOffset;
          functionTypeForIndex(wasmModule, fi.value, moduleIndex);
        } else if (opcode === 0xfc) {
          const sub = decodeUleb128(bytecode, pos); pos = sub.nextOffset;
          if (sub.value === 8) {
            const di = decodeUleb128(bytecode, pos); pos = di.nextOffset;
            const mi = decodeUleb128(bytecode, pos); pos = mi.nextOffset;
            if (di.value >= dataCount) fail('wasm-invalid-data-index');
            if (mi.value >= memCount) fail('wasm-invalid-memory-index');
          } else if (sub.value === 9) {
            const di = decodeUleb128(bytecode, pos); pos = di.nextOffset;
            if (di.value >= dataCount) fail('wasm-invalid-data-index');
          } else if (sub.value === 10) {
            const dst = decodeUleb128(bytecode, pos); pos = dst.nextOffset;
            const src = decodeUleb128(bytecode, pos); pos = src.nextOffset;
            if (dst.value >= memCount || src.value >= memCount) fail('wasm-invalid-memory-index');
          } else if (sub.value === 11) {
            const mi = decodeUleb128(bytecode, pos); pos = mi.nextOffset;
            if (mi.value >= memCount) fail('wasm-invalid-memory-index');
          } else if (sub.value === 12) {
            const ei = decodeUleb128(bytecode, pos); pos = ei.nextOffset;
            const ti = decodeUleb128(bytecode, pos); pos = ti.nextOffset;
            if (ei.value >= elemCount) fail('wasm-invalid-elem-index');
            if (ti.value >= tableCount) fail('wasm-invalid-table-index');
          } else if (sub.value === 13) {
            const ei = decodeUleb128(bytecode, pos); pos = ei.nextOffset;
            if (ei.value >= elemCount) fail('wasm-invalid-elem-index');
          } else if (sub.value === 14) {
            const dst = decodeUleb128(bytecode, pos); pos = dst.nextOffset;
            const src = decodeUleb128(bytecode, pos); pos = src.nextOffset;
            if (dst.value >= tableCount || src.value >= tableCount) fail('wasm-invalid-table-index');
          } else if (sub.value >= 15 && sub.value <= 17) {
            const ti = decodeUleb128(bytecode, pos); pos = ti.nextOffset;
            if (ti.value >= tableCount) fail('wasm-invalid-table-index');
          } else if (sub.value > 7) {
            fail(`wasm-unsupported-fc-opcode-${sub.value}`);
          }
        } else if (opcode === 0xfd) {
          const sub = decodeUleb128(bytecode, pos); pos = sub.nextOffset;
          if (sub.value <= 11 || sub.value === 92 || sub.value === 93) {
            const ma = decodeWasmMemarg(bytecode, pos); pos = ma.nextOffset;
            if (ma.memoryIndex >= memCount) fail('wasm-invalid-memory-index');
            const maxAlign = (sub.value === 0 || sub.value === 11) ? 4 : (sub.value <= 6 ? 3 : sub.value === 7 ? 0 : sub.value === 8 ? 1 : sub.value === 9 ? 2 : sub.value === 10 ? 3 : sub.value === 92 ? 2 : 3);
            if (ma.align > maxAlign) fail('wasm-invalid-memory-alignment');
          } else if (sub.value === 12 || sub.value === 13) {
            if (pos + 16 > bytecode.length) fail('wasm-truncated-simd-immediate');
            pos += 16;
          } else if (sub.value >= 21 && sub.value <= 34) {
            if (pos >= bytecode.length) fail('wasm-truncated-simd-lane');
            pos += 1;
          } else if (sub.value >= 84 && sub.value <= 91) {
            const ma = decodeWasmMemarg(bytecode, pos); pos = ma.nextOffset;
            if (ma.memoryIndex >= memCount) fail('wasm-invalid-memory-index');
            const maxAlign = (sub.value === 84 || sub.value === 88) ? 0 : (sub.value === 85 || sub.value === 89) ? 1 : (sub.value === 86 || sub.value === 90) ? 2 : 3;
            if (ma.align > maxAlign) fail('wasm-invalid-memory-alignment');
            if (pos >= bytecode.length) fail('wasm-truncated-simd-lane');
            pos += 1;
          }
        } else if (opcode === 0xfe) {
          const sub = decodeUleb128(bytecode, pos); pos = sub.nextOffset;
          if (sub.value <= 2 || (sub.value >= 0x10 && sub.value <= 0x4e)) {
            const ma = decodeWasmMemarg(bytecode, pos); pos = ma.nextOffset;
            if (ma.memoryIndex >= memCount) fail('wasm-invalid-memory-index');
            const maxAlign = (sub.value === 0x12 || sub.value === 0x14 || sub.value === 0x19 || sub.value === 0x1b || sub.value === 0x20 || sub.value === 0x22 || sub.value === 0x27 || sub.value === 0x29 || sub.value === 0x2e || sub.value === 0x30 || sub.value === 0x35 || sub.value === 0x37 || sub.value === 0x3c || sub.value === 0x3e || sub.value === 0x43 || sub.value === 0x45 || sub.value === 0x4a || sub.value === 0x4c) ? 0
              : (sub.value === 0x13 || sub.value === 0x15 || sub.value === 0x1a || sub.value === 0x1c || sub.value === 0x21 || sub.value === 0x23 || sub.value === 0x28 || sub.value === 0x2a || sub.value === 0x2f || sub.value === 0x31 || sub.value === 0x36 || sub.value === 0x38 || sub.value === 0x3d || sub.value === 0x3f || sub.value === 0x44 || sub.value === 0x46 || sub.value === 0x4b || sub.value === 0x4d) ? 1
              : (sub.value === 0x02 || sub.value === 0x11 || sub.value === 0x18 || sub.value === 0x1f || sub.value === 0x26 || sub.value === 0x2d || sub.value === 0x34 || sub.value === 0x3b || sub.value === 0x42 || sub.value === 0x49) ? 3 : 2;
            if (ma.align > maxAlign) fail('wasm-invalid-memory-alignment');
          } else if (sub.value === 3) {
            if (pos >= bytecode.length || bytecode[pos] !== 0) fail('wasm-invalid-atomic-fence-immediate');
            pos += 1;
          }
        }
        // Make current frame polymorphic so subsequent instructions keep validating
        // indices/alignments/arities without false stack underflows.
        const fr = currentFrame();
        if (fr) { stack.length = fr.height; fr.polymorphic = true; }
        break;
      }
    }
  }

  if (frames.length !== 0) fail('wasm-missing-function-end');
  return Object.freeze({ complete, selectTypes });
}
