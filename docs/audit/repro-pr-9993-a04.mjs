// Replay against production modules from the repository root. A historical module
// can be passed as argv[3] when placed alongside the current JS dependencies.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const row = Number(process.argv[2]);
const use = path => import(pathToFileURL(resolve(path)).href);
const target = path => use(process.argv[3] ?? 'js/analysis/' + path + '.js');
let checks = 0;
const eq = (actual, expected, hint) => { ++checks; assert.deepEqual(actual, expected, hint); };
const region = (kind, widthBits, id, offset = 0n) => ({
  kind, widthBits, id, origin: { instructionIds: ['a'] }, functionId: 'f',
  rootEntityId: 'r', binaryId: 'b', offset, address: offset,
  ...(['tls','io','physical-space'].includes(kind)
    ? {addressSpace: 'tls', rootIdentity: { symbol: 'x' }} : {}),
});

if (row === 101) {
  const {a1RegionAlias} = await target('alias/a1-region-alias');
  for (const kind of ['global-absolute','rooted-offset','stack-fixed']) {
    for (const width of [1, 7, 8, 9, 15, 16, 17, 64]) {
      for (const other of [1, 7, 8, 9, 15, 16, 17, 64]) {
        const result = a1RegionAlias(region(kind,width,'a'), region(kind,other,'b'));
        eq(result.relation, width === other ? 'must' : 'may');
        eq(result.reasonCodes.includes('identical-root-and-exact-offset'), width === other);
      }
    }
  }
} else if (row === 102 || row === 103) {
  const {aliasMemoryRegions:alias} = await target('alias/legacy-safety-floor');
  const limit = 1n << 64n;
  const global = (offset, width) => region('global-absolute', width, 'g', offset);
  for (const size of [1, 2, 4, 8, 16]) {
    const end = limit - BigInt(size);
    const valid = global(end, size*8);
    eq(alias(valid, valid), 'must');
    eq(alias(valid, global(0n, 1)), 'no');
    for (const start of [-1n, end+1n, limit, limit+1n]) {
      const bad = global(start, size*8);
      eq(alias(bad, bad), 'may');
      eq(alias(bad, global(0n, 1)), 'may');
      eq(alias(global(0n, 1), bad), 'may');
    }
  }
  if (row === 103) {
    for (const kind of ['global-absolute','rooted-offset','stack-fixed','io','tls','physical-space']) {
      for (const width of [1, 7, 8, 9, 15, 16, 17, 64]) {
        for (const other of [1, 7, 8, 9, 15, 16, 17, 64]) {
          eq(alias(region(kind,width,'a'), region(kind,other,'b')),width===other?'must':'may');
        }
        for (const bad of [0, 1.5, '8', [8], NaN, true]) {
          eq(['unknown','may'].includes(alias(region(kind,width,'a'),region(kind,bad,'b'))), true);
        }
      }
    }
  }
} else if (row === 104) {
  const {canonicalMemoryPointerRegionEvidence, classifySemanticMemoryRegion} = await target('alias/regions-v2-core');
  const {createSemanticIrFunction} = await use('js/semantics/ir/index.js');
  const {createSemanticCfg} = await use('js/semantics/cfg/index.js');
  const {buildSemanticSsa} = await use('js/semantics/ssa/index.js');
  const {buildMemorySsa, MEMORY_SSA_BUILD_VERSION} = await use('js/semantics/memoryssa/index.js');
  const {stableDigest} = await use('js/core/identity/index.js');

  function evidence(root, displacement) {
    const functionId = 'reload', blockId = 'entry', binaryId = 'bin', snapshotId = 's1';
    const origin = id => ({instructionIds:[id]});
    const values = [], nodes = [];
    const node = (kind,id,inputs,output,attrs={}) => {
      nodes.push({id,kind,blockId,inputs,outputs:output?[output]:[],origin:origin(id),...attrs});
      if (!output) return;
      const constant = attrs.attributes?.constant;
      values.push({id: output,kind:'definition',definitionNodeId:id,origin:origin(output),
        machineType:constant?{kind:'bitvector',widthBits:64}:{kind:'address',widthBits:64,addressSpace:'memory'},
        ...(constant?{metadata:{constant:{kind:'bitvector',...constant}}}:{})});
    };
    const variable = key => ({variable:{key:'state:'+key,kind:'physical-state',scope:'function'}});
    const mem = addressValueId => ({memory:{addressSpace:'memory',addressValueId,widthBits:64,endian:'little',volatility:false,atomic:false}});
    node('state-read','n0',[],'sp',variable('sp'));
    for (const [id,x] of [['zero',0n],['p',root],['q',displacement]]) {
      node('const','n_'+id,[],id,{attributes:{constant:{value:String(BigInt.asUintN(64,x)),widthBits:64}}});
    }
    node('binary','n1',['sp','zero'],'slot',{operator:'add'});
    node('binary','n2',['sp','p'],'ptr',{operator:'add'});
    node('store','n3',['slot','ptr'],null,mem('slot'));
    node('load','n4',['slot'],'loaded',mem('slot'));
    node('state-write','n5',['loaded'],null,variable('r0'));
    node('state-read','n6',[],'r',variable('r0'));
    node('binary','n7',['r','q'],'addr',{operator:'add'});
    node('store','n8',['addr','loaded'],null,mem('addr'));
    const ir = createSemanticIrFunction({functionId,entryBlockId:blockId,blocks:[{
      id:blockId,nodeIds:nodes.map(n=>n.id),origin:origin(blockId)}],values,nodes,completeness:'complete',origin:origin(functionId)});
    const cfg = createSemanticCfg({functionId,entryBlockId:blockId,blocks:[{id:blockId,successors:[]}]});
    const ssa = buildSemanticSsa(ir,cfg,{snapshotId});
    const semanticIrDigest = stableDigest(ir), scalarSsaDigest = stableDigest(ssa);
    const identity = {binaryId,sliceId:'sl',functionId,snapshotId,
      semanticIrId:'ir-'+semanticIrDigest,semanticIrContractVersion:ir.contractVersion,semanticIrDigest,
      scalarSsaId:'ssa-'+scalarSsaDigest,scalarSsaBuildVersion:'1.0.0',scalarSsaDigest,
      memorySsaId:'m',memorySsaBuildVersion:MEMORY_SSA_BUILD_VERSION,analyzerVersion:'audit'};
    const canonicalMemorySsa = buildMemorySsa(ir,cfg,{
      resolveRegion: (_,ctx) => classifySemanticMemoryRegion(ir,ctx.node,{binaryId,ssa}),
      // The slot store/reload use the same input address; only this chain is queried.
      queryAlias: () => ({relation:'must',reasonCodes:[],evidenceIds:[]}),
      identity,snapshotId,canonicalIrIdentity:{functionId,semanticIrId:identity.semanticIrId,semanticIrContractVersion:ir.contractVersion,semanticIrDigest}});
    return canonicalMemoryPointerRegionEvidence(ir,ir.nodes.find(n=>n.id==='n8'),{binaryId,ssa,canonicalMemorySsa});
  }
  const h = 1n<<63n;
  for (const [a,b] of [[32n,5n],[1n,-2n],[h-2n,1n],[-h+1n,-1n],[h-1n,1n],[-h,-1n]]) {
    const e = evidence(a,b);
    if (a+b < -h || a+b >= h) eq(e,null);
    else {
      eq(e?.kind,'rooted-offset');
      eq(e.offset,String(a+b));
      eq(e.metadata.canonicalAddressIncludesOperationDisplacement,true);
    }
  }
} else if (row === 105) {
  const {classifyInsn:c,INSN_CLASS:K} = await target('arm64-insn-bits');
  const samples = {
    CRYPTO_SYS:[0xd4000001,0xd4000021,0xd41fffe1],
    LOAD:[0xf8bfc020,0x38bfc020,0xf8200420,0xf8a00420,0xd9400020,0x19400020,0x4c407020,0x0d400020],
    STORE:[0xd9000020,0x19000020,0x4c007020,0x0d000020],
    ARITH:[0x9a020020,0x1a020020,0xba020020,0xda020020,0xfa020020],
    BITWISE:[0x93c20c20,0x13820c20],
    OTHER:[0x93820c20,0x13c20c20,0xd4000002,0xd503201f],
  };
  for (const [name,words] of Object.entries(samples)) {
    for (const w of words) { eq(c(w),K[name],w.toString(16)); eq(c(w|0),K[name]); }
  }
} else if (row === 113) {
  const sent = [];
  let drop = false;
  globalThis.self = {postMessage(response) {
    if (drop) { drop = false; throw new DOMException('not cloneable','DataCloneError'); }
    sent.push(structuredClone(response));
  }};
  await target('pinpoint-worker');
  for (const id of [0, 'request', 8]) {
    sent.length = 0;
    drop = true;
    await self.onmessage({data:{id,rows:[{mn:'ret',word:0xd65f03c0}]}});
    eq(sent,[{id,ok:false,error:'not cloneable'}]);
    sent.length = 0;
    await self.onmessage({data:{id,rows:[{mn:'ret',word:0xd65f03c0}]}});
    eq(sent.length,1); eq(sent[0].id,id); eq(sent[0].ok,true);
  }
  // An uncloneable id cannot occur in a genuine inbound message; ensure that
  // even a direct dispatch with such an id never leaks a clone rejection.
  sent.length = 0;
  await self.onmessage({data:{id:()=>0,rows:null}});
  eq(sent.length<=1,true);
  if (sent.length) {eq(sent[0].id,undefined); eq(sent[0].ok,false);}
} else throw Error('unknown audit row');
console.log('A'+row+': checks='+checks);
