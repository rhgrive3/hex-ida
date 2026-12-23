# Conservative callee summary: which of x0-x8 / v0-v7 may be read before written, and may incoming stack be read
import struct,json,collections,sys,capstone,re
from capstone import arm64 as A
sys.setrecursionlimit(10000)
S='/tmp/hex-exp/'
class Bin:
    def __init__(s,path):
        b=s.b=open(path,'rb').read(); m=struct.unpack_from('>I',b)[0]; base=0
        if m==0xcafebabe:
            for i in range(struct.unpack_from('>I',b,4)[0]):
                ct,_,o,_,_=struct.unpack_from('>5I',b,8+20*i)
                if ct==0x100000c: base=o
        s.secs=[];s.starts=set();ncmd=struct.unpack_from('<I',b,base+16)[0];o=base+32;segs=[]
        for _ in range(ncmd):
            c,sz=struct.unpack_from('<II',b,o)
            if c==0x19:
                va,_,fo,_=struct.unpack_from('<4Q',b,o+24);segs.append((b[o+8:o+24].rstrip(b'\0').decode(),va,fo))
                for i in range(struct.unpack_from('<I',b,o+64)[0]):
                    q=o+72+80*i; n=b[q:q+16].rstrip(b'\0').decode(); a,z=struct.unpack_from('<QQ',b,q+32); f=struct.unpack_from('<I',b,q+48)[0]; r1,r2=struct.unpack_from('<II',b,q+68)
                    s.secs.append((n,a,z,base+f,r1,r2))
            if c==2: s.sym=struct.unpack_from('<4I',b,o+8)
            if c==0xb: s.ind=struct.unpack_from('<I',b,o+56)[0]
            if c==0x26: s.fs=struct.unpack_from('<II',b,o+8)
            o+=sz
        s.base=base; t=next(x for x in segs if x[0]=='__TEXT');p=base+s.fs[0];e=p+s.fs[1];v=t[1]
        while p<e:
            d=sh=0
            while 1:
                y=b[p];p+=1;d|=(y&127)<<sh;sh+=7
                if y<128:break
            if not d:break
            v+=d;s.starts.add(v)
    def off(s,va):
        for n,a,z,f,_,_ in s.secs:
            if a<=va<a+z:return f+va-a,n
        return None,None
    def stub(s,va):
        for n,a,z,f,r1,r2 in s.secs:
            if a<=va<a+z and 'stubs' in n and n!='__objc_stubs' and r2:
                k=struct.unpack_from('<I',s.b,s.base+s.ind+4*(r1+(va-a)//r2))[0]
                if k&0xc0000000:return '?'
                x=struct.unpack_from('<I',s.b,s.base+s.sym[0]+16*k)[0];q=s.base+s.sym[2]+x
                return s.b[q:s.b.index(b'\0',q)].decode()
md=capstone.Cs(capstone.CS_ARCH_ARM64,capstone.CS_MODE_ARM);md.detail=True
def rn(r):
    n=md.reg_name(r) or ''
    if n in('sp','wsp'):return 'sp'
    if n=='fp':return 'x29'
    if n=='lr':return 'x30'
    if n[:1] in 'xw' and n[1:].isdigit():return 'x'+n[1:]
    if n[:1] in 'bhsdqv' and n[1:].isdigit():return 'v'+n[1:]
ARGS=['x%d'%i for i in range(9)]+['v%d'%i for i in range(8)]
BIT={r:1<<i for i,r in enumerate(ARGS)};ALL=(1<<17)-1;STK=1<<20;UNK=1<<21
GP=lambda n:(1<<n)-1
# imported runtime functions with public fixed signatures (GP count)
K={'_objc_release':1,'_objc_retain':1,'_objc_autorelease':1,'_objc_retainAutoreleasedReturnValue':1,'_objc_claimAutoreleasedReturnValue':1,'_objc_autoreleaseReturnValue':1,'_objc_retainAutoreleaseReturnValue':1,'_objc_retainAutorelease':1,'_objc_unsafeClaimAutoreleasedReturnValue':1,'_objc_retainBlock':1,'_objc_storeStrong':2,'_objc_destroyWeak':1,'_objc_loadWeakRetained':1,'_objc_loadWeak':1,'_objc_storeWeak':2,'_objc_initWeak':2,'_objc_copyWeak':2,'_objc_moveWeak':2,'_objc_alloc':1,'_objc_alloc_init':1,'_objc_opt_new':1,'_objc_opt_class':1,'_objc_opt_self':1,'_objc_opt_isKindOfClass':2,'_objc_opt_respondsToSelector':2,'_objc_enumerationMutation':1,'_objc_getClass':1,'_objc_getProperty':4,'_objc_setProperty':6,'_objc_setProperty_nonatomic_copy':4,'_objc_setProperty_atomic_copy':4,'_objc_setProperty_nonatomic':4,'_objc_setProperty_atomic':4,'_objc_copyStruct':5,'_objc_autoreleasePoolPush':0,'_objc_autoreleasePoolPop':1,'_objc_begin_catch':1,'_objc_end_catch':0,'_objc_exception_throw':1,'_objc_exception_rethrow':0,'_objc_sync_enter':1,'_objc_sync_exit':1,'_objc_terminate':0,'__Unwind_Resume':1,'___cxa_throw':3,'___cxa_begin_catch':1,'___cxa_end_catch':0,'___cxa_allocate_exception':1,'___cxa_free_exception':1,'___cxa_guard_acquire':1,'___cxa_guard_release':1,'___cxa_guard_abort':1,'___cxa_rethrow':0,'___cxa_atexit':3,'___cxa_pure_virtual':0,'___stack_chk_fail':0,'__Znwm':1,'__Znam':1,'__ZdlPv':1,'__ZdaPv':1,'__ZSt9terminatev':0,'__Block_object_dispose':2,'__Block_object_assign':3,'__Block_copy':1,'__Block_release':1,'_memcpy':3,'_memmove':3,'_memset':3,'_memcmp':3,'_memchr':3,'_bzero':2,'_strlen':1,'_strcmp':2,'_strncmp':3,'_strcpy':2,'_strcat':2,'_strncpy':3,'_strchr':2,'_strdup':1,'_free':1,'_malloc':1,'_calloc':2,'_realloc':2,'_abort':0,'_dispatch_once':2,'_dispatch_async':2,'_dispatch_sync':2,'_dispatch_after':3,'_dispatch_get_global_queue':2,'_swift_release':1,'_swift_retain':1,'_swift_bridgeObjectRelease':1,'_swift_bridgeObjectRetain':1,'_swift_unknownObjectRelease':1,'_swift_unknownObjectRetain':1,'_swift_allocObject':3,'_swift_beginAccess':4,'_swift_endAccess':1,'_pthread_mutex_lock':1,'_pthread_mutex_unlock':1,'_time':1,'_clock':0,'_rand':0,'_arc4random':0,'_CFRelease':1,'_CFRetain':1}
def imp(n):
    if n in K:return GP(K[n]),n
    m=re.match(r'_objc_(retain|release)_x(\d+)$',n)
    if m:return 0,n
    if n.startswith('__ZNSt3__112basic_stringIc') or n.startswith('__ZNKSt3__112basic_stringIc'): return UNK,n
    return UNK,n
class An:
    def __init__(s,b):s.B=b;s.loc={};s.why={}
    def local(s,f):
        """-> (direct live mask|flags, [(callee, writtenmask, stackok)])"""
        if f in s.loc:return s.loc[f]
        B=s.B;n=B.stub(f)
        if n is not None:
            m,_=imp(n);s.why[f]='import '+n;s.loc[f]=(m,[]);return s.loc[f]
        o,sec=B.off(f)
        if o is None or sec is None:s.why[f]='outside';s.loc[f]=(UNK,[]);return s.loc[f]
        if sec=='__objc_stubs':
            # selector name from adrp/ldr x1 -> selref -> string
            w=struct.unpack_from('<2I',B.b,o);imm=(((w[0]>>5)&0x7ffff)<<2|(w[0]>>29)&3);imm-=(imm>>20&1)<<21
            sr=(f&~0xfff)+(imm<<12)+(((w[1]>>10)&0xfff)<<3);so,_=B.off(sr)
            try:
                p=struct.unpack_from('<Q',B.b,so)[0]&0xffffffff
                q,_=B.off(p if p>>32 else p+0x100000000) if p<0x100000000 else (None,None)
                sel=B.b[q:B.b.index(b'\0',q)].decode()
            except Exception:sel=None
            s.why[f]='objcstub '+str(sel)
            # x1 is defined by the stub itself. Other args come from the selector.
            if sel is None or re.search('Format|Objects|KeysAnd|otherButton',sel): m=UNK|(ALL&~BIT['x1'])
            else:
                c=sel.count(':'); m=(GP(min(8,2+c))&~BIT['x1'])|(sum(BIT['v%d'%i] for i in range(8)) if c else 0)|(BIT['x8'] if 0 else 0)
                if c>6:m|=STK
            s.loc[f]=(m,[]);return s.loc[f]
        live=0;calls=[];IN={};wl=[(f,(0,0,None))];cnt=0
        # state: written mask, sp delta, x29 delta
        while wl:
            pc,st=wl.pop()
            old=IN.get(pc)
            if old is not None:
                ns=(old[0]&st[0],old[1] if old[1]==st[1] else None,old[2] if old[2]==st[2] else None)
                if ns==old:continue
                st=ns
            IN[pc]=st;cnt+=1
            if cnt>6000:live|=UNK;s.why[f]='big';break
            o,sec=B.off(pc)
            if o is None:live|=UNK;s.why[f]='off';break
            i=next(md.disasm(B.b[o:o+4],pc),None)
            if i is None:
                live|=UNK;s.why[f]='undecoded %08x'%struct.unpack_from('<I',B.b,o)[0];break
            W,sp,fp=st;m=i.mnemonic;ops=i.operands
            if m in('bl','blr'):
                if m=='bl':calls.append((ops[0].imm,W))
                else:live|=ALL&~W|UNK*0; live|=BIT.get(rn(ops[0].reg),0)&~W; live|=1<<22
                if sp is None:live|=STK
                wl.append((pc+4,(ALL,sp,fp)));continue
            if m=='ret':continue
            if m in('br','braaz','braa'):
                live|=ALL&~W|1<<22; live|= STK if sp!=0 else 0; continue
            if m=='brk' or m=='udf':continue
            if m=='b':
                t=ops[0].imm
                if t in B.starts or B.off(t)[1]!=sec:
                    if t!=f or sp==0:
                        calls.append((t,W))
                        if sp!=0:live|=STK
                        else: calls[-1]=(t,W,1)
                        continue
                wl.append((t,st));continue
            r,w=i.regs_access();rs=[rn(x) for x in r];ws=[rn(x) for x in w]
            isstore=m.startswith('st')
            for x in rs:
                if x in BIT and not W&BIT[x]:live|=BIT[x]
            # stack handling
            for op in ops:
                if op.type==A.ARM64_OP_MEM:
                    bn=rn(op.mem.base);d=sp if bn=='sp' else fp if bn=='x29' else 'n'
                    if d is None and bn=='sp':live|=STK
                    elif d not in('n',None):
                        e=d+op.mem.disp
                        if op.mem.index:live|=STK
                        elif e+ (16 if m[2]=='p' or 'q' in i.op_str.split(',')[0] else 8)>0 and e>=0:live|=STK
            nsp,nfp=sp,fp
            if m in('add','sub') and ops[1].type==A.ARM64_OP_REG and rn(ops[1].reg) in('sp','x29'):
                d=sp if rn(ops[1].reg)=='sp' else fp
                if ops[2].type==A.ARM64_OP_IMM and d is not None:
                    v=ops[2].imm<<(ops[2].shift.value if ops[2].shift.type else 0);e=d+(v if m=='add' else -v)
                else:e=None
                dr=rn(ops[0].reg)
                if dr=='sp':nsp=e
                elif dr=='x29':nfp=e
                elif rn(ops[1].reg)=='sp' or fp is not None:
                    if e is None or e>=0:live|=STK
                ws=[x for x in ws if x not in('sp','x29')]
            elif m=='mov' and ops[1].type==A.ARM64_OP_REG and rn(ops[1].reg) in('sp','x29'):
                d=sp if rn(ops[1].reg)=='sp' else fp;dr=rn(ops[0].reg)
                if dr=='sp':nsp=d
                elif dr=='x29':nfp=d
                elif d is None or d>=0:live|=STK
                ws=[x for x in ws if x not in('sp','x29')]
            elif i.writeback and ops[-1].type in(A.ARM64_OP_MEM,A.ARM64_OP_IMM):
                mo=[o for o in ops if o.type==A.ARM64_OP_MEM][0]
                if rn(mo.mem.base)=='sp':
                    dd=ops[-1].imm if ops[-1].type==A.ARM64_OP_IMM else mo.mem.disp
                    nsp=None if sp is None else sp+dd
                ws=[x for x in ws if x!='sp']
            if 'sp' in ws:nsp=None
            if 'x29' in ws:nfp=None
            for x in ws:
                if x in BIT and x not in rs: W|=BIT[x]
                elif x in BIT and live&BIT[x]: W|=BIT[x]
                elif x in BIT: W|=BIT[x]
            st=(W,nsp,nfp)
            if m.startswith('b.') or m in('cbz','cbnz','tbz','tbnz'):wl.append((ops[-1].imm,st))
            wl.append((pc+4,st))
        s.loc[f]=(live,calls);return s.loc[f]
    def solve(s,roots,limit=60000):
        seen=set();q=list(roots)
        while q and len(seen)<limit:
            f=q.pop()
            if f in seen:continue
            seen.add(f);q+= [c[0] for c in s.local(f)[1]]
        over=set(q)-seen;R={f:s.loc[f][0] for f in seen}
        for f in over:R[f]=UNK
        rev=collections.defaultdict(set)
        for f in seen:
            for c in s.loc[f][1]:rev[c[0]].add(f)
        wl=list(seen);inq=set(wl)
        while wl:
            f=wl.pop();inq.discard(f);v=s.loc[f][0]
            for c in s.loc[f][1]:
                x=R[c[0]]
                a=(ALL if x&UNK and not x&ALL else x&ALL) # unknown callee: may read anything
                if x&UNK:a=(x&ALL) or ALL
                v|=a&~c[1]
                if len(c)>2 and x&(STK|UNK):v|=STK
            if v!=R[f]:
                R[f]=v
                for p in rev[f]:
                    if p not in inq:inq.add(p);wl.append(p)
        return R,len(seen),len(over)
if __name__=='__main__':
    lab=sys.argv[1];b=Bin('/home/user/hex-ida/tests/.real-fixtures/'+lab)
    corp={f['idx']:f for f in json.load(open('/home/user/hex-ida/tools/decompiler/corpus/corpus-v1.json'))['functions']}
    T=set()
    for r in map(json.loads,open(S+'gap.jsonl')):
        if r['status'] and corp[r['idx']]['source']=='ios:'+lab:T|={g[1] for g in r['gaps'] if g[1]}
    a=An(b);R,n,ov=a.solve(T)
    json.dump({str(t):[R[t],a.why.get(t,'')] for t in T},open(S+f'summ.{lab}.json','w'))
    print(lab,'targets',len(T),'closure',n,'over',ov,'UNK',sum(R[t]&UNK>0 for t in T),'STK',sum(R[t]&STK>0 for t in T),'why',collections.Counter(a.why.get(t,'').split(' ')[0] for t in T))
