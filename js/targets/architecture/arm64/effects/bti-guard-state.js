import { stableStringify } from '../../../../core/identity/index.js';
import {
  createBitVectorValue,
  createIntrinsicEffectSummary,
  createMachineEffectBundle,
  createMachineOperation,
  createRegisterValue,
  createTemporaryValue,
} from '../../../../semantics/effects/index.js';

export const ARM64_BTI_PAGE_GUARD_STATE_ID = 'arm64.exec-page.guarded';

const ARM64_BTYPE_REGISTER_ID = 'pstate.btype';
const ARM64_BTYPE_PRODUCERS = new Set(['br','braa','brab','braaz','brabz','blr','blraa','blrab','blraaz','blrabz']);
const ARM64_BTYPE_EXCEPTION_RETURNS = new Set(['eret','eretaa','eretab']);

// PACIASP/PACIBSP carry an implicit BTI landing pad (FEAT_BTI): incoming
// BTYPE 0b01/0b10 are always compatible, 0b11 compatibility depends on the
// SCTLR_ELx.BT policy, and an incompatible branch target must fault before
// the pointer authentication executes. They are landing instructions even
// though their mnemonic is not literally `bti`.
export const ARM64_IMPLICIT_BTI_LANDING_MNEMONICS = new Set(['paciasp', 'pacibsp', 'paciasppc', 'pacibsppc']);
const IMPLICIT_LANDING_PAD_KIND = 'implicit-cj';

function mnemonicOf(instruction) {
  if (typeof instruction?.mnemonic !== 'string') return '';
  return instruction.mnemonic.trim().toLowerCase();
}

const MAX_EVIDENCE_DEPTH = 64;
function deepCopyEvidence(value, seen = new WeakSet(), depth = 0) {
  if (value == null) return null;
  if (typeof value !== 'object') return value;
  if (depth >= MAX_EVIDENCE_DEPTH || seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => deepCopyEvidence(item, seen, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepCopyEvidence(item, seen, depth + 1)]));
  } finally {
    seen.delete(value);
  }
}

function parseGuardedField(val) {
  if (val === undefined || val === null) return { present:false };
  if (val === true || val === 'guarded') return { present:true, kind:'guarded', bool:true };
  if (val === false || val === 'unguarded') return { present:true, kind:'unguarded', bool:false };
  if (val === 'unknown') return { present:true, kind:'unknown', bool:null };
  return { present:true, kind:'malformed', bool:null, raw:val };
}

export function normalizeArm64BtiGuardedPageState(input = null) {
  if (typeof input === 'boolean') {
    return Object.freeze({
      state:input ? 'guarded' : 'unguarded',
      mappedPageGuarded:input,
      source:'explicit-execution-context',
      evidence:null,
      loaderPolicy:null,
    });
  }
  if (!input || typeof input !== 'object') {
    return Object.freeze({
      state:'unknown', mappedPageGuarded:null, source:'not-observed', evidence:null, loaderPolicy:null,
    });
  }
  const fMapped = parseGuardedField(input.mappedPageGuarded);
  const fGuarded = parseGuardedField(input.guarded);
  const fGuardedPage = parseGuardedField(input.guardedPage);
  const fState = parseGuardedField(input.state);
  const presentFields = [fMapped, fGuarded, fGuardedPage, fState].filter((f) => f.present);
  const hasMalformed = presentFields.some((f) => f.kind === 'malformed');
  const hasGuarded = presentFields.some((f) => f.kind === 'guarded');
  const hasUnguarded = presentFields.some((f) => f.kind === 'unguarded');
  let state = 'unknown';
  let mappedPageGuarded = null;
  let conflict = input.conflict === true;
  let conflictReason = conflict
    ? (typeof input.conflictReason === 'string' && input.conflictReason.trim()
      ? input.conflictReason.trim()
      : 'conflicting-guarded-page-state')
    : null;
  if (conflict) {
    // Preserve a prior normalized conflict; null aliases must not make it selectable.
  } else if (hasMalformed) {
    conflict = true;
    conflictReason = 'malformed-guarded-page-state-alias';
  } else if (hasGuarded && hasUnguarded) {
    conflict = true;
    conflictReason = 'conflicting-guarded-page-state-aliases';
  } else if (hasGuarded) {
    state = 'guarded';
    mappedPageGuarded = true;
  } else if (hasUnguarded) {
    state = 'unguarded';
    mappedPageGuarded = false;
  }
  const sourceEvidence = deepCopyEvidence(input.evidence ?? input.mappingEvidence ?? null);
  const evidence = conflict
    ? {
      ...(sourceEvidence && typeof sourceEvidence === 'object' && !Array.isArray(sourceEvidence) ? sourceEvidence : {}),
      conflict:{ reason:conflictReason },
    }
    : sourceEvidence;
  return Object.freeze({
    state,
    mappedPageGuarded,
    source:String(input.source || input.mappedPageGuardedSource || (conflict ? 'conflicting-execution-context' : 'execution-context')),
    evidence,
    loaderPolicy:deepCopyEvidence(input.loaderPolicy ?? input.elfPolicy ?? null),
    ...(conflict ? { conflict:true, conflictReason } : {}),
  });
}

