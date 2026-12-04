// Small self-contained DEX builders; no production parser/validator is used here.
import { applyDexIntegrity } from './dex-integrity.mjs';
export function uleb(value) {
  let n = BigInt(value), out = [];
  do { const b = Number(n & 127n); n >>= 7n; out.push(b | (n ? 128 : 0)); } while (n);
  return out;
}
export function sleb(value) {
  let n = BigInt(value), out = [];
  for (;;) { const b = Number(n & 127n); n >>= 7n; const done = (n === 0n && !(b & 64)) || (n === -1n && (b & 64)); out.push(b | (done ? 0 : 128)); if (done) return out; }
}
export function dexMethod(words = [0x000e], options = {}) {
  const codeOff = 4, start = codeOff + 16;
  const tries = options.tries ?? [];
  const pad = tries.length && words.length % 2 ? 2 : 0;
  const handlers = options.handlers ?? [];
  const bytes = new Uint8Array(start + words.length * 2 + pad + tries.length * 8 + handlers.length + (options.extra ?? 0));
  const v = new DataView(bytes.buffer);
  v.setUint16(codeOff, options.registers ?? 8, true);
  v.setUint16(codeOff + 2, options.ins ?? 0, true);
  v.setUint16(codeOff + 4, options.outs ?? 5, true);
  v.setUint16(codeOff + 6, options.triesSize ?? tries.length, true);
  v.setUint32(codeOff + 12, words.length, true);
  words.forEach((w, i) => v.setUint16(start + i * 2, w, true));
  const triesStart = start + words.length * 2 + pad;
  tries.forEach((t, i) => { const p = triesStart + i * 8; v.setUint32(p, t.start, true); v.setUint16(p + 4, t.count, true); v.setUint16(p + 6, t.handlerOff, true); });
  bytes.set(handlers, triesStart + tries.length * 8);
  const fields = options.fields ?? [{ classType:'LTest;', type:'I', name:'x' }];
  const classes = options.classes ?? (() => {
    const staticFields = [], instanceFields = [];
    for (let fieldIdx = 0; fieldIdx < fields.length; fieldIdx++) {
      const field = fields[fieldIdx];
      let staticUse = false, instanceUse = false;
      for (let i = 0; i + 1 < words.length; i++) {
        const opcode = words[i] & 0xff;
        if (words[i + 1] !== fieldIdx) continue;
        if (opcode >= 0x60 && opcode <= 0x6d) staticUse = true;
        else if (opcode >= 0x52 && opcode <= 0x5f) instanceUse = true;
      }
      const isStatic = field.static ?? (staticUse && !instanceUse ? true : instanceUse && !staticUse ? false : true);
      (isStatic ? staticFields : instanceFields).push({ fieldIdx, accessFlags:field.flags ?? (isStatic ? 9 : 1) });
    }
    return [{ classType:'LTest;', staticFields, instanceFields, directMethods:[{ methodIdx:0, codeOff, accessFlags:9 }], virtualMethods:[] }];
  })();
  return {
    moduleId: 'managed-mod:medium-dex', vmSpecEdition: 'dalvik-dex-039', rawBytes: bytes,
    strings: options.strings ?? [''], types: options.types ?? ['LTest;'],
    fields,
    methods: options.methods ?? [{ name:'m', classType:'LTest;', proto:{ params:[], returnType:'V' } }],
    classes,
  };
}

