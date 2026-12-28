// @ts-check
// A synchronous batch owns its UTF-8 input and copies all results before
// scratch reset. Never pass line getters or callbacks into a borrowed arena.
import { runAutoBatch } from '../core/wasm-auto-batch.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { lineText } from './ida-style-lines.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
const MAX_BYTES = 8 * 1024 * 1024;

function pack(texts) {
  let length = 0;
  for (const text of texts) {
    length += text.length + 1;
    if (length > MAX_BYTES || text.includes('\0')) return null;
  }
  return encoder.encode(texts.join('\0') + '\0');
}

export function maskLinesWasm(texts, options) {
  const n = texts.length;
  if (!n || n > 65536 || getEngineMode(options) === 'js') return null;
  // TextEncoder repairs lone surrogates. Preserve the original JS spelling
  // in that case, and the compatibility lexer's Unicode whitespace rules.
  if (texts.some(text => /[\uD800-\uDFFF]|[^\S\x00-\x7f]/u.test(text))) return null;
  const input = pack(texts);
  if (!input) return null;
  const size = Math.min(MAX_BYTES, 32*n + 4*input.length + 8192);
  if (24*n + input.length > size) return null;
  return runAutoBatch('ida_mask_lines', 'hex_ida_mask_lines', size, (run, buffer, ptr) => {
    const bytes = new Uint8Array(buffer, ptr, size);
    bytes.set(input, 24*n);
    if (run(ptr,size,n,input.length) !== 0) return null;
    const words = new Uint32Array(buffer, ptr, Math.floor(size/4));
    const read = (off,len) => {
      if (off+len > size) throw new Error('invalid IDA text span');
      return len ? decoder.decode(bytes.subarray(off,off+len)) : '';
    };
    const out = [];
    for (let i=0; i<n; ++i) {
      const k=6*i, offset=words[k+2], count=words[k+3];
      if (count>256 || (offset&7) || offset+count*8>size) return null;
      const lits=[];
      for (let j=offset/4; j<offset/4+count*2; j+=2) lits.push(read(words[j],words[j+1]));
      out.push({
        code:words[k]<24*n+input.length ? texts[i] : read(words[k],words[k+1]),
        lits, cmt:read(words[k+4],words[k+5]),
      });
    }
    return out;
  });
}

export function unusedDefinitionsWasm(texts, definitions, helpers, options) {
  const n = definitions.length;
  if (!n || n > 32768 || getEngineMode(options) === 'js') return null;
  const input=pack(texts);
  if (!input) return null;
  // Names are ASCII identifiers from the two declaration matchers.
  const names=encoder.encode(definitions.map(x=>x.name).join(''));
  const offset=32*n + 4 * 2**Math.ceil(Math.log2(2*n));
  const end=offset+names.length+input.length;
  if (end>MAX_BYTES) return null;
  const size=((end+7)&~7) + (helpers ? 8*Math.ceil(input.length/7) : 0);
  if (size>MAX_BYTES) return null;
  return runAutoBatch('ida_references','hex_ida_references',size,(run,buffer,ptr)=>{
    const words=new Uint32Array(buffer,ptr,8*n);
    const bytes=new Uint8Array(buffer,ptr,size);
    bytes.set(names,offset);
    bytes.set(input,offset+names.length);
    let pos=0;
    for (let i=0; i<n; ++i) {
      const {start,end,name}=definitions[i];
      words.set([start,end,pos,name.length],8*i);
      pos+=name.length;
    }
    if (run(ptr,size,n,names.length,input.length,+helpers)!==0) return null;
    const drop=new Set();
    for (let i=0; i<n; ++i) {
      if (words[8*i+7] > 1) return null;
      if (words[8*i+7]) {
        const {start,end}=definitions[i];
        for (let line=start; line<=end; ++line) drop.add(line);
      }
    }
    return drop;
  });
}

