import { AIError } from '../schema.js';
import { assertSchema } from '../validation.js';
import { consumeProposalAuthorization } from '../proposals.js';
import { validatePatchRange, instructionPatchArchitectureSupported } from '../../patch.js';

export class CapabilityExecutor {
  constructor({ catalog, app = null, ui = null, actionRunner = null, toolRegistry = null, runtimePlatform = null, cachedRuntimePlatform = null, binaryId = null } = {}) {
    this.catalog = catalog; this.app = app; this.ui = ui; this.actionRunner = actionRunner;
    this.toolRegistry = toolRegistry; this.runtimePlatform = runtimePlatform; this.cachedRuntimePlatform = cachedRuntimePlatform; this.binaryId = binaryId;
    this.reverts = new Map();
  }

  currentBinaryId() { return typeof this.binaryId === 'function' ? this.binaryId() : this.binaryId; }
  context() {
    let runtimePlatform = null;
    if (typeof this.cachedRuntimePlatform === 'function') {
      try {
        const cached = this.cachedRuntimePlatform();
        if (cached && typeof cached.then !== 'function') runtimePlatform = cached;
      } catch {
        runtimePlatform = null;
      }
    }
    if (!runtimePlatform) runtimePlatform = this.runtimePlatform;
    if (typeof runtimePlatform === 'function') {
      try {
        const resolved = runtimePlatform();
        if (resolved && typeof resolved.then === 'function') {
          resolved.catch?.(() => {});
          runtimePlatform = null;
        } else {
          runtimePlatform = resolved;
        }
      } catch {
        runtimePlatform = null;
      }
    }
    return { app: this.app, ui: this.ui, toolRegistry: this.toolRegistry, runtimePlatform, binaryId: this.currentBinaryId() };
  }
  async resolveRuntimePlatform() { return typeof this.runtimePlatform === 'function' ? this.runtimePlatform() : this.runtimePlatform; }

  async execute(id, args = {}, options = {}) {
    const entry = this.catalog?.get?.(id);
    if (!entry || !entry.agentExposed) throw new AIError('invalid_tool_call', `Unknown or human-only capability: ${id}`);
    const executionArgs = entry.requiresApproval ? snapshotApprovedArguments(args) : args;
    assertSchema(executionArgs, entry.inputSchema || { type: 'object' }, 'invalid_tool_call');
    validateAddressFields(entry, executionArgs);
    const runtimePlatform = entry.category === 'runtime' ? await this.resolveRuntimePlatform() : null;
    this.verifyBinding(entry, executionArgs, runtimePlatform);
    this.verifyScope(entry, options);
    if (entry.requiresApproval && !consumeProposalAuthorization(options.authorization, id, executionArgs)) throw new AIError('approval_required', `Capability ${id} requires an approved proposal authorization.`);
    if (entry.agentTool) return this.executeTool(entry, executionArgs, options);
    if (entry.actionKind) return this.executeAction(entry, executionArgs);
    return this.executeBuiltIn(entry, executionArgs, options, runtimePlatform);
  }

  verifyBinding(entry, args, runtimePlatform = null) {
    const binaryId = optionalBindingId(this.currentBinaryId(), 'Current binary identity', 'tool_failed');
    const requestedBinaryId = optionalBindingId(args.binaryId, 'Capability binary identity');
    if (requestedBinaryId != null && binaryId != null && requestedBinaryId !== binaryId) throw new AIError('scope_violation', 'Capability target belongs to a different binary.');
    if (entry.id === 'runtime.connect' && binaryId == null && requestedBinaryId == null) {
      throw new AIError('scope_violation', 'runtime.connect requires a current or explicit binary binding.');
    }
    if (!entry.runtimeBound) return;
    const session = runtimePlatform?.currentSession?.(false);
    if (!session) throw new AIError('tool_failed', 'No runtime session is available.');
    const requestedSessionId = requiredBindingId(args.runtimeSessionId, 'Runtime session identity');
    const sessionId = requiredBindingId(session.id, 'Active runtime session identity', 'tool_failed');
    if (requestedSessionId !== sessionId) throw new AIError('scope_violation', 'Runtime session identity does not match the requested action.');
    const sessionBinaryId = optionalBindingId(session.binaryHash, 'Runtime session binary identity', 'tool_failed');
    if (binaryId != null && sessionBinaryId != null && binaryId !== sessionBinaryId) throw new AIError('scope_violation', 'Runtime session is bound to a different binary.');
    if (requestedBinaryId != null && sessionBinaryId != null && requestedBinaryId !== sessionBinaryId) throw new AIError('scope_violation', 'Runtime action is bound to a different binary.');
  }

