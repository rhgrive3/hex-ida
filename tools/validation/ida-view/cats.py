import json,os,re,sys
sys.argv=[sys.argv[0]]+sys.argv[1:]
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'metrics.py')).read().split("man=json.load")[0])
man=json.load(open(B+'/manifest.json'))
import collections
H=collections.Counter();I=collections.Counter()
def cat(t,C):
  for l in body_lines(t):
    s=l.strip()
    if s in('{','}'): C['brace']+=1
    elif re.match(r'^(unsigned |signed |const )*[\w]+[\s\*]+\w+(\[\w*\])*( = [^;]+)?;\s*(//.*)?$',s) and not s.startswith('return'): C['decl']+=1
    elif s.startswith(('if','else','while','do','for','switch','case','default','} while')): C['ctrl']+=1
    elif re.match(r'^\w+:$',s): C['label']+=1
    elif s.startswith('return'): C['return']+=1
    elif s.startswith('goto'): C['goto']+=1
    elif re.match(r'^\w+ = \w+;',s): C['copy']+=1
    else: C['stmt']+=1
for c in man['cases']:
  if c['optimization']!='O2': continue
  key=c['id'].replace('/','__')
  if not os.path.exists(os.path.join(sys.argv[1],key+'.json')): continue
  hx=json.load(open(os.path.join(sys.argv[1],key+'.json'))); ida=parse_ida(open(B+'/'+c['reference']['path']).read())
  for a,v in hx.items():
    a=int(a)
    if a not in ida: continue
    nm,it=ida[a]
    if nm in CRT or nm.startswith(('.','sub_','j_')): continue
    cat(v['text'],H); cat(it,I)
for k in sorted(set(H)|set(I)): print('%-8s %7d %7d'%(k,H[k],I[k]))
