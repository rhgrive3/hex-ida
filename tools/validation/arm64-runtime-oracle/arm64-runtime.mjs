import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join, resolve } from 'node:path';

if (process.argv.length !== 4) {
  console.error('Usage: node arm64-runtime.mjs <candidate-with-fresh-wasm> <results-dir>');
  process.exit(2);
}
const root = resolve(process.argv[2]);
const result = resolve(process.argv[3]);
fs.mkdirSync(result, { recursive: true });
const work = fs.mkdtempSync(join(result, 'arm64-runtime-'));
const cc = process.env.CC ?? 'cc';
const run = (argv, options = {}) => {
  const p = spawnSync(argv[0], argv.slice(1), { cwd: work, timeout: 30000, ...options });
  if (p.error || p.status) throw Error(`${argv.join(' ')}: ${p.error || p.status}\n${p.stderr}`);
  return p.stdout;
};

const conds = ['eq','ne','hs','lo','mi','pl','vs','vc','hi','ls','ge','lt','gt','le'];
const edgePairs = [
  ['1.', '2.'], ['2.','2.'], ['2.','1.'], ['NAN','1.'], ['1.','NAN'],
  ['INFINITY','INFINITY'], ['-INFINITY','INFINITY'], ['INFINITY','-INFINITY'],
  ['0.','-0.'], ['-0.','0.'],
];
const zero = (v) => [v];
const zeroValues = ['-INFINITY','-2.','-0.','0.','2.','INFINITY','NAN'].map(zero);
const cases = [];
const filterPattern = process.env.HEX_ORACLE_PATTERN ?? "";
const casePattern = new RegExp(filterPattern);
for (const op of ['fcmp','fcmpe']) {
  for (const cond of conds) {
    for (const imm of [false,true]) {
      cases.push({
        id: `${op}_${imm ? 'zero_' : ''}${cond}`,
        instructions: [`${op} d0, ${imm ? '#0.0' : 'd1'}`, `b.${cond} 1f`, 'mov w0, #1', 'ret', '1:', 'mov w0, #2', 'ret'],
        nativeProto: `U NAME(double${imm ? '' : ', double'});`,
        exprs: (imm ? zeroValues : edgePairs).map(a => [a.join(','), 'U']),
      });
    }
  }
}
cases.push({
  id: 'flag_diamond',
  instructions: ['cbz w0, 1f','cmp w1, #0','b 2f','1:','cmp w2, #0','2:','b.eq 3f','mov w0,#1','ret','3:','mov w0,#2','ret'],
  nativeProto: 'U NAME(unsigned, unsigned, unsigned);',
  exprs: ['0,0,1','0,1,0','1,0,1','1,1,0'].map(a => [a,'U']),
});
cases.push({
  id:'mixed_fp_integer_flag_diamond',
  instructions:['cbz w0,1f','fcmp d0,d1','b 2f','1:','cmp x1,x2','2:','b.vs 3f','mov w0,#1','ret','3:','mov w0,#2','ret'],
  nativeProto:'U NAME(unsigned,U,U,double,double);',
  exprs:[
    ['0,0x7fffffffffffffffull,0xffffffffffffffffull,1.,2.','U'],
    ['0,5ull,7ull,NAN,1.','U'],
    ['1,0x7fffffffffffffffull,0xffffffffffffffffull,1.,2.','U'],
    ['1,5ull,7ull,NAN,1.','U'],
  ],
});
cases.push({
  id: 'fadd_ret',
  instructions: ['fadd d0,d0,d1','ret'],
  nativeProto: 'double NAME(double, double);',
  exprs: ['1.125,2.5','-1.25,2.75','-0.,-0.','INFINITY,2.','NAN,1.'].map(a=>[a,'D']),
});
for (const op of ['lslv','lsrv','asrv']) {
  for (const width of [32,64]) {
    const r = width===32?'w':'x';
    cases.push({
      id: `${op}_${width}`,
      instructions: [`${op} ${r}0,${r}0,${r}1`,'ret'],
      nativeProto: `${width===32?'unsigned':'U'} NAME(${width===32?'unsigned':'U'}, ${width===32?'unsigned':'U'});`,
      exprs: [0,1,31,32,33,63,64,65,255].map(s=>[`${width===32?'0x88000001u':'0x8800000100000001ull'}, ${s}`,'U']),
    });
  }
}
cases.push({
  id: 'ldaxp_pair',
  instructions:['ldaxp x0,x1,[x2]','eor x0,x0,x1','ret'],
  nativeProto:'U NAME(U,U,U*);',
  exprs: [['0ull, 0ull, pair','U']],
  exclusive: true,
});
cases.push({
  id: 'stxr_no_reservation',
  instructions:['clrex','stxr w3,x1,[x0]','mov w0,w3','ret'],
  nativeProto:'unsigned NAME(U*, U);',
  exprs: [['pair, 5ull','U']],
  exclusive: true,
});
cases.push({
  id: 'ldar',
  instructions:['ldar x0,[x0]','ret'],
  nativeProto:'U NAME(U*);',
  exprs:[['pair','U']],
});
cases.push({
  id:'stlr',
  instructions:['stlr x1,[x0]','ldr x0,[x0]','ret'],
  nativeProto:'U NAME(U*,U);',
  exprs:[['pair, 0x8800000100000001ull','U']],
});