  verifyScope(entry, options = {}) {
    const scope = options?.scope || 'auto';
    if (scope === 'auto') return;
    let allowedScopes;
    if (entry.agentTool) {
      const record = this.toolRegistry?.get?.(entry.agentTool);
      allowedScopes = record?.scopeSupport || entry.scopeSupport || [];
    } else {
      allowedScopes = entry.scopeSupport || [];
    }
    if (!allowedScopes.includes(scope)) {
      throw new AIError('scope_violation', `${entry.id} does not support ${scope} scope.`);
    }
  }

  executeTool(entry, args, options) {
    const record = this.toolRegistry?.get?.(entry.agentTool);
    if (!record) throw new AIError('invalid_tool_call', `Analysis tool is unavailable: ${entry.agentTool}`);
    const scope = options?.scope || 'auto';
    if (scope !== 'auto') {
      const allowedScopes = record.scopeSupport || entry.scopeSupport || [];
      if (!allowedScopes.includes(scope)) {
        throw new AIError('scope_violation', `${entry.id} does not support ${scope} scope.`);
      }
    }
    return typeof this.toolRegistry.execute === 'function'
      ? this.toolRegistry.execute(entry.agentTool, args, options)
      : record.execute(args, options);
  }

  async executeAction(entry, args) {
    if (typeof this.actionRunner !== 'function') throw new AIError('tool_failed', 'Workbench action adapter is unavailable.');
    await this.actionRunner({ kind: entry.actionKind, ...args });
    return { ok: true, capability: entry.id };
  }

  async executeBuiltIn(entry, args, options, runtimePlatform = null) {
    const app = this.app;
    switch (entry.id) {
      case 'annotation.rename': return renameSymbol(app, args);
      case 'annotation.comment': return setNote(app, 'comment', args);
      case 'annotation.set-type': return setType(app, args);
      case 'annotation.struct-field': return setStructField(app, args);
      case 'annotation.project': return setProjectAnnotation(app, args);
      case 'patch.preview': return previewPatch(app, args);
      case 'patch.create': return createPatch(app, args);
      case 'patch.inspect': return { patches: (app?.patches?.list?.() || []).map(serializePatch) };
      case 'patch.revert': return this.revertPatch(args);
      case 'patch.apply': return applyPatch(app, args);
      case 'runtime.status': return runtimeStatus(runtimePlatform);
      case 'runtime.connect': return runtimePlatform?.startSession?.({ adapter: args.adapter || null, binaryHash: args.binaryId || this.currentBinaryId(), trace: args.trace || {}, connect: true }) ?? unavailable('runtime connect');
      case 'runtime.attach': return runtimeAdapter(runtimePlatform).attach(args.target || {}, options);
      case 'runtime.detach': {
        if (typeof runtimePlatform?.sessions?.close !== 'function') throw new AIError('tool_failed', 'Runtime session close is unavailable.');
        return runtimePlatform.sessions.close(args.runtimeSessionId);
      }
      case 'runtime.breakpoint-create': return runtimeAdapter(runtimePlatform).setBreakpoint(args.breakpoint || args);
      case 'runtime.watchpoint-create': return runtimeAdapter(runtimePlatform).watchMemory(args.watchpoint || args);
      case 'runtime.breakpoint-remove': case 'runtime.watchpoint-remove': return runtimeAdapter(runtimePlatform).removeBreakpoint(args.id);
      case 'runtime.continue': return runtimeAdapter(runtimePlatform).resume({ signal: options?.signal });
      case 'runtime.pause': return runtimeAdapter(runtimePlatform).pause({ signal: options?.signal });
      case 'runtime.step-in': return runtimeAdapter(runtimePlatform).stepInto(options);
      case 'runtime.step-over': return runtimeAdapter(runtimePlatform).stepOver(options);
      case 'runtime.step-out': return runtimeAdapter(runtimePlatform).stepOut(options);
      case 'runtime.registers': return runtimeAdapter(runtimePlatform).readRegisters(args.threadId);
      case 'runtime.memory-read': return boundedMemoryRead(runtimeAdapter(runtimePlatform), args);
      case 'runtime.memory-write': return boundedMemoryWrite(runtimeAdapter(runtimePlatform), args);
      case 'runtime.experiment': {
        if (typeof runtimePlatform?.runExperiment !== 'function') throw new AIError('tool_failed', 'Runtime experiment runner is unavailable.');
        return runtimePlatform.runExperiment(args.experiment, options);
      }
      case 'project.save': return callRequired(app?.workspace, 'autosave');
      case 'project.snapshot': return callRequired(app?.workspace, 'snapshot');
      case 'project.restore-known': return callRequired(app?.workspace, 'importProject', args.project);
      case 'project.binary-diff': return callRequired(app?.workspace, 'diff', args.options || {});
      case 'project.export-report': {
        if (typeof app?.report?.export === 'function') return app.report.export(args);
        if (app?.autoReport) return app.autoReport;
        throw new AIError('tool_failed', 'No deterministic report is available to export.');
      }
      default: throw new AIError('invalid_tool_call', `No executor is registered for capability ${entry.id}.`);
    }
  }

