// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

// The request contains the shared work counters, one anchor and caller,
// visited caller offsets and up to 64 deduplicated five-word witnesses.
// ProgramIndex callbacks only run between scratch leases.
const HEADER = 360;
const INVALID = 0xffffffff;

/**
 * @param {{codeBytes?:Uint8Array,textLo?:bigint,program?:any,anchors?:any[],signal?:AbortSignal}} [input]
 */
export function traceThresholdSourcesWasm({codeBytes,textLo,program,anchors,signal} = {}) {
  if (!(codeBytes instanceof Uint8Array) || codeBytes.length>32*1024*1024 ||
      typeof textLo!=='bigint' || textLo<0n || textLo%4n ||
      typeof program?.functionRange!=='function' || typeof program?.callersOf!=='function' ||
      !Array.isArray(anchors)) return [];
  const end = textLo+BigInt(codeBytes.length);
  const offset = addr => typeof addr==='bigint' && addr>=textLo && addr<=end ? Number(addr-textLo) : INVALID;
  const va = off => textLo+BigInt(off);
  const view = new DataView(codeBytes.buffer,codeBytes.byteOffset,codeBytes.length);
  const header = new Uint32Array(HEADER);
  header.set([codeBytes.length,32768,131072]);
  function range(off) {
    if (off>=codeBytes.length || off%4) return null;
    return program.functionRange(va(off));
  }
  function submit(stage, n=0, targets=null) {
    const bytes = HEADER*4+n*80;
    const body = codeBytes.subarray(header[9],header[9]+4*n);
    return requireAutoBatch('auto_threshold_sources','hex_auto_threshold_sources',bytes,(run,buffer,ptr) => {
      const block = new Uint32Array(buffer,ptr,bytes/4);
      block.set(header);
      if (n) {
        new Uint8Array(buffer,ptr+HEADER*4,n*4).set(body);
        if (stage===3) block.set(targets,HEADER+n);
      }
      const result = run(ptr,bytes,stage,n);
      if (result<0 || (stage===1 && result>4096) || block[3]>64) return null;
      header.set(block.subarray(0,HEADER));
      if (stage===2) targets.set(block.subarray(HEADER+n,HEADER+2*n));
      return result;
    });
  }
  const done = () => signal?.aborted || !header[1] || !header[2] || header[3]===64;
  for (const anchor of anchors.slice(0,32)) {
    if (!anchor || !Number.isInteger(anchor.keyArg) || anchor.keyArg<0 || anchor.keyArg>7) continue;
    const address=offset(anchor.addr), owner=range(address);
    header.set([address,offset(anchor.site),anchor.keyArg,anchor.keyBits===32?32:64,
      INVALID,offset(owner?.start),offset(owner?.end)],5);
    if (!submit(0)) continue;
    if (done()) break;
    const edges = program.callersOf(anchor.addr,{include:['direct','tail'],limit:24});
    if (!Array.isArray(edges)) continue;
    for (const edge of edges.slice(0,24)) {
      if (done()) break;
      const caller=offset(edge?.addr ?? edge?.from), fn=range(caller), site=offset(edge?.site);
      const word = site+4<=codeBytes.length ? view.getUint32(site,true) : 0;
      header.set([caller,offset(fn?.start),offset(fn?.end),site,word,offset(edge?.from),+(edge?.from!=null)],9);
      const n=submit(1);
      if (!n) continue;
      const targets=new Uint32Array(2*n);
      submit(2,n,targets);
      for (let i=0;i<n;++i) {
        if (targets[i]===INVALID) continue;
        const target=range(targets[i]);
        targets[i]=offset(target?.start);
        targets[n+i]=offset(target?.end);
      }
      if (signal?.aborted) break;
      submit(3,n,targets);
    }
  }
  return Array.from({length:header[3]},(_,i) => {
    const pos=40+5*i;
    return {addr:va(header[pos]),site:va(header[pos+1]),consumer:va(header[pos+2]),
      consumerSite:va(header[pos+3]),keyArg:header[pos+4]};
  });
}
