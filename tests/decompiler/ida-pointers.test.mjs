import test from 'node:test';
import assert from 'node:assert/strict';

import { rewritePointers } from '../../js/decompiler/ida-pointers.js';
import { idaStyleText } from '../../js/decompiler/ida-style.js';

function mask(text) {
  const lits = [];
  let code = '';
  let cmt = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '/' && text[i + 1] === '/') {
      cmt = text.slice(i);
      break;
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const tok = end < 0 ? text.slice(i) : text.slice(i, end + 2);
      lits.push(tok);
      code += `__hexlit${lits.length - 1}__`;
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i];
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === q) { j++; break; }
        j++;
      }
      lits.push(text.slice(i, j));
      code += `__hexlit${lits.length - 1}__`;
      i = j;
      continue;
    }
    code += text[i++];
  }
  return { code: code.trim(), lits, cmt };
}

function unmask(code, lits) {
  return code.replace(/__hexlit(\d+)__/g, (_, n) => lits[Number(n)] ?? _);
}

function toRecs(text) {
  return text.split('\n').map((line, i) => {
    const indent = Math.floor((/^\s*/.exec(line)[0].replace(/\t/g, '    ').length) / 4);
    const blank = line.trim() === '';
    const { code, lits, cmt } = mask(line.trim());
    return {
      src: { row: i, text: line },
      indent,
      code,
      lits,
      cmt,
      blank,
      kind: i === 0 ? 'sig' : blank ? 'blank' : 'stmt',
      removed: false,
    };
  });
}

function fromRecs(recs) {
  return recs.map((r) => {
    if (r.blank) return '';
    const t = unmask(r.code, r.lits) + (r.cmt ? (r.code ? ' ' : '') + r.cmt : '');
    return '    '.repeat(Math.max(0, r.indent)) + t;
  }).join('\n');
}

function runRewrite(text) {
  const recs = toRecs(text);
  const out = rewritePointers(recs);
  return out ? fromRecs(out) : null;
}

/* ── positive cases: should rewrite accurately ──────────────────────── */

test('rewrites scaled _DWORD, _QWORD, _WORD, and _BYTE array indexing', () => {
  const dwordOut = runRewrite(`int get_dw(unsigned __int64 a1, unsigned __int64 i)
{
    return *(_DWORD *)(a1 + 4 * i);
}`);
  assert.equal(dwordOut, `int get_dw(_DWORD *a1, unsigned __int64 i)
{
    return a1[i];
}`);

  const qwordOut = runRewrite(`unsigned __int64 get_qw(unsigned __int64 a1, unsigned __int64 i)
{
    return *(_QWORD *)(a1 + (i << 3));
}`);
  assert.equal(qwordOut, `unsigned __int64 get_qw(_QWORD *a1, unsigned __int64 i)
{
    return a1[i];
}`);

  const wordOut = runRewrite(`int get_w(unsigned __int64 a1, int i)
{
    return *(_WORD *)(a1 + i * 2);
}`);
  assert.equal(wordOut, `int get_w(_WORD *a1, int i)
{
    return a1[i];
}`);

  const byteOut = runRewrite(`int get_b(unsigned __int64 a1, unsigned __int64 i)
{
    return *(_BYTE *)(i + a1);
}`);
  assert.equal(byteOut, `int get_b(_BYTE *a1, unsigned __int64 i)
{
    return a1[i];
}`);
});

test('rewrites constant offsets, negative offsets, and combined scaled + constant offsets', () => {
  const out = runRewrite(`int sum_elems(unsigned __int64 a1, unsigned __int64 i)
{
    return *(_DWORD *)a1 + *(_DWORD *)(a1 + 4) + *(_DWORD *)(a1 - 8) + *(_DWORD *)(a1 + 4 * i + 12);
}`);
  assert.equal(out, `int sum_elems(_DWORD *a1, unsigned __int64 i)
{
    return *a1 + a1[1] + a1[-2] + a1[i + 3];
}`);
});

test('propagates pointer type across local copies, end-pointer bounds, and loop steps', () => {
  const out = runRewrite(`int sum_struct(unsigned __int64 a1)
{
    unsigned __int64 v1; // x0
    unsigned __int64 v2; // x1
    unsigned int v3; // w2
    unsigned __int64 v4; // x3

    v2 = a1;
    v4 = a1 + 0x80;
    v3 = 0;
    do
    {
        v1 = *(_QWORD *)v2;
        v2 += 8;
        v3 += v1;
    }
    while ( v2 != v4 );
    return v3;
}`);
  assert.equal(out, `int sum_struct(_QWORD *a1)
{
    unsigned __int64 v1; // x0
    _QWORD *v2; // x1
    unsigned int v3; // w2
    _QWORD *v4; // x3

    v2 = a1;
    v4 = a1 + 16;
    v3 = 0;
    do
    {
        v1 = *v2;
        ++v2;
        v3 += v1;
    }
    while ( v2 != v4 );
    return v3;
}`);
});

test('propagates scaled end-pointer arithmetic without double-scaling', () => {
  const out = runRewrite(`int sum_vec(unsigned __int64 a1, unsigned int a2)
{
    unsigned __int64 v1;
    unsigned __int64 v2;
    unsigned __int64 v3;
    unsigned int v4;
    unsigned __int64 v5;

    if ( (int)a2 <= 0 )
        return 0;
    v2 = a2 - 1;
    v3 = a1;
    v5 = a1 + 4 + ((unsigned __int64)(unsigned int)v2 << 2);
    v4 = 0;
    do
    {
        v1 = *(_DWORD *)v3;
        v3 += 4;
        v4 += v1;
    }
    while ( v3 != v5 );
    return v4;
}`);
  assert.match(out, /^int sum_vec\(_DWORD \*a1, unsigned int a2\)$/m);
  assert.match(out, /_DWORD \*v3;/);
  assert.match(out, /_DWORD \*v5;/);
  assert.match(out, /v5 = a1 \+ \(unsigned int\)v2 \+ 1;/);
  assert.match(out, /v1 = \*v3;/);
  assert.match(out, /\+\+v3;/);
});