  async revertPatch(args) {
    const patch = this.app?.patches?.at?.(parseNonNegativeAddress(args.fileOffset, 'fileOffset'));
    if (!patch) throw new AIError('tool_failed', 'Patch is no longer present.');
    this.app.patches.remove(patch.offset);
    const metadata = serializePatch(patch);
    this.reverts.set(String(patch.offset), metadata);
    return { reverted: true, patch: metadata };
  }
}

function requiredBindingId(value, label, errorType = 'scope_violation') {
  const id = optionalBindingId(value, label, errorType);
  if (id == null) throw new AIError(errorType, `${label} must be a non-empty canonical string.`);
  return id;
}

function optionalBindingId(value, label, errorType = 'scope_violation') {
  if (value == null) return null;
  if (typeof value !== 'string' || !value || value !== value.trim()) {
    throw new AIError(errorType, `${label} must be a non-empty canonical string.`);
  }
  return value;
}

function snapshotApprovedArguments(value) {
  const clone = globalThis.structuredClone;
  if (typeof clone !== 'function') throw new AIError('tool_failed', 'Structured cloning is unavailable for approved capability arguments.');
  let snapshot;
  try {
    snapshot = clone(value);
  } catch {
    throw new AIError('invalid_tool_call', 'Approved capability arguments must be structured-cloneable.');
  }
  if (containsSharedMemory(snapshot)) throw new AIError('invalid_tool_call', 'Approved capability arguments must not contain shared memory.');
  return snapshot;
}

function containsSharedMemory(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return false;
  const SharedBuffer = globalThis.SharedArrayBuffer;
  if (typeof SharedBuffer === 'function' && value instanceof SharedBuffer) return true;
  if (ArrayBuffer.isView(value)) return typeof SharedBuffer === 'function' && value.buffer instanceof SharedBuffer;
  if (value instanceof ArrayBuffer || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Map) {
    for (const [key, item] of value) if (containsSharedMemory(key, seen) || containsSharedMemory(item, seen)) return true;
    return false;
  }
  if (value instanceof Set) {
    for (const item of value) if (containsSharedMemory(item, seen)) return true;
    return false;
  }
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if ('value' in descriptor && containsSharedMemory(descriptor.value, seen)) return true;
  }
  return false;
}

function validAuthorization(value) { return value?.kind === 'proposal' && typeof value.token === 'string' && value.token.length >= 8; }
function parseNonNegativeAddress(value, label = 'address') {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new AIError('invalid_tool_call', `${label} must be a non-negative integer.`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new AIError('invalid_tool_call', `${label} must be a non-negative integer.`);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^(?:0x[0-9a-f]+|\d+)$/i.test(trimmed)) {
      throw new AIError('invalid_tool_call', `${label} must be a non-negative decimal or hexadecimal integer.`);
    }
    try {
      return BigInt(trimmed);
    } catch {
      throw new AIError('invalid_tool_call', `${label} must be a non-negative decimal or hexadecimal integer.`);
    }
  }
  throw new AIError('invalid_tool_call', `${label} must be a non-negative integer.`);
}

const ADDRESS_VALIDATED_CAPABILITIES = new Set([
  'annotation.rename', 'annotation.comment', 'annotation.set-type',
  'patch.preview', 'patch.create', 'runtime.memory-read', 'runtime.memory-write',
]);