// Materialize user-owned lines before the lease. Only offsets, lengths and
// omission bits cross back. Preserve the exact identity of unchanged rows.
export function cleanupBatchWasm(lines, op, options, hints = null) {
  const n=lines.length;
  if (!n || n>65536 || getEngineMode(options)==='js') return null;
  const texts=lines.map(line=>typeof line==='string'?line:String(line?.text??''));
  if (texts.some(text=>/[\uD800-\uDFFF]|[^\S\x00-\x7f]/u.test(text))) return null;
  const input=pack(texts);
  if (!input || 12*n+input.length>MAX_BYTES) return null;
  const flags=Uint32Array.from(lines,line=>op===8?(line.indent<<5):op===6?(line.stackSlot?4:0):typeof line==='string'?3:(line?.indent??0)===0?1:0);
  const size=Math.min(MAX_BYTES,65536+160*n+20*input.length);
  const domain=op===15 || op===16 ? 'ida_references' : op===7?'ida_layouts':op===1?'ida_aliases':'ida_types';
  const batch=runAutoBatch(domain,'hex_ida_cleanup',size,(run,buffer,ptr)=>{
    const words=new Uint32Array(buffer,ptr,3*n);
    const bytes=new Uint8Array(buffer,ptr,size);
    for (let i=0;i<n;++i) words[i*3]=flags[i];
    bytes.set(input,12*n);
    const head=run(ptr,size,n,input.length,op);
    if (head<0 || (op!==7 && op!==11 && head)) return null;
    const layouts=head?readLayouts(bytes,head,n,12*n+input.length):[];
    const changes=[];
    let loop=false;
    for (let i=0;i<n;++i) {
      const off=words[3*i],len=words[3*i+1],drop=words[3*i+2];
      if (drop>(op===7?15:7) || off<12*n || off+len>size) return null;
      if (drop&8) loop=true;
      if (drop&2) changes.push([i,undefined]);
      if (drop&1) changes.push([i,null]);
      else if (off>=12*n+input.length) changes.push([i,decoder.decode(bytes.subarray(off,off+len))]);
      if (drop&4) changes.push([i+1,undefined]);
    }
    return {changes,layouts,loop};
  });
  if (!batch) return null;
  if (hints && op===7) hints.loop=batch.loop;
  const {changes,layouts}=batch;
  if (op===11) return layouts.map(item=>item.layout);
  if (!changes.length && !layouts.length) return lines;
  const out=[];
  let next=0;
  for (const [i,text] of changes) {
    while (next<i) out.push(lines[next++]);
    if (text===undefined) {
      const inc='#include <string.h>';
      out.push(lines.some(x=>x && typeof x==='object')?{kind:'decl',indent:0,text:inc,row:null,addr:null,note:null}:inc);
      continue;
    }
    const row=lines[next++];
    if (text!=null) out.push(typeof row==='string'?text:{...row,text});
  }
  while (next<n) out.push(lines[next++]);
  return layouts.length?insertLayouts(out,layouts,options):out;
}

export function mergeLayoutsWasm(left,right,options) {
  if (left===right) return left;
  const fields=[...left.fields,...right.fields].map(f=>f.offset+' '+f.size+' '+f.kind);
  const result=cleanupBatchWasm(fields,11,options);
  return result ? result[0] ?? left : null;
}

function readLayouts(bytes,offset,n,inputEnd) {
  const words=new Uint32Array(bytes.buffer,bytes.byteOffset,bytes.length>>>2);
  const read=(pos,len)=>{
    if (pos<12*n || pos+len>bytes.length) throw new RangeError('invalid layout text');
    return decoder.decode(bytes.subarray(pos,pos+len));
  };
  const out=[];
  while (offset) {
    if (offset<inputEnd || (offset&7) || offset+60>bytes.length) throw new RangeError('invalid layout record');
    const k=offset/4;
    const [next,before,after,param,name,nlen,alias,alen,td,tlen,hash,count,start,sites,total]=words.subarray(k,k+15);
    if (before>=n || after>=n || count<2 || count>256 || (start&7) || start<inputEnd ||
        start+count*16>bytes.length || (next && next<=offset)) throw new RangeError('invalid layout spans');
    const hash8=hash.toString(16).padStart(8,'0');
    const fields=[];
    let byteSize=0;
    for (let i=0;i<count;++i) {
      const [pos,size,kind]=words.subarray(start/4+4*i,start/4+4*i+3);
      if (pos<byteSize || ![1,2,4,8,16].includes(size)) throw new RangeError('invalid field extent');
      fields.push({offset:pos,size,kind:String.fromCharCode(kind),name:'f'+pos.toString(16)});
      byteSize=pos+size;
    }
    const calls=[];
    if (total && (sites<inputEnd || (sites&7) || sites+16*total>bytes.length)) throw new RangeError('invalid call sites');
    for (let j=0;j<total;++j) {
      const [name,length,index]=words.subarray(sites/4+4*j,sites/4+4*j+3);
      const calleeName=read(name,length);
      calls.push({calleeName,calleeAddrHex:/^sub_([0-9a-f]+)$/i.exec(calleeName)?.[1]?.toLowerCase()??null,argIdx:index});
    }
    out.push({before,after,calls,alias:read(alias,alen),layout:{
      paramIdx:param,paramName:read(name,nlen),hash8,structName:'hex_s_'+hash8,byteSize,fields,typedefText:read(td,tlen),
    }});
    offset=next;
  }
  return out;
}

