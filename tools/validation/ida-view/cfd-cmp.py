import json,glob,os,sys,collections
a,b=sys.argv[1],sys.argv[2]
c=collections.Counter(); reg=[]
for p in sorted(glob.glob(a+'/*.json')):
  q=os.path.join(b,os.path.basename(p))
  if not os.path.exists(q): continue
  A=json.load(open(p)); Bq=json.load(open(q))
  for k,v in A.items():
    w=Bq.get(k)
    if not w or 'raw' not in v: continue
    raw=v['raw']
    if raw['state']!='RAN': c['raw-not-ran']+=1; continue
    def same(x): return x['state']=='RAN' and x['outs']==raw['outs']
    bs=same(v['ida']); ns=same(w['ida'])
    c[('base same' if bs else 'base diff:'+v['ida']['state'], 'new same' if ns else 'new diff:'+w['ida']['state'])]+=1
    if bs and not ns: reg.append((os.path.basename(p),w['name'],[ (r[:80], n[:80]) for r,n in zip(raw['outs'], w['ida'].get('outs',['']*5)) if r!=n][:2]))
for k,v in sorted(c.items(), key=str): print(v,k)
print('REGRESSIONS',len(reg))
for r in reg[:30]: print(r)
