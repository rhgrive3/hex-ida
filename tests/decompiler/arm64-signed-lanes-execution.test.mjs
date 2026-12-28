import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {closeFunctionOutput} from '../../js/decompiler/c-output-closure.js';
import {decompileSemantic} from '../../js/decompiler/semantic-core.js';
import {resolveABIPlugin,semanticAbiAdapter} from '../../js/targets/abi/index.js';
import {architectureCompatibilityHints} from '../../js/targets/architecture/legacy-compatibility.js';
import {analyzeDecodedSemanticFunction} from '../../js/analysis/semantic-function.js';
import {projectSemanticIrV2ToLegacyV1} from '../../js/semantics/compat/semantic-ir-v2-to-v1.js';
import {decompileEntry,modelFromAssembly} from '../../tools/validation/phase8/decompile-corpus.mjs';

// CC names an executable, not shell syntax. A broken explicit override must not be masked.
const cc = (process.env.CC ? [process.env.CC] : ['cc', 'gcc', 'clang'])
  .find(bin => spawnSync(bin, ['--version'], {timeout: 2000}).status === 0);
const vectors = [0n, 1n, -1n, 0x80000000800000808000800080808080n,
  0x7fffffff8000000180017fff0180ff7fn, 0x010203041122334499aabbccdeadbeefn];
function render(name, assembly, phase8Optimize) {
  const { result, failure }=decompileEntry({id:name, architectureId:'arm64', representation:'assembly',
    optimization:'O1',function:name,assembly},{phase8Optimize});
  assert.ok(result,failure);
  closeFunctionOutput(result);
  return result.pseudocode;
}
for (const phase8Optimize of [false,true]) test('lane NEG/SMOV computed from actual indexed source, optimize='+phase8Optimize,()=>{
  const functions=[], checks=[];
  for (const laneBits of [8,16,32]) for (const vectorBits of [64,128]) {
    const element={8:'b',16:'h',32:'s'}[laneBits], n=vectorBits/laneBits, arr=n+element;
    // Include an upper-half high lane and the boundary that would be lost by
    // a uint64_t helper or borrow leaking from a neighbouring lane.
    for (const index of new Set([0,n-1])) for (const to32 of (laneBits===32 ? [false] : [false,true])) {
      const name='lane_'+laneBits+'_'+vectorBits+'_'+index+'_'+Number(to32);
      const asm='ldr q0, [x0]\nneg v0.'+arr+', v0.'+arr+'\nsmov '+(to32?'w0':'x0')+', v0.'+element+'['+index+']\nret';
      const source=render(name,asm,phase8Optimize);
      assert.doesNotMatch(source,/\b(?:local|var)_\d+\b/);
      assert.doesNotMatch(source,/\bmemory_unknown\b/);
      assert.match(source, new RegExp('__hex_lane_'+laneBits+'_'+index+'\\('));
      functions.push(source);
      for(const seed of vectors) {
        const value=BigInt.asUintN(128,seed), lane=BigInt.asUintN(laneBits,value>>BigInt(index*laneBits));
        const want=BigInt.asUintN(to32?32:64,BigInt.asIntN(laneBits,-lane));
        const u64=v=>'0x'+BigInt.asUintN(64,v).toString(16)+'ULL';
        checks.push('{ unsigned __int128 vector = (((unsigned __int128)'+u64(value>>64n)+') << 64) | '+u64(value)+';'
          +' if (('+(to32?'uint32_t':'uint64_t')+')'+name+'((uintptr_t)&vector) != '+u64(want)+') return 1; }');
      }
    }
  }
  // A W result is zero-extended before any subsequent X use. Merely comparing
  // the low 32 bits of a returned W hides an incorrect C signed promotion.
  for (const [reg, element, lane, instr] of [
    ['w0','b',11,'smov'],['w0','h',5,'smov'],['x0','s',3,'smov'],
    ['w0','b',11,'umov'],['w0','h',5,'umov'],['w0','s',3,'umov'],
    ['w0','s',3,'mov'],['x0','d',1,'umov'],['x0','d',1,'mov'],
  ]) for (const follow of ['x','wadd','wlsr']){
    const name='follow_'+instr+'_'+reg+'_'+element+'_'+follow;
    const bits={b:8,h:16,s:32,d:64}[element], dst=reg==='w0'?32:64;
    const pre = element==='d'?'neg v6.2d,v6.2d\n':'';
    const assembly='ldr q6,[x0]\n'+pre+instr+' '+reg+',v6.'+element+'['+lane+']\n'
      +(follow==='wadd'?'add w0,w0,#1\n':follow==='wlsr'?'lsr w0,w0,#1\n':'')+'add x0,x0,#1\nret';
    const source=render(name,assembly,phase8Optimize);
    assert.doesNotMatch(source,/\b(?:local|var)_\d+\b/);
    functions.push(source);
    for (const seed of [...vectors, 0xffff00000000000000000000n]){
      const value=BigInt.asUintN(128,seed), raw=BigInt.asUintN(bits,value>>BigInt(lane*bits));
      const src=element==='d'?BigInt.asUintN(64,-raw):raw;
      const moved=BigInt.asUintN(dst,instr==='smov'?BigInt.asIntN(bits,src):src);
      const want=BigInt.asUintN(64,(follow==='wadd'?BigInt.asUintN(32,moved+1n):follow==='wlsr'?(BigInt.asUintN(32,moved)>>1n):moved)+1n);
      const u64=v=>'0x'+BigInt.asUintN(64,v).toString(16)+'ULL';
      checks.push('{ unsigned __int128 vector = (((unsigned __int128)'+u64(value>>64n)+') << 64) | '+u64(value)+';'
        +' if ((uint64_t)'+name+'((uintptr_t)&vector) != '+u64(want)+') return 2; }');
    }
  }
  assert.ok(cc, 'A working host C compiler (CC, cc, gcc, or clang) is required for these fixtures');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-signed-lanes-'));
  try {
    const exe=path.join(dir,'check');
    const program=functions.join('\n')+'\nint main(void){\n'+checks.join('\n')+'\nreturn 0;}\n';
    for(const flag of ['-O0','-O2']){
      const build=spawnSync(cc,['-std=gnu11',flag,'-Werror=implicit-function-declaration','-x','c','-o',exe,'-'],
        {input:program,encoding:'utf8'});
      assert.equal(build.status,0,build.stderr?.slice(0,2200));
      assert.equal(spawnSync(exe,[],{timeout:3000}).status,0);
    }
  } finally{fs.rmSync(dir,{force:true,recursive:true});}
});

