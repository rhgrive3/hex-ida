#!/usr/bin/env python3
"""A52 only. Run an isolated C++ expression printer on typed leaves; never run emitted C."""
from pathlib import Path
import argparse, collections, hashlib, json, subprocess, tempfile
def ensure(b,message):
    if not b: raise ValueError(message)
def digest(data):
    return hashlib.sha1(b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()
opnames='EQ NE ULT ULE UGT UGE SLT SLE SGT SGE TST_EQ_ZERO TST_NE_ZERO TST_LT_ZERO TST_GE_ZERO TST_GT_ZERO TST_LE_ZERO ADD_EQ_ZERO ADD_NE_ZERO ADD_CARRY ADD_NOCARRY ADD_LT_ZERO ADD_GE_ZERO SUB_LT_ZERO SUB_GE_ZERO'.split()
def fixtures():
    for w in (32,64):
        for mode in ['uu','ii','iu']+(['wide'] if w==32 else []):
            for op in opnames: yield w,mode,op
        for mode in ('zero','posL','posR'):
            for op in opnames[:10]: yield w,mode,op
        for mode in ('fpvar','fpzero'):
            for op in ['EQ','NE','SLT','SLE','SGT','SGE']:yield w,mode,op
inputs=list(fixtures())
ensure(len(set(inputs))==len(inputs)==252,'fixture lists')
def ctype(w,mode):
    if mode.startswith('fp'): return ['float' if w==32 else 'double']*2
    s,u='int%d_t'%w,'uint%d_t'%w
    return {'ii':[s,s],'iu':[s,u],'wide':['uint64_t','uint64_t']}.get(mode,[u,u])
def helper(src,key):
    sig='  CExpr* '+key+'('
    ensure(src.count(sig)==1,key)
    a=src.index(sig)
    return src[a:src.index('\n  }\n',a)+4]
def cpp(src):
    exact=[helper(src,'build_folded_cmp_expr')]
    if 'required_cast(' in exact[0]:
        exact.extend(helper(src,k) for k in ['required_cast','integer_register_bits','bridge_scalar_fp_bits','fp_scalar_operand'])
    def flag(m,op):
        if m.startswith('fp'):return 'OP_FP_CMP'
        if op.startswith('TST'):return 'OP_FLAG_TST'
        if op.startswith('ADD'):return 'OP_FLAG_ADD'
        return 'OP_FLAG_SUB'
    rows=',\n'.join('{%d,"%s",CMP_%s,%s,%s}'%(w,m,op,
         'true' if op.startswith('S') or op.split('_')[1:2] in [['LT'],['GE'],['GT'],['LE']] else 'false',
         flag(m,op)) for w,m,op in inputs)
    return r'''#include "decompiler/ir/ir_expr_simplify.hpp"
#include "decompiler/ir/c_printer.hpp"
#include <cstdio>
#include <cstring>
#include <cstdlib>
using namespace hex::decompiler::ir;
// All leaves are hand-declared scalar variables or literals, with no indirection.
struct ScalarCtx {
  CAstBuilder* builder; CExpr* values[2]; IrInst insts[3]{}; const uint32_t inst_count=3u;
  const uint8_t* vec128_wide=nullptr; uint32_t* unhandled_op_count=nullptr;
  CExpr* build_val_expr(uint32_t id,uint32_t) const { if(id>1)std::abort();return values[id]; }
  uint32_t follow_copies(const IrInst*,uint32_t,uint32_t i)const{return i;}
  CExpr* vec128_extract_scalar_fp(uint32_t,uint8_t,uint64_t,uint32_t,uint32_t)const{std::abort();}
'''+'\n'.join(exact)+r'''
};
struct Row {uint8_t width;const char* mode; CmpOp op; bool sign; IrOp flag;};
int main(){
 static unsigned char buf[256*1024];
 const Row rows[]={
''' + rows + r'''
 };
 for(auto row:rows){
   hex::Arena ar; ar.init_fixed(buf,sizeof(buf)); CAstBuilder builder(&ar);
   const uint8_t w=row.width;
   auto is=[&](const char* key){return std::strcmp(row.mode,key)==0;};
   const bool fp=is("fpvar")||is("fpzero"), zero=is("zero")||is("fpzero");
   const auto x=fp?CType::f(w):is("ii")||is("iu")?CType::i(w):CType::u(is("wide")?64:w);
   const auto y=fp?CType::f(w):is("ii")?CType::i(w):CType::u(is("wide")?64:w);
   auto* lit=builder.make_const_int(7,CType::i(w),true,false);
   ScalarCtx c{&builder,{is("posL")?lit:builder.make_var("x",x),
                         is("posR")?lit:builder.make_var("y",y)}};
   c.insts[0].op=is("posL")?OP_CONST:OP_PARAM; c.insts[0].width=x.width_bits;
   c.insts[1].op=is("posR")?OP_CONST:OP_PARAM; c.insts[1].width=y.width_bits;
   c.insts[2].op=row.flag; c.insts[2].width=w; c.insts[2].src0=0; c.insts[2].src1=zero?kNoVal:1;
   FoldedCmp fc{};fc.op=row.op; fc.width=w; fc.is_signed=row.sign;
   fc.flag_inst=2;fc.lhs=0;fc.rhs=zero?kNoVal:1;fc.rhs_is_zero=zero;
   CExpr* expr=c.build_folded_cmp_expr(fc,0,0,0);
   if(!expr||expr->kind!=CEXPR_COMPARE)return 2;
   const auto text=print_c_expr(ar,expr);
   if(!text.ok||text.truncated||!text.text)return 3;
   std::puts(text.text);
 }
}
'''
def render(checkout,versions,compiler):
    p=checkout/'cpp'
    opt=[compiler,'-std=c++20','-I'+str(p/'include'),'-I'+str(p/'src'),'-I'+str(p/'src/decompiler'),'-O0','-ffunction-sections','-fdata-sections']
    with tempfile.TemporaryDirectory() as root:
        d=Path(root)
        subprocess.run(opt+['-c',str(p/'src/decompiler/ir/c_printer.cpp'),'-o',str(d/'print.o')],check=True)
        for key,path in versions.items():
            data=path.read_bytes()
            (d/'probe.cpp').write_text(cpp(data.decode('utf-8')))
            subprocess.run(opt+['-Wl,--gc-sections',str(d/'probe.cpp'),str(d/'print.o'),'-o',str(d/'probe')],check=True)
            output=subprocess.check_output([str(d/'probe')],text=True).splitlines()
            ensure(len(output)==len(inputs),key)
            yield key,digest(data),output

def source(fixtures,rows):
    ensure(len(rows)==len(fixtures),'input count')
    src='#include <stdint.h>\n'
    for i,((w,mode,op),row) in enumerate(zip(fixtures,rows)):
        a,b=ctype(w,mode)
        src+=f'int test{i}({a} x, {b} y) {{return {row};}}\n'
    return src
def syntax(src,cc='clang',standard='c11',ast=False):
    cmd=[cc,'-std='+standard,'-x','c','-pedantic-errors','-fsyntax-only']
    if ast:cmd+=['-Xclang','-ast-dump=json']
    p=subprocess.run(cmd+['-'],input=src,text=True,capture_output=True)
    ensure(p.returncode==0,p.stderr[:400])
    if ast:return json.loads(p.stdout)
def typename(t):
    name=t['type'].get('desugaredQualType',t['type']['qualType'])
    return {'int':'i32','unsigned int':'u32','long':'i64','long long':'i64',
            'unsigned long':'u64','unsigned long long':'u64','float':'f32','double':'f64'}[name]
def plain(node):
    while node['kind'] in ('ParenExpr','CStyleCastExpr','ImplicitCastExpr'):
        node=node['inner'][0]
    return node
def val(t):
    t=plain(t)
    if t['kind']=='DeclRefExpr':return t['referencedDecl']['name']
    if t['kind']=='FloatingLiteral' and t['value']=='0':return '0.0'
    if t['kind']=='IntegerLiteral':return t['value']
    return t['kind']
def problems(row,expr):
    w,mode,op=row
    expected_cmp={'EQ':'==','NE':'!=','ULT':'<','ULE':'<=','UGT':'>','UGE':'>=',
                  'SLT':'<','SLE':'<=','SGT':'>','SGE':'>=',
                  'TST_EQ_ZERO':'==','TST_NE_ZERO':'!=','TST_LT_ZERO':'<',
                  'TST_GE_ZERO':'>=','TST_GT_ZERO':'>','TST_LE_ZERO':'<=',
                  'ADD_EQ_ZERO':'==','ADD_NE_ZERO':'!=','ADD_CARRY':'<','ADD_NOCARRY':'>=',
                  'ADD_LT_ZERO':'<','ADD_GE_ZERO':'>=','SUB_LT_ZERO':'<','SUB_GE_ZERO':'>='}
    pos={'SLT','SLE','SGT','SGE','TST_LT_ZERO','TST_GE_ZERO','TST_GT_ZERO','TST_LE_ZERO',
         'ADD_LT_ZERO','ADD_GE_ZERO','SUB_LT_ZERO','SUB_GE_ZERO'}
    cmp=plain(expr)
    if cmp['kind']!='BinaryOperator' or cmp.get('opcode')!=expected_cmp[op]:return ['comparison']
    a,b=cmp['inner']
    bad=[]
    fp=mode.startswith('fp')
    want=('f' if fp else 'i' if op in pos else 'u')+str(w)
    for t in (a,b):
        ty=typename(t)
        if ty!=want and not(op in ('EQ','NE') and not fp and ty=='i'+str(w)):
            bad.append('compared-type');break
    if fp:
        if val(a)!='x' or val(b)!=('0.0' if mode=='fpzero' else 'y'):bad.append('fp-operands')
        if mode=='fpzero' and typename(plain(b))!=want:bad.append('fp-zero-type')
        for t in (a,b):
            while t['kind'] in ('ParenExpr','ImplicitCastExpr','CStyleCastExpr'):
                if t['kind']=='CStyleCastExpr' and typename(t)[0]!='f':bad.append('fp-to-int')
                t=t['inner'][0]
    elif '_' not in op:
        if val(a)!=('7' if mode=='posL' else 'x') or val(b)!={'zero':'0','posR':'7'}.get(mode,'y'):
            bad.append('relational-operands')
    else:
        binary=plain(a)
        if binary['kind']!='BinaryOperator' or binary.get('opcode')!={'TST':'&','ADD':'+','SUB':'-'}[op.split('_')[0]]:
            bad.append('inner-operator')
        else:
            if [val(x) for x in binary['inner']]!=['x','y']:bad.append('inner-operands')
            if binary['opcode'] in ('+','-') and not typename(binary).startswith('u'):
                bad.append('unsigned-arithmetic')
            if int(typename(binary)[1:])<w:bad.append('arithmetic-width')
        if val(b)!=('x' if op in ('ADD_CARRY','ADD_NOCARRY') else '0'):bad.append('rhs')
    return bad
def audit(fixtures,rows):
    src=source(fixtures,rows);ast=syntax(src,ast=True)
    collect={t['name']:t['inner'][-1]['inner'][0]['inner'][0] for t in ast['inner'] if t['kind']=='FunctionDecl' and t['name'].startswith('test')}
    ensure(set(collect)=={'test'+str(i) for i in range(len(fixtures))},'AST function set')
    failures=[]
    for i,row in enumerate(fixtures):
        why=problems(row,collect['test'+str(i)])
        if why:failures.append([row,rows[i],why])
    return failures
def negatives(current):
    bad=[
      ((32,'uu','SLT'),'x < y'),
      ((64,'uu','SGE'),'(int64_t)x > (int64_t)y'),
      ((32,'uu','TST_LT_ZERO'),'(x & y) < 0'),
      ((32,'uu','TST_GE_ZERO'),'(int32_t)(x | y) >= 0'),
      ((32,'uu','ADD_LT_ZERO'),'(int64_t)((uint64_t)x + (uint64_t)y) < 0'),
      ((64,'uu','SUB_GE_ZERO'),'(int64_t)(y - x) >= 0'),
      ((32,'uu','ADD_CARRY'),'x + y < y'),
      ((64,'ii','ADD_NOCARRY'),'(uint64_t)(x + y) >= (uint64_t)x'),
      ((32,'fpzero','SLT'),'x < 0'),
      ((64,'fpzero','SGT'),'x > 0.0f'),
      ((32,'fpvar','SLT'),'(int32_t)x < (int32_t)y'),
      ((64,'posL','SLE'),'9 <= (int64_t)y'),
      ((32,'wide','ULE'),'x <= y'),
      ((32,'zero','UGE'),'(uint32_t)x >= 1'),
    ]
    for row,expr in bad:ensure(current[inputs.index(row)]!=expr,'no mutation '+str(row))
    incorrect=audit([f for f,r in bad],[r for f,r in bad])
    ensure(len(incorrect)==len(bad),'uncaught mutation')
    return incorrect
def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('checkout',type=Path)
    parser.add_argument('--before',type=Path)
    parser.add_argument('--after',type=Path)
    parser.add_argument('--main',type=Path)
    parser.add_argument('--compiler',default='g++')
    opts=parser.parse_args();p=opts.checkout.resolve()
    versions={'current':p/'cpp/src/decompiler/ir/ir_c_backend.cpp'}
    snapshots={'before':'10149c64b9322541bd30462b38d47759083bfea8',
               'after':'4878293268e361229e65da6ea21b6de94365070e',
               'main':'5bbbf8c349ad2388de5784664ffe73bebf50cc15'}
    for key,sha in snapshots.items():
        f=getattr(opts,key)
        if f:ensure(digest(f.read_bytes())==sha,key);versions[key]=f
    host=subprocess.check_output(['clang','-dM','-E','-x','c','-'],input='',text=True)
    ensure('#define __SIZEOF_LONG__ 8' in host and '#define __SIZEOF_INT__ 4' in host,'LP64 host required')
    d={'inputs':len(inputs),'tools':{cc:subprocess.check_output([cc,'--version'],text=True).splitlines()[0]
          for cc in [opts.compiler,'gcc','clang']},'rows':{}}
    for key,blob,rows in render(p,versions,opts.compiler):
        errors=audit(inputs,rows)
        d['rows'][key]={'blob':blob,'cmpSHA256':hashlib.sha256(helper(versions[key].read_text(),'build_folded_cmp_expr').encode()).hexdigest(),
                        'pass':len(rows)-len(errors),'fail':len(errors),
                        'failByMode':dict(collections.Counter(x[0][1] for x in errors)),
                        'examples':errors[:4],
                        'renderedSHA256':hashlib.sha256(('\n'.join(rows)+'\n').encode()).hexdigest()}
        if key=='current':
            code=source(inputs,rows)
            for cc in ('gcc','clang'):
                for std in ('c99','c11','c17'):syntax(code,cc,std)
            d['matrix']='gcc/clang x C99/C11/C17 syntax-only'
            d['negatives']=negatives(rows)
    print(json.dumps(d,indent=1))
    if d['rows']['current']['fail']:raise SystemExit(1)
if __name__=='__main__':main()