export function arm64BtiGuardedPageStateFromImage(image, address, runtime = {}) {
  const loaderPolicy = image?.metadata?.arm64Bti ?? null;
  const actual = runtime.mappedPageGuarded ?? runtime.guardedPage ?? null;
  if (typeof actual === 'boolean') {
    return normalizeArm64BtiGuardedPageState({
      mappedPageGuarded:actual,
      source:runtime.source || 'runtime-mapping',
      mappingEvidence:{
        address:address == null ? null : String(address),
        ...(runtime.evidence == null ? {} : { runtime:runtime.evidence }),
      },
      loaderPolicy,
    });
  }
  return normalizeArm64BtiGuardedPageState({
    state:'unknown',
    source:'loader-policy-is-not-runtime-page-state',
    mappingEvidence:{ address:address == null ? null : String(address) },
    loaderPolicy,
  });
}

function landingKindOf(instruction) {
  const operands = Array.isArray(instruction?.ops)
    ? instruction.ops
    : Array.isArray(instruction?.parsed)
      ? instruction.parsed
      : Array.isArray(instruction?.operandsParsed)
        ? instruction.operandsParsed
        : [];
  const structuredText = operands[0]?.text;
  let raw = '';
  if (structuredText != null) {
    if (typeof structuredText !== 'string') return null;
    raw = structuredText;
  } else if (instruction?.operands != null) {
    if (typeof instruction.operands !== 'string') return null;
    raw = instruction.operands;
  }
  raw = raw.trim().toLowerCase();
  if (!raw) return Object.freeze({ kind:'encoded', code:0 });
  const normalized = raw.replace(/^bti\s+/, '').trim();
  if (normalized === 'c') return Object.freeze({ kind:'c', code:1 });
  if (normalized === 'j') return Object.freeze({ kind:'j', code:2 });
  if (normalized === 'jc') return Object.freeze({ kind:'jc', code:3 });
  return null;
}

/* Canonical-input dedupe for intrinsic inputs. A re-decorated bundle already
 * carries the guard-state inputs, so the rebuild must not list one input value
 * twice. Identity alone is not enough: the landing-pad kind is minted fresh on
 * every rebuild, so the same operand would be published twice by content and
 * metadata.inputOrder would then describe fewer inputs than the summary lists.
 * Order is preserved, which keeps inputOrder positional for owned inputs. */
