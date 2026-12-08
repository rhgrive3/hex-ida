"""Semantics-directed C function generator.

Unlike random fuzzing, every category targets a semantic boundary where
decompilers are known to go wrong: integer width/sign changes, shifts and
rotates at width boundaries, flag-producing comparisons (signed vs unsigned,
carry/overflow), PHI/loop-carried values, memory aliasing and store order,
call ordering with side effects, FP special values, SIMD lanes, atomics,
multiply-high and division-by-constant idioms.

Generated sources aim to provide defined ground truth. Known exceptions
in other arithmetic templates are tracked; a behavioural difference alone
is not enough to infer a decompiler defect on an undefined source input.
Each generated case records its category and seed; the corpus summary
records the generator version.
"""
from __future__ import annotations

import random
from dataclasses import dataclass, field

GEN_VERSION = "cgen/5"

INT_T = ["int8_t", "uint8_t", "int16_t", "uint16_t", "int32_t", "uint32_t", "int64_t", "uint64_t"]
WIDTH = {"int8_t": 8, "uint8_t": 8, "int16_t": 16, "uint16_t": 16, "int32_t": 32, "uint32_t": 32,
         "int64_t": 64, "uint64_t": 64}
UNSIGNED = {t: ("u" + t if not t.startswith("u") else t) for t in INT_T}
PROMOTED_U = {8: "uint32_t", 16: "uint32_t", 32: "uint32_t", 64: "uint64_t"}
SMIN = {8: "(-128)", 16: "(-32768)", 32: "INT32_MIN", 64: "INT64_MIN"}


@dataclass
class Case:
    id: str
    category: str
    source: str
    fname: str
    seed: int
    notes: list = field(default_factory=list)


def is_signed(t):
    return not t.startswith("u")


def boundary_const(rng, t):
    w = WIDTH[t]
    choices = [0, 1, 2, 3, 7, 8, 15, 16, 31, 32, 63, 0x7F, 0x80, 0xFF, 0x7FFF, 0x8000, 0xFFFF,
               0x7FFFFFFF, 0x80000000, 0xFFFFFFFF, 0x55555555, 0xAAAAAAAA, 0x123456789ABCDEF0]
    v = rng.choice(choices) & ((1 << w) - 1)
    if w == 64:
        return f"(({t}){v:#x}ull)"
    return f"(({t}){v:#x}u)"