test('legacy compatibility hints require the owning target and exact register / lane facts', () => {
  const hints = (kind, metadata, overrides = {}) => architectureCompatibilityHints({
    kind, operator: overrides.operator ?? overrides.opcode ?? kind,
    attributes: {
      machineValueOpcode: overrides.opcode ?? kind,
      machineIntrinsicId: overrides.intrinsicId,
      machineEffects: { architectureId: overrides.architectureId ?? 'arm64',
        operationKind: overrides.operationKind ?? 'value', operationMetadata: metadata },
    },
  });
  const widened = { writePolicy: 'zero-extend-w-write', fromBits: 32, toBits: 64 };
  const narrowed = { reason: 'a64-w-register-read-is-low-32-of-physical-x', fromBits: 64, toBits: 32 };
  const packed = { sourceWidthBits: 128, laneWidthBits: 16, laneIndex: 7 };
  const move = { operator: 'arm64.simd.smov.lane-extract', intrinsicId: 'arm64.simd.smov.lane-extract',
    operationKind: 'intrinsic' };
  assert.deepEqual(hints('zext', widened), { registerView: 'zero-extend-32-to-64' });
  assert.deepEqual(hints('trunc', narrowed), { registerView: 'low-32-of-64' });
  assert.deepEqual(hints('extract', packed, { opcode: 'extract-lane' }),
    { packedLane: { index: 7, width: 16, sourceWidth: 128 } });
  assert.deepEqual(hints('intrinsic', {}, move), { integerLaneOp: 'signed-move' });
  for (const architectureId of ['riscv64', 'x86_64', 'unknown']) {
    assert.equal(hints('zext', widened, { architectureId }), null);
    assert.equal(hints('trunc', narrowed, { architectureId }), null);
    assert.equal(hints('extract', packed, { architectureId, opcode: 'extract-lane' }), null);
    assert.equal(hints('intrinsic', {}, { ...move, architectureId }), null);
  }
  assert.equal(hints('zext', { ...widened, fromBits: 8 }), null);
  assert.equal(hints('trunc', { ...narrowed, reason: 'unverified' }), null);
  assert.equal(hints('extract', { ...packed, laneIndex: 8 }, { opcode: 'extract-lane' }), null);
  assert.equal(hints('extract', packed, { opcode: 'extract-bits' }), null);
  assert.equal(hints('intrinsic', {}, { ...move, intrinsicId: 'other' }), null);
});

