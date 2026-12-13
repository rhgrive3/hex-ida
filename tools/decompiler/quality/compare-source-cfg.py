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
 expected_ref_sha=hashlib.sha256(pathlib.Path(__file__).with_name('reference-cfg-structurer.cpp').read_bytes()).hexdigest()
 if ref['schema']!='hex-source-cfg-reference-v1' or ref['commitSha']!=head['commitSha'] or ref.get('referenceCommitSha')!=base['commitSha'] or ref['corpusSha256']!=head['corpusSha256'] or base['corpusSha256']!=head['corpusSha256'] or ref.get('referenceSourceSha256')!=expected_ref_sha:raise ValueError('reference provenance mismatch')
 def rows(report,texts):
  r={str(x['idx']):x for x in report['functionEvidence']}
  if len(r)!=len(report['functionEvidence']) or len(r)!=report['totalFunctions']:raise ValueError('incomplete evidence')
  if set(texts)!={k for k,v in r.items() if v['status']==0}:raise ValueError('output coverage mismatch')
  for k,s in texts.items():
   if digest(s)!=r[k]['textSha256']:raise ValueError('output hash mismatch '+k)
  return r
 a,b=rows(base,old),rows(head,cur)
 if set(a)!=set(b):raise ValueError('different function IDs')
 expected={k for k,y in b.items() if any(a[k][field]!=y[field] for field in ('status','tier','textSha256','clang'))}
 if set(ref['functions'])!=expected:raise ValueError('reference coverage mismatch')
 res={}
 for k in sorted(expected,key=int):
  row=ref['functions'][k]
  if digest(row['text'])!=row['sha256']:raise ValueError('reference hash mismatch '+k)
  def compare_side(name,evidence,texts):
   if row['status']!=0 or not (row['clang'] or {}).get('ok'):
    return ['unsupported','reference C not valid']
   if k not in texts or not (evidence[k]['clang'] or {}).get('ok'):
    return ['unsupported',name+' C not valid']
   return mod.compare(row['text'],texts[k])
  res[k]={
   'current':compare_side('current',b,cur),
   'baseline':compare_side('baseline',a,old),
   'currentSha256':b[k]['textSha256'],
   'baselineSha256':a[k]['textSha256'],
   'referenceSha256':row['sha256'],
  }
  # Classify a prior-emitter mismatch against the reference separately.
  # Keep both original strict verdicts unchanged; never authorize a gate
  # exception from this diagnostic. Only run when current was proved and
  # both the reference and baseline compile.
  if res[k]['current'][0]=='proved' and res[k]['baseline'][0]=='mismatch' and k in old and (a[k]['clang'] or {}).get('ok'):
   res[k]['baselineBoundaryDiagnostic']=mod.compare(row['text'],old[k],diagnose_reference_boundary=True)
 result={'schema':'hex-source-cfg-audit-v1','head':head['commitSha'],'base':base['commitSha'],
         'referenceCommitSha':ref['referenceCommitSha'],
         'corpusSha256':head['corpusSha256'],'referenceSourceSha256':ref['referenceSourceSha256'],
         'summary':dict(collections.Counter(x['current'][0] for x in res.values())),
         'functions':res}
 (p/'source-cfg-audit.json').write_text(json.dumps(result,indent=2)+'\n')
 print(json.dumps(result['summary'],sort_keys=True))
 print('Baseline boundary diagnostic (not admission): '+json.dumps(dict(collections.Counter(x['baselineBoundaryDiagnostic'][0] for x in res.values() if 'baselineBoundaryDiagnostic' in x)),sort_keys=True))
 return all(x['current'][0]=='proved' for x in res.values())
if __name__=='__main__':
 args=sys.argv[1:]
 write_only='--write-audit-only' in args
 paths=[a for a in args if a!='--write-audit-only']
 ok=audit(paths[0])
 sys.exit(0 if (write_only or ok) else 1)
