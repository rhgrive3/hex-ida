export const X86_MAX_INSTRUCTION_BYTES = 15;
export const VARIABLE_DECODE_PAGE_BYTES = 2048;
export const VARIABLE_DECODE_OVERLAP_BYTES = X86_MAX_INSTRUCTION_BYTES - 1;
export const VARIABLE_MAX_DECODE_REQUEST_BYTES = VARIABLE_DECODE_PAGE_BYTES + VARIABLE_DECODE_OVERLAP_BYTES;
export const VARIABLE_PREFETCH_PAGES = 1;
export const VARIABLE_CACHE_PAGES = 8;
export const VARIABLE_RETAINED_INSTRUCTION_LIMIT = VARIABLE_CACHE_PAGES * VARIABLE_DECODE_PAGE_BYTES;
export const VARIABLE_RESYNC_BYTES = 64;

function abortError(reason = null) {
  if (reason instanceof Error) return reason;
  if (typeof DOMException === 'function') return new DOMException('Aborted', 'AbortError');
  return Object.assign(new Error('aborted'), { name:'AbortError', code:'ABORT_ERR' });
}
function isAbort(error) { return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'; }
function toBigInt(value, code) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-fA-F]+|-?[0-9]+)$/.test(value.trim())) {
    try { return BigInt(value.trim()); } catch { throw new TypeError(code); }
  }
  throw new TypeError(code);
}
function instructionAddress(value, code = 'variable-viewer-invalid-instruction-address') {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new TypeError(code);
}
function int(value, code, min = 0, max = Number.MAX_SAFE_INTEGER) {
  // Configuration limits are already Number-valued contracts. Do not let
  // arrays, boxed numbers, booleans, or valueOf/toString objects cross the
  // boundary by laundering themselves through Number(value) (#4416).
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new TypeError(code);
  return value;
}
function instructionLength(value, code = 'variable-viewer-invalid-instruction-length', min = 1, max = X86_MAX_INSTRUCTION_BYTES) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(code);
  }
  return value;
}
// REG-DECODE-EXTENT (tests/phase5/viewer/viewer-variable.test.mjs):
// found:false with a zero-length row is contradictory. Reject it before
// either the viewer adapter or a direct index can treat it as a miss.
export function isUnmappedDecode(response) {
  if (response?.found !== false) return false;
  if (response.instructions !== undefined &&
      (!Array.isArray(response.instructions) || response.instructions.length !== 0)) {
    throw new TypeError('variable-viewer-unmapped-instructions');
  }
  return response.supported !== false;
}

// REG-DECODE-EXTENT (tests/phase5/viewer/viewer-variable.test.mjs):
// readLength 1 at 0x1000 cannot support a two-byte row ending at 0x1002,
// even when the decoder was asked for two bytes.
function decodeEnd(start, requested, response) {
  const read = response?.readLength;
  if (read === undefined) return start + BigInt(requested);
  if (!Number.isSafeInteger(read) || read < 0) throw new TypeError('variable-viewer-invalid-read-length');
  return start + BigInt(Math.min(requested, read));
}

function bytesOf(instruction, length) {
  const raw = instruction?.rawBytes ?? instruction?.bytes;
  let bytes;
  if (raw instanceof Uint8Array) {
    bytes = raw.slice();
  } else if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const b = raw[i];
      if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) {
        throw new TypeError('variable-viewer-invalid-instruction-bytes');
      }
    }
    bytes = Uint8Array.from(raw);
  } else {
    throw new TypeError('variable-viewer-invalid-instruction-bytes');
  }
  if (bytes.length !== length) throw new TypeError('variable-viewer-byte-length-mismatch');
  return bytes;
}
function freezeEntry(instruction, address, length) {
  const rawMnemonic = instruction?.mnemonic;
  if (rawMnemonic != null && typeof rawMnemonic !== 'string') {
    throw new TypeError('variable-viewer-invalid-instruction-mnemonic');
  }
  const rawOpStr = instruction?.opStr ?? instruction?.operandString;
  if (rawOpStr != null && typeof rawOpStr !== 'string') {
    throw new TypeError('variable-viewer-invalid-instruction-operands');
  }
  return Object.freeze({
    kind:'instruction', address, length, bytes:bytesOf(instruction, length),
    mnemonic:rawMnemonic ?? '',
    opStr:rawOpStr ?? '', decoded:instruction,
  });
}
function freezeDecodeMarker(page) {
  return Object.freeze({
    kind:'decode-error', address:page.start, length:0, bytes:new Uint8Array(0),
    mnemonic:'???', opStr:page.status === 'unsupported' ? '[decoder unsupported]' : '[undecodable bytes]',
    decoded:null, status:page.status,
  });
}
function pageKey(generation, address) { return `${generation}:${address.toString(16)}`; }

