import { asAddress, boundedInteger, DebugAdapterError } from '../debug/adapter.js';

const I32_MIN = -2147483648n, I32_MAX = 2147483647n, U32_MAX = 0xffffffffn;
const I64_MIN = -(1n << 63n), I64_MAX = (1n << 63n) - 1n, U64_MAX = (1n << 64n) - 1n;

function uniqBig(values) {
  const seen = new Set(); const out = [];
  for (const value of values) { const v = BigInt(value); const key = v.toString(); if (!seen.has(key)) { seen.add(key); out.push(v); } }
  return out;
}

function numericPrimitive(value, name) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  throw new DebugAdapterError('invalid-number', `${name} must be an integer`);
}

function integerInRange(value, fallback, min, max, name) {
  const n = value == null ? fallback : numericPrimitive(value, name);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new DebugAdapterError('invalid-number', `${name} must be an integer in ${min}..${max}`);
  return n;
}

function executionBound(value, fallback, max, name) {
  const n = value == null ? fallback : numericPrimitive(value, name);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new DebugAdapterError('invalid-number', `${name} must be an integer in 1..${max}`);
  return n;
}

function strictMachineInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try { return BigInt(value.trim()); } catch { return null; }
}

export function validateCanonicalArguments(argumentsList) {
  if (!Array.isArray(argumentsList)) throw new DebugAdapterError('invalid-experiment', 'experiment case arguments must be an array');
  return argumentsList.map((value, index) => {
    if (value == null) return 0n;
    const canonical = strictMachineInteger(value);
    if (canonical == null
      || (typeof value === 'string' && value.trim() !== value)
      || (typeof value === 'string' && !/^[+-]?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(value))) {
      throw new DebugAdapterError('invalid-experiment', `experiment case argument ${index} must be a bigint, safe integer, or strict integer string`);
    }
    return canonical;
  });
}

function normalizeInteger(value, bits, signed) {
  const width = BigInt(bits);
  const mod = 1n << width;
  let n = BigInt(value) % mod;
  if (n < 0n) n += mod;
  if (signed && n >= (1n << (width - 1n))) n -= mod;
  return n;
}

function fieldWidthBits(raw) {
  if (raw == null) return 64;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 8 || raw > 64 || raw % 8 !== 0) return null;
  return raw;
}

// Machine-integer boundary for caller-provided experiment values: an unsafe
// number has already been rounded by IEEE-754 at the call site, so freezing it
// into a BigInt would publish silently wrong machine values (#5724). Such
// inputs fail closed exactly like asAddress()/strictMachineInteger().
function machineIntegerOrThrow(value, name) {
  const converted = strictMachineInteger(value);
  if (converted == null) throw new DebugAdapterError('invalid-machine-integer', `${name} must be a machine integer (exact BigInt, safe number, or integer string)`);
  return converted;
}

export function generateDifferentialInputs(spec = {}) {
  const bits = spec.bits === 32 ? 32 : 64;
  const signed = spec.signed !== false;
  const min = signed ? (bits === 32 ? I32_MIN : I64_MIN) : 0n;
  const max = signed ? (bits === 32 ? I32_MAX : I64_MAX) : (bits === 32 ? U32_MAX : U64_MAX);
  const values = [0n, 1n];
  if (signed) values.push(-1n);
  values.push(2n, 7n, 16n, 127n, 255n, 1024n);
  if (spec.boundary != null) {
    const b = machineIntegerOrThrow(spec.boundary, 'boundary'); values.push(b - 1n, b, b + 1n);
  }
  if (spec.expected != null) {
    const b = machineIntegerOrThrow(spec.expected, 'expected'); values.push(b - 1n, b, b + 1n);
  }
  values.push(max);
  if (signed) values.push(min);
  let normalized = uniqBig(values).filter((v) => v >= min && v <= max);
  const limit = boundedInteger(spec.limit, 16, 1, 64, 'differential input limit');
  normalized = normalized.slice(0, limit);
  const out = normalized.map((value,index) => ({ id:`scalar:${index}`, kind:'scalar', value }));
  if (spec.pointer === true) {
    out.push({ id:'pointer:null', kind:'pointer', value:0n });
    out.push({ id:'pointer:nonnull', kind:'pointer', value:asAddress(spec.nonNullPointer ?? 0x600000001000n, 'nonNullPointer') });
  }
  return out.slice(0, limit + (spec.pointer === true ? 2 : 0));
}

