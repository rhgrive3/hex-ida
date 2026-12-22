import { deepFreeze } from '../../core/identity/index.js';
import { createManagedImageId, createManagedModuleId } from '../shared/identity.js';
import { parseJvmFieldDescriptor, parseJvmMethodDescriptor } from './descriptors.js';
import { validateJvmMethodFlags } from './method-flags.js';
import { validateJvmFieldFlags } from './field-flags.js';
import { validateJvmClassFlags } from './class-flags.js';

function fail(code){throw new TypeError(code);}
function checkedRange(limit,offset,size,code){if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(size)||offset<0||size<0||offset>limit||size>limit-offset)fail(code);}
function claimMemberSignature(seen,name,descriptor,code){let descriptors=seen.get(name);if(!descriptors){descriptors=new Set();seen.set(name,descriptors);}if(descriptors.has(descriptor))fail(code);descriptors.add(descriptor);}
const JVM_CLASS_VERSIONS = new Map([
  [45, { vmSpecEdition: 'java-se-1', maxMinor: 3 }],
  [46, { vmSpecEdition: 'java-se-2', maxMinor: 0 }],
  [47, { vmSpecEdition: 'java-se-3', maxMinor: 0 }],
  [48, { vmSpecEdition: 'java-se-4', maxMinor: 0 }],
  [49, { vmSpecEdition: 'java-se-5', maxMinor: 0 }],
  [50, { vmSpecEdition: 'java-se-6', maxMinor: 0 }],
  [51, { vmSpecEdition: 'java-se-7', maxMinor: 0 }],
  [52, { vmSpecEdition: 'java-se-8', maxMinor: 0 }],
  [53, { vmSpecEdition: 'java-se-9', maxMinor: 0 }],
  [54, { vmSpecEdition: 'java-se-10', maxMinor: 0 }],
  [55, { vmSpecEdition: 'java-se-11', maxMinor: 0 }],
  [56, { vmSpecEdition: 'java-se-12', maxMinor: 0 }],
  [57, { vmSpecEdition: 'java-se-13', maxMinor: 0 }],
  [58, { vmSpecEdition: 'java-se-14', maxMinor: 0 }],
  [59, { vmSpecEdition: 'java-se-15', maxMinor: 0 }],
  [60, { vmSpecEdition: 'java-se-16', maxMinor: 0 }],
  [61, { vmSpecEdition: 'java-se-17', maxMinor: 0 }],
]);
const CP_TAG_MIN_MAJOR = new Map([[15,51],[16,51],[17,55],[18,51],[19,53],[20,53]]);
const CONSTANT_VALUE_TAGS = Object.freeze({
  B: Object.freeze([3]),
  C: Object.freeze([3]),
  S: Object.freeze([3]),
  Z: Object.freeze([3]),
  I: Object.freeze([3]),
  F: Object.freeze([4]),
  J: Object.freeze([5]),
  D: Object.freeze([6]),
  'Ljava/lang/String;': Object.freeze([8]),
});
function classVersionInfo(major,minor){const version=JVM_CLASS_VERSIONS.get(major);if(!version||!Number.isInteger(minor)||minor<0)return null;if(minor<=version.maxMinor)return version;return null;}
const MACHO_FAT_CPU_TYPES=new Set([6,7,10,11,12,14,15,18,0x01000007,0x0100000c,0x0200000c,0x01000012]);
function toUint8Array(bytes){if(bytes instanceof Uint8Array)return bytes;if(ArrayBuffer.isView(bytes))return new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength);if(bytes instanceof ArrayBuffer)return new Uint8Array(bytes);return new Uint8Array(bytes);}
function isMachoFatHeader(u8){if(u8.length<28)return false;const v=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);const nfat=v.getUint32(4,false);if(nfat<1||nfat>64)return false;const headerEnd=8+nfat*20;if(headerEnd>u8.length)return false;for(let i=0;i<nfat;i++){const off=8+i*20,cputype=v.getUint32(off,false),sliceOff=v.getUint32(off+8,false),sliceSize=v.getUint32(off+12,false),align=v.getUint32(off+16,false);if(!MACHO_FAT_CPU_TYPES.has(cputype))return false;if(align>30||sliceOff<headerEnd||sliceSize===0||sliceOff>u8.length||sliceSize>u8.length-sliceOff)return false;}return true;}
export function probeJvm(bytes){if(!bytes)return{supported:false,confidence:0,reason:'too-small'};const u8=toUint8Array(bytes);if(u8.length<10)return{supported:false,confidence:0,reason:'too-small'};if(u8[0]!==0xca||u8[1]!==0xfe||u8[2]!==0xba||u8[3]!==0xbe)return{supported:false,confidence:0,reason:'invalid-magic'};if(isMachoFatHeader(u8))return{supported:false,confidence:0,reason:'macho-fat-binary'};const minor=(u8[4]<<8)|u8[5],major=(u8[6]<<8)|u8[7],formatVersion=`class-${major}.${minor}`,version=classVersionInfo(major,minor);if(!version)return{supported:false,confidence:0.95,reason:'unsupported-version',formatVersion};return{supported:true,confidence:1,formatVersion,vmSpecEdition:version.vmSpecEdition};}
const ASCII_DECODER=new TextDecoder('ascii');
function decodeMutf8(bytes){let pureAscii=true;for(let i=0;i<bytes.length;i++){const b=bytes[i];if(b===0||b>=0x80){pureAscii=false;break;}}if(pureAscii)return bytes.length===0?'':ASCII_DECODER.decode(bytes);let pos=0,chars=[];while(pos<bytes.length){const b1=bytes[pos++];if(b1>=0x01&&b1<=0x7f){chars.push(String.fromCharCode(b1));continue;}if((b1&0xe0)===0xc0){if(pos>=bytes.length)fail('jvm-invalid-modified-utf8');const b2=bytes[pos++];if((b2&0xc0)!==0x80)fail('jvm-invalid-modified-utf8');const value=((b1&0x1f)<<6)|(b2&0x3f);if(value===0){if(b1!==0xc0||b2!==0x80)fail('jvm-invalid-modified-utf8');}else if(value<0x80)fail('jvm-invalid-modified-utf8');chars.push(String.fromCharCode(value));continue;}if((b1&0xf0)===0xe0){if(pos+1>=bytes.length)fail('jvm-invalid-modified-utf8');const b2=bytes[pos++],b3=bytes[pos++];if((b2&0xc0)!==0x80||(b3&0xc0)!==0x80)fail('jvm-invalid-modified-utf8');const value=((b1&0x0f)<<12)|((b2&0x3f)<<6)|(b3&0x3f);if(value<0x800)fail('jvm-invalid-modified-utf8');chars.push(String.fromCharCode(value));continue;}fail('jvm-invalid-modified-utf8');}return chars.join('');}