export class VariableInstructionIndex {
  constructor({
    disassembleAt, architecture='x86_64', pageBytes=VARIABLE_DECODE_PAGE_BYTES,
    overlapBytes=VARIABLE_DECODE_OVERLAP_BYTES, maxPages=VARIABLE_CACHE_PAGES,
    maxInstructions=VARIABLE_RETAINED_INSTRUCTION_LIMIT, maxPrefetchPages=VARIABLE_PREFETCH_PAGES,
    resyncBytes=VARIABLE_RESYNC_BYTES, onPublish=null,
  } = {}) {
    if (typeof disassembleAt !== 'function') throw new TypeError('variable-viewer-disassembleAt-required');
    this.disassembleAt=disassembleAt;
    this.architecture=String(architecture||'x86_64');
    this.pageBytes=int(pageBytes,'variable-viewer-invalid-page-bytes',32,1<<20);
    this.overlapBytes=int(overlapBytes,'variable-viewer-invalid-overlap',0,X86_MAX_INSTRUCTION_BYTES-1);
    this.maxPages=int(maxPages,'variable-viewer-invalid-cache-pages',1,256);
    this.maxInstructions=int(maxInstructions,'variable-viewer-invalid-instruction-limit',1,1<<24);
    this.maxPrefetchPages=int(maxPrefetchPages,'variable-viewer-invalid-prefetch-pages',0,4);
    this.resyncBytes=int(resyncBytes,'variable-viewer-invalid-resync-bytes',X86_MAX_INSTRUCTION_BYTES,4096);
    this.onPublish=typeof onPublish==='function'?onPublish:null;
    this.region=null; this.generation=0; this.pages=new Map(); this.inflight=new Map(); this.known=new Map();
    this.knownOwners=new Map(); this.retainedInstructionCount=0;
    this.currentPageKey=null; this.currentAddress=null; this._clock=0;
    this._metrics={decodeRequestCount:0,requestedDecodeBytes:0,decodedInstructionCount:0,cacheHits:0,cacheMisses:0,evictions:0,evictionInstructionCount:0,duplicateOwnerHits:0,cancelledRequests:0,staleResultsDiscarded:0};
  }

  configureRegion(region,{architecture=null}={}) {
    this.cancelAll('region-changed');
    this.generation++; this.pages.clear(); this.inflight.clear(); this.known.clear(); this.knownOwners.clear(); this.retainedInstructionCount=0;
    this.currentPageKey=null; this.currentAddress=null;
    if(!region){this.region=null;return;}
    const start=toBigInt(region.vmAddr,'variable-viewer-region-start-required');
    if(start<0n)throw new TypeError('variable-viewer-negative-region-start');
    const size=toBigInt(region.size,'variable-viewer-region-size-required');
    if(size<0n)throw new TypeError('variable-viewer-negative-region-size');
    this.region=Object.freeze({id:region.id??null,start,size,end:start+size});
    if(architecture)this.architecture=String(architecture);
  }

  dispose(){
    this.cancelAll('viewer-disposed'); this.generation++; this.pages.clear(); this.inflight.clear(); this.known.clear(); this.knownOwners.clear(); this.retainedInstructionCount=0;
    this.region=null; this.currentPageKey=null; this.currentAddress=null;
  }

  cancelAll(reason='superseded'){
    for(const pending of this.inflight.values()){
      if(!pending.controller.signal.aborted){ pending.controller.abort(abortError(reason)); this._metrics.cancelledRequests++; }
    }
    this.inflight.clear();
  }

