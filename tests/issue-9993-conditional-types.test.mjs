import test from 'node:test';
import assert from 'node:assert/strict';
import {parseLocalTypesHeader,compileParsedHeaderToIr} from '../js/analysis/types/core/c11-header-parser.js';
import { compileTil1, Til1View } from '../js/analysis/types/core/til-binary-compiler.js';
import { TilLiteResolver } from '../js/analysis/types/core/til-lite-resolver.js';
import { HEX_KIND, TIL_NS } from '../js/analysis/types/core/til-lite-data.js';
const cases=[
  [
    "different typedef",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef long long T;\n#endif\nstruct S{T a;};",
    null
  ],
  [
    "same typedef",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef int T;\n#endif\nstruct S{T a;};",
    4
  ],
  [
    "same typedef synonym",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef signed int T;\n#endif\nstruct S{T a;};",
    4
  ],
  [
    "signedness differs",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef unsigned int T;\n#endif\nstruct S{T a;};",
    null
  ],
  [
    "same long synonym",
    "#include \"config.h\"\n#ifdef X\ntypedef long T;\n#else\ntypedef signed long T;\n#endif\nstruct S{T a;};",
    8
  ],
  [
    "different typedef used within equal struct",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\nstruct S{T a;};\n#else\ntypedef long long T;\nstruct S{T a;};\n#endif\n",
    null
  ],
  [
    "different enum array extent",
    "#include \"config.h\"\n#ifdef X\nenum E {N=4};\n#else\nenum E {N=8};\n#endif\nstruct S{char a[N];};",
    null
  ],
  [
    "different tag kinds",
    "#include \"config.h\"\n#ifdef X\nstruct T{int a;};\n#else\nunion T{long long a;};\n#endif\nstruct S{struct T a;};",
    null
  ],
  [
    "equal inner branch with conflicting alias",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef long long T;\n#endif\nstruct S{\n#ifdef Y\nT a;\n#else\nT a;\n#endif\n};",
    null
  ],
  [
    "guard",
    "#ifndef HEADER_H\n#define HEADER_H\n#include \"config.h\"\nstruct S{int a;};\n#endif",
    4
  ],
  [
    "unknown outer nested equal",
    "#include \"config.h\"\nstruct S {\n#ifdef X\n#ifdef Y\nint a;\n#else\nint a;\n#endif\n#else\nint a;\n#endif\n};",
    4
  ],
  [
    "unknown outer optional",
    "#include \"config.h\"\nstruct S {\n#ifdef X\n#ifdef Y\nint a;\n#endif\n#else\nint a;\n#endif\n};",
    null
  ],
  [
    "no else",
    "#include \"config.h\"\nstruct S {\n#ifdef X\nint a;\n#elif defined(Y)\nint a;\n#endif\n};",
    null
  ],
  [
    "different macro array",
    "#include \"config.h\"\n#ifdef X\n#define N 4\n#else\n#define N 8\n#endif\nstruct S{char a[N];};",
    null
  ],
  [
    "known override",
    "#include \"config.h\"\n#define X 0\nstruct S{\n#if X\nint a;\n#else\nlong long a;\n#endif\n};",
    8
  ],
  [
    "different tags value",
    "#include \"config.h\"\n#ifdef X\nstruct T{int a;};\n#else\nstruct T{long long a;};\n#endif\nstruct S{struct T a;};",
    null
  ],
  [
    "different tags pointer",
    "#include \"config.h\"\n#ifdef X\nstruct T{int a;};\n#else\nstruct T{long long a;};\n#endif\nstruct S{struct T *a;};",
    8
  ],
  [
    "alias dependency chain",
    "#include \"config.h\"\n#ifdef X\ntypedef int A;\n#else\ntypedef long long A;\n#endif\ntypedef A B;\nstruct S{B a;};",
    null
  ],
  [
    "array typedef different",
    "#include \"config.h\"\n#ifdef X\ntypedef char A[4];\n#else\ntypedef char A[8];\n#endif\nstruct S{A a;};",
    null
  ],
  [
    "array typedef same",
    "#include \"config.h\"\n#ifdef X\ntypedef char A[4];\n#else\ntypedef char A[4];\n#endif\nstruct S{A a;};",
    4
  ],
  [
    "nested different struct",
    "#include \"config.h\"\n#ifdef X\nstruct T {int a;};\n#else\nstruct T {float a;};\n#endif\nstruct S{struct T t;};",
    null
  ],
  [
    "known typedef",
    "#include \"config.h\"\n#if 1\ntypedef int A;\n#else\ntypedef long long A;\n#endif\nstruct S{A a;};",
    4
  ],
  [
    "enum tag collision",
    "#include \"config.h\"\n#ifdef X\nstruct T {int a;};\n#else\nenum T { A=0};\n#endif\nstruct S{struct T a;};",
    null
  ],
  [
    "optional alias fixed",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#endif\nstruct S{T a;};",
    4
  ],
  [
    "independent type",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef long long T;\n#endif\nstruct S{char a;};",
    1
  ],
  [
    "different alias pointer status",
    "#include \"config.h\"\n#ifdef X\ntypedef int *T;\n#else\ntypedef long long T;\n#endif\nstruct S{T a;};",
    null
  ],
  [
    "different align",
    "#include \"config.h\"\n#ifdef X\n_Alignas(8) struct T{char a;};\n#else\n_Alignas(16) struct T{char a;};\n#endif\nstruct S{struct T a;};",
    null
  ],
  [
    "different align zero to 16",
    "#include \"config.h\"\n#ifdef X\nstruct T{char a;};\n#else\n_Alignas(16) struct T{char a;};\n#endif\nstruct S{struct T a;};",
    null
  ],
  [
    "same semantic top alignment",
    "#include \"config.h\"\n#ifdef X\n_Alignas(16) struct T{char a;};\n#else\nstruct __attribute__((aligned(16))) T{char a;};\n#endif\nstruct S{struct T a;};",
    16
  ],
  [
    "later unconditional conflict",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef long long T;\n#endif\ntypedef int T;\nstruct S{T a;};",
    null
  ],
  [
    "same struct synonym",
    "#include \"config.h\"\n#ifdef X\nstruct S{int a;};\n#else\nstruct S{signed int a;};\n#endif\n",
    4
  ],
  [
    "same struct names differ",
    "#include \"config.h\"\n#ifdef X\nstruct S{int a;};\n#else\nstruct S{int b;};\n#endif\n",
    null
  ],
  [
    "same members",
    "#include \"config.h\"\nstruct S{\n#ifdef X\nint a;\n#else\nint a;\n#endif\n\n};",
    4
  ],
  [
    "different members",
    "#include \"config.h\"\nstruct S{\n#ifdef X\nint a;\n#else\nlong long a;\n#endif\n\n};",
    null
  ],
  [
    "same macro member",
    "#include \"config.h\"\nstruct S{\n#ifdef X\n#define N 4\nchar a[N];\n#else\n#define N 4\nchar a[N];\n#endif\n\n};",
    4
  ],
  [
    "different macro member",
    "#include \"config.h\"\nstruct S{\n#ifdef X\n#define N 4\nchar a[N];\n#else\n#define N 8\nchar a[N];\n#endif\n\n};",
    null
  ],
  [
    "opaque alias pointer",
    "#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef long long T;\n#endif\nstruct S{T *a;};",
    8
  ],
  [
    "split typedef",
    "#include \"config.h\"\ntypedef\n#ifdef X\nint\n#else\nlong long\n#endif\n\nT;\nstruct S{T a;};",
    null
  ],
  [
    "split typedef same",
    "#include \"config.h\"\ntypedef\n#ifdef X\nint\n#else\nint\n#endif\n\nT;\nstruct S{T a;};",
    4
  ],
  [
    "ordinary known guard",
    "#include \"config.h\"\n#ifndef H\n#define H\nstruct S{int a;};\n#endif",
    4
  ],
  [
    "reserved whole-file guard",
    "#ifndef __HEADER_H__\n#define __HEADER_H__\nstruct S{int a;};\n#endif",
    4
  ],
  [
    "unknown target fallback",
    "#ifndef __APPLE__\n#define __APPLE__ 1\n#endif\nstruct S{char a[__APPLE__];};",
    null
  ],
  [
    "explicit Apple target",
    "#ifndef __APPLE__\n#define __APPLE__ 1\n#endif\nstruct S{char a[__APPLE__];};",
    1,
    {
      "target": "arm64-apple-darwin"
    }
  ],
  [
    "externally known default",
    "#include \"config.h\"\n#ifndef N\n#define N 256\n#endif\nstruct S{char a[N];};",
    32,
    {
      "defines": {
        "N": 32
      }
    }
  ],
  [
    "explicitly absent default",
    "#include \"config.h\"\n#ifndef N\n#define N 256\n#endif\nstruct S{char a[N];};",
    256,
    {
      "undefines": [
        "N"
      ]
    }
  ],
  [
    "unknown external default",
    "#include \"config.h\"\n#ifndef N\n#define N 256\n#endif\nstruct S{char a[N];};",
    null
  ],
  [
    "inline partial alias pointer",
    "#include \"config.h\"\ntypedef struct T{\n#ifdef X\nint a;\n#else\nlong long a;\n#endif\n} T;\nstruct S{T *p;};",
    8
  ],
  [
    "different branch includes",
    "#include \"config.h\"\nstruct S{\n#ifdef X\n#include \"a.h\"\nint a;\n#else\n#include \"b.h\"\nint a;\n#endif\n};",
    null
  ]
];
for(const [name,source,expected,options] of cases)test('PR #9993 conditional types: '+name,()=>{
 const ir=compileParsedHeaderToIr(parseLocalTypesHeader(source,options));
 assert.equal(ir.structLayouts.find(x=>x.name==='S')?.totalSize??null,expected);
});
test('PR #9993 conditional types: no false alias/function publication',()=>{
 const ir=compileParsedHeaderToIr(parseLocalTypesHeader("#include \"config.h\"\n#ifdef X\ntypedef int T;\n#else\ntypedef long long T;\n#endif\ntypedef T B;\nT f(T x);\nint good(int x);\nstruct S{B a;};"));
 assert.equal(ir.types.some(x=>x.name==='T'||x.name==='B'),false);
 assert.equal(ir.functions.some(x=>x.name==='f'),false);
 assert.equal(ir.functions.some(x=>x.name==='good'),true);
});
test('PR #9993 conditional types: partial composite pointer retains named tag',()=>{
 const ir=compileParsedHeaderToIr(parseLocalTypesHeader(cases.find(x=>x[0]==='inline partial alias pointer')[1]));
 const member=ir.structLayouts.find(x=>x.name==='S').members[0];
 const tag=ir.types.find(x=>x.name==='T');
 assert.equal(member.hexType&0xffff,tag.tid);
});
test('PR #9993 conditional types: 1000 equal branches remain exact',()=>{
 const source='#include "config.h"\nstruct S{\n'+Array.from({length:1000},(_,i)=>'#ifdef X\nint a'+i+';\n#else\nint a'+i+';\n#endif\n').join('')+'};';
 assert.equal(compileParsedHeaderToIr(parseLocalTypesHeader(source)).structLayouts.find(x=>x.name==='S')?.totalSize,4000);
});


