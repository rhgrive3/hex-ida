let sequence = 1;
function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(signal?.reason == null ? 'Binary diff cancelled' : String(signal.reason));
  error.name='AbortError'; error.code='ABORT_ERR'; return error;
}
function cloneOptions(options) {
  const matchBudget={...(options.matchBudget||{})}; delete matchBudget.signal;
  return {
    mode:options.mode||'fast',
    threshold:options.threshold,
    ambiguityWindow:options.ambiguityWindow,
    neighborhoodIterations:options.neighborhoodIterations,
    maxCandidates:options.maxCandidates,
    maxBucketScan:options.maxBucketScan,
    allowSimilar:options.allowSimilar,
    matchBudget,
  };
}
export function runDiffInWorker(before, after, options = {}) {
  const signal=options.signal??null;
  if(signal?.aborted)return Promise.reject(abortError(signal));
  const workerFactory=options.workerFactory||(()=>new Worker(new URL('./worker.js',import.meta.url),{type:'module'}));
  const id=sequence++;
  // A synchronous workerFactory failure is a normal promise rejection like
  // every other transport failure, not an out-of-band throw (#5436).
  let worker;
  try { worker = workerFactory(); }
  catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  return new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(fn,value)=>{if(settled)return;settled=true;try{signal?.removeEventListener?.('abort',onAbort);}catch(cleanupErr){console.warn?.('[diff-runtime] abort listener cleanup failed:',cleanupErr);}try{worker.terminate();}catch{}fn(value);};
    const onAbort=()=>finish(reject,abortError(signal));
    try{signal?.addEventListener('abort',onAbort,{once:true});}catch(error){finish(reject,error);return;}
    worker.onmessage=(event)=>{const msg=event.data||{};if(msg.id!==id)return;if(msg.ok)finish(resolve,msg.result);else{const error=new Error(msg.error?.message||'Binary diff worker failed');error.name=msg.error?.name||'Error';if(msg.error?.code)error.code=msg.error.code;finish(reject,error);}};
    worker.onerror=(event)=>finish(reject,event?.error||new Error(event?.message||'Binary diff worker failed'));
    worker.onmessageerror=(event)=>finish(reject,event?.error||new Error('Binary diff worker message failed'));
    if(signal?.aborted){onAbort();return;}
    try{worker.postMessage({t:'diff',id,before,after,options:cloneOptions(options)});}catch(error){finish(reject,error);}
  });
}
