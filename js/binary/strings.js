import { chooseUtf16Encodings } from './string-encoding.js';
import * as hexEngineBridge from '../core/hex-engine-bridge.js';
import { autoWasmRequired } from '../core/wasm-telemetry.js';
import './elf-string-window.js';
import './string-scan-core.js';

export const { programStringWindow, interpreterFilter } = globalThis.HexElfStringWindows;
const { printableCodePoint, utf8AtPacked, utf16AtPacked, overlapsSortedRanges, decodeFatal, scanWideStrings } = globalThis.HexStringScanCore;

function finiteOption(value,fallback){
  const candidate=value===0?0:(value||fallback), n=Number(candidate);
  return Number.isFinite(n)?n:fallback;
}
function resultLimitOption(value){
  const raw=typeof value==='number'&&Number.isFinite(value)?value:200_000;
  return Math.max(1,Math.min(1_000_000,Math.floor(raw)));
}
function fileRange(item, limit){
  const start=Number(item?.fileOffset??0), size=Number(item?.fileSize??0);
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(size)||start<0||size<=0||start>=limit) return null;
  const end=Math.min(limit,start+size);
  return end>start?{start,end}:null;
}
function mergeCoverage(ranges){
  const sorted=ranges.map((x)=>({start:x.start,end:x.end})).sort((a,b)=>a.start-b.start||a.end-b.end), out=[];
  for(const range of sorted){
    const last=out[out.length-1];
    if(!last||range.start>last.end) out.push(range);
    else if(range.end>last.end) last.end=range.end;
  }
  return out;
}
function subtractCoverage(range,coverage){
  const out=[]; let cursor=range.start;
  for(const covered of coverage){
    if(covered.end<=cursor) continue;
    if(covered.start>=range.end) break;
    if(covered.start>cursor) out.push({start:cursor,end:Math.min(covered.start,range.end)});
    if(covered.end>cursor) cursor=Math.min(covered.end,range.end);
    if(cursor>=range.end) break;
  }
  if(cursor<range.end) out.push({start:cursor,end:range.end});
  return out;
}
// #8736: one range per eligible mapping made N sections aliasing the same bytes traverse
// those bytes N times (`seen` only suppressed duplicate results after the work was done,
// so the result cap could never be reached either). The eligible domain is therefore a
// union now: each byte is claimed by the first mapping that covers it in the previous
// emission order (start, then size, then enumeration rank), which keeps attribution
// deterministic and traverses every eligible byte at most once.
function unionizeScanRanges(candidates){
  candidates.sort((a,b)=>a.start-b.start||(a.end-a.start)-(b.end-b.start)||a.rank-b.rank);
  const out=[], claimed=[];
  let cursor=0;
  for(const range of candidates){
    let pos=range.start;
    while(cursor<claimed.length&&claimed[cursor].end<=pos) cursor++;
    for(let i=cursor;i<claimed.length&&claimed[i].start<range.end;i++){
      const covered=claimed[i];
      if(covered.start>pos) out.push({start:pos,end:covered.start,section:range.section});
      if(covered.end>pos) pos=covered.end;
    }
    if(pos<range.end) out.push({start:pos,end:range.end,section:range.section});
    const last=claimed[claimed.length-1];
    if(last&&range.start<=last.end){ if(range.end>last.end) last.end=range.end; }
    else claimed.push({start:range.start,end:range.end});
  }
  return out;
}
function mappedScanRanges(image,byteLength,includeExecutable){
  const sections=Array.isArray(image.sections)?image.sections:[], segments=Array.isArray(image.segments)?image.segments:[];
  if(!sections.length&&!segments.length) return [{start:0,size:byteLength,section:null}];
  const sectionRanges=sections.map((item)=>({item,range:fileRange(item,byteLength)})).filter((x)=>x.range);
  const coverage=mergeCoverage(sectionRanges.map((x)=>x.range));
  const candidates=[];
  let rank=0;
  for(const {item,range} of sectionRanges){
    if(!includeExecutable&&item.perms?.execute) continue;
    candidates.push({start:range.start,end:range.end,section:item.name||null,rank:rank++});
  }
  for(const item of segments){
    if(!includeExecutable&&item.perms?.execute) continue;
    const range=fileRange(item,byteLength); if(!range) continue;
    // #3766: a segment only contributes the file bytes no section already covers.
    for(const gap of subtractCoverage(range,coverage)) candidates.push({start:gap.start,end:gap.end,section:null,rank:rank++});
  }
  const ranges=unionizeScanRanges(candidates).map((range)=>({start:range.start,size:range.end-range.start,section:range.section}));
  ranges.sort((a,b)=>a.start-b.start||a.size-b.size);
  return ranges;
}