test('serialized compatibility rejects forged machine operation kinds at full projection', () => {
  const name = 'arm64_value_kind';
  const assembly = 'ldr q0,[x0]\nsmov w1,v0.h[7]\nlsr w1,w1,#1\nadd x0,x1,#1\nret';
  const model = modelFromAssembly(assembly, name);
  assert.ok(model);
  const instructions = model.instructions.map((inst, index) => ({
    ...inst, mode: 'a64', instructionId: `instruction_authored_neon_${index}`, size: 4, length: 4,
  }));
  const { pipeline } = analyzeDecodedSemanticFunction({
    architecture: 'arm64', platform: 'linux', decoderSemanticVersion: 'authored-assembly-v1',
    mode: 'a64', binaryId: 'authored-arm64-compat', sliceId: 'authored-a64', instructions, name,
  });
  const ir = structuredClone(pipeline.semanticIr);
  const helpers = new Map([
    ['__hex_arm64_w_to_x', 'mov'], ['__hex_arm64_x_to_w', 'mov'], ['__hex_lane_16_7', 'bfx'],
  ]);
  const verified = projectSemanticIrV2ToLegacyV1(ir).instructions.filter(inst => helpers.has(inst.sub));
  assert.deepEqual(new Set(verified.map(inst => inst.sub)), new Set(helpers.keys()));
  const operations = new Map(verified.map(inst => [inst.semanticNodeId, inst.sub]));
  for (const fault of ['register-read', 'missing', 'wrong-opcode', 'wrong-architecture']) {
    const forged = structuredClone(ir);
    for (const node of forged.nodes) {
      if (!operations.has(node.id)) continue;
      const attrs = node.attributes, machine = attrs.machineEffects;
      assert.equal(machine.operationKind, 'value');
      if (fault === 'register-read') machine.operationKind = 'register-read';
      if (fault === 'missing') delete machine.operationKind;
      if (fault === 'wrong-opcode') attrs.machineValueOpcode = 'add';
      if (fault === 'wrong-architecture') machine.architectureId = 'riscv64';
    }
    const projected = projectSemanticIrV2ToLegacyV1(forged);
    for (const [id, sub] of operations) {
      const inst = projected.instructions.find(item => item.semanticNodeId === id);
      assert.equal(inst?.op, helpers.get(sub), `${fault}: ${sub} stays on the conservative legacy path`);
      assert.notEqual(inst?.sub, sub);
    }
    assert.ok(projected.instructions.some(inst => inst.sub === '__hex_smov_16_32'),
      'the unrelated genuine lane move must still be active');
  }
});

