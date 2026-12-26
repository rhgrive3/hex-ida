// @ts-check
// Binary transport for the automatic ARM64 verifier. No disassembly text is
// parsed here. Descriptions are retained verbatim for the UI.
import { sortObjects } from './auto-structure-wasm.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { arm64DecodedEncodingWord, arm64EncodingWord } from '../targets/architecture/arm64/encoding-word.js';
import { OBJC_RUNTIME_HELPERS } from './objc-runtime-helpers.js';

const NONE = 0xffffffff, MAX_ROWS = 6000, SSA_LIMIT = 160;
const ROW = 22, UPDATE = 18, STEP = 6, SUMMARY = 16;
const OP = [null, ...('mov add sub mul madd msub smull umull sdiv udiv and orr eor bic lsl lsr asr neg mvn ' +
  'fadd fsub fmul fdiv fmadd fmsub fneg fmov fmax fmin fmaxnm fminnm movz movk sxtw uxtw sxth uxth sxtb uxtb ' +
  'csel csinc csinv csneg adds subs rev').split(' ')];
const OP_KIND = [...OP];
Object.assign(OP_KIND,{48:'copy',49:'computed-transfer',50:'other',51:'div',52:'clamp'});
const KIND = [null, 'write', 'read', 'move', 'read-modify-write', 'compute-store'];
const ORIGIN = [null, 'imm', 'arg', 'field', 'call', 'computed', 'stack', 'global'];
const LEVEL = { 100:'confirmed', 85:'high', 75:'high', 60:'inferred' };
const LOAD=1, STORE=2, CALL=4, RET=8, BRANCH=16, COND=32, PAIR=64, STACK=128, INDEXED=256;
const PRE=512, POST=1024, IMM=2048, JOIN=8192, SELF=16384, CMP=32768, PROP=65536;
const UNKNOWN=131072, CLAMP=8388608, DIRECT=16777216, START=67108864;
const wide = (a, i) => BigInt(a[i]) | (BigInt(a[i+1]) << 32n);
const signed = (a, i) => BigInt.asIntN(64, wide(a, i));
const reg = r => r < 31 ? 'x'+r : r === 31 ? 'sp' : r < 64 ? 'v'+(r-32) : null;
const imm = value => ({ k:'imm', text:'#'+value, value });
const maskNames = bits => {
  const out = [];
  for (let i=0; i<31; i++) if (bits & (1 << i)) out.push(i);
  return out;
};
const dictionary = Object.entries(OBJC_RUNTIME_HELPERS).map(([name, row]) => [name, row.helperId]);

function invalidInput(reason) {
  throw Object.assign(new Error('自動解析の ARM64 入力を確認できません（' + reason + '）'),
    { code:'AUTO_WASM_REQUIRED', domain:'auto_verify', operation:'hex_auto_verify' });
}

function encodeSymbols(names, input, pos) {
  if (!names.size) return;
  const entries = sortObjects(Array.from(names, pair => ({va:BigInt(pair[0]),pair}))).map(row=>row.pair);
  const raw = new Uint32Array(34 * (dictionary.length + entries.length));
  const bytes = new Uint8Array(raw.buffer);
  const offsets = [];
  let p = 0;
  function write(name, id) {
    const str = typeof name === 'string' ? name.trim() : '';
    const len = str.length <= 128 ? str.length : 0;
    raw[p++] = len;
    raw[p++] = id;
    for (let j=0; j<len; j++) bytes[p*4+j] = Math.min(128, str.charCodeAt(j));
    p += (len+3) >>> 2;
  }
  for (const [name, id] of dictionary) write(name, id);
  for (const [, name] of entries) { offsets.push(p+1); write(name, 0); }
  const ids = requireAutoBatch('auto_helper_ids', 'hex_auto_helper_ids', 4*p, (scan, buffer, ptr) => {
    const view = new Uint32Array(buffer, ptr, p);
    view.set(raw.subarray(0,p));
    if (scan(ptr, 4*p, dictionary.length, entries.length)) return null;
    return offsets.map(i => view[i]);
  });
  for (let i=0; i<entries.length; i++) {
    const pc = BigInt(entries[i][0]);
    input[pos++] = Number(pc & 0xffffffffn);
    input[pos++] = Number(pc >> 32n);
    input[pos++] = ids[i];
  }
}

