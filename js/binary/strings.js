import * as hexEngineBridge from '../core/hex-engine-bridge.js';
import { autoWasmRequired } from '../core/wasm-telemetry.js';
import './elf-string-window.js';

export const { programStringWindow, interpreterFilter } = globalThis.HexElfStringWindows;

function printableCodePoint(cp) {
  if (cp === 9) return true;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false;
  if (cp >= 0xd800 && cp <= 0xdfff) return false;
  return cp <= 0x10ffff;
}
const FATAL_DECODERS = { utf8: null, utf16le: null, utf16be: null };
function getFatalDecoder(encoding) {
  let dec = FATAL_DECODERS[encoding];
  if (!dec) {
    const label = encoding === 'utf16le' ? 'utf-16le' : encoding === 'utf16be' ? 'utf-16be' : 'utf-8';
    dec = new TextDecoder(label, { fatal: true });
    FATAL_DECODERS[encoding] = dec;
  }
  return dec;
}
function utf8AtPacked(bytes, p, end) {
  const b0 = bytes[p];
  if (b0 < 0x80) return (b0 << 3) | 1;
  let n, min, cp;
  if (b0 >= 0xc2 && b0 <= 0xdf) { n = 2; min = 0x80; cp = b0 & 0x1f; }
  else if (b0 >= 0xe0 && b0 <= 0xef) { n = 3; min = 0x800; cp = b0 & 0x0f; }
  else if (b0 >= 0xf0 && b0 <= 0xf4) { n = 4; min = 0x10000; cp = b0 & 0x07; }
  else return -1;
  if (p + n > end) return -1;
  for (let i = 1; i < n; i++) { const b = bytes[p + i]; if ((b & 0xc0) !== 0x80) return -1; cp = (cp << 6) | (b & 0x3f); }
  if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
  return (cp << 3) | n;
}
function utf16AtPacked(bytes, p, end, be) {
  if (p + 2 > end) return -1;
  const u = be ? (bytes[p] << 8) | bytes[p + 1] : bytes[p] | (bytes[p + 1] << 8);
  if (u >= 0xd800 && u <= 0xdbff) {
    if (p + 4 > end) return -1;
    const v = be ? (bytes[p + 2] << 8) | bytes[p + 3] : bytes[p + 2] | (bytes[p + 3] << 8);
    if (v < 0xdc00 || v > 0xdfff) return -1;
    return ((0x10000 + ((u - 0xd800) << 10) + (v - 0xdc00)) << 3) | 4;
  }
  if (u >= 0xdc00 && u <= 0xdfff) return -1;
  return (u << 3) | 2;
}
function finiteOption(value,fallback){
  const candidate=value===0?0:(value||fallback), n=Number(candidate);
  return Number.isFinite(n)?n:fallback;
}
function resultLimitOption(value){
  const raw=typeof value==='number'&&Number.isFinite(value)?value:200_000;
  return Math.max(1,Math.min(1_000_000,Math.floor(raw)));
}
function chooseUtf16Encodings(image,option){
  if(option===false) return [];
  if(option==='be'||option==='utf16be'||option==='utf-16be') return ['utf16be'];
  if(option==='le'||option==='utf16le'||option==='utf-16le') return ['utf16le'];
  if(option==='both') return ['utf16le','utf16be'];
  return [image?.endian==='big'?'utf16be':'utf16le'];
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
            try { text = getFatalDecoder(encoding).decode(raw); } catch { continue; }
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
            try { text = getFatalDecoder(encoding).decode(raw); } catch { continue; }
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
    try { text=getFatalDecoder(encoding).decode(raw); } catch { return; }
  }
  const offBig = BigInt(fileOffset);
  out.push({text,encoding,fileOffset:offBig,address:image.offsetToAddress(offBig),byteLength,section});
}

function overlapsSortedRanges(ranges, s, e) {
  if (!ranges || !ranges.length) return null;
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid];
    if (r[1] <= s) lo = mid + 1;
    else if (r[0] >= e) hi = mid - 1;
    else return r;
  }
  return null;
}