test('scales pointer casts once and never double-divides offsets', () => {
  const out = runRewrite(`int vec_sum(unsigned __int64 a1, int a2)
{
    _OWORD *v1;
    unsigned int v6;
    _DWORD *v7;

    v1 = (_OWORD *)(a1 + 16);
    v7 = (_DWORD *)(a1 + ((unsigned __int64)v6 << 2));
    return *v7 + (int)*v1;
}`);
  assert.match(out, /^int vec_sum\(_DWORD \*a1, int a2\)$/m);
  assert.match(out, /v1 = \(_OWORD \*\)\(a1 \+ 4\);/, '16 bytes / 4 = 4 elements (not 1)');
  assert.match(out, /v7 = a1 \+ v6;/);
});

test('promotes libc pointer arguments (strlen, strcmp, free, memmove, qsort)', () => {
  const strOut = runRewrite(`unsigned __int64 my_len(unsigned __int64 a1, unsigned __int64 a2)
{
    if ( strcmp((const char *)a1, (const char *)a2) == 0 )
        return strlen((const char *)a1);
    return 0;
}`);
  assert.match(strOut, /^unsigned __int64 my_len\(char \*a1, char \*a2\)$/m);
  assert.match(strOut, /strcmp\(a1, a2\)/);
  assert.match(strOut, /strlen\(a1\)/);

  const freeOut = runRewrite(`void drop_buf(unsigned __int64 a1)
{
    if ( a1 != 0 )
        free((void *)a1);
}`);
  assert.equal(freeOut, `void drop_buf(void *a1)
{
    if ( a1 != 0 )
        free(a1);
}`);

  const memmoveOut = runRewrite(`int shift_left(unsigned __int64 a1, unsigned __int64 a2)
{
    if ( a1 == 0 || a2 < 2 )
        return -1;
    memmove((void *)(a1 + 1), (const void *)a1, a2 - 1);
    return *(_BYTE *)(a1 + 1);
}`);
  assert.match(memmoveOut, /^int shift_left\(_BYTE \*a1, unsigned __int64 a2\)$/m);
  assert.match(memmoveOut, /memmove\(a1 \+ 1, a1, a2 - 1\);/);
  assert.match(memmoveOut, /return a1\[1\];/);
});

test('promotes return type when function returns promoted pointer or 0', () => {
  const out = runRewrite(`unsigned __int64 find_pos(unsigned __int64 a1, unsigned __int64 i)
{
    if ( a1 == 0 )
        return 0;
    if ( *(_DWORD *)(a1 + 4 * i) != 0 )
        return a1;
    return 0;
}`);
  assert.match(out, /^_DWORD \*find_pos\(_DWORD \*a1, unsigned __int64 i\)$/m);
  assert.match(out, /a1\[i\] != 0/);
});

test('works cleanly on idaStyleText output records and preserves record metadata', () => {
  const raw = `int sum_indexed(uint64 a1, uint64 a2)
{
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x2 = 0;
    uint64 x3 = 0;
    while (x2 < x1) {
        x3 = (uint32_t)x3 + *(uint32_t *)(uintptr_t)(x0 + x2 * 4);
        x2 = x2 + 1;
    }
    return (int32_t)x3;
}`;
  const styled = idaStyleText(raw, { stages: { rewritePointers: () => null } }).code;
  const recs = toRecs(styled);
  const origSig = recs[0].code;
  const rewritten = rewritePointers(recs);
  assert.ok(rewritten, 'rewritePointers should improve indexed access missed by idaStyleText');
  assert.equal(recs[0].code, origSig, 'input records must not be mutated');
  const out = fromRecs(rewritten);
  assert.match(out, /^int sum_indexed\(_DWORD \*a1, unsigned __int64 a2\)$/m);
  assert.match(out, /a1\[v\d+\]/);
  assert.equal(rewritten[0].src.row, 0, 'record metadata is preserved');
});

/* ── negative cases: MUST NOT rewrite (bail with null) ──────────────── */

test('bails on unaligned offset like a1 + 3 for _DWORD deref', () => {
  const out = runRewrite(`int unaligned(unsigned __int64 a1)
{
    return *(_DWORD *)(a1 + 3);
}`);
  assert.equal(out, null);
});

test('bails on unaligned step like a1 += 3 for _DWORD pointer', () => {
  const out = runRewrite(`int bad_step(unsigned __int64 a1)
{
    int s = *(_DWORD *)a1;
    a1 += 3;
    return s + *(_DWORD *)a1;
}`);
  assert.equal(out, null);
});

test('bails on unscaled dynamic offset for _DWORD deref', () => {
  const out = runRewrite(`int unscaled(unsigned __int64 a1, unsigned __int64 off)
{
    return *(_DWORD *)(a1 + off);
}`);
  assert.equal(out, null);
});

test('bails on mixed-size accesses with unaligned offsets', () => {
  const out = runRewrite(`int mixed(unsigned __int64 a1)
{
    return *(_DWORD *)(a1 + 4) + *(_WORD *)(a1 + 5);
}`);
  assert.equal(out, null);
});

test('bails when argument is also used in integer arithmetic or bitwise ops', () => {
  const arith = runRewrite(`int arith_mix(unsigned __int64 a1)
{
    return *(_DWORD *)a1 + (int)a1;
}`);
  assert.equal(arith, null);

  const bitop = runRewrite(`int bit_mix(unsigned __int64 a1)
{
    if ( (a1 & 7) != 0 )
        return 0;
    return *(_DWORD *)a1;
}`);
  assert.equal(bitop, null);

  const rawAdd = runRewrite(`unsigned __int64 raw_add(unsigned __int64 a1, unsigned __int64 a2)
{
    return a1 + a2;
}`);
  assert.equal(rawAdd, null);
});