function register(r, bits) {
  if (r == null || r > 64) return null;
  const cls = r === 64 ? 'zr' : r === 31 ? 'sp' : r < 31 ? 'gp' : 'fp';
  const num = r >= 32 ? r - 32 : r;
  const text = cls === 'gp' ? (bits === 32 ? 'w' : 'x') + num :
    cls === 'fp' ? ({ 8:'b', 16:'h', 32:'s', 64:'d', 128:'q' }[bits] || 'v') + num :
    cls === 'zr' ? (bits === 32 ? 'wzr' : 'xzr') : (bits === 32 ? 'wsp' : 'sp');
  return { k:'reg', cls, num, bits, text };
}

function instruction(a, p, row, address, word, mn, operands) {
  const f=a[p+8], op=OP[a[p+9]], bits=a[p+10], dst=a[p+11], x=a[p+12], y=a[p+13], z=a[p+14];
  const dst2=a[p+15], base=a[p+16], size=a[p+17], ops=[];
  const target=f&DIRECT ? wide(a,p+4) : null;
  const push = r => { const v=register(r,bits); if (v) ops.push(v); };
  let memory = null;
  if (f & (LOAD|STORE)) {
    push(f&LOAD ? dst : x);
    if (f&PAIR) push(f&LOAD ? dst2 : y);
    const mode=f&PRE ? 'pre' : f&POST ? 'post' : 'offset', disp=signed(a,p);
    memory = { kind:f&LOAD ? 'load' : 'store', base:reg(base), disp, size, stack:!!(f&STACK),
      indexed:!!(f&INDEXED), index:reg(z), indexAddr:null, mode, writebackDisp:null };
    ops.push({ k:'mem', base:register(base,64), disp:imm(disp), addressDisp:imm(disp), mode, index:register(z,64) });
  } else {
    push(dst); push(x); push(y); push(z);
    if (f&IMM) ops.push(imm(wide(a,p+2)));
    if (f&(BRANCH|CALL) && target != null) ops.push(imm(target));
  }
  const reads = [...new Set([x,y,z,base].map(reg).filter(Boolean))];
  const writes = [reg(dst), reg(dst2), f&(PRE|POST) ? reg(base) : null].filter(Boolean);
  const mnemonic=mn || op || memory?.kind || '';
  return { row, address, word, mnemonic, operands, ops, reads, writes, memory,
    isCall:!!(f&CALL), isReturn:!!(f&RET), isBranch:!!(f&(BRANCH|RET)), isConditional:!!(f&COND),
    callTarget:f&CALL ? target : null, branchTarget:f&BRANCH ? target : null,
    data:false, unknownMnemonic:!!(f&UNKNOWN), _autoOp:op, _autoFlags:f };
}

function originAt(type, value, other, insn, list, engine) {
  const kind=ORIGIN[type], row=insn.row;
  if (!kind) return null;
  if (kind==='imm') return { kind, value, row, engine };
  if (kind==='arg') return { kind, reg:reg(other), engine };
  const src=list[Number(value)];
  if ((kind==='field' || kind==='stack') && src?.memory) {
    const { base, disp, size }=src.memory;
    return { kind, base, disp, size, row:src.row, engine };
  }
  if (kind==='call' && src) return { kind, row:src.row, target:src.callTarget, engine };
  return { kind, row, engine };
}

