import { recordFallback } from '../core/wasm-telemetry.js';
import { TraceRingBuffer } from '../trace/ring-buffer.js';
import { DebugAdapterError, boundedInteger } from '../debug/adapter.js';
import { decodeWireValue, encodeWireValue } from '../debug/remote-protocol.js';

let nextSession = 1;

function sessionSafe(value) {
  try { return encodeWireValue(value); }
  catch (error) {
    if (error instanceof DebugAdapterError) throw new DebugAdapterError('session-serialize', error.message, error.details);
    throw new DebugAdapterError('session-serialize', 'session data is not serializable');
  }
}

function wireSafeTraceEvent(value) {
  try { return decodeWireValue(encodeWireValue(value)); }
  catch { return null; }
}

function eventEpoch(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function traceEventEpochAuthority(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
    return { explicit:false, materialize:false, epoch:null, value:null };
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, 'epoch');
    if (descriptor?.enumerable) {
      return { explicit:true, materialize:false, epoch:null, value:null };
    }
    const rawEpoch = descriptor
      ? Object.prototype.hasOwnProperty.call(descriptor, 'value')
        ? descriptor.value
        : Reflect.get(value, 'epoch')
      : Reflect.get(value, 'epoch');
    if (rawEpoch == null) {
      return { explicit:false, materialize:false, epoch:null, value:null };
    }
    const epoch = eventEpoch(rawEpoch);
    if (epoch == null) return null;
    return { explicit:true, materialize:true, epoch, value:rawEpoch };
  } catch {
    return null;
  }
}

function debugSessionId(value) {
  if (value == null) return `debug:${nextSession++}`;
  if (typeof value !== 'string') throw new DebugAdapterError('session-id', 'debug session id must be a non-empty string');
  const text = value.trim();
  if (!text) throw new DebugAdapterError('session-id', 'debug session id must be a non-empty string');
  return text;
}

function sessionLookupId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text || null;
}