export function buildDex(options = {}) {
  const fields = options.fields ?? [{ classType:'LTest;', type:'I', name:'x' }];
  const inputMethods = options.methods ?? [{ classType:'LTest;', name:'foo', returnType:'V', params:[], flags:9, words:[0x000e] }];
  // class_defs are ordered by class type index (descriptor order) unless rawOrder.
  const classNames = options.rawOrder === true ? (options.classNames ?? ['LTest;']) : [...(options.classNames ?? ['LTest;'])].sort();
  const typeNames = [...new Set([...classNames, ...fields.flatMap(f => [f.classType, f.type]), ...inputMethods.flatMap(m => [m.classType, m.returnType, ...(m.params ?? [])])])].sort();
  const shorty = m => [m.returnType, ...(m.params ?? [])].map(t => /^[L[]/.test(t) ? 'L' : t).join('');
  const strings = [...new Set([...typeNames, ...fields.map(f => f.name), ...inputMethods.flatMap(m => [m.name, m.shorty ?? shorty(m)]), ...(options.strings ?? [])])].sort();
  const si = s => strings.indexOf(s), ti = s => typeNames.indexOf(s);
  // DEX requires method_ids sorted by (class, name, proto). Sort a copy; an
  // already-sorted input keeps its indices.
  const cmpList = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { if (i >= a.length) return -1; if (i >= b.length) return 1; if (a[i] !== b[i]) return a[i] - b[i]; } return 0; };
  // `rawOrder` keeps input order (one proto per method) for tests that build
  // deliberately mis-ordered identity tables.
  const raw = options.rawOrder === true;
  const methods = raw ? inputMethods.slice() : inputMethods.map((m, i) => ({ m, i })).sort((a, b) =>
    (ti(a.m.classType) - ti(b.m.classType)) || (si(a.m.name) - si(b.m.name))
    || cmpList([ti(a.m.returnType), ...(a.m.params ?? []).map(ti)], [ti(b.m.returnType), ...(b.m.params ?? []).map(ti)]) || (a.i - b.i)).map(({ m }) => m);
  const data = new Uint8Array(65536), v = new DataView(data.buffer), maps = [[0,1,0]], layout = {};
  let pos = 0x70;
  const align = () => { pos = Math.ceil(pos / 4) * 4; };
  const emit = a => { const p = pos; data.set(a, pos); pos += a.length; return p; };
  const reserve = (name, type, count, width, header) => { if (!count) return 0; align(); const p = pos; pos += count * width; v.setUint32(header,count,true); v.setUint32(header+4,p,true); maps.push([type,count,p]); layout[name]=p; return p; };
  reserve('strings',1,strings.length,4,56); reserve('types',2,typeNames.length,4,64);
  // DEX requires proto_ids to be unique and sorted by (return type, parameter
  // type list); methods share one proto per distinct signature.
  const protoKeyOf = m => [ti(m.returnType), ...(m.params ?? []).map(ti)];
  const protoKeys = [];
  for (const m of methods) { const k = protoKeyOf(m); if (raw || !protoKeys.some(x => x.join() === k.join())) protoKeys.push(k); }
  if (!raw) protoKeys.sort((a, b) => { if (a[0] !== b[0]) return a[0] - b[0]; for (let i = 1; i < Math.max(a.length, b.length); i++) { if (i >= a.length) return -1; if (i >= b.length) return 1; if (a[i] !== b[i]) return a[i] - b[i]; } return 0; });
  const protoIndexOf = m => raw ? methods.indexOf(m) : protoKeys.findIndex(k => k.join() === protoKeyOf(m).join());
  const protoOwner = raw ? methods.slice() : protoKeys.map(k => methods.find(m => protoKeyOf(m).join() === k.join()));
  reserve('protos',3,protoKeys.length,12,72); reserve('fields',4,fields.length,8,80);
  reserve('methods',5,methods.length,8,88); reserve('classes',6,classNames.length,32,96);
  align(); const dataStart = pos;
  const stringStart = pos;
  strings.forEach((s,i) => {
    // This test builder deliberately needs only ASCII descriptor/name strings.
    const off = emit([...uleb(s.length), ...new TextEncoder().encode(s), 0]);
    v.setUint32(layout.strings+i*4,off,true);
  });
  maps.push([0x2002,strings.length,stringStart]); layout.stringDataEnd=pos;
  // Padding is kept available for malformed-reference tests, outside the map's declared items.
  emit(new Uint8Array(16));
  const paramsOffsets=[]; let paramStart=null, paramCount=0;
  for (const m of methods) {
    if (!(m.params ?? []).length) { paramsOffsets.push(0); continue; }
    align(); if (paramStart===null) paramStart=pos;
    const p=pos; v.setUint32(pos,m.params.length,true); pos+=4;
    for (const t of m.params) { v.setUint16(pos,ti(t),true); pos+=2; }
    align(); paramsOffsets.push(p); paramCount++;
  }
  if(paramCount) maps.push([0x1001,paramCount,paramStart]);
  const codeOffsets=[]; let codeStart=null, codeCount=0;
  for(const m of methods) {
    if(m.words==null) {codeOffsets.push(0);continue;}
    align(); if(codeStart===null) codeStart=pos;
    const p=pos; codeOffsets.push(p); pos+=16;
    v.setUint16(p,m.registers ?? 8,true); v.setUint16(p+2,m.ins ?? ((m.flags??9)&8?0:1)+(m.params??[]).reduce((a,t)=>a+(t==='J'||t==='D'?2:1),0),true);
    v.setUint16(p+4,m.outs ?? 5,true); v.setUint32(p+12,m.words.length,true);
    for(const w of m.words) {v.setUint16(pos,w,true);pos+=2;} codeCount++;
  }
  if(codeCount) maps.push([0x2001,codeCount,codeStart]);
  layout.codeOffsets=codeOffsets;
  let classDataStart=null; layout.classData=[];
  classNames.forEach((name,index) => {
    if(classDataStart===null) classDataStart=pos;
    const start=pos; layout.classData.push(start);
    const ownedFields=fields.map((f,i)=>({f,i})).filter(({f})=>f.owner==null?f.classType===name:f.owner===name);
    const statics=ownedFields.filter(({f})=>f.static!==false), instances=ownedFields.filter(({f})=>f.static===false);
    const ownedMethods=methods.map((m,i)=>({m,i})).filter(({m})=>m.defined!==false && m.classType===name);
    const isVirtual = (m) => m.virtual != null ? Boolean(m.virtual) : (((m.flags ?? 9) & 0x1000a) === 0);
    const direct=ownedMethods.filter(({m})=>!isVirtual(m)), virtual=ownedMethods.filter(({m})=>isVirtual(m));
    emit([...uleb(statics.length),...uleb(instances.length),...uleb(direct.length),...uleb(virtual.length)]);
    for(const list of [statics,instances]) {let previous=0; for(const {f,i}of list){emit([...uleb(i-previous),...uleb(f.flags??(f.static===false?1:9))]);previous=i;}}
    for(const list of [direct,virtual]) {let previous=0; for(const {m,i}of list){emit([...uleb(i-previous),...uleb(m.flags??9),...uleb(codeOffsets[i])]);previous=i;}}
    const p=layout.classes+index*32; v.setUint32(p,ti(name),true);v.setUint32(p+4,1,true);v.setUint32(p+8,0xffffffff,true);v.setUint32(p+16,0xffffffff,true);v.setUint32(p+24,start,true);
  });
  if(classNames.length) maps.push([0x2000,classNames.length,classDataStart]);
  align(); const mapOff=pos; maps.push([0x1000,1,mapOff]); v.setUint32(pos,maps.length,true);pos+=4;
  for(const[type,size,off]of maps){v.setUint16(pos,type,true);v.setUint32(pos+4,size,true);v.setUint32(pos+8,off,true);pos+=12;}
  layout.mapOff=mapOff;layout.maps=maps;layout.dataStart=dataStart;layout.stringsList=strings;layout.typesList=typeNames;
  typeNames.forEach((s,i)=>v.setUint32(layout.types+i*4,si(s),true));
  fields.forEach((f,i)=>{const p=layout.fields+i*8;v.setUint16(p,ti(f.classType),true);v.setUint16(p+2,ti(f.type),true);v.setUint32(p+4,si(f.name),true);});
  protoOwner.forEach((m,i)=>{const p=layout.protos+i*12;v.setUint32(p,si(m.shorty??shorty(m)),true);v.setUint32(p+4,ti(m.returnType),true);v.setUint32(p+8,paramsOffsets[methods.indexOf(m)],true);});
  methods.forEach((m,i)=>{const p=layout.methods+i*8;v.setUint16(p,ti(m.classType),true);v.setUint16(p+2,protoIndexOf(m),true);v.setUint32(p+4,si(m.name),true);});
  data.set([100,101,120,10,48,51,57,0]);v.setUint32(32,pos,true);v.setUint32(36,0x70,true);v.setUint32(40,0x12345678,true);v.setUint32(52,mapOff,true);v.setUint32(104,pos-dataStart,true);v.setUint32(108,dataStart,true);
  return { bytes:applyDexIntegrity(data.slice(0,pos)), layout };
}
