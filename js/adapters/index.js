import { recordFallback } from '../core/wasm-telemetry.js';
import { DebugAdapter, DebugAdapterError, asAddress, boundedInteger, normalizeBreakpoint, normalizeCapabilities } from '../debug/adapter.js';
import { RemoteProtocolClient } from '../debug/remote-protocol.js';
import { RuntimeMemoryMap, createSandboxMemoryMap, RUNTIME_HEAP_BASE, RUNTIME_HEAP_SIZE } from '../runtime/memory.js';
import { TraceRingBuffer } from '../trace/ring-buffer.js';
import { createFunctionSandbox, DEFAULT_OBJECT_BASE } from '../symbolic/function-sandbox.js';
import { symbolicExecute } from '../symbolic/executor.js';
import { STACK_TOP } from '../emu.js';

const REMOTE_ARRAY_LIMITS = Object.freeze({ threads:1024, modules:4096, backtrace:4096, breakpoints:4096, trace:20000 });
// #5842: individual trace capabilities multiplex into trace({capability})
// via DebugAdapter._traceCapability; each advertised capability must return
// only its own event class instead of the whole buffer snapshot.
const TRACE_CAPABILITY_EVENT_TYPES = Object.freeze({
  traceCall: 'call',
  traceReturn: 'return',
  traceBranch: 'branch',
  traceMemoryWrite: 'memory-write',
});
const REMOTE_TRACE_MULTIPLEX_CAPABILITIES = Object.freeze(new Set(['traceFunction','traceCall','traceReturn','traceBranch','traceMemoryWrite','traceMemoryRead']));
const REMOTE_CALL_METHODS = new Set(['attach','launch','pause','resume','stepInto','stepOver','stepOut','removeBreakpoint','listBreakpoints','readRegisters','writeRegister','readMemory','writeMemory','getThreads','getModules','getBacktrace','evaluate','trace','watchMemory']);

// Listener isolation must cover async failures too: a listener returning a
// promise that later rejects would otherwise leak an unhandledRejection
// through the sync-only try/catch (#5931).
function invokeListener(fn, packet) {
  try {
    const result = fn(packet);
    if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => { /* listener isolation */ });
  } catch { recordFallback('index:catch_L29'); }
}

// Execution budgets measure elapsed time, so they need a monotonic clock:
// Date.now() jumps with NTP/host/VM corrections and would defer or fire the
// sandbox resume timeout at the wrong moment (#6075).
function defaultMonotonicNow() {
  try {
    const perf = globalThis.performance;
    if (typeof perf?.now === 'function') {
      const now = perf.now();
      if (Number.isFinite(now)) return now;
    }
  } catch { recordFallback('index:catch_L42'); }
  try {
    const hrtime = globalThis.process?.hrtime;
    if (typeof hrtime?.bigint === 'function') {
      const now = Number(hrtime.bigint()) / 1e6;
      if (Number.isFinite(now)) return now;
    }
  } catch { recordFallback('index:catch_L49'); }
  throw new DebugAdapterError('monotonic-clock-unavailable', 'a monotonic clock is required for local sandbox execution');
}

