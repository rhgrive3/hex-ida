// @ts-check
// AAPCS64 and Darwin use the same complex layout rules with different long double widths.
import { memberTreeExplicitNonFp } from './aggregate-layout.js';

export function complexKeyword(value) {
  return /(?:^|[^a-z0-9_])(?:_complex|complex|__complex__|__complex)(?![a-z0-9_])/.test(value);
}
export function complexTypeSpelling(type, cls, aggregateEvidence = false) {
  if (complexKeyword(cls)) return true;
  if (!complexKeyword(type)) return false;
  if (/\b(?:struct|union|enum|record)\s+/.test(type)) return false;
  const unqualified = type.replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ');
  if (aggregateEvidence && (unqualified === 'complex' || /::|[<>]/.test(type))) return false;
  return true;
}
export function complexBaseType(type) {
  return type.replace(/\b(?:_complex|complex|__complex__|__complex|const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ');
}
export function complexLayoutMatches(type,layout,longDoubleBits) {
  const base=complexBaseType(type);
  const width=({float:32,double:64,'long double':longDoubleBits})[base];
  if (!width || !layout || layout.bits!==width*2 || layout.bytes!==width/4 || layout.padding.length) return false;
  const spellings=width===32?['float','float_t','float32_t','f32','binary32']:width===64?['double','double_t','float64_t','f64','binary64',...(longDoubleBits===64?['long double']:[])]:['long double','_float128','__float128','float128_t','f128','binary128'];
  // Flattening proves the component offsets, not the original member types.
  if (layout.members.some(memberTreeExplicitNonFp)) return false;
  const leafMembers = layout.leafMembers ?? layout.members;
  if (!Array.isArray(leafMembers) || leafMembers.length!==2) return false;
  return leafMembers.every((m,i)=>{
    // #9993: complex components are unnamed. Legacy descriptors use name
    // for the component's type, unlike named fields in an ordinary HFA.
    const t=m.type??m.name;
    const normalized=t==null?null:String(t).toLowerCase().replace(/\b(?:const|volatile|restrict|__restrict|__restrict__)\b/g,' ').trim().replace(/\s+/g,' ');
    return m.bits===width && m.bytes===width/8 && m.byteOffset===i*width/8 &&
      !memberTreeExplicitNonFp(m) && (normalized===null || spellings.includes(normalized));
  });
}