class ExprGen:
    def __init__(self, rng, params):
        self.rng = rng
        self.params = params  # list of (name, type)

    def leaf(self, t):
        rng = self.rng
        if rng.random() < 0.75 and self.params:
            name, pt = rng.choice(self.params)
            return name if pt == t else f"(({t}){name})"
        return boundary_const(rng, t)

    def expr(self, t, depth):
        rng = self.rng
        if depth <= 0 or rng.random() < 0.2:
            return self.leaf(t)
        w = WIDTH[t]
        ut = PROMOTED_U[w] if w < 32 else UNSIGNED[t]
        op = rng.choice(["add", "sub", "mul", "and", "or", "xor", "shl", "shr", "sar", "div", "rem",
                         "cmp", "sel", "cast", "neg", "not", "rot", "minmax"])
        a = lambda: self.expr(t, depth - 1)  # noqa: E731
        if op in ("add", "sub", "mul"):
            sym = {"add": "+", "sub": "-", "mul": "*"}[op]
            return f"(({t})(({ut}){a()} {sym} ({ut}){a()}))"
        if op in ("and", "or", "xor"):
            sym = {"and": "&", "or": "|", "xor": "^"}[op]
            return f"(({t})({a()} {sym} {a()}))"
        if op == "shl":
            return f"(({t})(({ut}){a()} << ({self.expr('uint32_t', depth - 1)} & {w - 1}u)))"
        if op == "shr":
            return f"(({t})(({UNSIGNED[t]}){a()} >> ({self.expr('uint32_t', depth - 1)} & {w - 1}u)))"
        if op == "sar":
            st = t if is_signed(t) else t[1:]
            return f"(({t})(({st}){a()} >> ({self.expr('uint32_t', depth - 1)} & {w - 1}u)))"
        if op in ("div", "rem"):
            sym = "/" if op == "div" else "%"
            x, y = a(), a()
            if is_signed(t):
                return (f"({{ {t} _x = {x}, _y = {y}; (_y == 0 || (_x == {SMIN[w]} && _y == -1)) ? "
                        f"({t})_x : ({t})(_x {sym} _y); }})")
            return f"({{ {t} _x = {x}, _y = {y}; _y == 0 ? _x : ({t})(_x {sym} _y); }})"
        if op == "cmp":
            ct = rng.choice(INT_T)
            sym = rng.choice(["<", "<=", ">", ">=", "==", "!="])
            return f"(({t})({self.expr(ct, depth - 1)} {sym} {self.expr(ct, depth - 1)}))"
        if op == "sel":
            ct = rng.choice(INT_T)
            sym = rng.choice(["<", ">=", "==", "!="])
            return f"({self.expr(ct, depth - 1)} {sym} {self.expr(ct, depth - 1)} ? {a()} : {a()})"
        if op == "cast":
            st = rng.choice(INT_T)
            return f"(({t}){self.expr(st, depth - 1)})"
        if op == "neg":
            return f"(({t})(({ut})0 - ({ut}){a()}))"
        if op == "not":
            return f"(({t})~{a()})"
        if op == "rot":
            u = UNSIGNED[t]
            s = rng.choice([f"({self.expr('uint32_t', depth - 1)} & {w - 1}u)", str(rng.randint(1, w - 1))])
            return (f"({{ {u} _v = ({u}){a()}; uint32_t _s = {s}; "
                    f"({t})(_s ? (({u})(_v >> _s) | ({u})(_v << (({w}u - _s) & {w - 1}u))) : _v); }})")
        if op == "minmax":
            sym = rng.choice(["<", ">"])
            return f"({{ {t} _p = {a()}, _q = {a()}; _p {sym} _q ? _p : _q; }})"
        raise AssertionError(op)


def _params(rng, n, kinds=INT_T):
    return [(f"a{i}", rng.choice(kinds)) for i in range(n)]


def _sig(ret, name, params):
    return f"{ret} {name}({', '.join(f'{t} {n}' for n, t in params) or 'void'})"


HEADER = "#include <stdint.h>\n#include <stddef.h>\n"


def gen_int_expr(rng, cid):
    ps = _params(rng, rng.randint(1, 4))
    rt = rng.choice(INT_T)
    body = ExprGen(rng, ps).expr(rt, rng.randint(2, 4))
    return HEADER + f"{_sig(rt, cid, ps)} {{\n  return {body};\n}}\n"


def gen_width_ext(rng, cid):
    ps = _params(rng, rng.randint(1, 3))
    rt = rng.choice(INT_T)
    chain = ps[0][0]
    for _ in range(rng.randint(2, 4)):
        chain = f"(({rng.choice(INT_T)}){chain})"
    other = ExprGen(rng, ps).expr(rt, 1)
    op = rng.choice(["+", "^", "|", "-"])
    ut = PROMOTED_U[WIDTH[rt]] if WIDTH[rt] < 32 else UNSIGNED[rt]
    return HEADER + f"{_sig(rt, cid, ps)} {{\n  return ({rt})(({ut})(({rt}){chain}) {op} ({ut}){other});\n}}\n"


