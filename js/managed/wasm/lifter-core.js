import { createOriginSet } from '../../core/identity/origin.js';
import { createManagedMethodId, createVMOperationId } from '../shared/identity.js';
import { createVMEffectBudgetTracker, createVMEffectBundle, createVMEffectFunction } from '../shared/vm-effects.js';
import { decodeSleb128, decodeSleb128_64, decodeUleb128 } from './parser.js';
import { createWasmMemoryValidationContext, decodeWasmMemarg, validateWasmMemoryInstruction } from './memory-validation.js';
import { wasmModuleIndex } from './module-index.js';
import { validateWasmFunctionTypes } from './validator.js';

function fail(code) { throw new TypeError(code); }

const VALUE_TYPES = new Set([0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f]);

const I32_COMPARE_OPS = new Map([
  [0x45, { mnemonic:'i32.eqz', predicate:'eq', signedness:null, arity:2 }],
  [0x46, { mnemonic:'i32.eq', predicate:'eq', signedness:null, arity:2 }],
  [0x47, { mnemonic:'i32.ne', predicate:'ne', signedness:null, arity:2 }],
  [0x48, { mnemonic:'i32.lt_s', predicate:'lt', signedness:'signed', arity:2 }],
  [0x49, { mnemonic:'i32.lt_u', predicate:'lt', signedness:'unsigned', arity:2 }],
  [0x4a, { mnemonic:'i32.gt_s', predicate:'gt', signedness:'signed', arity:2 }],
  [0x4b, { mnemonic:'i32.gt_u', predicate:'gt', signedness:'unsigned', arity:2 }],
  [0x4c, { mnemonic:'i32.le_s', predicate:'le', signedness:'signed', arity:2 }],
  [0x4d, { mnemonic:'i32.le_u', predicate:'le', signedness:'unsigned', arity:2 }],
]);

function typeBits(type) {
  if (type === 0x7e || type === 0x7c) return 64;
  if (type === 0x7b) return 128;
  return 32;
}

function sameTypes(a, b) {
  return a.length === b.length && a.every((type, index) => type === b[index]);
}

function decodeBlockType(bytecode, pos, wasmModule, budget = null) {
  if (pos >= bytecode.length) fail('wasm-truncated-blocktype');
  const first = bytecode[pos];
  if (first === 0x40) return { params: [], results: [], nextOffset: pos + 1, kind: 'empty' };
  if (VALUE_TYPES.has(first)) return { params: [], results: [first], nextOffset: pos + 1, kind: 'value' };
  const r = decodeSleb128(bytecode, pos);
  if (r.value < 0 || r.value >= wasmModule.types.length) fail('wasm-invalid-block-type-index');
  const t = wasmModule.types[r.value];
  // #8711: admission must precede materialization. A block type indexes the
  // shared Type section, so its parameter/result vectors are charged here
  // before the .slice() copies below can be built.
  if (budget) budget.chargeValues(t.params.length + t.results.length);
  return { params: t.params.slice(), results: t.results.slice(), nextOffset: r.nextOffset, typeIndex: r.value, kind: 'type-index' };
}

function isTable64(tableType) {
  if (!tableType) return false;
  if (tableType.is64 === true) return true;
  if (tableType.addressType === 'i64' || tableType.addressType === 0x7e) return true;
  if (tableType.indexType === 'i64' || tableType.indexType === 0x7e) return true;
  if (Number.isSafeInteger(tableType.flags) && (tableType.flags & 0x04) !== 0) return true;
  return false;
}

function functionTypeForIndex(wasmModule, funcIndex, moduleIndex = wasmModuleIndex(wasmModule)) {
  if (!Number.isSafeInteger(funcIndex) || funcIndex < 0) fail('wasm-invalid-callee-index');
  const importedCount = moduleIndex.importedFunctionCount;
  let typeIndex;
  if (funcIndex < importedCount) typeIndex = moduleIndex.functionTypeIndices[funcIndex];
  else {
    const internal = funcIndex - importedCount;
    if (internal < 0 || internal >= wasmModule.functions.length) fail('wasm-invalid-callee-index');
    typeIndex = wasmModule.functions[internal];
  }
  const type = wasmModule.types[typeIndex];
  if (!type) fail('wasm-invalid-callee-type-index');
  return type;
}

function unsupportedInstructionBoundary(bytecode, operandOffset, opcode) {
  const fixedImmediateBytes = opcode === 0x43 ? 4 : opcode === 0x44 ? 8 : 0;
  if (fixedImmediateBytes === 0)
    return { nextOffset: operandOffset, complete: false };
  const end = operandOffset + fixedImmediateBytes;
  return {
    nextOffset: Math.min(end, bytecode.length),
    complete: end <= bytecode.length,
  };
}