test('bails on pointer subtraction a2 - a1 that would change byte delta to element delta', () => {
  const out = runRewrite(`unsigned __int64 byte_diff(unsigned __int64 a1, unsigned __int64 a2)
{
    int x = *(_DWORD *)a1 + *(_DWORD *)a2;
    return (a2 - a1) + x;
}`);
  assert.equal(out, null);
});

test('bails when 32-bit unsigned index shift could wrap before 64-bit addition', () => {
  const out = runRewrite(`int u32_shift_wrap(unsigned __int64 a1, unsigned int i)
{
    return *(_DWORD *)(a1 + (i << 2));
}`);
  assert.equal(out, null);
});

test('bails when a copied alias is used as an integer (disqualification propagation)', () => {
  const out = runRewrite(`int alias_int(unsigned __int64 a1)
{
    unsigned __int64 v1;
    v1 = a1;
    return *(_DWORD *)a1 + (int)v1;
}`);
  assert.equal(out, null);
});

test('bails on address-taken local variable and malformed or empty inputs', () => {
  const addrTaken = runRewrite(`int addr_taken(unsigned __int64 a1)
{
    unsigned __int64 v1;
    v1 = a1;
    escape(&v1);
    return *(_DWORD *)v1;
}`);
  assert.equal(addrTaken, null);

  assert.equal(rewritePointers(null), null);
  assert.equal(rewritePointers([]), null);
  assert.equal(rewritePointers(toRecs('int x = 1;')), null);
});

/* ── W2-L3 enhancements: 64-bit scaling, ++v, local ptrs, fallback ──── */

test('handles 64-bit literal scaling (4ULL * unsigned_int) and promotes local copies', () => {
  const out = runRewrite(`int sum_u64_lit(unsigned __int64 a1, unsigned int a2)
{
    unsigned __int64 v1;
    unsigned __int64 v2;
    unsigned __int64 v3;
    unsigned int v4;
    unsigned __int64 v5;

    if ( (int)a2 <= 0 )
        return 0;
    v2 = a2 - 1;
    v3 = a1;
    v5 = a1 + 4 + 4ULL * (unsigned int)v2;
    v4 = 0;
    do
    {
        v1 = *(_DWORD *)v3;
        v3 += 4;
        v4 += v1;
    }
    while ( v3 != v5 );
    return v4;
}`);
  assert.match(out, /^int sum_u64_lit\(_DWORD \*a1, unsigned int a2\)$/m);
  assert.match(out, /_DWORD \*v3;/);
  assert.match(out, /_DWORD \*v5;/);
  assert.match(out, /v5 = a1 \+ \(unsigned int\)v2 \+ 1;/);
  assert.match(out, /\+\+v3;/);
});

test('handles ++v byte-pointer loop step and strncpy cast removal', () => {
  const out = runRewrite(`void xor_buf(const char *arg0, unsigned __int64 arg1, unsigned __int64 arg2)
{
    unsigned __int64 v4;
    unsigned int v2;

    strncpy((char *)arg1, arg0, arg2);
    v2 = *(_BYTE *)arg1;
    if ( v2 != 0 )
    {
        v4 = arg1 + 1;
        do
        {
            v2 = *(_BYTE *)v4;
            *(_BYTE *)(v4 - 1) = v2 ^ 0x5A;
            ++v4;
        }
        while ( v2 != 0 );
    }
}`);
  assert.match(out, /^void xor_buf\(const char \*arg0, (?:char|_BYTE) \*arg1, unsigned __int64 arg2\)$/m);
  assert.match(out, /v4\[-1\] =/);
  assert.match(out, /\+\+v4;/);
});

test('promotes local pointer from (unsigned __int64)p, &global_, and malloc with 64-bit slot store', () => {
  const fromPtr = runRewrite(`int idx_from_ptr(int *p, unsigned __int64 i)
{
    unsigned __int64 v1 = (unsigned __int64)p;
    return *(_DWORD *)(v1 + i * 4);
}`);
  assert.match(fromPtr, /_DWORD \*v1 = \(_DWORD \*\)p;/);
  assert.match(fromPtr, /return v1\[i\];/);

  const fromMalloc = runRewrite(`void make_node(_QWORD *out, unsigned __int64 val)
{
    unsigned __int64 v1;
    v1 = (unsigned __int64)malloc(16);
    *out = v1;
    if ( v1 == 0 )
        return;
    *(_DWORD *)v1 = 10;
    *(_QWORD *)(v1 + 8) = val;
}`);
  assert.match(fromMalloc, /(?:_DWORD|_QWORD) \*v1;/);
  assert.match(fromMalloc, /v1 = malloc\(16\);/);
  assert.match(fromMalloc, /\*out = \(unsigned __int64\)v1;/);
});

test('skips harmless (unsigned __int64) wrapper inside *(T *)(unsigned __int64)(...)', () => {
  const out = runRewrite(`int load_wrapped(unsigned __int64 a1, int i)
{
    return *(_DWORD *)(unsigned __int64)(a1 + ((unsigned __int64)i << 2));
}`);
  assert.match(out, /^int load_wrapped\(_DWORD \*a1, int i\)$/m);
  assert.match(out, /return a1\[i\];/);
});

test('drops redundant allocator cast on existing typed pointer', () => {
  const out = runRewrite(`void *alloc_node(int x)
{
    _QWORD *v2;
    v2 = (_QWORD *)malloc(24);
    if ( v2 != 0 )
        *(_DWORD *)v2 = x;
    return (void *)v2;
}`);
  assert.match(out, /v2 = malloc\(24\);/);
});