function uniqueInputs(values) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    if (value == null) continue;
    const key = stableStringify(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function rebuildIntrinsic(operation, guardValue, landing) {
  const summary = operation.effectSummary;
  return createMachineOperation({
    kind:'intrinsic',
    ...(operation.id == null ? {} : { id:operation.id }),
    intrinsicId:operation.intrinsicId,
    effectSummary:createIntrinsicEffectSummary({
      inputs:uniqueInputs([guardValue, ...summary.inputs, createBitVectorValue(2, landing.code)]),
      outputs:summary.outputs,
      registersRead:summary.registersRead,
      registersWritten:summary.registersWritten,
      memoryRead:summary.memoryRead,
      memoryWrite:summary.memoryWrite,
      controlEffects:summary.controlEffects,
      determinism:summary.determinism,
      symbolicDetail:summary.symbolicDetail,
    }),
    metadata:{
      ...(operation.metadata || {}),
      landingPadKind:landing.kind,
      guardedPageInput:true,
      inputOrder:['page-guarded','pstate.btype','landing-pad-kind'],
    },
  });
}

function withoutResolvedLandingMetadata(operation) {
  if (operation?.kind !== 'intrinsic' || operation?.intrinsicId !== 'arm64.system.bti') return operation;
  return createMachineOperation({
    kind:'intrinsic',
    ...(operation.id == null ? {} : { id:operation.id }),
    intrinsicId:operation.intrinsicId,
    effectSummary:operation.effectSummary,
    metadata:{ ...(operation.metadata || {}), landingPadKind:'unresolved' },
  });
}

function rebuiltBundle(bundle, { operations, possibleFaults, completeness, unknownEffects = null, statePreservation = null, metadata = {} }) {
  return createMachineEffectBundle({
    instructionId:bundle.instructionId,
    architectureId:bundle.architectureId,
    mode:bundle.mode,
    operations,
    controlEffect:bundle.controlEffect,
    possibleFaults,
    origin:bundle.origin,
    completeness,
    ...(unknownEffects == null ? {} : { unknownEffects }),
    ...(statePreservation == null ? {} : { statePreservation }),
    metadata:{ ...(bundle.metadata || {}), ...metadata },
  });
}

function normalizeBtype(val) {
  if (val == null) return null;
  if (typeof val === 'number') return Number.isInteger(val) && val >= 0 && val <= 3 ? val : null;
  if (typeof val === 'bigint') return normalizeBtype(Number(val));
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (/^0b[01]+$/.test(s)) return normalizeBtype(parseInt(s.slice(2), 2));
    if (/^\d+$/.test(s)) return normalizeBtype(parseInt(s, 10));
  }
  return null;
}

function normalizeSctlrBt(val) {
  if (val === true || val === 1 || val === '1' || val === 'enabled' || val === 'incompatible') return true;
  if (val === false || val === 0 || val === '0' || val === 'disabled' || val === 'compatible') return false;
  return null;
}

function guardFaultCondition(guardState, landing, sctlrBt = null) {
  return {
    kind:'and',
    terms:[
      {
        kind:'mapped-page-guarded',
        value:guardState.mappedPageGuarded == null ? 'unknown' : guardState.mappedPageGuarded,
        source:guardState.source,
        evidence:guardState.evidence,
      },
      {
        kind:'not',
        condition:{
          kind:'bti-compatible',
          btype:'pstate.btype',
          landingPadKind:landing.kind,
          ...(sctlrBt != null ? { sctlrBt } : {}),
        },
      },
    ],
  };
}

function guardRead() {
  const value = createTemporaryValue('bti:page-guarded', createBitVectorValue(1));
  return {
    value,
    operation:createMachineOperation({
      kind:'register-read',
      register:createRegisterValue(ARM64_BTI_PAGE_GUARD_STATE_ID, 1, { view:ARM64_BTI_PAGE_GUARD_STATE_ID }),
      value,
      metadata:{ architecture:'arm64', externalState:'executable-page-guarded', authority:'runtime-mapping' },
    }),
  };
}

function incomingBtypeRead() {
  const value = createTemporaryValue('bti:incoming-btype', createBitVectorValue(2));
  return {
    value,
    operation:createMachineOperation({
      kind:'register-read',
      register:createRegisterValue(ARM64_BTYPE_REGISTER_ID, 2),
      value,
      metadata:{ architecture:'arm64', stateKind:'branch-target-identification', purpose:'implicit-landing-compatibility-input' },
    }),
  };
}

function implicitLandingFaultCondition(guardState, sctlrBt = null) {
  return {
    kind:'and',
    terms:[
      {
        kind:'mapped-page-guarded',
        value:guardState.mappedPageGuarded == null ? 'unknown' : guardState.mappedPageGuarded,
        source:guardState.source,
        evidence:guardState.evidence,
      },
      {
        kind:'not',
        condition:{
          kind:'bti-compatible',
          btype:ARM64_BTYPE_REGISTER_ID,
          landingPadKind:IMPLICIT_LANDING_PAD_KIND,
          compatibleBtypes:['0b01','0b10'],
          sctlrDependentBtypes:['0b11'],
          ...(sctlrBt != null ? { sctlrBt } : {}),
        },
      },
    ],
  };
}

