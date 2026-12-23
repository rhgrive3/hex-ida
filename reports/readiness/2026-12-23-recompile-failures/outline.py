# Experiment: splice short straight-line outlined fragments (nonstandard ABI: caller reads x8-x17/flags/v after the call)
import sys;sys.path.insert(0,'/tmp/claude-0/s/110093700814/scratchpad')
from summ import *
B={l:Bin('/home/user/hex-ida/tests/.real-fixtures/'+l) for l in('YWP','bainary-test','battlecats')}
corp={f['idx']:f for f in json.load(open('/home/user/hex-ida/tools/decompiler/corpus/corpus-v1.json'))['functions']}
need=collections.defaultdict(set)
import os,glob
if os.path.exists(S+'need.json'):
    for k,v in json.load(open(S+'need.json')).items():need[int(k)]|=set(v)
for r in map(json.loads,(l for p in ['j1.jsonl']+[os.path.basename(x) for x in glob.glob(S+'it*.part')] for l in open(S+p))):
    for g in r['gaps']:
        if g[0].startswith('clob') and g[1] and corp[r['idx']]['source'][4:] in B:need[r['idx']].add(g[1])
def leaf(l,t):
    o,_=B[l].off(t);out=[]
    if o is None:return None
    for i in md.disasm(B[l].b[o:o+4*25],t):
        if i.mnemonic=='ret':return out if i.op_str in('','x30') else None
        rs=[rn(x) for x in i.regs_access()[0]+i.regs_access()[1]]
        if 'x30' in rs or 'sp' in rs or i.mnemonic[0]=='b' and i.mnemonic not in('bic','bfi','bfxil') or i.mnemonic in('adr','adrp','cbz','cbnz','tbz','tbnz') or (i.mnemonic.startswith('ldr') and 'x' not in i.op_str.split('[')[-1]):return None
        out.append(struct.unpack('<I',i.bytes)[0])
    return None
fs=[open(S+f'inl{i}.tsv','w') for i in range(16)];n=0;sites=0
for k,(idx,T) in enumerate(sorted(need.items())):
    f=corp[idx];l=f['source'][4:];w=[int(x,16) for x in f['words_hex']];base=int(f['base'],16);N=len(w);tail=[];ch=False
    for i in range(N):
        if w[i]>>26==0x25:
            d=w[i]&0x3ffffff;d-=(d>>25&1)<<26;t=base+4*i+4*d
            if t in T:
                c=leaf(l,t)
                if c is None:continue
                at=N+len(tail);w[i]=0x14000000|(at-i);tail+=c;tail.append(0x14000000|((i+1-(at+len(c)))&0x3ffffff));ch=True;sites+=1
    if ch:
        n+=1;fs[n%16].write(f"{idx}\t{f['base']}\t{f['name']}\t{','.join('%08x'%x for x in w+tail)}\n")
json.dump({k:list(v) for k,v in need.items()},open(S+'need.json','w'))
print('functions rewritten',n,'sites',sites)
