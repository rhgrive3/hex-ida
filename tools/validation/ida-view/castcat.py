import json,re,glob,collections,sys
CAST=re.compile(r'\((?:const\s+|unsigned\s+|signed\s+|struct\s+)*(?:__int64|__int8|__int16|__int32|__int128|_QWORD|_DWORD|_WORD|_BYTE|_OWORD|_BOOL\d|int|char|short|long|float|double|void|bool|size_t|uint\d+(?:_t)?|int\d+_t|uintptr_t|[A-Za-z_]\w*_t)(?:\s+(?:__int64|int|long|char|short))*\s*\**\s*\)\s*(?=[\w(&*\-~!"])')
c=collections.Counter(); ex={}
for p in glob.glob(sys.argv[1]+'/*O2*'):
  for k,v in json.load(open(p)).items():
    for l in v['text'].split('\n'):
      for m in CAST.finditer(l):
        before=l[:m.start()].rstrip()
        after=l[m.end():]
        ctx='deref' if before.endswith('*') else 'arg' if re.search(r'[\w]\s*\($|,\s*$',before) and not re.search(r'\b(if|while|return)\s*\($',before) else 'cmp' if re.match(r'^\s*\w+\s*(==|!=|<|>)',after) or re.search(r'(==|!=|<=|>=|<|>)\s*$',before) else 'asg' if re.search(r'=\s*$',before) else 'ret' if before.endswith('return') else 'other'
        key=(m.group(0).strip(),ctx); c[key]+=1; ex.setdefault(key,l.strip()[:120])
for k,v in c.most_common(int(sys.argv[2]) if len(sys.argv)>2 else 30): print(v,k,'  ',ex[k])