  cancelExcept(addresses=[]){
    const keep=new Set(addresses.map((address)=>pageKey(this.generation,toBigInt(address,'variable-viewer-invalid-address'))));
    for(const[key,pending]of this.inflight){
      if(keep.has(key))continue;
      if(!pending.controller.signal.aborted){pending.controller.abort(abortError('superseded-navigation'));this._metrics.cancelledRequests++;}
      this.inflight.delete(key);
    }
  }

  metrics(){
    let retainedBytes=0;
    for(const page of this.pages.values())retainedBytes+=page.retainedBytes;
    return Object.freeze({...this._metrics,retainedPages:this.pages.size,retainedInstructions:this.retainedInstructionCount,retainedBytes,inflightRequests:this.inflight.size,pageBytes:this.pageBytes,overlapBytes:this.overlapBytes,maxDecodeRequestBytes:this.pageBytes+this.overlapBytes,maxPrefetchPages:this.maxPrefetchPages,maxPages:this.maxPages,maxInstructions:this.maxInstructions,generation:this.generation});
  }

  _assertInRegion(address,{allowEnd=false}={}){
    if(!this.region)throw new Error('variable-viewer-region-unavailable');
    const ok=allowEnd?address>=this.region.start&&address<=this.region.end:address>=this.region.start&&address<this.region.end;
    if(!ok)throw new RangeError('variable-viewer-address-outside-region');
  }

  knownEntry(address){return this.known.get(toBigInt(address,'variable-viewer-invalid-address').toString(16))||null;}

  containingEntry(address){
    const target=toBigInt(address,'variable-viewer-invalid-address'),exact=this.knownEntry(target); if(exact)return exact;
    for(const page of this.pages.values())for(const entry of page.entries)if(entry.address<target&&target<entry.address+BigInt(entry.length))return entry;
    return null;
  }