function rebuildIntrinsicWithImplicitLanding(operation, guardValue, btypeValue) {
  const summary = operation.effectSummary;
  return createMachineOperation({
    kind:'intrinsic',
    ...(operation.id == null ? {} : { id:operation.id }),
    intrinsicId:operation.intrinsicId,
    effectSummary:createIntrinsicEffectSummary({
      inputs:uniqueInputs([guardValue, btypeValue, ...summary.inputs, createBitVectorValue(2, 3)]),
      outputs:summary.outputs,
      registersRead:[...summary.registersRead, ARM64_BTYPE_REGISTER_ID],
      registersWritten:summary.registersWritten,
      memoryRead:summary.memoryRead,
      memoryWrite:summary.memoryWrite,
      controlEffects:summary.controlEffects,
      determinism:summary.determinism,
      symbolicDetail:summary.symbolicDetail,
    }),
    metadata:{
      ...(operation.metadata || {}),
      landingPadKind:IMPLICIT_LANDING_PAD_KIND,
      guardedPageInput:true,
      incomingBtypeInput:true,
      inputOrder:['page-guarded','pstate.btype','implicit-landing-pad-kind'],
      sctlrBtDependentBtypes:['0b11'],
    },
  });
}

function decorateImplicitBtiLanding(instruction, bundle, context) {
  const guardState = normalizeArm64BtiGuardedPageState(
    context.btiGuardedPage ?? context.guardedPageState ?? context.pageGuardState ?? null,
  );
  // FEAT_BTI is an optional architecture feature. It is only enforced when it
  // is positively known; an absent/unresolved feature is `unknown`, not `true`.
  const featBti = context.featBti ?? context.hasBti ?? null;
  const btype = normalizeBtype(context.incomingBtype ?? context.btype ?? context.pstateBtype);
  const sctlrBt = normalizeSctlrBt(context.sctlrBt ?? context.sctlr_elx_bt ?? context.btPolicy ?? context.sctlrPolicy);

  // PACIASP/PACIBSP retain pointer-authentication semantics when FEAT_BTI is
  // unavailable: the implicit landing-pad check is architecturally absent.
  if (featBti === false) {
    return rebuiltBundle(bundle, {
      operations:bundle.operations,
      possibleFaults:bundle.possibleFaults,
      completeness:bundle.completeness,
      unknownEffects:bundle.unknownEffects,
      metadata:{
        btiGuardedPage:guardState,
        btiCheck:'disabled-by-feat-bti',
        landingPadKind:'pacixsp',
        implicitBtiLanding:false,
        featBti:false,
      },
    });
  }

  // An unprovisioned FEAT_BTI must not be laundered into "implemented": the
  // implicit landing-pad `branch-target-exception` cannot be proven present or
  // absent, so the bundle fails closed to a partial result that preserves the
  // pointer-authentication operations without fabricating exact BTI semantics.
  // This mirrors the sibling FEAT_PAuth_LR / PACM unknown→partial handling.
  if (featBti !== true) {
    return rebuiltBundle(bundle, {
      operations:bundle.operations,
      possibleFaults:bundle.possibleFaults,
      completeness:'partial',
      // A BTI landing-pad check cannot change the instruction's intra-procedural
      // control effect (it falls through; an incompatible target raises the
      // Branch Target Exception out of band). Only the fault surface is unknown,
      // so publishing `control` here made the Semantic IR contradict the proven
      // fallthrough edge of the block it sits in (#BTI-guard-state).
      unknownEffects:{ categories:['faults'], reason:'bti-feature-unknown' },
      metadata:{
        btiGuardedPage:guardState,
        btiCheck:'unknown-feat-bti',
        landingPadKind:'pacixsp',
        implicitBtiLanding:false,
        featBti:'unknown',
      },
    });
  }

  if (guardState.state === 'unguarded') {
    return rebuiltBundle(bundle, {
      operations:bundle.operations,
      possibleFaults:bundle.possibleFaults,
      completeness:bundle.completeness,
      unknownEffects:bundle.unknownEffects,
      metadata:{
        btiGuardedPage:guardState,
        btiCheck:'implicit-skipped-non-guarded-page',
        loaderPolicyDoesNotImplyMappedState:true,
      },
    });
  }

  const intrinsicIndex = bundle.operations.findIndex((operation) => operation.kind === 'intrinsic' && operation.intrinsicId === 'arm64e.pointer.sign');
  if (intrinsicIndex < 0) return bundle;

  if (guardState.state === 'guarded' && btype != null) {
    const compatible = btype === 0 || btype === 1 || btype === 2 || (btype === 3 && sctlrBt === false);
    if (compatible) {
      return rebuiltBundle(bundle, {
        operations:bundle.operations,
        possibleFaults:bundle.possibleFaults.filter((fault) => fault?.kind !== 'branch-target-exception'),
        completeness:bundle.completeness,
        unknownEffects:bundle.unknownEffects,
        metadata:{
          btiGuardedPage:guardState,
          btiCheck:btype === 0 ? 'skipped-zero-btype' : (btype === 3 ? 'compatible-sctlr-policy' : 'compatible-call-btype'),
          landingPadKind:'pacixsp',
          implicitBtiLanding:true,
          incomingBtype:btype,
          ...(sctlrBt != null ? { sctlrBt } : {}),
        },
      });
    }
    if (btype === 3 && sctlrBt === true) {
      const fault = Object.freeze({
        kind:'branch-target-exception',
        condition:Object.freeze({ kind:'bti-incompatible', btype:3, landingPadKind:'pacixsp', sctlrBt:true }),
        detail:Object.freeze({ guardedPageState:'guarded', landingPadKind:'pacixsp', sctlrBt:true }),
      });
      return rebuiltBundle(bundle, {
        operations:bundle.operations,
        possibleFaults:[...bundle.possibleFaults.filter((item) => item?.kind !== 'branch-target-exception'), fault],
        completeness:bundle.completeness,
        unknownEffects:bundle.unknownEffects,
        metadata:{
          btiGuardedPage:guardState,
          btiCheck:'incompatible-branch-target',
          landingPadKind:'pacixsp',
          implicitBtiLanding:true,
          incomingBtype:btype,
          sctlrBt:true,
        },
      });
    }
  }

  const operations = bundle.operations.slice();
  // Locate the landing-pad intrinsic by identity: a reused read (below) is not
  // inserted, so any index arithmetic over the pre-decoration array would name
  // the wrong operation.
  const intrinsicOperation = operations[intrinsicIndex];
  let guardValue;
  if (guardState.state === 'guarded') {
    guardValue = createBitVectorValue(1, 1);
  } else {
    guardValue = reuseOrCreateStateRead(operations, ARM64_BTI_PAGE_GUARD_STATE_ID, intrinsicIndex, guardRead, bundle);
  }
  const btypeValue = reuseOrCreateStateRead(operations, ARM64_BTYPE_REGISTER_ID, operations.indexOf(intrinsicOperation), incomingBtypeRead, bundle);
  operations[operations.indexOf(intrinsicOperation)] = rebuildIntrinsicWithImplicitLanding(intrinsicOperation, guardValue, btypeValue);

  return rebuiltBundle(bundle, {
    operations,
    // Re-decoration must not stack one implicit landing-pad fault per
    // decoration: this instruction owns exactly one, and the fresh condition
    // below supersedes the one an earlier decoration computed from the same
    // context. Unrelated faults are preserved.
    possibleFaults:[
      ...(bundle.possibleFaults ?? []).filter((fault) =>
        !(fault?.kind === 'branch-target-exception' && fault?.condition?.kind === 'and')),
      {
        kind:'branch-target-exception',
        condition:implicitLandingFaultCondition(guardState, sctlrBt),
        detail:{
          guardedPageState:guardState.state,
          landingPadKind:IMPLICIT_LANDING_PAD_KIND,
          implicitLanding:true,
          sctlrBtDependentBtypes:['0b11'],
          ...(sctlrBt != null ? { sctlrBt } : {}),
          loaderPolicy:guardState.loaderPolicy,
        },
      },
    ],
    completeness:guardState.conflict ? 'partial' : bundle.completeness,
    unknownEffects:guardState.conflict
      // The conditional Branch Target Exception above states the fault; the
      // instruction still falls through, so `control` is not unknown.
      ? { categories:['faults'], reason:'bti-mapped-page-guarded-state-conflict', detail:{ conflictReason:guardState.conflictReason } }
      : bundle.unknownEffects,
    metadata:{
      btiGuardedPage:guardState,
      btiCheck:guardState.conflict ? 'conflicting-page-guard-state' : (guardState.state === 'guarded' ? 'implicit-guarded-page-compatibility' : 'implicit-guarded-page-unknown-conditional-fault'),
      implicitBtiLanding:true,
      loaderPolicyDoesNotImplyMappedState:true,
      ...(sctlrBt != null ? { sctlrBt } : {}),
    },
  });
}

