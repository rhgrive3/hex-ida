import json,glob,os,sys,collections
a,b=sys.argv[1],sys.argv[2]
c=collections.Counter(); reg=[]
for p in sorted(glob.glob(a+'/*.json')):
  q=os.path.join(b,os.path.basename(p))
  if not os.path.exists(q): continue
  A=json.load(open(p)); Bq=json.load(open(q))
  for k,v in A.items():
    w=Bq.get(k)
    if not w: continue
    raw_ok = v.get('raw') is None
    k2=('raw ok' if raw_ok else 'raw fail', 'base ok' if v['ida'] is None else 'base fail', 'new ok' if w['ida'] is None else 'new fail'); c[k2]+=1
    if v['ida'] is None and w['ida'] is not None: reg.append((os.path.basename(p),w['name'],w['ida'][:250]))
for k,v in sorted(c.items()): print(v,k)
for r in reg[:15]: print(r)
print(len(reg))