function relationExpected(hypothesis, initial, input, bits, signed) {
  const op = hypothesis.operation || hypothesis.relation || 'set';
  const x = normalizeInteger(initial ?? 0, bits, signed); const v = normalizeInteger(input ?? 0, bits, signed);
  let result;
  if (op === 'add' || op === 'increment') result = x + v;
  else if (op === 'sub' || op === 'damage' || op === 'decrement') result = x - v;
  else if (op === 'xor') result = x ^ v;
  else if (op === 'and') result = x & v;
  else if (op === 'or') result = x | v;
  else if (op === 'set' || op === 'assign') result = v;
  else return null;
  const clampMin = hypothesis.clampMin != null ? machineIntegerOrThrow(hypothesis.clampMin, 'clampMin') : null;
  const clampMax = hypothesis.clampMax != null ? machineIntegerOrThrow(hypothesis.clampMax, 'clampMax') : null;
  if (clampMin != null && clampMax != null && clampMin > clampMax) {
    throw new DebugAdapterError('invalid-hypothesis', 'clampMin must be less than or equal to clampMax');
  }
  if (clampMin != null && result < clampMin) result = clampMin;
  if (clampMax != null && result > clampMax) result = clampMax;
  return normalizeInteger(result, bits, signed);
}

function explicitIdentifier(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.trim() === '') throw new DebugAdapterError('invalid-hypothesis', `${name} must be a non-empty string`);
  return value;
}

