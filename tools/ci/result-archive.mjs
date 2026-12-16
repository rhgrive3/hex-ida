// Strict non-executing artifact reader. A protected producer uploads exactly
// result.json; ambiguity, Zip64, encryption and unexpected files are rejected.
import * as zlib from 'node:zlib';
const {inflateRawSync} = zlib;
// Shared size bounds for downloaded artifact ZIPs and the extracted result.
// verify-receipt.mjs and read-authenticated-result.mjs reuse these values.
export const MAX_ARCHIVE_BYTES=256*1024*1024, MAX_RESULT_BYTES=128*1024*1024;
// ZIP record signatures (APPNOTE.TXT 4.3.x), read little-endian.
const EOCD_SIG=0x06054b50, CENTRAL_SIG=0x02014b50, LOCAL_SIG=0x04034b50, DESCRIPTOR_SIG=0x08074b50;
// Fixed-size record prefixes: end of central directory, central directory
// file header, local file header. The EOCD may be followed by a comment of at
// most 0xffff bytes, which bounds the backwards signature search.
const EOCD_LEN=22, CENTRAL_LEN=46, LOCAL_LEN=30, MAX_EOCD_COMMENT=0xffff;
// Only general-purpose bits 3 (data descriptor follows) and 11 (UTF-8 name)
// are accepted; encryption (bit 0) and every other feature bit is rejected.
const ALLOWED_FLAGS=0x0808, FLAG_DATA_DESCRIPTOR=0x0008;
const METHOD_STORED=0, METHOD_DEFLATE=8;
const CRC_TABLE=(()=>{const t=new Uint32Array(256);for(let i=0;i<256;i++){let c=i;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0);t[i]=c>>>0;}return t;})();
function crc32(bytes){
 if(typeof zlib.crc32==='function')return zlib.crc32(bytes)>>>0;
 let c=0xffffffff;
 for(let i=0;i<bytes.length;i++)c=CRC_TABLE[(c^bytes[i])&0xff]^(c>>>8);
 return (c^0xffffffff)>>>0;
}
export function extractResultArchive(zip,{maxResult=MAX_RESULT_BYTES}={}){
 if(!Buffer.isBuffer(zip)||zip.length<EOCD_LEN||zip.length>MAX_ARCHIVE_BYTES||
    !Number.isSafeInteger(maxResult)||maxResult<1||maxResult>MAX_RESULT_BYTES)throw Error('invalid archive limits');
 const u16=o=>zip.readUInt16LE(o),u32=o=>zip.readUInt32LE(o);
 // The EOCD must end exactly at the last byte (its comment length included).
 let end=-1;
 for(let i=zip.length-EOCD_LEN;i>=Math.max(0,zip.length-EOCD_LEN-MAX_EOCD_COMMENT);i--){
  if(u32(i)===EOCD_SIG&&i+EOCD_LEN+u16(i+20)===zip.length){end=i;break;}
 }
 // Single-disk archive with exactly one entry.
 if(end<0||u16(end+4)!==0||u16(end+6)!==0||u16(end+8)!==1||u16(end+10)!==1)throw Error('archive must contain exactly one file');
 const centralSize=u32(end+12),central=u32(end+16);
 if(centralSize<CENTRAL_LEN||central+centralSize!==end||u32(central)!==CENTRAL_SIG)throw Error('invalid central directory');
 const flags=u16(central+8),method=u16(central+10),crc=u32(central+16),compressed=u32(central+20),size=u32(central+24);
 const nameLen=u16(central+28),extraLen=u16(central+30),commentLen=u16(central+32),local=u32(central+42);
 const name=Buffer.from('result.json');
 // u16(central+34) is the entry's starting disk number; the only local header
 // must start at offset 0, so no bytes can be prepended to the archive.
 if((flags&~ALLOWED_FLAGS)!==0||![METHOD_STORED,METHOD_DEFLATE].includes(method)||size>maxResult||compressed>MAX_ARCHIVE_BYTES||
    u16(central+34)!==0||local!==0||centralSize!==CENTRAL_LEN+nameLen+extraLen+commentLen||
    nameLen!==name.length||!zip.subarray(central+CENTRAL_LEN,central+CENTRAL_LEN+nameLen).equals(name))throw Error('unsupported archive entry');
 if(central<LOCAL_LEN||u32(local)!==LOCAL_SIG||u16(local+6)!==flags||u16(local+8)!==method||u16(local+26)!==nameLen||
    !zip.subarray(local+LOCAL_LEN,local+LOCAL_LEN+nameLen).equals(name))throw Error('local entry mismatch');
 const start=local+LOCAL_LEN+nameLen+u16(local+28),finish=start+compressed;
 if(start>central||finish>central)throw Error('truncated archive payload');
 if(flags&FLAG_DATA_DESCRIPTOR){
  // Descriptor is crc/compressed/size (12 bytes), optionally signed (16 bytes),
  // and must fill the gap up to the central directory exactly.
  const len=central-finish,base=finish+(len===16?4:0);
  if(![12,16].includes(len)||(len===16&&u32(finish)!==DESCRIPTOR_SIG)||
      u32(base)!==crc||u32(base+4)!==compressed||u32(base+8)!==size)throw Error('invalid data descriptor');
 }else if(finish!==central||u32(local+14)!==crc||u32(local+18)!==compressed||u32(local+22)!==size)throw Error('local sizes mismatch');
 const raw=zip.subarray(start,finish);
 const bytes=method===METHOD_STORED?Buffer.from(raw):inflateRawSync(raw,{maxOutputLength:maxResult});
 if(bytes.length!==size||crc32(bytes)!==crc)throw Error('archive content integrity failure');
 return bytes;
}