// Distinct TIDs with one display name must never resolve by insertion order.
test('PR #9993 TIL duplicate names retain numeric identity and fail closed on bare lookup', () => {
  const mk = (tid, name, kind, bits) => ({ tid, name, kind, bits, byteSize: bits / 8, qualifiers: 0, pointeeTid: 0 });
  const a = mk(TIL_NS.PACK_MIN, 'T', HEX_KIND.STRUCT, 32);
  const b = mk(TIL_NS.PACK_MIN + 1, 'T', HEX_KIND.UNION, 64);
  const c = mk(TIL_NS.PACK_MIN + 2, 'Unique', HEX_KIND.STRUCT, 32);
  const core = new Til1View(compileTil1({ isCore: true, localTidRelative: false, types: [mk(TIL_NS.CORE_MIN, 'T', HEX_KIND.STRUCT, 16)] }));
  for (const types of [[a,b,c],[b,a,c]]) {
    const view = new Til1View(compileTil1({ localTidRelative: false, types }));
    assert.equal(view.getTypeByName('T'), null);
    assert.equal(view.isTypeNameAmbiguous('T'), true);
    assert.equal(view.getTypeByTid(a.tid).kind, HEX_KIND.STRUCT);
    assert.equal(view.getTypeByTid(b.tid).kind, HEX_KIND.UNION);
    assert.equal(view.getTypeByName('Unique').tid, c.tid);
    assert.equal(view.isTypeNameAmbiguous('Missing'), false);
    const resolver = new TilLiteResolver({ coreTilView: core });
    resolver.mountPack('A', view);
    assert.equal(resolver.resolveType('T'), null);
    assert.equal(resolver.resolveType(a.tid).kind, HEX_KIND.STRUCT);
    assert.equal(resolver.resolveType(b.tid).kind, HEX_KIND.UNION);
    assert.equal(resolver.resolveType('Unique').tid, c.tid);
    resolver.unmountPack('A');
    assert.equal(resolver.resolveType('T').tid, TIL_NS.CORE_MIN);
  }
});