function validateAddressFields(entry, args) {
  if (!args || typeof args !== 'object') return;
  if (ADDRESS_VALIDATED_CAPABILITIES.has(entry.id) && Object.prototype.hasOwnProperty.call(args, 'address')) {
    parseNonNegativeAddress(args.address, 'address');
  }
  if (entry.id === 'patch.revert' && Object.prototype.hasOwnProperty.call(args, 'fileOffset')) {
    parseNonNegativeAddress(args.fileOffset, 'fileOffset');
  }
}

function runtimeAdapter(platform) { const session = platform?.currentSession?.(false); if (!session?.adapter) throw new AIError('tool_failed', 'Runtime adapter is unavailable.'); return session.adapter; }
function runtimeStatus(platform) { const session = platform?.currentSession?.(false); return session ? { connected: !!session.adapter?.connected, sessionId: session.id, binaryId: session.binaryHash || null, backend: session.backend, capabilities: session.adapter?.capabilities || {} } : { connected: false, sessionId: null }; }

async function boundedMemoryRead(adapter, args) {
  const size = Object.prototype.hasOwnProperty.call(args, 'size') ? args.size : 1;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > 256 * 1024) throw new AIError('invalid_tool_call', 'Runtime memory read must be between 1 and 262144 bytes.');
  const bytes = await adapter.readMemory(args.address, size);
  return { address: String(args.address), bytes: Array.from(bytes || []) };
}
async function boundedMemoryWrite(adapter, args) {
  const bytes = byteArray(args.bytes), expected = byteArray(args.expectedBefore);
  if (!bytes.length || bytes.length > 64 * 1024 || bytes.length !== expected.length) throw new AIError('invalid_tool_call', 'Runtime write bytes and expected-before must have the same length between 1 and 65536.');
  const observedBefore = await adapter.readMemory(args.address, expected.length);
  if (!equalBytes(observedBefore, expected)) throw new AIError('tool_failed', 'Runtime memory target is stale: expected-before does not match.');
  // Capture an owned pre-mutation snapshot. Runtime adapters may return a view
  // backed by live target memory, which is not stable enough to serve as
  // rollback authority once writeMemory() starts mutating it (#4271).
  const before = Uint8Array.from(observedBefore);
  try {
    await adapter.writeMemory(args.address, bytes);
    const after = await adapter.readMemory(args.address, bytes.length);
    if (!equalBytes(after, bytes)) throw new AIError('tool_failed', 'Runtime memory write postcondition verification failed.');
  } catch (error) {
    try {
      await adapter.writeMemory(args.address, before);
      const restored = await adapter.readMemory(args.address, before.length);
      if (!equalBytes(restored, before)) throw new Error('rollback postcondition verification failed');
    } catch (rollbackError) {
      throw new AIError(
        'tool_failed',
        'Runtime memory write failed and rollback could not be verified; target state may be mutated.',
        { cause: String(error?.message || error), rollback: String(rollbackError?.message || rollbackError) },
      );
    }
    throw error;
  }
  return { address: String(args.address), written: bytes.length, before: Array.from(before), after: Array.from(bytes) };
}

function noteStatusSnapshot(notes) {
  return {
    dirty: notes?.dirty,
    lastSaveError: notes?.lastSaveError,
    lastMutationSaved: notes?.lastMutationSaved,
  };
}

function noteMutationSnapshot(notes, getter, address) {
  let canRestore = false, value = null;
  if (typeof notes?.[getter] === 'function') {
    try { value = notes[getter](address); canRestore = true; } catch { /* preserve adapter behavior if snapshot lookup is unavailable */ }
  }
  return { canRestore, value, ...noteStatusSnapshot(notes) };
}

function restoreNoteStatus(notes, snapshot) {
  notes.dirty = snapshot.dirty;
  notes.lastSaveError = snapshot.lastSaveError;
  notes.lastMutationSaved = snapshot.lastMutationSaved;
}

function rollbackNoteMutation(notes, method, address, snapshot) {
  if (!snapshot.canRestore) return true;
  let result;
  try {
    result = notes[method](address, snapshot.value == null ? '' : snapshot.value, { save: false });
  } finally {
    restoreNoteStatus(notes, snapshot);
  }
  return result !== false;
}