export function compileExperiment(hypothesis, options = {}) {
  if (!hypothesis || typeof hypothesis !== 'object') throw new DebugAdapterError('invalid-hypothesis','hypothesis must be an object');
  const hypothesisId = explicitIdentifier(hypothesis.id, 'hypothesis.id');
  const functionAddress = asAddress(hypothesis.functionAddress ?? hypothesis.function ?? options.functionAddress, 'functionAddress');
  const fieldOffset = hypothesis.fieldOffset == null ? null : asAddress(hypothesis.fieldOffset, 'fieldOffset');
  const fieldSize = integerInRange(hypothesis.fieldSize, 8, 1, 8, 'fieldSize');
  const fieldBits = fieldSize * 8;
  const signed = hypothesis.signed !== false;
  const objectBase = asAddress(options.objectBase ?? hypothesis.objectBase ?? 0x600000001000n, 'objectBase');
  const initial = normalizeInteger(machineIntegerOrThrow(hypothesis.initial ?? options.initial ?? 100, 'initial'), fieldBits, signed);
  const argIndex = integerInRange(hypothesis.argumentIndex, 1, 0, 31, 'argumentIndex');
  if (fieldOffset != null && argIndex === 0) throw new DebugAdapterError('invalid-hypothesis', 'argumentIndex 0 conflicts with objectBase for field experiments');
  if (hypothesis.clampMin != null && hypothesis.clampMax != null) {
    const cMin = machineIntegerOrThrow(hypothesis.clampMin, 'clampMin');
    const cMax = machineIntegerOrThrow(hypothesis.clampMax, 'clampMax');
    if (cMin > cMax) throw new DebugAdapterError('invalid-hypothesis', 'clampMin must be less than or equal to clampMax');
  }
  const pointerInput = hypothesis.argumentKind === 'pointer' || hypothesis.pointer === true;
  const customInputs = options.inputs != null;
  if (customInputs && !Array.isArray(options.inputs)) throw new DebugAdapterError('invalid-experiment-input', 'options.inputs must be an array');
  const inputs = customInputs ? options.inputs : generateDifferentialInputs({ bits:fieldSize <= 4 ? 32 : 64, signed, boundary:hypothesis.boundary ?? hypothesis.clampMin ?? hypothesis.clampMax, pointer:pointerInput, limit:options.limit ?? 12 });
  const cases = [];
  const inputIds = new Set();
  for (let inputIndex = 0; inputIndex < inputs.length; inputIndex++) {
    const item = inputs[inputIndex];
    if (item == null || typeof item !== 'object' || Array.isArray(item)) throw new DebugAdapterError('invalid-experiment-input', `options.inputs[${inputIndex}] must be an object`);
    if (item.kind !== 'scalar' && !(pointerInput && item.kind === 'pointer')) {
      if (customInputs) throw new DebugAdapterError('invalid-experiment-input', `options.inputs[${inputIndex}].kind is not valid for this experiment`);
      continue;
    }
    if (typeof item.id !== 'string' || item.id.trim() === '') throw new DebugAdapterError('invalid-experiment-input', `options.inputs[${inputIndex}].id must be a non-empty string`);
    if (inputIds.has(item.id)) throw new DebugAdapterError('invalid-experiment-input', `duplicate experiment input id: ${item.id}`);
    inputIds.add(item.id);
    const value = strictMachineInteger(item.value);
    if (value == null) throw new DebugAdapterError('invalid-experiment-input', 'experiment input value must be a machine integer (exact BigInt, safe number, or integer string)');
    const args = Array.from({length:Math.max(argIndex + 1, 2)}, () => 0n); args[0] = objectBase; args[argIndex] = value;
    const expected = item.kind === 'scalar' && fieldOffset != null ? relationExpected(hypothesis, initial, value, fieldBits, signed) : null;
    cases.push({
      id:`${hypothesisId ?? 'hypothesis'}:${item.id}`,
      input:{ arguments:args, scalar:value },
      initialState:{ objectBase, fields:fieldOffset == null ? [] : [{ offset:fieldOffset, size:fieldSize, value:initial }] },
      watch:fieldOffset == null ? [] : [{ name:hypothesis.fieldName || null, offset:fieldOffset, size:fieldSize }],
      expected: expected == null ? null : { field:{ offset:fieldOffset, value:expected, bits:fieldBits, signed } },
    });
  }
  return {
    id:hypothesisId ?? `experiment:${functionAddress.toString(16)}`,
    hypothesis:{ ...hypothesis, functionAddress, fieldOffset },
    // An explicit hypothesis binding wins over an options override so callers
    // cannot silently re-label a hypothesis onto a different binary; identity
    // conflicts are rejected upstream before an experiment ever runs.
    functionAddress, binaryHash:hypothesis.binaryHash || options.binaryHash || null,
    cases, generated:true, compiler:'runtime-experiment-v2'
  };
}

function observedFieldValue(observation, offset) {
  const after = (observation && observation.memoryAfter) || [];
  const final = after.find((f) => f && f.offset != null && strictMachineInteger(f.offset) === offset);
  if (final && final.value != null) return { observed:true, value:final.value, source:'final-state', size:final.size };
  const deltas = (observation && observation.memoryDelta) || [];
  let touched = null;
  for (const delta of deltas) if (delta && delta.offset != null && strictMachineInteger(delta.offset) === offset && delta.after != null) touched=delta;
  if (touched) return { observed:true, value:touched.after, source:'delta-final', size:touched.size };
  return { observed:false, value:null, source:null, size:null };
}