cases.push({
  id:'asrv_w_then_orr_x',
  instructions:['asrv w0,w0,w1','orr x0,x0,x2','ret'],
  nativeProto:'U NAME(U,U,U);',
  exprs:[['0x80000000ull,1,0x100000000ull','U'],['0xffffffffull,63,0x8800000000ull','U']],
});
cases.push({
  id:'add_x_after_w_aliases',
  instructions:['mov w1,w1','mov w2,w2','add x0,x1,x2','ret'],
  nativeProto:'U NAME(U,U,U);',
  exprs:[['0ull,0xffffffffull,0xffffffffull','U'],['0ull,0x1ffffffffull,0x3ffffffffull','U']],
});
cases.push({
  id:'void_store_fp_scratch',
  instructions:['fadd d0,d0,d1','str d0,[x0]','ret'],
  nativeProto:'void NAME(double*,double,double);',
  exprs:[['&scratchD,1.125,2.5','STORE_D_RAW'],['&scratchD,-0.,-0.','STORE_D_RAW']],
  expectVoid:true,
});
const intInputs = {
  32:['0u','1u','0x80000000u','0xffffffffu','0x80000001u','0x7fffffffu'],
  64:['0ull','1ull','0x8000000000000000ull','0xffffffffffffffffull','0x8000000000000001ull','0x7fffffffffffffffull','0x0020000000000001ull'],
};
for (const op of ['scvtf','ucvtf']) for(const width of [32,64]) for(const fp of [32,64]) {
  const source=width===32?'w0':'x0', dest=fp===32?'s1':'d1', bits=fp===32?'w0':'x0';
  const type=width===32?'unsigned':'U';
  cases.push({id:`${op}_${width}_${fp}`,instructions:[`${op} ${dest},${source}`,`fmov ${bits},${dest}`,'ret'],
    nativeProto:`${fp===32?'unsigned':'U'} NAME(${type});`,exprs:intInputs[width].map(a=>[a,'U'])});
}
const roundingInputs = ['NAN','INFINITY','-INFINITY','-2.5','-1.5','-0.5','-0.0','0.0','0.5','1.5','2.5',
  '3.25','-3.75','4294967295.0','4294967296.0','-2147483648.0','2147483647.0','2147483648.0',
  '9223372036854774784.0','9223372036854775808.0','-9223372036854775808.0',
  '18446744073709549568.0','18446744073709551616.0'];