export class DebugSession {
  constructor(adapter, options = {}) {
    if (!adapter) throw new DebugAdapterError('adapter','DebugSession requires an adapter');
    this.id = debugSessionId(options.id); this.adapter = adapter; this.backend = adapter.kind;
    this.binaryHash = options.binaryHash || null; this.modules=[]; this.threads=[]; this.breakpoints=[]; this.experiments=[]; this.observations=[];
    this.traces = new TraceRingBuffer(options.trace || {}); this.epoch=1; this.connected=false; this.closed=false; this.controllers=new Set(); this._unsubscribe=null;
    this.refreshErrors={modules:null,threads:null}; this._refreshToken=null; this._onClosed=typeof options.onClosed==='function'?options.onClosed:null; this._disconnecting=null; this._connectPromise=null; this._lifecycleGeneration=1;
    // #9008: bounded capture for explicitly next-generation events emitted by
    // the adapter's own setEpoch transition; replayed when the epoch commits.
    this._handoffCapture=null;
  }
  _connectIsCurrent(generation) { return !this.closed && this._lifecycleGeneration===generation; }
  async _cleanupStaleConnect() {
    const disconnecting=this._disconnecting;
    if (disconnecting) { try { await disconnecting; } catch { recordFallback('session:catch_L79'); } }
    if (typeof this.adapter.disconnect==='function') { try { await this.adapter.disconnect(); } catch { recordFallback('session:catch_L80'); } }
  }
  async _connectOnce(options, generation) {
    if (typeof this.adapter.setEpoch === 'function') this.adapter.setEpoch(this.epoch);
    let result;
    let published=false;
    let staleCleanup=false;
    try {
      result = await this.adapter.connect(options);
      if (!this._connectIsCurrent(generation)) {
        staleCleanup=true;
        await this._cleanupStaleConnect();
        throw new DebugAdapterError('stale-session-connect','debug session connect completed after the session lifecycle changed');
      }
      if (typeof this.adapter.onEvent === 'function') {
        const subscriptionEpoch = this.epoch;
        const unsubscribe = this.adapter.onEvent((event)=>this.acceptEvent(event, subscriptionEpoch));
        if (unsubscribe != null && typeof unsubscribe !== 'function') throw new DebugAdapterError('event-subscription','adapter onEvent must return an unsubscribe function');
        this._unsubscribe=unsubscribe || null;
      }
      this.connected=true;
      published=true;
      await this.refreshState(generation);
      if (!this._connectIsCurrent(generation)) throw new DebugAdapterError('stale-session-connect','debug session connect completed after the session lifecycle changed');
      return result;
    } catch (error) {
      if (!published && typeof this._unsubscribe==='function') { try { this._unsubscribe(); } catch { recordFallback('session:catch_L106'); } }
      if (!published) this._unsubscribe=null;
      if (!published) this.connected=false;
      if (!staleCleanup && !published) {
        try { if (this.adapter.connected && typeof this.adapter.disconnect==='function') await this.adapter.disconnect(); } catch { recordFallback('session:catch_L110'); }
      }
      throw error;
    }
  }
  async connect(options = {}) {
    if (this.closed) throw new DebugAdapterError('session-closed','cannot reconnect a closed debug session');
    if (this.connected) return { adapter:this.adapter.id, capabilities:this.adapter.capabilities, reused:true };
    if (this._connectPromise) return this._connectPromise;
    if (this._disconnecting) throw new DebugAdapterError('session-disconnecting','cannot connect while a debug session disconnect is in flight');
    const generation=this._lifecycleGeneration;
    const attempt=this._connectOnce(options,generation);
    this._connectPromise=attempt;
    try { return await attempt; }
    finally { if (this._connectPromise===attempt) this._connectPromise=null; }
  }
  async refreshState(lifecycleGeneration = null) {
    const refreshToken={};
    const refreshEpoch=this.epoch;
    this._refreshToken=refreshToken;
    const isCurrent=()=>!this.closed&&this.epoch===refreshEpoch&&this._refreshToken===refreshToken&&(lifecycleGeneration==null||this._lifecycleGeneration===lifecycleGeneration);
    const snapshot=()=>({modules:this.modules,threads:this.threads,errors:{...this.refreshErrors}});
    let modules=this.modules;
    let threads=this.threads;
    const errors={...this.refreshErrors};
    if (this.adapter.capabilities.modules) {
      try {
        const next=await this.adapter.getModules();
        if (!Array.isArray(next)) throw new DebugAdapterError('refresh-failed','adapter getModules must return an array');
        if (!isCurrent()) return snapshot();
        modules=next;
        errors.modules=null;
      } catch (error) {
        if (!isCurrent()) return snapshot();
        errors.modules={code:error?.code||'refresh-failed',message:String(error?.message||error)};
      }
    }
    if (this.adapter.capabilities.threads) {
      try {
        const next=await this.adapter.getThreads();
        if (!Array.isArray(next)) throw new DebugAdapterError('refresh-failed','adapter getThreads must return an array');
        if (!isCurrent()) return snapshot();
        threads=next;
        errors.threads=null;
      } catch (error) {
        if (!isCurrent()) return snapshot();
        errors.threads={code:error?.code||'refresh-failed',message:String(error?.message||error)};
      }
    }
    if (!isCurrent()) return snapshot();
    this.modules=modules;
    this.threads=threads;
    this.refreshErrors.modules=errors.modules;
    this.refreshErrors.threads=errors.threads;
    return snapshot();
  }
  _prepareEvent(event, sourceEpoch = null) {
    if (!event) return { ok:true, present:false, value:null };
    const epochAuthority = traceEventEpochAuthority(event);
    if (epochAuthority == null) return { ok:false, reason:'event-epoch-invalid' };
    const safeEvent = wireSafeTraceEvent(event);
    if (safeEvent == null) return { ok:false, reason:'wire-unsafe' };
    let epoch;
    if (epochAuthority.materialize) {
      if (!safeEvent || typeof safeEvent !== 'object' || Array.isArray(safeEvent)) {
        return { ok:false, reason:'event-epoch-invalid' };
      }
      Object.defineProperty(safeEvent,'epoch',{value:epochAuthority.value,enumerable:true,writable:true,configurable:true});
      epoch = epochAuthority.epoch;
    } else {
      const hasSafeEpoch = safeEvent && typeof safeEvent === 'object'
        && Object.prototype.hasOwnProperty.call(safeEvent, 'epoch');
      if (epochAuthority.explicit && !hasSafeEpoch) return { ok:false, reason:'event-epoch-missing' };
      const safeEpoch = hasSafeEpoch ? safeEvent.epoch : null;
      epoch = safeEpoch != null ? eventEpoch(safeEpoch) : eventEpoch(sourceEpoch);
    }
    if (epoch == null) return { ok:false, reason:'event-epoch-invalid' };
    if (epoch !== this.epoch) {
      // #9008: an explicit next-generation event observed inside the adapter
      // handoff window of newEpoch() is captured (wire-safe form) for replay at
      // commit instead of being silently discarded; it still reports the current
      // mismatch to the caller because it is not yet part of committed state.
      if (this._handoffCapture != null && epoch === this._handoffCapture.epoch
        && safeEvent != null && typeof safeEvent === 'object') {
        if (this._handoffCapture.events.length >= 4096) this._handoffCapture.overflowed = true;
        else this._handoffCapture.events.push(safeEvent);
      }
      return { ok:false, reason:'event-epoch-mismatch' };
    }
    return { ok:true, present:true, value:safeEvent };
  }
  acceptEvent(event, sourceEpoch = null) {
    if (this.closed) return false;
    const prepared = this._prepareEvent(event, sourceEpoch);
    if (!prepared.ok) return false;
    if (prepared.present) this.traces.push(prepared.value);
    return true;
  }
  acceptEvents(events, sourceEpoch = null) {
    if (this.closed) return { ok:false, reason:'closed-session' };
    if (!Array.isArray(events)) return { ok:false, reason:'events-not-array' };
    const prepared = [];
    for (const event of events) {
      const item = this._prepareEvent(event, sourceEpoch);
      if (!item.ok) return item;
      if (item.present) prepared.push(item.value);
    }
    for (const event of prepared) this.traces.push(event);
    return { ok:true, count:prepared.length };
  }
  newEpoch() {
    if(this.closed) throw new DebugAdapterError('session-closed','cannot start a new epoch on a closed debug session');
    const prevEpoch = this.epoch;
    const next = prevEpoch + 1;
    // #9008: open the bounded handoff capture around the external transition;
    // a failed transition discards the buffer (epoch stays committed-current),
    // an overflowing one fails closed, and a successful commit replays the
    // captured next-generation events after the trace reset.
    const capture = { epoch: next, events: [], overflowed: false };
    this._handoffCapture = capture;
    try {
      if (typeof this.adapter.setEpoch === 'function') this.adapter.setEpoch(next); else if (typeof this.adapter.nextEpoch === 'function') this.adapter.nextEpoch();
    } finally {
      this._handoffCapture = null;
    }
    if (capture.overflowed) {
      let rolledBack = false;
      if (typeof this.adapter.setEpoch === 'function') {
        try {
          this.adapter.setEpoch(prevEpoch);
          rolledBack = true;
        } catch { recordFallback('session:catch_L241'); }
      }
      if (!rolledBack) {
        this._lifecycleGeneration++;
        this.cancelAll('runtime-epoch-handoff-overflow');
        if (typeof this._unsubscribe === 'function') { try { this._unsubscribe(); } catch { recordFallback('session:catch_L246'); } }
        this._unsubscribe = null;
        this.connected = false;
        this.closed = true;
        if (typeof this.adapter.disconnect === 'function') {
          try { Promise.resolve(this.adapter.disconnect()).catch(() => {}); } catch { recordFallback('session:catch_L251'); }
        }
        const onClosed = this._onClosed;
        this._onClosed = null;
        if (onClosed) { try { onClosed(this); } catch { recordFallback('session:catch_L255'); } }
      }
      throw new DebugAdapterError('runtime-epoch-handoff-overflow','next-generation events exceeded the handoff buffer; the epoch transition fails closed');
    }
    this.epoch = next;
    this.cancelAll('session-epoch-changed'); this.traces.clear();
    for (const event of capture.events) this.acceptEvent(event);
    return this.epoch;
  }
  controller() {
    if(this.closed) throw new DebugAdapterError('session-closed','cannot mint a controller on a closed debug session');
    const c=new AbortController(); this.controllers.add(c); c.signal.addEventListener('abort',()=>this.controllers.delete(c),{once:true}); return c;
  }
  releaseController(controller) { this.controllers.delete(controller); }
  cancelAll(reason='cancelled') { for (const c of [...this.controllers]) c.abort(reason); this.controllers.clear(); }
  addExperiment(exp) { this.experiments.push(exp); if (this.experiments.length>256) this.experiments.shift(); }
  addObservation(obs) { this.observations.push(obs); if (this.observations.length>1024) this.observations.shift(); }
  addBreakpoint(bp) { const i=this.breakpoints.findIndex((b)=>b.id===bp.id); if(i>=0)this.breakpoints[i]=bp; else this.breakpoints.push(bp); return bp; }
  removeBreakpoint(id) { const before=this.breakpoints.length; this.breakpoints=this.breakpoints.filter((b)=>b.id!==id); return before!==this.breakpoints.length; }
  serialize() {
    return sessionSafe({ version:2,id:this.id,backend:this.backend,binaryHash:this.binaryHash,modules:this.modules,threads:this.threads,refreshErrors:this.refreshErrors,breakpoints:this.breakpoints,experiments:this.experiments,observations:this.observations,traces:this.traces.snapshot(),epoch:this.epoch });
  }
  replayShape(experimentId = null) {
    const experiments=experimentId==null?this.experiments:this.experiments.filter((e)=>e.id===experimentId);
    return sessionSafe({ version:2,binaryHash:this.binaryHash,backend:this.backend,experiments,observations:this.observations.filter((o)=>!experimentId||o.experimentId===experimentId),trace:this.traces.snapshot() });
  }
  async disconnect() {
    if(this.closed)return;
    if(this._disconnecting)return this._disconnecting;
    this._lifecycleGeneration++;
    this.cancelAll('disconnected');
    const attempt=(async()=>{ await this.adapter.disconnect(); })();
    this._disconnecting=attempt;
    try{
      await attempt;
      if(typeof this._unsubscribe==='function') { try { this._unsubscribe(); } catch { recordFallback('session:catch_L290'); } }
      this._unsubscribe=null; this.connected=false; this.closed=true;
    }
    finally{ if(this._disconnecting===attempt) this._disconnecting=null; }
    const onClosed=this._onClosed; this._onClosed=null;
    if(onClosed) { try { onClosed(this); } catch { recordFallback('session:catch_L295'); } }
  }
}