test('fallback promotes single aligned deref, scaled dynamic deref, 2-hop alias, and NULL-guarded helper', () => {
  const singleDeref = runRewrite(`unsigned __int64 call_vfn(unsigned __int64 a1, unsigned int a2)
{
    return ((unsigned __int64 (*)(unsigned __int64, unsigned __int64))*(_QWORD *)*(_QWORD *)a1)(a1, a2);
}`);
  assert.match(singleDeref, /^unsigned __int64 call_vfn\((?:_QWORD|void) \*a1, unsigned int a2\)$/m);

  const scaledDyn = runRewrite(`int idx2d(unsigned __int64 a1, unsigned int w, unsigned int x, unsigned int y)
{
    return *(_DWORD *)(a1 + (x + y * w) * 4);
}`);
  assert.match(scaledDyn, /^int idx2d\(_BYTE \*a1, unsigned int w, unsigned int x, unsigned int y\)$/m);

  const nullGuarded = runRewrite(`int check_and_pass(unsigned __int64 a1)
{
    if ( a1 == 0 )
        return -1;
    return helper_fn(a1);
}`);
  assert.match(nullGuarded, /^int check_and_pass\(void \*a1\)$/m);
});

/* ── W3-L3 enhancements: parseLocalDecl fix, recursive tree, stack_buf, C++/callbacks ── */

test('W3-L3: assignment to multi-letter variable does not misparse as decl or disqualify local ptr', () => {
  const out = runRewrite(`void dispatch(unsigned __int64 arg1)
{
    unsigned __int64 v4;
    v4 = (unsigned __int64)&global_100;
    *(_OWORD *)v4 = 0;
    *(_OWORD *)(v4 + 16) = 0;
    arg1 = *(_QWORD *)(v4 + arg1 * 8);
}`);
  assert.match(out, /_OWORD \*v4;/);
  assert.match(out, /\*v4 = 0;/);
  assert.match(out, /v4\[1\] = 0;/);
  assert.match(out, /arg1 = \*\(\(_QWORD \*\)v4 \+ arg1\);/);
});

test('W3-L3: promotes recursive tree/linked-list pointer and casts recursive call arguments', () => {
  const out = runRewrite(`int tree_sum(unsigned __int64 a1)
{
    unsigned __int64 v1;
    if ( a1 == 0 )
        return 0;
    v1 = *(_QWORD *)(a1 + 8);
    return *(_DWORD *)a1 + tree_sum(v1) + tree_sum(*(_QWORD *)(a1 + 16));
}`);
  assert.match(out, /^int tree_sum\(_QWORD \*a1\)$/m);
  assert.match(out, /v1 = a1\[1\];/);
  assert.match(out, /tree_sum\(\(_QWORD \*\)v1\)/);
  assert.match(out, /tree_sum\(\(_QWORD \*\)a1\[2\]\)/);
});

test('W3-L3: promotes aligned uniform/4-8-16 stack_buf while bailing on mixed byte/dword', () => {
  const promoted = runRewrite(`int scan_buf(int target)
{
    unsigned __int8 stack_buf[32] = {0};
    int v1;
    *(_DWORD *)(stack_buf + 24) = target;
    *(_OWORD *)stack_buf = *(_OWORD *)&global_2B04;
    *(_DWORD *)(stack_buf + 16) = *(_DWORD *)((unsigned __int64)&global_2B04 + 16);
    v1 = 0;
    while ( v1 < 5 )
    {
        if ( *(_DWORD *)(stack_buf + v1 * 4) == *(_DWORD *)(stack_buf + 24) )
            return v1;
        ++v1;
    }
    return -1;
}`);
  assert.match(promoted, /_DWORD stack_buf\[8\] = \{0\};/);
  assert.match(promoted, /stack_buf\[6\] = target;/);
  assert.match(promoted, /stack_buf\[4\] =/);
  assert.match(promoted, /stack_buf\[v1\] == stack_buf\[6\]/);

  const mixedByte = runRewrite(`int mixed_stack(int a1)
{
    unsigned __int8 stack_buf[32] = {0};
    *(_DWORD *)stack_buf = a1;
    *(_BYTE *)(stack_buf + 4) = 1;
    return *(_BYTE *)(stack_buf + 4);
}`);
  assert.equal(mixedByte, null);
});

test('W3-L3: promotes sized delete, C++ mangled receiver, global callback store, and self-assign fnptr', () => {
  const sizedDel = runRewrite(`void ZN4BaseD0Ev(unsigned __int64 arg0)
{
    _ZdlPvm(arg0, 8);
}`);
  assert.match(sizedDel, /^void ZN4BaseD0Ev\(void \*arg0\)$/m);

  const globCb = runRewrite(`void set_global_callback(unsigned __int64 arg0)
{
    global_130C0 = arg0;
}`);
  assert.match(globCb, /^void set_global_callback\(void \*arg0\)$/m);
  assert.match(globCb, /global_130C0 = \(unsigned __int64\)arg0;/);

  const selfFn = runRewrite(`void ptr_func_complex(unsigned __int64 arg0, unsigned __int64 arg1)
{
    arg0 = ((unsigned __int64 (*)(unsigned __int64))arg0)(arg1);
}`);
  assert.match(selfFn, /^void ptr_func_complex\(void \*arg0, unsigned __int64 arg1\)$/m);
  assert.match(selfFn, /arg0 = \(void \*\)\(\(unsigned __int64 \(\*\)\(unsigned __int64\)\)arg0\)\(arg1\);/);

  const vthunk = runRewrite(`int ZTv0_n24_N7MiddleA4funcEv(unsigned __int64 a1)
{
    unsigned __int64 v1 = *(_QWORD *)(*(_QWORD *)a1 - 24);
    return *(_DWORD *)(a1 + v1 + 8) + 150;
}`);
  assert.match(vthunk, /^int ZTv0_n24_N7MiddleA4funcEv\(_BYTE \*a1\)$/m);
});

