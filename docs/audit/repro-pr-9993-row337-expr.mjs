// PR #9993 B4 / 337: ordinary expression DISPLAY only.
// Run from a full checkout (historical objects required).
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const path='js/expr.js';
const levels=18;
function makeTree(m, reg='frame', count=levels, bits=64) {
  const leaf=m.regNode(reg,0);
  let root=leaf;
  for (let i=0;i<count;i++) root={ k:'bin', op:'add', bits, a:root, b:root };
  return {leaf,root};
}
function probe(m,isFixed){
  const {leaf,root}=makeTree(m);
  assert.equal(m.sizeOf(root),levels+1);
  const seen=new Set(), order=[];
  m.walk(root,n=>order.push(n),seen);
  assert.equal(seen.size,levels+1);
  assert.equal(order.length,levels+1);
  assert.equal(order[0],root);
  assert.equal(order.at(-1),leaf);
  assert.equal(m.same(root,makeTree(m).root),true);
  assert.equal(m.same(root,makeTree(m,'other').root),false);
  const memo=new Map();
  assert.equal(m.foldMagic(root,0,memo),root);
  if (memo.size) assert.equal(memo.size,levels+1);
  const sizes=[1,2,3,5,40,96].map(maxLen=>[maxLen,m.render(root,{maxLen}).length]);
  assert.deepEqual(sizes.slice(0,2),isFixed?[[1,1],[2,2]]:[[1,3],[2,3]]);
  assert.ok(sizes.slice(2).every(([n,v])=>v<=n));
  assert.equal(m.render(m.regNode('readable',0),{maxLen:64}),'readable');
  return sizes;
}
const base='fd178137927bd2c9af711222b66498cdf2de9d9e', src='72ed8f6a483ea0af28cc79394881652f5afe0bdc';
await withHistoricalModule(base,path,m=>{const {root}=makeTree(m,'frame',7);assert.equal(m.sizeOf(root),8);assert.equal(m.same(root,makeTree(m,'frame',7).root),true);console.log('base',blobOf(base,path));});
await withHistoricalModule(src,path,m=>console.log('B4 source',blobOf(src,path),probe(m,false)));
const live=await liveModule(path);
console.log('Current bounded display',probe(live,true));
// Width is significant. B4 did not yet retain that newer semantic guard.
assert.equal(live.same(makeTree(live,'frame',1,32).root,makeTree(live,'frame',1,64).root),false);
const uniq=new Set();
live.walk({k:'mem',base:live.regNode('b',0),index:live.constNode(8)},x=>uniq.add(x.k));
assert.deepEqual([...uniq],['mem','reg','const']);
