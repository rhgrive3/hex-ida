// Diagnostic-only: build the unstructured CFG oracle in a detached worktree
// and compare the exact changed functions. No canonical quality receipt.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {compileNativeRunner,runNativeCorpus,checkClangSyntaxC} from './measure.mjs';
import {pathToFileURL} from 'node:url';

// Preserve original corpus IDs before filtering; a filtered array's index
// is not the original function's identity (#10024).
export function selectChangedFunctions(functions,a,b){
  return functions.map((fn,i)=>({...fn,idx:fn.idx??i})).filter(fn=>{
    const id=fn.idx,x=a.get(id),y=b.get(id);
    if(!x||!y)throw Error('corpus evidence ID mismatch');
    return x.status!==y.status||x.tier!==y.tier||x.textSha256!==y.textSha256||JSON.stringify(x.clang)!==JSON.stringify(y.clang);
  });
}

function main(){
const [worktree,reportDir,corpusPath]=process.argv.slice(2);
if(!worktree||!reportDir||!corpusPath)throw Error('reference worktree, report directory and corpus required');
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const base=read(path.join(reportDir,'baseline/decompiler-quality-report.json'));
const head=read(path.join(reportDir,'decompiler-quality-report.json'));
const wtHead=execFileSync('git',['-C',worktree,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
if(wtHead!==base.commitSha)throw Error(`reference worktree HEAD ${wtHead} does not match baseline commitSha ${base.commitSha}`);
const corpusRaw=fs.readFileSync(corpusPath);
if(sha(corpusRaw)!==head.corpusSha256||head.corpusSha256!==base.corpusSha256)throw Error('corpus mismatch');
const corpus=JSON.parse(corpusRaw);
const old=read(path.join(reportDir,'baseline/function-output.json'));
const cur=read(path.join(reportDir,'function-output.json'));
function validate(report,outputs){
  if(!Array.isArray(report.functionEvidence)||report.functionEvidence.length!==report.totalFunctions)throw Error('incomplete evidence');
  const rows=new Map(report.functionEvidence.map(x=>[x.idx,x]));
  if(rows.size!==report.totalFunctions||report.totalFunctions!==corpus.functions.length)throw Error('duplicate/missing evidence');
  for(const [id,row] of rows){
    if((row.status===0)!==Object.hasOwn(outputs,id))throw Error('output identity mismatch '+id);
    if(row.status===0&&sha(outputs[id])!==row.textSha256)throw Error('output hash mismatch '+id);
  }
  if(Object.keys(outputs).some(id=>!rows.has(Number(id))))throw Error('unknown output ID');
  return rows;
}
const a=validate(base,old),b=validate(head,cur);
if([...a.keys()].some(k=>!b.has(k)))throw Error('baseline/head function ID mismatch');
const selected=selectChangedFunctions(corpus.functions,a,b);
if(!selected.length)throw Error('no changed successful functions');
const source=path.join(worktree,'cpp/src/decompiler/ir/ir_structurer.cpp');
fs.copyFileSync(new URL('./reference-cfg-structurer.cpp',import.meta.url),source);
const bin=path.join(worktree,'reference-native-runner');
compileNativeRunner({repoRoot:worktree,outBin:bin,cxx:process.env.CXX||'clang++-18'});
const records=runNativeCorpus({corpus:{functions:selected},nativeBin:bin});
const results={};
for(const fn of selected){
  const id=fn.idx;
  const rec=records.get(id);
  if(!rec)throw Error('missing reference function '+id);
  results[id]={status:rec.status,tier:rec.tier,text:rec.text,sha256:sha(rec.text),
    clang:rec.status===0?checkClangSyntaxC(rec.text,{clangBin:process.env.HEX_QUALITY_CLANG||'clang-18'}):null};
}
fs.writeFileSync(path.join(reportDir,'source-cfg-reference.json'),JSON.stringify({
  schema:'hex-source-cfg-reference-v1',commitSha:head.commitSha,referenceCommitSha:base.commitSha,corpusSha256:head.corpusSha256,
  referenceSourceSha256:sha(fs.readFileSync(source)),functions:results
})+'\n');
console.log('Independent CFG reference generated for '+selected.length+' changed functions');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)main();
