import { createValueId, deepFreeze, jsonSafe } from '../../core/identity/index.js';
import { appendTransform, createOriginSet, createTransformRecord, mergeOriginSets } from '../../core/identity/origin.js';
import { createSemanticCfg } from '../../semantics/cfg/index.js';
import { createSemanticIrFunction } from '../../semantics/ir/function.js';
import { createSemanticNode, createSemanticValue } from '../../semantics/ir/nodes.js';
import {
  createSemanticCallSummary,
  createSemanticIntrinsicSummary,
  createSemanticMachineType,
  createSemanticMemoryAccess,
  createSemanticVariableRef,
} from '../../semantics/ir/types.js';
import { buildSemanticSsa } from '../../semantics/ssa/build.js';
import { TypeConstraintGraph } from '../../analysis/types/graph.js';
import { createAnalysisStatus } from '../../analysis/status.js';
import {
  createFunctionSummary,
  createMemoryEffect,
  createUnknownCallEffect,
} from '../../analysis/summary/contract.js';
import { condenseCallGraph } from '../../analysis/summary/interprocedural.js';
import { expr, node, sourceOf } from '../../decompiler/ast/nodes.js';
import { printProgram, printExpression } from '../../decompiler/pretty/c.js';

export const MANAGED_BRIDGE_VERSION = '1.0.0';

function fail(code) { throw new TypeError(code); }

const MANAGED_UNARY_OPERATORS = new Set(['neg', 'not', 'clz', 'ctz', 'popcnt', 'trunc', 'zext', 'sext']);

function managedUnaryOperator(mnemonic) {
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  if (MANAGED_UNARY_OPERATORS.has(text)) return text;
  const wasm = /^(?:i32|i64)\.(clz|ctz|popcnt)$/.exec(text);
  if (wasm) return wasm[1];
  if (text === 'i32.wrap_i64' || /^conv\.i[124]$/.test(text) || /^int-to-(?:byte|char|short)$/.test(text) || /^(?:l2i|i2[bcs])$/.test(text)) return 'trunc';
  if (text === 'i64.extend_i32_s' || text === 'conv.i8' || text === 'i2l' || text === 'int-to-long') return 'sext';
  if (text === 'i64.extend_i32_u' || /^conv\.u[1248]$/.test(text)) return 'zext';
  return null;
}

const MANAGED_BINARY_MNEMONIC_RE = /^(?:[ilfd]|i32\.|i64\.|f32\.|f64\.)?(?:r?add|r?sub|mul|div|rem|and|or|xor|shl|shr|ushr|shr_s|shr_u|div_s|div_u|rem_s|rem_u)(?:$|[^a-z0-9])/;

function managedMnemonicIsBinary(mnemonic) {
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  if (!text) return false;
  if (text.includes('store') || text.includes('load')) return false;
  return MANAGED_BINARY_MNEMONIC_RE.test(text);
}

const MANAGED_COMPARE_MNEMONIC_TOKENS = new Set(['cmp', 'cmpl', 'cmpg', 'eqz', 'ceq', 'clt', 'cgt', 'eq', 'ne', 'lt', 'gt', 'le', 'ge']);

function managedMnemonicIsCompare(mnemonic) {
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  if (!text) return false;
  for (const token of text.split(/[^a-z0-9]+/)) {
    if (token && MANAGED_COMPARE_MNEMONIC_TOKENS.has(token)) return true;
  }
  return false;
}

function managedUnaryOperatorForNode(node, mnemonic) {
  const mnemonicOperator = managedUnaryOperator(mnemonic);
  if (node?.operator == null) return mnemonicOperator;
  if (!MANAGED_UNARY_OPERATORS.has(node.operator)) return null;
  if (mnemonicOperator && mnemonicOperator !== node.operator) return null;
  return node.operator;
}

const MANAGED_RIGHT_SHIFT_OPERATORS = new Set(['lshr', 'ashr']);

function managedRightShiftOperator(frontendId, mnemonic) {
  const frontend = typeof frontendId === 'string' ? frontendId.trim().toLowerCase() : '';
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  if (frontend === 'wasm') {
    if (/^i(?:32|64)\.shr_u$/.test(text)) return 'lshr';
    if (/^i(?:32|64)\.shr_s$/.test(text)) return 'ashr';
  } else if (frontend === 'jvm') {
    if (text === 'iushr' || text === 'lushr') return 'lshr';
    if (text === 'ishr' || text === 'lshr') return 'ashr';
  } else if (frontend === 'dex') {
    if (/^ushr-(?:int(?:\/(?:2addr|lit8))?|long(?:\/2addr)?)$/.test(text)) return 'lshr';
    if (/^shr-(?:int(?:\/(?:2addr|lit8))?|long(?:\/2addr)?)$/.test(text)) return 'ashr';
  } else if (frontend === 'cil') {
    if (text === 'shr.un') return 'lshr';
    if (text === 'shr') return 'ashr';
  }
  return null;
}

function managedRightShiftOperatorForNode(node, frontendId, mnemonic) {
  const mnemonicOperator = managedRightShiftOperator(frontendId, mnemonic);
  if (node?.operator == null || node.operator === 'shr') return mnemonicOperator;
  if (!MANAGED_RIGHT_SHIFT_OPERATORS.has(node.operator)) return null;
  if (mnemonicOperator && mnemonicOperator !== node.operator) return null;
  return node.operator;
}

const MANAGED_DIV_REM_OPERATORS = new Set(['div', 'rem', 'sdiv', 'udiv', 'smod', 'umod', 'srem', 'urem']);

function managedDivisionRemainderOperator(frontendId, mnemonic) {
  const frontend = typeof frontendId === 'string' ? frontendId.trim().toLowerCase() : '';
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  if (frontend === 'wasm') {
    if (/^i(?:32|64)\.div_u$/.test(text)) return 'udiv';
    if (/^i(?:32|64)\.div_s$/.test(text)) return 'sdiv';
    if (/^i(?:32|64)\.rem_u$/.test(text)) return 'urem';
    if (/^i(?:32|64)\.rem_s$/.test(text)) return 'srem';
  } else if (frontend === 'jvm') {
    if (text === 'idiv' || text === 'ldiv') return 'sdiv';
    if (text === 'irem' || text === 'lrem') return 'srem';
  } else if (frontend === 'dex') {
    if (text.startsWith('div-int') || text.startsWith('div-long')) return 'sdiv';
    if (text.startsWith('rem-int') || text.startsWith('rem-long')) return 'srem';
  } else if (frontend === 'cil') {
    if (text === 'div.un') return 'udiv';
    if (text === 'div') return 'sdiv';
    if (text === 'rem.un') return 'urem';
    if (text === 'rem') return 'srem';
  }
  return null;
}

function managedDivisionRemainderOperatorForNode(node, frontendId, mnemonic) {
  const mnemonicOperator = managedDivisionRemainderOperator(frontendId, mnemonic);
  if (node?.operator == null) return mnemonicOperator;
  if (node.operator === 'div') {
    return (mnemonicOperator === 'sdiv' || mnemonicOperator === 'udiv') ? mnemonicOperator : null;
  }
  if (node.operator === 'rem') {
    return (mnemonicOperator === 'srem' || mnemonicOperator === 'urem') ? mnemonicOperator : null;
  }
  if (node.operator === 'sdiv' || node.operator === 'udiv' || node.operator === 'srem' || node.operator === 'urem') {
    if (mnemonicOperator && mnemonicOperator !== node.operator) return null;
    return node.operator;
  }
  if (node.operator === 'smod' || node.operator === 'umod') {
    const canonical = node.operator === 'smod' ? 'srem' : 'urem';
    if (mnemonicOperator && mnemonicOperator !== canonical) return null;
    return canonical;
  }
  return null;
}

function managedBinaryOperator(frontendId, mnemonic) {
  const divRem = managedDivisionRemainderOperator(frontendId, mnemonic);
  if (divRem) return divRem;
  const shift = managedRightShiftOperator(frontendId, mnemonic);
  if (shift) return shift;
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  if (!text) return null;
  const m = /^(?:[ilfd]|i32\.|i64\.|f32\.|f64\.)?(r?add|r?sub|mul|and|or|xor|shl)(?:$|[^a-z0-9])/.exec(text);
  if (!m) return null;
  if (m[1] === 'radd') return 'add';
  if (m[1] === 'rsub') return 'sub';
  return m[1];
}

const MANAGED_COMPARE_OPERATORS = new Map([
  ['eq', { op: 'eq', signed: null, arity: 2 }],
  ['ne', { op: 'ne', signed: null, arity: 2 }],
  ['is-zero', { op: 'eq', signed: null, arity: 1 }],
  ['is-nonzero', { op: 'ne', signed: null, arity: 1 }],
  ['slt', { op: 'lt', signed: true, arity: 2 }],
  ['ult', { op: 'lt', signed: false, arity: 2 }],
  ['sle', { op: 'le', signed: true, arity: 2 }],
  ['ule', { op: 'le', signed: false, arity: 2 }],
  ['sgt', { op: 'gt', signed: true, arity: 2 }],
  ['ugt', { op: 'gt', signed: false, arity: 2 }],
  ['sge', { op: 'ge', signed: true, arity: 2 }],
  ['uge', { op: 'ge', signed: false, arity: 2 }],
]);