function setNote(app, kind, args, after = null) {
  const address = parseNonNegativeAddress(args.address, 'address'); const value = String(args.value ?? '');
  const method = kind === 'name' ? 'setName' : 'setComment';
  const getter = kind === 'name' ? 'nameOf' : 'comment';
  if (typeof app?.notes?.[method] !== 'function') throw new AIError('tool_failed', `${kind} annotation adapter is unavailable.`);
  const snapshot = noteMutationSnapshot(app.notes, getter, address);
  if (!snapshot.canRestore) throw new AIError('tool_failed', `${kind} annotation adapter cannot provide the snapshot required for atomic persistence.`);
  if (app.notes[method](address, value) === false) {
    const label = kind === 'name' ? 'Name' : 'Comment';
    try {
      if (!rollbackNoteMutation(app.notes, method, address, snapshot)) throw new Error('in-memory rollback failed');
    } catch (rollbackError) {
      throw new AIError('tool_failed', `${label} annotation could not be persisted and its in-memory mutation could not be rolled back: ${rollbackError?.message || rollbackError}`);
    }
    throw new AIError('tool_failed', `${label} annotation could not be persisted.`);
  }
  after?.();
  const refreshWarning = refreshDisplay(app);
  return { ok: true, address: address.toString(), value, ...(refreshWarning ? { refreshWarning } : {}) };
}

/* The display refresh (viewer symbols + chrome) is not part of the canonical
   mutation: notes/symbols state is already committed and persisted when it
   runs. A refresh failure must therefore surface as a warning on a successful
   result instead of failing an applied mutation — otherwise a `failed`
   proposal would be recorded while the mutation persisted (#5132). In the
   rollback path it stays best-effort so it can never mask the original
   failure. */
function refreshDisplay(app) {
  const warnings = [];
  try { app.viewer?.setSymbols?.(app.symbols); } catch (error) { warnings.push(`viewer symbols refresh failed: ${error?.message || error}`); }
  try { app.updateChrome?.(); } catch (error) { warnings.push(`chrome refresh failed: ${error?.message || error}`); }
  return warnings.length ? warnings.join('; ') : null;
}

// annotation.rename commits two coupled mutations (notes.setName +
// symbols.rename). A failure of the second must not leave the first applied:
// restore the prior note state and only then surface the original error, so a
// failed proposal never ends up partially written (#6255).
function renameSymbol(app, args) {
  const address = parseNonNegativeAddress(args.address, 'address'); const value = String(args.value ?? '');
  if (typeof app?.notes?.setName !== 'function') throw new AIError('tool_failed', 'name annotation adapter is unavailable.');
  const snapshot = noteMutationSnapshot(app.notes, 'nameOf', address);
  if (!snapshot.canRestore) throw new AIError('tool_failed', 'name annotation adapter cannot provide the snapshot required for atomic persistence.');
  const previousName = snapshot.value;
  if (app.notes.setName(address, value) === false) {
    try {
      if (!rollbackNoteMutation(app.notes, 'setName', address, snapshot)) throw new Error('in-memory rollback failed');
    } catch (rollbackError) {
      throw new AIError('tool_failed', `Name annotation could not be persisted and its in-memory mutation could not be rolled back: ${rollbackError?.message || rollbackError}`);
    }
    throw new AIError('tool_failed', 'Name annotation could not be persisted.');
  }
  try {
    app.symbols?.rename?.(address, value);
  } catch (error) {
    try {
      if (app.notes.setName(address, previousName == null ? '' : previousName) === false) {
        throw new Error('name annotation rollback could not be persisted');
      }
    } catch (rollbackError) {
      throw new AIError('tool_failed', `Rename failed and the note mutation could not be rolled back: ${rollbackError?.message || rollbackError}`, { cause: String(error?.message || error) });
    }
    // Best effort only: a rollback-path refresh failure must never mask the
    // original rename failure.
    try { app.viewer?.setSymbols?.(app.symbols); } catch { /* ignore */ }
    try { app.updateChrome?.(); } catch { /* ignore */ }
    throw error;
  }
  if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
    try { document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr: address } })); } catch { /* ignore */ }
  }
  const refreshWarning = refreshDisplay(app);
  return { ok: true, address: address.toString(), value, ...(refreshWarning ? { refreshWarning } : {}) };
}

