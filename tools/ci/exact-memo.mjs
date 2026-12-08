// Process-local experimental cache; never a substitute for protected CI evidence.
// Exact input strings, one fixed evaluator, no persistence, no failed promises.
export function createExactMemo(evaluate,{maxEntries=8192,maxBytes=64*1024*1024}={}){
  if(typeof evaluate!=='function'||!Number.isSafeInteger(maxEntries)||maxEntries<0||
     !Number.isSafeInteger(maxBytes)||maxBytes<0)throw Error('invalid memo limits');
  const entries=new Map();let bytes=0,hits=0,misses=0;
  function run(input){
    if(typeof input!=='string')throw Error('invalid memo input');
    if(entries.has(input)){hits++;return entries.get(input);}
    misses++;
    const promise=Promise.resolve().then(()=>evaluate(input));
    const size=Buffer.byteLength(input,'utf8');
    if(entries.size<maxEntries&&bytes+size<=maxBytes){
      entries.set(input,promise);bytes+=size;
      promise.catch(()=>{if(entries.get(input)===promise){entries.delete(input);bytes-=size;}});
    }
    return promise;
  }
  return {run,stats:()=>({hits,misses,entries:entries.size,bytes})};
}