function cloneRegisters(emu) {
  const out = {};
  for (let i = 0; i <= 30; i++) out[`x${i}`] = emu.get(`x${i}`);
  out.sp = emu.sp; out.pc = emu.pc; return out;
}
function registerDelta(before, after) {
  const out = {};
  for (const key of Object.keys(after || {})) if (before[key] !== after[key]) out[key] = { before:before[key], after:after[key] };
  return out;
}
// Structured EmulatorFault/memory-access codes (js/emu.js, js/runtime/memory.js)
// whose identity must decide the stop taxonomy instead of the human-readable
// message (issue #5838).
const FAULT_CODES = new Set(['unmapped-memory', 'unresolved-fixup', 'memory-read-failed', 'oob', 'permission', 'mmio-unknown']);
const RESUMABLE_STOP_CODES = new Set(['max-steps', 'paused', 'cancelled']);
function clearResumableStop(emulator) {
  if (emulator.stopCode != null) {
    if (RESUMABLE_STOP_CODES.has(emulator.stopCode)) {
      emulator.stopped = null;
      emulator.stopCode = null;
    }
    return;
  }
  if (emulator.stopped === 'paused' || emulator.stopped === 'cancelled') emulator.stopped = null;
}
function classifyStop(result, stopCode) {
  const code = result && (result.faultCode != null ? result.faultCode : result.code);
  const structured = code != null ? String(code) : null;
  const reason = String(result?.stopped ?? result?.reason ?? '');
  if (structured && FAULT_CODES.has(structured)) return { kind:'fault', code:structured, message:reason };
  // REG-RUNTIME-STOP-CODE (tests/io-probe.test.mjs): English _add(1, 2)
  // returns 3. Only a top-level return may publish x0, regardless of the
  // translated message. A thrown error can also supply its own code.
  if (code == null && stopCode === 'program-return') return { kind:'return', message:reason };
  if (stopCode === 'max-steps' || stopCode === 'timeout') return { kind:'timeout', message:reason };
  if (!reason) return { kind:'paused', message:null };
  if (/timeout/i.test(reason)) return { kind:'timeout', message:reason };
  if (/unsupported|未対応|対応していない|実行できません|まだ実行できません/i.test(reason)) return { kind:'unsupported', message:reason };
  if (/paused/i.test(reason)) return { kind:'paused', message:reason };
  if (/cancelled|stale-request/i.test(reason)) return { kind:'cancelled', message:reason };
  if (/oob|unmapped|permission|fault|MMIO/i.test(reason)) return { kind:'fault', message:reason };
  return { kind:'exception', message:reason };
}
function cancelledRunResult(emulator) {
  const meta = typeof emulator.traceSnapshot === 'function'
    ? emulator.traceSnapshot()
    : { events:[], truncated:false, dropped:0, limit:0 };
  let returnValue = null;
  try { returnValue = emulator.get('x0'); } catch { returnValue = null; }
  return {
    hitBreakpoint:false,
    steps:emulator.steps || 0,
    finalPc:emulator.pc,
    traceTruncated:meta.truncated,
    traceDropped:meta.dropped,
    stopped:'cancelled',
    faultCode:emulator.faultCode || null,
    returnValue,
    before:[],
    after:[],
    touchedFields:[],
    modifiedObjectRanges:[],
    takenBranches:[],
    trace:meta.events,
    traceMeta:{ truncated:meta.truncated, dropped:meta.dropped, limit:meta.limit },
    log:(emulator.log || []).slice(),
    engine:'function-sandbox',
  };
}
function callsFromTrace(trace) {
  // The emulator records both a generic instruction event and a typed call
  // event for each BL/BLR. Pair those representations by instruction site so
  // resume() does not report one executed call twice, while preserving
  // legacy-only and repeated same-site calls.
  const typedBySite = new Map();
  for (const e of trace || []) {
    if (e?.type !== 'call') continue;
    const site = e.addr ?? e.address;
    if (site == null) continue;
    const key = typeof site === 'bigint' ? site.toString() : String(site);
    typedBySite.set(key, (typedBySite.get(key) || 0) + 1);
  }
  const out = [];
  for (const e of trace || []) {
    if (e?.type === 'call') {
      out.push({ type:'call', address:e.addr ?? e.address, target:e.target ?? null, indirect:!!e.indirect, text:e.text });
      continue;
    }
    if (!/^(bl|blr)\b/i.test(e?.text || '')) continue;
    const site = e.addr ?? e.address;
    if (site != null) {
      const key = typeof site === 'bigint' ? site.toString() : String(site);
      const remaining = typedBySite.get(key) || 0;
      if (remaining > 0) {
        if (remaining === 1) typedBySite.delete(key);
        else typedBySite.set(key, remaining - 1);
        continue;
      }
    }
    const match = /^bl\s+#?(0x[0-9a-f]+|[0-9]+)/i.exec(e.text || '');
    let target = null; try { if (match) target = BigInt(match[1]); } catch { target = null; }
    out.push({ type:'call', address:e.addr ?? e.address, target, indirect:/^blr\b/i.test(e.text || ''), text:e.text });
  }
  return out;
}
function returnsFromTrace(trace) {
  // ARM64e authenticated returns `retaa`/`retab` are return instructions too
  // (#5306): the bare `ret\b` boundary never held before the 'a'/'b' suffix,
  // so the local sandbox's traceReturn surface dropped them.
  return (trace || []).filter((e) => /^ret(aa|ab)?\b/i.test(e.text || '')).map((e) => ({ type:'return', address:e.addr ?? e.address, text:e.text }));
}
function isConditionalBranch(text) { return /^((b\.[a-z]+)|cbz|cbnz|tbz|tbnz)\b/i.test(text || ''); }
function isRegisterName(reg) { return /^(x([0-9]|[12][0-9]|30)|w([0-9]|[12][0-9]|30)|sp|pc)$/.test(reg); }
function breakpointRemovalId(id) {
  const value = id && typeof id === 'object' && !Array.isArray(id) ? id.id : id;
  if (typeof value !== 'string' || !value) throw new DebugAdapterError('invalid-breakpoint', 'breakpoint id must be a non-empty string');
  return value;
}
function registerSelector(reg) {
  if (typeof reg !== 'string' || !isRegisterName(reg)) throw new DebugAdapterError('invalid-register', 'unsupported register selector');
  return reg;
}
function isRemoteRegisterName(reg) {
  return typeof reg === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(reg);
}
function remoteRegisterSelector(reg) {
  if (!isRemoteRegisterName(reg)) throw new DebugAdapterError('invalid-register', 'unsupported register selector');
  return reg;
}
function remoteRegisterWriteValue(reg, value) {
  let normalized;
  if (typeof value === 'bigint') normalized = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) normalized = BigInt(value);
  else if (typeof value === 'string' && (/^[0-9]+$/.test(value) || /^0x[0-9a-f]+$/i.test(value))) normalized = BigInt(value);
  else throw new DebugAdapterError('invalid-register-value', 'register value must be a non-negative integer scalar');
  const bits = /^w([0-9]|[12][0-9]|30)$/.test(reg) ? 32n : 64n;
  if (normalized < 0n || normalized >= (1n << bits)) {
    throw new DebugAdapterError('invalid-register-value', `${reg} register value exceeds ${bits}-bit unsigned range`);
  }
  return normalized;
}
function evaluateExpressionText(expression) {
  if (typeof expression !== 'string') throw new DebugAdapterError('invalid-argument', 'evaluate expression must be a string');
  return expression;
}
function registerWriteValue(reg, value) {
  let normalized;
  if (typeof value === 'bigint') normalized = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) normalized = BigInt(value);
  else if (typeof value === 'string' && (/^[0-9]+$/.test(value) || /^0x[0-9a-f]+$/i.test(value))) normalized = BigInt(value);
  else throw new DebugAdapterError('invalid-register-value', 'register value must be a non-negative integer scalar');
  const bits = reg.startsWith('w') ? 32n : 64n;
  if (normalized < 0n || normalized >= (1n << bits)) {
    throw new DebugAdapterError('invalid-register-value', `${reg} register value exceeds ${bits}-bit unsigned range`);
  }
  return normalized;
}
function memoryReadSize(size, fallback) {
  const value = size == null ? fallback : size;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new DebugAdapterError('invalid-size','memory read size must be a positive safe integer');
  return value;
}
function initialMemorySize(value) {
  if (value == null) return 8;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || ![1, 2, 4, 8].includes(value)) {
    throw new DebugAdapterError('invalid-argument', 'initial memory size must be 1, 2, 4, or 8 bytes');
  }
  return value;
}
function initialMemoryValue(value) {
  if (value == null) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) return BigInt(value);
  if (typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value)) return BigInt(value);
  throw new DebugAdapterError('invalid-argument', 'initial memory value must be an integer scalar');
}
function resumeSignal(value) {
  if (value == null) return null;
  if ((typeof value !== 'object' && typeof value !== 'function')
    || typeof value.addEventListener !== 'function'
    || typeof value.removeEventListener !== 'function') {
    throw new DebugAdapterError('invalid-argument', 'signal must be AbortSignal-compatible');
  }
  return value;
}
function resumeProgressCallback(value) {
  if (value == null) return null;
  if (typeof value !== 'function') throw new DebugAdapterError('invalid-argument', 'onProgress must be a function');
  return value;
}