function managedWasmComparison(mnemonic) {
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  const match = /^i(?:32|64)\.(eqz|eq|ne|(?:lt|le|gt|ge)_[su])$/.exec(text);
  if (!match) return null;
  const operation = match[1];
  if (operation === 'eqz') return { op: 'eq', signed: null, arity: 1 };
  if (operation === 'eq' || operation === 'ne') return { op: operation, signed: null, arity: 2 };
  const relation = operation.slice(0, 2);
  return { op: relation, signed: operation.endsWith('_s'), arity: 2 };
}

function sameManagedComparison(a, b) {
  return a && b && a.op === b.op && a.signed === b.signed && a.arity === b.arity;
}

function legacyManagedComparison(mnemonic) {
  const text = typeof mnemonic === 'string' ? mnemonic.trim().toLowerCase() : '';
  const op = text.includes('eq') ? 'eq'
    : text.includes('ne') ? 'ne'
    : text.includes('le') ? 'le'
    : text.includes('ge') ? 'ge'
    : text.includes('lt') ? 'lt'
    : text.includes('gt') ? 'gt'
    : null;
  return op ? { op, signed: null, arity: 2 } : null;
}

function managedComparisonForNode(node, frontendId, mnemonic) {
  const hasCanonicalOperator = node?.operator != null;
  const canonical = typeof node?.operator === 'string'
    ? MANAGED_COMPARE_OPERATORS.get(node.operator) || null
    : null;
  const frontend = typeof frontendId === 'string' ? frontendId.trim().toLowerCase() : '';
  const wasm = frontend === 'wasm' ? managedWasmComparison(mnemonic) : null;

  if (hasCanonicalOperator) {
    if (!canonical || (wasm && !sameManagedComparison(canonical, wasm))) return null;
    return canonical;
  }
  if (frontend === 'wasm') return wasm;
  return legacyManagedComparison(mnemonic);
}

function safeIdent(s, fallback = 'value') {
  const x = String(s || '').replace(/^_+/, '').replace(/[^A-Za-z0-9_$]/g, '_').replace(/^([0-9])/, '_$1');
  return x || fallback;
}

function managedStateKey(variable) {
  if (!variable || typeof variable !== 'object') return null;
  if (typeof variable.key !== 'string' || !variable.key.trim()) return null;
  return variable.key.trim();
}

function isManagedOperandStackState(variable, frontendId) {
  const key = managedStateKey(variable);
  const frontend = typeof frontendId === 'string' ? frontendId.trim() : '';
  return key != null && frontend !== '' && key.startsWith(`vm:${frontend}:stack:`);
}

function managedStateIdent(variable, frontendId) {
  const key = managedStateKey(variable);
  if (!key) return null;
  const frontend = typeof frontendId === 'string' ? frontendId.trim() : '';
  const prefix = frontend ? `vm:${frontend}:` : '';
  const displayKey = prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key;
  const indexed = /^([A-Za-z][A-Za-z0-9_]*):([0-9]+)$/.exec(displayKey);
  if (indexed) return `${indexed[1]}_${indexed[2]}`;
  // Keep arbitrary canonical state keys injective after turning them into a C
  // identifier. Escaping every non-alphanumeric code point (including '$'
  // and '_') prevents distinct keys from collapsing through sanitization.
  let encoded = '';
  for (const ch of displayKey) {
    encoded += /^[A-Za-z0-9]$/.test(ch) ? ch : `$${ch.codePointAt(0).toString(16)}$`;
  }
  return encoded ? `state_${encoded}` : null;
}

function normalizeMachineType(t) {
  const kind = (t && t.kind) || 'bitvector';
  const widthBits = Number(t && (t.widthBits != null ? t.widthBits : t.bits));
  if (!Number.isSafeInteger(widthBits) || widthBits <= 0) fail('semantic-ir-invalid-width');
  if (kind === 'float') {
    return { kind, widthBits, format: t.format || (widthBits === 64 ? 'binary64' : 'binary32') };
  } else if (kind === 'address') {
    return { kind, widthBits, addressSpace: t.addressSpace || 'memory' };
  } else if (kind === 'predicate') {
    return { kind, widthBits };
  }
  return { kind: 'bitvector', widthBits };
}

// Type-elision contract (#8756): a VMEffect value entry with neither a type
// nor an explicit bit width has an unresolved machine type. It must never be
// fabricated as 32-bit complete; consumers demote to partial with an
// explicit machine-type-unresolved reason.
const UNRESOLVED_MACHINE_TYPE = Object.freeze({ kind: 'bitvector', widthBits: 32 });
const MACHINE_TYPE_NUMERIC_CODES = new Map([
  [0x7f, Object.freeze({ kind: 'bitvector', widthBits: 32 })],
  [0x7e, Object.freeze({ kind: 'bitvector', widthBits: 64 })],
  [0x7d, Object.freeze({ kind: 'float', widthBits: 32, format: 'binary32' })],
  [0x7c, Object.freeze({ kind: 'float', widthBits: 64, format: 'binary64' })],
]);
function resolveVMValueType(type, bits) {
  if (type == null) {
    const width = Number(bits);
    return Number.isSafeInteger(width) && width > 0 ? { kind: 'bitvector', widthBits: width } : null;
  }
  if (typeof type === 'number') {
    const mapped = MACHINE_TYPE_NUMERIC_CODES.get(type);
    if (mapped) return mapped;
    const width = Number(bits);
    return Number.isSafeInteger(width) && width > 0 ? { kind: 'bitvector', widthBits: width } : null;
  }
  const width = Number(type.widthBits != null ? type.widthBits : type.bits);
  return Number.isSafeInteger(width) && width > 0 ? type : null;
}
function machineTypeKey(t) {
  return `${t.kind}:${t.widthBits}:${t.format || ''}:${t.addressSpace || ''}`;
}