// REG-ARM64-LANE-BITS (#10223): LDR D / STR D around lane operations move raw
// bits. A double view converted the number, and the helper lost its "__" prefix
// on the condition route, so the emitted C called an undefined function.
for (const phase8Optimize of [false,true]) test('lane operations on a loaded D register keep its bits, optimize='+phase8Optimize,()=>{
  const functions=[], checks=[];
  // `shared` also feeds the same load to FADD, which still needs the number. The
  // optimize route prints any LDR D as "double x = *(uint64 *)p" even without a
  // lane operation (same before this change), so only the ordinary route has it.
  for (const shared of phase8Optimize ? [false] : [false,true]) {
    const name='loaded_d_'+Number(shared);
    const source=render(name,'ldr d0,[x0]\nneg v1.2s,v0.2s\nstr d1,[x0]\n'+(shared?'fadd d2,d0,d0\nstr d2,[x0,#8]\n':'')
      +'ldr w3,[x0,#16]\ncmp w3,#10\nb.hi .Lwide\nsmov x1,v0.s[0]\nmov w2,v0.s[1]\nneg w2,w2\nadd x0,x1,x2\nret\n.Lwide:\nmov w0,w3\nret',phase8Optimize)
      .replace(/\bhex_struct_a1\b/g,'cells_'+Number(shared)); // both programs share one translation unit
    assert.doesNotMatch(source,/(?<!_)\bhex_(?:arm64|lane|neg|smov|umov)_/);
    assert.doesNotMatch(source,/__hex_arm64_(?:x_to_w|w_to_x)/);
    functions.push(source);
    for (const bits of [0x4059000000000000n,0x0000000180000000n,0xffffffff00000007n,0x3ff8000012345678n]) for (const wide of [0n,10n,11n,0xffffffffn]) {
      const low=BigInt.asUintN(32,bits), high=bits>>32n;
      const negated=BigInt.asUintN(32,-low)|(BigInt.asUintN(32,-high)<<32n);
      const want=wide>10n?wide:BigInt.asUintN(64,BigInt.asIntN(32,low)+BigInt.asUintN(32,-high));
      const buffer=new DataView(new ArrayBuffer(8)); buffer.setBigUint64(0,bits);
      const number=buffer.getFloat64(0); buffer.setFloat64(0,number+number);
      const u64=v=>'0x'+v.toString(16)+'ULL';
      checks.push('{ uint64_t cell[3] = {'+u64(bits)+',0,'+u64(wide|0xabcd00000000n)+'}; if ((uint64_t)'+name+'((uintptr_t)cell) != '+u64(want)
        +' || cell[0] != '+u64(negated)+(shared && !Number.isNaN(number)?' || cell[1] != '+u64(buffer.getBigUint64(0)):'')+') return 1; }');
    }
  }
  // FMOV between X and D is a copy of bits in both directions. The integer
  // result of a lane NEG must not pass through __hex_f64_to_u64().
  const moved=render('moved_d','fmov d0,x0\nneg v1.2s,v0.2s\nfmov x0,d1\nret',phase8Optimize);
  assert.doesNotMatch(moved,/__hex_f64_to_u64|__hex_u64_to_f64/);
  functions.push(moved);
  for (const bits of [0x4059000000000000n,0x0000000180000000n,0xffffffff00000007n]) {
    const want=BigInt.asUintN(32,-BigInt.asUintN(32,bits))|(BigInt.asUintN(32,-(bits>>32n))<<32n);
    checks.push('if ((uint64_t)moved_d(0x'+bits.toString(16)+'ULL) != 0x'+want.toString(16)+'ULL) return 2;');
  }
  assert.ok(cc, 'A working host C compiler (CC, cc, gcc, or clang) is required for these fixtures');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-loaded-d-'));
  try {
    const exe=path.join(dir,'check'), program=functions.join('\n')+'\nint main(void){\n'+checks.join('\n')+'\nreturn 0;}\n';
    for(const flag of ['-O0','-O2']){
      const build=spawnSync(cc,['-std=gnu11',flag,'-fno-strict-aliasing','-Werror=implicit-function-declaration','-x','c','-o',exe,'-'],{input:program,encoding:'utf8'});
      assert.equal(build.status,0,build.stderr?.slice(0,2200)+program.slice(0,3000));
      assert.equal(spawnSync(exe,[],{timeout:3000}).status,0,functions.join('\n'));
    }
  } finally{fs.rmSync(dir,{force:true,recursive:true});}
});