for(const mode of ['n','p','m','z','a']) for(const sign of ['s','u']) for(const width of [32,64]) for(const fp of [32,64]) {
  // Use U for the native return bits, not the source mnemonic's signed type.
  const dest=width===32?'w0':'x0', source=fp===32?'s0':'d0';
  const exprType=width===32?'U32':'U';
  cases.push({id:`fcvt${mode}${sign}_${width}_${fp}`,instructions:[`fcvt${mode}${sign} ${dest},${source}`,'ret'],
    nativeProto:`${width===32?'unsigned':'U'} NAME(${fp===32?'float':'double'});`,exprs:roundingInputs.map(a=>[a,exprType])});
}
const moveInputs={
  32:['0u','0x80000000u','0x7fc00001u','0x3f800001u','0x00000001u','0x7f800000u'],
  64:['0ull','0x8000000000000000ull','0x7ff8000000000001ull','0x3ff0000000000001ull','0x0000000000000001ull','0x7ff0000000000000ull'],
};
for(const width of [32,64]) {
  const r=width===32?'w':'x', f=width===32?'s':'d', raw=width===32?'unsigned':'U';
  cases.push({id:`fmov_${width}_pair`,instructions:[`fmov ${f}1,${r}0`,`fmov ${r}0,${f}1`,'ret'],
    nativeProto:`${raw} NAME(${raw});`,exprs:moveInputs[width].map(a=>[a,'U'])});
  cases.push({id:`fmov_${width}_tofp`,instructions:[`fmov ${f}0,${r}0`,'ret'],
    nativeProto:`${width===32?'float':'double'} NAME(${raw});`,exprs:moveInputs[width].map(a=>[a,width===32?'F_RAW':'D_RAW'])});
  cases.push({id:`fmov_${width}_fromfp`,instructions:[`fmov ${r}0,${f}0`,'ret'],
    nativeProto:`${raw} NAME(${width===32?'float':'double'});`,exprs:moveInputs[width].map(a=>[`from_${f}(${a})`,'U'])});
}

// End-to-end specimens exercise transfer between steps, not just one opcode.
cases.push({
  id:'exclusive_successful_store_release',
  instructions:['ldaxr x3,[x0]','stlxr w4,x1,[x0]','mov w0,w4','ret'],
  nativeProto:'unsigned NAME(MemU64*,U);',
  exprs:[['reset_mem(),0x1122334455667788ull','U'],['reset_mem(),0x1122334455667788ull','MEM_VALUE']],
  exclusive:true,
});
cases.push({
  id:'exclusive_clear_then_store_release',
  instructions:['ldaxr x3,[x0]','clrex','stlxr w4,x1,[x0]','mov w0,w4','ret'],
  nativeProto:'unsigned NAME(MemU64*,U);',
  exprs:[['reset_mem(),0x1122334455667788ull','U'],['reset_mem(),0x1122334455667788ull','MEM_VALUE']],
  exclusive:true,
});
const combined = [
  {
    id:'combo_cyclic_gpr_phi_swap',
    instructions:['mov x3,x0','mov x4,x1','cbz w2,2f','1:','mov x5,x3','mov x3,x4','mov x4,x5','subs w2,w2,#1',
      'b.ne 1b','2:','sub x0,x3,x4','ret'],
    nativeProto:'U NAME(U,U,unsigned);',
    exprs:[0,1,2,3,31,64,65].map(n=>[`0x8800000100000001ull,0x0102030405060708ull,${n}u`,'U']),
  },
  {
    id:'combo_cyclic_fp_phi_swap',
    instructions:['mov w2,w0','cbz w2,2f','1:','fmov d2,d0','fmov d0,d1','fmov d1,d2','subs w2,w2,#1',
      'b.ne 1b','2:','fsub d0,d0,d1','fmov x0,d0','ret'],
    nativeProto:'U NAME(unsigned,double,double);',
    exprs:['0,1.125,2.5','1,1.125,2.5','2,1.125,2.5','3,1.125,2.5','65,1.125,2.5','1,NAN,0.','2,-0.,0.'].map(a=>[a,'U_FP_BITS']),
  },
  {
    id: 'combo_fp_accum_backward_branch',
    instructions: ['mov w2,w0','cbz w2,2f','1:','fadd d0,d0,d1','subs w2,w2,#1','b.ne 1b','2:','fmov x0,d0','ret'],
    nativeProto: 'U NAME(unsigned,double,double);',
    exprs: ['0,-0.,3.','1,-0.,-0.','1,1.125,2.5','7,1.25,-0.125','31,-2.5,0.5','64,1.0,0x1p-53','257,1.0,0x1p-52','4,INFINITY,-INFINITY'].map(a=>[a,'U_FP_BITS']),
  },
  {
    id: 'combo_integer_shift_xor_loop',
    instructions:['cbz w1,2f','1:','lsrv x0,x0,x1','eor x0,x0,x2','subs w1,w1,#1','b.ne 1b','2:','ret'],
    nativeProto:'U NAME(U,U,U);',
    exprs:[0,1,31,32,63,64,65,128,257].map(n=>[`0x8000000100000001ull,${n}ull,0xf0e0d0c0b0a09080ull`,'U']),
  },
  {
    id: 'combo_scalar_fp_phi_then_compare_conversion',
    instructions:['cbz w0,1f','fmov d0,x1','b 2f','1:','scvtf d0,w1','2:','fcmp d0,#0.0','b.lt 3f',
      'fcvtzu x0,d0','ret','3:','fcvtns x0,d0','ret'],
    nativeProto:'U NAME(U,U);',
    exprs:['0,0xffffffffu','0,0x80000000u','0,0x7fffffffu','1,0xc004000000000000ull','1,0x4004000000000000ull',
      '1,0x8000000000000000ull','1,0x7ff8000000000001ull','1,0x7ff0000000000000ull'].map(a=>[a,'U']),
  },
  {
    id:'combo_signed_convert_add_floor',
    instructions:['scvtf d1,x0','fadd d0,d0,d1','fcvtms x0,d0','ret'],
    nativeProto:'U NAME(U,double);',
    exprs:['0ull,-0.5','1ull,-0.5','0xffffffffffffffffull,-0.5','0x8000000000000000ull,-0.5',
      '0x7fffffffffffffffull,0.5','0x0020000000000001ull,1.0','1ull,NAN','0ull,INFINITY','0ull,-INFINITY'].map(a=>[a,'U']),
  },
  {
    id:'combo_ordered_load_masked_shift_store',
    instructions:['ldar x2,[x0]','lslv x2,x2,x1','stlr x2,[x0]','ldar x0,[x0]','ret'],
    nativeProto:'U NAME(MemU64*,U);',
    exprs:[0,1,31,63,64,65,255].flatMap(n=>[
      [`reset_mem(),${n}ull`,'U'],[`reset_mem(),${n}ull`,'MEM_VALUE'],
    ]),
  },
];
cases.push(...combined);