function insertLayouts(lines,layouts,options) {
  const obj=typeof lines[0]==='object';
  const lead=!obj || lines.some(line=>/^\s+\S/.test(line?.text));
  const make=(text,indent)=>{
    if (lead) text='    '.repeat(indent)+text;
    return obj?{text,kind:'decl',indent}:text;
  };
  const definitions=new Set(), inserts=new Map();
  for (const {after,alias,layout,calls} of layouts) {
    const row=lines[after];
    const indent=row?.indent || Math.max(1,Math.round((/^\s*/.exec(obj?row.text:row)?.[0].length??0)/4));
    let group=inserts.get(after);
    if (!group) inserts.set(after,group=[]);
    group.push(make(alias,layout.paramIdx===0xffffffff?indent:1));
    definitions.add(layout.typedefText);
    if (layout.paramIdx!==0xffffffff) options?._nativeLayouts?.push(layout);
    if (options?._nativeLayouts && calls.length) {
      options._nativeLayouts.calleeArgs??=[];
      for (const call of calls) options._nativeLayouts.calleeArgs.push({...layout,...call});
    }
  }
  const out=[];
  for (let i=0;i<lines.length;++i) {
    if (i===layouts[0].before) for (const td of definitions) {
      options?._outInferredTypedefs?.push(td);
      for (const line of td.split('\n')) out.push(make(line,0));
    }
    out.push(lines[i]);
    if (inserts.has(i)) for (const line of inserts.get(i).reverse()) out.push(line);
  }
  return out;
}

// A separate prefix transports debug records. The engine checks identifiers,
// type widths, conflicting layouts, use sites and the function scope. Original
// lines are referenced by index so DWARF never supplies source provenance.
export function debugLayoutsWasm(lines,options) {
  if (!lines.length || getEngineMode(options)==='js') return null;
  const meta=[];
  const display=options.displayDwarf===true && !options.reexecutable;
  const entries=x=>x instanceof Map?x.entries():Object.entries(x??{});
  const add=(name,def,synthetic)=>{
    if (!def || !Array.isArray(def.fields)) return;
    if (display && (def.kind!=='struct' || def.fields.length>256)) return;
    meta.push('D '+name+' '+def.byteSize+(synthetic?' S':''));
    for (const f of def.fields) {
      if (!f) continue;
      meta.push('F '+f.name+' '+f.offset+' '+f.size+' '+(display && f.isBitfield?'bitfield':synthetic?f.kind+f.size:f.type));
    }
  };
  for (const [key,def] of entries(options.dwarfTypes)) add(def?.name??key,def,false);
  for (const [name,p] of entries(options.functionDwarfTypes?.params)) {
    if (!display && p?.structName) meta.push('P '+(p.paramIndex??p.regIdx??4294967289)+' '+name+' '+p.structName+(p.isConst?' C':''));
  }
  for (const [idx,def] of entries(options.inferredParamStructs)) {
    add(def.structName,def,true);
    meta.push('P '+idx+' _ '+def.structName);
  }
  // Lengths and indices travel as data. The engine validates the two
  // DWARF views, scope and the actual emitted signature before renaming.
  const proto=options.functionPrototype, bindings=options.functionDwarfTypes?.params;
  if (options.autoWasm && !options._preserveUserNames && bindings &&
      Array.isArray(proto?.params) && proto.params.length<=8) {
    const field=s=>typeof s==='string' && !s.includes('\x1f')?s:'';
    const index=v=>Number.isInteger(v) && v>=0 && v<8?v:8;
    for (const [i,p] of proto.params.entries()) {
      const binding=bindings instanceof Map?bindings.get(p?.name):bindings[p?.name];
      if (!binding && !display) continue;
      const vars=options._userVars,scope=options._userScope;
      const edited=vars instanceof Map && (vars.has(scope+'a'+(i+1)) || vars.has(scope+'x'+i));
      const flags=(binding?.isPointer===true?1:0)|(binding?.byValIndirect?2:0)|(edited?4:0)|(display && binding?.isConst?8:0);
      meta.push('N '+[i,proto.params.length,index(binding?.paramIndex),index(binding?.regIdx),flags].join(' ')+
        ' '+[proto.name,p?.name,binding?.name,binding?.structName,p?.type].map(field).join('\x1f'));
    }
  }
  const header=meta.length+' '+(display?2:+!!options.reexecutable);
  const input=[header,...meta,...lines];
  const native=cleanupBatchWasm(input,10,options);
  if (!native || native.length!==lines.length) return null;
  const out=[];
  for (let i=0;i<native.length;++i) {
    const line=native[i],obj=typeof line!=='string',text=obj?line.text:line;
    if (line===lines[i] || !text.includes('\n')) {out.push(line);continue;}
    const parts=text.split('\n');
    const anchor=parts[0]==='{'?0:parts.length-1;
    for (let k=0;k<parts.length;++k) {
      const part=parts[k];
      if (!obj) out.push(part);
      else if (k===anchor) out.push({...line,text:part});
      else out.push({kind:'decl',indent:part.startsWith('    ')?1:0,text:part.trimStart()});
    }
  }
  return out;
}