export function liftWasmFunction(funcIndex, wasmModule, options = {}) {
  if (!Number.isSafeInteger(funcIndex) || funcIndex < 0) fail('wasm-invalid-function-index');
  const methodId = createManagedMethodId(wasmModule.moduleId, funcIndex);
  const moduleIndex = wasmModuleIndex(wasmModule);
  const importedFuncs = moduleIndex.importedFunctions;
  const budget = createVMEffectBudgetTracker(options);

  if (funcIndex < importedFuncs.length) {
    const imp = importedFuncs[funcIndex];
    const type = wasmModule.types[imp.desc.typeIndex];
    if (!type) fail('wasm-invalid-import-type-index');
    budget.chargeOperation();
    budget.chargeValues(type.params.length + type.results.length);
    const bundle = createVMEffectBundle({
      frontendId: 'wasm', methodId, operationId: createVMOperationId(methodId, 0), bytecodeOffset: 0, opcode: 0x10,
      mnemonic: 'host_import',
      consumedValues: type.params.map((t, i) => ({ id: `arg_${i}`, bits: typeBits(t), type: t })),
      producedValues: type.results.map((t, i) => ({ id: `result_${i}`, bits: typeBits(t), type: t })),
      callEffects: [{ target: `${imp.module}.${imp.field}`, dispatchKind: 'host-import', unresolved: true }],
      controlEffects: [{ kind: 'return' }],
      completeness: 'partial',
      unknownEffects: [{ category: 'calls', reason: 'host-import-effects-unresolved' }],
    }, options);
    return createVMEffectFunction({ methodId, profileId: wasmModule.vmSpecEdition, frontendId: 'wasm', bundles: [bundle], aggregateCompleteness: 'partial' }, options);
  }

  const internalIdx = funcIndex - importedFuncs.length;
  if (internalIdx < 0 || internalIdx >= wasmModule.functions.length || internalIdx >= wasmModule.codeBodies.length) fail('wasm-invalid-function-index');
  const typeIdx = wasmModule.functions[internalIdx];
  const funcType = wasmModule.types[typeIdx];
  if (!funcType) fail('wasm-invalid-function-type-index');
  const codeBody = wasmModule.codeBodies[internalIdx];
  const memoryContext = createWasmMemoryValidationContext(wasmModule);
  const bytecode = codeBody.bytecode;
  const instructionBase = codeBody.bytecodeOffset ?? codeBody.bodyOffset;
  // #8709: resolve local indices against the canonical params + locals vectors
  // in O(1). Rebuilding `[...params, ...locals]` per local.get/set/tee made
  // lifting O(local-instructions x locals), so a ~1 KiB module with 1,000,000
  // compactly-declared locals monopolized ~10s of synchronous CPU.
  const localParams = funcType.params;
  const localDecls = codeBody.locals;
  const localParamCount = localParams.length;
  const localTotalCount = localParamCount + localDecls.length;
  const localTypeAt = (index) => (index < localParamCount ? localParams[index] : localDecls[index - localParamCount]);
  const drafts = [];
  const syntheticDrafts = [];
  let syntheticOffsetSeq = 0;
  const switchResolutions = [];
  let pos = 0;
  let opSeq = 0;
  let currentStackHeight = 0;
  let frameSeq = 0;
  let stoppedOnUnsupported = false;
  const selectTypes = options?.selectTypes ?? validateWasmFunctionTypes(funcIndex, wasmModule, options)?.selectTypes;

  const functionFrame = { id: `frame_${frameSeq++}`, kind: 'function', startOffset: 0, bodyOffset: 0, stackHeight: 0, params: [], results: funcType.results.slice(), pendingBranches: [], polymorphic: false, elseSeen: false };
  const controlStack = [functionFrame];

  const currentFrame = () => controlStack[controlStack.length - 1];
  const consume = (count, code = 'wasm-stack-underflow') => {
    if (count <= 0) return;
    const frame = currentFrame();
    if (!frame) fail('wasm-invalid-control-stack');
    const frameHeight = frame.stackHeight;
    if (currentStackHeight - frameHeight < count) {
      if (!frame.polymorphic) fail(code);
      currentStackHeight = frameHeight;
      return;
    }
    currentStackHeight -= count;
  };
  const produce = (count) => { currentStackHeight += count; };
  const markUnreachable = () => {
    const frame = currentFrame();
    if (frame) { frame.polymorphic = true; currentStackHeight = frame.stackHeight; }
  };

  function labelTarget(frame, effect, field = 'targetOffset', fallthroughOffset = null, controlEffectsList = null) {
    if (frame.kind === 'loop') { effect[field] = frame.bodyOffset; return; }
    if (frame.kind === 'function') {
      effect.targetKind = 'function-exit';
      frame.pendingBranches.push({ effect, field, fallthroughOffset, controlEffects: controlEffectsList });
      return;
    }
    frame.pendingBranches.push({ effect, field, fallthroughOffset, controlEffects: controlEffectsList });
  }

  function emitUnwindBundles(targetDrafts, bundleOffset, opOffset, endPos, labelTypes, unwindExcess) {
    const byteRanges = [{ start: instructionBase + opOffset, end: instructionBase + endPos }];
    const pushSynth = (mnemonic, opcode, consumed, produced, locReads, locWrites, ctrl = []) => {
      const synthOpId = createVMOperationId(methodId, opOffset, ++opSeq);
      budget.chargeOperation();
      budget.chargeValues(consumed.length + produced.length);
      const origin = createOriginSet({ operationIds: [synthOpId], byteRanges });
      targetDrafts.push({ frontendId:'wasm', frontendSemanticVersion:'1.0.0', profileId:wasmModule.vmSpecEdition, methodId, operationId:synthOpId, bytecodeOffset:bundleOffset, opcode, mnemonic, consumedValues:consumed, producedValues:produced, locationReads:locReads, locationWrites:locWrites, memoryEffects:[], callEffects:[], controlEffects:ctrl, possibleExceptions:[], origin, completeness:'exact', unknownEffects:[], compare:null });
    };
    for (let i = labelTypes.length - 1; i >= 0; i--) {
      const t = labelTypes[i], bits = typeBits(t);
      pushSynth('branch_save', 0x01, [{ id: `br_val_${i}`, bits, type: t }], [], [], [{ kind: 'local', index: localTotalCount + i, bits, type: t }]);
    }
    const drops = [];
    for (let i = 0; i < unwindExcess; i++) drops.push({ id: `unwind_${i}` });
    pushSynth('drop', 0x1a, drops, [], [], []);
    for (let i = 0; i < labelTypes.length; i++) {
      const t = labelTypes[i], bits = typeBits(t);
      pushSynth('branch_restore', 0x01, [], [{ bits, type: t, fromLocationRead: 0 }], [{ kind: 'local', index: localTotalCount + i, bits, type: t }], []);
    }
  }

  while (pos < bytecode.length) {
    budget.checkpoint();
    budget.chargeOperation();
    const opOffset = pos;
    const opcode = bytecode[pos++];
    opSeq++;
    let opId = createVMOperationId(methodId, opOffset, opSeq);
    let mnemonic = 'unknown';
    let completeness = 'exact';
    const locationReads = [];
    const locationWrites = [];
    const memoryEffects = [];
    const callEffects = [];
    const controlEffects = [];
    const producedValues = [];
    const consumedValues = [];
    const possibleExceptions = [];
    let compare = null;
    let preChargedValues = 0;
    const unknownEffects = [];

    switch (opcode) {
      case 0x00:
        mnemonic = 'unreachable';
        controlEffects.push({ kind: 'trap', reason: 'unreachable' });
        possibleExceptions.push({ kind: 'unreachable-trap', condition: 'always' });
        markUnreachable();
        break;
      case 0x01: mnemonic = 'nop'; break;
      case 0x02: case 0x03: case 0x04: {
        const bt = decodeBlockType(bytecode, pos, wasmModule, budget); pos = bt.nextOffset;
        const kind = opcode === 0x02 ? 'block' : opcode === 0x03 ? 'loop' : 'if';
        mnemonic = kind;
        if (kind === 'if') { consumedValues.push({ id: 'cond', bits: 32 }); consume(1); }
        consume(bt.params.length, 'wasm-stack-underflow-block-params');
        const baseHeight = currentStackHeight;
        produce(bt.params.length);
        const frame = { id: `frame_${frameSeq++}`, kind, startOffset: opOffset, bodyOffset: pos, stackHeight: baseHeight, params: bt.params, results: bt.results, pendingBranches: [], polymorphic: false, elseSeen: false, ifEffect: null, elseEffect: null };
        controlStack.push(frame);
        if (kind === 'if') {
          const ce = { kind: 'conditional-branch', targetOffset: pos, falseTargetOffset: null, structured: 'if' };
          frame.ifEffect = ce;
          controlEffects.push(ce);
        }
        break;
      }
      case 0x05: {
        mnemonic = 'else';
        const frame = currentFrame();
        if (!frame || frame.kind !== 'if' || frame.elseSeen) fail('wasm-invalid-else');
        if (frame.polymorphic ? currentStackHeight > frame.stackHeight + frame.results.length : currentStackHeight !== frame.stackHeight + frame.results.length) fail('wasm-invalid-if-then-stack');
        frame.elseSeen = true;
        frame.polymorphic = false;
        currentStackHeight = frame.stackHeight + frame.params.length;
        if (frame.ifEffect) frame.ifEffect.falseTargetOffset = pos;
        const ce = { kind: 'branch', targetOffset: null, structured: 'else-join' };
        frame.elseEffect = ce;
        frame.pendingBranches.push({ effect: ce, field: 'targetOffset' });
        controlEffects.push(ce);
        break;
      }
      case 0x0b: {
        mnemonic = 'end';
        const frame = controlStack.pop();
        if (!frame) fail('wasm-unmatched-end');
        if (frame.kind === 'if' && !frame.elseSeen && !sameTypes(frame.params, frame.results)) fail('wasm-invalid-if-without-else-type');
        if (frame.polymorphic ? currentStackHeight > frame.stackHeight + frame.results.length : currentStackHeight !== frame.stackHeight + frame.results.length) fail('wasm-invalid-block-result-stack');
        const continuation = pos;
        frame.endOffset = opOffset;
        frame.continuationOffset = continuation;
        const branchTarget = frame.kind === 'function' ? opOffset : continuation;
        for (const pending of frame.pendingBranches) {
          if (frame.kind === 'function' && pending.effect.kind === 'conditional-branch'
            && pending.fallthroughOffset === branchTarget && Array.isArray(pending.controlEffects)) {
            const idx = pending.controlEffects.indexOf(pending.effect);
            if (idx !== -1) pending.controlEffects.splice(idx, 1);
            continue;
          }
          pending.effect[pending.field] = branchTarget;
        }
        if (frame.kind === 'if' && frame.ifEffect && !frame.elseSeen) frame.ifEffect.falseTargetOffset = continuation;
        if (frame.kind === 'function') {
          if (pos !== bytecode.length) fail('wasm-trailing-bytes-after-function-end');
          if (!frame.polymorphic && funcType.results.length) {
            // #8711: charge the signature width before materializing per-value records.
            preChargedValues = funcType.results.length;
            budget.chargeValues(preChargedValues);
            for (let i = funcType.results.length - 1; i >= 0; i--) consumedValues.push({ id: `return_${i}`, bits: typeBits(funcType.results[i]), type: funcType.results[i] });
            currentStackHeight -= funcType.results.length;
          }
          controlEffects.push({ kind: 'return' });
        } else {
          currentStackHeight = frame.stackHeight + frame.results.length;
        }
        break;
      }
      case 0x0c: case 0x0d: {
        const lr = decodeUleb128(bytecode, pos); pos = lr.nextOffset;
        if (lr.value >= controlStack.length) fail('wasm-invalid-branch-depth');
        const targetFrame = controlStack[controlStack.length - 1 - lr.value];
        mnemonic = opcode === 0x0c ? 'br' : 'br_if';
        const labelTypes = targetFrame.kind === 'loop' ? targetFrame.params : targetFrame.results;
        if (opcode === 0x0c && targetFrame.kind === 'function') {
          preChargedValues = labelTypes.length;
          budget.chargeValues(preChargedValues);
          for (let i = labelTypes.length - 1; i >= 0; i--) {
            consumedValues.push({ id: `return_${i}`, bits: typeBits(labelTypes[i]), type: labelTypes[i] });
          }
          if (labelTypes.length) consume(labelTypes.length, 'wasm-stack-underflow-branch');
          controlEffects.push({ kind: 'return', targetKind: 'function-exit', labelIdx: lr.value });
          markUnreachable();
          break;
        }
        if (opcode === 0x0d) { consumedValues.push({ id: 'cond', bits: 32 }); consume(1); }
        const preBranchHeight = currentStackHeight;
        const unwindExcess = !currentFrame().polymorphic ? Math.max(0, preBranchHeight - (targetFrame.stackHeight + labelTypes.length)) : 0;
        if (labelTypes.length) {
          consume(labelTypes.length, 'wasm-stack-underflow-branch');
          if (opcode === 0x0d) produce(labelTypes.length);
        }
        if (opcode === 0x0c && unwindExcess > 0) {
          emitUnwindBundles(drafts, opOffset, opOffset, pos, labelTypes, unwindExcess);
          opId = createVMOperationId(methodId, opOffset, ++opSeq);
          consume(unwindExcess, 'wasm-stack-underflow-branch');
        }
        const ce = { kind: opcode === 0x0c ? 'branch' : 'conditional-branch', targetOffset: null, labelIdx: lr.value };
        if (opcode === 0x0d && unwindExcess > 0) {
          const trampOffset = bytecode.length + (++syntheticOffsetSeq);
          emitUnwindBundles(syntheticDrafts, trampOffset, opOffset, pos, labelTypes, unwindExcess);
          const trampOpId = createVMOperationId(methodId, opOffset, ++opSeq);
          budget.chargeOperation();
          const trampCe = { kind: 'branch', targetOffset: null, labelIdx: lr.value };
          labelTarget(targetFrame, trampCe, 'targetOffset', pos, null);
          const trampOrigin = createOriginSet({ operationIds: [trampOpId], byteRanges: [{ start: instructionBase + opOffset, end: instructionBase + pos }] });
          syntheticDrafts.push({ frontendId:'wasm', frontendSemanticVersion:'1.0.0', profileId:wasmModule.vmSpecEdition, methodId, operationId:trampOpId, bytecodeOffset:trampOffset, opcode, mnemonic:'br', consumedValues:[], producedValues:[], locationReads:[], locationWrites:[], memoryEffects:[], callEffects:[], controlEffects:[trampCe], possibleExceptions:[], origin:trampOrigin, completeness:'exact', unknownEffects:[], compare:null });
          ce.targetOffset = trampOffset;
        } else {
          labelTarget(targetFrame, ce, 'targetOffset', pos, controlEffects);
        }
        controlEffects.push(ce);
        if (opcode === 0x0c) markUnreachable();
        break;
      }
      case 0x0e: {
        const cr = decodeUleb128(bytecode, pos); pos = cr.nextOffset;
        // #8945: switch edge cardinality is attacker-controlled inside one
        // admitted opcode; it is pre-admitted against the value budget before
        // any per-target array or effect record materializes, and long walks
        // keep bounded cancellation latency.
        budget.chargeValues(cr.value + 1);
        const labelDepths = [];
        for (let i = 0; i < cr.value; i++) { const r = decodeUleb128(bytecode, pos); pos = r.nextOffset; labelDepths.push(r.value); if ((i & 0x3ff) === 0x3ff) budget.checkpoint(); }
        const dr = decodeUleb128(bytecode, pos); pos = dr.nextOffset;
        labelDepths.push(dr.value);
        for (const depth of labelDepths) if (depth >= controlStack.length) fail('wasm-invalid-branch-depth');
        mnemonic = 'br_table';
        consumedValues.push({ id: 'index', bits: 32 }); consume(1);
        const defaultTargetFrame = controlStack[controlStack.length - 1 - labelDepths.at(-1)];
        const tableLabelTypes = defaultTargetFrame.kind === 'loop' ? defaultTargetFrame.params : defaultTargetFrame.results;
        const preTableHeight = currentStackHeight;
        if (tableLabelTypes.length) {
          consume(tableLabelTypes.length, 'wasm-stack-underflow-branch');
        }
        const tableFrames = labelDepths.map((d) => controlStack[controlStack.length - 1 - d]);
        const ce = { kind: 'switch', targetOffsets: new Array(labelDepths.length - 1).fill(null), defaultTargetOffset: null, labelDepths: labelDepths.slice(0, -1), defaultLabelDepth: labelDepths.at(-1) };
        const caseFrames = [];
        const caseHolders = [];
        const makeTableTrampoline = (target, excess) => {
          const trampOffset = bytecode.length + (++syntheticOffsetSeq);
          emitUnwindBundles(syntheticDrafts, trampOffset, opOffset, pos, tableLabelTypes, excess);
          const trampOpId = createVMOperationId(methodId, opOffset, ++opSeq);
          budget.chargeOperation();
          const trampCe = { kind: 'branch', targetOffset: target.kind === 'loop' ? target.bodyOffset : null };
          if (target.kind !== 'loop') target.pendingBranches.push({ effect: trampCe, field: 'targetOffset' });
          const trampOrigin = createOriginSet({ operationIds: [trampOpId], byteRanges: [{ start: instructionBase + opOffset, end: instructionBase + pos }] });
          syntheticDrafts.push({ frontendId:'wasm', frontendSemanticVersion:'1.0.0', profileId:wasmModule.vmSpecEdition, methodId, operationId:trampOpId, bytecodeOffset:trampOffset, opcode, mnemonic:'br', consumedValues:[], producedValues:[], locationReads:[], locationWrites:[], memoryEffects:[], callEffects:[], controlEffects:[trampCe], possibleExceptions:[], origin:trampOrigin, completeness:'exact', unknownEffects:[], compare:null });
          return trampOffset;
        };
        for (let i = 0; i < labelDepths.length - 1; i++) {
          const target = tableFrames[i];
          caseFrames.push(target);
          const excess = (!currentFrame().polymorphic && target.kind !== 'function') ? Math.max(0, preTableHeight - (target.stackHeight + tableLabelTypes.length)) : 0;
          if (excess > 0) { ce.targetOffsets[i] = makeTableTrampoline(target, excess); }
          else if (target.kind === 'loop') ce.targetOffsets[i] = target.bodyOffset;
          else if (target.kind !== 'function') { const holder = { targetOffset: null }; target.pendingBranches.push({ effect: holder, field: 'targetOffset' }); caseHolders.push({ holder, index: i }); }
        }
        const defFrame = tableFrames[labelDepths.length - 1];
        const defHolder = { targetOffset: null };
        const defExcess = (!currentFrame().polymorphic && defFrame.kind !== 'function') ? Math.max(0, preTableHeight - (defFrame.stackHeight + tableLabelTypes.length)) : 0;
        if (defExcess > 0) defHolder.targetOffset = makeTableTrampoline(defFrame, defExcess);
        else if (defFrame.kind === 'loop') defHolder.targetOffset = defFrame.bodyOffset;
        else if (defFrame.kind !== 'function') defFrame.pendingBranches.push({ effect: defHolder, field: 'targetOffset' });
        ce.caseKinds = caseFrames.map((frame) => (frame.kind === 'function' ? 'function-exit' : 'offset'));
        ce.defaultKind = defFrame.kind === 'function' ? 'function-exit' : 'offset';
        switchResolutions.push({ effect: ce, cases: caseHolders, defaultHolder: defHolder });
        controlEffects.push(ce);
        markUnreachable();
        break;
      }
      case 0x0f:
        mnemonic = 'return';
        // #8711: charge the signature width before materializing per-value records.
        preChargedValues = funcType.results.length;
        budget.chargeValues(preChargedValues);
        for (let i = funcType.results.length - 1; i >= 0; i--) consumedValues.push({ id: `return_${i}`, bits: typeBits(funcType.results[i]), type: funcType.results[i] });
        consume(funcType.results.length, 'wasm-stack-underflow-return');
        controlEffects.push({ kind: 'return' });
        markUnreachable();
        break;
      case 0x10: {
        const r = decodeUleb128(bytecode, pos); pos = r.nextOffset;
        const calleeType = functionTypeForIndex(wasmModule, r.value, moduleIndex);
        // #8711: value admission is authoritative only if it precedes the
        // per-argument effect objects; a stack-polymorphic unreachable call to
        // a multi-million-parameter signature used to materialize the whole
        // consumedValues graph before any budget check could fail closed.
        preChargedValues = calleeType.params.length + calleeType.results.length;
        budget.chargeValues(preChargedValues);
        mnemonic = 'call';
        for (let i = calleeType.params.length - 1; i >= 0; i--) consumedValues.push({ id: `arg_${i}`, bits: typeBits(calleeType.params[i]), type: calleeType.params[i] });
        consume(calleeType.params.length, 'wasm-stack-underflow-call');
        for (let i = 0; i < calleeType.results.length; i++) producedValues.push({ id: `result_${i}`, bits: typeBits(calleeType.results[i]), type: calleeType.results[i] });
        produce(calleeType.results.length);
        callEffects.push({ targetIndex: r.value, target: `func_${r.value}`, targetMethodId: r.value < importedFuncs.length ? null : createManagedMethodId(wasmModule.moduleId, r.value), dispatchKind: 'direct', signature: { params: calleeType.params, results: calleeType.results } });
        break;
      }
      case 0x11: {
        const tr = decodeUleb128(bytecode, pos); pos = tr.nextOffset;
        const type = wasmModule.types[tr.value]; if (!type) fail('wasm-invalid-call-indirect-type-index');
        const table = decodeUleb128(bytecode, pos); pos = table.nextOffset;
        const tableType = moduleIndex.tables[table.value];
        if (!tableType) fail('wasm-invalid-call-indirect-table-index');
        if (tableType.elemType !== 0x70) fail('wasm-invalid-call-indirect-table-type');
        const table64 = isTable64(tableType);
        const selectorType = table64 ? 0x7e : 0x7f;
        const selectorBits = table64 ? 64 : 32;
        // #8711: same pre-admission boundary as `call` (plus the selector operand).
        preChargedValues = 1 + type.params.length + type.results.length;
        budget.chargeValues(preChargedValues);
        mnemonic = 'call_indirect';
        consumedValues.push({ id: 'func_index', bits: selectorBits, type: selectorType });
        for (let i = type.params.length - 1; i >= 0; i--) consumedValues.push({ id: `arg_${i}`, bits: typeBits(type.params[i]), type: type.params[i] });
        consume(1 + type.params.length, 'wasm-stack-underflow-call-indirect');
        for (let i = 0; i < type.results.length; i++) producedValues.push({ id: `result_${i}`, bits: typeBits(type.results[i]), type: type.results[i] });
        produce(type.results.length);
        callEffects.push({ typeIndex: tr.value, tableIndex: table.value, dispatchKind: 'indirect', unresolved: true, signature: { params: type.params, results: type.results } });
        possibleExceptions.push({ kind: 'indirect-call-table-oob', tableIndex: table.value, condition: table64 ? 'u64(selector)>=tableSize' : 'u32(selector)>=tableSize' });
        possibleExceptions.push({ kind: 'indirect-call-null-target', tableIndex: table.value, condition: 'selectedElement==null' });
        possibleExceptions.push({ kind: 'indirect-call-type-mismatch', tableIndex: table.value, typeIndex: tr.value, condition: 'selectedFunctionType!=declaredType' });
        break;
      }
      case 0x1a: mnemonic = 'drop'; consumedValues.push({ id: 'top' }); consume(1); break;
      case 0x1b: {
        mnemonic = 'select';
        const st = selectTypes?.get(opOffset);
        const bits = st ? typeBits(st) : 32;
        consumedValues.push(
          { id: 'cond', bits: 32 },
          st ? { id: 'val2', bits, type: st } : { id: 'val2' },
          st ? { id: 'val1', bits, type: st } : { id: 'val1' },
        );
        consume(3);
        if (st) {
          producedValues.push({ bits, type: st });
        } else {
          producedValues.push({ bits: 32 });
          completeness = 'partial';
          unknownEffects.push({ reason: 'wasm-untyped-select-result', categories: ['types'] });
        }
        produce(1);
        break;
      }
      case 0x20: {
        const r = decodeUleb128(bytecode, pos); pos = r.nextOffset;
        if (r.value >= localTotalCount) fail('wasm-invalid-local-index');
        const t = localTypeAt(r.value); mnemonic = 'local.get'; locationReads.push({ kind: 'local', index: r.value, bits: typeBits(t), type: t }); producedValues.push({ bits: typeBits(t), type: t, fromLocationRead: 0 }); produce(1); break;
      }
      case 0x21: case 0x22: {
        const r = decodeUleb128(bytecode, pos); pos = r.nextOffset;
        if (r.value >= localTotalCount) fail('wasm-invalid-local-index');
        const t = localTypeAt(r.value); mnemonic = opcode === 0x21 ? 'local.set' : 'local.tee';
        consumedValues.push({ id: 'value', bits: typeBits(t), type: t }); consume(1); locationWrites.push({ kind: 'local', index: r.value, bits: typeBits(t), type: t });
        if (opcode === 0x22) { producedValues.push({ bits: typeBits(t), type: t, forwardedConsumedIndex: 0 }); produce(1); }
        break;
      }
      case 0x23: case 0x24: {
        const r = decodeUleb128(bytecode, pos); pos = r.nextOffset;
        const globals = moduleIndex.globals; if (r.value >= globals.length) fail('wasm-invalid-global-index');
        const t = globals[r.value].valType;
        if (opcode === 0x23) { mnemonic = 'global.get'; locationReads.push({ kind: 'global', index: r.value, bits: typeBits(t), type: t }); producedValues.push({ bits: typeBits(t), type: t, fromLocationRead: 0 }); produce(1); }
        else { mnemonic = 'global.set'; if (!globals[r.value].mutable) fail('wasm-write-immutable-global'); consumedValues.push({ id: 'value', bits: typeBits(t), type: t }); consume(1); locationWrites.push({ kind: 'global', index: r.value, bits: typeBits(t), type: t }); }
        break;
      }
      case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2c: case 0x2d: case 0x2e: case 0x2f: case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: {
        const memarg = decodeWasmMemarg(bytecode, pos); pos = memarg.nextOffset;
        const memory = validateWasmMemoryInstruction(memoryContext, opcode, memarg.align, memarg.memoryIndex);
        const bits = (opcode === 0x29 || opcode === 0x2b || (opcode >= 0x30 && opcode <= 0x35)) ? 64 : 32; const byteWidth = (opcode === 0x2c || opcode === 0x2d || opcode === 0x30 || opcode === 0x31) ? 1 : (opcode === 0x2e || opcode === 0x2f || opcode === 0x32 || opcode === 0x33) ? 2 : (opcode === 0x34 || opcode === 0x35) ? 4 : bits / 8;
        mnemonic = opcode === 0x28 ? 'i32.load' : opcode === 0x29 ? 'i64.load' : opcode === 0x2a ? 'f32.load' : opcode === 0x2b ? 'f64.load' : 'load';
        const resultType = opcode === 0x2a ? { kind: 'float', widthBits: 32, format: 'binary32' } : opcode === 0x2b ? { kind: 'float', widthBits: 64, format: 'binary64' } : null;
        consumedValues.push({ id: 'addr', bits: 32 }); consume(1); producedValues.push(resultType ? { bits, type: resultType } : { bits }); produce(1); memoryEffects.push({ space: 'linear-memory', memoryIndex: memory.memoryIndex, byteWidth, offset: memarg.offset, align: memarg.align, isWrite: false });
        possibleExceptions.push({ kind: 'linear-memory-oob', memoryIndex: memory.memoryIndex, condition: `effectiveAddress+${byteWidth}>memorySize` });
        break;
      }
      case 0x36: case 0x37: case 0x38: case 0x39: case 0x3a: case 0x3b: {
        const memarg = decodeWasmMemarg(bytecode, pos); pos = memarg.nextOffset;
        const memory = validateWasmMemoryInstruction(memoryContext, opcode, memarg.align, memarg.memoryIndex);
        const bits = (opcode === 0x37 || opcode === 0x39) ? 64 : 32; const byteWidth = opcode === 0x3a ? 1 : opcode === 0x3b ? 2 : bits / 8;
        mnemonic = opcode === 0x36 ? 'i32.store' : opcode === 0x37 ? 'i64.store' : opcode === 0x38 ? 'f32.store' : opcode === 0x39 ? 'f64.store' : 'store';
        const valType = opcode === 0x38 ? { kind: 'float', widthBits: 32, format: 'binary32' } : opcode === 0x39 ? { kind: 'float', widthBits: 64, format: 'binary64' } : null;
        consumedValues.push(valType ? { id: 'val', bits, type: valType } : { id: 'val', bits }, { id: 'addr', bits: 32 }); consume(2); memoryEffects.push({ space: 'linear-memory', memoryIndex: memory.memoryIndex, byteWidth, offset: memarg.offset, align: memarg.align, isWrite: true });
        possibleExceptions.push({ kind: 'linear-memory-oob', memoryIndex: memory.memoryIndex, condition: `effectiveAddress+${byteWidth}>memorySize` });
        break;
      }
      case 0x41: { const r = decodeSleb128(bytecode, pos); pos = r.nextOffset; mnemonic = 'i32.const'; producedValues.push({ bits: 32, constant: r.value }); produce(1); break; }
      case 0x42: { const r = decodeSleb128_64(bytecode, pos); pos = r.nextOffset; mnemonic = 'i64.const'; producedValues.push({ bits: 64, constant: r.value }); produce(1); break; }
      case 0x45: case 0x50: {
        const opBits = opcode === 0x50 ? 64 : 32;
        const zeroOrigin = createOriginSet({ operationIds: [opId], byteRanges: [{ start: instructionBase + opOffset, end: instructionBase + pos }] });
        budget.chargeOperation();
        budget.chargeValues(1);
        drafts.push({ frontendId:'wasm', frontendSemanticVersion:'1.0.0', profileId:wasmModule.vmSpecEdition, methodId, operationId:opId, bytecodeOffset:opOffset, opcode:opcode === 0x50 ? 0x42 : 0x41, mnemonic:opcode === 0x50 ? 'i64.const' : 'i32.const', consumedValues:[], producedValues:[{ bits:opBits, constant:opcode === 0x50 ? 0n : 0 }], locationReads:[], locationWrites:[], memoryEffects:[], callEffects:[], controlEffects:[], possibleExceptions:[], origin:zeroOrigin, completeness:'exact', unknownEffects:[], compare:null });
        opSeq++;
        opId = createVMOperationId(methodId, opOffset, opSeq);
        mnemonic = opcode === 0x50 ? 'i64.eqz' : 'i32.eqz'; compare = { predicate:'eq', signedness:null, operandBits:opBits, arity:2 };
        consumedValues.push({ id:'arg_0', bits:opBits }, { id:'arg_1', bits:opBits }); consume(1); producedValues.push({bits:32}); produce(1); break;
      }
      case 0x46: case 0x47: case 0x48: case 0x49: case 0x4a: case 0x4b: case 0x4c: case 0x4d: {
        const cmp = I32_COMPARE_OPS.get(opcode); if (!cmp) fail('wasm-compare-descriptor-missing');
        mnemonic = cmp.mnemonic; compare = { predicate:cmp.predicate, signedness:cmp.signedness, operandBits:32, arity:cmp.arity };
        for (let i=0;i<cmp.arity;i++) consumedValues.push({ id:`arg_${i}`, bits:32 }); consume(cmp.arity); producedValues.push({bits:32}); produce(1); break;
      }
      case 0x6a: case 0x6b: case 0x6c: case 0x6d: case 0x6e: case 0x6f: case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76: {
        const names = { 0x6a:'i32.add',0x6b:'i32.sub',0x6c:'i32.mul',0x6d:'i32.div_s',0x6e:'i32.div_u',0x6f:'i32.rem_s',0x70:'i32.rem_u',0x71:'i32.and',0x72:'i32.or',0x73:'i32.xor',0x74:'i32.shl',0x75:'i32.shr_s',0x76:'i32.shr_u' };
        mnemonic = names[opcode]; consumedValues.push({ id:'rhs',bits:32 },{ id:'lhs',bits:32 }); consume(2); producedValues.push({bits:32}); produce(1);
        if (opcode === 0x6d || opcode === 0x6e || opcode === 0x6f || opcode === 0x70) possibleExceptions.push({ kind: 'integer-divide-by-zero', condition: 'rhs==0' });
        if (opcode === 0x6d) possibleExceptions.push({ kind: 'integer-divide-overflow', condition: 'lhs==INT32_MIN&&rhs==-1' });
        break;
      }
      case 0x7c: case 0x7d: case 0x7e:
        mnemonic = opcode === 0x7c ? 'i64.add' : opcode === 0x7d ? 'i64.sub' : 'i64.mul'; consumedValues.push({id:'rhs',bits:64},{id:'lhs',bits:64}); consume(2); producedValues.push({bits:64}); produce(1); break;
      default: {
        const boundary = unsupportedInstructionBoundary(bytecode, pos, opcode);
        pos = boundary.nextOffset;
        mnemonic = opcode === 0x43 ? 'f32.const' : opcode === 0x44 ? 'f64.const' : `wasm_op_0x${opcode.toString(16)}`;
        if (boundary.complete && opcode === 0x43) {
          const dv = new DataView(bytecode.buffer, bytecode.byteOffset + opOffset + 1, 4);
          const rawBits = dv.getUint32(0, true);
          const floatValue = dv.getFloat32(0, true);
          producedValues.push({
            bits: 32,
            type: { kind: 'float', widthBits: 32, format: 'binary32' },
            constantBits: `0x${rawBits.toString(16).padStart(8, '0')}`,
            constantValue: Number.isNaN(floatValue) ? 'NaN' : Object.is(floatValue, -0) ? '-0' : floatValue,
          });
          produce(1);
        } else if (boundary.complete && opcode === 0x44) {
          const dv = new DataView(bytecode.buffer, bytecode.byteOffset + opOffset + 1, 8);
          const rawBits = dv.getBigUint64(0, true);
          const floatValue = dv.getFloat64(0, true);
          producedValues.push({
            bits: 64,
            type: { kind: 'float', widthBits: 64, format: 'binary64' },
            constantBits: `0x${rawBits.toString(16).padStart(16, '0')}`,
            constantValue: Number.isNaN(floatValue) ? 'NaN' : Object.is(floatValue, -0) ? '-0' : floatValue,
          });
          produce(1);
        }
        completeness = 'partial';
        unknownEffects.push({ category:'other', reason:`unsupported-opcode-0x${opcode.toString(16)}` });
        unknownEffects.push({
          category:'other',
          reason: boundary.complete
            ? 'semantic-lifting-stopped-after-unsupported-instruction'
            : 'unsupported-instruction-boundary-unresolved',
        });
        stoppedOnUnsupported = true;
        break;
      }
    }

    budget.chargeValues(consumedValues.length + producedValues.length - preChargedValues);
    const origin = createOriginSet({ operationIds: [opId], byteRanges: [{ start: instructionBase + opOffset, end: instructionBase + pos }] });
    drafts.push({ frontendId:'wasm', frontendSemanticVersion:'1.0.0', profileId:wasmModule.vmSpecEdition, methodId, operationId:opId, bytecodeOffset:opOffset, opcode, mnemonic, consumedValues, producedValues, locationReads, locationWrites, memoryEffects, callEffects, controlEffects, possibleExceptions, origin, completeness, unknownEffects, compare });
    if (stoppedOnUnsupported) break;
  }

  if (!stoppedOnUnsupported && controlStack.length !== 0) fail('wasm-missing-function-end');
  for (const { effect: c, cases, defaultHolder } of switchResolutions) {
    for (const { holder, index } of cases) c.targetOffsets[index] = holder.targetOffset;
    c.defaultTargetOffset = defaultHolder.targetOffset;
  }
  if (stoppedOnUnsupported) {
    // REG-WASM-EARLY-STOP-BRANCH: in `block; br 0; f32.const` the block end is
    // never reached, so BR has no target and is not exact. The same is true for
    // BR_IF, IF, and a target that is one of the dropped synthetic bundles.
    // Regression: tests/audit-track-07-managed-sandbox.test.mjs.
    const unresolved = (t) => t === null || t > bytecode.length;
    for (const draft of drafts) {
      if (!draft.controlEffects.some((c) => [c.targetOffset, c.falseTargetOffset, c.defaultTargetOffset, ...(c.targetOffsets ?? [])].some(unresolved))) continue;
      draft.completeness = 'partial';
      draft.unknownEffects.push({ category: 'other', reason: 'unresolved-branch-target-after-early-stop' });
    }
  }
  if (!stoppedOnUnsupported && syntheticDrafts.length) drafts.push(...syntheticDrafts);
  const bundles = drafts.map((d) => createVMEffectBundle(d, options));
  const aggregateCompleteness = bundles.some((b) => b.completeness === 'unknown') ? 'unknown' : bundles.some((b) => b.completeness === 'partial') ? 'partial' : bundles.some((b) => b.completeness === 'exact-with-intrinsic') ? 'exact-with-intrinsic' : 'exact';
  return createVMEffectFunction({ methodId, profileId: wasmModule.vmSpecEdition, frontendId:'wasm', bundles, entryState:{ params:funcType.params, locals:codeBody.locals }, exceptionRegions:[], aggregateCompleteness }, options);
}
