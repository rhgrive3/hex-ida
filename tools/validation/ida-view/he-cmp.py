import json,glob,collections,sys
a,b=sys.argv[1],sys.argv[2]
HE=sys.argv[3] if len(sys.argv)>3 else 'he'
c=collections.Counter()
for p in sorted(glob.glob(HE+'/*/%s.json'%a)):
  q=p.replace('/%s.json'%a,'/%s.json'%b)
  try: d=json.load(open(p)); d1=json.load(open(q))
  except Exception: continue
  k=(d['ida']['state'],d1['ida']['state']); c[k]+=1
  if d['ida']['state']=='PASS' and d1['ida']['state']!='PASS': print('REGRESS',q,d1['ida'].get('log','')[:200])
  if d['ida']['state']!='PASS' and d1['ida']['state']=='PASS': print('FIXED',q)
for k,v in sorted(c.items()): print(v,k)