export function lowerVMEffectsToSemanticIr(vmEffectFunction, options = {}) {
  if (!vmEffectFunction || !Array.isArray(vmEffectFunction.bundles)) {
    fail('managed-bridge-invalid-function');
  }

  const bundles = vmEffectFunction.bundles;
  const methodId = vmEffectFunction.methodId;
  const frontendId = vmEffectFunction.frontendId;

  // Identify basic block boundaries: entry (0), branch targets, handler entries, and instructions following branches/returns
  const leaderOffsets = new Set([0]);
  const offsetToIndex = new Map();
  for (let i = 0; i < bundles.length; i++) {
    offsetToIndex.set(bundles[i].bytecodeOffset, i);
  }

  for (let i = 0; i < bundles.length; i++) {
    const b = bundles[i];
    for (const c of b.controlEffects) {
      if (c.targetOffset != null && offsetToIndex.has(c.targetOffset)) {
        leaderOffsets.add(c.targetOffset);
      }
      if (c.falseTargetOffset != null && offsetToIndex.has(c.falseTargetOffset)) {
        leaderOffsets.add(c.falseTargetOffset);
      }
      if (Array.isArray(c.targetOffsets)) {
        for (const t of c.targetOffsets) {
          if (offsetToIndex.has(t)) leaderOffsets.add(t);
        }
      }
      if (c.kind === 'branch' || c.kind === 'conditional-branch' || c.kind === 'switch' || c.kind === 'return' || c.kind === 'throw' || c.kind === 'trap') {
        if (i + 1 < bundles.length) {
          leaderOffsets.add(bundles[i + 1].bytecodeOffset);
        }
      }
    }
  }

  for (const exc of (vmEffectFunction.exceptionRegions || [])) {
    if (exc.handlerOffset != null && offsetToIndex.has(exc.handlerOffset)) {
      leaderOffsets.add(exc.handlerOffset);
    }
  }

  const sortedLeaderOffsets = [...leaderOffsets].sort((a, b) => a - b);
  const blockByOffset = new Map();
  const blockIndexById = new Map();
  for (let bi = 0; bi < sortedLeaderOffsets.length; bi++) {
    const off = sortedLeaderOffsets[bi];
    const blockId = `bb_0x${off.toString(16)}`;
    blockByOffset.set(off, blockId);
    blockIndexById.set(blockId, bi);
  }

  let currentBlockNodeIds = [];
  const irBlocks = [];
  const allNodes = [];
  const allValues = [];
  let nodeCounter = 0;
  let valCounter = 0;

  function makeValue(machineType, origin, definitionNodeId, metadata = null) {
    valCounter++;
    const vid = createValueId({
      functionId: methodId,
      canonicalDefinitionIdentity: `val_${valCounter}`,
    });
    const valInput = {
      id: vid,
      kind: 'definition',
      machineType: createSemanticMachineType(normalizeMachineType(machineType)),
      definitionNodeId,
      origin,
    };
    if (metadata != null) valInput.metadata = metadata;
    const val = createSemanticValue(valInput);
    if (metadata?.reason !== 'machine-type-unresolved') valueTypeByValueId.set(val.id, val.machineType);
    allValues.push(val);
    return val;
  }

  const blockBundlesMap = new Map();
  for (const off of sortedLeaderOffsets) {
    blockBundlesMap.set(blockByOffset.get(off), []);
  }

  let currentLeader = 0;
  for (const b of bundles) {
    if (leaderOffsets.has(b.bytecodeOffset)) {
      currentLeader = b.bytecodeOffset;
    }
    const blkId = blockByOffset.get(currentLeader);
    blockBundlesMap.get(blkId).push(b);
  }

  const evalStack = [];
  const valueTypeByValueId = new Map();
  let fabricatedValueType = false;

  for (const [blkId, blkBundles] of blockBundlesMap.entries()) {
    currentBlockNodeIds = [];

    for (let bi = 0; bi < blkBundles.length; bi++) {
      const b = blkBundles[bi];
      const nodeOrigin = appendTransform(b.origin, createTransformRecord({
        passId: 'managed-bridge',
        passVersion: MANAGED_BRIDGE_VERSION,
        ruleId: `vm-effect-lower-${frontendId}`,
        proofKind: 'vm-semantics-preservation',
        consumedEntityIds: [b.operationId],
      }));

      // 1. Process location reads (e.g. locals/registers/stack)
      let bundleFabricated = false;
      const readValues = [];
      for (const r of b.locationReads) {
        nodeCounter++;
        const readNodeId = `node_${nodeCounter}`;
        let readType = resolveVMValueType(r.type, r.bits);
        const readUnresolved = readType == null;
        if (readUnresolved) {
          readType = UNRESOLVED_MACHINE_TYPE;
          bundleFabricated = true;
          fabricatedValueType = true;
        }
        const val = makeValue(readType, nodeOrigin, readNodeId, readUnresolved ? { reason: 'machine-type-unresolved' } : null);
        const node = createSemanticNode({
          id: readNodeId,
          blockId: blkId,
          kind: 'state-read',
          inputs: [],
          outputs: [val.id],
          variable: createSemanticVariableRef({
            key: `vm:${frontendId}:${r.kind}:${r.index ?? r.name ?? '0'}`,
            kind: 'logical-state',
            scope: 'function',
            physicalIdentity: `${r.kind}:${r.index ?? r.name ?? '0'}`,
          }),
          origin: nodeOrigin,
          sourceEffectIds: [b.operationId],
          ...(readUnresolved ? { completeness: 'partial', unknown: { reason: 'machine-type-unresolved', categories: ['types'] } } : {}),
        });
        allNodes.push(node);
        currentBlockNodeIds.push(node.id);
        readValues.push(val.id);
        evalStack.push(val.id);
      }

      // 2. Process consumed values
      const consumedInputs = [];
      const numConsumed = (b.consumedValues || []).length;
      for (let ci = numConsumed - 1; ci >= 0; ci--) {
        const cv = b.consumedValues[ci];
        if (cv && cv.constant != null) {
          nodeCounter++;
          const constNodeId = `node_${nodeCounter}`;
          let cvType = resolveVMValueType(cv.type, cv.bits);
          let cvMeta = { constant: String(cv.constant) };
          if (cvType == null) {
            cvType = UNRESOLVED_MACHINE_TYPE;
            cvMeta = { ...cvMeta, reason: 'machine-type-unresolved' };
            bundleFabricated = true;
            fabricatedValueType = true;
          }
          const constVal = makeValue(cvType, nodeOrigin, constNodeId, cvMeta);
          const constNode = createSemanticNode({
            id: constNodeId,
            blockId: blkId,
            kind: 'const',
            inputs: [],
            outputs: [constVal.id],
            origin: nodeOrigin,
            sourceEffectIds: [b.operationId],
          });
          allNodes.push(constNode);
          currentBlockNodeIds.push(constNode.id);
          consumedInputs.unshift(constVal.id);
          continue;
        }
        if (evalStack.length > 0) {
          consumedInputs.unshift(evalStack.pop());
        } else {
          valCounter++;
          const entryVid = createValueId({
            functionId: methodId,
            canonicalDefinitionIdentity: `entry_${valCounter}`,
          });
          const cvType = resolveVMValueType(cv.type, cv.bits);
          const entryVal = createSemanticValue({
            id: entryVid,
            kind: 'entry',
            machineType: createSemanticMachineType(normalizeMachineType(cvType ?? UNRESOLVED_MACHINE_TYPE)),
            origin: nodeOrigin,
          });
          allValues.push(entryVal);
          if (cvType != null) valueTypeByValueId.set(entryVal.id, entryVal.machineType);
          else {
            bundleFabricated = true;
            fabricatedValueType = true;
          }
          consumedInputs.unshift(entryVal.id);
        }
      }

      // 3. Process primary operation effects
      nodeCounter++;
      const mainNodeId = `node_${nodeCounter}`;
      let opOutputs = [];
      if (b.producedValues && b.producedValues.length > 0) {
        const producedTypes = b.producedValues.map((p) => resolveVMValueType(p.type, p.bits));
        if ((producedTypes.some((t) => t == null) || /^(?:dup)/.test(b.mnemonic || ''))
          && !(b.memoryEffects?.length || b.callEffects?.length || b.controlEffects?.length)) {
          const sources = [...readValues, ...consumedInputs];
          const sourceTypes = sources.map((id) => valueTypeByValueId.get(id));
          let propagate = sources.length > 0 && sourceTypes.every((t) => t != null);
          if (propagate) {
            const key = machineTypeKey(sourceTypes[0]);
            propagate = sourceTypes.every((t) => machineTypeKey(t) === key);
          }
          if (propagate) {
            for (let ti = 0; ti < producedTypes.length; ti++) {
              if (producedTypes[ti] == null || /^(?:dup)/.test(b.mnemonic || '')) producedTypes[ti] = sourceTypes[0];
            }
          }
        }
        for (let pi = 0; pi < b.producedValues.length; pi++) {
          const p = b.producedValues[pi];
          let producedType = producedTypes[pi];
          let metadata = p.constant != null ? { constant: String(p.constant) } : null;
          if (producedType == null) {
            producedType = UNRESOLVED_MACHINE_TYPE;
            metadata = { ...(metadata ?? {}), reason: 'machine-type-unresolved' };
            bundleFabricated = true;
            fabricatedValueType = true;
          }
          const v = makeValue(producedType, nodeOrigin, mainNodeId, metadata);
          opOutputs.push(v.id);
          evalStack.push(v.id);
        }
      }

      const allInputs = [...readValues, ...consumedInputs];

      let nodeKind = 'unary';
      let targets = [];
      if (b.completeness === 'unknown') {
        nodeKind = 'barrier';
      } else if (b.memoryEffects && b.memoryEffects.length > 0) {
        nodeKind = b.memoryEffects[0].isWrite ? 'store' : 'load';
      } else if (b.callEffects && b.callEffects.length > 0) {
        nodeKind = 'call';
      } else if (b.controlEffects && b.controlEffects.length > 0) {
        const c = b.controlEffects[0];
        if (c.kind === 'return') nodeKind = 'return';
        else if (c.kind === 'branch') {
          nodeKind = 'branch';
          if (c.targetOffset != null) {
            targets.push(blockByOffset.get(c.targetOffset) || `bb_0x${c.targetOffset.toString(16)}`);
          }
        } else if (c.kind === 'conditional-branch') {
          nodeKind = 'conditional-branch';
          if (c.targetOffset != null) {
            targets.push(blockByOffset.get(c.targetOffset) || `bb_0x${c.targetOffset.toString(16)}`);
          }
          if (c.falseTargetOffset != null) {
            targets.push(blockByOffset.get(c.falseTargetOffset) || `bb_0x${c.falseTargetOffset.toString(16)}`);
          } else {
            const currentIdx = blockIndexById.get(blkId) ?? -1;
            if (currentIdx >= 0 && currentIdx + 1 < sortedLeaderOffsets.length) {
              targets.push(blockByOffset.get(sortedLeaderOffsets[currentIdx + 1]));
            }
          }
        } else if (c.kind === 'switch') {
          nodeKind = 'switch';
          if (Array.isArray(c.targetOffsets)) {
            for (const to of c.targetOffsets) {
              targets.push(blockByOffset.get(to) || `bb_0x${to.toString(16)}`);
            }
          }
          if (!targets.length) targets.push(blkId);
        } else if (c.kind === 'trap' || c.kind === 'throw') {
          nodeKind = 'trap';
        } else {
          nodeKind = 'barrier';
        }
      } else if (b.opcode != null || b.mnemonic) {
        const mn = (b.mnemonic || '').toLowerCase();
        if (managedMnemonicIsBinary(mn)) {
          nodeKind = 'binary';
        } else if (managedMnemonicIsCompare(mn)) {
          nodeKind = 'compare';
        } else if (mn.includes('const') || /^(?:ldc|ldnull|ldstr|ldtoken|iconst|lconst|fconst|aconst|bipush|sipush)/.test(mn)) {
          nodeKind = 'const';
        } else if ((mn === 'select' || b.opcode === 0x1b) && allInputs.length === 3 && opOutputs.length === 1) {
          nodeKind = 'select';
        } else if (/^(?:dup)/.test(mn) && allInputs.length === 1 && opOutputs.length >= 2) {
          nodeKind = 'copy';
        } else if (readValues.length > 0 && opOutputs.length > 0) {
          nodeKind = 'copy';
        } else {
          nodeKind = opOutputs.length > 0 ? 'unary' : 'barrier';
        }
      }

      const completeness = b.completeness === 'exact' ? 'complete' : b.completeness === 'unknown' ? 'unknown' : 'partial';
      const mnLower = (b.mnemonic || '').toLowerCase();
      const nodeInputs = nodeKind === 'select' && allInputs.length === 3
        ? [allInputs[2], allInputs[0], allInputs[1]]
        : (nodeKind === 'binary' && mnLower.startsWith('rsub-') && allInputs.length === 2
          ? [allInputs[1], allInputs[0]]
          : allInputs);
      const nodePayload = {
        id: mainNodeId,
        blockId: blkId,
        kind: nodeKind,
        inputs: nodeInputs,
        outputs: opOutputs,
        origin: nodeOrigin,
        sourceEffectIds: [b.operationId],
        completeness,
      };
      if (nodeKind === 'copy' && /^(?:dup)/.test(b.mnemonic || '') && allInputs.length === 1 && opOutputs.length >= 2) {
        nodePayload.attributes = {
          stackManipulation: 'dup',
          duplicatedValueId: allInputs[0],
          duplicateValueIds: opOutputs,
        };
      }

      if (completeness !== 'complete') {
        nodePayload.unknown = {
          reason: b.unknownEffects?.[0]?.reason || (b.completeness === 'unknown' ? 'unknown-vm-effect' : 'partial-vm-effect'),
          categories: b.unknownEffects?.[0]?.categories || ['other'],
        };
      }

      if (bundleFabricated && nodePayload.completeness === 'complete') {
        nodePayload.completeness = 'partial';
        nodePayload.unknown = { reason: 'machine-type-unresolved', categories: ['types'] };
      }

      if (targets.length > 0) {
        nodePayload.targets = targets;
      }

      if (nodeKind === 'call' && b.callEffects?.[0]) {
        const ce = b.callEffects[0];
        const isComplete = !ce.unresolved && ce.target;
        nodePayload.call = createSemanticCallSummary({
          targetEntityIds: ce.target ? [String(ce.target)] : [],
          arguments: allInputs,
          returns: opOutputs,
          memoryRead: { scope: isComplete ? 'none' : 'all', addressSpaces: isComplete ? undefined : ['memory'] },
          memoryWrite: { scope: isComplete ? 'none' : 'all', addressSpaces: isComplete ? undefined : ['memory'] },
          determinism: 'input-dependent',
          noreturn: false,
          mayThrow: isComplete ? false : 'unknown',
          summarySource: `vm-effect-${frontendId}`,
          completeness: isComplete ? 'complete' : 'partial',
          unknownEffects: isComplete ? null : {
            reason: `unresolved-managed-call:${ce.dispatchKind || 'unknown'}`,
            categories: ['other'],
          },
        });
      }

      if ((nodeKind === 'load' || nodeKind === 'store') && b.memoryEffects?.[0]) {
        const me = b.memoryEffects[0];
        nodePayload.memory = createSemanticMemoryAccess({
          addressSpace: me.space || 'memory',
          addressValueId: allInputs[0] || 'val_1',
          widthBits: (me.byteWidth || 4) * 8,
          endian: 'little',
          alignment: 1,
        });
      }

      if (nodeKind === 'binary') {
        const binaryOp = managedBinaryOperator(frontendId, b.mnemonic);
        if (binaryOp) {
          nodePayload.operator = binaryOp;
        } else if (nodePayload.completeness === 'complete') {
          nodePayload.completeness = 'partial';
          nodePayload.unknown = { reason: 'managed-binary-operator-unresolved', categories: ['other'] };
        }
      }

      if (b.mnemonic) {
        nodePayload.metadata = { mnemonic: b.mnemonic, opcode: b.opcode };
      }

      const mainNode = createSemanticNode(nodePayload);
      allNodes.push(mainNode);
      currentBlockNodeIds.push(mainNode.id);

      // 4. Process location writes
      for (let wi = 0; wi < b.locationWrites.length; wi++) {
        const w = b.locationWrites[wi];
        nodeCounter++;
        const writeNodeId = `node_${nodeCounter}`;
        let writeInput = opOutputs[wi] || (opOutputs.length > 0 ? opOutputs[0] : (evalStack.length > 0 ? evalStack[evalStack.length - 1] : readValues[0]));
        if (!writeInput) {
          valCounter++;
          const synthVid = createValueId({
            functionId: methodId,
            canonicalDefinitionIdentity: `entry_${valCounter}`,
          });
          const wType = resolveVMValueType(w.type, w.bits);
          const synthVal = createSemanticValue({
            id: synthVid,
            kind: 'entry',
            machineType: createSemanticMachineType(normalizeMachineType(wType ?? UNRESOLVED_MACHINE_TYPE)),
            origin: nodeOrigin,
          });
          allValues.push(synthVal);
          if (wType != null) valueTypeByValueId.set(synthVal.id, synthVal.machineType);
          else {
            bundleFabricated = true;
            fabricatedValueType = true;
          }
          writeInput = synthVal.id;
        }
        const writeNode = createSemanticNode({
          id: writeNodeId,
          blockId: blkId,
          kind: 'state-write',
          inputs: [writeInput],
          outputs: [],
          variable: createSemanticVariableRef({
            key: `vm:${frontendId}:${w.kind}:${w.index ?? w.name ?? '0'}`,
            kind: 'logical-state',
            scope: 'function',
            physicalIdentity: `${w.kind}:${w.index ?? w.name ?? '0'}`,
          }),
          origin: nodeOrigin,
          sourceEffectIds: [b.operationId],
          ...(bundleFabricated ? { completeness: 'partial', unknown: { reason: 'machine-type-unresolved', categories: ['types'] } } : {}),
        });
        allNodes.push(writeNode);
        currentBlockNodeIds.push(writeNode.id);
      }
    }

    irBlocks.push({
      id: blkId,
      nodeIds: currentBlockNodeIds,
      origin: createOriginSet({ parentEntityIds: [methodId] }),
    });
  }

  const isComplete = vmEffectFunction.aggregateCompleteness === 'exact' && !fabricatedValueType;
  const unknowns = [];
  if (!isComplete) {
    const collectedReasons = new Set();
    for (const b of bundles) {
      if (b.unknownEffects) {
        for (const u of b.unknownEffects) {
          if (u.reason) collectedReasons.add(u.reason);
        }
      }
    }
    if (fabricatedValueType) collectedReasons.add('machine-type-unresolved');
    if (collectedReasons.size === 0) collectedReasons.add('partial-vm-effects');
    for (const reason of collectedReasons) {
      unknowns.push({ reason, categories: ['other'] });
    }
  }

  const semanticIr = createSemanticIrFunction({
    functionId: methodId,
    entryBlockId: blockByOffset.get(0) || 'bb_0x0',
    blocks: irBlocks,
    nodes: allNodes,
    values: allValues,
    completeness: isComplete ? 'complete' : 'partial',
    unknowns,
    origin: vmEffectFunction.origin,
  }, options);

  // Construct Semantic CFG
  const cfgBlocks = irBlocks.map((b, idx) => {
    const leaderOff = sortedLeaderOffsets[idx];
    const blkBundles = blockBundlesMap.get(b.id) || [];
    const successors = [];
    let hasUncondBranch = false;
    let hasReturn = false;
    let hasExplicitCondFalse = false;

    for (const bun of blkBundles) {
      for (const ctrl of bun.controlEffects) {
        if (ctrl.kind === 'branch' && ctrl.targetOffset != null) {
          const targetBlk = blockByOffset.get(ctrl.targetOffset);
          if (targetBlk) {
            successors.push({ to: targetBlk, kind: 'branch' });
            hasUncondBranch = true;
          }
        } else if (ctrl.kind === 'conditional-branch') {
          if (ctrl.targetOffset != null) {
            const targetBlk = blockByOffset.get(ctrl.targetOffset);
            if (targetBlk) {
              successors.push({ to: targetBlk, kind: 'conditional-true' });
            }
          }
          const falseBlk = ctrl.falseTargetOffset != null
            ? blockByOffset.get(ctrl.falseTargetOffset)
            : (idx + 1 < irBlocks.length ? irBlocks[idx + 1].id : null);
          if (falseBlk) {
            successors.push({ to: falseBlk, kind: 'conditional-false' });
            if (ctrl.falseTargetOffset != null) hasExplicitCondFalse = true;
          }
        } else if (ctrl.kind === 'switch' && Array.isArray(ctrl.targetOffsets)) {
          for (let ti = 0; ti < ctrl.targetOffsets.length; ti++) {
            const tgt = ctrl.targetOffsets[ti];
            if (blockByOffset.has(tgt)) {
              successors.push({ to: blockByOffset.get(tgt), kind: 'switch-case' });
            }
          }
        } else if (ctrl.kind === 'return' || ctrl.kind === 'throw' || ctrl.kind === 'trap') {
          hasReturn = true;
        }
      }
    }

    // Add fallthrough edge if not unconditional branch or return
    if (!hasUncondBranch && !hasReturn && !hasExplicitCondFalse && idx + 1 < irBlocks.length) {
      if (!successors.some((s) => s.to === irBlocks[idx + 1].id)) {
        successors.push({ to: irBlocks[idx + 1].id, kind: 'fallthrough' });
      }
    }

    // Add exception edges if covered by an exception region
    for (const exc of (vmEffectFunction.exceptionRegions || [])) {
      if (leaderOff >= exc.startOffset && leaderOff < exc.endOffset) {
        if (exc.handlerOffset != null && blockByOffset.has(exc.handlerOffset)) {
          const hId = blockByOffset.get(exc.handlerOffset);
          if (hId !== b.id && !successors.some((s) => s.to === hId && s.kind === 'exception')) {
            successors.push({ to: hId, kind: 'exception' });
          }
        }
      }
    }

    return {
      id: b.id,
      successors,
    };
  });

  const semanticCfg = createSemanticCfg({
    functionId: methodId,
    entryBlockId: blockByOffset.get(0) || 'bb_0x0',
    blocks: cfgBlocks,
  }, options);

  // Build SSA
  const semanticSsa = buildSemanticSsa(semanticIr, semanticCfg, options);

  return deepFreeze({
    methodId,
    frontendId,
    semanticIr,
    cfg: semanticCfg,
    ssa: semanticSsa,
    exceptionRegions: vmEffectFunction.exceptionRegions || [],
  });
}