def gen_shift(rng, cid):
    t = rng.choice(["uint32_t", "uint64_t", "int32_t", "int64_t", "uint16_t", "int8_t"])
    w = WIDTH[t]
    u = UNSIGNED[t]
    pu = PROMOTED_U[w] if w < 32 else u
    k = rng.choice([0, 1, w // 2, w - 1, rng.randint(1, w - 1)])
    forms = [
        f"(({t})(({pu})x << (s & {w - 1}u)))",
        f"(({t})(({u})x >> (s & {w - 1}u)))",
        f"(({t})(x >> (s & {w - 1}u)))",
        f"(({t})(({u})(({u})x >> (s & {w - 1}u)) | ({u})(({pu})x << (({w}u - (s & {w - 1}u)) & {w - 1}u))))",
        f"(({t})(({pu})x << {k}u))",
        f"(({t})(x >> {k}u))",
        f"(({t})((({u})x >> {k}u) & {(1 << rng.randint(1, max(1, w - k))) - 1:#x}u))",
        f"(({t})((({pu})x << {rng.randint(0, w - 1)}u) >> {rng.randint(0, w - 1)}u))",
        f"(({t})((x << {k}u) >> {k}u))" if not is_signed(t) else f"(({t})((({t})(({pu})x << {k}u)) >> {k}u))",
    ]
    e = rng.choice(forms)
    e2 = rng.choice(forms)
    comb = rng.choice(["+", "^", "|"])
    return HEADER + (f"{t} {cid}({t} x, uint32_t s) {{\n  return ({t})(({u}){e} {comb} ({u}){e2.replace('s &', '(s + 1u) &')});\n}}\n")


def gen_flags(rng, cid):
    t = rng.choice(INT_T[4:])
    ps = [("a", t), ("b", t), ("c", rng.choice(INT_T))]
    g = ExprGen(rng, ps)
    u = UNSIGNED[t]
    conds = [
        "a < b", "a <= b", "a > b", "a >= b", "a == b", "a != b",
        f"({u})a < ({u})b", f"({u})a >= ({u})b",
        f"({u})(({u})a + ({u})b) < ({u})a",  # carry out
        f"((({u})a ^ ({u})b) & (({u})a ^ ({u})(({u})a - ({u})b))) >> ({WIDTH[t] - 1}u)",  # signed overflow of a-b
        "(a & b) == 0", "(a & 1) && b", "a < 0 || b > c", "!(a == b) && (c != 0)",
        f"((({u})a >> 3) & 1u)",
    ]
    lines = []
    lines.append(f"  {t} r = 0;")
    for i in range(rng.randint(2, 4)):
        c = rng.choice(conds)
        lines.append(f"  if ({c}) r = ({t})(({u})r + ({u}){g.expr(t, 1)}); else r = ({t})(({u})r ^ {i + 1}u);")
    lines.append(f"  return r;")
    return HEADER + f"{_sig(t, cid, ps)} {{\n" + "\n".join(lines) + "\n}\n"


def gen_loop(rng, cid):
    t = rng.choice(["uint32_t", "int32_t", "uint64_t", "int64_t"])
    u = UNSIGNED[t]
    kind = rng.choice(["swap", "accum", "early", "nested", "dowhile", "countdown", "rotate3"])
    if kind == "swap":
        body = (f"  {t} x = a, y = b;\n  for (uint32_t i = 0; i < (n & 63u); ++i) {{ {t} t0 = x; x = y; y = ({t})(({u})t0 + 1u); }}\n"
                f"  return ({t})(({u})x - ({u})y);")
    elif kind == "rotate3":
        body = (f"  {t} x = a, y = b, z = ({t})n;\n  for (uint32_t i = 0; i < (n & 31u); ++i) {{ {t} t0 = x; x = y; y = z; z = t0; }}\n"
                f"  return ({t})(({u})x * 3u + ({u})y * 5u + ({u})z);")
    elif kind == "accum":
        body = (f"  {u} s = ({u})a;\n  for (uint32_t i = 0; i < (n & 127u); ++i) s = s * 31u + ({u})b + i;\n"
                f"  return ({t})s;")
    elif kind == "early":
        body = (f"  {u} s = 0;\n  for (uint32_t i = 0; i < 64u; ++i) {{\n    s += ({u})a >> (i & 7u);\n"
                f"    if (s > ({u})b) return ({t})(s + i);\n    if (i == (n & 63u)) break;\n  }}\n  return ({t})(s ^ 0x5au);")
    elif kind == "nested":
        body = (f"  {u} s = 1;\n  for (uint32_t i = 0; i < (n & 7u); ++i)\n    for (uint32_t j = 0; j <= i; ++j)\n"
                f"      s = s * 3u + (({u})a ^ j) - ({u})b;\n  return ({t})s;")
    elif kind == "dowhile":
        body = (f"  {u} x = ({u})a; uint32_t k = 0;\n  do {{ x = (x & 1u) ? x * 3u + 1u : x >> 1; ++k; }} while (x > 1u && k < (n & 255u));\n"
                f"  return ({t})(x + k + ({u})b);")
    else:
        body = (f"  {u} s = ({u})b;\n  uint32_t i = n & 63u;\n  while (i-- > 0) {{ s = (s << 1) | (s >> {WIDTH[t] - 1}u); s ^= ({u})a; }}\n"
                f"  return ({t})s;")
    return HEADER + f"{t} {cid}({t} a, {t} b, uint32_t n) {{\n{body}\n}}\n"


def gen_memory(rng, cid):
    t = rng.choice(INT_T)
    u = UNSIGNED[t]
    w = WIDTH[t] // 8
    kind = rng.choice(["alias", "multi", "struct", "rmw", "copyloop", "narrow", "postinc"])
    if kind == "alias":
        src = (f"{t} {cid}({t} *p, {t} *q, {t} v) {{\n  *p = v;\n  *q = ({t})(({u})v + 1u);\n"
               f"  return ({t})(({u})*p * 2u + ({u})*q);\n}}\n")
    elif kind == "multi":
        src = (f"void {cid}(uint8_t *p, {t} v, uint32_t i) {{\n  i &= 7u;\n  __builtin_memcpy(p + i * {w}, &v, sizeof(v));\n"
               f"  p[i + 1] = (uint8_t)(v >> {min(8, WIDTH[t] - 1)});\n  uint16_t bits;\n  __builtin_memcpy(&bits, p + 2, sizeof(bits));\n  bits ^= (uint16_t)i;\n  __builtin_memcpy(p + 2, &bits, sizeof(bits));\n}}\n")
    elif kind == "struct":
        src = (f"struct S {{ uint8_t a; int16_t b; {t} c; uint32_t d : 5; uint32_t e : 11; int64_t f; }};\n"
               f"int64_t {cid}(struct S *s, {t} x) {{\n  s->c = ({t})(({u})s->c + ({u})x);\n  s->d = (uint32_t)x;\n"
               f"  s->e = s->d + (uint32_t)s->b;\n  s->b = (int16_t)(s->a - 3);\n  return (int64_t)((uint64_t)s->f + (uint64_t)s->e - (uint64_t)s->c);\n}}\n")
    elif kind == "rmw":
        src = (f"{t} {cid}({t} *p, uint32_t n) {{\n  {t} old = p[n & 3u];\n  p[n & 3u] = ({t})(({u})old << 1);\n"
               f"  p[(n + 1u) & 3u] |= old;\n  return old;\n}}\n")
    elif kind == "copyloop":
        src = (f"uint32_t {cid}({t} *d, const {t} *s, uint32_t n) {{\n  uint32_t k = 0;\n"
               f"  for (uint32_t i = 0; i < (n & 15u); ++i) {{ d[i] = ({t})(s[i] ^ ({t})i); k += (uint32_t)d[i]; }}\n  return k;\n}}\n")
    elif kind == "narrow":
        src = (f"int64_t {cid}(const void *p, uint32_t o) {{\n  const uint8_t *b = (const uint8_t *)p + (o & 15u);\n"
               f"  int8_t a; int16_t c; uint16_t d; int32_t e;\n  __builtin_memcpy(&a, b, sizeof(a));\n  __builtin_memcpy(&c, b + 2, sizeof(c));\n  __builtin_memcpy(&d, b + 4, sizeof(d));\n  __builtin_memcpy(&e, b + 8, sizeof(e));\n  return (int64_t)a + (int64_t)c + (int64_t)d + (int64_t)e;\n}}\n")
    else:
        src = (f"{t} *{cid}({t} *p, {t} v, uint32_t n) {{\n  for (uint32_t i = 0; i < (n & 7u); ++i) {{ *p++ = v; v = ({t})(({u})v + 1u); }}\n  return p;\n}}\n")
    return HEADER + src


def gen_calls(rng, cid):
    kind = rng.choice(["order", "cond", "loop", "fp", "ptr", "args8", "mixed"])
    if kind == "order":
        src = ("extern int64_t ext_f(int64_t, int32_t);\nextern void ext_g(int64_t *, uint8_t);\n"
               f"int64_t {cid}(int64_t *p, int32_t a, uint8_t b) {{\n  int64_t x = ext_f(*p, a);\n  ext_g(p, b);\n"
               f"  int64_t y = ext_f((int64_t)((uint64_t)*p + (uint64_t)x), (int32_t)b);\n  *p = (int64_t)((uint64_t)x - (uint64_t)y);\n  return x ^ y;\n}}\n")
    elif kind == "cond":
        src = ("extern int32_t ext_c(int32_t);\nextern uint64_t ext_u(uint64_t, uint64_t);\n"
               f"uint64_t {cid}(int32_t a, uint64_t b) {{\n  if (ext_c(a) > 0 && ext_c((int32_t)((uint32_t)a + 1u)) != 3) return ext_u(b, (uint64_t)a);\n"
               f"  return b + (uint64_t)ext_c((int32_t)(0u - (uint32_t)a));\n}}\n")
    elif kind == "loop":
        src = ("extern int32_t ext_s(int32_t, int32_t);\n"
               f"int32_t {cid}(int32_t a, uint32_t n) {{\n  int32_t r = a;\n  for (uint32_t i = 0; i < (n & 7u); ++i) r = ext_s(r, (int32_t)i);\n  return r;\n}}\n")
    elif kind == "fp":
        src = ("extern double ext_d(double, int32_t);\nextern float ext_fl(float);\n"
               f"double {cid}(double x, float y, int32_t k) {{\n  double r = ext_d(x * 2.0, k);\n  float q = ext_fl(y + 1.0f);\n  return r + (double)q - 0.5;\n}}\n")
    elif kind == "ptr":
        src = ("extern int64_t *ext_p(int64_t);\n"
               f"int64_t {cid}(int64_t a) {{\n  int64_t *p = ext_p(a);\n  p[1] = a;\n  return (int64_t)((uint64_t)p[0] + (uint64_t)p[1]);\n}}\n")
    elif kind == "args8":
        src = ("extern uint64_t ext_8(uint64_t, uint32_t, int16_t, uint8_t, int64_t, uint64_t, int32_t, uint64_t);\n"
               f"uint64_t {cid}(uint64_t a, uint32_t b, int16_t c) {{\n  return ext_8(a, b + 1u, (int16_t)(c ^ 3), (uint8_t)a, (int64_t)c, a >> 3, (int32_t)b, 7u) + 1u;\n}}\n")
    else:
        src = ("extern int32_t ext_m(double, int64_t, float, uint8_t);\n"
               f"int32_t {cid}(double d, int64_t x, float f, uint8_t c) {{\n  return (int32_t)((uint32_t)ext_m(d - 1.0, (int64_t)((uint64_t)x * 3u), f, (uint8_t)(c + 1u)) * 2u);\n}}\n")
    return HEADER + src


FP_CONSTS = ["0.5", "-0.0", "1.0", "3.0", "1e300", "0x1p-1022", "2147483648.0", "-1.5", "0.1", "4294967296.0"]


def gen_fp(rng, cid):
    t = rng.choice(["double", "float"])
    sfx = "f" if t == "float" else ""
    kind = rng.choice(["arith", "cmp", "conv_to_int", "conv_from_int", "negzero", "minmax", "mixed_width",
                       "select_nan", "uconv"])
    c = rng.choice(FP_CONSTS) + sfx
    if kind == "arith":
        src = f"{t} {cid}({t} a, {t} b) {{\n  return (a * b + {c}) / (b - a) - a;\n}}\n"
    elif kind == "cmp":
        op = rng.choice(["<", "<=", ">", ">=", "==", "!="])
        src = (f"int32_t {cid}({t} a, {t} b) {{\n  int32_t r = 0;\n  if (a {op} b) r |= 1;\n  if (!(a < b)) r |= 2;\n"
               f"  if (a != a) r |= 4;\n  if (a >= {c}) r |= 8;\n  return r;\n}}\n")
    elif kind == "conv_to_int":
        it = rng.choice(["int32_t", "uint32_t", "int64_t", "uint64_t", "int16_t"])
        lim = {"int32_t": "2147483647.0", "uint32_t": "4294967295.0", "int64_t": "9.2e18",
               "uint64_t": "1.8e19", "int16_t": "32767.0"}[it]
        low = "0.0" if it.startswith("u") else ("-" + lim if it != "int64_t" else "-9.2e18")
        src = (f"{it} {cid}({t} a) {{\n  if (!(a > {low} && a < {lim})) return 7;\n  return ({it})a;\n}}\n")
    elif kind == "conv_from_int":
        it = rng.choice(["int32_t", "uint32_t", "int64_t", "uint64_t", "int8_t"])
        src = f"{t} {cid}({it} a, {t} b) {{\n  return ({t})a * b + ({t})(a >> 3);\n}}\n"
    elif kind == "negzero":
        src = f"{t} {cid}({t} a, {t} b) {{\n  return -(a - b) * {c};\n}}\n"
    elif kind == "minmax":
        src = f"{t} {cid}({t} a, {t} b) {{\n  {t} m = a < b ? a : b;\n  {t} n = a > b ? a : b;\n  return m - n * {c};\n}}\n"
    elif kind == "mixed_width":
        src = f"double {cid}(float a, double b, float c) {{\n  return (double)(a * c) + b * (double)a - (double)(float)b;\n}}\n"
    elif kind == "uconv":
        src = (f"uint64_t {cid}({t} a, uint32_t n) {{\n  uint64_t r = 0;\n  if (a >= 0 && a < 1e18) r = (uint64_t)a;\n"
               f"  return r + (uint64_t)({t})(n & 0xffffu);\n}}\n")
    else:
        src = f"{t} {cid}({t} a, {t} b) {{\n  return (a == a) ? (a + b) : b * {c};\n}}\n"
    return HEADER + src


def gen_simd(rng, cid):
    kind = rng.choice(["addmul", "lane", "bsl", "sat", "shift", "reduce", "cmp", "fp"])
    pre = HEADER + "#include <arm_neon.h>\n"
    if kind == "addmul":
        src = f"uint32x4_t {cid}(uint32x4_t a, uint32x4_t b) {{\n  return vmlaq_u32(vaddq_u32(a, b), a, b);\n}}\n"
    elif kind == "lane":
        k = rng.randint(0, 3)
        src = f"int64_t {cid}(int32x4_t a, int32x4_t b) {{\n  return (int64_t)vgetq_lane_s32(a, {k}) - (int64_t)vgetq_lane_s32(b, {(k + 1) % 4});\n}}\n"
    elif kind == "bsl":
        src = f"uint8x16_t {cid}(uint8x16_t m, uint8x16_t a, uint8x16_t b) {{\n  return vbslq_u8(m, a, b);\n}}\n"
    elif kind == "sat":
        src = f"int16x8_t {cid}(int16x8_t a, int16x8_t b) {{\n  return vqsubq_s16(vqaddq_s16(a, b), b);\n}}\n"
    elif kind == "shift":
        n = rng.randint(1, 31)
        src = f"uint32x4_t {cid}(uint32x4_t a) {{\n  return vorrq_u32(vshlq_n_u32(a, {n}), vshrq_n_u32(a, {32 - n}));\n}}\n"
    elif kind == "reduce":
        src = f"uint32_t {cid}(uint32x4_t a, uint32x4_t b) {{\n  return vaddvq_u32(veorq_u32(a, b));\n}}\n"
    elif kind == "cmp":
        src = f"uint32x4_t {cid}(int32x4_t a, int32x4_t b) {{\n  return vandq_u32(vcgtq_s32(a, b), vreinterpretq_u32_s32(a));\n}}\n"
    else:
        src = f"float32x4_t {cid}(float32x4_t a, float32x4_t b) {{\n  return vmulq_f32(vsubq_f32(a, b), vdupq_n_f32(0.5f));\n}}\n"
    return pre + src


def gen_atomic(rng, cid):
    order = rng.choice(["__ATOMIC_RELAXED", "__ATOMIC_ACQUIRE", "__ATOMIC_RELEASE", "__ATOMIC_SEQ_CST",
                        "__ATOMIC_ACQ_REL"])
    lorder = order if order in ("__ATOMIC_RELAXED", "__ATOMIC_ACQUIRE", "__ATOMIC_SEQ_CST") else "__ATOMIC_ACQUIRE"
    sorder = order if order in ("__ATOMIC_RELAXED", "__ATOMIC_RELEASE", "__ATOMIC_SEQ_CST") else "__ATOMIC_RELEASE"
    t = rng.choice(["uint32_t", "uint64_t"])
    kind = rng.choice(["fetch_add", "load_store", "cas", "xchg", "fetch_or"])
    if kind == "fetch_add":
        src = f"{t} {cid}({t} *p, {t} v) {{\n  return __atomic_fetch_add(p, v, {order}) + v;\n}}\n"
    elif kind == "fetch_or":
        src = f"{t} {cid}({t} *p, {t} v) {{\n  return __atomic_fetch_or(p, v, {order}) ^ __atomic_load_n(p, {lorder});\n}}\n"
    elif kind == "load_store":
        src = f"{t} {cid}({t} *p, {t} *q) {{\n  {t} x = __atomic_load_n(p, {lorder});\n  __atomic_store_n(q, x + 1, {sorder});\n  return x;\n}}\n"
    elif kind == "xchg":
        src = f"{t} {cid}({t} *p, {t} v) {{\n  return __atomic_exchange_n(p, v, {order});\n}}\n"
    else:
        src = (f"int32_t {cid}({t} *p, {t} e, {t} d) {{\n  {t} exp = e;\n  int32_t ok = __atomic_compare_exchange_n(p, &exp, d, 0, "
               f"__ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);\n  return ok * 2 + (int32_t)(exp & 1);\n}}\n")
    return HEADER + src


def gen_bitfield(rng, cid):
    t = rng.choice(["uint32_t", "uint64_t", "int32_t", "int64_t"])
    w = WIDTH[t]
    lsb = rng.randint(0, w - 2)
    width = rng.randint(1, w - lsb)
    mask = (1 << width) - 1
    u = UNSIGNED[t]
    forms = [
        f"(({u})a >> {lsb}u) & {mask:#x}u",
        f"({t})(({t})(({u})a << {w - lsb - width}u) >> {w - width}u)",
        f"(({u})a & ~(({u}){mask:#x}u << {lsb}u)) | ((({u})b & {mask:#x}u) << {lsb}u)",
        f"(({u})a & {(mask << lsb) & ((1 << w) - 1):#x}u) >> {lsb}u",
        f"({u})(uint8_t)a | (({u})(uint16_t)b << 8u)",
    ]
    e = rng.choice(forms)
    return HEADER + f"{t} {cid}({t} a, {t} b) {{\n  return ({t})({e});\n}}\n"


def gen_mulhi(rng, cid):
    kind = rng.choice(["umulh", "smulh", "divconst", "remconst", "mulwide", "sdivconst"])
    d = rng.choice([3, 5, 7, 10, 13, 25, 100, 641, 1000000007, 0x7FFFFFFF])
    if kind == "umulh":
        src = f"uint64_t {cid}(uint64_t a, uint64_t b) {{\n  return (uint64_t)(((unsigned __int128)a * b) >> 64);\n}}\n"
    elif kind == "smulh":
        src = f"int64_t {cid}(int64_t a, int64_t b) {{\n  return (int64_t)(((__int128)a * b) >> 64) ^ a;\n}}\n"
    elif kind == "divconst":
        t = rng.choice(["uint32_t", "uint64_t"])
        src = f"{t} {cid}({t} a) {{\n  return a / {d}u + a % 7u;\n}}\n"
    elif kind == "sdivconst":
        t = rng.choice(["int32_t", "int64_t"])
        src = f"{t} {cid}({t} a) {{\n  return a / {d} - a % 9;\n}}\n"
    elif kind == "remconst":
        src = f"int32_t {cid}(int32_t a, uint32_t b) {{\n  return (int32_t)((uint32_t)(a % {d}) + (b % {d}u));\n}}\n"
    else:
        src = f"int64_t {cid}(int32_t a, int32_t b, uint32_t c) {{\n  return (int64_t)((uint64_t)((int64_t)a * b) + (uint64_t)c * c);\n}}\n"
    return HEADER + src


def gen_switch(rng, cid):
    n = rng.choice([4, 6, 9, 17])
    labels = sorted({i * rng.choice([1, 1, 3]) for i in range(n)})
    # Widen before arithmetic, then explicitly interpret the low 32 bits.
    cases = "\n".join(f"  case {v}: bits = (uint32_t)((int64_t)x * {i + 2} + {i}); break;"
                      for i, v in enumerate(labels))
    return HEADER + f"""int32_t {cid}(uint32_t s, int32_t x) {{
  uint32_t bits;
  switch (s) {{
{cases}
  default: bits = (uint32_t)(-(int64_t)x); break;
  }}
  return (int32_t)((int64_t)bits - (bits > INT32_MAX ? (INT64_C(1) << 32) : 0));
}}
"""


def gen_effects(rng, cid):
    """Multiple side effects whose relative order is observable."""
    kind = rng.choice(["store_call_store", "load_after_call", "two_ptr_order", "ret_struct_ptr"])
    if kind == "store_call_store":
        src = ("extern void ext_v(int32_t);\n"
               f"void {cid}(int32_t *p, int32_t a) {{\n  p[0] = a;\n  ext_v((int32_t)((uint32_t)p[0] + 1u));\n  p[0] = (int32_t)((uint32_t)a * 2u);\n  p[1] = (int32_t)((uint32_t)p[0] - 1u);\n}}\n")
    elif kind == "load_after_call":
        src = ("extern void ext_w(int64_t *);\n"
               f"int64_t {cid}(int64_t *p) {{\n  int64_t before = *p;\n  ext_w(p);\n  return (int64_t)((uint64_t)*p - (uint64_t)before);\n}}\n")
    elif kind == "two_ptr_order":
        src = (f"int32_t {cid}(int32_t *p, int32_t *q, int32_t v) {{\n  int32_t t = *q;\n  *p = v;\n  *q = (int32_t)((uint32_t)t + (uint32_t)*p);\n  return (int32_t)((uint32_t)*p + (uint32_t)*q);\n}}\n")
    else:
        src = (f"struct P {{ int64_t a, b; }};\n"
               f"void {cid}(struct P *o, int64_t x, int64_t y) {{\n  o->a = (int64_t)((uint64_t)x + (uint64_t)y);\n  o->b = (int64_t)((uint64_t)x - (uint64_t)y);\n  if (x > y) o->a ^= o->b;\n}}\n")
    return HEADER + src


CATEGORIES = {
    "int-expr": gen_int_expr, "width-ext": gen_width_ext, "shift-rotate": gen_shift, "flags-branch": gen_flags,
    "loop-phi": gen_loop, "memory-alias": gen_memory, "calls-abi": gen_calls, "fp": gen_fp, "simd": gen_simd,
    "atomic": gen_atomic, "bitfield": gen_bitfield, "mulhi-divconst": gen_mulhi, "switch": gen_switch,
    "effects-order": gen_effects,
}


def generate(per_category: int, seed: int, categories=None):
    out = []
    for cat in (categories or CATEGORIES):
        for k in range(per_category):
            s = (seed * 1_000_003 + hash_str(cat) * 7919 + k) & 0xFFFFFFFF
            rng = random.Random(s)
            cid = f"f_{cat.replace('-', '_')}_{k}"
            out.append(Case(cid, cat, CATEGORIES[cat](rng, cid), cid, s))
    return out


def hash_str(s):
    h = 2166136261
    for ch in s.encode():
        h = ((h ^ ch) * 16777619) & 0xFFFFFFFF
    return h
