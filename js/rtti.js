import { demangleSymbol } from './analysis/types/core/symbol-demangler.js';

const nullDict=(obj)=>Object.freeze(Object.assign(Object.create(null),obj));
const BUILTIN=nullDict({v:'void',b:'bool',c:'char',a:'signed char',h:'unsigned char',s:'short',t:'unsigned short',i:'int',j:'unsigned int',l:'long',m:'unsigned long',x:'long long',y:'unsigned long long',n:'__int128',o:'unsigned __int128',f:'float',d:'double',e:'long double',z:'...',Ds:'char16_t',Di:'char32_t',Du:'char8_t',Dn:'decltype(nullptr)'});
const SUBSTITUTIONS=nullDict({St:'std',Sa:'std::allocator',Sb:'std::basic_string',Ss:'std::string',Si:'std::istream',So:'std::ostream',Sd:'std::iostream'});
const OPERATORS=nullDict({nw:'operator new',na:'operator new[]',dl:'operator delete',da:'operator delete[]',ps:'operator+',ng:'operator-',ad:'operator&',de:'operator*',co:'operator~',pl:'operator+',mi:'operator-',ml:'operator*',dv:'operator/',rm:'operator%',an:'operator&',or:'operator|',eo:'operator^',aS:'operator=',pL:'operator+=',mI:'operator-=',mL:'operator*=',dV:'operator/=',ls:'operator<<',rs:'operator>>',eq:'operator==',ne:'operator!=',lt:'operator<',gt:'operator>',le:'operator<=',ge:'operator>=',nt:'operator!',aa:'operator&&',oo:'operator||',pp:'operator++',mm:'operator--',cm:'operator,',ix:'operator[]',cl:'operator()',pt:'operator->'});
const SPECIAL_MAP=nullDict({TV:'vtable for {}',TT:'VTT for {}',TI:'typeinfo for {}',TS:'typeinfo name for {}',GV:'guard variable for {}',Th:'thunk to {}'});
const CVR_MAP=nullDict({r:' restrict',V:' volatile',K:' const'});
const INTEGRAL_BITS=nullDict({b:1,c:8,a:8,h:8,s:16,t:16,i:32,j:32,l:64,m:64,x:64,y:64,n:128,o:128});
const INTEGRAL_SUFFIX=nullDict({j:'u',l:'l',m:'ul',x:'ll',y:'ull'});
const FINISH_CVR_RE=/^(.*?)( (?:const|volatile|restrict)(?: (?:const|volatile|restrict))*)$/;
const INTEGRAL_LIT_STICKY_RE=/(0|[1-9][0-9]{0,38})E/y;
const STD_SINGLE_ARG_RE=/^std::(vector|list|deque|set|multiset|unordered_set|unordered_multiset|forward_list|stack|queue)$/;
const STD_PAIR_ARG_RE=/^std::(map|multimap|unordered_map|unordered_multimap)$/;
const MAX_DEMANGLE_CACHE=4096;
const MAX_CACHE_KEY_LEN=1024;
const demangleCxxCache=new Map();
const readableNameCache=new Map();
const shortNameCache=new Map();
const shortNameKeepNsCache=new Map();
function cacheSet(cache,key,val){if(cache.size>=MAX_DEMANGLE_CACHE)cache.delete(cache.keys().next().value);cache.set(key,val);return val;}
function isAsciiDigitCode(code){return code>=48&&code<=57;}

