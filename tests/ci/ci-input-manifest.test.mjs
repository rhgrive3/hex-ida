import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {manifest,parseTree} from '../../tools/ci/input-manifest.mjs';
test('same input at different commits; changed, dirty, untracked or symlink input rejected',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-ci-input-'));
 try{
  const git=(...a)=>execFileSync('git',a,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');git('config','user.email','ci@example.invalid');git('config','user.name','CI');
  fs.mkdirSync(path.join(root,'cpp'));fs.writeFileSync(path.join(root,'cpp','a.h'),'hello');
  fs.writeFileSync(path.join(root,'.gitignore'),'cpp/ignored.h\n');
  git('add','.');git('commit','-qm','first');
  const cfg=()=>({root,head:git('rev-parse','HEAD'),paths:['cpp'],external:[]});
  const first=await manifest(cfg());
  await assert.rejects(manifest({...cfg(),paths:['cpp','missing']}),/missing required input root/);
  assert.equal((await manifest({...cfg(),paths:['cpp','cpp/a.h']})).entries.length,1);
  fs.writeFileSync(path.join(root,'README'),'irrelevant');git('add','README');git('commit','-qm','other');
  assert.equal((await manifest(cfg())).inputDigest,first.inputDigest);
  fs.writeFileSync(path.join(root,'cpp','a.h'),'world');
  await assert.rejects(manifest(cfg()),/checkout mismatch/);
  git('add','cpp/a.h');git('commit','-qm','changed');
  assert.notEqual((await manifest(cfg())).inputDigest,first.inputDigest);
  fs.writeFileSync(path.join(root,'cpp','ignored.h'),'stale');
  await assert.rejects(manifest(cfg()),/untracked/);fs.rmSync(path.join(root,'cpp','ignored.h'));
  fs.symlinkSync('a.h',path.join(root,'cpp','alias'));git('add','cpp/alias');git('commit','-qm','symlink');
  await assert.rejects(manifest(cfg()),/symlink/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('invalid tree paths, truncated and duplicate tree rows',()=>{
 const row='100644 blob '+'a'.repeat(40)+'\t';
 for(const p of ['../a','a/../b','/absolute','a\\b','a//b'])assert.throws(()=>parseTree(Buffer.from(row+p+'\0')));
 assert.throws(()=>parseTree(Buffer.from(row+'a')));
 assert.throws(()=>parseTree(Buffer.from(row+'a\0'+row+'a\0')));
});
