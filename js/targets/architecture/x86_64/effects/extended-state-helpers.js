import { x86EffectiveAddressExpression } from './addressing.js';
import { hasReceiverRevalidatedX86Row } from '../receiver-provenance.js';

const familyOf = (instruction, family) => String(
  family || instruction?.instructionFamily || instruction?.opcodeName || instruction?.mnemonic || '',
).toLowerCase();

export const X87_FAMILIES = new Set([
  'fld','fld1','fldz','fldl2e','fldl2t','fldlg2','fldln2','fldpi','fild','fbld',
  'fst','fstp','fist','fistp','fisttp','fbstp','fstpnce',
  'fadd','faddp','fiadd','fsub','fsubp','fisub','fsubr','fsubrp','fisubr',
  'fmul','fmulp','fimul','fdiv','fdivp','fidiv','fdivr','fdivrp','fidivr',
  'fcom','fcomp','fcompp','fucom','fucomp','fucompp','ficom','ficomp','ftst','fxam',
  'fcomi','fcompi','fcomip','fucomi','fucompi','fucomip',
  'fcmovb','fcmovbe','fcmove','fcmovnb','fcmovnbe','fcmovne','fcmovnu','fcmovu',
  'fcos','fsin','fsincos','fptan','fpatan','fxtract',
  'fxch','fnstcw','fstcw','fldcw','fnstsw','fstsw','fwait','wait',
  'fsqrt','frndint','fchs','fabs','fscale','fprem','fprem1','fyl2x','fyl2xp1','f2xm1',
  'fdecstp','fincstp','ffree','ffreep',
  'fldenv','fnstenv','fstenv','fnsave','fsave','frstor',
  'fxsave','fxsave64','fxrstor','fxrstor64',
  'fninit','finit','fnclex','fclex','fnop','fdisi8087_nop','feni8087_nop','fsetpm',
]);

export const X87_RFLAGS_FAMILIES = new Set([
  'fcomi','fcompi','fcomip','fucomi','fucompi','fucomip',
  'fcmovb','fcmovbe','fcmove','fcmovnb','fcmovnbe','fcmovne','fcmovnu','fcmovu',
]);

export function isX87RflagsInstruction(instruction, family = null) {
  const fam = familyOf(instruction, family);
  return X87_RFLAGS_FAMILIES.has(fam) || fam.startsWith('fcmov');
}

export function isX87Instruction(instruction, family = null) {
  if (instruction?.detail?.flagsKind === 'fpu-flags') return true;
  const fam = familyOf(instruction, family);
  if (X87_FAMILIES.has(fam)) return true;
  const groups = instruction?.detail?.groups;
  return Array.isArray(groups)
    && groups.some((group) => String(group?.name || '').toLowerCase() === 'fpu');
}
export const FP_EVEX_BASES = new Set(['movss','movsd','addss','addsd','subss','subsd','mulss','mulsd','divss','divsd','sqrtss','sqrtsd','ucomiss','ucomisd','comiss','comisd','addps','addpd','subps','subpd','mulps','mulpd','divps','divpd','cvtss2sd','cvtsd2ss','cvtsi2ss','cvtsi2sd','cvttss2si','cvttsd2si']);
export const SIMD_EVEX_BASES = new Set(['movaps','movups','movapd','movupd','movdqa','movdqu','movd','movq','andps','andpd','pand','orps','orpd','por','xorps','xorpd','pxor','paddb','paddw','paddd','paddq','psubb','psubw','psubd','psubq','pcmpeqb','pcmpeqw','pcmpeqd','pcmpgtb','pcmpgtw','pcmpgtd','psllw','pslld','psllq','psrlw','psrld','psrlq','psraw','psrad','pshufd','punpckldq','pandn']);
export const X87_STATE = Object.freeze(['x87-stack','fpcw','fpsw','fptw','fop','fip','fdp']);
export const FP_EVEX_PP = new Map([['movss',2],['movsd',3],['addss',2],['addsd',3],['subss',2],['subsd',3],['mulss',2],['mulsd',3],['divss',2],['divsd',3],['sqrtss',2],['sqrtsd',3],['ucomiss',0],['ucomisd',1],['comiss',0],['comisd',1],['addps',0],['addpd',1],['subps',0],['subpd',1],['mulps',0],['mulpd',1],['divps',0],['divpd',1],['cvtss2sd',2],['cvtsd2ss',3],['cvtsi2ss',2],['cvtsi2sd',3],['cvttss2si',2],['cvttsd2si',3]]);
export const SIMD_EVEX_PP = new Map([['movaps',0],['movups',0],['movapd',1],['movupd',1],['movdqa',1],['movdqu',2],['movd',1],['movq',1],['andps',0],['andpd',1],['pand',1],['orps',0],['orpd',1],['por',1],['xorps',0],['xorpd',1],['pxor',1],...['paddb','paddw','paddd','paddq','psubb','psubw','psubd','psubq','pcmpeqb','pcmpeqw','pcmpeqd','pcmpgtb','pcmpgtw','pcmpgtd','psllw','pslld','psllq','psrlw','psrld','psrlq','psraw','psrad','pshufd','punpckldq','pandn'].map((name)=>[name,1])]);
export const FP_MXCSR_BASES = new Set([...FP_EVEX_BASES].filter((name)=>!['movss','movsd'].includes(name)));
export const FP_COMPARE_BASES = new Set(['ucomiss','ucomisd','comiss','comisd']);
export const EVEX_MOVE_BASES = new Set(['movss','movsd','movaps','movups','movapd','movupd','movdqa','movdqu','movd','movq']);
const LEGACY_PREFIX_BYTES = new Set([0xf0,0xf2,0xf3,0x2e,0x36,0x3e,0x26,0x64,0x65,0x66,0x67]);
const VECTOR_REGISTER_NAME = /^(?:xmm|ymm|zmm)(\d+)$/;
const MASK_REGISTER_NAME = /^k[0-7]$/;
export function baseFamily(family){return family.startsWith('v')?family.slice(1):family;}
export function registerName(operand){return String(operand?.register?.id??operand?.register?.name??'').toLowerCase();}
export function vectorIndex(operand){const match=VECTOR_REGISTER_NAME.exec(registerName(operand));return match?Number(match[1]):null;}
export function isVectorOperand(operand){return operand?.type==='register'&&vectorIndex(operand)!=null;}
export function isMaskOperand(operand){return operand?.type==='register'&&MASK_REGISTER_NAME.test(registerName(operand));}
export function vectorPrefixOffset(instruction,prefix){
  const raw=instruction?.rawBytes||[],reportedValue=instruction?.detail?.prefixes?.vector?.offset,reported=reportedValue==null?null:Number(reportedValue);
  let cursor=0;
  while(cursor<raw.length&&LEGACY_PREFIX_BYTES.has(raw[cursor]))cursor+=1;
  // REX is not allowed in extended encodings using VEX/XOP/EVEX escape
  // prefixes (AMD64 APM Vol.3: violating this restriction is #UD). A REX
  // byte in front of the vector prefix is therefore invalidity evidence and
  // must never be consumed to reach a "matching" vector prefix.
  if(cursor<raw.length&&raw[cursor]>=0x40&&raw[cursor]<=0x4f)return null;
  if(reported!=null&&(!Number.isSafeInteger(reported)||reported!==cursor))return null;
  if(cursor+prefix.length>raw.length)return null;for(let i=0;i<prefix.length;i+=1)if(raw[cursor+i]!==prefix[i])return null;return cursor;
}
export function rawPrefixMatches(instruction,prefix){return vectorPrefixOffset(instruction,prefix)!=null;}
export function evexInfo(instruction){
  const vector=instruction?.detail?.prefixes?.vector,bytes=vector?.bytes||[];
  if(String(vector?.kind||'').toLowerCase()!=='evex'||bytes.length!==4||bytes[0]!==0x62||!rawPrefixMatches(instruction,bytes))return null;
  const p0=bytes[1],p1=bytes[2],p2=bytes[3],map=p0&3,ll=(p2>>>5)&3,aaa=p2&7,zeroing=(p2&0x80)!==0,b=(p2&0x10)!==0;
  const operands=Array.isArray(instruction?.detail?.operands)?instruction.detail.operands:instruction?.operands;
  const hasMemoryOperand=Array.isArray(operands)&&operands.some((op)=>op?.type==='memory');
  const llInvalid=ll===3&&(!b||hasMemoryOperand);
  if((p0&0x0c)!==0||(p1&0x04)===0||map===0||llInvalid||(zeroing&&aaa===0))return null;
  return Object.freeze({bytes,map,mandatoryPrefixCode:p1&3,lengthOrRoundingCode:ll,encodedVvvv:(p1>>>3)&15,maskRegister:aaa===0?null:`k${aaa}`,zeroing,broadcastOrRounding:b});
}