/*
 * Read-or-reuse the guarded-page / incoming-BTYPE state read for a bundle.
 *
 * One instruction bundle can be decorated more than once: the effect dispatcher
 * applies this decorator to every family result, and the ARM64 architecture
 * plugin (js/targets/architecture/index.js) applies it again to the bundle the
 * dispatcher returned. Every application used to mint a fresh read, so a single
 * bundle defined `temporary:bti:page-guarded` (and `temporary:bti:incoming-btype`)
 * twice. The compatibility lowering reads two definitions of one temporary
 * identity as a fail-closed conflict
 * (semantic-ir-lowering-duplicate-temporary-definition) and refuses the whole
 * function, which silently removed the semantic route for every BTI-hardened
 * function. Reuse the read that already observes that architectural state
 * instead: the projection then carries exactly one definition per temporary
 * identity however often decoration runs, and state that was never read is
 * still read rather than assumed.
 */
function reuseOrCreateStateRead(operations, registerId, insertIndex, create, bundle) {
  for (const operation of bundle?.operations ?? []) {
    if (operation?.kind !== 'register-read') continue;
    if (operation?.register?.registerId !== registerId) continue;
    if (operation?.value == null) continue;
    return operation.value;
  }
  const read = create();
  operations.splice(insertIndex, 0, read.operation);
  return read.value;
}