// FMOV has one physical bit pattern, even if the lane operation and an
// independent scalar store both read it. Do not numerically convert either.
for (const optimized of [false, true]) test('scalar FMOV bits shared by a vector and a store, optimize='+optimized, () => {
  const sources = [], checks = [];
  const literal = x => '0x'+BigInt.asUintN(64,x).toString(16)+'ULL';
  const sentinel = 0xdeadbeef00000000n;
  for (const srcWidth of [32,64]) for (const dstWidth of [32,64]) for (const scalarFirst of [false,true]) {
    const name = 'shared_'+srcWidth+'_'+dstWidth+'_'+Number(scalarFirst);
    const mov = srcWidth===64 ? 'fmov d0,x0' : 'fmov s0,w0';
    const store = 'str '+(dstWidth===64?'d0':'s0')+',[x1,#8]';
    const vector = 'neg v1.2s,v0.2s\nstr d1,[x1]';
    const asm = [mov, ...(scalarFirst?[store,vector]:[vector,store]), 'mov w0,#9','ret'].join('\n');
    sources.push(render(name,asm,optimized).replace(/\bhex_struct_a2\b/g,name+'_out'));
    for (const raw of [0n,1n,0x8000000000000000n,0x0000000180000000n,
      0x3ff0000000000000n,0x7ff812347fc12345n,0xfffffffefedcba98n]) {
      const src=BigInt.asUintN(srcWidth,raw);
      const lane=BigInt.asUintN(32,-src) | (BigInt.asUintN(32,-(src>>32n))<<32n);
      const expected=dstWidth===64 ? src : sentinel | BigInt.asUintN(32,src);
      checks.push('{ uint64_t out[2]={0,'+literal(sentinel)+'}; if ('+name+'('+literal(raw)+',(uintptr_t)out)!=9'
        +' || out[0]!='+literal(lane)+' || out[1]!='+literal(expected)+') return 1; }');
    }
  }
  const mixed='shared_arithmetic';
  sources.push(render(mixed,'fmov d0,x0\nneg v1.2s,v0.2s\nstr d1,[x1]\nstr d0,[x1,#8]\n'
    +'fadd d2,d0,d0\nstr d2,[x1,#16]\nmov w0,#9\nret',optimized).replace(/\bhex_struct_a2\b/g,mixed+'_out'));
  checks.push('{ uint64_t out[3]={0}; uint64_t raw=0x3ff8000000000000ULL; if ('+mixed+'(raw,(uintptr_t)out)!=9'
    +' || out[0]!=0xc008000000000000ULL || out[1]!=raw || out[2]!=0x4008000000000000ULL) return 2; }');
  // A propagated integer constant is still a bit pattern at the scalar use.
  sources.push(render('shared_constant','mov x3,#17\nfmov d7,x3\nneg v5.2s,v7.2s\n'
    +'str d5,[x1,#24]\nstr d7,[x1,#16]\nmov w0,#9\nret',optimized).replace(/\bhex_struct_a2\b/g,'shared_constant_out'));
  checks.push('{ uint64_t out[4]={0}; if (shared_constant(0,(uintptr_t)out)!=9'
    +' || out[2]!=17 || out[3]!=0xffffffefULL) return 3; }');
  // Scalar same-width aliases denote the same bits; FCMP still consumes an FP value.
  sources.push(render('shared_alias','fmov d0,x0\nfmov d4,d0\nneg v1.2s,v4.2s\nstr d1,[x1]\n'
    +'str d0,[x1,#8]\nfcmp d4,#0.0\ncset x0,gt\nret',optimized).replace(/\bhex_struct_a2\b/g,'shared_alias_out'));
  for (const [bits,gt] of [[1n,1],[0xbff0000000000000n,0],[0x7ff8000000001234n,0]]) {
    const neg=BigInt.asUintN(32,-bits)|(BigInt.asUintN(32,-(bits>>32n))<<32n);
    checks.push('{ uint64_t out[2]={0}; if (shared_alias('+literal(bits)+',(uintptr_t)out)!='+gt
      +' || out[0]!='+literal(neg)+' || out[1]!='+literal(bits)+') return 4; }');
  }
  assert.ok(cc,'A C compiler is required to compare emitted memory contents');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-mixed-fmov-'));
  try{
    const exe=path.join(dir,'check'), program=sources.join('\n')+'\nint main(void){\n'+checks.join('\n')+'\nreturn 0;}\n';
    for(const level of ['-O0','-O2']){
      const build=spawnSync(cc,['-std=gnu11',level,'-fno-strict-aliasing','-Werror=implicit-function-declaration','-x','c','-o',exe,'-'],{input:program,encoding:'utf8'});
      assert.equal(build.status,0,build.stderr);
      assert.equal(spawnSync(exe,[],{timeout:3000}).status,0);
    }
  }finally{fs.rmSync(dir,{force:true,recursive:true});}
});

