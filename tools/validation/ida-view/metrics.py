import json,os,re,sys
import os as _os
B=_os.path.join(_os.path.dirname(_os.path.abspath(__file__)),'../../../benchmarks/public/codefuse-arm64')
outdir=sys.argv[1]; opt=sys.argv[2] if len(sys.argv)>2 else 'O2'
CRT={'_start','call_weak_fn','deregister_tm_clones','register_tm_clones','__do_global_dtors_aux','frame_dummy','_init','_fini','.init_proc','.term_proc','_term_proc','init_proc','term_proc'}
def parse_ida(src):
    ms=list(re.finditer(r'/\*\s*Function:\s*(.*?)\s*@\s*(0x[0-9A-Fa-f]+)\s*\*/',src))
    r={}
    for i,m in enumerate(ms):
        end=ms[i+1].start() if i+1<len(ms) else len(src)
        r[int(m.group(2),16)]=(m.group(1).strip(),src[m.end():end].strip())
    return r
CAST=re.compile(r'\((?:const\s+|unsigned\s+|signed\s+|struct\s+)*(?:__int64|__int8|__int16|__int32|__int128|_QWORD|_DWORD|_WORD|_BYTE|_BOOL\d|int|char|short|long|float|double|void|bool|size_t|uint\d+(?:_t)?|int\d+_t|uintptr_t|[A-Za-z_]\w*_t)(?:\s+(?:__int64|int|long|char|short))*\s*\**\s*\)\s*(?=[\w(&*\-~!"])')
def body_lines(t):
    return [l for l in t.split('\n') if l.strip() and not l.strip().startswith('// helper functions')]
def sig_of(t):
    for l in t.split('\n'):
        s=l.strip()
        if s and not s.startswith(('//','#','/*','typedef')) and '(' in s: return s
    return ''
def ptr_params(sig):
    m=re.search(r'\((.*)\)\s*$',sig)
    if not m: return 0
    return sum(1 for p in m.group(1).split(',') if '*' in p)
def strs(t): return len(re.findall(r'"(?:[^"\\]|\\.)*"',t))
def casts(t): return len(CAST.findall(t))
man=json.load(open(B+'/manifest.json'))
tot={'h':[0,0,0,0],'i':[0,0,0,0]};n=0;per=[]
for c in man['cases']:
    if c['optimization']!=opt: continue
    key=c['id'].replace('/','__')
    p=os.path.join(outdir,key+'.json')
    if not os.path.exists(p): print('missing',key); continue
    hx=json.load(open(p)); ida=parse_ida(open(B+'/'+c['reference']['path']).read())
    for a,v in hx.items():
        a=int(a)
        if a not in ida: continue
        nm,it=ida[a]
        if nm in CRT or nm.startswith('.') or nm.startswith('sub_') or nm.startswith('j_'): continue
        ht=v['text']; n+=1
        hm=[len(body_lines(ht)),casts(ht),strs(ht),ptr_params(sig_of(ht))]
        im=[len(body_lines(it)),casts(it),strs(it),ptr_params(sig_of(it))]
        for k in range(4): tot['h'][k]+=hm[k]; tot['i'][k]+=im[k]
        per.append((hm[0]-im[0],hm[1]-im[1],key,nm,a))
print('functions',n)
print('%-10s %8s %8s'%('','Hex','IDA'))
for k,lab in enumerate(['Lines','Casts','Strings','PtrParams']): print('%-10s %8d %8d'%(lab,tot['h'][k],tot['i'][k]))
if '-v' in sys.argv:
    per.sort(reverse=True)
    for x in per[:40]: print(x)