export function vexInfo(instruction){
  const vector=instruction?.detail?.prefixes?.vector,kind=String(vector?.kind||'').toLowerCase();
  if(kind!=='vex2'&&kind!=='vex3')return null;
  const bytes=vector?.bytes||[];
  if((kind==='vex2'&&(bytes.length!==2||bytes[0]!==0xc5))||(kind==='vex3'&&(bytes.length!==3||bytes[0]!==0xc4)))return null;
  const offset=vectorPrefixOffset(instruction,bytes);if(offset==null)return null;
  if(kind==='vex2')return{kind,width:(bytes[1]&4)?256:128,vvvv:(bytes[1]>>>3)&15,prefixLength:2,prefixOffset:offset,map:1,pp:bytes[1]&3};
  const map=bytes[1]&31;if(map<1||map>3)return null;return{kind,width:(bytes[2]&4)?256:128,vvvv:(bytes[2]>>>3)&15,prefixLength:3,prefixOffset:offset,map,pp:bytes[2]&3};
}
export function exactBase(bundle){return bundle&&['exact','exact-with-intrinsic'].includes(bundle.completeness);}
export function memoryAddress(ctx,operand){if(operand?.type!=='memory'||operand.memory?.addressSizeBits!==64||operand.memory?.segment!=null)return null;return x86EffectiveAddressExpression(ctx.instruction,operand);}
export function possibleFeatureFault(kind){return Object.freeze({kind,condition:{kind:'x86-feature-state-condition'},detail:{architectural:true}});}
export function trustedCapstoneInstruction(instruction,family,provenanceSource=instruction){
  const source = provenanceSource ?? instruction;
  const instructionCode = source?.instructionCode;
  const opcodeName = source?.opcodeName;
  return hasReceiverRevalidatedX86Row(source)
    && typeof source?.detailStatus === 'string'
    && source.detailStatus === 'complete'
    && source?.detailAvailable === true
    && source?.decoderSemanticVersion === 'capstone-5-x86-structured-v2'
    && typeof instructionCode === 'number'
    && Number.isSafeInteger(instructionCode)
    && instructionCode > 0
    && typeof opcodeName === 'string'
    && opcodeName.toLowerCase() === family
    && instruction?.detailStatus === 'complete'
    && instruction?.detailAvailable === true
    && instruction?.decoderSemanticVersion === 'capstone-5-x86-structured-v2';
}
export function physicalIds(register){if(!register)return[];if(Array.isArray(register.compositeParts))return register.compositeParts.map((part)=>part.physicalId);return register.physicalId?[register.physicalId]:[];}