/**
 * Phase 9 Solver-backed Verification Hook
 * Connects to Phase 9 SolverBackend contract when provided, or returns accurate deferred status.
 */
export function queryManagedSymbolicVerification(methodId, options = {}) {
  const backend = options.backend || (options.registry?.getDefaultBackend ? options.registry.getDefaultBackend() : null);
  if (!backend) {
    return deepFreeze({
      status: 'deferred',
      reason: 'managed-solver-backend-unbound',
      methodId: String(methodId || ''),
      details: 'Solver-backed verification requires an explicit SolverBackend instance registered or provided in options.backend.',
    });
  }
  if (!options.formulas && !options.constraints && !options.assertions) {
    return deepFreeze({
      status: 'deferred',
      reason: 'managed-symbolic-formulas-unspecified',
      methodId: String(methodId || ''),
      backendId: backend.id,
      details: 'Managed method verification requires symbolic formulas or constraint inputs to query the solver backend.',
    });
  }
  const session = options.session || (typeof backend.createSession === 'function' ? backend.createSession(options) : null);
  return Object.freeze({
    status: 'connected',
    backendId: backend.id,
    methodId: String(methodId || ''),
    session,
  });
}

/**
 * Phase 10 Runtime Providers Hook
 * Connects to Phase 10 RuntimeProvider contract when provided with module identity evidence, or returns accurate deferred status.
 */