test('PR #10046 resolved conditional composite variants cannot publish a false layout or by-value function',()=>{
  const source='#include "config.h"\n#ifdef X\ntypedef int T;\nstruct S{T a;};\nstruct WideOnly{T a;};\n#else\ntypedef long long T;\nstruct S{T a;};\nstruct OtherOnly{T a;};\n#endif\nstruct S get(void);\nstruct S *pointer(void);';
  const ir=compileParsedHeaderToIr(parseLocalTypesHeader(source));
  assert.equal(ir.structLayouts.some(x=>x.name==='S'),false);
  assert.equal(ir.functions.some(x=>x.name==='get'),false);
  assert.equal(ir.functions.some(x=>x.name==='pointer'),true);
  assert.equal(ir.structLayouts.find(x=>x.name==='WideOnly')?.totalSize,4);
  assert.equal(ir.structLayouts.find(x=>x.name==='OtherOnly')?.totalSize,8);
  const same=source.replace('typedef long long T;','typedef signed int T;');
  const exact=compileParsedHeaderToIr(parseLocalTypesHeader(same));
  assert.equal(exact.structLayouts.find(x=>x.name==='S')?.totalSize,4);
  assert.equal(exact.functions.some(x=>x.name==='get'),true);
});

test('PR #10046 known outer pointer array shape survives unknown pointee and depth limit',()=>{
  const deep='typedef int A0;'+Array.from({length:12},(_,i)=>'typedef A'+i+' A'+(i+1)+';').join('');
  for(const [source,options,offset,size] of [
    ['typedef int A[sizeof(int)]; typedef A *P[2]; struct S{P pair; char next;};',{},16,24],
    ['typedef int A[sizeof(int)]; typedef A *P[2]; typedef P Q[3]; struct S{Q pair; char next;};',{},48,56],
    [deep+'typedef A12 *P[2]; struct S{P pair; char next;};',{maxDepth:6},16,24],
    ['typedef int A[4]; typedef A *P[2]; struct S{P pair; char next;};',{},16,24],
  ]){
    const ir=compileParsedHeaderToIr(parseLocalTypesHeader(source,options));
    const layout=ir.structLayouts.find(x=>x.name==='S');
    assert.equal(layout?.totalSize,size,source);
    assert.equal(layout?.members.find(x=>x.name==='pair')?.size,offset,source);
    assert.equal(layout?.members.find(x=>x.name==='next')?.offset,offset,source);
  }
  const unknown='#include "config.h"\ntypedef int A[sizeof(int)];\ntypedef A *P[N];\nstruct S{P pair;char next;};';
  assert.equal(compileParsedHeaderToIr(parseLocalTypesHeader(unknown)).structLayouts.some(x=>x.name==='S'),false);
});