function readUpdate(a, p, stepRows, instructions, engine) {
  const disp=signed(a,p), kind=KIND[a[p+4]], insn=instructions[a[p+5]], load=instructions[a[p+6]];
  const root=a[p+7], base=reg(a[p+8]), size=a[p+10], register=reg(a[p+11]);
  const first=a[p+12], count=a[p+13], score=a[p+14], flags=a[p+15], packed=a[p+16];
  const key=flags&32 ? null : flags&2 ? 'global@'+wide(a,p).toString(16) : base+'@'+disp;
  const location={ base, disp, size, stack:!!(flags&4), key, indexAddr:null, self:!!(flags&1),
    irKey:key == null ? null : 'wasm:'+root+'@'+disp, irKind:flags&2 ? 'global' : flags&4 ? 'stack' : 'field' };
  const fromBase=kind==='read' ? base : reg(a[p+9]);
  const fromDisp=kind==='read' ? disp : signed(a,p+2);
  const from=load ? { row:load.row, address:load.address, base:fromBase, disp:fromDisp,
    size:load.memory?.size ?? size, key:fromBase+'@'+fromDisp } : null;
  const steps=[], evidence=[];
  if (from) evidence.push({ code:'load', row:from.row, detail:{ base:fromBase, disp:fromDisp, engine } });
  for (let j=0; j<count; ++j) {
    const q=STEP*(first+j), t=instructions[stepRows[q+2]], other=stepRows[q+4], value=wide(stepRows,q);
    const otherOrigin=originAt(stepRows[q+5],value,other,t,instructions,engine);
    const op=t._autoOp==='subs' ? 'sub' : t._autoOp==='adds' ? 'add' : t._autoOp;
    const step={ op, imm:stepRows[q+5]===1 ? value : null, immFloat:null, other:reg(other), otherOrigin,
      row:t.row, address:t.address, engine, sourceOperandIndex:stepRows[q+3], sourceOnLeft:stepRows[q+3]===0 };
    if (t._autoFlags&CLAMP) step.signMaskClamp=true;
    steps.push(step);
    evidence.push({ code:'compute', row:t.row, detail:{ op, imm:step.imm, engine } });
  }
  if (kind!=='read') evidence.push({ code:'store', row:insn.row, detail:{ base, disp, engine } });
  const store={ row:insn.row, address:insn.address, reg:register };
  const amountStep=steps[((packed>>>8)&255)-1], capStep=steps[((packed>>>16)&255)-1];
  const amount=amountStep ? { op:amountStep.op, ...amountStep.otherOrigin, sourceOperandIndex:amountStep.sourceOperandIndex,
    sourceOnLeft:amountStep.sourceOnLeft } : null;
  const _autoAmount={ amount, clamped:!!(packed&0x1000000), scaled:!!(packed&0x2000000),
    cappedBy:capStep?.otherOrigin ?? null, ops:steps.map(step=>step.op) };
  const update={ kind, operationKind:kind==='read' ? undefined : OP_KIND[packed&255], engine, location, from, steps,
    store, register, confidence:score/100, level:LEVEL[score], evidence, _autoAmount };
  if (a[p+17]) update.origin=originAt(a[p+17],load ? BigInt(a[p+6]) : wide(a,p+2),a[p+11],insn,instructions,engine);
  if (flags&8) {
    update.helper=insn._autoName;
    for (const e of evidence) e.detail.helper=insn._autoName;
  }
  return update;
}

// The public API can also receive an externally supplied analysis snapshot.
// Aggregate facts are valid inputs but cannot prove an instruction-level
// update. Empty snapshots therefore use an explicit empty native result.
export function ensureAutoModel(model, addr) {
  if (model == null || model._precomputedEngine === 'wasm-arm64') return model;
  const instructions=model.instructions || [];
  const bytes=model.rawBytes;
  if (bytes != null && (!Number.isSafeInteger(bytes.length) || bytes.length%4)) invalidInput('命令バイト');
  const n=bytes?.length ? bytes.length/4 : instructions.length;
  if (!n) {
    requireAutoBatch('auto_verify','hex_auto_verify',64,(verify,buffer,ptr)=>{
      if (verify(ptr,64,0,0n,0)!==0) return null;
      return new Uint32Array(buffer,ptr,16)[2]===3 ? true : null;
    });
    return { ...model, instructions:[], rawBytes:new Uint8Array(), _precomputedEngine:'wasm-arm64',
      _autoMode:'wasm-empty', _precomputedUpdates:[], _precomputedConstants:[], _autoVisible:[], _autoScoped:[],
      _autoMasks:new Uint32Array(), _autoFields:new Uint32Array(), _autoGuards:[], _autoSelf:[] };
  }
  const architecture = model.architecture || model.arch;
  if (architecture && !['arm64','arm64e','aarch64'].includes(architecture)) invalidInput('アーキテクチャ');
  const rows=Array.from({ length:Math.min(MAX_ROWS,n) },(_,i)=>{
    const t=instructions[i];
    if (!bytes?.length) return t;
    const word=arm64EncodingWord(bytes,i);
    if (word==null || (t?.word != null && word!==t.word)) invalidInput('命令バイト');
    return { ...t, word };
  });
  const checked=verifyAutoRows(addr,rows,1).model;
  return { ...model, ...checked, truncated:checked.truncated || n>MAX_ROWS,
    facts:{ ...model.facts, ...checked.facts } };
}