export function queryManagedRuntimeProvider(methodId, options = {}) {
  const platform = options.platform || options.runtimePlatform;
  const provider = options.provider || (platform?.current ? platform.current : (platform?.provider ? platform.provider(options.providerId) : null));
  if (!provider) {
    return deepFreeze({
      status: 'deferred',
      reason: 'managed-runtime-provider-unbound',
      methodId: String(methodId || ''),
      details: 'Live runtime inspection requires an attached RuntimeProvider or RuntimeProviderPlatform session with evidence-bound module identity.',
    });
  }
  if (!options.moduleEvidence && !options.sessionBinding && !options.evidence) {
    return deepFreeze({
      status: 'deferred',
      reason: 'managed-runtime-identity-evidence-missing',
      methodId: String(methodId || ''),
      providerId: provider.id || provider.providerId || 'unknown',
      details: 'Managed method inspection requires evidence-bound module identity before binding to live runtime frames.',
    });
  }
  return Object.freeze({
    status: 'connected',
    providerId: provider.id || provider.providerId,
    methodId: String(methodId || ''),
    provider,
  });
}

/**
 * M4 — Build Type Constraint Graph with explicit authority separation.
 */
export function buildManagedTypeConstraintGraph(methodInfo, options = {}) {
  const graph = new TypeConstraintGraph({ snapshotId: options.snapshotId || 'managed-types-v1' });
  const methodId = methodInfo.methodId || methodInfo.id || 'method_0';

  // 1. Authoritative metadata -> Hard constraints
  if (methodInfo.returnType || methodInfo.returnDescriptor) {
    const returnType = methodInfo.returnType || methodInfo.returnDescriptor;
    graph.addHardConstraint({
      kind: 'runtime-metadata-type',
      origin: 'binary-evidence',
      claim: {
        layer: 'nominal',
        entityId: `${methodId}:return`,
        descriptor: { kind: 'nominal', name: String(returnType) },
      },
      evidenceIds: [String(methodId)],
    });
  }

  if (Array.isArray(methodInfo.paramTypes || methodInfo.params)) {
    const params = methodInfo.paramTypes || methodInfo.params;
    for (let i = 0; i < params.length; i++) {
      const pType = params[i];
      if (pType == null) continue;
      graph.addHardConstraint({
        kind: 'runtime-metadata-type',
        origin: 'binary-evidence',
        claim: {
          layer: 'nominal',
          entityId: `${methodId}:param_${i}`,
          descriptor: { kind: typeof pType === 'object' ? (pType.kind || 'primitive') : 'nominal', name: String(pType.name || pType) },
        },
        evidenceIds: [String(methodId)],
      });
    }
  }

  // 2. Debug metadata / heuristics -> Soft evidence (never elevated to hard constraints)
  if (Array.isArray(methodInfo.debugLocalVariables)) {
    for (const d of methodInfo.debugLocalVariables) {
      if (d && typeof d === 'object' && (d.name || d.signature || d.type)) {
        graph.addSoftEvidence({
          kind: 'signature-candidate',
          origin: 'heuristic',
          claim: {
            layer: 'nominal',
            entityId: `${methodId}:local_${d.slot ?? d.index ?? 0}`,
            descriptor: { kind: 'debug-inferred', name: String(d.signature || d.type || 'unknown'), debugName: d.name },
          },
          weight: 0.85,
          reason: 'debug-symbol-table',
          evidenceIds: [String(methodId)],
        });
      }
    }
  }

  return graph;
}

/**
 * M4 — Build Managed Method Summary.
 */