const CXX_DEMANGLE_MAX_INPUT=4096,CXX_DEMANGLE_MAX_DEPTH=64,CXX_DEMANGLE_MAX_STEPS=2048,CXX_DEMANGLE_MAX_OUT=8192;
function demangleStep(p,out){
  if(++p.steps>CXX_DEMANGLE_MAX_STEPS)throw new Error('demangle-budget');
  if(typeof out==='string'){
    if(out.length>CXX_DEMANGLE_MAX_OUT)throw new Error('demangle-budget');
    p.outChars=(p.outChars||0)+out.length;
    if(p.outChars>CXX_DEMANGLE_MAX_OUT*4)throw new Error('demangle-budget');
  }
  return out;
}
export function demangleCxx(name){
  if(typeof name !== 'string' || !name || name.length>CXX_DEMANGLE_MAX_INPUT)return null;
  const cacheable=name.length<=MAX_CACHE_KEY_LEN;
  if(cacheable&&demangleCxxCache.has(name))return demangleCxxCache.get(name);
  const s=name.startsWith('__Z')?name.slice(1):name;
  if(!s.startsWith('_Z'))return cacheable?cacheSet(demangleCxxCache,name,null):null;
  const p={s,i:2,subs:[],depth:0,steps:0,outChars:0};
  let result=null;
  try{
    const special=readSpecial(p),body=readName(p,false);
    if(body){
      let out=special?special.replace('{}',body):body;
      if(special){
        if(special==='thunk to {}'){
          out=finishFunctionArgs(p,out);
          if(out!=null&&p.i===s.length)result=out;
        }else if(p.i===s.length)result=out;
      }else if(p.i<s.length){
        out=finishFunctionArgs(p,out);
        if(out!=null&&p.i===s.length)result=out;
      }else if(p.i===s.length)result=out;
    }
  }catch{result=null;}
  return cacheable?cacheSet(demangleCxxCache,name,result):result;
}
function readSpecial(p){const start=p.i,two=p.s.slice(p.i,p.i+2),hit=SPECIAL_MAP[two];if(!hit)return null;if(two==='Th'){p.i++;if(!readNonVirtualCallOffset(p)){p.i=start;return null;}}else p.i+=2;return hit;}
function readNonVirtualCallOffset(p){if(p.s[p.i]!=='h')return false;p.i++;if(p.s[p.i]==='n')p.i++;const start=p.i;while(p.i<p.s.length&&isAsciiDigitCode(p.s.charCodeAt(p.i)))p.i++;if(p.i===start||p.s[start]==='0'&&p.i-start>1||p.s[p.i]!=='_')return false;p.i++;return true;}
// REG-CXX-TEMPLATE-RETURN (tests/loader-cxx-names.test.mjs): the encoding of a
// template function starts with its return type, except for constructors and
// destructors. `_ZN1A3fooIiEEvi` was shown as A::foo<int>(void, int), and
// `_Z3addIiEiii` as add(<int>, int, int, int).
function finishFunctionArgs(p,out){if(p.s[p.i]==='I'||p.templateFunction&&readType(p)==null)return null;const args=readArgs(p);if(args==null)return null;const m=FINISH_CVR_RE.exec(out);return m?`${m[1]}(${args})${m[2]}`:`${out}(${args})`;}
function readName(p,isSub=true){const c=p.s[p.i];if(!c)return null;const cCode=c.charCodeAt(0);const two=p.s.slice(p.i,p.i+2);if(OPERATORS[two]&&!isAsciiDigitCode(cCode)){p.i+=2;return OPERATORS[two];}if(c==='N'){p.i++;return readNested(p,isSub);}if(c==='S'){if(two==='St'){p.i+=2;const tail=readName(p,false);if(!tail)return null;const out=`std::${tail}`;if(isSub)p.subs.push(out);return out;}return readSubstitution(p);}if(isAsciiDigitCode(cCode))return readSourceName(p,isSub);if(c==='L'){p.i++;return readName(p,isSub);}return null;}
function readNested(p,isSub=true){
  const parts=[];
  const captureRole=p.captureFunctionRole===true&&p.i===3;
  const atFunctionName=p.templateFunction===undefined;
  if(atFunctionName)p.templateFunction=false;
  let finalRole='ordinary',templateOwnerRole='ordinary';
  let cvr='',cvMask=0,cvLast=-1,currentPrefix='',lastUnqualified=null;
  while(p.i<p.s.length){
    const code=p.s[p.i],cvText=CVR_MAP[code];
    if(!cvText)break;
    const rank=code==='r'?0:code==='V'?1:2,bit=1<<rank;
    if((cvMask&bit)!==0||rank<cvLast)return null;
    cvMask|=bit;cvLast=rank;cvr=cvText+cvr;p.i++;
  }
  while(p.i<p.s.length&&p.s[p.i]!=='E'){
    const c=p.s[p.i],cCode=c.charCodeAt(0);let part=null,isSubst=false,updatesName=false;const previousRole=finalRole;
    finalRole='ordinary';
    if(isAsciiDigitCode(cCode)){part=readSourceName(p,false);updatesName=true;}
    else if(c==='S'){part=readSubstitution(p);isSubst=true;updatesName=true;}
    else if(c==='C'){if(p.i+2>p.s.length||captureRole&&!/[123]/.test(p.s[p.i+1]))return null;p.i+=2;if(!skipAbiTags(p))return null;part=lastUnqualified||'ctor';finalRole='constructor';}
    else if(c==='D'){if(p.i+2>p.s.length||captureRole&&!/[012]/.test(p.s[p.i+1]))return null;const dv=p.s[p.i+1];if(/[012]/.test(dv)&&!p.dtorVariant)p.dtorVariant='D'+dv;p.i+=2;if(!skipAbiTags(p))return null;part='~'+(lastUnqualified||'dtor');finalRole='destructor';}
    else{const op=OPERATORS[p.s.slice(p.i,p.i+2)];if(op){part=op;p.i+=2;if(!skipAbiTags(p))return null;}else if(c==='I'){templateOwnerRole=previousRole;part=readTemplateArgs(p);}else return null;}

    if(!part)return null;
    parts.push(part);
    if(updatesName)lastUnqualified=part.split('::').at(-1)||lastUnqualified;
    if(part.startsWith('<'))currentPrefix+=part;
    else currentPrefix=currentPrefix?`${currentPrefix}::${part}`:part;
    if(!isSubst){if(p.s[p.i]!=='E')p.subs.push(currentPrefix);else if(isSub)p.subs.push(currentPrefix);}
  }
  if(p.s[p.i]!=='E'||!parts.length)return null;
  if(atFunctionName)p.templateFunction=parts.at(-1).startsWith('<')&&templateOwnerRole==='ordinary';
  if(captureRole){
    p.functionRole={kind:parts.length>=2?finalRole:'ordinary',constQualified:(cvMask&4)!==0};
    // Preserve ABI name-component boundaries. A namespace inside a template
    // argument belongs to that argument, never to the function's owner.
    const components=[];
    for(const part of parts){
      if(part.startsWith('<')){
        if(!components.length)return null;
        components[components.length-1]+=part;
      }else components.push(part);
    }
    p.functionIdentity={owner:components.length>=2?components.slice(0,-1).join('::'):null,
      method:components.at(-1)};
  }
  p.i++;
  return parts.reduce((a,b)=>b.startsWith('<')?a+b:(a?`${a}::${b}`:b),'')+cvr;
}
// Decode role tokens at the outer function-name boundary. Identifier bytes,
// argument type names and demangled name resemblance cannot prove a `this`.
export function cxxAbiFunctionRole(name){
  const identity=cxxAbiFunctionIdentity(name);
  return identity?Object.freeze({kind:identity.kind,constQualified:identity.constQualified}):null;
}
// An exact outer ABI function name, not a split of a display signature.
// Unsupported/malformed encodings cannot provide owner identity.
export function cxxAbiFunctionIdentity(name){
  if(typeof name!=='string'||name.length>4096)return null;
  const s=name.startsWith('__Z')?name.slice(1):name;
  if(!s.startsWith('_ZN'))return null;
  const p={s,i:2,subs:[],depth:0,steps:0,outChars:0,captureFunctionRole:true};
  try{
    if(!readName(p,false)||!p.functionRole||p.i>=s.length)return null;
    if(p.templateFunction&&readType(p)==null)return null;
    if(readArgs(p)==null||p.i!==s.length)return null;
    return Object.freeze({...p.functionRole,...p.functionIdentity});
  }catch{return null;}
}
function readSaturatedLen(p){const start=p.i,remaining=p.s.length-start;let len=0;while(p.i<p.s.length){const code=p.s.charCodeAt(p.i);if(!isAsciiDigitCode(code))break;if(len<=remaining)len=len*10+(code-48);p.i++;}return p.i===start?-1:len;}
function skipAbiTags(p){while(p.i<p.s.length&&p.s[p.i]==='B'){const saved=p.i;p.i++;const len=readSaturatedLen(p);if(len<=0||p.i+len>p.s.length){p.i=saved;return false;}p.i+=len;}return true;}
function readSourceName(p,isSub=true){const len=readSaturatedLen(p);if(len<=0||p.i+len>p.s.length)return null;const out=p.s.slice(p.i,p.i+len);p.i+=len;if(!skipAbiTags(p))return null;if(isSub)p.subs.push(out);return out;}
function readSubstitution(p){const two=p.s.slice(p.i,p.i+2);if(SUBSTITUTIONS[two]){p.i+=2;return demangleStep(p,SUBSTITUTIONS[two]);}p.i++;let idx='';while(p.i<p.s.length&&p.s[p.i]!=='_')idx+=p.s[p.i++];if(p.s[p.i]!=='_'||(idx&&!/^[0-9A-Z]+$/i.test(idx)))return null;p.i++;const n=idx===''?0:parseInt(idx,36)+1;const res=Number.isSafeInteger(n)?(p.subs[n]||null):null;return res?demangleStep(p,res):null;}
function readTemplateArgs(p){p.i++;const args=[];for(let guard=0;p.i<p.s.length&&p.s[p.i]!=='E'&&guard<64;guard++){const before=p.i,t=p.s[p.i]==='L'?readIntegralTemplateArgument(p):readType(p);if(!t||p.i<=before)return null;args.push(t);}if(p.s[p.i]!=='E'||!args.length)return null;p.i++;return `<${args.join(', ')}>`;}
// Itanium ABI 5.1.6.1: L <type> <number> E. Support only bounded
// integral/enum literals. Floating, pointer, external-name and expression
// encodings remain unsupported; no literal supplies a member type or layout.
function readIntegralTemplateArgument(p){
  p.i++;const code=p.s[p.i];
  const builtin=/^[bcahstijlmxyno]$/.test(code??'');
  if(!builtin&&!/^[1-9NS]$/.test(code??''))return null;
  const type=readType(p);
  if(!type||!builtin&&!/^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(type))return null;
  const negative=p.s[p.i]==='n';if(negative)p.i++;
  INTEGRAL_LIT_STICKY_RE.lastIndex=p.i;
  const match=INTEGRAL_LIT_STICKY_RE.exec(p.s);
  if(!match||negative&&(match[1]==='0'||/^[bhtjmyo]$/.test(code)))return null;
  const magnitude=BigInt(match[1]);
  const bits=INTEGRAL_BITS[code];
  if(bits!=null){
    const unsigned=/^[bhtjmyo]$/.test(code);
    const limit=code==='b'?1n:unsigned?(1n<<BigInt(bits))-1n:(1n<<BigInt(bits-1))-(negative?0n:1n);
    if(magnitude>limit)return null;
  }else if(magnitude>=(1n<<128n))return null;
  p.i+=match[0].length;
  const value=(negative?'-':'')+match[1];
  if(code==='b')return magnitude===0n?'false':'true';
  if(code==='i')return value;
  const suffix=INTEGRAL_SUFFIX[code];
  return suffix?value+suffix:`(${type})${value}`;
}
function readArgs(p){const args=[];for(let guard=0;p.i<p.s.length;guard++){if(guard>=64)return null;const before=p.i,t=readType(p);if(!t||p.i<=before)return null;args.push(t);}if(!args.length)return null;return args.length===1&&args[0]==='void'?'':args.join(', ');}
function readType(p){if(++p.depth>CXX_DEMANGLE_MAX_DEPTH)throw new Error('demangle-depth');try{demangleStep(p);const c=p.s[p.i];if(!c)return null;if(c==='P'){p.i++;const t=readType(p);if(!t)return null;const res=demangleStep(p,`${t} *`);p.subs.push(res);return res;}if(c==='R'){p.i++;const t=readType(p);if(!t)return null;const res=demangleStep(p,`${t} &`);p.subs.push(res);return res;}if(c==='O'){p.i++;const t=readType(p);if(!t)return null;const res=demangleStep(p,`${t} &&`);p.subs.push(res);return res;}if(c==='K'){p.i++;const t=readType(p);if(!t)return null;const res=demangleStep(p,`const ${t}`);p.subs.push(res);return res;}if(c==='V'){p.i++;const t=readType(p);if(!t)return null;const res=demangleStep(p,`volatile ${t}`);p.subs.push(res);return res;}if(c==='N'){p.i++;return demangleStep(p,readNested(p,true));}if(c==='S'){let res;if(p.s.slice(p.i,p.i+2)==='St'){p.i+=2;const tail=readName(p,false);if(!tail)return null;res=demangleStep(p,`std::${tail}`);p.subs.push(res);}else{res=readSubstitution(p);if(!res)return null;}if(p.s[p.i]==='I'){const ta=readTemplateArgs(p);if(!ta)return null;res=demangleStep(p,res+ta);p.subs.push(res);}return res;}if(c==='I')return demangleStep(p,readTemplateArgs(p));if(/\d/.test(c)){const res=demangleStep(p,readSourceName(p,true));if(res==null||p.s[p.i]!=='I')return res;const ta=readTemplateArgs(p);if(!ta)return null;const full=demangleStep(p,res+ta);p.subs.push(full);return full;}const two=p.s.slice(p.i,p.i+2);if(two.length===2&&BUILTIN[two]){p.i+=2;return BUILTIN[two];}if(BUILTIN[c]){p.i++;return BUILTIN[c];}return null;}finally{p.depth--;}}