export function compareExpected(caseSpec, observation) {
  const stop = observation && observation.stop && observation.stop.kind;
  if (stop === 'fault' || stop === 'exception' || stop === 'timeout' || stop === 'unsupported' || stop === 'cancelled') return { status:'unsupported', reason:`execution-${stop}` };
  const expected = caseSpec && caseSpec.expected;
  if (!expected) return { status:'inconclusive', reason:'no-machine-checkable-expectation' };
  if (expected.field) {
    const bits = fieldWidthBits(expected.field.bits);
    if (bits == null) return { status:'inconclusive', reason:'invalid-expected-field-bits', expected:expected.field.value };
    const offset = strictMachineInteger(expected.field.offset);
    if (offset == null) return { status:'inconclusive', reason:'invalid-expected-field-offset', expected:expected.field.value };
    const actual = observedFieldValue(observation, offset);
    if (!actual.observed) return { status:'inconclusive', reason:'expected-field-final-state-not-observed', expected:expected.field.value };
    // #5578: the observation width is part of the field contract —
    // compileExperiment() watches exactly fieldBits/8 bytes. An under-width,
    // over-width, or unknown-width observation must never produce the strong
    // supported/contradicted verdicts; only an exactly-wide observation may.
    const expectedBytes = bits / 8;
    const entrySize = Number(actual.size);
    if (!Number.isSafeInteger(entrySize) || entrySize <= 0) {
      return { status:'inconclusive', reason:'observed-field-width-unknown', expected:expected.field.value };
    }
    if (entrySize !== expectedBytes) {
      return { status:'inconclusive', reason:'observed-field-width-mismatch', observedWidth:entrySize, expectedWidth:expectedBytes, expected:expected.field.value };
    }
    const signed = expected.field.signed !== false;
    const observedRaw = strictMachineInteger(actual.value);
    const wantedRaw = strictMachineInteger(expected.field.value);
    if (observedRaw == null || wantedRaw == null) {
      return { status:'inconclusive', reason:'observed-field-value-not-an-integer', observed:actual.value, expected:expected.field.value };
    }
    const observed = normalizeInteger(observedRaw, bits, signed);
    const wanted = normalizeInteger(wantedRaw, bits, signed);
    if (observed === wanted) return { status:'supported', reason:'observed-field-matches', observed, expected:wanted, source:actual.source };
    return { status:'contradicted', reason:'observed-field-mismatch', observed, expected:wanted, source:actual.source };
  }
  if (expected.returnValue != null) {
    if (observation == null || observation.returnValue == null) return { status:'inconclusive', reason:'return-value-not-observed', expected:expected.returnValue };
    const observed = strictMachineInteger(observation.returnValue);
    const wanted = strictMachineInteger(expected.returnValue);
    if (observed == null || wanted == null) return { status:'inconclusive', reason:'return-value-not-an-integer', observed:observation.returnValue, expected:expected.returnValue };
    return observed === wanted
      ? { status:'supported', reason:'return-value-matches', observed:observation.returnValue, expected:expected.returnValue }
      : { status:'contradicted', reason:'return-value-mismatch', observed:observation.returnValue, expected:expected.returnValue };
  }
  return { status:'inconclusive', reason:'unsupported-expectation-shape' };
}

export function classifyHypothesis(caseResults, coverage = null) {
  const results = Array.isArray(caseResults) ? caseResults : [];
  const cov = coverage || { planned:results.length, executed:results.length, complete:true, truncated:false, reasons:[] };
  if (!results.length) return { status:'inconclusive', confidence:0, reason:'no-runtime-cases', coverage:cov };
  const usable = results.filter((r) => r.comparison && r.comparison.status !== 'unsupported');
  const contradicted = usable.filter((r) => r.comparison.status === 'contradicted').length;
  const supported = usable.filter((r) => r.comparison.status === 'supported').length;
  if (contradicted) return { status:'contradicted', confidence:Math.min(0.99, 0.7 + contradicted * 0.08), supported, contradicted, total:results.length, coverage:cov };
  if (!usable.length) return { status:'unsupported', confidence:0, supported:0, contradicted:0, total:results.length, coverage:cov };
  if (supported >= 3 && supported === results.length && cov.complete === true && supported === cov.planned) {
    return { status:'confirmed', confidence:Math.min(0.98, 0.75 + supported * 0.04), supported, contradicted:0, total:results.length, coverage:cov };
  }
  if (supported) return { status:'supported', confidence:Math.min(0.85, 0.55 + supported * 0.05), supported, contradicted:0, total:results.length, coverage:cov, reason:cov.complete ? 'supported-observations' : 'partial-runtime-coverage' };
  return { status:'inconclusive', confidence:0.25, supported:0, contradicted:0, total:results.length, coverage:cov };
}

