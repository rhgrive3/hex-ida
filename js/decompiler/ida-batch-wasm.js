// @ts-check
// A synchronous batch owns its UTF-8 input and copies all results before
// scratch reset. Never pass line getters or callbacks into a borrowed arena.
import { runAutoBatch } from '../core/wasm-auto-batch.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';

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