// Exact scalar literals may be read as a number and as packed lane bits.
for (const optimized of [false, true]) test('vector reads of a scalar FMOV immediate use its IEEE bits, optimize='+optimized, () => {
  const functions=[], checks=[];
  for (const bits of [32,64]) for (const literal of [1.5,-2.5]) {
    const name='immediate_'+bits+'_'+(literal<0?'n':'p'), reg=bits===32?'s7':'d7';
    const source=render(name,'fmov '+reg+',#'+literal+'\nneg v5.2s,v7.2s\nstr d5,[x1,#24]\nstr '+reg+',[x1,#16]\n'
      +'fcmp '+reg+',#0.0\ncset x0,gt\nret',optimized);
    functions.push(source.replace(/\bhex_struct_a2\b/g,name+'_out'));
    const view=new DataView(new ArrayBuffer(8));
    if(bits===32) view.setFloat32(0,literal,true); else view.setFloat64(0,literal,true);
    const raw=view.getBigUint64(0,true), neg=BigInt.asUintN(32,-raw)|(BigInt.asUintN(32,-(raw>>32n))<<32n);
    const expected=bits===32 ? 0xbadcafe000000000n|raw : raw;
    checks.push('{uint64_t out[4]={0,0,0xbadcafe000000000ULL,0}; if ('+name+'(0,(uintptr_t)out)!='+Number(literal>0)
      +' || out[2]!=0x'+expected.toString(16)+'ULL || out[3]!=0x'+neg.toString(16)+'ULL) return 1;}');
  }
  assert.ok(cc,'A C compiler is required to compare emitted memory contents');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-fmov-imm-'));
  try{
    const exe=path.join(dir,'check'), program=functions.join('\n')+'\nint main(void){\n'+checks.join('\n')+'\nreturn 0;}\n';
    for(const level of ['-O0','-O2']){
      const build=spawnSync(cc,['-std=gnu11',level,'-fno-strict-aliasing','-Werror=implicit-function-declaration','-x','c','-o',exe,'-'],{input:program,encoding:'utf8'});
      assert.equal(build.status,0,build.stderr);
      assert.equal(spawnSync(exe,[],{timeout:3000}).status,0);
    }
  }finally{fs.rmSync(dir,{force:true,recursive:true});}
});