function setType(app, args) {
  const address = parseNonNegativeAddress(args.address, 'address'), key = String(args.key || 'return'), value = String(args.value ?? '');
  const notes = app?.notes;
  if (typeof notes?.setType !== 'function') throw new AIError('tool_failed', 'Type annotation adapter is unavailable.');
  if (typeof notes.typeOf !== 'function') throw new AIError('tool_failed', 'Type annotation adapter cannot provide the snapshot required for atomic persistence.');
  // NoteStore.setType() mutates the live type map before it attempts durable
  // persistence, so a `false` persistence result must not leave the rejected
  // type in memory: the next successful save() would promote it to durable
  // state even though this proposal failed (#3758/#5132/#6255 for name/comment/
  // struct-field). Capture the exact prior binding and store status first, then
  // restore both on failure — the same atomicity contract its siblings enforce.
  let previous;
  try { previous = notes.typeOf(address, key); }
  catch { throw new AIError('tool_failed', 'Type annotation adapter cannot provide the snapshot required for atomic persistence.'); }
  const status = noteStatusSnapshot(notes);
  if (notes.setType(address, key, value) === false) {
    let restored = false;
    try {
      restored = notes.setType(address, key, previous == null ? '' : previous, { save: false }) !== false;
    } catch (rollbackError) {
      throw new AIError('tool_failed', `Type annotation could not be persisted and its in-memory mutation could not be rolled back: ${rollbackError?.message || rollbackError}`);
    } finally {
      restoreNoteStatus(notes, status);
    }
    if (!restored) throw new AIError('tool_failed', 'Type annotation could not be persisted and its in-memory mutation could not be rolled back.');
    throw new AIError('tool_failed', 'Type annotation could not be persisted.');
  }
  return { ok: true, address: address.toString(), key, value };
}

function restoreStructMutation(notes, snapshot) {
  if (snapshot.created) {
    const index = notes.structs.indexOf(snapshot.struct);
    if (index >= 0) notes.structs.splice(index, 1);
  } else {
    if (snapshot.membersWasArray) {
      snapshot.membersRef.splice(0, snapshot.membersRef.length, ...snapshot.members);
      snapshot.struct.members = snapshot.membersRef;
    } else if (snapshot.hadMembers) {
      snapshot.struct.members = snapshot.previousMembers;
    } else {
      delete snapshot.struct.members;
    }
    if (snapshot.fieldsWasArray) {
      snapshot.fieldsRef.splice(0, snapshot.fieldsRef.length, ...snapshot.fields);
      snapshot.struct.fields = snapshot.fieldsRef;
    } else if (snapshot.hadFields) {
      snapshot.struct.fields = snapshot.previousFields;
    } else {
      delete snapshot.struct.fields;
    }
  }
  restoreNoteStatus(notes, snapshot.noteStatus);
}

function setStructField(app, args) {
  if (!Array.isArray(app?.notes?.structs) || typeof app.notes.save !== 'function') throw new AIError('tool_failed', 'Structure annotation adapter is unavailable.');
  const name = String(args.struct || args.name || '').trim(), offset = Number(args.offset);
  if (!name || !Number.isSafeInteger(offset) || offset < 0) throw new AIError('invalid_tool_call', 'A structure name and non-negative field offset are required.');
  let struct = app.notes.structs.find((item) => item?.name === name);
  const existingMembers = struct ? (Array.isArray(struct.members) ? struct.members : (Array.isArray(struct.fields) ? struct.fields : null)) : null;
  const snapshot = {
    noteStatus: noteStatusSnapshot(app.notes),
    created: !struct,
    struct: struct || null,
    hadMembers: struct ? Object.prototype.hasOwnProperty.call(struct, 'members') : false,
    previousMembers: struct?.members,
    membersWasArray: Array.isArray(struct?.members),
    membersRef: Array.isArray(struct?.members) ? struct.members : null,
    members: Array.isArray(struct?.members) ? struct.members.slice() : null,
    hadFields: struct ? Object.prototype.hasOwnProperty.call(struct, 'fields') : false,
    previousFields: struct?.fields,
    fieldsWasArray: Array.isArray(struct?.fields),
    fieldsRef: Array.isArray(struct?.fields) ? struct.fields : null,
    fields: Array.isArray(struct?.fields) ? struct.fields.slice() : null,
  };
  if (!struct) {
    const members = [];
    struct = { name, members };
    Object.defineProperty(struct, 'fields', {
      value: members, writable: true, configurable: true, enumerable: false,
    });
    app.notes.structs.push(struct);
    snapshot.struct = struct;
  } else if (!Array.isArray(struct.members)) {
    struct.members = Array.isArray(existingMembers) ? existingMembers.slice() : [];
  }
  const field = { offset, name: String(args.field || args.fieldName || ''), type: String(args.type || '') };
  const index = struct.members.findIndex((item) => Number(item?.offset) === offset);
  if (index >= 0) struct.members[index] = field; else struct.members.push(field);
  if (!Object.prototype.hasOwnProperty.call(struct, 'fields')) {
    Object.defineProperty(struct, 'fields', {
      value: struct.members, writable: true, configurable: true, enumerable: false,
    });
  } else if (struct.fields !== struct.members) {
    struct.fields = struct.members;
  }
  app.notes.dirty = true;
  let saved;
  try {
    saved = app.notes.save();
  } catch (error) {
    restoreStructMutation(app.notes, snapshot);
    throw new AIError('tool_failed', `Structure annotation could not be persisted: ${error?.message || error}`);
  }
  if (saved === false) {
    restoreStructMutation(app.notes, snapshot);
    throw new AIError('tool_failed', 'Structure annotation could not be persisted.');
  }
  return { ok: true, struct: name, field };
}

