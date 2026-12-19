// Standalone bounded UI lifecycle replay; no browser or real service.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const bytes=readFileSync(new URL('../../js/ui/panels/investigation.js',import.meta.url));
if(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')!=='9c858bc5bf31c652a40ca2c15a6c99dc0da04f2a')throw Error('source blob mismatch');

async function verify(source) {
  const begin=source.indexOf("      const names = {");
  const end=source.indexOf("      const index = analysisStepIndex(phase);",begin);
  if(begin<0||end<0)throw Error("label markers missing");
  const label=Function("phase","pick",source.slice(begin,end)+"\nreturn nextLabel;");
  let count=0;
  const check=(ok,msg)=>{if(!ok)throw Error(msg);count++};
  for(const phase of ["strings","program","shapes","features","map","pinpoint","goals","notable","deep","done","unknown","constructor","toString","__proto__",null,undefined]){
    const expected=["strings","program","shapes","features","map","pinpoint","goals","notable","deep","done"].includes(phase);
    const output=label(phase,(_ja,en)=>en);
    check(typeof output==="string","label type");
    check((output!=="Analysing…")===expected,"own phase label");
  }
  const isAbortSource=source.split("\n").find(line=>line.startsWith("function isAbort(error)"));
  const callbacks=[...source.matchAll(/onContinue: async \(\) => \{\n        \/\/ #9993: a completed continuation must not reopen a stale\/closed sheet\.[\s\S]*?\n      \},/g)];
  if(callbacks.length!==2||!isAbortSource)throw Error("callback markers missing");
  for(const [index,match] of callbacks.entries()){
    const callback=match[0].slice("onContinue: ".length,-1);
    const factory=Function("app","goal","controller","sheet","isCurrentBinary","investigationServiceFor","toast","pick","showCandidates","showOverview",isAbortSource+"\nreturn "+callback+";");
    for(const mode of ["success","initialAbort","initialClosed","initialStale","abortDuring","closeDuring","staleDuring","abortError","abortCode","ordinaryError","errorAfterClose","errorAfterStale","errorAfterAbort","missingMethod"]){
      let calls=0,closed=0,shown=0,toasts=0,live=true;
      const app={},goal={},signal={aborted:mode==="initialAbort"},controller={signal};
      const sheet={root:{isConnected:mode!=="initialClosed"},destroy(){closed++;this.root.isConnected=false}};
      if(mode==="initialStale")live=false;
      const service=mode==="missingMethod"?{}:{async continueStrings(args){
        calls++;check(args.signal===signal,"signal identity");
        if(["abortDuring","errorAfterAbort"].includes(mode))signal.aborted=true;
        if(["closeDuring","errorAfterClose"].includes(mode))sheet.root.isConnected=false;
        if(["staleDuring","errorAfterStale"].includes(mode))live=false;
        if(mode==="abortError")throw Object.assign(Error("abort"),{name:"AbortError"});
        if(mode==="abortCode")throw Object.assign(Error("abort"),{code:"ABORT_ERR"});
        if(mode==="ordinaryError"||mode.startsWith("errorAfter"))throw Error("failure");
      }};
      const run=factory(app,goal,controller,sheet,()=>live,()=>service,()=>toasts++,(_ja,en)=>en,(a,g)=>{check(index===0&&a===app&&g===goal,"candidate callback");shown++},a=>{check(index===1&&a===app,"overview callback");shown++});
      await run();
      const ok=["success","missingMethod"].includes(mode);
      check(calls===(mode.startsWith("initial")||mode==="missingMethod"?0:1),"call count");
      check(closed===(ok?1:0),"close count");
      check(shown===(ok?1:0),"reopen count");
      check(toasts===(mode==="ordinaryError"?1:0),"toast count");
    }
  }
  return count;
}

const count=await verify(bytes.toString('utf8'));
if(count!==168)throw Error('assertion count mismatch');
console.log(count+' assertions passed');