/* ── W4-L3 enhancements: before-reassign alias, C++ refs/thunks, deref elimination, safety ── */

test('W4-L3: promotes param copied to reused return register before reassignment (stat/sscanf/fopen)', () => {
  const out = runRewrite(`int check_stat(unsigned __int64 a1)
{
    _QWORD stack_buf[17] = {0};
    unsigned __int64 v1 = a1;

    v1 = stat(v1, stack_buf);
    if ( ((v1 >> 31) & 1) != 0 )
        return -1;
    return (__int64)stack_buf[6] > 0 ? 42 : -2;
}`);
  assert.match(out, /^int check_stat\(char \*a1\)$/m);
  assert.match(out, /unsigned __int64 v1 = \(unsigned __int64\)a1;/);
});

test('W4-L3: store through pointer *(_DWORD *)a2 = val does not count as reassignment and supports operator delete', () => {
  const out = runRewrite(`unsigned __int64 ZZ18test_cpp_smart_ptrvENK3__2clEPi(unsigned __int64 a1, unsigned __int64 a2)
{
    *(_DWORD *)a2 = 0xFFFFFFFF;
    if ( a2 != 0 )
        a1 = operator delete(a2);
    return a1;
}`);
  assert.match(out, /^unsigned __int64 ZZ18test_cpp_smart_ptrvENK3__2clEPi\(unsigned __int64 a1, _DWORD \*a2\)$/m);
  assert.match(out, /\*a2 = 0xFFFFFFFF;/);
});

test('W4-L3: promotes C++ thunks, std::move/forward, and Itanium ref params', () => {
  const thunk = runRewrite(`void non-virtual thunk to DiamondDerived::func(unsigned __int64 a1)
{
    sub_3FF8((_BYTE *)(a1 - 16));
}`);
  assert.match(thunk, /^void non-virtual thunk to DiamondDerived::func\(_BYTE \*a1\)$/m);

  const stdMove = runRewrite(`unsigned __int64 ZSt4moveIRPiEONSt16remove_referenceIT_E4typeEOS3_(unsigned __int64 __t)
{
    return __t;
}`);
  assert.match(stdMove, /^void \*ZSt4moveIRPiEONSt16remove_referenceIT_E4typeEOS3_\(void \*__t\)$/m);
});

test('W4-L3: promotes aligned local step offset (param_asm_simd) and compound 64-bit scaled indexing', () => {
  const simd = runRewrite(`int param_asm_simd(unsigned __int64 a1, unsigned __int64 a2, unsigned __int64 a3)
{
    unsigned __int64 v1 = 0;

    for ( v1 = 0; v1 != 16; v1 += 4 )
        *(_DWORD *)(a3 + v1) = *(_DWORD *)(a1 + v1) + *(_DWORD *)(a2 + v1);
    return 0;
}`);
  assert.match(simd, /^int param_asm_simd\(_BYTE \*a1, _BYTE \*a2, _BYTE \*a3\)$/m);

  const arr2d = runRewrite(`int array_2d_stack(unsigned __int64 a1)
{
    unsigned int v3;
    unsigned __int64 v4;
    unsigned int v1 = 0;
    int v2 = 0;

    while ( v2 <= 9 )
    {
        v4 = v2;
        v3 = *(_DWORD *)(a1 + (((v4 << 2) + v4) << 3) + 4ULL * v2);
        v1 += v3;
        ++v2;
    }
    return v1;
}`);
  assert.match(arr2d, /^int array_2d_stack\(_DWORD \*a1\)$/m);
  assert.match(arr2d, /a1\[\(\(\(v4 << 2\) \+ v4\) << 1\) \+ v2\]/);
});

test('W4-L3: promotes strchr/strstr char* subtraction and mmap MAP_FAILED derefs', () => {
  const strOut = runRewrite(`int find_off(unsigned __int64 a1, unsigned int a2, const char *a3)
{
    unsigned __int64 v1;
    unsigned __int64 v2;

    v1 = (unsigned __int64)strchr(a1, a2 & 0xFF);
    v2 = (unsigned __int64)strstr(a1, a3);
    return (v2 != 0 ? v2 - a1 : ~0) + (v1 != 0 ? v1 - a1 : ~0);
}`);
  assert.match(strOut, /^int find_off\(char \*a1, unsigned int a2, const char \*a3\)$/m);
  assert.match(strOut, /char \*v1;/);
  assert.match(strOut, /char \*v2;/);

  const mmapOut = runRewrite(`int test_mmap(unsigned __int64 sz)
{
    unsigned __int64 v2;

    v2 = mmap(0, sz, 3, 34, 0xFFFFFFFF, 0);
    if ( v2 != -1ULL )
    {
        *(_DWORD *)v2 = 42;
        munmap(v2, sz);
    }
    return 0;
}`);
  assert.match(mmapOut, /_DWORD \*v2;/);
  assert.match(mmapOut, /if \( v2 != \(void \*\)-1 \)/);
  assert.match(mmapOut, /\*v2 = 42;/);
});

test('W4-L3: simplifies same-width derefs on existing int*/const int* and typed stack_buf arrays', () => {
  const constPtr = runRewrite(`int ptr_const_ptr(const int * p)
{
    *(_DWORD *)p = *(_DWORD *)p + 5;
    return *(_DWORD *)p + 5;
}`);
  assert.match(constPtr, /\*\(_DWORD \*\)p = \*p \+ 5;/, 'const LHS cast preserved, RHS simplified');
  assert.match(constPtr, /return \*p \+ 5;/);

  const stackArr = runRewrite(`int scan_u32(int v1)
{
    unsigned int stack_buf[8] = {0};
    return *(_DWORD *)((unsigned __int64)stack_buf + v1 * 4);
}`);
  assert.match(stackArr, /return stack_buf\[v1\];/);
});