const SWIFT_KIND=nullDict({C:'class',V:'struct',O:'enum',P:'protocol',F:'func',vg:'getter',vs:'setter',fC:'init',fD:'deinit'});
const SWIFT_KIND_LENGTHS=[...new Set(Object.keys(SWIFT_KIND).map((k)=>k.length))].sort((a,b)=>b-a);
export function demangleSwift(name){
  if(typeof name!=='string'||!name)return null;
  const s=name.startsWith('_$')?name.slice(1):name;
  if(!/^(?:\$s|\$S|_T0)/.test(s))return null;
  const body=s.replace(/^(?:\$s|\$S|_T0)/,'');
  const parts=[];let i=0,guard=0,acceptIdentifiers=true;
  while(i<body.length&&guard++<200){
    if(acceptIdentifiers&&isAsciiDigitCode(body.charCodeAt(i))){
      const digitStart=i,remaining=body.length-digitStart;
      let len=0;
      while(i<body.length){
        const code=body.charCodeAt(i);
        if(!isAsciiDigitCode(code))break;
        if(len<=remaining)len=len*10+(code-48);
        i++;
      }
      if(len<=0||i+len>body.length)return null;
      const word=body.slice(i,i+len);i+=len;
      if(word)parts.push(word);
      continue;
    }
    let kind=null;
    for(const klen of SWIFT_KIND_LENGTHS){const token=body.slice(i,i+klen);if(SWIFT_KIND[token]){kind=token;i+=klen;break;}}
    if(kind){parts.push(`(${SWIFT_KIND[kind]})`);continue;}
    acceptIdentifiers=false;i++;
  }
  if(!parts.length)return null;
  const words=parts.filter(x=>!x.startsWith('(')),kinds=parts.filter(x=>x.startsWith('(')),kind=kinds.length?kinds[kinds.length-1].replace(/[()]/g,''):null;
  if(!words.length)return null;
  return words.join('.')+(kind?`   [${kind}]`:'');
}
function stripInline(s){return s.replace(/std::__(?:[0-9]+|ndk1|cxx11)::/g,'std::').replace(/(^|[^\w:])__(?:[0-9]+|ndk1|cxx11)::/g,'$1std::');}
function splitArgs(s){const out=[];let depth=0,cur='';for(const ch of s){if(ch==='<'||ch==='(')depth++;if(ch==='>'||ch===')')depth--;if(ch===','&&depth===0){out.push(cur.trim());cur='';continue;}cur+=ch;}if(cur.trim())out.push(cur.trim());return out;}
function skipOperatorToken(s,i){if(s.slice(i,i+8)!=='operator')return 0;const prev=i>0?s[i-1]:'';if(/[\w$]/.test(prev))return 0;let j=i+8;while(j<s.length&&s[j]===' ')j++;const m=/^(?:->\*|->|<<=|>>=|<<|>>|<=|>=|<=>|<|>)/.exec(s.slice(j));return m?(j+m[0].length-i):0;}
function findTemplate(s,from=0){let open=-1;for(let i=from;i<s.length;i++){const skip=skipOperatorToken(s,i);if(skip){i+=skip-1;continue;}if(s[i]==='<'){open=i;break;}}if(open<0)return null;let depth=0;for(let i=open;i<s.length;i++){const skip=skipOperatorToken(s,i);if(skip){i+=skip-1;continue;}if(s[i]==='<')depth++;else if(s[i]==='>'&&!--depth)return{open,close:i};}return null;}
const ALIAS=new Map([['std::basic_string|char','std::string'],['std::basic_string|wchar_t','std::wstring'],['std::basic_ostream|char','std::ostream'],['std::basic_istream|char','std::istream'],['std::basic_stringstream|char','std::stringstream']]);
function simplifyStd(s){let out=s,cursor=0;for(let guard=0;guard<40;guard++){const t=findTemplate(out,cursor);if(!t)break;const head=/[\w:~]+$/.exec(out.slice(0,t.open));if(!head){cursor=t.open+1;continue;}const base=head[0],args=splitArgs(out.slice(t.open+1,t.close)).map(simplifyStd),alias=ALIAS.get(`${base}|${args[0]}`);let repl=alias||`${base}<${args.join(', ')}>`;if(!alias&&STD_SINGLE_ARG_RE.test(base)&&args.length>1)repl=`${base}<${args[0]}>`;if(!alias&&STD_PAIR_ARG_RE.test(base)&&args.length>2)repl=`${base}<${args.slice(0,2).join(', ')}>`;const start=t.open-base.length;out=out.slice(0,start)+repl+out.slice(t.close+1);cursor=start+repl.length;if(out.indexOf('<',cursor)<0)break;}return out;}
// The bounded reader above leaves about one C++ name in eight unread (template
// parameters, lambdas, packs, function pointers). The engine's demangler reads
// them; its return type is dropped so both spell a function the same way.
const CXX_SPECIAL_WORDS=/^(?:vtable|VTT|typeinfo(?: name)?|guard variable|reference temporary(?: #\d+)?|construction vtable|(?:non-virtual|virtual|covariant return) thunk|TLS (?:init|wrapper) function)\b/;
function engineCxxName(name){
  if(!/^_?_Z/.test(name)||name.length>CXX_DEMANGLE_MAX_INPUT)return null;
  let text;try{text=demangleSymbol(name);}catch{return null;}
  if(typeof text!=='string'||!text||text===name)return null;
  text=text.replaceAll('(anonymous namespace)','_GLOBAL__N_1');
  if(CXX_SPECIAL_WORDS.test(text))return text;
  let depth=0,start=0;
  for(let i=0;i<text.length;i++){
    if(text.startsWith('operator',i)&&!/[\w$]/.test(text[i-1]??'')&&!/[\w$]/.test(text[i+8]??'')&&depth===0)break;
    const skip=skipOperatorToken(text,i);if(skip){i+=skip-1;continue;}
    const c=text[i];
    if(c==='<'||c==='['||c==='{')depth++;
    else if(c==='>'||c===']'||c==='}')depth--;
    else if(depth===0&&c==='(')break;
    else if(depth===0&&c===' ')start=i+1;
  }
  return text.slice(start);
}
export function readableName(name){if(typeof name!=='string'||!name)return name;const cacheable=name.length<=MAX_CACHE_KEY_LEN;if(cacheable&&readableNameCache.has(name))return readableNameCache.get(name);const cxx=demangleCxx(name)??engineCxxName(name);const out=cxx?simplifyStd(stripInline(cxx)):(demangleSwift(name)||name);return cacheable?cacheSet(readableNameCache,name,out):out;}
export function cxxDestructorVariant(name){if(typeof name!=='string'||!name||name.length>CXX_DEMANGLE_MAX_INPUT)return null;const s=name.startsWith('__Z')?name.slice(1):name;if(!s.startsWith('_Z'))return null;const p={s,i:2,subs:[],depth:0,steps:0,outChars:0};try{readSpecial(p);readName(p,false);return p.dtorVariant||null;}catch{return null;}}
export function demangleSwiftObjcBridgeName(name){if(typeof name!=='string'||!name.startsWith('_Tt'))return null;if(name.startsWith('_TtCs')){const m=/^_TtCs(\d+)(.+)$/.exec(name);if(!m)return null;const len=Number(m[1]);if(!(len>0)||m[2].length<len)return null;return `Swift.${m[2].slice(0,len)}`;}const prefix=/^_Tt(?:CC|GC|C[VOP]?)/.exec(name);if(!prefix)return null;let i=prefix[0].length;const parts=[];while(i<name.length&&parts.length<16){if(!isAsciiDigitCode(name.charCodeAt(i)))break;let len=0;while(i<name.length&&isAsciiDigitCode(name.charCodeAt(i))){len=len*10+(name.charCodeAt(i)-48);i++;if(len>1024)return null;}if(len<=0||i+len>name.length)return null;parts.push(name.slice(i,i+len));i+=len;}return parts.length>=2?parts.join('.'):null;}
export function shortName(name,opts){if(typeof name!=='string'||!name)return name;const keepNs=!!(opts&&opts.keepNamespace);const cache=keepNs?shortNameKeepNsCache:shortNameCache;const cacheable=name.length<=MAX_CACHE_KEY_LEN;if(cacheable&&cache.has(name))return cache.get(name);let s=readableName(name);if(s===name){const out=name.replace(/^_+/,'')||name;return cacheable?cacheSet(cache,name,out):out;}const opCallIdx=s.indexOf('operator()');const paren=opCallIdx>=0?s.indexOf('(',opCallIdx+10):s.indexOf('(');if(paren>0)s=s.slice(0,paren);for(let guard=0;guard<40;guard++){const t=findTemplate(s);if(!t)break;s=s.slice(0,t.open)+s.slice(t.close+1);}s=s.replace(/\s+/g,' ').replace(/ const$/,'').trim();if(!keepNs){const parts=s.split('::');if(parts.length>2&&parts[0]!=='std')s=parts.slice(-2).join('::');}const dtorVar=s.includes('~')?cxxDestructorVariant(name):null;const out=(s||name)+(dtorVar==='D0'||dtorVar==='D2'?` [${dtorVar}]`:'');return cacheable?cacheSet(cache,name,out):out;}
export function isMangled(name){return typeof name==='string'&&!!name&&(/^_?_Z/.test(name)||/^_?\$s/.test(name)||/^_?\$S/.test(name));}
export function findCxxClasses(symbols,limit=5000){const out=new Map();if(!symbols?.names)return[];for(let i=0;i<symbols.names.length;i++){const raw=symbols.names[i],m=raw&&/^_?_Z(TV|TI|TS)(.+)$/.exec(raw);if(!m)continue;const cls=demangleCxx('_Z'+m[2].replace(/^N?/,(s)=>s))||demangleCxx('_ZN'+m[2])||m[2];if(!out.has(cls)){if(out.size>=limit)continue;out.set(cls,{name:cls,vtable:null,typeinfo:null,typeName:null,raw});}const e=out.get(cls);if(m[1]==='TV')e.vtable=symbols.addrs[i];if(m[1]==='TI')e.typeinfo=symbols.addrs[i];if(m[1]==='TS')e.typeName=symbols.addrs[i];}return[...out.values()].sort((a,b)=>(a.name<b.name?-1:a.name>b.name?1:0));}

// Resolver results and chained-pointer options are authority inputs. Validate
// their raw representation before converting anything into a canonical address.
function normalizedResolverAddress(addr){
  if(typeof addr==='bigint')return addr>=0n?addr:null;
  if(typeof addr==='number'&&Number.isSafeInteger(addr)&&addr>=0)return BigInt(addr);
  if(typeof addr==='string'&&addr===addr.trim()&&/^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(addr)){
    try{return BigInt(addr);}catch{return null;}
  }
  return null;
}

function normalizeResolvedPointer(result,raw){
  if(result==null)return{raw,addr:null,binding:null,unresolved:true,reason:'resolver-returned-null'};
  if(typeof result==='bigint'||typeof result==='number'){
    const normalized=normalizedResolverAddress(result);
    if(normalized==null)return{raw,addr:null,binding:null,unresolved:true,reason:'invalid-resolver-address'};
    return{raw,addr:normalized,binding:null,unresolved:false};
  }
  if(typeof result==='object'){
    const addr=result.address??result.addr??null;
    if(addr==null)return{raw,addr:null,binding:result.binding||result.bind||null,unresolved:!result.binding&&!result.bind,reason:result.reason||null,decoded:result};
    const normalized=normalizedResolverAddress(addr);
    if(normalized==null)return{raw,addr:null,binding:null,unresolved:true,reason:'invalid-resolver-address'};
    return{raw,addr:normalized,binding:result.binding||result.bind||null,unresolved:false,reason:result.reason||null,decoded:result};
  }
  return{raw,addr:null,binding:null,unresolved:true,reason:'invalid-resolver-result'};
}

const SUPPORTED_CHAINED_POINTER_FORMATS=new Set([1,2,6,7,9,10,12]);

function decodeChainedVtablePointer(raw,format,imageBase){
  const base=imageBase==null?null:imageBase;

  // dyld_chained_ptr_64[_OFFSET]: both layouts carry target:36 + high8:8.
  // Format 2 encodes a preferred vmaddr; format 6 encodes a vm offset, so
  // high8 participates before the image base is added for the OFFSET form.
  if(format===2||format===6){
    const bind=!!((raw>>63n)&1n);
    if(bind)return{raw,addr:null,binding:{kind:'chained-bind',ordinal:Number(raw&0xffffffn)},unresolved:false,pointerFormat:format};
    const target=raw&0xfffffffffn;
    const high8=(raw>>36n)&0xffn;
    if(format===6){
      if(base==null)return{raw,addr:null,binding:null,unresolved:true,reason:'image-base-required-for-offset-rebase',pointerFormat:format};
      return{raw,addr:BigInt.asUintN(64,(base+target)|(high8<<56n)),binding:null,unresolved:false,pointerFormat:format};
    }
    return{raw,addr:BigInt.asUintN(64,target|(high8<<56n)),binding:null,unresolved:false,pointerFormat:format};
  }

  // Generic arm64e layouts share auth/bind bit placement but not target
  // coordinates. Apple dyld defines formats 1 and 10 unauthenticated rebases
  // as vmaddr, while 7/9/12 use vm offsets. Authenticated rebases always carry
  // a 32-bit runtime offset. USERLAND24 only changes the bind ordinal width.
  if([1,7,9,10,12].includes(format)){
    const auth=!!((raw>>63n)&1n),bind=!!((raw>>62n)&1n);
    const ordinalMask=format===12?0xffffffn:0xffffn;
    if(bind)return{raw,addr:null,binding:{kind:'chained-bind',ordinal:Number(raw&ordinalMask),authenticated:auth},unresolved:false,pointerFormat:format};
    if(auth){
      if(base==null)return{raw,addr:null,binding:null,unresolved:true,reason:'image-base-required-for-auth-rebase',pointerFormat:format};
      return{raw,addr:base+(raw&0xffffffffn),binding:null,unresolved:false,pointerFormat:format,authenticated:true};
    }
    const target=raw&0x7ffffffffffn;
    const high8=(raw>>43n)&0xffn;
    const vmOffset=(format===7||format===9||format===12);
    if(vmOffset){
      if(base==null)return{raw,addr:null,binding:null,unresolved:true,reason:'image-base-required-for-offset-rebase',pointerFormat:format};
      return{raw,addr:BigInt.asUintN(64,(base+target)|(high8<<56n)),binding:null,unresolved:false,pointerFormat:format};
    }
    return{raw,addr:BigInt.asUintN(64,target|(high8<<56n)),binding:null,unresolved:false,pointerFormat:format};
  }
  return{raw,addr:null,binding:null,unresolved:true,reason:'unsupported-chained-pointer-format',pointerFormat:format};
}

// C++ vtable/RTTI components are native-pointer words. arm64_32 (watchOS) uses
// the AArch64 ISA with an ILP32 pointer ABI and Clang emits 4-byte components,
// so a fixed 8-byte read concatenates adjacent 32-bit slots into fabricated
// targets (#8406). Carry the selected slice's canonical capability through to
// this parser instead of maintaining a second architecture-width table here.
export function rttiPointerContextForSlice(slice, baseContext={}){
  const info=slice?.info||{},capability=slice?.capability||{};
  const architecture=capability.architecture??info.architecture??baseContext.architecture??baseContext.arch;
  const pointerBits=capability.pointerBits??info.pointerBits??baseContext.pointerBits;
  return{
    ...baseContext,
    ...(architecture!=null?{architecture}:{}),
    ...(pointerBits!=null?{pointerBits}:{}),
  };
}
function rttiPointerBytesFor(opts={}){
  const rawBytes=opts.pointerBytes??opts.pointerSize;
  const rawBits=opts.pointerBits;
  const bytes=rawBytes==null?null:(rawBytes===4||rawBytes===8?rawBytes:null);
  const bits=rawBits==null?null:(rawBits===32?4:rawBits===64?8:null);
  if((rawBytes!=null&&bytes==null)||(rawBits!=null&&bits==null)||(bytes!=null&&bits!=null&&bytes!==bits))return null;
  if(bits!=null)return bits;
  if(bytes!=null)return bytes;
  // A declared architecture without its ABI width is insufficient evidence.
  // Keep the historical LP64 default only for context-free legacy callers.
  if(opts.architecture!=null||opts.arch!=null)return null;
  return 8;
}
function rttiUnreadablePointerAbi(addr,reason,pointerBytes=null){
  return{addr,pointerBytes,offsetToTop:null,typeinfo:null,typeinfoRaw:null,typeinfoBinding:null,
    typeinfoUnresolved:true,typeinfoReason:reason,reason,slots:[]};
}

async function resolveVtablePointer(raw,address,opts,pointerBytes=8){
  if(raw===0n){
    // REG-ELF-RELOCATED-DATA (tests/loader-elf-relocated-data.test.mjs): a RELA
    // image stores 0 in every vtable word; the relocation holds the function.
    // Without a relocation at this address the word really is null.
    let relocated=null;
    if(typeof opts.resolvePointer==='function'){
      try{relocated=normalizeResolvedPointer(await opts.resolvePointer(raw,{address,pointerFormat:opts.pointerFormat??null,imageBase:null}),raw);}catch{relocated=null;}
    }
    return relocated&&!relocated.unresolved?relocated:{raw,addr:0n,binding:null,unresolved:false};
  }
  // dyld chained-pointer formats describe 64-bit pointer encodings; an ILP32
  // vtable must not be decoded through them.
  if(pointerBytes===4&&opts.pointerFormat!=null)return{raw,addr:null,binding:null,unresolved:true,reason:'ilp32-chained-pointer-format-unsupported'};
  const pointerFormat=opts.pointerFormat??null;
  if(pointerFormat!=null&&(
    typeof pointerFormat!=='number'||!Number.isSafeInteger(pointerFormat)||!SUPPORTED_CHAINED_POINTER_FORMATS.has(pointerFormat)
  ))return{raw,addr:null,binding:null,unresolved:true,reason:'invalid-pointer-format'};
  let imageBase=null;
  if(opts.imageBase!=null){
    imageBase=normalizedResolverAddress(opts.imageBase);
    if(imageBase==null)return{raw,addr:null,binding:null,unresolved:true,reason:'invalid-image-base'};
  }
  if(typeof opts.resolvePointer==='function'){
    try{return normalizeResolvedPointer(await opts.resolvePointer(raw,{address,pointerFormat,imageBase}),raw);}catch(e){return{raw,addr:null,binding:null,unresolved:true,reason:`pointer-resolver-failed:${e?.message||'unknown'}`};}
  }
  if(pointerFormat!=null)return decodeChainedVtablePointer(raw,pointerFormat,imageBase);
  // Plain relocations are already materialized as canonical user-space VAs.
  // Values with high encoding/tag bits are not safe to reinterpret by masking:
  // without fixup context a bind ordinal and a rebase target are indistinguishable.
  const ceiling=pointerBytes===4?0xffffffffn:0x0000ffffffffffffn;
  if(raw<=ceiling)return{raw,addr:raw,binding:null,unresolved:false};
  return{raw,addr:null,binding:null,unresolved:true,reason:'encoded-pointer-without-fixup-context'};
}

export async function readVtable(read,vtableAddr,symbols,maxSlots=64,opts={}){
  if(maxSlots&&typeof maxSlots==='object'){opts=maxSlots;maxSlots=opts.maxSlots||64;}
  maxSlots=Math.max(1,Math.min(4096,Number(maxSlots)||64));
  const rawSlotCount=opts?.slotCount;
  const isExactMode=typeof rawSlotCount==='number'&&Number.isSafeInteger(rawSlotCount)&&rawSlotCount>=0;
  const slotLimit=isExactMode?Math.min(4096,rawSlotCount):maxSlots;
  const pointerBytes=rttiPointerBytesFor(opts||{});
  if(pointerBytes==null)return rttiUnreadablePointerAbi(vtableAddr,'unknown-pointer-abi');
  if(pointerBytes===4&&(opts||{}).pointerFormat!=null)return rttiUnreadablePointerAbi(vtableAddr,'ilp32-chained-pointer-format-unsupported',4);
  const bytes=await read(vtableAddr,(slotLimit+2)*pointerBytes);
  if(!bytes||bytes.length<2*pointerBytes)return null;
  const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),slots=[];
  const wordAt=(offset)=>pointerBytes===4?BigInt(dv.getUint32(offset,true)):dv.getBigUint64(offset,true);
  const offsetToTop=BigInt.asIntN(pointerBytes*8,wordAt(0));
  const typeinfoRaw=wordAt(pointerBytes);
  const typeinfoResolved=await resolveVtablePointer(typeinfoRaw,BigInt(vtableAddr)+BigInt(pointerBytes),opts||{},pointerBytes);
  // isExactMode computed above from validated opts.slotCount
  const isExecutable=typeof opts?.isExecutable==='function'
    ? opts.isExecutable
    : (typeof opts?.isCodeAddress==='function' ? opts.isCodeAddress : null);
  const pointerFormat=opts?.pointerFormat??null;

  for(let i=2;i<slotLimit+2&&(i+1)*pointerBytes<=bytes.length;i++){
    const raw=wordAt(i*pointerBytes);
    let directName=null,directNameChecked=false;
    const resolved=await resolveVtablePointer(raw,BigInt(vtableAddr)+BigInt(i*pointerBytes),opts||{},pointerBytes);
    const addr=resolved.addr;
    // A relocated or bound word is a pointer whatever its file bytes say.
    const isPointer=typeof opts?.resolvePointer==='function'&&!resolved.unresolved&&(resolved.binding!=null||(addr!=null&&addr!==raw));
    const word=isPointer&&addr!=null?addr:raw;
    // Structural vtable end detection (when not running in exact slotCount mode, and not an encoded pointer format):
    if(!isExactMode && pointerFormat==null){
      const signedWord=BigInt.asIntN(pointerBytes*8,raw);
      // A secondary subtable / next vtable starts with an offset-to-top word
      // (0 or a small negative number) followed by a typeinfo pointer. A small
      // negative word alone is not proof: on ILP32 (and in high address
      // ranges) it can be a real code pointer. Stop only when the next word is
      // a typeinfo symbol, or when the word is known not to be code.
      if(!isPointer&&signedWord<=0n&&signedWord>-(1n<<BigInt(pointerBytes*8-4))){
        let nextRaw=(i+2)*pointerBytes<=bytes.length?wordAt((i+1)*pointerBytes):null;
        if(nextRaw!=null&&typeof opts?.resolvePointer==='function'){
          nextRaw=(await resolveVtablePointer(nextRaw,BigInt(vtableAddr)+BigInt((i+1)*pointerBytes),opts,pointerBytes)).addr??nextRaw;
        }
        const nextName=nextRaw!=null&&symbols?(symbols.nameAt(nextRaw)||symbols.label(nextRaw)):null;
        if(nextName&&/^_?_ZTI/.test(nextName))break;
        if(signedWord<0n&&isExecutable!=null&&!isExecutable(raw))break;
      }
      // If a slot points directly to a known typeinfo or typeinfo name symbol (_ZTI or _ZTS), the slot run has ended
      directName=symbols&&!(isPointer&&addr==null)?(symbols.nameAt(word)||symbols.label(word)):null;
      directNameChecked=true;
      if(directName&&/^_?_ZT[IS]/.test(directName))break;
    }

    if(!isExactMode&&isExecutable!=null&&addr!=null&&addr!==0n){
      if(!isExecutable(addr))break;
    }

    const name=addr!=null&&addr!==0n&&symbols?(directNameChecked&&addr===word?directName:(symbols.nameAt(addr)||symbols.label(addr))):null;
    slots.push({index:i-2,raw,addr,binding:resolved.binding||null,unresolved:!!resolved.unresolved,reason:resolved.reason||null,name:name||null,readable:name?readableName(name):null});
  }
  return{addr:vtableAddr,pointerBytes,offsetToTop,typeinfo:typeinfoResolved.addr,typeinfoRaw,typeinfoBinding:typeinfoResolved.binding||null,typeinfoUnresolved:!!typeinfoResolved.unresolved,typeinfoReason:typeinfoResolved.reason||null,slots};
}

// PR #10172, REG-UI-10172-NAME. Keep the actual symbol for lookup, editing
// and export. Offset labels (e.g. __Z3foov+0x40) need their suffix intact.
/** @param {string | null | undefined} name */
export function prettyName(name) {
  // REG-RUST-V0-NAME: function lists showed _RNvMs7_NtCsjr… for Rust code.
  const rust = rustV0Callable(name);
  if (rust) return (rust.owner ? rust.owner + '::' : '') + rust.leaf + (rust.special ? `::{${rust.special}}` : '');
  if (!name || !isMangled(name)) return name;
  const offset = name.match(/\+0x[0-9a-f]+$/i)?.[0] || '';
  const symbol = offset ? name.slice(0, -offset.length) : name;
  return (shortName(symbol) || symbol) + offset;
}

/*
 * REG-RUST-V0-NAME (tests/rust-v0-goal-names.test.mjs)
 *
 * A Rust v0 symbol spells crate hashes, back references and generic arguments
 * next to its real words. Searching that spelling invented evidence:
 *   _RNvXsz_NtCs8xXCd10qIOL_17cryptography_x5096common…5clone
 * matched "cooldown", because the crate hash 8xXCd10qIOL splits into "Cd".
 *
 * Read the symbol by its grammar and keep the callable and its enclosing type.
 * An ordinary name can also start with _R (_RewardCoin, _RC4_set_key), so
 * anything that is not one complete v0 symbol returns null and keeps the
 * existing treatment. RustV0 in auto_rank_words.hpp is the same reader for
 * automatic analysis. The rustc grammar: RFC 2603.
 */
const RUST_MAX_DEPTH = 64;
const RUST_MAX_STEPS = 4096;
const RUST_BASIC_TYPES = 'abcdefhijlmnopstuvxyz';
const RUST_INTEGER_TYPES = 'abchijlmnostxy';

/** @typedef {{leaf:string, owner:string, root:string, special:string}} RustPath */

/**
 * @param {unknown} symbol
 * @returns {RustPath | null}
 */
export function rustV0Callable(symbol) {
  if (typeof symbol !== 'string') return null;
  const name = symbol;
  const start = name.startsWith('_R') ? 2 : name.startsWith('__R') ? 3 : 0;
  if (!start || !'NIXYM'.includes(name[start] || ' ')) return null;
  let i = start, steps = 0, depth = 0, bad = false;
  /** @type {RustPath} */
  const none = { leaf: '', owner: '', root: '', special: '' };

  const eat = (c) => (name[i] === c ? (i++, true) : false);
  const fail = () => { bad = true; return none; };
  function base62() {
    if (eat('_')) return 0;
    let value = 0;
    while (/[0-9A-Za-z]/.test(name[i] || '')) {
      const c = name.charCodeAt(i++);
      // Crate hashes are 64-bit. Only small back reference offsets need a value.
      if (value < 10000000) value = value * 62 + (c < 58 ? c - 48 : c > 96 ? c - 87 : c - 29);
    }
    if (!eat('_')) bad = true;
    return value + 1;
  }
  function word() {
    const punycode = eat('u');
    const first = i;
    let size = 0;
    while (name[i] >= '0' && name[i] <= '9') {
      size = size * 10 + (name.charCodeAt(i++) - 48);
      if (size > name.length || (i - first === 1 && size === 0)) break;
    }
    if (i === first) { bad = true; return ''; }
    eat('_');
    if (size > name.length - i) { bad = true; return ''; }
    const text = name.slice(i, i += size);
    // Only the basic code points before the last delimiter are literal text.
    return punycode ? text.slice(0, Math.max(0, text.lastIndexOf('_'))) : text;
  }
  function identifier() {
    if (eat('s')) base62();
    return word();
  }
  // A back reference must point strictly before itself.
  function backref(read) {
    const at = i - 1, target = start + base62();
    if (bad || target >= at) return fail();
    const resume = i;
    i = target;
    const result = read();
    i = resume;
    return result;
  }
  function nested(read) {
    if (bad || ++steps > RUST_MAX_STEPS || depth >= RUST_MAX_DEPTH) return fail();
    ++depth;
    const result = read();
    --depth;
    return bad ? none : result;
  }
  const owned = (type, root) => ({ leaf: type.leaf, owner: '', root, special: '' });

  function path() { return nested(readPath); }
  function readPath() {
    const tag = name[i++];
    if (tag === 'C') {
      const crate = identifier();
      return { leaf: crate, owner: '', root: crate, special: '' };
    }
    if (tag === 'N') {
      const space = name[i++] || '';
      if (!/[A-Za-z]/.test(space)) return fail();
      const parent = path(), own = identifier();
      // Closures and compiler shims ({shim:vtable}) belong to their function.
      return own && space > 'Z' ? { leaf: own, owner: parent.leaf, root: parent.root, special: '' }
        : { ...parent, special: space === 'C' ? 'closure' : own || 'item' };
    }
    if (tag === 'M' || tag === 'X') {
      if (eat('s')) base62();
      const { root } = path(), self = type();
      if (tag === 'X') path();
      return owned(self, root);
    }
    if (tag === 'Y') {
      const self = type();
      return owned(self, path().root);
    }
    if (tag === 'I') {
      const base = path();
      while (!bad && !eat('E')) argument();
      return base;
    }
    return tag === 'B' ? backref(path) : fail();
  }
  function argument() {
    if (eat('L')) base62();
    else if (eat('K')) constant();
    else type();
  }
  function type() { return nested(readType); }
  function readType() {
    const tag = name[i] || ' ';
    if (RUST_BASIC_TYPES.includes(tag)) { i++; return none; }
    if ('CNMXYI'.includes(tag)) return path();
    i++;
    if (tag === 'B') return backref(type);
    if (tag === 'S' || tag === 'P' || tag === 'O') return type();
    if (tag === 'A') { const item = type(); constant(); return item; }
    if (tag === 'R' || tag === 'Q') { if (eat('L')) base62(); return type(); }
    if (tag === 'T') { while (!bad && !eat('E')) type(); return none; }
    if (tag === 'F') {
      if (eat('G')) base62();
      eat('U');
      if (eat('K') && !eat('C')) word();
      while (!bad && !eat('E')) type();
      type();
      return none;
    }
    if (tag === 'D') {
      if (eat('G')) base62();
      let first = null;
      while (!bad && !eat('E')) {
        const item = path();
        first ??= item;
        while (!bad && eat('p')) { word(); if (eat('K')) constant(); else type(); }
      }
      if (!eat('L')) return fail();
      base62();
      return first || none;
    }
    return fail();
  }
  function constant() { return nested(readConstant); }
  function readConstant() {
    const tag = name[i++] || ' ';
    if (tag === 'p') return none;
    if (tag === 'B') return backref(constant);
    if (!RUST_INTEGER_TYPES.includes(tag)) return fail();
    eat('n');
    while (/[0-9a-f]/.test(name[i] || '')) i++;
    return eat('_') ? none : fail();
  }

  const result = path();
  // Optional instantiating crate, then nothing or a compiler suffix (.llvm.…).
  if (!bad && i < name.length && name[i] !== '.' && name[i] !== '$') path();
  if (bad || !result.leaf || (i < name.length && name[i] !== '.' && name[i] !== '$')) return null;
  return result;
}