function insertSortedRange(ranges, s, e) {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid][0] < s) lo = mid + 1;
    else hi = mid;
  }
  ranges.splice(lo, 0, [s, e]);
}

export function scanUtf16Buffer(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return [];
  const min = Math.max(2, finiteOption(opts.minLength, 4));
  const max = Math.max(min, finiteOption(opts.maxLength, 4096));
  const limit = resultLimitOption(opts.limit);
  const utf16Opt = opts.utf16 === undefined ? 'both' : opts.utf16;
  const encodings = utf16Opt === false ? [] : chooseUtf16Encodings(opts.image || null, utf16Opt);
  if (!encodings.length) return [];
  const excludeRanges = Array.isArray(opts.excludeRanges) && opts.excludeRanges.length
    ? [...opts.excludeRanges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
    : null;
  const windows = opts.interpreter?.wideWindows(opts.base, 0, bytes.length, i => overlapsSortedRanges(excludeRanges, i, i + 1))
    ?? [[0, bytes.length]];
  const candidates = [];
  for (const encoding of encodings) {
    const be = encoding === 'utf16be';
    for (let parity = 0; parity < 2; parity++) for (const [start, end] of windows) {
      let p = start + ((parity - start) & 1);
      while (p + 1 < end) {
        if (excludeRanges) {
          const hitExcl = overlapsSortedRanges(excludeRanges, p, p + 2);
          if (hitExcl) {
            p = hitExcl[1] + ((parity - (hitExcl[1] & 1) + 2) & 1);
            continue;
          }
        }
        const first = utf16AtPacked(bytes, p, end, be);
        if (first < 0 || !printableCodePoint(first >>> 3)) { p += 2; continue; }
        const s = p;
        let q = p, chars = 0, asciiCount = 0, wrongEndianCount = 0;
        while (q + 1 < end && chars < max) {
          const x = utf16AtPacked(bytes, q, end, be);
          if (x < 0 || !printableCodePoint(x >>> 3)) break;
          const cp = x >>> 3;
          if (cp < 0x100) asciiCount++;
          else if ((cp & 0xff) === 0 && (cp >>> 8) >= 0x20 && (cp >>> 8) <= 0x7e) wrongEndianCount++;
          q += x & 7;
          chars++;
        }
        const nullTerm = q + 1 < end && bytes[q] === 0 && bytes[q + 1] === 0;
        const plausible = wrongEndianCount <= asciiCount && (asciiCount >= Math.min(chars, 2) || (nullTerm && chars >= Math.max(3, min)));
        if (chars >= min && plausible && (!excludeRanges || !overlapsSortedRanges(excludeRanges, s, q))) {
          const score = wrongEndianCount > asciiCount ? 0 : (asciiCount * 2 >= chars ? 2 : 1);
          candidates.push({ s, q, encoding, score });
        }
        p = Math.max(chars >= max ? q : q + (q < end ? 2 : 0), p + 2);
      }
    }
  }
  if (!candidates.length) return [];
  candidates.sort((a, b) => (b.score - a.score) || ((b.q - b.s) - (a.q - a.s)) || ((a.s & 1) - (b.s & 1)) || (a.s - b.s) || (a.encoding === 'utf16le' ? -1 : 1));
  const claimed = [];
  const out = [];
  for (let i = 0; i < candidates.length && out.length < limit; i++) {
    const c = candidates[i];
    if (overlapsSortedRanges(claimed, c.s, c.q)) continue;
    const raw = bytes.subarray(c.s, c.q);
    let text;
    try { text = getFatalDecoder(c.encoding).decode(raw); } catch { continue; }
    insertSortedRange(claimed, c.s, c.q);
    // REG-ELF-LOAD-STRINGS: loader-only candidates retain their claim
    // but never spend a ranked slot before the final address sort.
    if (opts.interpreter?.exclude(opts.base + BigInt(c.s), c.q - c.s, true)) continue;
    out.push({ offset: c.s, byteLength: c.q - c.s, text, encoding: c.encoding });
  }
  out.sort((a, b) => a.offset - b.offset);
  return out;
}