function hasBtypeWrite(bundle) {
  return bundle.operations.some((operation) => operation.kind === 'register-write' && operation.register?.registerId === ARM64_BTYPE_REGISTER_ID);
}

function withArchitecturalBtypeReset(instruction, bundle) {
  const mnemonic = mnemonicOf(instruction);
  if (!bundle || !mnemonic || ARM64_BTYPE_PRODUCERS.has(mnemonic) || ARM64_BTYPE_EXCEPTION_RETURNS.has(mnemonic) || hasBtypeWrite(bundle)) return bundle;
  const failClosedPartial = bundle.completeness === 'partial'
    && bundle.operations.every((operation) => operation.kind === 'unknown');
  if (bundle.metadata?.failClosed === true || failClosedPartial) return bundle;
  const operations = [
    ...bundle.operations,
    createMachineOperation({
      kind:'register-write',
      register:createRegisterValue(ARM64_BTYPE_REGISTER_ID, 2),
      value:createBitVectorValue(2, 0n),
      metadata:{
        stateKind:'branch-target-identification',
        branchKind:'non-indirect-reset',
        mnemonic,
        architecturalValue:0,
      },
    }),
  ];
  return rebuiltBundle(bundle, {
    operations,
    possibleFaults:bundle.possibleFaults,
    completeness:bundle.completeness,
    unknownEffects:bundle.unknownEffects,
    metadata:{
      btypeTransition:{ kind:'known', branchKind:'non-indirect-reset', value:0, mnemonic },
    },
  });
}