// A correct result for these architectural-state specimens must not be
// advertised as portable complete C unless the state is modeled explicitly.
// Numerical control flow tested above (default FPCR) is a separate contract.
cases.push({
  id:'state_fpsr_signaling_compare',
  instructions:['msr fpsr,xzr','fcmpe d0,d1','mrs x0,fpsr','ret'],
  nativeProto:'U NAME(double,double);',
  exprs:['2.,1.','NAN,1.','1.,NAN'].map(a=>[a,'U']),
  requireNonComplete:true,
});
cases.push({
  id:'state_fpcr_read_only',
  instructions:['mrs x0,fpcr','ret'],
  nativeProto:'U NAME(void);',
  exprs:[['','U']],
  requireNonComplete:true,
});
cases.push({
  id:'state_pac_hint_preservation',
  // Synthetic architectural hint pair, executed only on this program's LR.
  // No real-world input pointers, auth oracle or bypass behavior.
  instructions:['hint #25','hint #29','mov x0,#7','ret'],
  nativeProto:'U NAME(void);',
  exprs:[['','U']],
  requireNonComplete:true,
});

const runtime = `
typedef unsigned long long U;
typedef __UINT64_TYPE__ MemU64;
#define NAN __builtin_nan("")
#define INFINITY __builtin_inf()
static U D(double x) {
  union { double d; U u; } t;
  return x != x ? 0x7ff8000000000000ull : (t.d=x,t.u);
}
static U D_RAW(double x) { union { double d; U u; } t; return (t.d=x,t.u); }
static U F_RAW(float x) { union { float f; unsigned u; } t; return (t.f=x,t.u); }
static double from_d(U x) { union { double d; U u; } t; return (t.u=x,t.d); }
static float from_s(unsigned x) { union { float f; unsigned u; } t; return (t.u=x,t.f); }
static U normalize_double_bits(U v) {
  return (v & 0x7fffffffffffffffull) > 0x7ff0000000000000ull ? 0x7ff8000000000000ull : v;
}
static double scratchD;
static _Alignas(16) MemU64 ordered_mem;
static MemU64 *reset_mem(void) { ordered_mem=0x8800000100000001ull; return &ordered_mem; }
static _Alignas(16) U pair[] = {0x1122334455667788ull,0x00ff00ff00ff00ffull};
`;
const compileWasmEntry = (engine, words, name) => {
  engine.hex_engine_scratch_reset();
  const wordsPtr = engine.hex_engine_scratch_alloc(words.length * 4);
  const symbol = new TextEncoder().encode(name);
  const symbolPtr = engine.hex_engine_scratch_alloc(symbol.length);
  const memory = new DataView(engine.memory.buffer);
  words.forEach((word, index) => memory.setUint32(wordsPtr + index * 4, word, true));
  new Uint8Array(engine.memory.buffer, symbolPtr, symbol.length).set(symbol);
  const status = engine.hex_engine_decompile_arm64(wordsPtr, words.length, 0x2000n, symbolPtr, symbol.length, 0);
  const tier = engine.hex_engine_decompile_last_tier();
  const emitter = engine.hex_engine_decompile_get_emitter_id();
  const loss = engine.hex_engine_decompile_get_loss_flags();
  const ptr = engine.hex_engine_decompile_get_text_ptr();
  const len = engine.hex_engine_decompile_get_text_len();
  const code = status===0 && ptr && len ? new TextDecoder().decode(new Uint8Array(engine.memory.buffer, ptr, len)):'';
  return { status, tier, emitter, loss, code };
};
const wasmPath = join(root, 'wasm/hex_engine.wasm');
const wasmBytes = fs.readFileSync(wasmPath);
const wasmSha256 = createHash('sha256').update(wasmBytes).digest('hex');
const engine = (await WebAssembly.instantiate(wasmBytes)).instance.exports;
const rows=[];
for (const {id, instructions, nativeProto, exprs, exclusive, expectVoid, requireNonComplete} of cases.filter(c=>casePattern.test(c.id))) {
  const tag = 'dut_' + id;
  const asm = '.text\n.globl '+tag+'\n'+tag+':\n  '+instructions.join('\n  ')+'\n';
  fs.writeFileSync(join(work,'fixture.s'),asm);
  run(['clang','--target=aarch64-linux-gnu','-c','fixture.s','-o','fixture.o']);
  run(['ld.lld','--oformat=binary','-Ttext=0x2000','-o','fixture.bin','fixture.o']);
  const machine=fs.readFileSync(join(work,'fixture.bin'));
  assert(machine.length%4===0);
  const words=Array.from({length:machine.length/4},(_,i)=>machine.readUInt32LE(4*i));
  const row={id, words:words.map(x=>x.toString(16).padStart(8,'0'))};
  const values=exprs.map(([args,type])=>"U_FP_BITS"===type?`normalize_double_bits((U)${tag}(${args}))`:type==='MEM_VALUE'?`(${tag}(${args}), (U)ordered_mem)`:type==='STORE_D_RAW'?`(${tag}(${args}),D_RAW(scratchD))`:type==='U'?`(U)${tag}(${args})`:type==='U32'?`(U)(unsigned)${tag}(${args})`:`${type}(${tag}(${args}))`).join(',');
  const nativeC = runtime + nativeProto.replace('NAME',tag) + `
void _start(void) {
  U out[] = {${values}};
  register long x0 __asm__("x0") = 1;
  register U *x1 __asm__("x1") = out;
  register long x2 __asm__("x2") = sizeof(out);
  register long x8 __asm__("x8") = 64;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x1),"r"(x2),"r"(x8) : "memory");
  x0 = 0; x8 = 93;
  __asm__ volatile("svc 0" :: "r"(x0),"r"(x8) : "memory");
  __builtin_unreachable();
}
`;
  fs.writeFileSync(join(work,'native.c'),nativeC);
  run(['clang','--target=aarch64-linux-gnu','-fuse-ld=lld','-ffreestanding','-nostdlib','-static','-fno-stack-protector','-fno-fast-math','-O2','native.c','fixture.o','-o','native']);
  const nativeOut=run(['qemu-aarch64','./native']);
  assert.equal(nativeOut.length, exprs.length*8);
  row.expected=exprs.map((_,i)=>nativeOut.readBigUInt64LE(i*8).toString(16));
  const {code, ...metadata}=compileWasmEntry(engine,words,tag);
  row.metadata=metadata;
  if(code) {
    fs.writeFileSync(join(work,tag+'.c'),code);
  }
  if(expectVoid && !new RegExp('^void '+tag+'\\(', 'm').test(code)) {
    row.result='inferred-spurious-return';
  } else if(exclusive || requireNonComplete) {
    row.result = metadata.status===4?'fail-closed':metadata.status!==0?'unexpected-failure':metadata.loss!==0?'explicit-loss':exclusive?'unqualified-exclusive':'unqualified-architectural-state';
  } else if(!code) {
    row.result='not-emitted';
  } else {
    try {
      const host=runtime+`
#include <stdint.h>
#include <stdio.h>
#include <string.h>
${code}
int main(void) {
  U out[] = {${values}};
  fwrite(out, sizeof(U), sizeof(out)/sizeof(U), stdout);
  return 0;
}
`;
      fs.writeFileSync(join(work,'host.c'), host);
      run([cc,'-std=c11','-pedantic-errors','-fno-fast-math','-O2','-fsanitize=undefined','-fno-sanitize-recover=undefined','host.c','-o','host','-lm']);
      const measured=run(['./host']);
      assert.equal(measured.length,nativeOut.length);
      row.actual=exprs.map((_,i)=>measured.readBigUInt64LE(i*8).toString(16));
      row.result=measured.equals(nativeOut)?'match':'mismatch';
    } catch(e) {
      row.result='compile-or-execute-failed'; row.detail=e.message;
    }
  }
  rows.push(row);
}
const summary = Object.fromEntries([...new Set(rows.map(r=>r.result))].map(key=>[key,rows.filter(r=>r.result===key).length]));
const executedMatch = rows.filter(r => r.result === 'match').length;
const failClosed = rows.filter(r => r.result === 'fail-closed').length;
const explicitLoss = rows.filter(r => r.result === 'explicit-loss').length;
const unverifiable = rows.filter(r => r.result === 'unverifiable').length;
const nonExecutable = new Set(['fail-closed', 'explicit-loss', 'unexpected-failure', 'unqualified-exclusive', 'unqualified-architectural-state', 'unverifiable']);
const executableTotal = rows.filter(r => !nonExecutable.has(r.result)).length;
const executionMatchRate = executableTotal > 0 ? executedMatch / executableTotal : 0;
const policyNonCompleteSet = new Set(['fail-closed', 'explicit-loss', 'unexpected-failure', 'unqualified-exclusive', 'unqualified-architectural-state']);
const policyNonCompleteTotal = rows.filter(r => policyNonCompleteSet.has(r.result)).length;
const safeRefusalRate = policyNonCompleteTotal > 0 ? (failClosed + explicitLoss) / policyNonCompleteTotal : 1;
const failureResults = new Set(['mismatch', 'compile-or-execute-failed', 'not-emitted', 'inferred-spurious-return', 'unexpected-failure', 'unqualified-exclusive', 'unqualified-architectural-state']);
const failures = rows.filter(r => failureResults.has(r.result)).length;
const filtered = Boolean(filterPattern);
const totalSuiteCases = cases.length;
const unexecutedCount = totalSuiteCases - rows.length;
const fullSuitePass = Boolean(
  !filtered &&
  failures === 0 &&
  unverifiable === 0 &&
  executedMatch === executableTotal &&
  (executedMatch + failClosed + explicitLoss) === totalSuiteCases
);
const strictBreakdown = {
  executedMatch,
  executableTotal,
  executionMatchRate,
  failClosed,
  explicitLoss,
  policyNonCompleteTotal,
  safeRefusalRate,
  failures,
  unverifiable,
  unexecutedCount,
  filtered,
  filterPattern: filterPattern || null,
  totalSuiteCases,
  wasmPath,
  wasmSha256,
  fullSuitePass,
};
if (filtered) {
  console.error(`[FILTERED_RUN] WARNING: filtered by HEX_ORACLE_PATTERN=${JSON.stringify(filterPattern)} (${rows.length}/${totalSuiteCases} cases) — fullSuitePass=false`);
}
const output = {root,work,summary:{...summary,...strictBreakdown},...strictBreakdown,rows};
fs.writeFileSync(join(result,'report.json'), JSON.stringify(output,null,2)+'\n');
console.log(JSON.stringify({root,work,summary:{...summary,...strictBreakdown},...strictBreakdown}));

if (process.env.HEX_ORACLE_REQUIRE_PASS === '1') {
  const accepted = new Set(['match','fail-closed','explicit-loss']);
  if (!rows.length || failures > 0 || unverifiable > 0 || rows.some(row => !accepted.has(row.result))) {
    process.exitCode = 1;
  }
  if (filtered && (process.env.HEX_ORACLE_ALLOW_FILTERED !== '1' || process.env.HEX_ORACLE_REQUIRE_FULL_SUITE === '1')) {
    process.exitCode = 1;
  }
}