export function buildManagedMethodSummary(loweredOrFunction, options = {}) {
  let lowered = loweredOrFunction;
  if (loweredOrFunction && Array.isArray(loweredOrFunction.bundles)) {
    lowered = lowerVMEffectsToSemanticIr(loweredOrFunction, options);
  }
  const methodId = lowered.methodId || 'method_0';
  const semanticIr = lowered.semanticIr;
  const cfg = lowered.cfg;

  const directCalls = [];
  const dynamicCalls = [];
  const externalCalls = [];
  const memoryReads = [];
  const memoryWrites = [];
  const unknownCallEffects = [];
  const thrownExceptions = [];
  let hasLanguageThrow = false;

  for (const node of semanticIr.nodes) {
    if (node.kind === 'call' && node.call) {
      const call = node.call;
      const candidates = call.targetEntityIds || [];
      const isComplete = call.completeness === 'complete' && candidates.length === 1;
      if (isComplete) {
        directCalls.push({
          target: candidates[0],
          dispatchKind: 'direct',
          unresolved: false,
          nodeId: node.id,
        });
      } else {
        const isExternal = candidates.some((c) => {
          const lc = String(c).toLowerCase();
          return lc.includes('jni') || lc.includes('host') || lc.includes('import') || lc.includes('native') || lc.includes('pinvoke');
        });
        if (isExternal) {
          externalCalls.push({
            target: candidates[0] || 'external',
            dispatchKind: 'external',
            unresolved: true,
            nodeId: node.id,
          });
          unknownCallEffects.push(createUnknownCallEffect({
            callSiteId: node.id,
            reason: 'unresolved-target',
            targetEntityIds: candidates,
            evidenceIds: [node.id],
          }));
        } else {
          dynamicCalls.push({
            targets: candidates,
            dispatchKind: 'dynamic',
            unresolved: true,
            nodeId: node.id,
          });
          unknownCallEffects.push(createUnknownCallEffect({
            callSiteId: node.id,
            reason: 'indirect-incomplete-target-set',
            targetEntityIds: candidates,
            evidenceIds: [node.id],
          }));
        }
      }
    } else if (node.kind === 'load') {
      memoryReads.push(createMemoryEffect({
        regionKind: 'unknown',
        broad: true,
        addressSpaces: [node.memory?.addressSpace || 'memory'],
        source: 'proven-summary',
        evidenceIds: [node.id],
      }));
    } else if (node.kind === 'store') {
      memoryWrites.push(createMemoryEffect({
        regionKind: 'unknown',
        broad: true,
        addressSpaces: [node.memory?.addressSpace || 'memory'],
        source: 'proven-summary',
        evidenceIds: [node.id],
      }));
    } else if (node.kind === 'trap') {
      // A language-level throw keeps its identity through the bridge (#7311):
      // the lowering stamps metadata.exceptionThrow and keeps the thrown
      // operand as the node's input, so the summary can name it instead of
      // collapsing it into a generic runtime trap.
      const languageThrow = node.metadata?.exceptionThrow === true;
      thrownExceptions.push({
        kind: languageThrow ? 'throw' : 'trap',
        nodeId: node.id,
        thrownValueId: languageThrow ? (node.inputs?.[0] ?? null) : null,
      });
      if (languageThrow) hasLanguageThrow = true;
    }
  }

  const hasExceptionEdges = cfg.blocks.some((b) => (b.successors || []).some((s) => s.kind === 'exception'));
  const completeness = (unknownCallEffects.length > 0 || hasLanguageThrow) ? 'partial' : 'complete';

  if (unknownCallEffects.length > 0) {
    const unknownEvidence = unknownCallEffects.map((u) => u.callSiteId);
    memoryWrites.push(createMemoryEffect({
      regionKind: 'unknown',
      broad: true,
      addressSpaces: ['memory'],
      source: 'unknown-call-fallback',
      evidenceIds: unknownEvidence,
    }));
    memoryReads.push(createMemoryEffect({
      regionKind: 'unknown',
      broad: true,
      addressSpaces: ['memory'],
      source: 'unknown-call-fallback',
      evidenceIds: unknownEvidence,
    }));
  }

  const status = createAnalysisStatus({
    snapshotId: options.snapshotId || 'managed-summary-v1',
    analyzerId: 'managed.method.summary',
    analyzerVersion: '1.0.0',
    completeness,
    stopReason: completeness === 'complete' ? null : 'evidence-missing',
  });

  const summary = createFunctionSummary({
    functionId: methodId,
    status,
    memoryReadRegions: memoryReads,
    memoryWriteRegions: memoryWrites,
    unknownCallEffects,
  });

  return deepFreeze({
    methodId,
    summary,
    directCalls,
    dynamicCalls,
    externalCalls,
    thrownExceptions,
    hasExceptionEdges,
    completeness,
  });
}

/**
 * M4 — Interprocedural analysis across managed methods.
 */
export function analyzeManagedInterprocedural(methods, options = {}) {
  const methodMap = new Map();
  for (const m of methods) {
    const sum = buildManagedMethodSummary(m, options);
    methodMap.set(sum.methodId, sum);
  }

  const roots = [...methodMap.keys()];
  const successorsOf = (id) => {
    const entry = methodMap.get(id);
    if (!entry) return [];
    return entry.directCalls.map((c) => c.target).filter((t) => methodMap.has(t));
  };

  const { components, truncated } = condenseCallGraph(roots, successorsOf, options);

  return deepFreeze({
    components,
    truncated,
    summaries: methodMap,
  });
}

function jvmReferenceConstantExpr(metadata, bits) {
  if (typeof metadata?.constant !== 'string') return null;
  if (metadata.valueType === 'string') {
    return expr.variable(JSON.stringify(metadata.constant), bits);
  }
  const intrinsic = {
    class: 'jvm_class_ref',
    'method-handle': 'jvm_method_handle_ref',
    'method-type': 'jvm_method_type_ref',
  }[metadata.valueType];
  return intrinsic
    ? expr.intrinsic(intrinsic, [expr.variable(JSON.stringify(metadata.constant), bits)], bits)
    : null;
}

/**
 * M5 — Shared Managed Decompiler.
 * Uses shared decompiler AST and printProgram to produce clean, semantically structured pseudo-C.
 */