const PROJECT_ANNOTATION_QUEUES = new WeakMap();

function setProjectAnnotation(app, args) {
  if (!app) return Promise.reject(new AIError('tool_failed', 'Project annotation adapter is unavailable.'));
  if (typeof app.workspace?.autosave !== 'function') return Promise.reject(new AIError('tool_failed', 'Project annotation persistence is unavailable.'));
  const prev = PROJECT_ANNOTATION_QUEUES.get(app) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => runSetProjectAnnotation(app, args));
  const settled = next.catch(() => {});
  PROJECT_ANNOTATION_QUEUES.set(app, settled);
  settled.finally(() => {
    if (PROJECT_ANNOTATION_QUEUES.get(app) === settled) PROJECT_ANNOTATION_QUEUES.delete(app);
  });
  return next;
}

async function runSetProjectAnnotation(app, args) {

  const previousProjectAnnotations = app.projectAnnotations;
  const projectAnnotationsSnapshot = Array.isArray(previousProjectAnnotations) ? previousProjectAnnotations.slice() : null;
  if (!Array.isArray(app.projectAnnotations)) app.projectAnnotations = [];
  const projectAnnotations = app.projectAnnotations;

  const previousAutoReport = app.autoReport;
  const autoReportWasObject = previousAutoReport !== null && typeof previousAutoReport === 'object' && !Array.isArray(previousAutoReport);
  if (!autoReportWasObject) app.autoReport = { report: { confirmed: [], deep: [] } };
  const autoReport = app.autoReport;
  const previousReport = autoReport.report;
  const reportWasObject = previousReport !== null && typeof previousReport === 'object' && !Array.isArray(previousReport);
  if (!reportWasObject) autoReport.report = { confirmed: [], deep: [] };
  const report = autoReport.report;
  const previousConfirmed = report.confirmed;
  const confirmedSnapshot = Array.isArray(previousConfirmed) ? previousConfirmed.slice() : null;
  if (!Array.isArray(report.confirmed)) report.confirmed = [];
  const confirmed = report.confirmed;

  // Upsert-by-id (#3782) with fail-closed autosave rollback (#3762). Existing
  // append-only duplicates are collapsed only after full array snapshots are
  // captured so failed persistence can restore the exact prior state.
  // clock-ok: metadata timestamp / annotation ID suffix (not analysis cutoff)
  const id = String(args.id || `annotation:${Date.now()}`);
  const existingIndex = projectAnnotations.findIndex((item) => item?.id === id);
  const previousRecord = existingIndex >= 0 ? projectAnnotations[existingIndex] : undefined;
  const findingIndex = confirmed.findIndex((item) => item?.source === 'project-annotation' && item?.id === id);

  const rollback = () => {
    if (Array.isArray(previousProjectAnnotations)) {
      previousProjectAnnotations.splice(0, previousProjectAnnotations.length, ...projectAnnotationsSnapshot);
    } else app.projectAnnotations = previousProjectAnnotations;
    if (!autoReportWasObject) app.autoReport = previousAutoReport;
    else if (!reportWasObject) autoReport.report = previousReport;
    else if (Array.isArray(previousConfirmed)) {
      previousConfirmed.splice(0, previousConfirmed.length, ...confirmedSnapshot);
    } else report.confirmed = previousConfirmed;
  };

  // clock-ok: metadata timestamp / annotation ID suffix (not analysis cutoff)
  const record = { id, kind: String(args.kind || 'note'), value: args.value, createdAt: previousRecord?.createdAt || new Date().toISOString() };
  if (existingIndex >= 0) {
    projectAnnotations[existingIndex] = record;
    for (let index = projectAnnotations.length - 1; index > existingIndex; index--) {
      if (projectAnnotations[index]?.id === id) projectAnnotations.splice(index, 1);
    }
  } else projectAnnotations.push(record);

  const finding = { ...record, confirmed: true, source: 'project-annotation' };
  if (findingIndex >= 0) {
    confirmed[findingIndex] = finding;
    for (let index = confirmed.length - 1; index > findingIndex; index--) {
      if (confirmed[index]?.source === 'project-annotation' && confirmed[index]?.id === id) confirmed.splice(index, 1);
    }
  } else confirmed.push(finding);

  let saved;
  try {
    saved = await app.workspace.autosave();
  } catch (error) {
    rollback();
    throw error;
  }
  if (saved === false) {
    rollback();
    throw new AIError('tool_failed', 'Project annotation could not be persisted.');
  }
  return record;
}