export function parseJvm(bytes,options={}){
  const probe=probeJvm(bytes);if(!probe.supported)fail(probe.reason==='unsupported-version'?'jvm-unsupported-version':'jvm-unsupported-binary');const u8=toUint8Array(bytes);const view=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);const ensure=(o,s,c='jvm-truncated-class')=>checkedRange(u8.length,o,s,c);ensure(0,10,'jvm-truncated-header');
  const minorVersion=view.getUint16(4,false),majorVersion=view.getUint16(6,false),cpCount=view.getUint16(8,false);const constantPool=[null];let pos=10;
  for(let i=1;i<cpCount;i++){if(pos>=u8.length)fail('jvm-truncated-constant-pool');const tag=u8[pos++],minMajor=CP_TAG_MIN_MAJOR.get(tag);if(minMajor!==undefined&&majorVersion<minMajor)fail(`jvm-invalid-cp-tag-version-${tag}`);switch(tag){
    case 1:{ensure(pos,2,'jvm-truncated-cp-utf8');const len=view.getUint16(pos,false);pos+=2;ensure(pos,len,'jvm-truncated-cp-utf8');constantPool.push({tag:1,value:decodeMutf8(u8.subarray(pos,pos+len))});pos+=len;break;}
    case 3:ensure(pos,4,'jvm-truncated-cp-integer');constantPool.push({tag:3,value:view.getInt32(pos,false)});pos+=4;break;
    case 4:ensure(pos,4,'jvm-truncated-cp-float');constantPool.push({tag:4,value:view.getFloat32(pos,false)});pos+=4;break;
    case 5:ensure(pos,8,'jvm-truncated-cp-long');if(i+1>=cpCount)fail('jvm-invalid-cp-reserved-slot');constantPool.push({tag:5,value:view.getBigInt64(pos,false)});pos+=8;constantPool.push(null);i++;break;
    case 6:ensure(pos,8,'jvm-truncated-cp-double');if(i+1>=cpCount)fail('jvm-invalid-cp-reserved-slot');constantPool.push({tag:6,value:view.getFloat64(pos,false)});pos+=8;constantPool.push(null);i++;break;
    case 7:ensure(pos,2,'jvm-truncated-cp-class');constantPool.push({tag:7,nameIndex:view.getUint16(pos,false)});pos+=2;break;
    case 8:ensure(pos,2,'jvm-truncated-cp-string');constantPool.push({tag:8,stringIndex:view.getUint16(pos,false)});pos+=2;break;
    case 9:case 10:case 11:ensure(pos,4,'jvm-truncated-cp-memberref');constantPool.push({tag,classIndex:view.getUint16(pos,false),nameAndTypeIndex:view.getUint16(pos+2,false)});pos+=4;break;
    case 12:ensure(pos,4,'jvm-truncated-cp-nameandtype');constantPool.push({tag:12,nameIndex:view.getUint16(pos,false),descriptorIndex:view.getUint16(pos+2,false)});pos+=4;break;
    case 15:ensure(pos,3,'jvm-truncated-cp-methodhandle');constantPool.push({tag:15,referenceKind:u8[pos],referenceIndex:view.getUint16(pos+1,false)});pos+=3;break;
    case 16:ensure(pos,2,'jvm-truncated-cp-methodtype');constantPool.push({tag:16,descriptorIndex:view.getUint16(pos,false)});pos+=2;break;
    case 17:case 18:ensure(pos,4,'jvm-truncated-cp-dynamic');constantPool.push({tag,bootstrapMethodAttrIndex:view.getUint16(pos,false),nameAndTypeIndex:view.getUint16(pos+2,false)});pos+=4;break;
    case 19:case 20:ensure(pos,2,'jvm-truncated-cp-module');constantPool.push({tag,nameIndex:view.getUint16(pos,false)});pos+=2;break;
    default:fail(`jvm-invalid-cp-tag-${tag}`);
  }}
  function requireCp(idx,tag,code){if(!Number.isInteger(idx)||idx<=0||idx>=constantPool.length)fail(code);const entry=constantPool[idx];if(!entry||entry.tag!==tag)fail(code);return entry;}
  function requireCpOneOf(idx,tags,code){if(!Number.isInteger(idx)||idx<=0||idx>=constantPool.length)fail(code);const entry=constantPool[idx];if(!entry||!tags.includes(entry.tag))fail(code);return entry;}
  function requireUtf8(idx,code='jvm-invalid-utf8-index'){return requireCp(idx,1,code).value;}
  // #8718: constant-pool entries may legally alias one Utf8 value, so every
  // semantic validation/parse result is memoized by the referenced Utf8 index
  // (all Utf8 text is decoded before validation, so index identity is exact).
  // The aggregate scan budget keeps a re-introduced per-reference rescan from
  // turning references x bytes back into unbounded synchronous work; it fails
  // closed, never skipping validation on a trusted image.
  const semanticScan = { chars: 0, limit: 16 * u8.length + 256 };
  function useScanWork(text) { semanticScan.chars += text.length; if (semanticScan.chars > semanticScan.limit) fail('jvm-constant-pool-validation-budget-exceeded'); }
  const classInfoNameMemo = new Map();
  const binaryNameMemo = new Map();
  const memberNameMemo = new Map();
  const memberMethodNameMemo = new Map();
  const fieldDescriptorMemo = new Map();
  const methodDescriptorMemo = new Map();
  function memoizeCheck(memo, idx, code, isValid) {
    const name = requireUtf8(idx, code);
    let valid = memo.get(idx);
    if (valid === undefined) { useScanWork(name); valid = isValid(name); memo.set(idx, valid); }
    if (!valid) fail(code);
    return name;
  }
  function memoizedDescriptorParse(memo, idx, parse) {
    let outcome = memo.get(idx);
    if (outcome === undefined) {
      const text = constantPool[idx].value;
      useScanWork(text);
      try { outcome = { value: parse(text) }; } catch (error) { outcome = { error }; }
      memo.set(idx, outcome);
    }
    if (outcome.error) throw outcome.error;
    return outcome.value;
  }
  function parseFieldDescriptorAt(idx) { return memoizedDescriptorParse(fieldDescriptorMemo, idx, parseJvmFieldDescriptor); }
  function parseMethodDescriptorAt(idx) { return memoizedDescriptorParse(methodDescriptorMemo, idx, parseJvmMethodDescriptor); }
  // JVMS §4.2.1 binary class/interface name (internal form): identifiers are
  // non-empty UTF-8 sequences of alphanumerics plus $/_ and must not contain
  // ';' '[' or '/'. Internal names use '/' as the package separator, so an
  // empty segment ('a//b', leading/trailing '/') or a '[' is malformed (#7162).
  // Single allocation-free pass: no split()/array churn (#8718).
  function isValidBinaryName(name){if(typeof name!=='string'||name.length===0)return false;if(name[0]==='/'||name[name.length-1]==='/')return false;for(let i=0;i<name.length;i++){const ch=name[i];if(ch==='.'||ch==='['||ch===';')return false;if(ch==='/'&&name[i+1]==='/')return false;}return true;}
  // JVMS §4.4.1: a CONSTANT_Class_info name may also be a field descriptor for
  // an array type (e.g. '[I', '[Ljava/lang/String;').
  function computeClassInfoNameValidity(name){if(isValidBinaryName(name))return{valid:true};if(name.startsWith('[')){try{return{valid:parseJvmFieldDescriptor(name)!==undefined};}catch(error){return{error};}}return{valid:false};}
  // JVMS §4.1: this_class/super_class/interfaces must name a class or
  // interface — an array descriptor is never a defining class identity (#7162).
  function requireClassName(idx,code='jvm-invalid-class-index'){const entry=requireCp(idx,7,code);const nameIndex=entry.nameIndex;const name=requireUtf8(nameIndex,`${code}-name`);let outcome=classInfoNameMemo.get(nameIndex);if(outcome===undefined){useScanWork(name);outcome=computeClassInfoNameValidity(name);classInfoNameMemo.set(nameIndex,outcome);}if(outcome.error)throw outcome.error;if(!outcome.valid)fail(code);return name;}
  function requireDefiningClassName(idx,code){const name=requireClassName(idx,code);const nameIndex=constantPool[idx].nameIndex;let binary=binaryNameMemo.get(nameIndex);if(binary===undefined){useScanWork(name);binary=isValidBinaryName(name);binaryNameMemo.set(nameIndex,binary);}if(!binary)fail(code);return name;}
  // JVMS §4.2.2 unqualified member names are non-empty and must not contain
  // '.', ';', '[' or '/'. '<' and '>' are additionally restricted only for
  // ordinary method names; <init>/<clinit> are the special method names.
  function isValidUnqualifiedName(name,{method=false}={}){if(typeof name!=='string'||name.length===0)return false;if(/[.;[\/]/.test(name))return false;if(method&&(name==='<init>'||name==='<clinit>'))return true;if(method&&/[<>]/.test(name))return false;return true;}
  function requireMemberName(idx,code,{method=false}={}){return memoizeCheck(method?memberMethodNameMemo:memberNameMemo,idx,code,(name)=>isValidUnqualifiedName(name,{method}));}
  function parseNameAndTypeDescriptor(index,kind,code){const nameAndType=requireCp(index,12,code);const descriptorIndex=nameAndType.descriptorIndex;requireUtf8(descriptorIndex,`${code}-descriptor-index`);if(kind==='field')parseFieldDescriptorAt(descriptorIndex);else parseMethodDescriptorAt(descriptorIndex);return nameAndType;}
  function validateMemberRef(entry){
    const method=entry.tag!==9;
    requireCp(entry.classIndex,7,'jvm-invalid-cp-memberref-class-index');
    const nameAndType=parseNameAndTypeDescriptor(entry.nameAndTypeIndex,method?'method':'field','jvm-invalid-cp-memberref-name-and-type-index');
    const name=requireMemberName(nameAndType.nameIndex,'jvm-invalid-cp-memberref-name',{method});
    if(entry.tag===10&&name==='<clinit>')fail('jvm-invalid-cp-memberref-name');
    // JVMS §4.4.2: a CONSTANT_Methodref_info named <init> must have a
    // return-void descriptor; OpenJDK rejects violators with
    // ClassFormatError even when the reference is never resolved (#7405).
    if(entry.tag===10&&name==='<init>'){const initDescriptorIndex=nameAndType.descriptorIndex;requireUtf8(initDescriptorIndex,'jvm-invalid-cp-memberref-name-and-type-index');const parsed=parseMethodDescriptorAt(initDescriptorIndex);if(parsed.returnType!==null)fail('jvm-invalid-cp-methodref-init-return-type');}
  }
  function validateConstantPool(){for(let i=1;i<constantPool.length;i++){const entry=constantPool[i];if(!entry)continue;switch(entry.tag){
    case 7:requireClassName(i,'jvm-invalid-cp-class-name-index');break;
    case 8:requireCp(entry.stringIndex,1,'jvm-invalid-cp-string-index');break;
    case 9:case 10:case 11:validateMemberRef(entry);break;
    case 12:{requireCp(entry.nameIndex,1,'jvm-invalid-cp-nameandtype-name-index');const descriptorIndex=entry.descriptorIndex;requireUtf8(descriptorIndex,'jvm-invalid-cp-nameandtype-descriptor-index');let valid=false;try{parseFieldDescriptorAt(descriptorIndex);valid=true;}catch{}if(!valid){try{parseMethodDescriptorAt(descriptorIndex);valid=true;}catch{}}if(!valid)fail('jvm-invalid-cp-nameandtype-descriptor');break;}
    case 15:{const kind=entry.referenceKind;if(!Number.isInteger(kind)||kind<1||kind>9)fail('jvm-invalid-cp-methodhandle-reference-kind');let tags;if(kind>=1&&kind<=4)tags=[9];else if(kind===9)tags=[11];else if((kind===6||kind===7)&&majorVersion>=52)tags=[10,11];else tags=[10];const target=requireCpOneOf(entry.referenceIndex,tags,'jvm-invalid-cp-methodhandle-reference-index');if(kind>=5){const nameAndType=requireCp(target.nameAndTypeIndex,12,'jvm-invalid-cp-methodhandle-name-and-type-index');const name=requireUtf8(nameAndType.nameIndex,'jvm-invalid-cp-methodhandle-name-index');if((kind===8&&name!=='<init>')||(kind!==8&&(name==='<init>'||name==='<clinit>')))fail('jvm-invalid-cp-methodhandle-target-name');}break;}
    case 16:{requireUtf8(entry.descriptorIndex,'jvm-invalid-cp-methodtype-descriptor-index');parseMethodDescriptorAt(entry.descriptorIndex);break;}
    case 17:{const nat=parseNameAndTypeDescriptor(entry.nameAndTypeIndex,'field','jvm-invalid-cp-dynamic-name-and-type-index');const name=requireMemberName(nat.nameIndex,'jvm-invalid-cp-dynamic-name',{method:false});if(name==='<init>'||name==='<clinit>')fail('jvm-invalid-cp-dynamic-name');break;}
    case 18:{const nat=parseNameAndTypeDescriptor(entry.nameAndTypeIndex,'method','jvm-invalid-cp-dynamic-name-and-type-index');const name=requireMemberName(nat.nameIndex,'jvm-invalid-cp-dynamic-name',{method:true});if(name==='<init>'||name==='<clinit>')fail('jvm-invalid-cp-dynamic-name');break;}
    case 19:{const modName=requireUtf8(entry.nameIndex,'jvm-invalid-cp-module-name-index');if(modName.length===0)fail('jvm-invalid-cp-module-name');for(let m=0;m<modName.length;m++){const c=modName.charCodeAt(m);if(c<=0x1f||c===0x3a||c===0x40)fail('jvm-invalid-cp-module-name');if(c===0x5c){if(m+1>=modName.length)fail('jvm-invalid-cp-module-name');const n=modName.charCodeAt(++m);if(n!==0x5c&&n!==0x3a&&n!==0x40)fail('jvm-invalid-cp-module-name');}}break;}
    case 20:{const pkgName=requireUtf8(entry.nameIndex,'jvm-invalid-cp-package-name-index');if(!isValidBinaryName(pkgName))fail('jvm-invalid-cp-package-name');break;}
  }}for(let i=1;i<constantPool.length;i++){const entry=constantPool[i];if(!entry||entry.tag!==12)continue;const isField=!fieldDescriptorMemo.get(entry.descriptorIndex)?.error;if(isField){const name=requireMemberName(entry.nameIndex,'jvm-invalid-cp-nameandtype-name',{method:false});if(name==='<init>'||name==='<clinit>')fail('jvm-invalid-cp-nameandtype-name');}else{requireMemberName(entry.nameIndex,'jvm-invalid-cp-nameandtype-name',{method:true});}}}
  function validateModuleConstants(accessFlags){if((accessFlags&0x8000)!==0)return;for(const entry of constantPool){if(entry&&(entry.tag===19||entry.tag===20))fail('jvm-invalid-cp-module-context');}}
  function validateBootstrapMethodReferences(bootstrapMethodsCount){for(const entry of constantPool){if(entry&&(entry.tag===17||entry.tag===18)&&(bootstrapMethodsCount===null||entry.bootstrapMethodAttrIndex>=bootstrapMethodsCount))fail('jvm-invalid-cp-bootstrap-method-index');}}
  validateConstantPool();
  ensure(pos,8,'jvm-truncated-class-info');const accessFlags=view.getUint16(pos,false),thisClassIdx=view.getUint16(pos+2,false),superClassIdx=view.getUint16(pos+4,false),interfacesCount=view.getUint16(pos+6,false);pos+=8;const classFlagValidation=validateJvmClassFlags(accessFlags,{majorVersion});if(classFlagValidation.errors.length)fail(classFlagValidation.errors[0]);validateModuleConstants(accessFlags);
  const interfaces=[];ensure(pos,interfacesCount*2,'jvm-truncated-interfaces');const seenInterfaces=new Set();for(let i=0;i<interfacesCount;i++){const ifaceName=requireDefiningClassName(view.getUint16(pos,false),'jvm-invalid-interface-index');pos+=2;
    // JVMS §4.1: entries of interfaces[] are the direct superinterfaces; the
    // JVM rejects a class whose table names the same interface more than once
    // (ClassFormatError: Duplicate interface name). Compare resolved names, not
    // raw CP indices — two CONSTANT_Class entries may alias one Utf8 (#7373).
    if(seenInterfaces.has(ifaceName))fail('jvm-duplicate-interface-name');seenInterfaces.add(ifaceName);interfaces.push(ifaceName);}
  ensure(pos,2,'jvm-truncated-fields-count');const fieldsCount=view.getUint16(pos,false);pos+=2;const fields=[],seenFieldSignatures=new Map();
  for(let i=0;i<fieldsCount;i++){
    ensure(pos,8,'jvm-truncated-field-info');const fFlags=view.getUint16(pos,false),nameIdx=view.getUint16(pos+2,false),descIdx=view.getUint16(pos+4,false),attrCount=view.getUint16(pos+6,false);pos+=8;
    const fieldFlagValidation=validateJvmFieldFlags(fFlags,{ownerAccessFlags:accessFlags,majorVersion});if(fieldFlagValidation.errors.length)fail(fieldFlagValidation.errors[0]);
    const fieldDescriptor=requireUtf8(descIdx,'jvm-invalid-field-descriptor-index');parseFieldDescriptorAt(descIdx);let constantValue=null;
    for(let a=0;a<attrCount;a++){
      ensure(pos,6,'jvm-truncated-field-attribute');const attrName=requireUtf8(view.getUint16(pos,false),'jvm-invalid-field-attribute-name-index'),aLen=view.getUint32(pos+2,false);ensure(pos+6,aLen,'jvm-truncated-field-attribute');
      if(attrName==='ConstantValue'){
        if(constantValue!==null)fail('jvm-duplicate-constant-value-attribute');
        if(aLen!==2)fail('jvm-invalid-constant-value-attribute-length');
        const expectedTags=CONSTANT_VALUE_TAGS[fieldDescriptor];if(!expectedTags)fail('jvm-invalid-constant-value-descriptor');
        const constantPoolIndex=view.getUint16(pos+6,false),entry=requireCpOneOf(constantPoolIndex,expectedTags,'jvm-invalid-constant-value-index');
        const value=entry.tag===8?requireUtf8(entry.stringIndex,'jvm-invalid-constant-value-string-index'):entry.value;
        constantValue={constantPoolIndex,tag:entry.tag,value,runtimeInitialized:(fFlags&0x0008)!==0};
      }
      pos+=6+aLen;
    }
    const field={accessFlags:fFlags,name:requireMemberName(nameIdx,'jvm-invalid-field-name-index'),descriptor:fieldDescriptor};if(constantValue!==null)field.constantValue=constantValue;claimMemberSignature(seenFieldSignatures,field.name,field.descriptor,'jvm-duplicate-field-name-descriptor');fields.push(field);
  }
  ensure(pos,2,'jvm-truncated-methods-count');const methodsCount=view.getUint16(pos,false);pos+=2;const methods=[],seenMethodSignatures=new Map();
  for(let i=0;i<methodsCount;i++){ensure(pos,8,'jvm-truncated-method-info');const mFlags=view.getUint16(pos,false),nameIdx=view.getUint16(pos+2,false),descIdx=view.getUint16(pos+4,false),attrCount=view.getUint16(pos+6,false);pos+=8;let codeAttr=null,codeCount=0;const methodName=requireMemberName(nameIdx,'jvm-invalid-method-name-index',{method:true});const flagValidation=validateJvmMethodFlags(mFlags,{methodName,ownerAccessFlags:accessFlags,majorVersion});if(flagValidation.errors.length)fail(flagValidation.errors[0]);
    for(let a=0;a<attrCount;a++){ensure(pos,6,'jvm-truncated-method-attribute');const attrNameIdx=view.getUint16(pos,false),attrLen=view.getUint32(pos+2,false),attrName=requireUtf8(attrNameIdx,'jvm-invalid-method-attribute-name-index'),attrDataStart=pos+6;ensure(attrDataStart,attrLen,'jvm-truncated-method-attribute');pos+=6+attrLen;
      if(attrName==='Code'){codeCount++;if(codeCount>1)fail('jvm-duplicate-code-attribute');const attrEnd=attrDataStart+attrLen,ensureCode=(o,s,c)=>checkedRange(attrEnd,o,s,c);ensureCode(attrDataStart,8,'jvm-truncated-code-attribute');const maxStack=view.getUint16(attrDataStart,false),maxLocals=view.getUint16(attrDataStart+2,false),codeLength=view.getUint32(attrDataStart+4,false);if(codeLength<1||codeLength>0xffff)fail('jvm-invalid-code-length');ensureCode(attrDataStart+8,codeLength+2,'jvm-truncated-code-bytes');const bytecode=u8.subarray(attrDataStart+8,attrDataStart+8+codeLength);let cPos=attrDataStart+8+codeLength;const excTableLength=view.getUint16(cPos,false);cPos+=2;const exceptionTable=[];ensureCode(cPos,excTableLength*8,'jvm-truncated-exception-table');for(let e=0;e<excTableLength;e++){const startPc=view.getUint16(cPos,false),endPc=view.getUint16(cPos+2,false),handlerPc=view.getUint16(cPos+4,false),catchType=view.getUint16(cPos+6,false);cPos+=8;if(startPc>=endPc||endPc>codeLength||handlerPc>=codeLength)fail('jvm-invalid-exception-table-range');exceptionTable.push({startPc,endPc,handlerPc,catchType:catchType!==0?requireDefiningClassName(catchType,'jvm-invalid-catch-type-index'):null});}ensureCode(cPos,2,'jvm-truncated-code-attributes-count');const nestedAttrCount=view.getUint16(cPos,false);cPos+=2;let stackMapTableCount=0;for(let n=0;n<nestedAttrCount;n++){ensureCode(cPos,6,'jvm-truncated-code-attribute');const nestedName=requireUtf8(view.getUint16(cPos,false),'jvm-invalid-code-attribute-name-index');const nestedLen=view.getUint32(cPos+2,false);const nestedStart=cPos+6,nestedEnd=nestedStart+nestedLen;ensureCode(nestedStart,nestedLen,'jvm-truncated-code-attribute');if(nestedName==='StackMapTable'){stackMapTableCount++;if(stackMapTableCount>1)fail('jvm-duplicate-stack-map-table-attribute');let sPos=nestedStart;const ensureSmt=(o,s,c)=>checkedRange(nestedEnd,o,s,c);ensureSmt(sPos,2,'jvm-truncated-stack-map-table');const numEntries=view.getUint16(sPos,false);sPos+=2;const readVerifType=()=>{ensureSmt(sPos,1,'jvm-truncated-stack-map-frame');const tag=u8[sPos++];if(tag>8)fail('jvm-invalid-stack-map-verification-type-tag');if(tag===7){ensureSmt(sPos,2,'jvm-truncated-stack-map-frame');requireCp(view.getUint16(sPos,false),7,'jvm-invalid-stack-map-object-class-index');sPos+=2;}else if(tag===8){ensureSmt(sPos,2,'jvm-truncated-stack-map-frame');const uOff=view.getUint16(sPos,false);sPos+=2;if(uOff>=codeLength)fail('jvm-invalid-stack-map-uninitialized-offset');}};for(let f=0;f<numEntries;f++){ensureSmt(sPos,1,'jvm-truncated-stack-map-frame');const ft=u8[sPos++];if(ft<=63){}else if(ft<=127){readVerifType();}else if(ft===247){ensureSmt(sPos,2,'jvm-truncated-stack-map-frame');sPos+=2;readVerifType();}else if(ft>=248&&ft<=251){ensureSmt(sPos,2,'jvm-truncated-stack-map-frame');sPos+=2;}else if(ft>=252&&ft<=254){ensureSmt(sPos,2,'jvm-truncated-stack-map-frame');sPos+=2;for(let k=0;k<ft-251;k++)readVerifType();}else if(ft===255){ensureSmt(sPos,4,'jvm-truncated-stack-map-frame');const nLoc=view.getUint16(sPos+2,false);sPos+=4;for(let k=0;k<nLoc;k++)readVerifType();ensureSmt(sPos,2,'jvm-truncated-stack-map-frame');const nStk=view.getUint16(sPos,false);sPos+=2;for(let k=0;k<nStk;k++)readVerifType();}else{fail('jvm-invalid-stack-map-frame-type');}}if(sPos!==nestedEnd)fail('jvm-invalid-stack-map-table-length');}cPos=nestedEnd;}if(cPos!==attrEnd)fail('jvm-invalid-code-attribute-length');codeAttr={maxStack,maxLocals,codeLength,bytecode,exceptionTable,offset:attrDataStart+8};}}
    const forbidsCode=methodName!=='<clinit>'&&!!(mFlags&(0x0100|0x0400));if(forbidsCode?codeCount!==0:codeCount!==1)fail(forbidsCode?'jvm-code-attribute-forbidden':'jvm-code-attribute-required');
    const methodDescriptor=requireUtf8(descIdx,'jvm-invalid-method-descriptor-index'),parsedMethodDescriptor=parseMethodDescriptorAt(descIdx);
    // JVMS §4.6 special-method contract, checked against the parsed
    // descriptor rather than raw syntax: <init> and <clinit> must be void,
    // and <clinit> (major >= 51) must take no parameters (#7321). OpenJDK
    // rejects violators with ClassFormatError "illegal signature".
    if(methodName==='<init>'||methodName==='<clinit>'){
      if(parsedMethodDescriptor.returnType!==null)fail('jvm-special-method-descriptor-not-void');
      if(methodName==='<clinit>'&&majorVersion>=51&&parsedMethodDescriptor.parameters.length>0)fail('jvm-clinit-parameters-forbidden');
    }
    if((mFlags&0x0008)===0){const parameterSlots=parsedMethodDescriptor.parameters.reduce((slots,type)=>slots+(type.kind==='base'&&(type.tag==='J'||type.tag==='D')?2:1),0);if(parameterSlots>=255)fail('jvm-invalid-method-descriptor');}claimMemberSignature(seenMethodSignatures,methodName,methodDescriptor,'jvm-duplicate-method-name-descriptor');methods.push({accessFlags:mFlags,name:methodName,descriptor:methodDescriptor,code:codeAttr});
  }
  const thisClassName=requireDefiningClassName(thisClassIdx,'jvm-invalid-this-class-index');
  // JVMS §4.1 super_class contract: for ACC_MODULE class files, super_class
  // MUST be 0; for non-module class files, super_class=0 is reserved for
  // java/lang/Object, and interfaces must carry a nonzero super_class naming
  // java/lang/Object. Cross-field violations fail closed (#4860).
  const isInterfaceClass=(accessFlags&0x0200)!==0,isModuleClass=(accessFlags&0x8000)!==0;
  let superClassName;
  if(isModuleClass){
    if(superClassIdx!==0)fail('jvm-invalid-module-super-class');
    if(thisClassName!=='module-info')fail('jvm-invalid-module-this-class');
    if(interfaces.length!==0)fail('jvm-invalid-module-interfaces');
    if(fields.length!==0)fail('jvm-invalid-module-fields');
    if(methods.length!==0)fail('jvm-invalid-module-methods');
    superClassName=null;
  }else if(superClassIdx===0){
    if(isInterfaceClass||thisClassName!=='java/lang/Object')fail('jvm-invalid-zero-super-class');
    superClassName=null;
  }else{
    if(thisClassName==='java/lang/Object')fail('jvm-object-cannot-have-super-class');
    superClassName=requireDefiningClassName(superClassIdx,'jvm-invalid-super-class-index');
    if(isInterfaceClass&&superClassName!=='java/lang/Object')fail('jvm-super-class-must-be-object');
  }
  ensure(pos,2,'jvm-truncated-class-attributes-count');const classAttrCount=view.getUint16(pos,false);pos+=2;let bootstrapMethodsCount=null,bootstrapMethodArgs=[];for(let a=0;a<classAttrCount;a++){ensure(pos,6,'jvm-truncated-class-attribute');const attrName=requireUtf8(view.getUint16(pos,false),'jvm-invalid-class-attribute-name-index'),attrLen=view.getUint32(pos+2,false),attrDataStart=pos+6;ensure(attrDataStart,attrLen,'jvm-truncated-class-attribute');pos=attrDataStart+attrLen;if(majorVersion>=51&&attrName==='BootstrapMethods'){if(bootstrapMethodsCount!==null)fail('jvm-duplicate-bootstrap-methods-attribute');const attrEnd=pos,ensureBootstrap=(o,s,c='jvm-truncated-bootstrap-methods-attribute')=>checkedRange(attrEnd,o,s,c);ensureBootstrap(attrDataStart,2);bootstrapMethodsCount=view.getUint16(attrDataStart,false);let bPos=attrDataStart+2;bootstrapMethodArgs=[];for(let b=0;b<bootstrapMethodsCount;b++){ensureBootstrap(bPos,4);const argumentCount=view.getUint16(bPos+2,false);bPos+=4;ensureBootstrap(bPos,argumentCount*2);const args=[];for(let j=0;j<argumentCount;j++){args.push(view.getUint16(bPos+j*2,false));}bootstrapMethodArgs.push(args);bPos+=argumentCount*2;}if(bPos!==attrEnd)fail('jvm-invalid-bootstrap-methods-attribute-length');}}validateBootstrapMethodReferences(bootstrapMethodsCount);{const dynState=new Uint8Array(constantPool.length);const stackIdx=[],stackArg=[];for(let start=1;start<constantPool.length;start++){if(constantPool[start]?.tag!==17||dynState[start]!==0)continue;dynState[start]=1;stackIdx.push(start);stackArg.push(0);while(stackIdx.length>0){const top=stackIdx.length-1,idx=stackIdx[top],argPos=stackArg[top],entry=constantPool[idx];const bsmIdx=entry?.bootstrapMethodAttrIndex;const args=entry?.tag===17&&Number.isInteger(bsmIdx)&&bsmIdx>=0&&bsmIdx<bootstrapMethodArgs.length?bootstrapMethodArgs[bsmIdx]:null;if(!args||argPos>=args.length){dynState[idx]=2;stackIdx.pop();stackArg.pop();continue;}stackArg[top]=argPos+1;const argIdx=args[argPos];if(!Number.isInteger(argIdx)||argIdx<=0||argIdx>=constantPool.length)continue;if(constantPool[argIdx]?.tag!==17)continue;if(dynState[argIdx]===1)fail('jvm-cyclic-constant-dynamic');if(dynState[argIdx]===0){dynState[argIdx]=1;stackIdx.push(argIdx);stackArg.push(0);}}}}if(pos!==u8.length)fail('jvm-trailing-bytes');
  const binaryId=options.binaryId||'jvm-binary',imageId=createManagedImageId(binaryId),moduleId=createManagedModuleId(imageId,`${thisClassName}.class`);
  return deepFreeze({imageId,moduleId,formatVersion:`class-${majorVersion}.${minorVersion}`,vmSpecEdition:probe.vmSpecEdition,thisClassName,superClassName,interfaces,accessFlags,constantPool,fields,methods,rawBytes:u8});
}