// Decode exactly the requested window once. The private copy can be
// transferred without detaching the backend's cached instruction bytes.
export function captureAutoWords(bytes, first, n, words=new Uint32Array(n)) {
  for (let i=0;i<n;++i) {
    const word=arm64EncodingWord(bytes,first+i);
    if (word==null) invalidInput('命令バイト');
    words[i]=word;
  }
  return words;
}

export function autoCallTargets(bytes, first, n, pc) {
  return autoWordTargets(captureAutoWords(bytes, first, n), pc);
}

export function autoWordTargets(words, pc) {
  const n=words.length;
  const size=4*(3*n+1);
  return requireAutoBatch('auto_verify_targets','hex_auto_verify_targets',size,(scan,buffer,ptr)=>{
    const a=new Uint32Array(buffer,ptr,size/4);
    a.set(words);
    if (scan(ptr,size,n,pc)!==0 || a[n]>n) return null;
    const targets=[];
    for (let i=0;i<a[n];++i) targets.push(wide(a,n+1+2*i));
    return targets;
  });
}

export function verifyAutoRows(addr, rows, chunkRows) {
  const flat=Array.isArray(rows);
  const startRow=flat ? 0 : Number(rows?.startRow), total=flat ? rows.length : Number(rows?.endRow)-startRow+1;
  if (!Number.isSafeInteger(startRow) || startRow<0 || !Number.isSafeInteger(total) || total<=0) invalidInput('範囲');
  const n=Math.min(total, MAX_ROWS);
  const pc=BigInt(addr);
  if (pc<0n || pc+BigInt(n)*4n>0xffffffffffffffffn || (pc&3n) ||
      (!flat && pc!==BigInt(rows.region.vmAddr)+4n*BigInt(startRow))) invalidInput('アドレス');
  const names=new Map(rows.symbols?.names || []);
  if (names.size>8192) invalidInput('シンボル数');
  const windowRows=!flat && rows.chunks == null ? rows.autoWindow : null;
  if (windowRows && (!(windowRows.words instanceof Uint32Array) || windowRows.words.length!==n ||
      windowRows.mn?.length!==n || windowRows.ops?.length!==n)) invalidInput('命令範囲');
  const chunks=flat || windowRows ? null : new Map(rows.chunks);
  const input=new Uint32Array((n+names.size*3+1)&~1);
  const mn=windowRows ? windowRows.mn : [], ops=windowRows ? windowRows.ops : [];
  if (windowRows) input.set(windowRows.words);
  else for (let i=0; i<n; ++i) {
    const j=flat ? i : (startRow+i)%chunkRows;
    const src=flat ? rows[i] : chunks.get(Math.floor((startRow+i)/chunkRows));
    const word=flat ? arm64DecodedEncodingWord(src) : arm64EncodingWord(src?.bytes,j);
    if (word==null) invalidInput('命令バイト');
    input[i]=word;
    mn.push((flat ? src.mn ?? src.mnemonic : src.mn?.[j]) || '');
    ops.push((flat ? src.operands ?? src.ops : src.ops?.[j]) || '');
  }
  encodeSymbols(names,input,n);
  const capacity=(n<=SSA_LIMIT ? 48 : 24)*n;
  const updates=SUMMARY+ROW*n, order=updates+2*n*UPDATE, steps=order+2*n;
  const bytes=4*(input.length+steps+STEP*capacity+2*n)+(n<=SSA_LIMIT ? 3*1024*1024 : 0);
  const symbols=names.size;
  const {a,orderRows,stepRows}=requireAutoBatch('auto_verify','hex_auto_verify',bytes,(verify,buffer,ptr)=>{
    const raw=new Uint32Array(buffer,ptr,bytes/4);
    raw.set(input);
    if (verify(ptr,bytes,n,pc,symbols)!==0) return null;
    const p=input.length;
    if (raw[p]>n*2 || raw[p+1]>capacity || (raw[p+2]!==1 && raw[p+2]!==2)) return null;
    if (raw[p+14]!==1) return null;
    // REG-VERIFY-SPARSE (wasm-auto-verify.test.mjs). A 6000-NOP window
    // has zero updates. The two reserved 2*n tables contain stale scratch
    // past their live prefixes, so snapshot only those prefixes.
    const count=raw[p];
    return {
      a:raw.slice(p,p+updates+count*UPDATE),
      orderRows:raw.slice(p+order,p+order+count),
      stepRows:raw.slice(p+steps,p+steps+raw[p+1]*STEP+n),
    };
  });
  const engine=a[2]===1 ? 'wasm-ssa' : 'wasm-scan';
  const instructions=[], calls=[], basicBlocks=[], constants=[], scoped=[], all=[], visible=[];
  const fields=new Uint32Array(4*(n+a[0])), guards=[], masks=new Uint32Array(n), stringRefs=[];
  for (let i=0; i<n; ++i) {
    const p=SUMMARY+i*ROW, row=startRow+i, address=pc+4n*BigInt(i), f=a[p+8];
    const t=instruction(a,p,row,address,input[i],mn[i],ops[i]);
    instructions.push(t);
    if (f&0x40000000) stringRefs.push({row,addr:wide(a,p+4)});
    if (f&CALL) {
      t._autoName=names.get(t.callTarget) ?? null;
      calls.push({ row, address, target:t.callTarget, name:t._autoName });
    }
    if (f&START) basicBlocks.push({ startRow:row, endRow:row, isJoin:!!(f&JOIN) });
    basicBlocks[basicBlocks.length-1].endRow=row;
    fields.set([a[p],a[p+1],f,a[p+19]],4*i);
    masks[i]=a[p+21];
    const projection=stepRows[stepRows.length-n+i];
    if (f&CMP) {
      const fact={ row, address, register:reg(a[p+20]), value:wide(a,p+6), float:null,
        mnemonic:t.mnemonic, engine, propagated:!!(f&PROP) };
      constants.push(fact);
      if (projection&16) scoped.push(fact);
    }
    if (a[p+19]!==NONE) {
      const j=a[p+19], q=SUMMARY+j*ROW, source=projection&3;
      const value=source===1 ? wide(a,q+2) : source===2 ? 0n : source===3 ? wide(a,q+6) : null;
      guards[i]={ row:startRow+j, address:pc+4n*BigInt(j), mnemonic:mn[j], value, float:null,
        engine:projection&4 ? engine : null, propagated:!!(projection&8) };
    }
  }
  for (let i=0; i<a[0]; ++i) {
    const p=updates+UPDATE*orderRows[i];
    const update=readUpdate(a,p,stepRows,instructions,engine);
    fields.set([a[p],a[p+1],a[p+15],a[p+4]],4*(n+i));
    all.push(update);
    if (!(a[p+15]&2)) visible.push(update);
  }
  const calledNames=calls.filter(c=>c.name);
  const facts={ instructionCount:n, calls:a[5], namedCalls:calledNames.length, indirectCalls:a[8],
    loops:a[9], conditionals:a[6], returns:a[7], loads:a[3], stores:a[4], argRegs:maskNames(a[10]),
    calledNames, selectors:[], apis:[], categories:[], features:[], stringRefs, leaf:!a[5] };
  return { model:{ startRow, endRow:startRow+n-1, startAddress:pc, name:names.get(pc) ?? null,
    truncated:n<total, architecture:'arm64', rawBytes:new Uint8Array(input.buffer,0,4*n).slice(),
    diagnostics:[], instructions, calls, basicBlocks, facts, argRegs:facts.argRegs,
    _precomputedEngine:'wasm-arm64', _precomputedUpdates:all, _precomputedConstants:constants,
    _autoVisible:visible, _autoScoped:scoped, _autoMasks:masks, _autoSelf:maskNames(a[11]).map(reg),
    _autoFields:fields, _autoGuards:guards, _autoMode:engine } };
}