function remoteArray(result, key, max, name) {
  const value = Array.isArray(result) ? result : result && Array.isArray(result[key]) ? result[key] : null;
  if (!value) throw new DebugAdapterError('malformed-remote', `${name} response must be an array`);
  if (value.length > max) throw new DebugAdapterError('too-large', `${name} response exceeds ${max} entries`);
  return value.slice();
}
function remoteBytes(result, expected) {
  const nested = result && result.bytes;
  const source = result instanceof Uint8Array ? [...result]
    : Array.isArray(result) ? result
    : nested instanceof Uint8Array ? [...nested]
    : Array.isArray(nested) ? nested
    : null;
  if (!source) throw new DebugAdapterError('malformed-remote', 'remote memory response must contain bytes');
  if (source.length !== expected) throw new DebugAdapterError('short-read', `remote memory read returned ${source.length} of ${expected} bytes`);
  for (const byte of source) if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new DebugAdapterError('malformed-remote', 'remote memory response contains an invalid byte');
  return Uint8Array.from(source);
}
function remoteRegisters(result) {
  const registers = result && result.registers && typeof result.registers === 'object' ? result.registers : result;
  if (!registers || typeof registers !== 'object' || Array.isArray(registers)) throw new DebugAdapterError('malformed-remote', 'remote register response must be an object');
  const entries = Object.entries(registers);
  if (entries.length > 256) throw new DebugAdapterError('too-large', 'remote register response exceeds 256 registers');
  const out = {};
  for (const [name,value] of entries) {
    if (name.length > 64) throw new DebugAdapterError('malformed-remote', 'remote register name is too long');
    if (typeof value === 'string' && value.length > 128) throw new DebugAdapterError('malformed-remote', 'remote register value is too long');
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint' && value != null) throw new DebugAdapterError('malformed-remote', 'remote register value must be scalar');
    Object.defineProperty(out, name, { value, enumerable:true, configurable:true, writable:true });
  }
  return out;
}
function remoteTrace(result) {
  const trace = result && Array.isArray(result.events) ? result : Array.isArray(result) ? { events:result } : null;
  if (!trace) throw new DebugAdapterError('malformed-remote', 'remote trace response must contain events');
  if (trace.events.length > REMOTE_ARRAY_LIMITS.trace) throw new DebugAdapterError('too-large', `remote trace exceeds ${REMOTE_ARRAY_LIMITS.trace} events`);
  return { ...trace, events:trace.events.slice() };
}

