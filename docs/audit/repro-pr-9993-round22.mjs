// Historical manual replay, deliberately not a canonical CI test: the hash pins the audited source snapshot, not future production revisions.
// Its failed-pop callback count did not establish route/URL/history coherence; superseded for that case by repro-pr-9993-round23.py (real Chromium rollback/retry assertions).
// Standalone bounded router regression replay; synthetic browser history.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const bytes=readFileSync(new URL('../../js/ui/router.js',import.meta.url));
if(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')!=='1b477d7b6cb6271fb2b2506442455de79fa60183')throw Error('source blob mismatch');

function verify(source) {
  let checks=0;
  const eq=(a,b,label)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error(label+": "+JSON.stringify(a)+" != "+JSON.stringify(b));checks++};
  const loc={hash:"#/investigate",href:"https://example.invalid/#/investigate"};
  const window={location:loc,addEventListener(){},removeEventListener(){}};
  const history={state:null,pushes:0,replaces:0,replaceState(state,_unused,url){this.state=state;this.replaces++;loc.href=url;loc.hash=url.slice(url.indexOf("#"))},pushState(state,_unused,url){this.state=state;this.pushes++;loc.href=url;loc.hash=url.slice(url.indexOf("#"))},back(){},forward(){}};
  class AbortController {constructor(){this.signal={aborted:false}}abort(){this.signal.aborted=true}}
  class URLSearchParams {constructor(s){this.s=s}}
  const api=Function("window","history","recordFallback","AbortController","URLSearchParams","requestAnimationFrame",source.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn {ProductRouter,matchRoute};")(window,history,()=>{},AbortController,URLSearchParams,()=>{});
  const routes=[{pattern:"/investigate"},{pattern:"/page/:id?"}];
  for(const [path,want] of [["/page",{}],["/page/abc",{id:"abc"}],["/page/a%20b",{id:"a b"}],["/page/%ZZ",null]]) {
    const hit=api.matchRoute(routes,path);
    eq(hit?hit.params:null,want,"route match");
    if(path==="/page")eq(Object.hasOwn(hit.params,"id"),true,"optional parameter");
  }
  const router=new api.ProductRouter(routes);
  for(const depth of [0,2,100,1000000000,Number.MAX_SAFE_INTEGER-10]) {
    router.depth=depth;router.maxDepth=depth+5;
    router._stack=new Map([[depth+5,{path:"f5",label:null}],[depth,{path:"cur"}],[depth+1,{path:"f1",label:"Forward"}],[-1,{path:"bad"}],[depth+6,{path:"bad"}]]);
    if(depth>0)router._stack.set(depth-1,{path:"b1",label:"Back"});
    if(depth>1)router._stack.set(0,{path:"b0",label:null});
    const result=router.historyEntries();
    const back=[];if(depth>0)back.push({delta:-1,path:"b1",label:"Back"});if(depth>1)back.push({delta:-depth,path:"b0",label:"b0"});
    eq(result.back,back,"back order");
    eq(result.forward,[{delta:1,path:"f1",label:"Forward"},{delta:5,path:"f5",label:"f5"}],"forward order");
  }
  let calls=0,fail=false;
  const rr=new api.ProductRouter(routes,{onRoute(){calls++;if(fail)throw Error("fixture");return null}});
  history.state=null;loc.hash="#/investigate";loc.href="https://example.invalid/#/investigate";
  rr.start();eq(calls,1,"start");
  rr.stop();const pushes=history.pushes;
  eq(rr.navigate("/page/first"),false,"stopped navigate");eq(history.pushes,pushes,"no stopped push");eq(calls,1,"no stopped render");
  rr.start();eq(calls,2,"restart");eq(rr.navigate("/page/first"),true,"restart navigate");eq(calls,3,"restart render");
  for(const mode of ["success","failed","differentKey","differentPath"]) {
    loc.hash="#/page/"+mode;loc.href="https://example.invalid/"+loc.hash;
    history.state={hexUi:true,key:100,depth:2};fail=mode!=="success";
    const before=calls;rr.onPop();eq(calls,before+1,"pop render");
    if(mode==="differentKey")history.state={...history.state,key:101};
    if(mode==="differentPath"){loc.hash="#/page/another";loc.href="https://example.invalid/"+loc.hash;}
    fail=false;rr.onHash();
    eq(calls,before+(mode==="success"||mode==="failed"?1:2),"hash duplicate handling "+mode);
    eq(rr._lastPopPath,null,"pop marker consumed");
  }
  return checks;
}

const n=verify(bytes.toString('utf8'));if(n!==34)throw Error('assertion count mismatch');console.log(n+' assertions passed');
