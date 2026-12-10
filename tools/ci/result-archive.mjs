// Strict non-executing artifact reader. A protected producer uploads exactly
// result.json; ambiguity, Zip64, encryption and unexpected files are rejected.
import * as zlib from 'node:zlib';
const {inflateRawSync} = zlib;
const MAX_ARCHIVE=256*1024*1024, MAX_RESULT=128*1024*1024;
const CRC_TABLE=(()=>{const t=new Uint32Array(256);for(let i=0;i<256;i++){let c=i;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0);t[i]=c>>>0;}return t;})();
function crc32(bytes){
 if(typeof zlib.crc32==='function')return zlib.crc32(bytes)>>>0;
 let c=0xffffffff;
 for(let i=0;i<bytes.length;i++)c=CRC_TABLE[(c^bytes[i])&0xff]^(c>>>8);
 return (c^0xffffffff)>>>0;
}
export function extractResultArchive(zip,{maxResult=MAX_RESULT}={}){
 if(!Buffer.isBuffer(zip)||zip.length<22||zip.length>MAX_ARCHIVE||
    !Number.isSafeInteger(maxResult)||maxResult<1||maxResult>MAX_RESULT)throw Error('invalid archive limits');
 const u16=o=>zip.readUInt16LE(o),u32=o=>zip.readUInt32LE(o);
 let end=-1;
 for(let i=zip.length-22;i>=Math.max(0,zip.length-65557);i--){
  if(u32(i)===0x06054b50&&i+22+u16(i+20)===zip.length){end=i;break;}
 }
 if(end<0||u16(end+4)!==0||u16(end+6)!==0||u16(end+8)!==1||u16(end+10)!==1)throw Error('archive must contain exactly one file');
 const centralSize=u32(end+12),central=u32(end+16);
 if(centralSize<46||central+centralSize!==end||u32(central)!==0x02014b50)throw Error('invalid central directory');
 const flags=u16(central+8),method=u16(central+10),crc=u32(central+16),compressed=u32(central+20),size=u32(central+24);
 const nameLen=u16(central+28),extraLen=u16(central+30),commentLen=u16(central+32),local=u32(central+42);
 const name=Buffer.from('result.json');
 if((flags&~0x0808)!==0||![0,8].includes(method)||size>maxResult||compressed>MAX_ARCHIVE||
    u16(central+34)!==0||local!==0||centralSize!==46+nameLen+extraLen+commentLen||
    nameLen!==name.length||!zip.subarray(central+46,central+46+nameLen).equals(name))throw Error('unsupported archive entry');
 if(central<30||u32(local)!==0x04034b50||u16(local+6)!==flags||u16(local+8)!==method||u16(local+26)!==nameLen||
    !zip.subarray(local+30,local+30+nameLen).equals(name))throw Error('local entry mismatch');
 const start=local+30+nameLen+u16(local+28),finish=start+compressed;
 if(start>central||finish>central)throw Error('truncated archive payload');
 if(flags&8){
  const len=central-finish,base=finish+(len===16?4:0);
  if(![12,16].includes(len)||(len===16&&u32(finish)!==0x08074b50)||
      u32(base)!==crc||u32(base+4)!==compressed||u32(base+8)!==size)throw Error('invalid data descriptor');
 }else if(finish!==central||u32(local+14)!==crc||u32(local+18)!==compressed||u32(local+22)!==size)throw Error('local sizes mismatch');
 const raw=zip.subarray(start,finish);
 const bytes=method===0?Buffer.from(raw):inflateRawSync(raw,{maxOutputLength:maxResult});
 if(bytes.length!==size||crc32(bytes)!==crc)throw Error('archive content integrity failure');
 return bytes;
}