export class DebugSessionManager {
  constructor(options={}){this.sessions=new Map();this.current=null;this.maxSessions=boundedInteger(options.maxSessions,8,1,32,'maxSessions');}
  create(adapter,options={}){
    if(this.sessions.size>=this.maxSessions)throw new DebugAdapterError('session-limit',`debug session limit reached (${this.maxSessions})`);
    for(const active of this.sessions.values())if(!active.closed&&active.adapter===adapter)throw new DebugAdapterError('adapter-in-use','a debug adapter cannot be shared by multiple live sessions');
    // Reserve anonymous ids in this manager's live namespace. Explicit ids
    // remain caller-owned and still fail on a real duplicate; the counter is
    // monotonic, so an id is not reused after close during this process (#5933).
    const requested={...options};
    if(requested.id==null){
      do{ requested.id=`debug:${nextSession++}`; }while(this.sessions.has(requested.id));
    }
    const callerOnClosed=typeof options.onClosed==='function'?options.onClosed:null;
    const session=new DebugSession(adapter,{...requested,onClosed:(closed)=>{this._sessionClosed(closed);if(callerOnClosed){try{callerOnClosed(closed);}catch { recordFallback('session:catch_L312'); }}}});
    if(this.sessions.has(session.id)) throw new DebugAdapterError('duplicate-session-id',`debug session id already exists: ${session.id}`,{id:session.id});
    this.sessions.set(session.id,session);this.current=session;return session;
  }
  _sessionClosed(session){
    if(this.sessions.get(session.id)===session)this.sessions.delete(session.id);
    if(this.current===session)this.current=null;
  }
  get(id){const key=sessionLookupId(id);return key==null?null:(this.sessions.get(key)||null);}
  switch(id){
    const next=this.get(id);if(!next)throw new DebugAdapterError('session-not-found',`debug session not found: ${id}`);
    // Selecting a session is UI/manager state and must not invalidate execution state.
    this.current=next;return next;
  }
  async close(id){
    const s=this.get(id);if(!s)return false;
    await s.disconnect();
    this._sessionClosed(s);
    return true;
  }
}