export function decompileManagedMethod(loweredOrFunction, options = {}) {
  let lowered = loweredOrFunction;
  if (loweredOrFunction && Array.isArray(loweredOrFunction.bundles)) {
    lowered = lowerVMEffectsToSemanticIr(loweredOrFunction, options);
  }
  const methodId = lowered.methodId || 'managed_method';
  const frontendId = lowered.frontendId || 'wasm';
  const semanticIr = lowered.semanticIr;
  const cfg = lowered.cfg;
  const ssa = lowered.ssa;

  const nodeMap = new Map();
  for (const n of semanticIr.nodes) nodeMap.set(n.id, n);

  const valueMap = new Map();
  for (const v of semanticIr.values) valueMap.set(v.id, v);

  const exprMemo = new Map();

  function safeBigIntConstant(raw) {
    if (typeof raw === 'bigint') return raw;
    if (typeof raw === 'number') return Number.isSafeInteger(raw) ? BigInt(raw) : null;
    if (typeof raw === 'string' && /^-?(?:0x[0-9a-f]+|\d+)$/i.test(raw.trim())) {
      try { return BigInt(raw.trim()); } catch { return null; }
    }
    return null;
  }

  const visiting = new Set();
  function buildValueExpr(valId, depth = 0) {
    if (exprMemo.has(valId)) return exprMemo.get(valId);
    const val = valueMap.get(valId);
    if (!val) return expr.variable(`v_${valId}`);
    if (depth > 64 || visiting.has(valId)) {
      return expr.variable(safeIdent(val.id || `v_${valId}`), val.machineType?.widthBits || 32);
    }

    // Metadata authority first (#8028): a value carrying an explicit
    // constant/string/null fact renders from that fact regardless of the
    // defining node's shape — a zero-input unary must not fabricate `(0)`
    // from a value whose authority was published by the frontend.
    if (val.metadata?.stringRef != null) {
      const s = expr.variable(JSON.stringify(val.metadata.stringRef), val.machineType?.widthBits || 32);
      exprMemo.set(valId, s);
      return s;
    }
    const jvmReference = jvmReferenceConstantExpr(val.metadata, val.machineType?.widthBits || 32);
    if (jvmReference) {
      exprMemo.set(valId, jvmReference);
      return jvmReference;
    }
    if (val.metadata?.isNull === true) {
      const z = expr.variable('null', val.machineType?.widthBits || 32);
      exprMemo.set(valId, z);
      return z;
    }
    if (val.metadata?.constant != null) {
      const w = val.machineType?.widthBits || 32;
      const bi = val.machineType?.kind === 'float' ? null : safeBigIntConstant(val.metadata.constant);
      const c = val.machineType?.kind === 'float'
        ? expr.floatConstant(Number(val.metadata.constant), w)
        : (bi != null ? expr.constant(bi, w) : expr.variable(safeIdent(val.id || `v_${valId}`), w));
      exprMemo.set(valId, c);
      return c;
    }

    const defNode = val.definitionNodeId ? nodeMap.get(val.definitionNodeId) : null;
    if (!defNode) {
      const vExpr = expr.variable(safeIdent(val.id || `v_${valId}`));
      exprMemo.set(valId, vExpr);
      return vExpr;
    }

    visiting.add(valId);
    const n = defNode;
    const bits = val.machineType?.widthBits || 32;
    let res = null;
    const childExpr = (id) => buildValueExpr(id, depth + 1);
    try {
    if (n.kind === 'const') {
      if (val.metadata?.stringRef != null) {
        res = expr.variable(JSON.stringify(val.metadata.stringRef), bits);
        exprMemo.set(valId, res);
        return res;
      }
      const jvmReference = jvmReferenceConstantExpr(val.metadata, bits);
      if (jvmReference) {
        res = jvmReference;
        exprMemo.set(valId, res);
        return res;
      }
      if (val.metadata?.isNull === true) {
        res = expr.variable('null', bits);
        exprMemo.set(valId, res);
        return res;
      }
      const cVal = val.metadata?.constant != null ? (safeBigIntConstant(val.metadata.constant) ?? 0n) : 0n;
      res = expr.constant(cVal, bits);
    } else if (n.kind === 'binary') {
      const left = n.inputs[0] ? childExpr(n.inputs[0]) : expr.constant(0n, bits);
      const right = n.inputs[1] ? childExpr(n.inputs[1]) : expr.constant(0n, bits);
      const mn = (n.metadata?.mnemonic || '').toLowerCase();
      const op = typeof n.operator === 'string' ? n.operator.toLowerCase() : '';
      let normalizedOp = 'add';
      const DIRECT_BINARY_OPS = new Set(['add', 'sub', 'mul', 'and', 'or', 'xor', 'shl']);
      if (DIRECT_BINARY_OPS.has(op)) {
        res = expr.binary(op, left, right, bits);
      } else if (MANAGED_DIV_REM_OPERATORS.has(n.operator) || (!op && (mn.includes('div') || mn.includes('rem') || mn.includes('mod')))) {
        const divRemOp = managedDivisionRemainderOperatorForNode(n, frontendId, mn);
        res = divRemOp
          ? expr.binary(divRemOp, left, right, bits)
          : expr.intrinsic(safeIdent(mn || 'managed_div_rem'), [left, right], bits);
      } else if (MANAGED_RIGHT_SHIFT_OPERATORS.has(n.operator) || op === 'shr' || (!op && mn.includes('shr'))) {
        const shiftOp = managedRightShiftOperatorForNode(n, frontendId, mn);
        res = shiftOp
          ? expr.binary(shiftOp, left, right, bits, shiftOp === 'ashr')
          : expr.intrinsic(safeIdent(mn || 'managed_right_shift'), [left, right], bits);
      }
      if (!res) {
        if (mn.includes('sub')) normalizedOp = 'sub';
        else if (mn.includes('mul')) normalizedOp = 'mul';
        else if (mn.includes('div')) normalizedOp = 'sdiv';
        else if (mn.includes('rem') || mn.includes('mod')) normalizedOp = 'srem';
        else if (mn.includes('and')) normalizedOp = 'and';
        else if (mn.includes('xor')) normalizedOp = 'xor';
        else if (mn.includes('or')) normalizedOp = 'or';
        else if (mn.includes('shl')) normalizedOp = 'shl';
        else if (mn.includes('shr')) {
          const shiftOp = managedRightShiftOperatorForNode(n, frontendId, mn);
          res = shiftOp
            ? expr.binary(shiftOp, left, right, bits, shiftOp === 'ashr')
            : expr.intrinsic(safeIdent(mn || 'managed_right_shift'), [left, right], bits);
        }
      }
      if (!res) res = expr.binary(normalizedOp, left, right, bits);
    } else if (n.kind === 'compare') {
      const left = n.inputs[0] ? childExpr(n.inputs[0]) : expr.constant(0n, bits);
      const right = n.inputs[1] ? childExpr(n.inputs[1]) : expr.constant(0n, bits);
      const mnemonic = typeof n.metadata?.mnemonic === 'string' ? n.metadata.mnemonic : '';
      const comparison = managedComparisonForNode(n, frontendId, mnemonic);
      res = comparison
        ? expr.compare(comparison.op, left, right, comparison.signed)
        : expr.intrinsic(safeIdent(mnemonic || 'managed_compare'), [left, right], bits);
    } else if (n.kind === 'unary') {
      const arg = n.inputs[0] ? childExpr(n.inputs[0]) : expr.constant(0n, bits);
      const mnemonic = typeof n.metadata?.mnemonic === 'string' ? n.metadata.mnemonic : '';
      const operator = managedUnaryOperatorForNode(n, mnemonic);
      res = operator
        ? expr.unary(operator, arg, bits)
        : expr.intrinsic(mnemonic || 'unsupported_unary', [arg], bits);
    } else if (n.kind === 'call') {
      const callee = n.call?.targetEntityIds?.[0] || 'callee';
      const args = (n.inputs || []).map(childExpr);
      res = expr.call(callee, args, bits);
    } else if (n.kind === 'load') {
      const addrId = n.memory?.addressExpr?.valueId;
      const useEffectiveAddr = Boolean(addrId && addrId !== n.inputs[0] && nodeMap.has(valueMap.get(addrId)?.definitionNodeId));
      const baseId = useEffectiveAddr ? addrId : n.inputs[0];
      const base = baseId ? childExpr(baseId) : expr.variable('base');
      if (!useEffectiveAddr && n.inputs.length > 1) {
        const idx = childExpr(n.inputs[1]);
        res = expr.index(base, idx, 1, bits);
      } else {
        res = expr.field(base, n.metadata?.fieldName || 'field', 0n, bits);
      }
    } else if (n.kind === 'intrinsic' || n.kind === 'barrier') {
      const args = (n.inputs || []).map(childExpr);
      res = expr.intrinsic(n.metadata?.mnemonic || 'unsupported_intrinsic', args, bits);
    } else if (n.kind === 'select') {
      if (n.inputs?.length === 3) {
        res = expr.select(childExpr(n.inputs[0]), childExpr(n.inputs[1]), childExpr(n.inputs[2]), bits);
      } else {
        res = expr.intrinsic('select', (n.inputs || []).map(childExpr), bits);
      }
    } else if (n.kind === 'copy') {
      res = n.completeness === 'complete' && n.inputs?.length === 1
        ? childExpr(n.inputs[0])
        : expr.intrinsic('unsupported_copy', (n.inputs || []).map(childExpr), bits);
    } else if (n.kind === 'state-read') {
      const stateName = n.completeness === 'complete' ? managedStateIdent(n.variable, frontendId) : null;
      res = stateName
        ? expr.variable(stateName, bits)
        : expr.intrinsic('unsupported_state_read', [], bits);
    } else {
      res = expr.variable(safeIdent(val.id || `v_${valId}`));
    }

    exprMemo.set(valId, res);
    return res;
    } finally {
      visiting.delete(valId);
    }
  }

  const body = [];
  const cfgBlockById = new Map((cfg.blocks || []).map((block) => [block.id, block]));
  const nextBlockIdByBlockId = new Map();
  for (let bi = 0; bi + 1 < cfg.blocks.length; bi++) {
    nextBlockIdByBlockId.set(cfg.blocks[bi].id, cfg.blocks[bi + 1].id);
  }
  const renderedControlTargets = new Set();
  for (const n of semanticIr.nodes) {
    if (n.kind === 'conditional-branch') {
      const trueTarget = n.targets?.[0];
      if (typeof trueTarget === 'string' && trueTarget.length > 0) {
        renderedControlTargets.add(trueTarget);
      }
      const falseTarget = n.targets?.[1];
      if (typeof falseTarget === 'string' && falseTarget.length > 0 && falseTarget !== nextBlockIdByBlockId.get(n.blockId)) {
        renderedControlTargets.add(falseTarget);
      }
      continue;
    }
    if (n.kind !== 'branch' && n.kind !== 'switch') continue;
    for (const target of n.targets || []) {
      if (typeof target === 'string' && target.length > 0) renderedControlTargets.add(target);
    }
    if (n.kind === 'switch') {
      const cfgBlock = cfgBlockById.get(n.blockId);
      for (const successor of cfgBlock?.successors || []) {
        if ((successor.kind === 'switch-case' || successor.kind === 'switch-default')
            && typeof successor.to === 'string' && successor.to.length > 0) {
          renderedControlTargets.add(successor.to);
        }
      }
    }
  }

  const loopHeaders = new Set();
  for (const blk of cfg.blocks) {
    for (const succ of (blk.successors || [])) {
      if (succ.to === blk.id) loopHeaders.add(blk.id);
    }
  }

  for (let bi = 0; bi < cfg.blocks.length; bi++) {
    const blk = cfg.blocks[bi];
    const isLoop = loopHeaders.has(blk.id);

    if (isLoop) {
      body.push({ kind: 'loop_header', indent: 1, text: 'while (1) {' });
    }

    const irBlock = semanticIr.blocks.find((b) => b.id === blk.id);
    const nodeIds = irBlock ? irBlock.nodeIds : [];

    if (renderedControlTargets.has(blk.id)) {
      body.push({ kind: 'label', indent: 0, text: `${blk.id}:`, source: irBlock?.origin || blk.origin });
    }

    for (const nid of nodeIds) {
      const n = nodeMap.get(nid);
      if (!n) continue;

      if (n.kind === 'call') {
        const callee = n.call?.targetEntityIds?.[0] || 'callee';
        const args = (n.inputs || []).map((i) => printExpression(buildValueExpr(i))).join(', ');
        if (n.outputs && n.outputs.length > 0) {
          const outVal = n.outputs[0];
          body.push({ kind: 'call_assign', indent: isLoop ? 2 : 1, text: `${safeIdent(outVal)} = ${callee}(${args});` });
        } else {
          body.push({ kind: 'call_stmt', indent: isLoop ? 2 : 1, text: `${callee}(${args});` });
        }
      } else if (n.kind === 'state-write') {
        // Stack snapshots are bridge-internal checkpoints for stack VMs, not
        // source-level assignments. Rendering them can place a synthetic write
        // after a terminal return; handle them explicitly without exposing that
        // implementation state in pseudocode.
        if (isManagedOperandStackState(n.variable, frontendId)) continue;
        const stateName = n.completeness === 'complete' ? managedStateIdent(n.variable, frontendId) : null;
        if (stateName && n.inputs?.length === 1) {
          const value = printExpression(buildValueExpr(n.inputs[0]));
          body.push({ kind: 'state-write', indent: isLoop ? 2 : 1, text: `${stateName} = ${value};`, source: n.origin });
        } else {
          const args = (n.inputs || []).map((i) => printExpression(buildValueExpr(i))).join(', ');
          body.push({ kind: 'unsupported', indent: isLoop ? 2 : 1, text: `unsupported_state_write(${args});`, source: n.origin });
        }
      } else if (n.kind === 'store') {
        const addrId = n.memory?.addressExpr?.valueId;
        const useEffectiveAddr = Boolean(addrId && addrId !== n.inputs[0] && nodeMap.has(valueMap.get(addrId)?.definitionNodeId));
        const baseId = useEffectiveAddr ? addrId : n.inputs[0];
        const base = baseId ? printExpression(buildValueExpr(baseId)) : 'base';
        if (!useEffectiveAddr && n.inputs.length > 2) {
          const idx = printExpression(buildValueExpr(n.inputs[1]));
          const val = printExpression(buildValueExpr(n.inputs[2]));
          body.push({ kind: 'array_store', indent: isLoop ? 2 : 1, text: `${base}[${idx}] = ${val};` });
        } else if (n.inputs.length === 2) {
          const val = printExpression(buildValueExpr(n.inputs[1]));
          body.push({ kind: 'field_store', indent: isLoop ? 2 : 1, text: `${base}->${n.metadata?.fieldName || 'field'} = ${val};` });
        } else if (n.inputs.length === 1) {
          // A store whose address/identity is carried by the canonical memory
          // access (e.g. JVM putstatic: one value input, field identity in
          // attributes.fieldIdentity + memory.addressExpr) must still render —
          // dropping the statement silently erases the static mutation (#8036).
          const val = printExpression(buildValueExpr(n.inputs[0]));
          const fid = n.attributes?.fieldIdentity;
          if (fid && typeof fid.owner === 'string' && typeof fid.name === 'string') {
            const target = fid.static ? `${fid.owner}.${fid.name}` : `${fid.owner}->${fid.name}`;
            body.push({ kind: 'field_store', indent: isLoop ? 2 : 1, text: `${target} = ${val};` });
          } else {
            const addr = n.memory?.addressExpr?.valueId;
            const base = addr ? `mem_${safeIdent(addr)}` : (n.memory?.addressSpace || 'memory');
            body.push({ kind: 'field_store', indent: isLoop ? 2 : 1, text: `${base}[${n.memory?.addressSpace || 'memory'}] = ${val};` });
          }
        }
      } else if (n.kind === 'return') {
        if (n.inputs && n.inputs.length > 0) {
          const retVal = printExpression(buildValueExpr(n.inputs[0]));
          body.push({ kind: 'return', indent: isLoop ? 2 : 1, text: `return ${retVal};` });
        } else {
          body.push({ kind: 'return', indent: isLoop ? 2 : 1, text: 'return;' });
        }
      } else if (n.kind === 'branch') {
        if (n.targets && n.targets[0]) {
          body.push({ kind: 'goto', indent: isLoop ? 2 : 1, text: `goto ${n.targets[0]};`, source: n.origin });
        }
      } else if (n.kind === 'conditional-branch') {
        const cond = n.inputs[0] ? printExpression(buildValueExpr(n.inputs[0])) : 'cond';
        const nextBlkId = bi + 1 < cfg.blocks.length ? cfg.blocks[bi + 1].id : null;
        const falseTarget = n.targets && n.targets[1] && n.targets[1] !== nextBlkId ? n.targets[1] : null;
        body.push({ kind: 'if', indent: isLoop ? 2 : 1, text: `if (${cond}) {` });
        if (n.targets && n.targets[0]) {
          body.push({ kind: 'goto', indent: isLoop ? 3 : 2, text: `goto ${n.targets[0]};` });
        }
        if (falseTarget) {
          body.push({ kind: 'else', indent: isLoop ? 2 : 1, text: '} else {' });
          body.push({ kind: 'goto', indent: isLoop ? 3 : 2, text: `goto ${falseTarget};` });
        }
        body.push({ kind: 'if_close', indent: isLoop ? 2 : 1, text: '}' });
      } else if (n.kind === 'switch') {
        const selector = n.inputs?.[0] ? printExpression(buildValueExpr(n.inputs[0])) : 'selector';
        const cfgBlock = cfgBlockById.get(n.blockId);
        const caseEdges = [];
        const defaultEdges = [];
        for (const successor of cfgBlock?.successors || []) {
          if (typeof successor?.to !== 'string' || successor.to.length === 0) continue;
          if (successor.kind === 'switch-case') caseEdges.push(successor.to);
          else if (successor.kind === 'switch-default') defaultEdges.push(successor.to);
        }

        const dispatchParts = [];
        const roleTargets = new Set();
        for (let index = 0; index < caseEdges.length; index++) {
          const target = caseEdges[index];
          roleTargets.add(target);
          // The CFG proves that this is a case edge, but it does not publish
          // the source-language case value. Preserve the ordinal edge without
          // inventing a value such as `case 0:` (#4028).
          dispatchParts.push(`case_edge(${index}, ${target})`);
        }
        for (const target of defaultEdges) {
          roleTargets.add(target);
          dispatchParts.push(`default_edge(${target})`);
        }

        // Some callers can provide a valid Semantic IR switch with targets but
        // without CFG edge-role metadata. Keep every target (including
        // duplicates) as an explicitly unknown-role edge rather than silently
        // converting the switch to layout fallthrough.
        if (caseEdges.length === 0 && defaultEdges.length === 0) {
          for (let index = 0; index < (n.targets || []).length; index++) {
            const target = n.targets[index];
            if (typeof target !== 'string' || target.length === 0) continue;
            dispatchParts.push(`target_edge(${index}, ${target})`);
          }
        } else {
          for (const target of n.targets || []) {
            if (typeof target !== 'string' || target.length === 0 || roleTargets.has(target)) continue;
            dispatchParts.push(`target_edge(${dispatchParts.length}, ${target})`);
          }
        }

        const controlIncomplete = n.completeness !== 'complete'
          || (Array.isArray(n.unknown?.categories) && n.unknown.categories.includes('control'));
        body.push({
          kind: 'switch',
          indent: isLoop ? 2 : 1,
          text: dispatchParts.length === 0
            ? `switch_unknown(${selector});`
            : controlIncomplete
              ? `switch_partial(${selector}, ${dispatchParts.join(', ')});`
              : `switch_dispatch(${selector}, ${dispatchParts.join(', ')});`,
          source: n.origin,
        });
      } else if (n.kind === 'trap') {
        // A language-level throw renders the actual thrown operand (#7311);
        // only a genuine runtime trap keeps the fabricated exception form.
        if (n.metadata?.exceptionThrow === true && n.inputs?.[0]) {
          const thrown = printExpression(buildValueExpr(n.inputs[0]));
          body.push({ kind: 'trap', indent: isLoop ? 2 : 1, text: `throw ${thrown};` });
        } else {
          body.push({ kind: 'trap', indent: isLoop ? 2 : 1, text: 'throw Exception();' });
        }
      } else if (n.kind === 'intrinsic' || n.kind === 'barrier') {
        const args = (n.inputs || []).map((i) => printExpression(buildValueExpr(i))).join(', ');
        body.push({ kind: 'intrinsic', indent: isLoop ? 2 : 1, text: `${n.metadata?.mnemonic || 'unsupported_intrinsic'}(${args});` });
      } else if (n.outputs && n.outputs.length > 0 && (n.kind === 'binary' || n.kind === 'unary' || n.kind === 'compare' || n.kind === 'const' || n.kind === 'select')) {
        const outVal = n.outputs[0];
        const valExpr = printExpression(buildValueExpr(outVal));
        body.push({ kind: 'assign', indent: isLoop ? 2 : 1, text: `${safeIdent(outVal)} = ${valExpr};` });
      }
    }

    if (isLoop) {
      body.push({ kind: 'loop_close', indent: 1, text: '}' });
    }
  }

  const programAst = {
    kind: 'function',
    name: methodId,
    body,
  };

  const printed = printProgram(programAst);

  return deepFreeze({
    methodId,
    frontendId,
    decompiledAst: programAst,
    pseudocode: printed.text,
    lines: printed.lines,
    semanticIr,
    cfg,
    ssa,
  });
}