// The plan links signatures to their own braces. Only the caller knows
// the original line objects, addresses and source-map identities.
export function unitPlanWasm(records,lines,options) {
  // REG-IDA-UNIT-MASK: reexecutable units have no host edits between
  // masking and planning. Send raw source once. The display path still
  // supplies masked records after the POSIX arity pass.
  const raw=records==null, n=raw?lines.length:records.length;
  if (!n || n>65536 || getEngineMode(options)==='js') return null;
  const texts=raw?lines.map(lineText):records.map(r=>r.code);
  // REG-IDA-UNIT: JS treats NBSP as a separator in a manual signature.
  // Op 23 handles whitespace after decoding the raw, untrimmed text.
  const invalid=raw?/[\uD800-\uDFFF]/u:/[\uD800-\uDFFF]|[^\S\x00-\x7f]/u;
  if (texts.some(text=>invalid.test(text))) return null;
  const input=pack(texts);
  if (!input || 12*n+input.length>MAX_BYTES) return null;
  const size=Math.min(MAX_BYTES,65536+240*n+4*input.length);
  const flags=raw?Uint32Array.from(lines,line=>{
    if (!line || typeof line!=='object') return 0;
    const {kind,indent}=line;
    return 32 | +(kind==='sig') | (+(kind==='blank')<<1) | (+(kind==='decl')<<2) |
      (Number.isInteger(indent)?64|(indent<<8):0);
  }):Uint32Array.from(records,(r,i)=>{
    const line=lines[i],text=typeof line==='string'?line:line?.text;
    return (r.indent<<8) | +(r.kind==='sig') | (+r.blank<<1) | (+(r.kind==='decl')<<2) |
      (+/^[ \t]+\{\s*$/.test(text)<<5);
  });
  const result=runAutoBatch(raw?'ida_mask_lines':'ida_unit','hex_ida_cleanup',size,(run,buffer,ptr)=>{
    const words=new Uint32Array(buffer,ptr,3*n);
    const bytes=new Uint8Array(buffer,ptr,size);
    for (let i=0;i<n;++i) words[i*3]=flags[i];
    bytes.set(input,n*12);
    if (run(ptr,size,n,input.length,raw?23:14)!==0) return null;
    const read=(pos,len)=>{
      if (pos<12*n+input.length || pos+len>size) throw new RangeError('invalid plan string');
      return decoder.decode(bytes.subarray(pos,pos+len));
    };
    const chunks=[],plans=[],globalTypes=new Map(),changes=[];
    let start=0;
    for (let i=0;i<n;++i) {
      const code=words[3*i],a=words[3*i+1],b=words[3*i+2];
      if (code&1) {
        if (i<start || a<i || a>=b || b>=n) return null;
        plans.push({sig:i-start,open:a-start,close:b-start,guard:!!(code&2),stack:!!(code&4)});
        chunks.push([start,b+1]);
        start=b+1;
        if (code&64) {
          if (words[3*b]!==64) return null;
          changes.push({i,text:read(words[3*b+1],words[3*b+2])});
        }
      } else if (code===32) {
        const global=read(a,b),split=global.indexOf(' ');
        if (split<1) return null;
        globalTypes.set(global.slice(0,split),global.slice(split+1));
      } else if (code===8 || code===16) changes.push({i,kind:code===8?'stmt':'ctrl'});
      else if (code!==0 && code!==64) return null;
    }
    return {chunks,plans,tail:start,globalTypes,changes};
  });
  if (!result) return null;
  const updated=result.changes.length?lines.slice():lines;
  for (const {i,...data} of result.changes) {
    updated[i]=typeof lines[i]==='string'?(data.text??lines[i]):{...lines[i],...data};
  }
  return {...result,lines:updated};
}

// REG-IDA-LIFT-DECISION. Keep the original spelling in JS. Only a boolean
// or an explicit work-budget refusal crosses back. Rejection remains null.
export function liftHintWasm(lines,stackOnly,options) {
  return textHint(lines,stackOnly?18:17,options);
}

export function loopHintWasm(lines,options) {
  return lines.length ? textHint(lines,19,options) : false;
}

export function typedefIndexWasm(lines,options) {
  return lines.length ? textHint(lines,22,options) : 0;
}

function textHint(lines,op,options) {
  if (!lines.length || lines.length>65536 || getEngineMode(options)==='js') return null;
  const texts=lines.map(line=>typeof line==='string'?line:String(line?.text??''));
  if (texts.some(text=>/[\uD800-\uDFFF]|[^\S\x00-\x7f]/u.test(text))) return null;
  const input=pack(texts);
  if (!input) return null;
  const n=lines.length, size=32*n+input.length+8;
  if (size>MAX_BYTES) return null;
  return runAutoBatch(op===22?'ida_typedefs':op===19?'ida_loops':'ida_lift','hex_ida_cleanup',size,(run,buffer,ptr)=>{
    const data=new Uint8Array(buffer,ptr,size);
    data.fill(0,0,12*n);
    data.set(input,12*n);
    const decision=run(ptr,size,n,input.length,op);
    if (op===17 && decision===2) return 'work-budget';
    if (op===22) return Number.isInteger(decision) && decision>=0 && decision<n ? decision : null;
    return decision===0?false:decision===1?true:null;
  });
}

// REG-UNSHOWN-LANDING-PAD. Intern arbitrary row keys and address spellings
// losslessly. The engine decides reachability and excludes terminal calls.
export function unshownWasm(model,map,options) {
  if (getEngineMode(options)==='js') return null;
  const code=model.instructions||[], blocks=model.basicBlocks;
  const n=code.length,m=blocks.length,limit=1024*1024;
  if (!Number.isSafeInteger(n) || n<0 || 2+5*n+2*m>limit) return null;
  const ids=new Map();
  const intern=value=>{
    if (!ids.has(value)) ids.set(value,ids.size+1);
    return ids.get(value);
  };
  const wire=[0,0];
  for (const insn of code) {
    if (!insn || insn.row==null) return null;
    const addr=insn.address, target=insn.branchTarget;
    wire.push(intern(insn.row),addr==null?0:intern(addr.toString()),target==null?0:intern(target.toString()),
      addr==null?0:intern(String(BigInt(addr))),
      (insn.data?1:0)|(insn.isCall?2:0)|(insn.isBranch?4:0)|(insn.isConditional?8:0)|
      (insn.isReturn?16:0)|(insn.isTailCall?32:0));
  }
  const members=[];
  for (const block of blocks) {
    if (!block || block.startRow==null) return null;
    const start=members.length;
    for (const row of block.rows??[]) {
      if (members.length>=limit-wire.length) return null;
      members.push(intern(row));
    }
    wire.push(intern(block.startRow),members.length-start);
  }
  wire[0]=members.length;
  for (const entry of map) for (const addr of entry?.source?.addresses??[]) {
    if (members.length>=limit-wire.length) return null;
    members.push(intern(String(BigInt(addr))));
    ++wire[1];
  }
  const slots=ids.size+1, words=wire.length+members.length+4*slots;
  if (words>limit) return null;
  return runAutoBatch('unshown_entries','hex_auto_structure',4*words,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,words);
    data.set(wire);
    data.set(members,wire.length);
    if (run(ptr,4*words,23,n,m,slots)!==0 || data[0]>n) return null;
    return data[0];
  });
}
