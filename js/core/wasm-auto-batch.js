// @ts-check
import { getHexEngineExports, getHexEngineWasmModule } from './hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from './hex-engine-bridge.js';
import { autoWasmRequired, createPrivateEngine, isRetiredEngine, recordBridgeFailure, resetScratchSafe } from './wasm-scratch.js';

export { autoWasmRequired };

// Borrow one contiguous scratch block per synchronous batch. Callers must
// snapshot caller-owned data before entry, run no callbacks while borrowing
// memory, and return copied results (null on rejection), never scratch views.
export function runAutoBatch(domain, name, size, call) {
  if (getEngineMode() === 'js') return null;
  if (!Number.isSafeInteger(size) || size <= 0 || size > 0xffffffff) {
    recordFallback(domain + ':invalid_size');
    return null;
  }
  let ex, ptr, result;
  try {
    ex = getHexEngineExports();
    if (!ex || isRetiredEngine(ex) || typeof ex[name] !== 'function' ||
        typeof ex.hex_engine_scratch_alloc !== 'function' || typeof ex.hex_engine_scratch_reset !== 'function') {
      recordFallback(domain + ':unavailable');
      return null;
    }
    ptr = ex.hex_engine_scratch_alloc(size) >>> 0;
    if (!ptr || ptr + size > ex.memory.buffer.byteLength) {
      recordFallback(domain + ':scratch_limit');
      return null;
    }
    result = call(ex[name], ex.memory.buffer, ptr);
    if (result == null) recordFallback(domain + ':invalid_result');
  } catch (error) {
    if (!ex) recordFallback(domain + ':init_exception', { isWasmTrap: false });
    else recordBridgeFailure(ex, domain + ':exception', error);
    return null;
  } finally {
    if (ptr && !resetScratchSafe(ex, domain)) result = null;
  }
  if (result != null) recordWasmCall(domain);
  return result;
}

// Automatic analysis must never switch engines partway through a report.
export function requireAutoBatch(domain, name, size, call) {
  const result = runAutoBatch(domain, name, size, call);
  if (result != null) return result;
  return autoWasmRequired(domain, name);
}

// REG-OWNER-RESIDENT. A single private instance of the validated module
// holds the last immutable extent table. Other analyses can reset shared
// scratch between queries. Never retain the table object or a caller view.
let ownerTables=new WeakMap();
let previousInstance;
export function queryOwnerTable(table, requests, strings=false) {
  const op=strings ? 42 : 39;
  if (!requests.length || requests.length%4) autoWasmRequired('auto_structure.'+op,'hex_auto_structure');
  withOwnerTable(table,requests.byteLength,op,(run,buffer,ptr,offset)=>{
    const page=new Uint32Array(buffer,ptr+offset,requests.length);
    page.set(requests);
    if (run(ptr,offset+requests.byteLength,op,requests.length/4,table.rows.length/10,table.data.length/6)!==0)
      return null;
    requests.set(page);
    return true;
  });
}

// As with runAutoBatch, only private packet code may run during the
// lease. Never invoke a provider or expose a view of resident memory.
export function withOwnerTable(table,bytes,op,call,xref=false) {
  const domain=xref?'auto_xref.resident':'auto_structure.'+op, name=xref?'hex_auto_xref':'hex_auto_structure';
  if (getEngineMode()==='js') autoWasmRequired(domain,name);
  const {rows,data}=table;
  const offset=rows.byteLength+data.byteLength;
  if (!Number.isSafeInteger(bytes) || bytes<=0 || rows.length%(xref || op===47 ? 4 : 10) || (!xref && data.length%6) ||
      offset+bytes>8388608) autoWasmRequired(domain,name);
  let ex;
  try {
    const engine=getHexEngineExports(), module=getHexEngineWasmModule();
    if (!engine || isRetiredEngine(engine) || !module || typeof engine[name]!=='function')
      autoWasmRequired(domain,name);
    let resident=ownerTables.get(table);
    // REG-WASM-PRIVATE (tests/wasm-trap-recovery.test.mjs): the same
    // compiled module survives shared traps. Only replace a private table
    // for a different module, a new upload, or its own retirement.
    const upload=!resident || resident.module!==module || isRetiredEngine(resident.ex);
    // REG-SITE-RESIDENT (wasm-auto-structure.test.mjs). Site linking
    // and owner lookups can alternate. Reuse the private instance but
    // invalidate the prior table before overwriting any part of it.
    if (upload) {
      resident=previousInstance?.deref();
      ownerTables=new WeakMap();
    }
    if (!resident || resident.module!==module || isRetiredEngine(resident.ex)) {
      ex=createPrivateEngine(module);
      if (ex.hex_engine_init()!==0) autoWasmRequired(domain,name);
      const ptr=ex.hex_engine_scratch_alloc(8388608)>>>0;
      if (!ptr || ptr+8388608>ex.memory.buffer.byteLength) autoWasmRequired(domain,name);
      resident={module,ex,ptr};
      if (typeof WeakRef==='function') previousInstance=new WeakRef(resident);
    }
    ex=resident.ex;
    const {ptr}=resident;
    const buffer=ex.memory.buffer;
    if (upload) {
      new Uint32Array(buffer,ptr,rows.length).set(rows);
      new Uint32Array(buffer,ptr+rows.byteLength,data.length).set(data);
      ownerTables.set(table,resident);
    }
    const result=call(ex[name],buffer,ptr,offset,ex.hex_auto_fusion);
    if (result==null || isRetiredEngine(ex)) autoWasmRequired(domain,name);
    recordWasmCall(domain);
    return result;
  } catch (error) {
    ownerTables=new WeakMap();
    previousInstance=undefined;
    recordBridgeFailure(ex,domain+':invalid_query',error);
    autoWasmRequired(domain,name);
  }
}
