// Bounded Node quota replay; extracts exact production methods and verifies both hashes.
import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';import assert from 'node:assert/strict';
const hash=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const raw=readFileSync(new URL('../../js/cache/delta-session.js',import.meta.url));assert.equal(hash(raw),'7b4362b8ef621e15f172935bddb9e84a217725d0');
const source=raw.toString('utf8');
const subject=source.split('\n').filter(l=>/^const LS_/.test(l)).join('\n')+'\n'+source.slice(source.indexOf('function byteLengthUtf8('),source.indexOf('function normalizeStringMap('))+'class QuotaSubject {\n'+source.slice(source.indexOf('  _lsKey(deltaKey) {'),source.indexOf('  async _saveIndexedDB('))+'}\n';
assert.equal(hash(Buffer.from(subject)),'9258b9d0c8e1a12e18199b9f1a493c10b394c423');
const checks="function checkQuota(storage, native=false) {\n  let count=0;const checks=[];\n  function ok(x,label){if(!x)throw Error(label);count++;checks.push(label)}\n  const snapshot=()=>JSON.stringify(Array.from({length:storage.length},(_,i)=>storage.key(i)).sort().map(k=>[k,storage.getItem(k)]));\n  const subject=Object.assign(new QuotaSubject(),{localStorage:storage,maxRecents:25,maxTotalBytes:100,lastError:null});\n  function put(k,v,t){return subject._saveLocalStorage(k,{},v,byteLengthUtf8(v),{deltaKey:k,lastOpenedAt:t})}\n  storage.clear();storage.setItem('unrelated','keep');ok(put('a','日本語',1),'seed a');ok(put('b','xyz',2),'seed b');ok(subject._measureLsUsage().totalBytes===12,'native utf8 bytes');\n  const before=snapshot();subject.maxTotalBytes=12;\n  for(const k of ['new','b']){ok(!put(k,'x'.repeat(13),3),'oversize '+k);ok(subject.lastError.code==='TOTAL_QUOTA_EXCEEDED','error '+k);ok(snapshot()===before,'no mutation '+k)}\n  ok(put('b','xyz',3),'equal replacement');ok(storage.getItem('hex.delta.v1.a')==='日本語','other retained');ok(subject._measureLsUsage().totalBytes===12,'cap equality');\n  ok(put('c','abcde',4),'aggregate pressure');ok(storage.getItem('hex.delta.v1.a')===null,'LRU removed');ok(storage.getItem('hex.delta.v1.b')==='xyz','newer survives');ok(subject._readLsRecents().map(r=>r.deltaKey).join(',')==='c,b','recents coherent');ok(storage.getItem('unrelated')==='keep','unrelated retained');\n  if(native){storage.clear();subject.maxTotalBytes=64*1024*1024;ok(put('old','seed',1),'native seed');let probe='a'.repeat(6*1024*1024);let quota=false;try{storage.setItem('probe',probe)}catch(e){quota=e.name==='QuotaExceededError'}ok(quota,'native quota triggered');ok(!put('too_big',probe,2),'native oversized failure');ok(subject.lastError.code==='QuotaExceededError','native error');ok(storage.getItem('hex.delta.v1.old')===null,'quota victim evicted');ok(storage.getItem('hex.delta.v1.too_big')===null,'no failed entry');ok(subject._readLsRecents().length===0,'quota recents cleaned');}\n  storage.clear();return {count,checks};\n}\n";
// Emit only for use in a fresh, disposable browser profile on an empty loopback HTTP origin.
if (process.argv[2] === '--browser-script') {
  console.log(`(() => {
    if (location.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(location.hostname) || localStorage.length) throw Error('Use a fresh empty loopback HTTP origin');
    function recordFallback() {}
    ${subject}
    ${checks}
    return JSON.stringify([navigator.userAgent, checkQuota(localStorage, true)]);
  })()`);
  process.exitCode = 0;
} else {
const run=Function('function recordFallback(){}\n'+subject+'\n'+checks+'\nreturn checkQuota;')();
const m=new Map();const storage={get length(){return m.size},key(i){return [...m.keys()][i]??null},getItem(k){return m.get(k)??null},setItem(k,v){m.set(String(k),String(v))},removeItem(k){m.delete(k)},clear(){m.clear()}};
const result=run(storage);assert.equal(result.count,17);console.log(process.version,JSON.stringify(result));
}