export function wasmAutoFieldUse(model, want, selfOnly, accessor=null, max=0) {
  const n=model.instructions.length, count=model._precomputedUpdates.length;
  const rows=model._autoFields, pos=4*(n+count), bytes=4*(pos+8+n+count);
  const use={ loads:0, stores:0, sites:[], compares:[], rmw:[], self:false };
  if (want<-(1n<<63n) || want>=(1n<<63n)) return accessor || use;
  let rmw;
  const result=requireAutoBatch('auto_field_use','hex_auto_field_use',bytes,(scan,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,bytes/4);
    data.set(rows);
    if (scan(ptr,bytes,n,count,want,+selfOnly,max)!==0) return null;
    // REG-FIELD-SNAPSHOT (wasm-auto-verify.test.mjs). The gap between
    // the hit and RMW columns contains stale scratch, even for zero hits.
    const hits=data[pos]+data[pos+1], updates=data[pos+7];
    if (hits>n || updates>count) return null;
    if (!accessor && updates) rmw=data.slice(pos+8+n,pos+8+n+updates);
    return data.slice(pos,pos+8+(accessor ? Math.min(1,hits) : hits));
  });
  use.loads=result[0]; use.stores=result[1]; use.self=!!result[2];
  if (accessor) {
    if (!(result[0]+result[1])) return accessor;
    const t=model.instructions[result[8]];
    accessor.size=t.memory.size;
    accessor.row=t.row;
    accessor.address=t.address;
    accessor.otherOffsets=result[3];
    accessor.exclusive=!result[3];
    accessor.getter=!!result[4];
    accessor.setter=!!result[5];
    if (accessor.setter) accessor.fromArgument=!!result[6];
    return accessor;
  }
  for (let k=0;k<result[0]+result[1];++k) {
    const i=result[8+k], { row, address, memory }=model.instructions[i];
    use.sites.push({ row, address, kind:memory.kind, base:memory.base, size:memory.size, self:!!(rows[4*i+2]&SELF) });
    if (model._autoGuards[i]) use.compares.push(model._autoGuards[i]);
  }
  if (rmw) for (const index of rmw) use.rmw.push(model._precomputedUpdates[index]);
  return use;
}

