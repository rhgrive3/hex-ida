// Standalone bounded audit replay, not a full browser or IndexedDB test.
// Run from repository root: node docs/audit/repro-pr-9993-round20.mjs
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
function source(path, expected) {
  const bytes=readFileSync(new URL('../../'+path, import.meta.url));
  const actual=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  if(actual!==expected)throw Error(path+' blob mismatch; use the recorded audit commit');
  return bytes.toString('utf8');
}

async function verify(cacheSource, listSource) {
  const A=Function(cacheSource.replace(/\bexport /g,"")+"\nreturn AnalysisCache;")();
  let cache=0, list=0;
  function check(value, section, label) {
    if (!value) throw Error(section+": "+label);
    if (section==="cache") cache++; else list++;
  }
  for (const val of [undefined,null,0,false,"abc",9n,Symbol("s"),()=>{},[],[1],{formatMetadata:{name:"sample"},bogus:42}]) {
    const x=new A({indexedDB:null});
    const result=await x.put("hash",val), got=await x.get("hash");
    const expected=val&&typeof val==="object"&&!Array.isArray(val)&&val.formatMetadata?{formatMetadata:val.formatMetadata}:{};
    check(JSON.stringify(result)===JSON.stringify(expected),"cache","put result");
    check(JSON.stringify(got)===JSON.stringify(expected),"cache","round trip");
    check(x.memory.size===1,"cache","record count");
  }
  for (const v of [1n,2n,{some:1n},(()=>{const o={};o.self=o;return o})(),null]) for (const changed of [false,true]) {
    const x=new A({indexedDB:{open(){throw Error("unexpected open")}},fallbackMode:"error"});
    const base={schemaVersion:0,analysisIdentity:x.analysisIdentity,binaryHash:"hash",canonicalArtifactId:null,updatedAt:v,data:null};
    const second={...base,updatedAt:changed?"replacement":v};
    let deleted=0, reads=0;
    x._db={transaction(_name,mode){const tx={objectStore(){return {
      get(){const q={result:reads++===0?base:second};Promise.resolve().then(()=>{q.onsuccess();if(mode==="readwrite")tx.oncomplete()});return q},
      delete(){deleted++}
    }}};return tx}};
    const got=await x.get("hash");
    for (const [label,value] of [["null",got===null],["reads",reads===2],["delete",deleted===(changed?0:1)],["no fallback",x.memory===null],["no backend failure",x._idbFailed===false]]) check(value,"cache",label);
  }
  function node() {
    return {style:{setProperty(){}},dataset:{},children:[],clientHeight:100,scrollTop:0,setAttribute(){},addEventListener(){},removeEventListener(){},append(...xs){this.children.push(...xs)},replaceChildren(frag){this.children=frag.children.slice()},contains(){return false}};
  }
  const document={activeElement:null,createDocumentFragment:node};
  const start=listSource.indexOf("function validLazySource(");
  if(start<0)throw Error("VirtualList source marker missing");
  const V=Function("h","document","isJa","ResizeObserver",listSource.slice(start).replace(/\bexport /g,"")+"\nreturn VirtualList;")(node,document,()=>false,undefined);
  for(const length of [0,1,100,100000]) for(const raw of [-4,0,2.8,Infinity,500]) for(const height of [90,101]) {
    const v=new V({items:{length,itemAt(i){return i}},rowHeight:50,overscan:raw,renderRow:node,ariaLabel:"test"});
    const expectedOver=Number.isFinite(raw)?Math.max(0,Math.min(100,Math.floor(raw))):6;
    check(v.overscan===expectedOver,"list","constructor overscan");
    v.root.clientHeight=height;
    const max=Math.max(0,Math.min(length*50,1000000)-height);
    for(const ratio of [0,0.12345,0.5,1]) {
      v.root.scrollTop=max*ratio;
      v.render();
      const virtual=length*50>1000000?ratio*Math.max(0,length-height/50):v.root.scrollTop/50;
      const firstVisible=length?Math.min(length-1,Math.floor(virtual)):0;
      const lastVisible=Math.min(length,Math.ceil(virtual+height/50));
      check(v.first===Math.max(0,firstVisible-expectedOver),"list","first row");
      check(v.last>=lastVisible,"list","viewport coverage");
      check(v.last<=length&&v.first>=0,"list","bounds");
      check(v.window.children.length===v.last-v.first,"list","DOM rows");
      check(v.last-v.first<=Math.ceil(height/50)+1+2*expectedOver,"list","bounded rows");
      const translated=Number(v.window.style.transform.match(/translateY\(([-\d.]+)px\)/)[1]);
      const expectedY=length*50>1000000?Math.round(v.root.scrollTop-(virtual-v.first)*50):v.first*50;
      check(Math.abs(translated-expectedY)<=1,"list","translation");
    }
    v.overscan=NaN;v.root.scrollTop=0;v.render();
    check(v.first===0&&v.last===Math.min(length,Math.max(1,Math.ceil(height/50))),"list","runtime nonfinite overscan");
    v.dispose();
  }
  return {cache,list};
}

const result=await verify(source('js/cache/analysis-cache.js','4ef7f12258c3009c85c20e5449e8c5ffb9d4e581'),source('js/ui/primitives.js','e663ace27a54cb7f037c8bf2110f169275348cda'));
if(result.cache!==83||result.list!==1040)throw Error('unexpected assertion count');
console.log(JSON.stringify(result));