export class LocalFunctionSandboxAdapter extends DebugAdapter {
  constructor(io, options = {}) {
    super({ id:options.id ?? 'local-function-sandbox', kind:'local-sandbox', capabilities:{
      launch:true,pause:true,resume:true,stepInto:true,breakpointAddress:true,removeBreakpoint:true,listBreakpoints:true,readRegisters:true,writeRegister:true,
      readMemory:true,writeMemory:true,threads:true,modules:true,backtrace:true,evaluate:true,
      traceFunction:true,traceCall:true,traceReturn:true,traceBranch:true,traceMemoryWrite:true,cancel:true
    }});
    this.io = io || {};
    this.options = options;
    this.sandbox = null;
    this.memoryMap = null;
    this.breakpoints = new Map();
    this.traceBuffer = new TraceRingBuffer(options.trace || {});
    this.traceState = { suppressMemory:false, runMemoryEvents:null };
    this.epoch = 0;
    this.launchGeneration = 0;
    this.initialRegisters = null;
    this.lastResult = null;
    this.cancelled = false;
    this.running = false;
    this.activeRun = null;
    this.traceCursor = 0;
    this.branchCursor = 0;
  }
  async launch(spec = {}, options = {}) {
    this.require('launch');
    // #5268: HypothesisVerifier forwards { signal } so a caller can cancel
    // during the launch phase (sandbox setup, initial stores); dropping the
    // second argument left slow setups unstoppable. The same
    // AbortSignal-compatible contract as resume() applies, and a signal that
    // is already aborted fails fast before any setup work.
    const signal = resumeSignal(options?.signal);
    if (signal && signal.aborted) {
      throw new DebugAdapterError('cancelled', 'local sandbox launch was cancelled before it started', { kind: 'cancelled' });
    }
    const address = asAddress(spec.address ?? spec.functionAddress);
    const objectBase = spec.objectBase == null ? DEFAULT_OBJECT_BASE : asAddress(spec.objectBase);
    const heapBase = spec.heapBase == null ? RUNTIME_HEAP_BASE : asAddress(spec.heapBase,'heapBase');
    const heapSize = boundedInteger(spec.heapSize, RUNTIME_HEAP_SIZE, 0x1000, 16 * 1024 * 1024, 'heapSize');
    const memoryMap = spec.memoryMap instanceof RuntimeMemoryMap ? spec.memoryMap : createSandboxMemoryMap({
      objectBase, objectSize:boundedInteger(spec.maxObjectSize, 0x10000, 0x100, 16 * 1024 * 1024, 'maxObjectSize'),
      stackTop:STACK_TOP, heapBase, heapSize, globals:spec.globals ?? [], signal,
      // REG-EMU-IMAGE-PAGE (runtime-app-io-alignment-4592.test.mjs):
      // default launches can read the image. Explicit layouts stay authoritative.
      mappings:spec.memoryMappings ?? (spec.globals == null ? this.io.image?.mappings : null) ?? []
    });
    const launchGeneration = ++this.launchGeneration;
    const sandbox = createFunctionSandbox(this.io, { objectBase, maxObjectSize:spec.maxObjectSize });
    const traceBuffer = new TraceRingBuffer(this.options.trace || {});
    const traceState = { suppressMemory:false, runMemoryEvents:null };
    const emu = sandbox.emulator;
    emu.configureHeap({ base: heapBase, size: heapSize });
    let initializing = true;
    const rawLoad = emu.load.bind(emu), rawStore = emu.store.bind(emu);
    emu.load = async (addr,size) => {
      const region = memoryMap.assert(addr,size,'read');
      const value = await rawLoad(addr,size);
      if (!initializing && spec.traceMemoryReads && !traceState.suppressMemory) {
        const event = { type:'memory-read', address:BigInt(addr), size, region:region.kind, value };
        const accepted = traceBuffer.push(event);
        if (accepted && Array.isArray(traceState.runMemoryEvents)) traceState.runMemoryEvents.push(event);
      }
      return value;
    };
    emu.store = async (addr,size,value) => {
      const region = memoryMap.assert(addr,size,'write');
      const before = await rawLoad(addr,size);
      await rawStore(addr,size,value);
      if (!initializing && !traceState.suppressMemory) {
        const event = { type:'memory-write', address:BigInt(addr), size, region:region.kind, before, after:BigInt.asUintN(size * 8, BigInt(value)) };
        const accepted = traceBuffer.push(event);
        if (accepted && Array.isArray(traceState.runMemoryEvents)) traceState.runMemoryEvents.push(event);
      }
    };
    try {
      await sandbox.setup(address, {
        args:spec.arguments || spec.args || [], registers:spec.registers || {}, objectBase, objectAsArg0:spec.objectAsArg0,
        objectMemory:spec.objectMemory || spec.fakeObject || [], stackMemory:spec.stack || spec.stackMemory || [], watch:spec.watch || [],
        breakpoints:[...this.breakpoints.values()].filter((b) => b.enabled && b.address != null).map((b) => b.address),
        // #5268: setup itself observes the launch signal so an abort during
        // slow initialization stops the remaining setup work.
        signal,
      });
    } catch (error) {
      if (error && error.code === 'sandbox-setup-cancelled') {
        throw new DebugAdapterError('cancelled', 'local sandbox launch was cancelled during setup', { kind: 'cancelled' });
      }
      throw error;
    }
    const canonicalHeap = [];
    for (const item of spec.heap || []) {
      if (signal?.aborted) throw new DebugAdapterError('cancelled', 'local sandbox launch was cancelled during setup', { kind: 'cancelled' });
      const heapAddress = asAddress(item.address);
      const heapSize = initialMemorySize(item.size);
      const heapValue = BigInt.asUintN(heapSize * 8, initialMemoryValue(item.value));
      await emu.store(heapAddress, heapSize, heapValue);
      canonicalHeap.push({ address:heapAddress.toString(), size:heapSize, value:heapValue.toString() });
    }
    const canonicalGlobals = [];
    for (const item of spec.globalValues || []) {
      if (signal?.aborted) throw new DebugAdapterError('cancelled', 'local sandbox launch was cancelled during setup', { kind: 'cancelled' });
      const globalAddress = asAddress(item.address);
      const globalSize = initialMemorySize(item.size);
      const globalValue = BigInt.asUintN(globalSize * 8, initialMemoryValue(item.value));
      await emu.store(globalAddress, globalSize, globalValue);
      canonicalGlobals.push({ address:globalAddress.toString(), size:globalSize, value:globalValue.toString() });
    }
    if (canonicalHeap.length || canonicalGlobals.length) {
      sandbox.canonicalInput.heap = canonicalHeap;
      sandbox.canonicalInput.globalValues = canonicalGlobals;
    }
    const initialRegisters = cloneRegisters(emu);
    initializing = false;
    if (signal?.aborted) throw new DebugAdapterError('cancelled', 'local sandbox launch was cancelled during setup', { kind: 'cancelled' });
    if (launchGeneration !== this.launchGeneration) {
      throw new DebugAdapterError('stale-launch', 'local sandbox launch was invalidated by a newer launch or disconnect', { launchGeneration, currentGeneration:this.launchGeneration });
    }
    if (this.activeRun) {
      this.activeRun.cancelled = true;
      this.activeRun.sandbox.emulator.stopped = 'stale-request';
      this.activeRun.sandbox.emulator.stopCode = 'stale-request';
      this.activeRun.controller?.abort();
      this.activeRun = null;
    }
    this.memoryMap = memoryMap;
    this.sandbox = sandbox;
    this.traceBuffer = traceBuffer;
    this.traceState = traceState;
    this.cancelled = false; this.running = false; this.traceCursor = 0; this.branchCursor = 0; this.epoch++;
    this.initialRegisters = initialRegisters;
    this.lastResult = null;
    return { launched:true, address, epoch:this.epoch, memory:memoryMap.snapshot(), capabilities:this.capabilities, canonicalInput:sandbox.canonicalInput };
  }
  ensureSandbox() { if (!this.sandbox) throw new DebugAdapterError('not-launched', 'launch a function before using the local sandbox'); return this.sandbox; }
  async disconnect() {
    this.launchGeneration++;
    if (this.activeRun) {
      this.activeRun.cancelled = true;
      this.activeRun.sandbox.emulator.stopped = 'cancelled';
      this.activeRun.sandbox.emulator.stopCode = 'cancelled';
      this.activeRun.controller?.abort();
      this.activeRun = null;
    }
    this.cancelled = true; this.running = false; this.sandbox = null; this.memoryMap = null; this.initialRegisters = null; this.lastResult = null;
    this.traceBuffer = new TraceRingBuffer(this.options.trace || {}); this.traceState = { suppressMemory:false, runMemoryEvents:null }; this.traceCursor = 0; this.branchCursor = 0;
    return super.disconnect();
  }
  async pause() {
    const run = this.activeRun;
    if (run) { run.paused = true; run.sandbox.emulator.stopped = 'paused'; run.sandbox.emulator.stopCode = 'paused'; }
    return { paused:true };
  }
  async cancel() {
    this.require('cancel');
    const run = this.activeRun;
    this.cancelled = true;
    if (run) {
      run.cancelled = true;
      run.sandbox.emulator.stopped = 'cancelled';
      run.sandbox.emulator.stopCode = 'cancelled';
      run.controller?.abort();
    }
    return { cancelled:!!run };
  }
  async resume(options = {}) {
    const sandbox = this.ensureSandbox();
    if (this.activeRun) throw new DebugAdapterError('already-running', 'local sandbox already has an active execution');
    const signal = resumeSignal(options.signal);
    const onProgress = resumeProgressCallback(options.onProgress);
    const traceState = this.traceState;
    const maxSteps = boundedInteger(options.maxSteps, 20000, 1, 1000000, 'maxSteps');
    const timeoutMs = options.timeoutMs == null ? null : boundedInteger(options.timeoutMs, 2000, 10, 30000, 'timeoutMs');
    // Injectable per call or at construction time (tests, embedders) so the
    // budget is observable without relying on the wall clock (#6075).
    const monotonicNow = typeof options.monotonicNow === 'function'
      ? options.monotonicNow
      : (typeof this.options?.monotonicNow === 'function' ? this.options.monotonicNow : defaultMonotonicNow);
    // A clock is only required when the caller requested an elapsed-time
    // budget; timeout-free resumes preserve their existing behavior even in a
    // runtime without a monotonic clock implementation.
    const started = timeoutMs == null ? null : monotonicNow();
    const initiallyCancelled = !!(signal && signal.aborted);
    const controller = new AbortController();
    const run = { sandbox, epoch:this.epoch, cancelled:initiallyCancelled, paused:false, kind:'resume', memoryEvents:[], controller };
    let onAbort = null;
    this.activeRun = run;
    try {
      traceState.runMemoryEvents = run.memoryEvents;
      this.cancelled = run.cancelled;
      clearResumableStop(sandbox.emulator);
      onAbort = () => {
        run.cancelled = true;
        run.sandbox.emulator.stopped = 'cancelled';
        run.sandbox.emulator.stopCode = 'cancelled';
        if (this.activeRun === run) this.cancelled = true;
        controller.abort();
      };
      if (signal && !run.cancelled) {
        signal.addEventListener('abort', onAbort, { once:true });
        if (signal.aborted) onAbort();
      }
      if (run.cancelled) {
        sandbox.emulator.stopped = 'cancelled';
        sandbox.emulator.stopCode = 'cancelled';
        controller.abort();
      }
      this.running = true;
      let result;
      try {
        result = await sandbox.run({ maxSteps, signal:controller.signal, onProgress:(n) => {
          if (run.cancelled) { sandbox.emulator.stopped = 'cancelled'; sandbox.emulator.stopCode = 'cancelled'; }
          else if (run.paused) { sandbox.emulator.stopped = 'paused'; sandbox.emulator.stopCode = 'paused'; }
          else if (timeoutMs != null && monotonicNow() - started >= timeoutMs) { sandbox.emulator.stopped = 'timeout'; sandbox.emulator.stopCode = 'timeout'; }
          if (onProgress) onProgress(n);
        } });
      } catch (error) {
        if (!(run.cancelled && controller.signal.aborted && error && error.name === 'AbortError')) throw error;
        result = cancelledRunResult(sandbox.emulator);
      }
      if (this.activeRun !== run || sandbox !== this.sandbox || run.epoch !== this.epoch) {
        throw new DebugAdapterError('stale-run', 'local sandbox run was invalidated by a newer launch or session change', { runEpoch:run.epoch, currentEpoch:this.epoch });
      }
      this.lastResult = this._normalizeResult(result, run.memoryEvents); return this.lastResult;
    } finally {
      if (traceState.runMemoryEvents === run.memoryEvents) traceState.runMemoryEvents = null;
      if (this.activeRun === run) {
        this.activeRun = null;
        this.running = false;
        this.cancelled = run.cancelled;
      }
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  async stepInto() {
    const sandbox = this.ensureSandbox();
    if (this.activeRun) throw new DebugAdapterError('already-running', 'local sandbox already has an active execution');
    const run = { sandbox, epoch:this.epoch, cancelled:false, kind:'step' };
    this.activeRun = run;
    this.running = true;
    try {
      if (sandbox.emulator.stopped === 'paused' || sandbox.emulator.stopped === 'max-steps') sandbox.emulator.stopped = null;
      if (sandbox.emulator.stopCode === 'paused' || sandbox.emulator.stopCode === 'max-steps') sandbox.emulator.stopCode = null;
      const before = cloneRegisters(sandbox.emulator); const raw = await sandbox.step();
      if (this.activeRun !== run || sandbox !== this.sandbox || run.epoch !== this.epoch) {
        throw new DebugAdapterError('stale-run', 'local sandbox step was invalidated by a newer launch or session change', { runEpoch:run.epoch, currentEpoch:this.epoch });
      }
      const after = cloneRegisters(sandbox.emulator); const event = { type:'instruction', address:before.pc, addr:before.pc, text:raw.text, ok:raw.ok, reason:raw.reason };
      this.traceBuffer.push(event);
      if (isConditionalBranch(raw.text)) {
        const recorded = (sandbox.emulator.trace || []).slice(this.traceCursor).find((e) => e && e.addr === before.pc && e.branch && e.branch.conditional === true && typeof e.branch.taken === 'boolean');
        let taken = null;
        if (recorded) taken = recorded.branch.taken;
        else if (after.pc !== before.pc + 4n) taken = true;
        const branchEvent = { type:'branch', address:before.pc, text:raw.text, next:after.pc, taken };
        if (taken === null) branchEvent.ambiguous = true;
        this.traceBuffer.push(branchEvent);
        this.branchCursor++;
      }
      const freshTrace = (sandbox.emulator.trace || []).slice(this.traceCursor);
      const directCalls = callsFromTrace(freshTrace.filter((e) => e?.type === 'call'));
      if (directCalls.length) for (const call of directCalls) this.traceBuffer.push(call);
      else for (const call of callsFromTrace([event])) this.traceBuffer.push(call);
      for (const ret of returnsFromTrace([event])) this.traceBuffer.push(ret);
      this.traceCursor = (sandbox.emulator.trace || []).length;
      return { ...raw, state:sandbox.state(), registerDelta:registerDelta(before,after), stop:classifyStop(raw, sandbox.emulator.stopCode) };
    } finally {
      if (this.activeRun === run) {
        this.activeRun = null;
        this.running = false;
      }
    }
  }
  _hasEnabledAddressBreakpoint(address) {
    for (const candidate of this.breakpoints.values()) {
      if (candidate.kind === 'address' && candidate.enabled && candidate.address === address) return true;
    }
    return false;
  }
  async setBreakpoint(spec) {
    const bp = normalizeBreakpoint(spec);
    if (bp.kind !== 'address') return super.setBreakpoint(bp);
    this.require('breakpointAddress');
    const previous = this.breakpoints.get(bp.id);
    this.breakpoints.set(bp.id,bp);
    if (this.sandbox && previous?.kind === 'address' && previous.address != null && !this._hasEnabledAddressBreakpoint(previous.address)) this.sandbox.removeBreakpoint(previous.address);
    if (this.sandbox && bp.enabled) this.sandbox.addBreakpoint(bp.address);
    return bp;
  }
  async removeBreakpoint(id) {
    this.require('removeBreakpoint');
    const key = breakpointRemovalId(id); const bp = this.breakpoints.get(key); if (!bp) return false;
    this.breakpoints.delete(key);
    if (this.sandbox && bp.address != null && !this._hasEnabledAddressBreakpoint(bp.address)) this.sandbox.removeBreakpoint(bp.address);
    return true;
  }
  async listBreakpoints() {
    this.require('listBreakpoints');
    // Snapshot copies: normalizeBreakpoint() results are unfrozen, so handing
    // out the internal Map's objects let a caller edit the ledger (and its
    // addresses) without touching the emulator's registered breakpoints,
    // desyncing management state from runtime state and leaving stale
    // breakpoints behind on removal (#5679).
    return [...this.breakpoints.values()].map((bp) => ({ ...bp }));
  }
  async readRegisters() { this.require('readRegisters'); return cloneRegisters(this.ensureSandbox().emulator); }
  async writeRegister(reg,value) {
    this.require('writeRegister');
    const name = registerSelector(reg);
    const sandbox = this.ensureSandbox(); const v = registerWriteValue(name, value);
    if (name === 'pc') sandbox.emulator.pc = asAddress(v,'pc'); else sandbox.setRegister(name,v);
    return { register:name, value:name === 'pc' ? sandbox.emulator.pc : sandbox.getRegister(name) };
  }
  async readMemory(address,size) {
    this.require('readMemory');
    const sandbox = this.ensureSandbox(); const epoch = this.epoch; const memoryMap = this.memoryMap; const n = memoryReadSize(size, 8);
    if (n > 1024*1024) throw new DebugAdapterError('too-large','memory read exceeds 1 MiB');
    const start = asAddress(address); memoryMap.assert(start,n,'read');
    const bytes = await sandbox.emulator.dump(start,n);
    if (sandbox !== this.sandbox || epoch !== this.epoch) throw new DebugAdapterError('stale-request','memory read was invalidated by a newer launch or session change', { requestEpoch:epoch, currentEpoch:this.epoch });
    return bytes;
  }
  async writeMemory(address,bytes) {
    this.require('writeMemory');
    const sandbox = this.ensureSandbox(); const epoch = this.epoch; const memoryMap = this.memoryMap; const traceState = this.traceState;
    const WRITE_LIMIT = 256*1024;
    let data;
    if (bytes instanceof Uint8Array) data = bytes;
    else {
      // Bound the input consumption to the limit before materializing (#5750):
      // Array.from would enumerate an arbitrary Iterable to the end, letting
      // huge/infinite iterators bypass the "bounded remote write" contract.
      const iterator = bytes?.[Symbol.iterator];
      if (typeof iterator === 'function' && typeof bytes !== 'string') {
        data = new Uint8Array(WRITE_LIMIT + 1);
        let n = 0;
        for (const byte of bytes) {
          if (n >= WRITE_LIMIT) throw new DebugAdapterError('too-large','memory write exceeds 256 KiB');
          if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new DebugAdapterError('invalid-byte','memory write contains a non-byte value');
          data[n++] = byte;
        }
        data = data.subarray(0, n);
      } else {
        throw new DebugAdapterError('invalid-byte', 'memory write requires a byte array');
      }
    }
    if (data.length > WRITE_LIMIT) throw new DebugAdapterError('too-large','memory write exceeds 256 KiB');
    // The address is validated before the empty-data shortcut: an empty write
    // must not succeed for a malformed/negative address (#6077).
    const start = asAddress(address);
    // RuntimeMemoryMap intentionally rejects a zero-byte size.  Empty writes
    // retain their no-op semantics after address validation and therefore do
    // not perform a mapping/permission assertion.
    if (!data.length) return { written:0 };
    memoryMap.assert(start,data.length,'write'); const emu = sandbox.emulator;
    traceState.suppressMemory = Number(traceState.suppressMemory || 0) + 1;
    try {
      for (let i=0;i<data.length;i+=8) {
        const n=Math.min(8,data.length-i); let value=0n;
        for(let j=n-1;j>=0;j--) value=(value<<8n)|BigInt(data[i+j]);
        await emu.store(start+BigInt(i),n,value);
        if (sandbox !== this.sandbox || epoch !== this.epoch) throw new DebugAdapterError('stale-request','memory write was invalidated by a newer launch or session change', { requestEpoch:epoch, currentEpoch:this.epoch });
      }
    } finally { traceState.suppressMemory = Math.max(0, Number(traceState.suppressMemory || 0) - 1); }
    return { written:data.length };
  }
  async getThreads() { return [{ id:'sandbox:0', name:'sandbox', state:this.running ? 'running':'stopped' }]; }
  async getModules() { return [{ id:'sandbox', name:'local function sandbox', base:null, synthetic:true }]; }
  async getBacktrace() { return (this.ensureSandbox().emulator.callStack || []).slice(-256).reverse().map((f,i) => ({ index:i, address:f.addr, returnAddress:f.ret })); }
  async evaluate(expression) {
    const text = evaluateExpressionText(expression).trim(); if (/^(x([0-9]|[12][0-9]|30)|sp|pc)$/.test(text)) return this.ensureSandbox().getRegister(text);
    throw new DebugAdapterError('unsupported-expression','local evaluate only accepts register names');
  }
  async trace(options = {}) {
    if (options.run) await this.resume(options);
    const filter = TRACE_CAPABILITY_EVENT_TYPES[options?.capability];
    if (!filter) return this.traceBuffer.snapshot({ limit:options.limit ?? 4096 });
    // #5842: subtype calls multiplex through trace({capability, args}) — the
    // subtype's own options (e.g. traceCall({limit:1})) ride inside args, while
    // the direct discriminator form passes limit at the top level. Both forms
    // are canonical; an explicit top-level limit is never silently overridden.
    if (options.args != null && !Array.isArray(options.args)) {
      throw new DebugAdapterError('invalid-request', 'trace capability args must be an array', { capability: options.capability });
    }
    const subtypeOptions = options.args?.find((a) => a && typeof a === 'object' && !Array.isArray(a)) ?? null;
    const requestedLimit = options.limit ?? subtypeOptions?.limit;
    // Filter before any limit cut: a subtype limit selects the newest N events
    // of its own event class; newer heterogeneous events must never displace
    // them. Ring statistics are reported from the unfiltered snapshot either way.
    const snap = this.traceBuffer.snapshot();
    const matched = snap.events.filter((e) => e?.type === filter);
    if (requestedLimit == null) return { ...snap, events: matched };
    const limit = boundedInteger(requestedLimit, 0, 0, 100000, 'trace limit');
    return { ...snap, events: limit === 0 ? [] : matched.slice(-limit) };
  }
  async watchMemory(spec) { const bp = normalizeBreakpoint({ ...spec, kind:'memory' }); throw new DebugAdapterError('unsupported','hardware-style watchpoints are unavailable in local sandbox; use memory trace/watch fields', { breakpoint:bp }); }
  _normalizeResult(result, memoryEvents = []) {
    const fullTrace = result.trace || [];
    const trace = fullTrace.slice(this.traceCursor); this.traceCursor = fullTrace.length;
    const allBranches = result.takenBranches || [];
    const branches = allBranches.slice(this.branchCursor); this.branchCursor = allBranches.length;
    const loads = memoryEvents.filter((e) => e.type === 'memory-read');
    const stores = memoryEvents.filter((e) => e.type === 'memory-write');
    for (const e of trace) {
      if (e?.type === 'call') continue;
      this.traceBuffer.push({ type:'instruction', address:e.addr, text:e.text });
    }
    for (const e of branches) this.traceBuffer.push({ type:'branch', ...e });
    const calls = callsFromTrace(trace), returns = returnsFromTrace(trace);
    const stop = classifyStop(result, this.sandbox.emulator.stopCode);
    if (stop.kind === 'return' && returns.length) returns[returns.length - 1].value = result.returnValue;
    for (const e of calls) this.traceBuffer.push(e);
    for (const e of returns) this.traceBuffer.push(e);
    const finalRegisters = cloneRegisters(this.sandbox.emulator);
    const traceSnapshot = this.traceBuffer.snapshot();
    const sourceTrace = result.traceMeta || {};
    const sourceDropped = Number.isSafeInteger(Number(sourceTrace.dropped)) && Number(sourceTrace.dropped) > 0 ? Number(sourceTrace.dropped) : 0;
    const sourceTruncated = sourceTrace.truncated === true || sourceDropped > 0;
    const incomplete = sourceTruncated || traceSnapshot.dropped > 0 || Number(result.steps || 0) > fullTrace.length;
    return {
      engine:'local-function-sandbox', epoch:this.epoch, returnValue:result.returnValue, stop,
      registerDelta:registerDelta(this.initialRegisters || {}, finalRegisters), memoryDelta:result.touchedFields || [],
      memoryBefore:result.before || [], memoryAfter:result.after || [], modifiedRanges:result.modifiedObjectRanges || [],
      branches, calls, returns, loads, stores,
      exception:stop.kind === 'exception' ? stop.message : null, fault:stop.kind === 'fault' ? stop.message : null,
      unsupported:stop.kind === 'unsupported' ? stop.message : null, timeout:stop.kind === 'timeout', steps:result.steps,
      trace:{ ...traceSnapshot, incomplete, sourceTruncated, sourceDropped, sourceLimit:sourceTrace.limit ?? null }, reproducible:true
    };
  }
}

export class EmulatorAdapter extends LocalFunctionSandboxAdapter {
  constructor(io, options = {}) { super(io,{ ...options,id:options.id ?? 'emulator' }); this.kind = 'emulator'; }
}

export class SymbolicAdapter extends DebugAdapter {
  constructor(options = {}) { super({ id:options.id ?? 'symbolic', kind:'symbolic', capabilities:{ launch:true,evaluate:true } }); this.ir = null; this.options = options; this.result = null; }
  async launch(spec = {}) {
    const ir = spec.ir;
    if (!ir) { this.ir = null; this.result = null; throw new DebugAdapterError('missing-ir','symbolic adapter requires Semantic IR'); }
    let result;
    try { result = symbolicExecute(ir, spec.options || this.options); }
    catch (error) { this.ir = null; this.result = null; throw error; }
    this.ir = ir; this.result = result; return result;
  }
  async evaluate() { if (!this.result) throw new DebugAdapterError('not-launched','launch symbolic analysis before evaluate'); return this.result; }
}

export class RemoteDebugAdapter extends DebugAdapter {
  constructor(transport, options = {}) {
    super({ id:options.id ?? 'remote-debug', kind:options.kind ?? 'remote', capabilities:options.capabilities || {} });
    this.protocol = new RemoteProtocolClient(transport, options.protocol || {}); this.epoch = 0; this.eventListeners = new Set();
    this.allowedCapabilities = this.capabilities;
    this.protocol.onEvent((event) => {
      if (event.epoch !== this.epoch) return;
      for (const fn of this.eventListeners) { invokeListener(fn, event); }
    });
  }
  async connect(options = {}) {
    const epoch = this.epoch;
    const hello = await this.protocol.request('connect', { client:'hex', requestedVersion:1, options }, { epoch });
    if (epoch !== this.epoch) throw new DebugAdapterError('stale-request', 'connect was invalidated before it completed');
    const advertised = normalizeCapabilities(hello && hello.capabilities || {});
    const negotiated = {};
    for (const [key, allowed] of Object.entries(this.allowedCapabilities)) negotiated[key] = key === 'connect' || key === 'disconnect' ? !!allowed : !!allowed && !!advertised[key];
    this.capabilities = normalizeCapabilities(negotiated); this.connected = true; return { adapter:this.id, capabilities:this.capabilities, remote:hello || null };
  }
  async disconnect() {
    const wasConnected = this.connected;
    const disconnectEpoch = this.epoch;
    this.connected = false;
    this.eventListeners.clear();
    this.nextEpoch();
    if (wasConnected) { try { await this.protocol.request('disconnect',{}, { epoch:disconnectEpoch, timeoutMs:1000 }); } catch { recordFallback('index:catch_L749'); } }
    return { disconnected:true };
  }
  setEpoch(epoch) {
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return this.epoch;
    this.protocol.setEpoch(epoch);
    this.epoch = epoch;
    return this.epoch;
  }
  nextEpoch() { return this.setEpoch(this.epoch + 1); }
  onEvent(fn) { this.eventListeners.add(fn); return () => this.eventListeners.delete(fn); }
  requireConnected() {
    // Every remote request is gated on a completed connect handshake. Before
    // that, this.capabilities still holds the caller's local allow-list and
    // the remote advertisement is unverified: sending a wire request here
    // would bypass negotiation entirely (#5807).
    if (!this.connected) throw new DebugAdapterError('not-connected', 'connect the remote debug adapter before calling remote methods');
  }
  call(method, params = {}, options = {}) {
    if (!REMOTE_CALL_METHODS.has(method)) throw new DebugAdapterError('unsupported-method', `remote debug method is not exposed: ${method}`);
    this.requireConnected();
    this.requireMethod(method); return this.protocol.request(method, params, { ...options, epoch:this.epoch });
  }
  attach(spec,requestOptions={}){return this.call('attach',spec,requestOptions)}
  launch(spec,requestOptions={}){return this.call('launch',spec,requestOptions)}
  pause(options={}){return this.call('pause',{}, { signal:options?.signal })}
  resume(options={}){return this.call('resume',{}, { signal:options?.signal })}
  stepInto(options={}){return this.call('stepInto',{},options)} stepOver(options={}){return this.call('stepOver',{},options)} stepOut(options={}){return this.call('stepOut',{},options)}
  setBreakpoint(spec){const bp=normalizeBreakpoint(spec); const cap=bp.kind==='address'?'breakpointAddress':bp.kind==='function'?'breakpointFunction':bp.kind==='conditional'?'breakpointConditional':'watchpointMemory'; this.requireConnected(); this.require(cap); return this.protocol.request('setBreakpoint',bp,{epoch:this.epoch})}
  removeBreakpoint(id){return this.call('removeBreakpoint',{id:breakpointRemovalId(id)})
  }
  async listBreakpoints(){return remoteArray(await this.call('listBreakpoints'),'breakpoints',REMOTE_ARRAY_LIMITS.breakpoints,'breakpoints')}
  async readRegisters(threadId){return remoteRegisters(await this.call('readRegisters',{threadId}))}
  // #5696: canonical trailing options carry the session-owned AbortSignal into
  // the protocol request, so a session epoch switch/close cancels the in-flight
  // remote mutation at the transport instead of letting it run to completion.
  writeRegister(reg,value,threadId,requestOptions={}){const name=remoteRegisterSelector(reg); const normalized=remoteRegisterWriteValue(name,value); return this.call('writeRegister',{reg:name,value:normalized.toString(),threadId},{ signal:requestOptions?.signal })}
  async readMemory(address,size){const n=memoryReadSize(size,1); if(n>256*1024) throw new DebugAdapterError('too-large','remote memory read exceeds 256 KiB'); return remoteBytes(await this.call('readMemory',{address:String(asAddress(address)),size:n}),n)}
  async writeMemory(address,bytes,requestOptions={}){this.requireConnected(); this.require('writeMemory'); const LIMIT=64*1024; let data; if(bytes instanceof Uint8Array)data=bytes; else { const it=bytes?.[Symbol.iterator]; if(typeof it==='function'&&typeof bytes!=='string'){ // bounded consumption (#5750): never enumerate past the limit
    data=new Uint8Array(LIMIT+1); let n=0; for(const b of bytes){ if(n>=LIMIT) throw new DebugAdapterError('too-large','remote memory write exceeds 64 KiB'); if(!Number.isInteger(b)||b<0||b>255)throw new DebugAdapterError('invalid-byte','memory write contains a non-byte value'); data[n++]=b; } data=data.subarray(0,n); } else { throw new DebugAdapterError('invalid-byte','memory write requires a byte array'); } }
    if(data.length>LIMIT) throw new DebugAdapterError('too-large','remote memory write exceeds 64 KiB'); const result=await this.call('writeMemory',{address:String(asAddress(address)),bytes:data},{ signal:requestOptions?.signal }); if(result&&result.written!=null){const written=result.written;if(typeof written!=='number'||!Number.isSafeInteger(written)||written<0)throw new DebugAdapterError('malformed-remote','remote writeMemory returned a malformed written count');if(written!==data.length)throw new DebugAdapterError('short-write',`remote memory write wrote ${written} of ${data.length} bytes`);} return result||{written:data.length}}
  async getThreads(){return remoteArray(await this.call('getThreads'),'threads',REMOTE_ARRAY_LIMITS.threads,'threads')}
  async getModules(){return remoteArray(await this.call('getModules'),'modules',REMOTE_ARRAY_LIMITS.modules,'modules')}
  async getBacktrace(threadId){return remoteArray(await this.call('getBacktrace',{threadId}),'frames',REMOTE_ARRAY_LIMITS.backtrace,'backtrace')}
  async evaluate(expression,context){const text=evaluateExpressionText(expression); if(text.length>4096)throw new DebugAdapterError('too-large','remote evaluate expression exceeds 4096 characters'); return this.call('evaluate',{expression:text,context})}
  async trace(options={}){const {signal,...params}=options||{};const capability=params&&REMOTE_TRACE_MULTIPLEX_CAPABILITIES.has(params.capability)?params.capability:'traceFunction';if(!REMOTE_CALL_METHODS.has('trace'))throw new DebugAdapterError('unsupported-method','remote debug method is not exposed: trace');this.requireConnected();this.require(capability);return remoteTrace(await this.protocol.request('trace',params,{ signal,epoch:this.epoch }))}
  watchMemory(spec){return this.call('watchMemory',normalizeBreakpoint({...spec,kind:'memory'}))}
  getObjCRuntimeInfo(request={}){this.requireConnected(); this.require('objcRuntime'); return this.protocol.request('objcRuntime',request,{epoch:this.epoch})}
  getSwiftRuntimeInfo(request={}){this.requireConnected(); this.require('swiftRuntime'); return this.protocol.request('swiftRuntime',request,{epoch:this.epoch})}
}

export class LLDBCompatibleAdapter extends RemoteDebugAdapter {
  constructor(transport, options = {}) { super(transport,{ ...options,id:options.id??'lldb-compatible',kind:'lldb-compatible',capabilities:{ attach:true,launch:true,pause:true,resume:true,stepInto:true,stepOver:true,stepOut:true,breakpointAddress:true,breakpointFunction:true,breakpointConditional:true,watchpointMemory:true,removeBreakpoint:true,listBreakpoints:true,readRegisters:true,writeRegister:true,readMemory:true,writeMemory:true,threads:true,modules:true,backtrace:true,evaluate:true,traceFunction:true,...options.capabilities,cancel:false } }); }
}
export class FridaCompatibleAdapter extends RemoteDebugAdapter {
  constructor(transport, options = {}) { super(transport,{ ...options,id:options.id??'frida-compatible',kind:'frida-compatible',capabilities:{ attach:true,launch:true,pause:true,resume:true,breakpointAddress:true,breakpointFunction:true,removeBreakpoint:true,listBreakpoints:true,readRegisters:true,readMemory:true,writeMemory:true,threads:true,modules:true,backtrace:true,evaluate:true,traceFunction:true,traceCall:true,traceReturn:true,traceBranch:true,traceMemoryWrite:true,traceMemoryRead:true,objcRuntime:true,swiftRuntime:true,...options.capabilities,cancel:false } }); }
}

export class ReplayAdapter extends DebugAdapter {
  constructor(recording = {}, options = {}) { super({ id:options.id??'replay',kind:'replay',capabilities:{ launch:true,readRegisters:true,readMemory:true,threads:true,modules:true,backtrace:true,traceFunction:true } }); this.recording=recording; }
  async launch(){return { replay:true, metadata:this.recording.metadata||null }}
  async readRegisters(){return remoteRegisters(this.recording.registers||{})}
  async readMemory(address,size){const n=memoryReadSize(size,1); if(n>1024*1024) throw new DebugAdapterError('too-large','replay memory read exceeds 1 MiB'); const key=String(asAddress(address)); const bytes=this.recording.memory&&this.recording.memory[key]; if(!bytes)throw new DebugAdapterError('replay-miss',`recording has no memory at ${key}`); return remoteBytes(bytes,n)}
  async getThreads(){return remoteArray(this.recording.threads||[],'threads',REMOTE_ARRAY_LIMITS.threads,'threads')}
  async getModules(){return remoteArray(this.recording.modules||[],'modules',REMOTE_ARRAY_LIMITS.modules,'modules')}
  async getBacktrace(){return remoteArray(this.recording.backtrace||[],'frames',REMOTE_ARRAY_LIMITS.backtrace,'backtrace')}
  async trace(){return remoteTrace(this.recording.trace||{events:[]})}
}