// Wire input for candidate evidence. Class names are interned for identity,
// and formula strings stay UTF-16 so match positions agree with the UI.
export function wasmVerifyCandidate(model, c, goal, o, includeScans=false) {
  if (model?._precomputedEngine !== 'wasm-arm64') invalidInput('解析モデル');
  const n=model.instructions.length;
  const scan=includeScans && n>0;
  const expects=goal.expects || {};
  const strings=expects.numeric ? c.strings || [] : [];
  const field=o.field;
  const flags=(expects.store ? 1 : 0) | (expects.numeric ? 2 : 0) |
    (expects.crypto || goal.id==='crypto' ? 4 : 0) | (field ? 8 : 0) |
    (field?.offset != null && field.source!=='cxx' ? 16 : 0) |
    (c.evidence.some(e=>e.code==='fn-numeric') ? 32 : 0) | (scan ? 64 : 0);
  const names=new Map();
  const intern=name=>{
    if (!name) return 0;
    if (!names.has(name)) names.set(name,names.size+1);
    return names.get(name);
  };
  const owners=new Uint32Array(18);
  owners[0]=intern(c.owner?.className);
  owners[1]=intern(field?.className);
  if (field && c.owner && typeof o.fields?.classInfo==='function') {
    for (const [key,idx] of [[c.owner.className,2],[field.className,10]]) {
      let name=key;
      for (let i=0;i<8 && name;++i) {
        const info=o.fields.classInfo(name);
        owners[idx+i]=intern(info?.name);
        name=info?.superName;
      }
    }
  }
  if (strings.length>8192) invalidInput('文言数');
  const texts=strings.map(s=>typeof s?.text==='string' ? s.text : '');
  let len=86+n;
  for (const text of texts) {
    if (text.length>65535) invalidInput('文言長');
    len+=2+((text.length+1)>>>1);
  }
  len=(len+1)&~1;
  const bytes=4*len+108*n+128*1024+32*(len-86-n);
  if (bytes>8*1024*1024) invalidInput('文言長');
  const input=new Uint32Array(len);
  const chars=new Uint16Array(input.buffer);
  input.set(owners,68);
  // REG-VERIFY-JOIN. A partial word must not be zero-padded for the scanners.
  const rawBytes=model.rawBytes;
  if (includeScans && rawBytes?.length!==4*n) invalidInput('命令バイト');
  new Uint8Array(input.buffer,86*4,n*4).set(rawBytes);
  let p=86+n;
  for (let i=0;i<texts.length;++i) {
    const text=texts[i];
    input[p++]=strings[i]?.users ?? NONE;
    input[p++]=text.length;
    for (let j=0;j<text.length;++j) chars[2*p+j]=text.charCodeAt(j);
    p+=(text.length+1)>>>1;
  }
  const count=texts.length;
  const {out,scans}=requireAutoBatch('auto_verify_candidate','hex_auto_verify_candidate',bytes,(verify,buffer,ptr)=>{
    const view=new Uint32Array(buffer,ptr,len);
    view.set(input);
    if (verify(ptr,bytes,n,flags,count,len)!==0) return null;
    // REG-VERIFY-JOIN (wasm-auto-verify.test.mjs). The engine reuses
    // the row workspace for the 32/56/64-byte scanner records.
    if (scan && view[17]!==152) return null;
    return {out:view.slice(0,68),scans:scan ? new Uint8Array(buffer,ptr+4*len,152).slice() : null};
  });
  const weight=new Float64Array(out.buffer,56*4,6);
  const result={ field:!!out[15], items:[], proofs:[], verified:false };
  if (scans) result.scans={buffer:scans.buffer,simhashVersion:out[16]>=2 ? 1 : 0};
  if (out[0]) result.items.push(['fn-store-observed',weight[0],{ n:out[0], self:true }]);
  if (out[1]) result.items.push(['fn-numeric',weight[1],{ n:out[1] }]);
  if (out[2]) {
    const fields=[];
    for (let i=0;i<out[2] && i<6;++i) {
      const q=20+6*i;
      fields.push({ base:reg(out[q]), offset:out[q+1]|0, kind:out[q+2]===1 ? 'sub' : 'add',
        clamped:!!out[q+3], loadAddr:model.instructions[out[q+4]].address,
        storeAddr:model.instructions[out[q+5]].address });
    }
    const clamped=!!out[3];
    result.items.push([clamped ? 'fn-field-rmw-clamped' : 'fn-field-rmw',weight[2],{ count:out[3] || out[2], fields }]);
    result.proofs.push({ what:'field-rmw', clamped, fields });
  }
  if (weight[4]) {
    const hwCryptoCount=out[10], bitwiseCount=out[14], xorCount=out[11], rotateCount=out[12], hasXorLoop=!!out[13];
    if (hwCryptoCount) {
      result.items.push(['fn-crypto-hw-insn',weight[4],{ hwCryptoCount, bitwiseCount }]);
      result.proofs.push({ what:'crypto-insn', hwCryptoCount, bitwiseCount });
    } else {
      result.items.push(['fn-crypto-bitwise',weight[4],{ bitwiseCount, bitwiseRatio:weight[5], xorCount, rotateCount, hasXorLoop }]);
      result.proofs.push({ what:'crypto-bitwise', bitwiseCount, xorCount, rotateCount, hasXorLoop });
    }
  }
  if (out[6]) {
    const detail={ value:Number(wide(out,4)), count:out[6], text:texts[out[7]], constants:out[8],
      hasArithmetic:!!out[9], arithmeticInsns:out[9] };
    result.verified=detail.hasArithmetic;
    result.items.push([detail.hasArithmetic ? 'fn-formula-verified' : 'fn-formula-imm-match',weight[3],detail]);
    result.proofs.push({ what:detail.hasArithmetic ? 'formula' : 'formula-imm-only', ...detail });
  }
  return result;
}

// Keep the purpose wire vocabulary synchronized with the verifier ABI.
export const verifyCodes = {
  kind:name=>KIND.indexOf(name),
  op:name=>OP.indexOf(name),
  origin:name=>name ? ORIGIN.indexOf(name) : 0,
};