export function scanStrings(image, opts = {}) {
  const min=Math.max(2,finiteOption(opts.minLength,4)), max=Math.max(min,finiteOption(opts.maxLength,4096));
  const limit=resultLimitOption(opts.limit), utf16Encodings=chooseUtf16Encodings(image,opts.utf16), includeExecutable=opts.includeExecutable===true;
  const bytes=image.bytes; if(!bytes) return [];
  const ranges=mappedScanRanges(image,bytes.length,includeExecutable);
  const out = [];
  const getEngineMode = hexEngineBridge.getEngineMode;
  const wasmScanStringsFlat = hexEngineBridge.wasmScanStringsFlat;
  const wasmScanStrings = hexEngineBridge.wasmScanStrings;
  if (
    typeof getEngineMode === 'function'
    && getEngineMode(opts) !== 'js'
    && ranges.length > 0
    && bytes instanceof Uint8Array
  ) {
    const wasmOpts = {
      minLength: min,
      maxLength: max,
      limit,
      utf8: true,
      utf16le: utf16Encodings.includes('utf16le'),
      utf16be: utf16Encodings.includes('utf16be'),
      _engine: opts._engine,
    };
    if (typeof wasmScanStringsFlat === 'function') {
      const flat = wasmScanStringsFlat(bytes, ranges, wasmOpts);
      if (flat instanceof Uint32Array) {
        const flatLen = flat.length;
        for (let k = 0; k + 3 < flatLen && out.length < limit; k += 4) {
          const fileOffset = flat[k];
          const byteLength = flat[k + 1];
          const encoding = WASM_ENCODINGS[flat[k + 2]] || 'utf8';
          const rangeIdx = flat[k + 3];
          let text = encoding === 'utf8' && byteLength <= 256
            ? decodeAsciiIfPure(bytes, fileOffset, byteLength)
            : null;
          if (text === null) {
            const raw = bytes.subarray(fileOffset, fileOffset + byteLength);
            try { text = decodeFatal(encoding, raw); } catch { continue; }
          }
          const offBig = BigInt(fileOffset);
          out.push({
            text,
            encoding,
            fileOffset: offBig,
            address: image.offsetToAddress(offBig),
            byteLength,
            section: ranges[rangeIdx]?.section ?? null,
          });
        }
        return out;
      }
    }
    else if (typeof wasmScanStrings === 'function') {
      const spans = wasmScanStrings(bytes, ranges, wasmOpts);
      if (Array.isArray(spans)) {
        for (let i = 0; i < spans.length && out.length < limit; i++) {
          const span = spans[i];
          const fileOffset = span.fileOffset;
          const byteLength = span.byteLength;
          const encoding = span.encoding;
          let text = encoding === 'utf8' && byteLength <= 256
            ? decodeAsciiIfPure(bytes, fileOffset, byteLength)
            : null;
          if (text === null) {
            const raw = bytes.subarray(fileOffset, fileOffset + byteLength);
            try { text = decodeFatal(encoding, raw); } catch { continue; }
          }
          const offBig = BigInt(fileOffset);
          out.push({
            text,
            encoding,
            fileOffset: offBig,
            address: image.offsetToAddress(offBig),
            byteLength,
            section: ranges[span.rangeIdx]?.section ?? null,
          });
        }
        return out;
      }
    }
  }
  // REG-QUERY-STRICT (tests/wasm-query-service.test.mjs): an automatic ARM64
  // request ranks these rows, so a rejected batch must not be decoded in JS.
  if (opts.autoWasm && ranges.length) autoWasmRequired('strings', 'hex_scan_strings');
  const seen = new Set();
  for(const range of ranges){
    if(out.length>=limit) break;
    const start=Math.max(0,range.start), end=Math.min(bytes.length,start+Math.max(0,range.size));
    const claims = opts.interpreter ? [] : null;
    for(let p=start;p<end&&out.length<limit;){
      const b0=bytes[p];
      if(b0<0x80){ if(b0!==9&&(b0<0x20||b0>0x7e)){p++;continue;} }
      else { const first=utf8AtPacked(bytes,p,end); if(first<0||!printableCodePoint(first>>>3)){p++;continue;} }
      const s=p; let q=p, chars=0;
      while(q<end&&chars<max){
        const b=bytes[q];
        if(b<0x80){ if(b!==9&&(b<0x20||b>0x7e)) break; q++; chars++; }
        else { const x=utf8AtPacked(bytes,q,end); if(x<0||!printableCodePoint(x>>>3)) break; q+=x&7; chars++; }
      }
      if(chars>=min) {
        emit(image,out,seen,s,q-s,'utf8',range.section);
        if (claims) claims.push([s, q]);
      }
      p=Math.max(chars>=max?q:q+(q<end?1:0),p+1);
    }
    const windows = opts.interpreter?.wideWindows(opts.base, start, end,
      i => overlapsSortedRanges(claims, i, i + 1)) ?? [[start, end]];
    for(const encoding of utf16Encodings){
      if(out.length>=limit) break;
      const be=encoding==='utf16be';
      for(let parity=0;parity<2&&out.length<limit;parity++) for(const [start,end] of windows){
        let p=start + ((parity - (start & 1) + 2) & 1);
        while(p+1<end&&out.length<limit){
          const first=utf16AtPacked(bytes,p,end,be); if(first<0||!printableCodePoint(first>>>3)){p+=2;continue;}
          const s=p; let q=p, chars=0;
          while(q+1<end&&chars<max){ const x=utf16AtPacked(bytes,q,end,be); if(x<0||!printableCodePoint(x>>>3)) break; q+=x&7; chars++; }
          if(chars>=min) emit(image,out,seen,s,q-s,encoding,range.section);
          p=Math.max(chars>=max?q:q+(q<end?2:0),p+2);
        }
      }
    }
  }
  return out;
}
const WASM_ENCODINGS = ['utf8', 'utf16le', 'utf16be'];
function decodeAsciiIfPure(bytes, fileOffset, byteLength) {
  if (byteLength <= 0 || byteLength > 256) return null;
  const end = fileOffset + byteLength;
  if (fileOffset < 0 || end > bytes.length) return null;
  for (let p = fileOffset; p < end; p++) {
    if (bytes[p] >= 0x80) return null;
  }
  let out = '';
  let p = fileOffset;
  if (byteLength < 16) {
    for (; p < end; p++) out += String.fromCharCode(bytes[p]);
    return out;
  }
  for (; p + 16 <= end; p += 16) {
    out += String.fromCharCode(
      bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3],
      bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7],
      bytes[p + 8], bytes[p + 9], bytes[p + 10], bytes[p + 11],
      bytes[p + 12], bytes[p + 13], bytes[p + 14], bytes[p + 15],
    );
  }
  for (; p + 8 <= end; p += 8) {
    out += String.fromCharCode(
      bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3],
      bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7],
    );
  }
  for (; p < end; p++) out += String.fromCharCode(bytes[p]);
  return out;
}
function emit(image,out,seen,fileOffset,byteLength,encoding,section){
  const key=`${fileOffset}:${encoding}`; if(seen.has(key)) return; seen.add(key);
  let text = encoding === 'utf8' && byteLength <= 256 ? decodeAsciiIfPure(image.bytes, fileOffset, byteLength) : null;
  if (text === null) {
    const raw=image.bytes.subarray(fileOffset,fileOffset+byteLength);
    try { text=decodeFatal(encoding, raw); } catch { return; }
  }
  const offBig = BigInt(fileOffset);
  out.push({text,encoding,fileOffset:offBig,address:image.offsetToAddress(offBig),byteLength,section});
}

export function scanUtf16Buffer(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return [];
  const min = Math.max(2, finiteOption(opts.minLength, 4));
  const max = Math.max(min, finiteOption(opts.maxLength, 4096));
  const limit = resultLimitOption(opts.limit);
  const utf16Opt = opts.utf16 === undefined ? 'both' : opts.utf16;
  const encodings = utf16Opt === false ? [] : chooseUtf16Encodings(opts.image || null, utf16Opt);
  if (!encodings.length) return [];
  return scanWideStrings(bytes, encodings, min, max, limit, opts.excludeRanges, opts.interpreter, opts.base, 'resident');
}