test('W4-L3 negative safety: never promotes ptr + ptr, arr[ptr], small-int relational, or mixed-width offset scaling', () => {
  const ptrPlusPtr = runRewrite(`int add_ptrs(unsigned __int64 a1, unsigned __int64 a2)
{
    return *(_BYTE *)(a1 + a2);
}`);
  assert.ok(!/^int add_ptrs\([^,]*\*a1,\s*[^,]*\*a2\)$/m.test(ptrPlusPtr || ''), 'must never produce ptr + ptr');

  const arrSubscript = runRewrite(`int idx_in_arr(int *arr, unsigned __int64 a1)
{
    if ( a1 == 0 )
        return -1;
    return arr[a1] + helper(a1);
}`);
  assert.equal(arrSubscript, null, 'must never promote a1 used as array subscript arr[a1]');

  const smallCmp = runRewrite(`int cmp_small(unsigned __int64 a1)
{
    if ( a1 < 100 )
        return -1;
    return helper(a1);
}`);
  assert.equal(smallCmp, null, 'must never promote param compared against small integer literal');

  const mixedScale = runRewrite(`int mixed_w(unsigned __int64 a1)
{
    return *(_DWORD *)(a1 + 4) + *(_BYTE *)(a1 + 5);
}`);
  assert.match(mixedScale, /^int mixed_w\(_DWORD \*a1\)$/m, 'mixed-width deref promotes cleanly to _DWORD *');
  assert.match(mixedScale, /return a1\[1\] \+ \*\(\(_BYTE \*\)a1 \+ 5\);/, 'different-width byte deref uses ((_BYTE *)a1 + 5) so scaling stays byte-accurate');
});

/* ── W5-L3 enhancements: POSIX/printf-%s, *v2 safety fix, 2-hop alias, sp/stack_buf derefs ── */

test('W5-L3: promotes expanded POSIX/IPC/socket calls and printf %s/%p format args', () => {
  const posixOut = runRewrite(`int init_ipc(unsigned __int64 a1, unsigned __int64 a2, int fd)
{
    if ( setsockopt(fd, 1, 2, a1, 4) < 0 )
        return -1;
    return sigprocmask(0, a2, 0);
}`);
  assert.match(posixOut, /^int init_ipc\(void \*a1, void \*a2, int fd\)$/m);

  const fmtOut = runRewrite(`void log_item(unsigned int a1, unsigned __int64 a2, unsigned __int64 a3)
{
    __printf_chk(1, "id=%d name=%s ptr=%p\\n", a1, a2, a3);
}`);
  assert.match(fmtOut, /^void log_item\(unsigned int a1, char \*a2, void \*a3\)$/m);
});

test('W5-L3: promotes param copied to typed pointer local without flagging *v deref as multiplication', () => {
  const out = runRewrite(`int infinite_loop(unsigned __int64 a1)
{
    unsigned int v1 = a1;
    _DWORD *v2;
    unsigned int v3;
    v2 = (_DWORD *)a1;
    for (v1 = 0; v1 != 0x3E9; ++v1) {
        v3 = *v2;
        if (v3 == 1) {
            return v1;
        }
    }
    *v2 = 1;
    return v1;
}`);
  assert.match(out, /^int infinite_loop\(void \*a1\)$/m);
  assert.match(out, /unsigned int v1 = \(unsigned __int64\)a1;/);
});

test('W5-L3: promotes 2-hop alias before reassignment, braced NULL early return, and indirect global store', () => {
  const forkOut = runRewrite(`int run_exec(char *a1, unsigned __int64 a2)
{
    unsigned __int64 v2 = a2;
    unsigned __int64 v4 = 0;
    v4 = v2;
    v2 = waitpid(1, 0, 0);
    if ( ((v2 >> 31) & 1) != 0 )
        return -1;
    execl(a1, a1, v4, 0);
    return 0;
}`);
  assert.match(forkOut, /^int run_exec\(char \*a1, char \*a2\)$/m);
  assert.match(forkOut, /unsigned __int64 v2 = \(unsigned __int64\)a2;/);

  const nullBraced = runRewrite(`void memop_barrier(unsigned __int64 arg0)
{
    if (arg0 == 0) {
        return -1;
    }
}`);
  assert.match(nullBraced, /^void memop_barrier\(void \*arg0\)$/m);

  const indGlob = runRewrite(`_QWORD *set_cb(unsigned __int64 a1)
{
    _QWORD *v1 = (_QWORD *)&global_140E8;
    *v1 = a1;
    return v1;
}`);
  assert.match(indGlob, /^_QWORD \*set_cb\(void \*a1\)$/m);
  assert.match(indGlob, /\*v1 = \(unsigned __int64\)a1;/);
});

