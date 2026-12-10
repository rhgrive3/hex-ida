"""Check the independently emitted pre-structuring CFG against current C.
Diagnostic only: no changes to the canonical G-RECOMPILE gate.
"""
import importlib.util
import collections
import hashlib
import json
import pathlib
import sys
spec=importlib.util.spec_from_file_location('cfg_diagnostic',pathlib.Path(__file__).with_name('compare-cfg-diagnostics.py'))
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
def load(p):
 with p.open() as f:return json.load(f)
def digest(s):return hashlib.sha256(s.encode()).hexdigest()
def audit(p):
 p=pathlib.Path(p)
 base=load(p/'baseline/decompiler-quality-report.json')
 head=load(p/'decompiler-quality-report.json')
 old=load(p/'baseline/function-output.json')
 cur=load(p/'function-output.json')
 ref=load(p/'source-cfg-reference.json')
 if ref['schema']!='hex-source-cfg-reference-v1' or ref['commitSha']!=head['commitSha'] or ref['corpusSha256']!=head['corpusSha256'] or base['corpusSha256']!=head['corpusSha256']:raise ValueError('reference provenance mismatch')
 def rows(report,texts):
  r={str(x['idx']):x for x in report['functionEvidence']}
  if len(r)!=len(report['functionEvidence']) or len(r)!=report['totalFunctions']:raise ValueError('incomplete evidence')
  if set(texts)!={k for k,v in r.items() if v['status']==0}:raise ValueError('output coverage mismatch')
  for k,s in texts.items():
   if digest(s)!=r[k]['textSha256']:raise ValueError('output hash mismatch '+k)
  return r
 a,b=rows(base,old),rows(head,cur)
 if set(a)!=set(b):raise ValueError('different function IDs')
 expected={k for k,y in b.items() if y['status']==0 and (a[k]['status']!=0 or a[k]['textSha256']!=y['textSha256'] or a[k]['clang']!=y['clang'])}
 if set(ref['functions'])!=expected:raise ValueError('reference coverage mismatch')
 res={}
 for k in sorted(expected,key=int):
  row=ref['functions'][k]
  if digest(row['text'])!=row['sha256']:raise ValueError('reference hash mismatch '+k)
  if row['status']!=0 or not (row['clang'] or {}).get('ok') or not (b[k]['clang'] or {}).get('ok'):
   res[k]={'current':['unsupported','reference/current C not valid'],'baseline':['unsupported','reference/current C not valid']}
   continue
  res[k]={'current':mod.compare(row['text'],cur[k]),
          'baseline':mod.compare(row['text'],old[k]) if k in old and (a[k]['clang'] or {}).get('ok') else ['unsupported','baseline C not valid']}
 result={'schema':'hex-source-cfg-audit-v1','head':head['commitSha'],'base':base['commitSha'],
         'corpusSha256':head['corpusSha256'],'summary':dict(collections.Counter(x['current'][0] for x in res.values())),
         'functions':res}
 (p/'source-cfg-audit.json').write_text(json.dumps(result,indent=2)+'\n')
 print(json.dumps(result['summary'],sort_keys=True))
 return all(x['current'][0]=='proved' for x in res.values())
if __name__=='__main__':sys.exit(0 if audit(sys.argv[1]) else 1)