  localRows(address=this.currentAddress){
    if(!this.pages.size)return Object.freeze([]);
    const target=address==null?this.currentAddress:toBigInt(address,'variable-viewer-invalid-address');
    let current=null;
    if(target!=null)current=this._pageContaining(target);
    if(!current&&this.currentPageKey)current=this.pages.get(this.currentPageKey)||null;
    if(!current)current=this.pages.values().next().value||null;
    if(!current)return Object.freeze([]);

    const chain=[current]; const inChain=new Set([current]); let cursor=current;
    while(true){
      let prev=null;
      for(const page of this.pages.values()){if(page.nextAddress===cursor.start&&page.entries.length>0){prev=page;break;}}
      if(!prev||inChain.has(prev))break; chain.unshift(prev); inChain.add(prev); cursor=prev;
    }
    cursor=current;
    while(true){
      let next=null;
      for(const page of this.pages.values()){if(page.start===cursor.nextAddress){next=page;break;}}
      if(!next||inChain.has(next))break; chain.push(next); inChain.add(next); cursor=next;
      if(next.entries.length===0)break;
    }
    const byAddress=new Map();
    for(const page of chain){
      for(const entry of page.entries)byAddress.set(entry.address.toString(16),entry);
      if(page.entries.length===0&&(page.status==='undecodable'||page.status==='unsupported')){
        byAddress.set(`error:${page.start.toString(16)}`,freezeDecodeMarker(page));
      }
    }
    return Object.freeze(Array.from(byAddress.values()).sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:(a.kind==='instruction'?-1:1)));
  }

  localIndexOfAddress(address){
    const target=toBigInt(address,'variable-viewer-invalid-address'),rows=this.localRows(target),i=rows.findIndex((entry)=>entry.address===target);
    return i>=0?i:null;
  }
  localEntryAt(index,address=this.currentAddress){const rows=this.localRows(address);return Number.isInteger(index)&&index>=0&&index<rows.length?rows[index]:null;}

  async ensurePage(startAddress,{signal=null,priority='current',protect=true}={}){
    const start=toBigInt(startAddress,'variable-viewer-invalid-address'); this._assertInRegion(start);
    if(signal?.aborted)throw abortError(signal.reason);
    const key=pageKey(this.generation,start),cached=this.pages.get(key);
    if(cached){this._metrics.cacheHits++;cached.lastUsed=++this._clock;if(protect)this.currentPageKey=key;return cached;}
    const shared=this.inflight.get(key);
    if(shared&&!shared.controller.signal.aborted){
      this._metrics.cacheHits++;
      // Navigation can join a prefetch producer. Protection belongs to all
      // consumers, not just the caller that started decoding (#6094).
      shared.protect ||= protect;
      return this._waitShared(shared, this._interest(shared, signal), signal);
    }

    this._metrics.cacheMisses++;
    const controller=new AbortController(),generation=this.generation,region=this.region,remaining=region.end-start;
    const safeRemaining=remaining>BigInt(Number.MAX_SAFE_INTEGER)?Number.MAX_SAFE_INTEGER:Number(remaining);
    const requested=Math.max(0,Math.min(this.pageBytes+this.overlapBytes,safeRemaining));
    if(requested<=0)throw new RangeError('variable-viewer-empty-page');
    this._metrics.decodeRequestCount++; this._metrics.requestedDecodeBytes+=requested;

    let resolvePage, rejectPage;
    const promise = new Promise((resolve, reject) => { resolvePage = resolve; rejectPage = reject; });
    const entry = {controller, promise, generation, start, protect, consumers:new Set(), settled:false};
    this.inflight.set(key, entry);
    promise.catch(()=>{});
    // Producer cancellation belongs to the shared entry's consumer interest,
    // never to an individual consumer signal (#4988). Interest is reserved
    // before the producer starts so a lone consumer can still release it.
    const consumer=this._interest(entry, signal);
    // Reserve the entry before invoking a potentially re-entrant decoder.
    // Its finalizer compares the lease, not an uninitialized promise binding.
    (async()=>{
      try{
        const response=await this.disassembleAt(start,{architecture:this.architecture,length:requested,signal:controller.signal,priority});
        if(generation!==this.generation||this.region!==region){this._metrics.staleResultsDiscarded++;return Object.freeze({stale:true,start,entries:Object.freeze([]),status:'stale',nextAddress:start});}
        if(controller.signal.aborted)throw abortError(controller.signal.reason);
        const page=this._buildPage({start,requested,response,generation,region});
        this._publish(key,page,{protect:entry.protect}); return page;
      }catch(error){
        if(generation!==this.generation||this.region!==region){this._metrics.staleResultsDiscarded++;return Object.freeze({stale:true,start,entries:Object.freeze([]),status:'stale',nextAddress:start});}
        if(isAbort(error))throw error;
        throw error;
      }finally{
        entry.settled=true;
        if(this.inflight.get(key)===entry)this.inflight.delete(key);
      }
    })().then(resolvePage, rejectPage);
    return this._waitShared(entry, consumer, signal);
  }

  _interest(entry, signal){
    const consumer={onAbort:null};
    entry.consumers.add(consumer);
    if(signal){
      consumer.onAbort=()=>this._leaveShared(entry, consumer, signal);
      signal.addEventListener?.('abort',consumer.onAbort,{once:true});
      if(signal.aborted)consumer.onAbort();
    }
    return consumer;
  }

  async _waitShared(entry, consumer, signal){
    try{
      return await this._join(entry.promise, signal);
    }finally{
      this._leaveShared(entry, consumer, signal);
    }
  }

  _leaveShared(entry, consumer, signal){
    if(!entry.consumers.delete(consumer))return;
    if(consumer.onAbort){
      signal?.removeEventListener?.('abort',consumer.onAbort);
      consumer.onAbort=null;
    }
    if(entry.settled||entry.consumers.size)return;
    if(!entry.controller.signal.aborted){
      entry.controller.abort(abortError(signal?.reason));
      this._metrics.cancelledRequests++;
    }
  }

  async _join(promise,signal){
    if(!signal)return promise;
    if(signal.aborted)throw abortError(signal.reason);
    let onAbort=null;
    try{
      return await Promise.race([
        promise,
        new Promise((_,reject)=>{
          onAbort=()=>reject(abortError(signal.reason));
          signal.addEventListener('abort',onAbort,{once:true});
          if(signal.aborted)onAbort();
        }),
      ]);
    }finally{
      if(onAbort)signal.removeEventListener?.('abort',onAbort);
    }
  }

  _buildPage({start,requested,response,generation,region}){
    const nominalEnd=start+BigInt(Math.min(this.pageBytes,requested));
    if(response?.supported===false)return{generation,start,requested,actualBytes:0,entries:Object.freeze([]),nextAddress:start,status:'unsupported',retainedBytes:0,lastUsed:++this._clock};
    const instructions=isUnmappedDecode(response) ? [] : (Array.isArray(response?.instructions)?response.instructions:[]);
    if(!instructions.length)return{generation,start,requested,actualBytes:Number(response?.bytesRead??response?.actualBytes??requested),entries:Object.freeze([]),nextAddress:start,status:'undecodable',retainedBytes:0,lastUsed:++this._clock};

    const limit=decodeEnd(start,requested,response);
    const entries=[]; let cursor=start;
    for(const instruction of instructions){
      const address=instructionAddress(instruction?.address,'variable-viewer-invalid-instruction-address');
      const length=instructionLength(instruction?.length??instruction?.size,'variable-viewer-invalid-instruction-length',1,X86_MAX_INSTRUCTION_BYTES);
      if(address!==cursor)throw new TypeError('variable-viewer-non-monotonic-decoder-output');
      const end=address+BigInt(length);
      if(address<start||address>=region.end||end>region.end)throw new RangeError('variable-viewer-decoder-output-outside-region');
      if(address>=limit)throw new RangeError('variable-viewer-decoder-output-outside-request');
      if(end>limit)throw new RangeError('variable-viewer-partial-final-instruction');
      if(address>=nominalEnd)break;
      entries.push(freezeEntry(instruction,address,length)); this._metrics.decodedInstructionCount++;
      cursor=end; if(cursor>=nominalEnd)break;
    }
    if(!entries.length)return{generation,start,requested,actualBytes:Number(response?.bytesRead??response?.actualBytes??requested),entries:Object.freeze([]),nextAddress:start,status:'undecodable',retainedBytes:0,lastUsed:++this._clock};
    const retainedBytes=entries.reduce((sum,entry)=>sum+entry.bytes.byteLength,0);
    const nextAddress=entries.at(-1).address+BigInt(entries.at(-1).length);
    return{generation,start,requested,actualBytes:Number(response?.bytesRead??response?.actualBytes??requested),entries:Object.freeze(entries),nextAddress,status:nextAddress>=region.end?'region-end':'ok',retainedBytes,lastUsed:++this._clock};
  }

  _publish(key,page,{protect=true}={}){
    this.pages.set(key,page);
    this.retainedInstructionCount+=page.entries.length;
    for(const entry of page.entries){
      const addressKey=entry.address.toString(16);
      let owners=this.knownOwners.get(addressKey);
      if(!owners){owners=new Map();this.knownOwners.set(addressKey,owners);}else if(owners.size)this._metrics.duplicateOwnerHits++;
      owners.set(key,entry);
      this.known.set(addressKey,entry);
    }
    if(protect){this.currentPageKey=key;if(page.entries.length>0)this.currentAddress=page.entries[0].address;}
    this._evict(); this.onPublish?.(page);
  }

  _evict(){
    while(this.pages.size>this.maxPages||this.retainedInstructionCount>this.maxInstructions){
      let victimKey=null,victim=null;
      for(const[key,page]of this.pages){if(key===this.currentPageKey)continue;if(!victim||page.lastUsed<victim.lastUsed){victimKey=key;victim=page;}}
      if(!victimKey)break;
      this.pages.delete(victimKey);
      this.retainedInstructionCount-=victim.entries.length;
      for(const entry of victim.entries){
        const addressKey=entry.address.toString(16);
        const owners=this.knownOwners.get(addressKey);
        owners?.delete(victimKey);
        if(!owners?.size){
          this.knownOwners.delete(addressKey);
          this.known.delete(addressKey);
        }else{
          this.known.set(addressKey,owners.values().next().value);
        }
        this._metrics.evictionInstructionCount++;
      }
      this._metrics.evictions++;
    }
  }

  async prefetchForward(page,{signal=null}={}){
    if(!page||this.maxPrefetchPages<=0||page.status!=='ok'||!this.region||page.generation!==this.generation)return Object.freeze([]);
    const generation=this.generation, region=this.region;
    const out=[]; let next=page.nextAddress;
    for(let i=0;i<this.maxPrefetchPages&&this.region===region&&this.generation===generation&&next<region.end;i++){
      const candidate=await this.ensurePage(next,{signal,priority:'prefetch',protect:false});
      if(this.region!==region||this.generation!==generation)break;
      out.push(candidate);
      if(!candidate.entries.length||candidate.nextAddress<=next)break; next=candidate.nextAddress;
    }
    return Object.freeze(out);
  }

  async navigate(address,{signal=null,trusted=false}={}){
    const target=toBigInt(address,'variable-viewer-invalid-address'); this._assertInRegion(target);
    if(signal?.aborted)throw abortError(signal.reason);
    const generation=this.generation, region=this.region;
    this.cancelExcept([target]);
    const exact=this.knownEntry(target);
    if(exact){
      const page=this._pageContaining(exact.address);
      if(page){page.lastUsed=++this._clock;this.currentPageKey=pageKey(this.generation,page.start);}
      this.currentAddress=exact.address;
      return Object.freeze({status:'exact',address:exact.address,entry:exact,page});
    }
    const containing=this.containingEntry(target);
    if(containing){
      const page=this._pageContaining(containing.address);
      if(page){page.lastUsed=++this._clock;this.currentPageKey=pageKey(this.generation,page.start);}
      this.currentAddress=containing.address;
      return Object.freeze({status:'inside-known',address:containing.address,entry:containing,page});
    }
    if(trusted||target===region.start){
      const page=await this.ensurePage(target,{signal,priority:'current',protect:true}),entry=page.entries[0]||null;
      if(signal?.aborted)throw abortError(signal.reason);
      if(this.generation!==generation||this.region!==region)throw abortError('region-changed');
      if(!entry||entry.address!==target)return Object.freeze({status:page.status==='undecodable'?'undecodable':'unknown',address:target,entry:null,page});
      this.currentAddress=target; void this.prefetchForward(page,{signal}).catch(()=>{});
      return Object.freeze({status:'decoded',address:target,entry,page});
    }
    const proven=await this.resynchronize(target,{signal});
    if(signal?.aborted)throw abortError(signal.reason);
    if(this.generation!==generation||this.region!==region)throw abortError('region-changed');
    if(proven.status!=='proven')return proven;
    const page=await this.ensurePage(proven.address,{signal,priority:'current',protect:true}),entry=page.entries[0]||null;
    if(signal?.aborted)throw abortError(signal.reason);
    if(this.generation!==generation||this.region!==region)throw abortError('region-changed');
    if(!entry||entry.address!==proven.address)return Object.freeze({status:'unknown',address:target,entry:null,page});
    this.currentAddress=proven.address; void this.prefetchForward(page,{signal}).catch(()=>{});
    return Object.freeze({status:target===proven.address?'decoded':'resynchronized',address:proven.address,requestedAddress:target,entry,page});
  }

  _pageContaining(address){
    const target=toBigInt(address,'variable-viewer-invalid-address');
    const owners=this.knownOwners.get(target.toString(16));
    if(owners&&owners.size){
      if(owners.size===1)return this.pages.get(owners.keys().next().value)||null;
      for(const[key,page]of this.pages)if(owners.has(key))return page;
    }
    const direct=this.pages.get(pageKey(this.generation,target));
    if(direct)return direct;
    return null;
  }

  async previousBoundary(targetAddress,{signal=null}={}){
    const target=toBigInt(targetAddress,'variable-viewer-invalid-address'); this._assertInRegion(target,{allowEnd:true});
    if(signal?.aborted)throw abortError(signal.reason);
    const rows=this.localRows(target),knownIndex=rows.findIndex((entry)=>entry.kind==='instruction'&&entry.address===target);
    if(knownIndex>0){
      for(let i=knownIndex-1;i>=0;i--)if(rows[i].kind==='instruction')return Object.freeze({status:'proven',address:rows[i].address,entry:rows[i],source:'known-page'});
    }
    return this.resynchronize(target,{signal,requirePredecessor:true});
  }

  async resynchronize(targetAddress,{signal=null,requirePredecessor=false}={}){
    const target=toBigInt(targetAddress,'variable-viewer-invalid-address'); this._assertInRegion(target,{allowEnd:true});
    if(signal?.aborted)throw abortError(signal.reason);
    const generation=this.generation, region=this.region;
    const lower=target-BigInt(Math.min(this.resyncBytes,Number(target-region.start)));
    const first=lower>region.start?lower:region.start;
    const candidates=[];
    for(let start=first;start<target;start++){
      if(signal?.aborted)throw abortError(signal.reason);
      if(generation!==this.generation||this.region!==region)throw abortError('region-changed');
      const toTarget=target-start;
      const remaining=region.end-start;
      const span=toTarget<remaining?toTarget:remaining;
      const length=Math.min(this.resyncBytes,Number(span>BigInt(this.resyncBytes)?BigInt(this.resyncBytes):span));
      if(length<=0)continue;
      this._metrics.decodeRequestCount++; this._metrics.requestedDecodeBytes+=length;
      // REG-RESYNC-ERROR (tests/phase5/viewer/viewer-variable.test.mjs):
      // probing 0x1004 with a failed candidate at 0x1001 cannot prove
      // 0x1000 uniquely. Only actual misses may eliminate candidates.
      try {
        const response = await this.disassembleAt(start, { architecture:this.architecture, length, signal, priority:'current' });
        if(signal?.aborted)throw abortError(signal.reason);
        if(generation!==this.generation||this.region!==region)throw abortError('region-changed');
        // REG-RESYNC-BOUNDS (tests/phase5/viewer/viewer-variable.test.mjs):
        // a supported decoder with no mapping is a miss, even with a reason.
        if (isUnmappedDecode(response)) continue;
        if (response?.error || response?.supported === false) throw new Error(response.error || 'Decoder unsupported');
        if (!Array.isArray(response?.instructions)) throw new TypeError('variable-viewer-invalid-decoder-output');
        const limit=decodeEnd(start,length,response);
        let cursor=start,predecessor=null;
        for(const instruction of response.instructions){
          const addr=instructionAddress(instruction?.address);
          const size=instructionLength(instruction?.length??instruction?.size);
          if(addr!==cursor)throw new TypeError('variable-viewer-non-monotonic-decoder-output');
          // REG-RESYNC-BOUNDS: two bytes claimed for the single byte at
          // 0x1001 must reject, never prove the other candidate at 0x1000.
          predecessor=freezeEntry(instruction,addr,size);
          cursor=addr+BigInt(size);
          if(cursor>limit)throw new RangeError('variable-viewer-partial-final-instruction');
        }
        if(cursor===target&&predecessor)candidates.push(predecessor);
      } catch (error) {
        if (isAbort(error) || error?.stale) throw error;
        if (error?.code === 'NO_INSTRUCTION' || error?.code === 'UNMAPPED_ADDRESS') continue;
        throw Object.assign(new Error(error?.message || String(error), { cause:error }), { decodeAddress:start });
      }
    }
    const unique=new Map(candidates.map((entry)=>[entry.address.toString(16),entry]));
    if(unique.size!==1)return Object.freeze({status:unique.size>1?'ambiguous':'unknown',address:target,candidates:Object.freeze(Array.from(unique.values()).map((entry)=>entry.address))});
    const predecessor=unique.values().next().value;
    if(requirePredecessor)return Object.freeze({status:'proven',address:predecessor.address,entry:predecessor,source:'bounded-resync'});
    return Object.freeze({status:'proven',address:target,predecessor,source:'bounded-resync'});
  }
}