test('W5-L3: promotes stpcpy byte-pointer subtraction, Clang mmap (v + 1 != 0), and shmat', () => {
  const stpcpyOut = runRewrite(`int copy_len(unsigned __int64 a1, const char *v1)
{
    return (unsigned __int64)stpcpy(a1, v1) - a1;
}`);
  assert.match(stpcpyOut, /^int copy_len\(char \*a1, const char \*v1\)$/m);
  assert.match(stpcpyOut, /return stpcpy\(a1, v1\) - a1;/);

  const mmapPlusOne = runRewrite(`int test_mprot(unsigned __int64 sz)
{
    unsigned __int64 v1;
    v1 = mmap(0, sz, 3, 34, 0xFFFFFFFF, 0);
    if ( v1 + 1 != 0 )
        *(_DWORD *)v1 = 42;
    return 0;
}`);
  assert.match(mmapPlusOne, /_DWORD \*v1;/);
  assert.match(mmapPlusOne, /if \( v1 != \(void \*\)-1 \)/);
  assert.match(mmapPlusOne, /\*v1 = 42;/);

  const shmatOut = runRewrite(`int test_shm(int id)
{
    unsigned __int64 v4;
    v4 = shmat(id, 0, 0);
    if ( v4 != -1ULL )
        *(_QWORD *)v4 = 123;
    return 0;
}`);
  assert.match(shmatOut, /_QWORD \*v4;/);
  assert.match(shmatOut, /\*v4 = 123;/);
});

test('W5-L3: promotes sp frame-pointer local, fixes return stack_buf[k] decl bug, and scales stack_buf + K call args', () => {
  const spOut = runRewrite(`int vla_frame(unsigned int a1)
{
    unsigned __int64 v2 = 0;
    unsigned __int64 sp = 0;
    *(_QWORD *)sp = v2;
    v2 = sp;
    *(_DWORD *)(v2 - 8) = a1;
    return *(_DWORD *)(v2 - 8);
}`);
  assert.match(spOut, /_DWORD \*v2 = 0;/);
  assert.match(spOut, /v2 = \(_DWORD \*\)sp;/);
  assert.match(spOut, /v2\[-2\] = a1;/);
  assert.match(spOut, /return v2\[-2\];/);

  const retArrOut = runRewrite(`int loop_ret(unsigned int a1)
{
    unsigned int stack_buf[18] = {0};
    int v1;
    int v2;
    unsigned int v3;
    v3 = *(_DWORD *)((unsigned __int64)stack_buf + 16ULL * v2 + v1 * 4);
    stack_buf[13] = v3;
    return stack_buf[13];
}`);
  assert.match(retArrOut, /v3 = stack_buf\[v2 \* 4ULL \+ v1\];/);

  const pipeBufOut = runRewrite(`int pipe_buf(void)
{
    _BYTE *v5;
    unsigned __int8 stack_buf[60] = {0};
    if ( (int)pipe(stack_buf + 32) < 0 )
        return -1;
    *(_DWORD *)(stack_buf + 40) = 42;
    v5 = stack_buf;
    v5[0] = 0;
    return *(_DWORD *)(stack_buf + 40);
}`);
  assert.match(pipeBufOut, /_DWORD stack_buf\[15\] = \{0\};/);
  assert.match(pipeBufOut, /pipe\(stack_buf \+ 8\)/);
  assert.match(pipeBufOut, /stack_buf\[10\] = 42;/);
  assert.match(pipeBufOut, /v5 = \(_BYTE \*\)stack_buf;/);
});

test('W6-L3: promotes C++ std:: member methods, ZNKSt const methods, operator(), ZdlPv, and unused this', () => {
  const stdGet = runRewrite(`unsigned __int64 std::unique_ptr<int, test_cpp_smart_ptr()::'lambda'(int*)>::get(unsigned __int64 a1)
{
    return sub_2F20(a1);
}`);
  assert.match(stdGet, /std::unique_ptr<int, test_cpp_smart_ptr\(\)::'lambda'\(int\*\)>::get\(void \*a1\)/);

  const znkst = runRewrite(`unsigned __int64 ZNKSt10unique_ptrIiZ18test_cpp_smart_ptrvE3__2E3getEv(unsigned __int64 a1)
{
    return sub_2F20(a1);
}`);
  assert.match(znkst, /ZNKSt10unique_ptrIiZ18test_cpp_smart_ptrvE3__2E3getEv\(void \*a1\)/);

  const delOp = runRewrite(`unsigned __int64 std::default_delete<int>::operator()(std_default_delete_int *this, unsigned __int64 a2)
{
    if ( a2 != 0 )
        return ZdlPv(a2);
    return (unsigned __int64)this;
}`);
  assert.match(delOp, /std::default_delete<int>::operator\(\)\(std_default_delete_int \*this, void \*a2\)/);

  const unusedDtor = runRewrite(`void RTTIDerivedB::~RTTIDerivedB(unsigned int a1)
{
    operator delete();
}`);
  assert.match(unusedDtor, /RTTIDerivedB::~RTTIDerivedB\(void \*a1\)/);

  // Negative: free std:: function must NOT promote arg0 as `this`
  const stdMin = runRewrite(`unsigned __int64 std::min(unsigned __int64 a1, unsigned __int64 a2)
{
    return a1 < a2 ? a1 : a2;
}`);
  assert.equal(stdMin, null);
});