export class HypothesisVerifier {
  constructor(adapter, evidenceFactory = null) { this.adapter = adapter; this.evidenceFactory = evidenceFactory; }
  async verify(experiment, options = {}) {
    // A zero-case experiment is a normal inconclusive outcome, not an input
    // error: classifyHypothesis() already defines the empty shape, so return
    // it without touching the adapter or the maxCases bound (#5658).
    if (!experiment.cases.length) {
      const coverage = { planned:0, executed:0, complete:true, truncated:false, cancelled:false, stoppedOnContradiction:false, unsupported:0, reasons:[] };
      const verdict = classifyHypothesis([], coverage);
      return { experimentId:experiment.id, verdict, coverage, cases:[] };
    }
    const results = []; const maxCases = boundedInteger(options.maxCases, experiment.cases.length, 1, 64, 'maxCases');
    const maxSteps = executionBound(options.maxSteps, 20000, 1000000, 'maxSteps');
    const timeoutMs = options.timeoutMs == null ? undefined : executionBound(options.timeoutMs, undefined, 60000, 'timeoutMs');
    const planned = experiment.cases.length;
    const reasons = [];
    if (maxCases < planned) reasons.push('max-cases');
    let cancelled = false, stoppedOnContradiction = false;
    for (const testCase of experiment.cases.slice(0,maxCases)) {
      let observation, launchCanonicalInput = null;
      if (options.signal && options.signal.aborted) {
        observation = { stop:{ kind:'cancelled', message:String(options.signal.reason || 'cancelled') }, memoryDelta:[], memoryAfter:[], returnValue:null };
      } else {
        const objectMemory = (testCase.initialState.fields || []).map((f) => ({ offset:f.offset, size:f.size, value:f.value }));
        try {
          const canonicalArgs = validateCanonicalArguments(testCase.input?.arguments);
          const launchResult = await this.adapter.launch({ address:experiment.functionAddress, arguments:canonicalArgs, objectBase:testCase.initialState.objectBase, objectMemory, watch:testCase.watch, memoryMappings:options.memoryMappings || [], globals:options.globals || [], maxObjectSize:options.maxObjectSize, traceMemoryReads:!!options.traceMemoryReads }, { signal:options.signal });
          launchCanonicalInput = launchResult?.canonicalInput || null;
          observation = await this.adapter.resume({ maxSteps, timeoutMs, signal:options.signal });
        } catch (error) {
          const code = String(error && error.code || '');
          const kind = options.signal && options.signal.aborted ? 'cancelled' :
            code === 'unsupported' ? 'unsupported' : code === 'timeout' ? 'timeout' : code === 'cancelled' || code === 'stale-request' ? 'cancelled' :
            (code === 'oob' || code === 'permission' || code === 'fault' || code === 'mmio-unknown') ? 'fault' : 'exception';
          observation = { stop:{ kind, message:(error && error.message) || String(error) }, memoryDelta:[], memoryAfter:[], returnValue:null };
        }
      }
      const comparison = compareExpected(testCase, observation);
      const evidence = this.evidenceFactory ? this.evidenceFactory({ experiment, testCase, observation, comparison, launchCanonicalInput }) : null;
      results.push({ case:testCase, observation, comparison, evidence });
      if (comparison.status === 'unsupported' && observation.stop && observation.stop.kind === 'cancelled') { cancelled=true; reasons.push('cancelled'); break; }
      if (options.stopOnContradiction !== false && comparison.status === 'contradicted') { stoppedOnContradiction=true; reasons.push('stop-on-contradiction'); break; }
    }
    const unsupported=results.filter((r)=>r.comparison?.status==='unsupported').length;
    if(unsupported) reasons.push('unsupported-cases');
    const complete=results.length===planned && unsupported===0 && !cancelled;
    const coverage={planned,executed:results.length,complete,truncated:results.length<planned,cancelled,stoppedOnContradiction,unsupported,reasons:[...new Set(reasons)]};
    return { experimentId:experiment.id, verdict:classifyHypothesis(results,coverage), coverage, cases:results };
  }
}