// Proved integer facts for scalar FMOVs must not become numeric conversion on
// FP reads, including when no SIMD lane operation triggers the vector guard.
for (const optimized of [false,true]) test('constant scalar FMOVs preserve their exact bit pattern, optimize='+optimized, () => {
  const abiTarget={architecture:'arm64',platform:'linux'};
  const abiAdapter=semanticAbiAdapter(resolveABIPlugin(abiTarget),abiTarget);
  const sentinel=0xdeadbeef00000000n;
  const cases=[
    ['s_small','mov w3,#17\nfmov s7,w3\nstr s7,[x0]',sentinel|17n],
    ['d_small','mov x3,#17\nfmov d7,x3\nstr d7,[x0]',17n],
    ['s_negzero','movz w3,#0x8000,lsl #16\nfmov s7,w3\nstr s7,[x0]',sentinel|0x80000000n],
    ['d_negzero','movz x3,#0x8000,lsl #48\nfmov d7,x3\nstr d7,[x0]',0x8000000000000000n],
    ['s_finite','movz w3,#0x3fc0,lsl #16\nfmov s7,w3\nstr s7,[x0]',sentinel|0x3fc00000n],
    ['d_finite','movz x3,#0x3ff8,lsl #48\nfmov d7,x3\nstr d7,[x0]',0x3ff8000000000000n],
    ['s_copy','mov w3,#17\nfmov s7,w3\nfmov s5,s7\nstr s5,[x0]',sentinel|17n],
    ['d_copy','mov x3,#17\nadd x3,x3,#2\nfmov d7,x3\nfmov d5,d7\nstr d5,[x0]',19n],
    ['d_to_s','mov x3,#17\nfmov d7,x3\nstr s7,[x0]',sentinel|17n],
    ['s_to_d','movz w3,#0x8000,lsl #16\nfmov s7,w3\nstr d7,[x0]',0x80000000n],
    ['d_nan','movz x3,#0x7ff8,lsl #48\nfmov d7,x3\nstr d7,[x0]',0x7ff8000000000000n],
    ['s_convert','mov w3,#17\nscvtf s7,w3\nstr s7,[x0]',sentinel|0x41880000n],
    ['d_convert','mov x3,#17\nscvtf d7,x3\nstr d7,[x0]',0x4031000000000000n],
    ['d_raw_copy','mov x3,#17\nfmov d7,x3\nfmov x4,d7\nstr x4,[x0]',17n],
    ['d_compare','movz x3,#0x8000,lsl #48\nfmov d7,x3\nfcmp d7,#0.0\ncset w4,eq\nstr w4,[x0]',sentinel|1n],
    // x = bits of 1.5f: (1.5 - 1) * 100. The FP reads sit in a condition too.
    ['s_runtime','mov w3,#0x400000\nstr w3,[x0]\nldr w4,[x0]\norr w4,w4,#0x3f800000\nfmov s7,w4\nfmov s6,#-1.0\nfadd s7,s7,s6\nmovz w5,#0x42c8,lsl #16\nfmov s6,w5\nfmul s7,s7,s6\nfmov s5,#30.0\nfcmp s7,s5\ncset w4,gt\nstr w4,[x0]\nstr s7,[x0,#4]',0x4248000000000001n],
    ['d_add','movz x3,#0x3ff8,lsl #48\nfmov d7,x3\nfadd d5,d7,d7\nstr d5,[x0]',0x4008000000000000n],
  ];
  const functions=[],checks=[];
  const literal=x=>'0x'+x.toString(16)+'ULL';
  for (const [i,[testName,instructions,want]] of cases.entries()) for (const initial of (optimized ? [false] : [true,false])) {
    const name='scalar_'+testName+'_'+Number(initial);
    const assembly=instructions+'\nret';
    const {result,failure}=decompileEntry({id:name,architectureId:'arm64',representation:'assembly',
      optimization:'O1',function:name,assembly},{phase8Optimize:optimized});
    assert.ok(result,failure);
    const rendered=initial
      ? decompileSemantic(modelFromAssembly(assembly,name), {ir:result.ir,name,abiAdapter,phase8Optimize:optimized})
      : result;
    assert.ok(rendered,name);
    closeFunctionOutput(rendered);
    functions.push(rendered.pseudocode.replace(/\bhex_struct_a1\b/g,name+'_out'));
    checks.push('{unsigned long long out='+literal(sentinel)+'; '+name+'((uintptr_t)&out); if(out!='+literal(want)+
      ') {fprintf(stderr,"'+name+' got %llx\\n",(unsigned long long)out); return '+(i+1)+';}}');
  }
  assert.ok(cc,'A C compiler is required to compare emitted memory contents');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-scalar-fmov-'));
  try {
    const exe=path.join(dir,'check'), program='#include <stdio.h>\n'+functions.join('\n')+
      '\nint main(void){\n'+checks.join('\n')+'\nreturn 0;}\n';
    for(const level of ['-O0','-O2']){
      const build=spawnSync(cc,['-std=gnu11',level,'-fno-strict-aliasing','-Werror=implicit-function-declaration','-x','c','-o',exe,'-'],
        {input:program,encoding:'utf8'});
      assert.equal(build.status,0,build.stderr);
      const run=spawnSync(exe,[],{timeout:3000,encoding:'utf8'});
      assert.equal(run.status,0,run.stderr);
    }
  } finally { fs.rmSync(dir,{force:true,recursive:true}); }
});