test('W6-L3: promotes O0 stack_buf/global spilled params (sscanf/fopen/stat/global_heap_store) and strchr compound subtraction', () => {
  const scanfOut = runRewrite(`int param_scanf(unsigned __int64 a1)
{
    unsigned int stack_buf[10] = {0};
    unsigned int v1;
    *(_QWORD *)(stack_buf + 2) = a1;
    v1 = sscanf(*(_QWORD *)(stack_buf + 2), "%d,%d", stack_buf + 1, stack_buf);
    return v1;
}`);
  assert.match(scanfOut, /int param_scanf\(const char \*a1\)/);
  assert.match(scanfOut, /\*\(_QWORD \*\)\(stack_buf \+ 2\) = \(unsigned __int64\)a1;/);

  const statOut = runRewrite(`int param_win32_api(unsigned __int64 a1)
{
    unsigned __int8 stack_buf[160] = {0};
    unsigned __int64 v1;
    *(_QWORD *)(stack_buf + 128) = a1;
    v1 = *(_QWORD *)(stack_buf + 128);
    if ( (int)stat(v1, stack_buf) < 0 )
        return -1;
    return 42;
}`);
  assert.match(statOut, /int param_win32_api\((?:void|const char) \*a1\)/);
  assert.match(statOut, /stack_buf\[16\] = \(unsigned __int64\)a1;/);

  const globOut = runRewrite(`int global_heap_store(unsigned __int64 a1)
{
    *(_QWORD *)&global_140F0 = a1;
    if ( *(_QWORD *)&global_140F0 == 0 )
        return -1;
    return *(_DWORD *)*(_QWORD *)&global_140F0;
}`);
  assert.match(globOut, /int global_heap_store\(void \*a1\)/);
  assert.match(globOut, /\*\(_QWORD \*\)&global_140F0 = \(unsigned __int64\)a1;/);

  const strchrOut = runRewrite(`int param_strchr_strstr(unsigned __int64 a1, unsigned int a2, const char *a3)
{
    unsigned __int64 v1;
    unsigned __int64 v2;
    v1 = (unsigned __int64)strchr(a1, (unsigned __int8)a2);
    if ( v1 != 0 )
        v1 -= a1;
    else
        v1 = 0xFFFFFFFFFFFFFFFFULL;
    v2 = (unsigned __int64)strstr(a1, a3);
    if ( v2 != 0 )
        v2 -= a1;
    else
        v2 = 0xFFFFFFFFFFFFFFFFULL;
    return v1 + v2;
}`);
  assert.match(strchrOut, /int param_strchr_strstr\(const char \*a1, unsigned int a2, const char \*a3\)/);
  assert.match(strchrOut, /v1 -= \(unsigned __int64\)a1;/);
  assert.match(strchrOut, /v2 -= \(unsigned __int64\)a1;/);
});

/* ── W7-L3 enhancements: main ABI, C++ void/empty/template this, stringAt fmt, 0xFFFFFFFF guard, void*->T* ── */

test('W7-L3: normalizes unused-arg main to standard ABI and leaves used-arg main untouched', () => {
  const unusedMain = runRewrite(`int main(unsigned int a1)
{
    sub_E0C();
    return 0;
}`);
  assert.match(unusedMain, /^int main\(int argc, const char \*\*argv, const char \*\*envp\)$/m);

  const usedMain = runRewrite(`int main(unsigned int a1)
{
    return a1 + 1;
}`);
  assert.equal(usedMain, null, 'must not alter main when a1 is used in body');
});

test('W7-L3: promotes empty-body C++ methods, (void) C++ destructors/thunks, and C++ template []/& signatures', () => {
  const emptyVirt = runRewrite(`void Base::virtual_func(unsigned int arg0, unsigned int arg1)
{
}`);
  assert.match(emptyVirt, /^void Base::virtual_func\(void \*arg0, unsigned int arg1\)$/m);

  const voidDtor = runRewrite(`void RTTIBase::~RTTIBase(void)
{
    return;
}`);
  assert.match(voidDtor, /^void RTTIBase::~RTTIBase\(void \*this\)$/m);

  const staticMethod = runRewrite(`static int Helper::count(void)
{
    return 1;
}`);
  assert.equal(staticMethod, null, 'must not add this to static C++ method');

  const tmplRecs = toRecs(`unsigned __int64 std::unique_ptr<int [], std::default_delete<int []>>::get_deleter(unsigned __int64 this)
{
    return sub_49EC(this);
}`);
  tmplRecs[0].kind = 'stmt';
  const tmplOut = fromRecs(rewritePointers(tmplRecs));
  assert.match(tmplOut, /std::unique_ptr<int \[\], std::default_delete<int \[\]>>::get_deleter\(void \*this\)/);

  const refRecs = toRecs(`unsigned __int64 std::_Head_base<0ul, int*, false>::_Head_base<int*&>(unsigned __int64 this, unsigned __int64 a2)
{
    unsigned __int64 v1 = this;
    unsigned __int64 v2;
    v2 = *(_QWORD *)(unsigned __int64)sub_4B58(a2);
    *(_QWORD *)v1 = v2;
}`);
  refRecs[0].kind = 'stmt';
  const refOut = fromRecs(rewritePointers(refRecs));
  assert.match(refOut, /_Head_base<int\*&>\((?:_QWORD|void) \*this, void \*a2\)/);
});

test('W7-L3: resolves &global_XXXX printf format via stringAt, promotes 0xFFFFFFFF NULL guard, and retypes uniform void* derefs', () => {
  const fmtRecs = toRecs(`void param_printf(unsigned int a1, unsigned __int64 a2)
{
    __printf_chk(1, &global_3680, a1, a2);
}`);
  const fmtOut = fromRecs(rewritePointers(fmtRecs, {
    stringAt: (addr) => (addr === 0x3680n ? 'Value: %d, Name: %s\n' : null),
  }));
  assert.match(fmtOut, /^void param_printf\(unsigned int a1, char \*a2\)$/m);

  const barrier = runRewrite(`void memop_memory_barrier(unsigned __int64 arg0)
{
    if ( arg0 == 0 )
        return 0xFFFFFFFF;
}`);
  assert.match(barrier, /^void memop_memory_barrier\(void \*arg0\)$/m);

  const voidDeref = runRewrite(`void SimpleClass::setValue(void *this, int v)
{
    *(_DWORD *)this = v;
}`);
  assert.match(voidDeref, /^void SimpleClass::setValue\(_DWORD \*this, int v\)$/m);
  assert.match(voidDeref, /\*this = v;/);

  const mixedVoid = runRewrite(`int mixed_void(void *p)
{
    return *(_DWORD *)p + *(_BYTE *)(p + 4);
}`);
  assert.equal(mixedVoid, null, 'must not retype void* with mixed-width derefs');
});