export function decorateArm64BtiGuardedPageEffects(instruction, bundle, context = {}) {
  if (!bundle) return bundle;
  const mnemonic = mnemonicOf(instruction);
  if (ARM64_IMPLICIT_BTI_LANDING_MNEMONICS.has(mnemonic)) {
    return withArchitecturalBtypeReset(instruction, decorateImplicitBtiLanding(instruction, bundle, context));
  }
  if (mnemonic !== 'bti') return withArchitecturalBtypeReset(instruction, bundle);
  const guardState = normalizeArm64BtiGuardedPageState(
    context.btiGuardedPage ?? context.guardedPageState ?? context.pageGuardState ?? null,
  );
  const featBti = context.featBti ?? context.hasBti ?? null;
  if (featBti === false) {
    if (bundle.completeness === 'partial' || bundle.metadata?.failClosed === true) {
      return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
        operations:bundle.operations,
        possibleFaults:bundle.possibleFaults,
        completeness:bundle.completeness,
        unknownEffects:bundle.unknownEffects,
        metadata:{
          btiGuardedPage:guardState,
          btiCheck:'partial',
          featBti:false,
        },
      }));
    }
    return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
      operations:[],
      possibleFaults:[],
      completeness:'exact',
      statePreservation:{ proven:true, reason:'BTI is architecturally a NOP when FEAT_BTI is absent' },
      metadata:{
        btiGuardedPage:guardState,
        btiCheck:'disabled-by-feat-bti',
        featBti:false,
      },
    }));
  }
  const landing = landingKindOf(instruction);

  if (guardState.state === 'unguarded') {
    if (bundle.metadata?.failClosed === true
      || (bundle.completeness === 'partial' && bundle.unknownEffects?.reason !== 'bti-target-invalid')) {
      return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
        operations:bundle.operations,
        possibleFaults:bundle.possibleFaults,
        completeness:bundle.completeness,
        unknownEffects:bundle.unknownEffects,
        metadata:{
          btiGuardedPage:guardState,
          btiCheck:'partial',
        },
      }));
    }
    return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
      operations:[],
      possibleFaults:[],
      completeness:'exact',
      statePreservation:{ proven:true, reason:'BTI on an observed non-guarded executable page is architecturally NOP-like before the architectural BTYPE post-state reset' },
      metadata:{
        btiGuardedPage:guardState,
        btiCheck:'skipped-non-guarded-page',
        loaderPolicyDoesNotImplyMappedState:true,
      },
    }));
  }

  const intrinsicIndex = bundle.operations.findIndex((operation) => operation.kind === 'intrinsic' && operation.intrinsicId === 'arm64.system.bti');
  if (intrinsicIndex < 0 || !landing) {
    return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
      operations:landing ? bundle.operations : bundle.operations.map(withoutResolvedLandingMetadata),
      possibleFaults:bundle.possibleFaults,
      completeness:'partial',
      unknownEffects:{ categories:['control','faults'], reason:intrinsicIndex < 0 ? 'bti-intrinsic-missing' : 'bti-landing-pad-kind-unresolved' },
      metadata:{ btiGuardedPage:guardState, btiCheck:'partial' },
    }));
  }

  const operations = bundle.operations.slice();
  // See reuseOrCreateStateRead(): a second decoration of the same bundle must
  // not define one temporary identity twice.
  const intrinsicOperation = operations[intrinsicIndex];
  let guardValue;
  if (guardState.state === 'guarded') {
    guardValue = createBitVectorValue(1, 1);
  } else {
    guardValue = reuseOrCreateStateRead(operations, ARM64_BTI_PAGE_GUARD_STATE_ID, intrinsicIndex, guardRead, bundle);
  }
  operations[operations.indexOf(intrinsicOperation)] = rebuildIntrinsic(intrinsicOperation, guardValue, landing);
  const possibleFaults = [{
    kind:'branch-target-exception',
    condition:guardFaultCondition(guardState, landing),
    detail:{
      guardedPageState:guardState.state,
      landingPadKind:landing.kind,
      loaderPolicy:guardState.loaderPolicy,
    },
  }];

  if (guardState.state === 'guarded') {
    return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
      operations,
      possibleFaults,
      completeness:'exact-with-intrinsic',
      metadata:{
        btiGuardedPage:guardState,
        btiCheck:'guarded-page-compatibility',
        loaderPolicyDoesNotImplyMappedState:true,
      },
    }));
  }

  return withArchitecturalBtypeReset(instruction, rebuiltBundle(bundle, {
    operations,
    possibleFaults,
    completeness:'partial',
    unknownEffects:{
      // An unresolved page-guard state makes the conditional Branch Target
      // Exception (published above) unproven; the guard check itself never
      // redirects control inside the function, so the block's proven
      // fallthrough/branch edge stays the control projection. Declaring
      // `control` unknown here contradicted that edge and made the Semantic IR
      // pipeline reject the whole function.
      categories:['faults'],
      reason:guardState.conflict ? 'bti-mapped-page-guarded-state-conflict' : 'bti-mapped-page-guarded-state-unresolved',
      detail:{ loaderPolicy:guardState.loaderPolicy, ...(guardState.conflictReason ? { conflictReason:guardState.conflictReason } : {}) },
    },
    metadata:{
      btiGuardedPage:guardState,
      btiCheck:guardState.conflict ? 'conflicting-page-guard-state' : 'conditional-on-unknown-page-guard-state',
      loaderPolicyDoesNotImplyMappedState:true,
    },
  }));
}
