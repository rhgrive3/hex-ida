"""Conservative diagnostic for generated-C control-flow equivalence.

Compare exact expression/statement labels, branch order, terminal nodes and
silent cycles by a finite paired-state traversal. A mismatch is an abstract
counterexample, not necessarily a feasible machine execution. This diagnostic
does not authorize a quality-gate exception or establish ARM64 correctness.
"""
import re, json, pathlib, collections, sys, hashlib
sys.setrecursionlimit(10000)
class Unsupported(Exception): pass
INT=r'(?:u?int(?:8|16|32|64|128)_t|u?intptr_t|size_t|ssize_t|unsigned(?: int| long| short| char| __int128)?|signed(?: int| long| short| char| __int128)?|int|long|short|char|__int128|_Bool|bool)'
TYPE=r'(?:'+INT+r'|float|double|void|hex_\w+_t|struct \w+|union \w+)'
DECL=re.compile(r'^('+TYPE+r')(\s*\*+)?\s+(\w+)(?:\[[^\]]*\])?(?:\s*=.*)?;$')
TOK=re.compile(r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|0[xX][0-9a-fA-F]+[uUlL]*|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?[uUlLfF]*|>>=|<<=|\+\+|--|->|&&|\|\||==|!=|<=|>=|<<|>>|[+*/%&|^\-]=|[{}()\[\];,:?~!+*/%&|^\-<>=.])''')
def tokens(s):
 out=[]; end=0
 for m in TOK.finditer(s):
  if s[end:m.start()].strip(): raise Unsupported('token gap')
  out.append(m.group());end=m.end()
 if s[end:].strip():raise Unsupported('token end')
 return tuple(out)
def top(t):
 d=0
 for i,x in enumerate(t):
  if x in ('(', '[','{'): d+=1
  elif x in (')', ']','}'): d-=1
  elif d==0:yield i,x
  if d<0:raise Unsupported('unbalanced')
 if d:raise Unsupported('unbalanced')
def strip(t):
 while len(t)>1 and t[0]=='(' and t[-1]==')':
  d=0
  for i,x in enumerate(t):
   if x=='(':d+=1
   elif x==')':d-=1
   if d==0:break
  if i!=len(t)-1:break
  t=t[1:-1]
 return t
def integer(t,types):
 t=strip(t)
 if not t:return False
 if len(t)==1:return bool(re.fullmatch(r'(?:0[xX][0-9a-fA-F]+|[0-9]+)[uUlL]*',t[0])) or t[0] in types
 # Only prove an explicit integer cast when it covers the entire operand;
 # otherwise conservative refusal (no assumptions on floating comparisons).
 if t[0]=='(':
  try:j=t.index(')')
  except ValueError:return False
  if re.fullmatch(INT,' '.join(t[1:j])) and j+1<len(t):
   tail=t[j+1:]
   if len(tail)==1 or (tail[0]=='(' and strip(tail)!=tail):return True
   if tail[0]=='(' and re.fullmatch(INT,' '.join(tail[1:tail.index(')')])):return integer(tail,types)
 return False
class Graph:
 def __init__(self,boundary=None):self.nodes=[('end',(),())];self.labels={};self.types=set();self.boundary=boundary
 def add(self,k,v=(),edges=()): self.nodes.append((k,v,edges));return len(self.nodes)-1
 def patch(self,i,k,v,e):self.nodes[i]=(k,v,e)
 def cond(self,t,y,n):
  t=strip(t)
  if not t:raise Unsupported('empty condition')
  if t==('1',):return y
  if t==('0',):return n
  tops=list(top(t))
  if not any(x in ('?',',','=', '+=','-=','*=','/=','%=', '|=','&=','^=','<<=','>>=') for i,x in tops):
   for op in ('||','&&'):
    ii=[i for i,x in tops if x==op]
    if ii:
     i=ii[-1]
     return self.cond(t[:i],y,self.cond(t[i+1:],y,n)) if op=='||' else self.cond(t[:i],self.cond(t[i+1:],y,n),n)
   cmp=[(i,x) for i,x in tops if x in ('==','!=','<','>=','>','<=')]
   if len(cmp)==1 and not any(x in ('&','|','^') for _,x in tops):
    i,op=cmp[0];a,b=strip(t[:i]),strip(t[i+1:]); inv={'!=':'==','>=':'<','<=':'>'}
    if op in inv and (op=='!=' or integer(a,self.types) and integer(b,self.types)):
     return self.add('branch',('CMP',inv[op],a,b),(n,y))
    return self.add('branch',('CMP',op,a,b),(y,n))
   if t[0]=='!' and (len(t)==2 or (t[1]=='(' and strip(t[1:])!=t[1:])):return self.cond(t[1:],n,y)
  return self.add('branch',t,(y,n))
 def seq(self,ss,n,br=None,co=None):
  for k,*v in reversed(ss):
   if k=='act':
    if v[0]==('__builtin_trap','(',')'):n=self.add('trap',v[0])
    else:n=self.add('act',v[0],(n,))
   elif k=='return':n=self.add('return',v[0])
   elif k=='goto':n=self.add('goto',v[0])
   elif k=='label':
    if v[0] in self.labels:raise Unsupported('duplicate label')
    # #10024: in boundary-diagnostic mode the reference exit label is a
    # real node, so goto edges and fallthrough edges (already baked into
    # predecessors by this reverse walk) both reach the boundary.
    if v[0]==self.boundary:n=self.add('reference-boundary')
    self.labels[v[0]]=n
   elif k=='break':
    if br is None:raise Unsupported('break outside')
    n=br
   elif k=='continue':
    if co is None:raise Unsupported('continue outside')
    n=co
   elif k=='if':n=self.cond(v[0],self.seq(v[1],n,br,co),self.seq(v[2],n,br,co))
   elif k in ('while','do','for'):
    head=self.add('jump',(),());step=head
    if k=='for':
     init,test,inc,body=v
     if inc:step=self.add('act',inc,(head,))
    else:test,body=v
    body=self.seq(body,step,n,step)
    self.patch(head,'jump',(),(self.cond(test,body,n),))
    n=body if k=='do' else head
    if k=='for' and init:n=self.add('act',init,(head,))
   else:raise Unsupported(k)
  return n
 def resolve(self,i):
  seen=set()
  while self.nodes[i][0] in ('jump','goto'):
   if i in seen:return -1
   seen.add(i);k,v,e=self.nodes[i]
   if k=='goto':
    if v not in self.labels:raise Unsupported('missing label')
    i=self.labels[v]
   else:i=e[0]
  return i
 def node(self,i):return ('diverge',(),()) if i<0 else self.nodes[i]
def parse(s,boundary=None):
 if s.count('\n{\n')<1 or not s.rstrip().endswith('}'):raise Unsupported('body')
 prefix,body=s.rsplit('\n{\n',1);
 if re.search(r'\b(?:__LINE__|__COUNTER__|__FILE__|__builtin_LINE|__builtin_COLUMN|__builtin_FILE|asm|__asm__|__label__)\b',s):raise Unsupported('location-dependent expression')
 lines=prefix.splitlines();ext=[i for i,l in enumerate(lines) if l.startswith('extern ')]
 if ext:
  if ext!=list(range(ext[0],ext[-1]+1)):raise Unsupported('extern noncontiguous')
  # only plain generated extern declarations, never initializers or typedefs
  names=[re.fullmatch(r'extern [\w *]+ (\w+)(?:\(\)|\[\]);',lines[i]) for i in ext]
  if not all(names) or len({m.group(1) for m in names})!=len(names):raise Unsupported('extern')
  lines[ext[0]:ext[-1]+1]=sorted(lines[i] for i in ext)
 prefix='\n'.join(lines);g=Graph(boundary);ls=[x.strip() for x in body.splitlines() if x.strip()];parts=[]
 # Preserve exact function-scope declaration prefix, collect integer parameters.
 for m in re.finditer(r'\b('+INT+r')\s+(\w+)\s*(?=[,)])',lines[-1]):g.types.add(m.group(2))
 while ls and DECL.fullmatch(ls[0]):
  x=ls.pop(0);parts.append(x);m=DECL.fullmatch(x)
  if not m.group(2) and re.fullmatch(INT,m.group(1)) and '[' not in x.split('=')[0]:g.types.add(m.group(3))
 # remaining declarations are rejected; no scope/lifetime changes can be hidden
 flat=[]
 for l in ls:
  if l.startswith('} else'):flat.extend(['}',l[2:]])
  elif l.startswith('} while '):flat.extend(['}',l[2:]])
  else:flat.append(l)
 i=0
 def block():
  nonlocal i
  seq=[]
  while i<len(flat):
   l=flat[i];i+=1
   if l=='}':return seq
   if l=='{':seq.extend(block());continue
   if l.startswith('if (') and l.endswith(') {'):
    cond=tokens(l[4:-3]);a=block();b=[]
    if i<len(flat) and flat[i]=='else {':i+=1;b=block()
    elif i<len(flat) and flat[i].startswith('else if '):
     flat[i]=flat[i][5:];b=[one_if()]
    seq.append(('if',cond,a,b));continue
   if l.startswith('while (') and l.endswith(') {'):seq.append(('while',tokens(l[7:-3]),block()));continue
   if l=='do {':
    b=block()
    if i>=len(flat) or not flat[i].startswith('while (') or not flat[i].endswith(');'):raise Unsupported('do')
    seq.append(('do',tokens(flat[i][7:-2]),b));i+=1;continue
   if l.startswith('for (') and l.endswith(') {'):
    t=tokens(l[5:-3]);cuts=[j for j,x in top(t) if x==';']
    if len(cuts)!=2:raise Unsupported('for')
    a,b=cuts;seq.append(('for',t[:a],t[a+1:b] or ('1',),t[b+1:],block()));continue
   label=re.fullmatch(r'(L_(?:\d+|cfg_end)):(?:\s*;)?',l)
   if label:seq.append(('label',label.group(1)));continue
   if re.fullmatch(r'goto L_(?:\d+|cfg_end);',l):seq.append(('goto',l[5:-1]));continue
   if l in ('break;','continue;'):seq.append((l[:-1],));continue
   if l=='return;' or l.startswith('return ') and l.endswith(';'):seq.append(('return',tokens(l[6:-1])));continue
   if not l.endswith(';') or re.match(r'^(?:'+TYPE+r')\b',l) or l.startswith(('#','//','/*')) or re.match(r'^(?:const|volatile|static|register|auto|typedef|_Atomic|enum|extern|restrict|__attribute__)\b',l):raise Unsupported('statement '+l[:80])
   t=tokens(l[:-1]);
   if any(x in ('{','}',';') for _,x in top(t)):raise Unsupported('statement delimiter')
   if len(t)>1 and re.fullmatch(r'[A-Za-z_]\w*',t[0]) and re.fullmatch(r'[A-Za-z_]\w*',t[1]):raise Unsupported('possible declaration')
   # The sole supported compound literal is an immediately read scalar bit-cast union.
   if '{' in t:
    # Match exact emitted union-bitcast grammar, including nested bitcasts.
    # Every temporary is immediately read through .to; no address escapes.
    def bitcasts(t):
     i=0
     types=('float','double','uint32_t','uint64_t','int32_t','int64_t','unsigned __int128','__int128','hex_vec64_t','hex_vec128_t')
     while i<len(t):
      if t[i:i+4]==('(','(','union','{'):
       j=i+4
       try:
        a=t.index('from',j);b=t.index('to',a+2)
       except ValueError:return False
       if ' '.join(t[j:a]) not in types or ' '.join(t[a+2:b]) not in types:return False
       if t[a+1]!=';' or t[b+1:b+8]!=(';','}',')','{','.','from','='):return False
       j=b+8;d=1;k=j
       while k<len(t) and d:
        if t[k]=='{':d+=1
        elif t[k]=='}':d-=1
        k+=1
       if d or t[k:k+3]!=(')','.','to') or not bitcasts(t[j:k-1]):return False
       i=k+3;continue
      if t[i] in ('{','}'):return False
      i+=1
     return True
    if not bitcasts(t):raise Unsupported('compound literal')
   seq.append(('act',t))
  raise Unsupported('unterminated block')
 def one_if():
  nonlocal i
  l=flat[i];i+=1
  if not l.startswith('if (') or not l.endswith(') {'):raise Unsupported('else-if')
  c=tokens(l[4:-3]);a=block();b=[]
  if i<len(flat) and flat[i]=='else {':i+=1;b=block()
  elif i<len(flat) and flat[i].startswith('else if '):flat[i]=flat[i][5:];b=[one_if()]
  return ('if',c,a,b)
 seq=block()
 if i!=len(flat):raise Unsupported('trailing body')
 # #10024: the boundary must be the parser-normalized final top-level
 # statement (any accepted spelling, blank lines ignored). A nested or
 # non-final label is not a region exit and is refused.
 if boundary is not None and any(x==('label',boundary) for x in walk(seq)) and (not seq or seq[-1]!=('label',boundary)):
  raise Unsupported('reference exit label is not a final region boundary')
 entry=g.seq(seq,0)
 # Track only plain unsigned by-value parameters. Exclude a parameter if
 # its name occurs in a declaration or in any potentially writing/escaping
 # expression. This deliberately accepts fewer predicates than C permits.
 g.stable_params=set()
 if not re.search(r'^\s*#\s*(?!include\b)\w+',prefix,re.M):
  candidates=set(re.findall(r'\buint(?:8|16|32|64)_t\s+(\w+)\s*(?=[,)])',lines[-1]))
  for name in candidates:
   if any(name in tokens(d) for d in parts):continue
   safe=True
   for kind,v,_ in g.nodes:
    if kind in ('act','return'):
     t=v
    elif kind=='branch':
     t=v[2]+v[3] if len(v)==4 and v[0]=='CMP' else v
    else:continue
    if name not in t:continue
    if any(z in ('&','++','--') for z in t):safe=False;break
    for i,z in enumerate(t):
     if z in ('=','+=','-=','*=','/=','%=','|=','&=','^=','<<=','>>=') and name in t[:i]:
      safe=False;break
    if not safe:break
   if safe:g.stable_params.add(name)
 return prefix,parts,g,entry
def stable_predicate(v,params):
 if len(v)!=4 or v[:2]!=('CMP','=='):return False
 a,b=v[2:]
 def param(t):
  t=strip(t)
  return (len(t)==1 and t[0] in params) or (len(t)==4 and t[0]=='(' and t[2]==')' and
    re.fullmatch(r'uint(?:8|16|32|64)_t',t[1]) and t[3] in params)
 def literal(t):
  t=strip(t)
  return len(t)==1 and bool(re.fullmatch(r'(?:0[xX][0-9a-fA-F]+|[0-9]+)[uUlL]*',t[0]))
 return param(a) and literal(b) or param(b) and literal(a)
def walk(seq):
 for x in seq:
  yield x
  if x[0]=='if':yield from walk(x[2]);yield from walk(x[3])
  elif x[0] in ('while','do'):yield from walk(x[2])
  elif x[0]=='for':yield from walk(x[4])
def resolve_known(g,i,facts):
 seen=set()
 while True:
  i=g.resolve(i)
  if i in seen:return -1
  seen.add(i)
  k,v,e=g.node(i)
  if k!='branch' or v not in facts:return i
  i=e[0 if facts[v] else 1]
def live_predicate_masks(g,entry,bits):
 # Conservative backward may-reach sets, including loop backedges.
 # Resolve jump/goto chains just as the paired comparison does.
 live={};reverse=collections.defaultdict(list);todo=[g.resolve(entry)]
 while todo:
  i=todo.pop()
  if i in live:continue
  k,v,edges=g.node(i)
  live[i]=bits.get(v,0) if k=='branch' else 0
  for edge in edges:
   j=g.resolve(edge);reverse[j].append(i)
   if j not in live:todo.append(j)
 queue=collections.deque(i for i,mask in live.items() if mask)
 while queue:
  i=queue.popleft()
  for pred in reverse[i]:
   mask=live[pred]|live[i]
   if mask!=live[pred]:live[pred]=mask;queue.append(pred)
 return live
def compare(a,b,*,diagnose_reference_boundary=False):
 try:
  pa,da,g,x=parse(a,'L_cfg_end' if diagnose_reference_boundary else None);pb,db,h,y=parse(b)
  if (pa,da)!=(pb,db):return 'prefix/declarations',None
  # Diagnostic-only: mark the independent reference's explicit region
  # exit, not every syntactic end. The reference emitter uses a unique
  # final L_cfg_end label solely for TERM_NONE. Its ordinary end, returns,
  # traps and cycles must still match exactly. #10024.
  # parse() builds that node and refuses non-final placement.
  boundary_mismatches=0
  stable=g.stable_params & h.stable_params
  gc=collections.Counter(v for k,v,_ in g.nodes if k=='branch' and stable_predicate(v,stable))
  hc=collections.Counter(v for k,v,_ in h.nodes if k=='branch' and stable_predicate(v,stable))
  # Limit the path state to repeated immutable predicates. All untracked
  # conditions retain the original nondeterministic comparison.
  tracked=set(sorted((v for v in gc.keys()|hc.keys() if max(gc[v],hc[v])>1),key=repr)[:8])
  bits={v:1<<i for i,v in enumerate(sorted(tracked,key=repr))}
  glive=live_predicate_masks(g,x,bits);hlive=live_predicate_masks(h,y,bits)
  todo=[(x,y,(),None)];seen=set();parents={}
  while todo:
   x,y,known,parent=todo.pop();facts=dict(known)
   x,y=resolve_known(g,x,facts),resolve_known(h,y,facts)
   # Drop a fact only when neither graph can test it again.
   mask=glive.get(x,0)|hlive.get(y,0)
   known=tuple((v,truth) for v,truth in known if bits[v]&mask)
   state=(x,y,known)
   if state in seen:continue
   seen.add(state);parents[state]=parent;ka,va,ea=g.node(x);kb,vb,eb=h.node(y)
   if len(seen)>250000:return 'unsupported','immutable predicate state budget'
   if ka=='reference-boundary':
    # At an explicit source-region boundary the oracle has no further
    # behavior. A baseline continuation here is recorded separately.
    # Explore every other paired path, rejecting any earlier mismatch.
    # This classification is NOT an equivalence or canonical PASS.
    if kb!='end':boundary_mismatches+=1
    continue
   if (ka,va,len(ea))!=(kb,vb,len(eb)):
    trace=[];p=state
    while parents[p] is not None:
     q,edge=parents[p];k,v,_=g.node(q[0]);
     if k=='branch':trace.append({'test':str(v)[:350],'truth':edge==0})
     p=q
    return 'mismatch',{'baseline':(ka,str(va)[:350]),'current':(kb,str(vb)[:350]),'branchTrace':list(reversed(trace))}
   for i,(next_a,next_b) in enumerate(zip(ea,eb)):
    next_known=known
    if ka=='branch' and va in tracked:
     next_known=tuple(sorted((*known,(va,i==0)),key=repr))
    todo.append((next_a,next_b,next_known,(state,i)))
  if boundary_mismatches:return 'reference-boundary-only',{'pairedStates':len(seen),'boundaryStates':boundary_mismatches}
  return 'proved',len(seen)
 except (Unsupported,RecursionError,ValueError,IndexError) as e:return 'unsupported',str(e)
def verify_report(path):
 p=pathlib.Path(path);a=json.load(open(p/'baseline/function-output.json'));b=json.load(open(p/'function-output.json'));ar=json.load(open(p/'baseline/decompiler-quality-report.json'));br=json.load(open(p/'decompiler-quality-report.json'))
 if ar['corpusSha256']!=br['corpusSha256'] or ar['totalFunctions']!=br['totalFunctions']:raise Unsupported('corpus identity mismatch')
 def validate(report,outputs):
  rows=report['functionEvidence']; by={str(x['idx']):x for x in rows}
  if len(by)!=len(rows) or len(rows)!=report['totalFunctions']:raise Unsupported('incomplete evidence')
  if set(outputs)!={k for k,v in by.items() if v['status']==0}:raise Unsupported('output identity mismatch')
  for k,v in outputs.items():
   if hashlib.sha256(v.encode()).hexdigest()!=by[k]['textSha256']:raise Unsupported('text hash mismatch '+k)
  return by
 ea,eb=validate(ar,a),validate(br,b)
 if set(ea)!=set(eb):raise Unsupported('function identity mismatch')
 res={}
 for k in sorted(ea,key=int):
  x,y=ea[k],eb[k]
  if (x['status'],x['tier'],x['clang'])!=(y['status'],y['tier'],y['clang']):res[k]=('status-change',None)
  elif k in a and a[k]!=b[k]:
   if not x['clang'] or not x['clang']['ok']:res[k]=('unsupported','not valid C')
   else:res[k]=compare(a[k],b[k])
 return {'schema':'hex-cfg-comparison-diagnostic-v1','baseline':ar['commitSha'],'current':br['commitSha'],'corpusSha256':ar['corpusSha256'],'summary':dict(collections.Counter(v[0] for v in res.values())),'functions':res}
def selftest():
 def fn(s,params='int a, int b'):
  return 'int f('+params+')\n{\n'+s+'\n}\n'
 cases=[('if (a) {\n if (b) {\n return 1;\n }\n}\nreturn 0;','if (a && b) {\n return 1;\n}\nreturn 0;',True),('if (a) {\n goto L_1;\n}\nreturn 0;\nL_1:\nreturn 1;','if (a) {\n return 1;\n}\nreturn 0;',True),('while (1) {\n a += 1;\n if (a == b) {\n break;\n }\n}\nreturn a;','do {\n a += 1;\n} while (a != b);\nreturn a;',True),('if (a) {\n a += 1;\n}\nreturn a;','if (a) {\n a += 2;\n}\nreturn a;',False),('if (a && b) {\n return 1;\n}\nreturn 0;','if (b && a) {\n return 1;\n}\nreturn 0;',False),('while (1) {\n}\nreturn a;','return a;',False),('if (a < b) {\n return 1;\n}\nreturn 0;','if (a >= b) {\n return 0;\n}\nreturn 1;',True)]
 for a,b,expected in cases:
  if (compare(fn(a),fn(b))[0]=='proved')!=expected:raise AssertionError((a,b,compare(fn(a),fn(b))))
 a,b,_=cases[-1]
 if compare(fn(a,'double a, double b'),fn(b,'double a, double b'))[0]=='proved':raise AssertionError('floating inversion')
 # Trapping is a terminal event, even when the emitter leaves a dead tail.
 if compare(fn('__builtin_trap();\nreturn 1;'),fn('__builtin_trap();\nreturn 2;'))[0]!='proved':raise AssertionError('trap terminal')
 if compare(fn('__builtin_trap();'),fn('return 1;'))[0]=='proved':raise AssertionError('trap vs return')
 if compare(fn('goto L_cfg_end;\nreturn 1;\nL_cfg_end: ;'),fn(''))[0]!='proved':raise AssertionError('fragment end label')
 nested='a = ((union { float from; uint32_t to; }){ .from = ((union { uint32_t from; float to; }){ .from = (uint32_t)b }).to }).to;'
 if compare(fn(nested+'\nreturn a;'),fn(nested+'\nreturn a;'))[0]!='proved':raise AssertionError('nested bitcast')
 if compare(fn(nested+'\nreturn a;'),fn(nested.replace('(uint32_t)b','(uint32_t)a')+'\nreturn a;'))[0]=='proved':raise AssertionError('nested bitcast mutation')
 vec64='a = ((union { hex_vec64_t from; uint64_t to; }){ .from = b }).to;'
 if compare(fn(vec64+'\nreturn a;'),fn('if (1) {\n'+vec64+'\n}\nreturn a;'))[0]!='proved':raise AssertionError('vector64 bitcast')
 if compare(fn(vec64+'\nreturn a;'),fn(vec64.replace('.from = b','.from = a')+'\nreturn a;'))[0]=='proved':raise AssertionError('vector64 mutation')
 # Re-testing the same immutable argument cannot change its truth value.
 repeated='if ((uint32_t)a == 1) {\n if ((uint32_t)a == 1) {\n return 1;\n }\n}\nreturn 0;'
 reduced='if ((uint32_t)a == 1) {\n return 1;\n}\nreturn 0;'
 if compare(fn(repeated,'uint64_t a'),fn(reduced,'uint64_t a'))[0]!='proved':raise AssertionError('immutable parameter repetition')
 for change in ['a = 0;','mutate(&a);','mutate(&(a));','a++;']:
  first='if ((uint32_t)a == 1) {\n '+change+'\n if ((uint32_t)a == 1) {\n return 1;\n }\n}\nreturn 0;'
  second='if ((uint32_t)a == 1) {\n '+change+'\n return 1;\n}\nreturn 0;'
  if compare(fn(first,'uint64_t a'),fn(second,'uint64_t a'))[0]=='proved':raise AssertionError('mutable or escaped parameter')
 # Eight optional repeated predicates generate 3**8 histories.
 # The shared suffix must not multiply facts that are already dead.
 blocks=[]
 for i in range(1,9):
  blocks.append('if (b == '+str(i)+') {\n if (a == '+str(i)+') {\n if (a == '+str(i)+') {\n c += 1;\n }\n }\n}')
 prefix='\n'.join(blocks)+'\n'
 suffix='\n'.join('c += '+str(i)+';' for i in range(1,46))+'\nreturn c;'
 params='uint64_t a, uint64_t b, int c'
 result=compare(fn(prefix+suffix,params),fn(prefix+suffix,params))
 if result[0]!='proved' or result[1]>1000:raise AssertionError(('dead predicate history',result))
 if compare(fn(prefix+suffix,params),fn(prefix+suffix.replace('c += 45;','c += 46;'),params))[0]=='proved':raise AssertionError('dead predicate suffix mutation')
 loop='while (a == 1) {\n c += 1;\n if (a == 1) {\n c += 2;\n }\n}\nreturn c;'
 simplified='while (a == 1) {\n c += 1;\n c += 2;\n}\nreturn c;'
 if compare(fn(loop,params),fn(simplified,params))[0]!='proved':raise AssertionError('loop predicate liveness')
 # #10024: a baseline fallthrough past an explicit reference exit is
 # diagnostic-only, while a mutation before that exit remains a mismatch.
 ref=fn('if (a) {\n goto L_cfg_end;\n}\nb += 1;\nreturn b;\nL_cfg_end: ;')
 old=fn('if (a) {\n b += 2;\n}\nb += 1;\nreturn b;')
 if compare(ref,old)[0]=='proved':raise AssertionError('boundary must not be ordinary equivalence')
 if compare(ref,old,diagnose_reference_boundary=True)[0]!='reference-boundary-only':raise AssertionError('reference boundary classification')
 bad=old.replace('b += 1;','b += 3;')
 if compare(ref,bad,diagnose_reference_boundary=True)[0]!='mismatch':raise AssertionError('boundary must not hide earlier mutation')
 if compare(fn('return a;'),fn(''),diagnose_reference_boundary=True)[0]!='mismatch':raise AssertionError('premature end')
 if compare(fn(''),fn('return a;'),diagnose_reference_boundary=True)[0]!='mismatch':raise AssertionError('ordinary end is not a reference boundary')
 # Review #10024: every accepted label spelling, plus blank lines, is final.
 for spelling in ('L_cfg_end:','L_cfg_end:;','L_cfg_end: ;\n'):
  variant=fn('if (a) {\n goto L_cfg_end;\n}\nb += 1;\nreturn b;\n'+spelling)
  if compare(variant,old,diagnose_reference_boundary=True)[0]!='reference-boundary-only':raise AssertionError(('boundary spelling',spelling))
 # A non-final or nested L_cfg_end is not a region exit.
 for body in ('goto L_cfg_end;\nL_cfg_end: ;\nreturn b;','if (a) {\n L_cfg_end: ;\n}\nreturn b;'):
  if compare(fn(body),fn('return b;'),diagnose_reference_boundary=True)[0]!='unsupported':raise AssertionError(('non-final boundary',body))
 # A reference boundary paired with the baseline ordinary end is proved.
 if compare(fn('if (a) {\n goto L_cfg_end;\n}\nb += 1;\nL_cfg_end: ;'),fn('if (a) {\n}\nelse {\n b += 1;\n}'),diagnose_reference_boundary=True)[0]!='proved':raise AssertionError('boundary plus end')
 # Fallthrough into the final label reaches the boundary, not ordinary end.
 fall=fn('if (a) {\n return a;\n}\nb += 1;\nL_cfg_end: ;')
 if compare(fall,fn('if (a) {\n return a;\n}\nb += 1;\nreturn b;'),diagnose_reference_boundary=True)[0]!='reference-boundary-only':raise AssertionError('fallthrough boundary')
 if compare(fall,fn('if (a) {\n return a;\n}\nb += 2;\nreturn b;'),diagnose_reference_boundary=True)[0]!='mismatch':raise AssertionError('fallthrough boundary mutation')
 print('CFG diagnostic self-tests passed')
if __name__=='__main__':
 if len(sys.argv)==2 and sys.argv[1]=='--self-test':selftest()
 else:
  result=verify_report(sys.argv[1]);print(json.dumps(result['summary'],sort_keys=True));pathlib.Path(sys.argv[2]).write_text(json.dumps(result,indent=2)+'\n')
  if any(k!='proved' for k in result['summary']):sys.exit(1)