async function previewPatch(app, args) {
  const validated = await validatePatchTarget(app, args);
  return { ok: true, ...validated, after: byteArray(args.after) };
}
async function createPatch(app, args) {
  const validated = await validatePatchTarget(app, args), after = byteArray(args.after);
  // clock-ok: metadata timestamp / annotation ID suffix (not analysis cutoff)
  app.patches?.add?.(validated.fileOffset, validated.before, after, { addr: validated.address, label: args.label || null, reason: args.reason || null, expectedBefore: validated.before, createdAt: new Date().toISOString() });
  const stored = app.patches?.at?.(validated.fileOffset);
  if (!stored || !equalBytes(stored.before, validated.before) || !equalBytes(stored.after, after)) throw new AIError('tool_failed', 'Patch postcondition verification failed.');
  return serializePatch(stored);
}
async function validatePatchTarget(app, args) {
  const architecture = String(app?.store?.get?.('architecture') || '').toLowerCase();
  if (args.instruction !== false && !instructionPatchArchitectureSupported(architecture)) {
    throw new AIError('invalid_tool_call', `Instruction patching is unsupported for architecture: ${architecture || 'unknown'}.`);
  }
  const address = parseNonNegativeAddress(args.address, 'address'), before = byteArray(args.before), after = byteArray(args.after);
  if (!before.length || before.length !== after.length) throw new AIError('invalid_tool_call', 'Patch before/after lengths must match and be non-zero.');
  const regions = app?.store?.get?.('regions') || [];
  const region = regions.find((item) => address >= item.vmAddr && address < item.vmAddr + item.size);
  const fileSize = app?.file?.size ?? app?.store?.get?.('fileInfo')?.size ?? null;
  const range = validatePatchRange(region, address, after.length, fileSize, args.instruction !== false);
  if (!range.ok) throw new AIError('invalid_tool_call', range.error);
  if (app?.patches?.at?.(range.fileOffset)) throw new AIError('tool_failed', 'Patch target already has a patch; revert it before creating a replacement.');
  const result = await app?.backend?.readAt?.(address, before.length);
  const actual = result?.found ? result.bytes : null;
  if (!actual || !equalBytes(actual, before)) throw new AIError('tool_failed', 'Patch target is stale: original bytes no longer match expected-before.');
  return { address, fileOffset: range.fileOffset, before };
}
async function applyPatch(app, args) {
  const source = args.file || app?.file;
  const output = await app?.patches?.apply?.(source);
  if (!(output instanceof Blob)) throw new AIError('tool_failed', 'Patch application did not produce an output Blob.');
  return { ok: true, output, size: output.size, patches: app.patches.list().map(serializePatch) };
}
function serializePatch(item) { return { fileOffset: item.offset.toString(), address: item.addr == null ? null : String(item.addr), before: Array.from(item.before), after: Array.from(item.after), label: item.label || null, reason: item.reason || null }; }
function byteArray(value) {
  if (!Array.isArray(value) && !(value instanceof Uint8Array)) throw new AIError('invalid_tool_call', 'Mutation bytes must be an Array or Uint8Array.');
  const raw = Array.from(value);
  for (const byte of raw) if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new AIError('invalid_tool_call', 'Mutation contains a non-byte value.');
  return Uint8Array.from(raw);
}
function equalBytes(a, b) { return a?.length === b?.length && Array.from(a).every((value, index) => value === b[index]); }

function callRequired(target, method, ...args) {
  if (typeof target?.[method] !== 'function') throw new AIError('tool_failed', `Project ${method} capability is unavailable.`);
  return target[method](...args);
}
function unavailable(name) { throw new AIError('tool_failed', `${name} capability is unavailable.`); }

export function createCapabilityExecutor(options) { return new CapabilityExecutor(options); }
