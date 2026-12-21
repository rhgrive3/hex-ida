"""Offline supplemental replay for PR #9993 A36–A38, from the R60 checkout.

    python3 -I docs/audit/repro-pr-9993-a36-a38.py

Linux, Python 3.9+, UTF-8/LF checkout. Put g++ (C++20/GNU ld), gcc and clang
(C11) on PATH. No compiler or syntax check is silently skipped.
Uses temporary files only; no Git history, network, runtime inputs or CI needed.
Runs native display fixtures. C text is only passed to -fsyntax-only, never run.

* A36 direct 197 and PRE+POST 411: distinguish rejected spacing from literal
  and comment bytes. The observed entry status -2 is a translation of an
  unsupported input, not evidence of allocation failure. Check every output
  line and its separate comment rather than just looking for a substring.
  PRE+POST option masks: default (0), tidy+align (544), reexecutable (1).
* A37/A38 direct 117, A44 control 17; then the 604, 1260, 220 shared and
  independent 1497 phrase matrices. Expected texts are written below, not
  sampled from formatter output. Recheck syntax before AND after. Suites
  overlap: their sizes are not a count of distinct programs or a proof.
  Twelve altered or truncated responses must be rejected by the checker.
* Only the tested snapshot is replayed. The ledger's old-source counts
  (e.g. 596/604, 55/220), historical builds, and release/CI evidence cannot
  be recovered from these fixtures alone. R59 lacks the A36 replay.
  Do not conflate baselines: shared 55/220 was observed on the pre-fix
  formatter (blob 74b19eb93645), not the isolated A38 change (e46e8d46f0d2,
  56/220). Those figures require separate sources, not this R60 replay.
  The 49-file C++ dependency digest pins the tested local sources/headers,
  not system headers, compiler binaries or other files in the tree.
"""
from collections import Counter
from hashlib import sha1, sha256
import json
from pathlib import Path
from shutil import which
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
DOC = Path("docs/audit")
CPP = Path("cpp/src/decompiler")
SOURCE = CPP / "ida_passes_wasm.cpp"
FIXTURE = DOC / "repro-pr-9993-a36-a38.cpp"
FLAGS = ["g++", "-std=c++20", "-Icpp/include", "-Icpp/src", "-Icpp/src/decompiler"]
SEP = "\x1e"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def blob(path):
    raw = (ROOT / path).read_bytes()
    return sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()


def inputs():
    missing = [name for name in ("g++", "gcc", "clang") if not which(name)]
    require(not missing, "missing compiler(s) on PATH: " + ", ".join(missing))
    rows = json.loads((ROOT / DOC / "pr-9993-semantic-ledger.json").read_bytes())["rows"]
    selected = [r for r in rows if r["path"] == str(SOURCE)]
    require(sorted(r["batch"] for r in selected) == [7, 8, 9], "expected A36/A37/A38")
    for row in selected:
        key = "round60Evidence" if row["batch"] == 7 else "round59Evidence"
        require(key in row, f"missing {key} for batch {row['batch']}; use the R60 ledger and fixtures")
        evidence = row[key]
        replay = DOC / ("repro-pr-9993-a36.cpp" if row["batch"] == 7 else "repro-pr-9993-a37-a38.cpp")
        require(blob(SOURCE) == evidence["testedBlob"] == "40725181097d95347452355fc8739640b8eb144e",
                "not the recorded formatter; use the R60 source")
        require(str(replay) == evidence["replay"] and blob(replay) == evidence["replayBlob"],
                f"replay blob mismatch: {replay}")
    require(blob(DOC / "repro-pr-9993-a44.cpp") == "ca22b2cda28811bdbc0c52644a26b80fff218bb2",
            "not the recorded layout replay")
    # PR #9993: replacing the companion or editing hex_ida_style.hpp leaves
    # the formatter blob unchanged. Reject both before reporting an R60 replay.
    require(blob(FIXTURE) == "93258304cc603c076183013285cb9ebcda79780f", f"unexpected companion: {FIXTURE}")
    sources = [FIXTURE, "cpp/src/analysis/type_arena.cpp", *(CPP / p.name for p in sorted((ROOT / CPP).glob("ida_*.cpp")))]
    files = sources.copy()
    files.extend(DOC / f"repro-pr-9993-{name}.cpp" for name in ("a36", "a37-a38", "a44"))
    dep = subprocess.check_output([*FLAGS, "-MM", "-MT", "probe", *files], cwd=ROOT).decode()
    linked = sorted({(ROOT / p).resolve().relative_to(ROOT) for p in dep.split() if p.startswith("cpp/")})
    record = b"".join(str(p).encode() + b"\0" + sha256((ROOT / p).read_bytes()).digest() for p in linked)
    print("formatter", blob(SOURCE))
    digest = sha256(record).hexdigest()
    print("C++ source/header SHA256", len(linked), digest)
    require(digest == "ccf62c16b7965f387259241d14669878313cecbcdd8d53d4ce34703aa5c6522c",
            "C++ sources/headers differ from R60; check the checkout and g++ dependency list")
    for program in ("g++", "gcc", "clang"):
        print(subprocess.check_output([program, "--version"]).splitlines()[0].decode())
    return sources


def entry(add):
    # Syntax rejected: no PRE+POST output. Otherwise preserve exactly five records.
    for option in "012":
        def accepted(group, code, comment=""):
            line = code + (" " + comment if comment else "")
            body = f"int Example(int x)\t\n{{\t\n{code}\t{comment}\nreturn x;\t\n}}\t\n"
            add(group, option, line, body)

        for w in "\u00a0\u1680" + "".join(map(chr, range(0x2000, 0x200b))) + "\u2028\u2029\u202f\u205f\u3000\ufeff":
            add("code", option, "x" + w + "= x + 1;", "-2")
            add("code", option, 'print(' + w + '"label");', "-2")
            accepted("string", f'print("left{w}right");')
            accepted("wide", f"report(L'{w}');")
            accepted("inline", f"report(x /* a{w}b */);")
            accepted("tail", "report(x);", f"// a{w}b")
            accepted("escaped", f'print("a\\"//{w}b");')
        accepted("control", 'print("黒色の猫");')
        accepted("control", "report(x);", "// part one")
        accepted("control", "report(x /* r */);")
        accepted("control", 'print("a \\"b\\"");')


def assigned(add):
    for t in ['s', 'S']:
        for q in ['"x"', '"x y"', '"x.y"', '"x// y"', '"x /* y */"', '"x \\" y"', '"x \\\\ y"',
                '"x \\\\\\" y"', '" x " " y "', '""', '"see x, y"', '"x 文字 y"']:
            for pre, feed in [('x', 'fresh'), ('x+y', 'fresh+other'), ('xy', 'xy'), ('y + x2', 'other + x2'),
                    ('obj.x', 'obj.x' if t == 's' else 'obj.fresh'), ('node->y',
                    'node->y' if t == 's' else 'node->other')]:
                add('37.4 quoted', t, f'show({q}, {pre});', f'show({q}, {feed});')
        for q in ["'x'", "'y'", "'\\''", "'\\\\'", "'/'", "'*'"]:
            add('37.4 chars', t, f'x = {q} + y;', f'fresh = {q} + other;')
        for text in ['x', 'x + y', '""" x', 'y:// x', 'x /* y', '\\ x', 'x (y) && z']:
            for first in [True, False]:
                code = 'x += y;' if first else 'y -= x;'
                want = 'fresh += other;' if first else 'other -= fresh;'
                add('37.4 line', t, code + ' // ' + text, want + ' // ' + text)
                add('37.4 multiline', t, code + ' // ' + text + '\nx = y;',
                        want + ' // ' + text + '\nfresh = other;')
                add('37.4 block', t, '/* ' + text + ' */ ' + code, '/* ' + text + ' */ ' + want)
                add('37.4 block', t, 'x /* ' + text + ' */ += y;', 'fresh /* ' + text + ' */ += other;')
        for line in ['// x y', '/* x y */', 'show("x, y");', 'show("x \\" y");', 'show("%c", \'x\');',
                'show("/* x */");', 'show("x"); /* y */', 'xy += x0;']:
            add('37.4 unchanged', t, line)
        add('37.4 ordinary', t, 'x = y + x2 + x_y + xy + 0xff;', 'fresh = other + x2 + x_y + xy + 0xff;')
        add('37.4 spliced', t, 'x = y; // x\\\n y;\n y = x;', 'fresh = other; // x\\\n y;\n other = fresh;')
    for a in ['x', 'y', 'z', 'u']:
        for b in ['p', 'q']:
            for form in ['(*{})', '( *{} )', '(( *{} ))', '(((*{})))']:
                add('37.1 join', 'p', a + '/' + form.format(b),
                        a + ('/( *' + b + ' )' if ' ' in form else '/(*' + b + ')'), 'expr')
            for sep in [' / ', ' /', '/ ', '  /  ']:
                add('38.1 spaced', 'p', a + sep + '(*' + b + ')', None, 'expr')
        for b in ['x', 'y', 'z', '1']:
            for sign in ['+', '-']:
                add('37.1 unary', 'p', a + sign + '(' + sign + b + ')', None, 'expr')
    for op, inv in [('>', '<='), ('<', '>='), ('>=', '<'), ('<=', '>'), ('==', '!='), ('!=', '==')]:
        for a, b in [('x', 'y'), ('x << 1', 'z'), ('u >> 1', 'x'), ('node->x', 'y'), ('arr[y]', 'z'), ('x',
                '0xFee2'), ('x', '0x1E+3'.replace('+', ' + ')), ('x + 2', 'z'), ('x', "'>'"), ('x', "'<'"),
                ('x', "'\\''"), ('x', "'\\\\'"), ('x', "'|'"), ('x', "','"), ('x', 'fn("a > b")'), ('x',
                'fn("x, y")'), ('x', 'fn("2.7")'), ('x', 'fn("a \\" < b")')]:
            code = f'!({a} {op} {b})'
            add('37.2 integer', 'n', code, f'{a} {inv} {b}', 'expr')
            add('38.2 float var', 'f', code, None, 'expr')
        for ext in ['x {op} y & z', 'x {op} y | z', 'x {op} y ^ z', 'x {op} y, z', 'x {op} y ? z : u',
                'x {op} y && z', 'x {op} y || z', 'x = y {op} z', 'x >>= y {op} z', 'x <<= y {op} z',
                'x += y {op} z', 'x -= y {op} z', 'x *= y {op} z', 'x /= y {op} z', 'x %= y {op} z',
                'x &= y {op} z', 'x |= y {op} z', 'x ^= y {op} z', 'x & y {op} z', 'x | y {op} z',
                'x ^ y {op} z', 'x {op} y == z', '(x + y) & z {op} 1', 'arr[y] & x {op} z', "'a' & x {op} z"]:
            expr = ext.format(op=op)
            add('37.3 lower', 'n', '!(' + expr + ')', None, 'expr')
        for lit in ['1e-3', '2E4', '.25', '5.', '4.2', '1.0f', '0x1p2', '0X2P-1', '0x1.fp3', '(double)y',
                '(float)x', '1.e-2', '0x1.2p+1']:
            for side in [True, False]:
                e = f'!(x {op} {lit})' if side else f'!({lit} {op} x)'
                add('38.2 float', 'n', e, None, 'expr')
        for suffix in [' && z', ' || z', ' & z', ' ^ z', ' , z', ' ? y : z']:
            for arg in ["')'", 'fn(")")', 'fn("a ) b")', 'fn("\\")")', 'fn("a ( b")']:
                add('37+38 nested quoted', 'n', f'!(x {op} {arg}{suffix})', None, 'expr')
        for delim in ['/* !(x < y) */', '/* x ) */', '/* || */']:
            add('37+38 inner comment', 'n', f'!(x {op} y {delim} && z)', None, 'expr')
        for q in ['"!(x == y)"', '"x (y) and (z)"', '"((x))"', '"x / (*p)"', '"x \\" (z)"', '"(x) // y"',
                '"x = !(x > y);"']:
            for task in ['p', 'n']:
                add('37+38 literal context', task, f'show({q});')
        for q in ['/* !(x == y) */', '// !(x == y)', '/* x = (y); */', '// (x) and (z)']:
            for task in ['p', 'n']:
                add('37+38 comment context', task, f'x += y; {q}')
    for code, want in [('!(p == &x)', 'p != &x'), ('!(p != &x)', 'p == &x'), ('!(a1.b & x)', '!(a1.b & x)')]:
        add('37.2 unary address', 'n', code, want, 'expr')
    for task in ['c', 'r']:
        for var in ['x', 'y', 'z', 'v1']:
            for operator in ['&&', '||']:
                for arg in ['z', '!y', '(x > 0)', '(x || y)', '(x && z)', '*p', '(int)f', '(z + 1)',
                        'fn("a")']:
                    for sep in ['', ' ']:
                        expr = f'{var}{sep}{operator}{sep}{arg}'
                        add('38.9 logical', task, f'{var} = {expr};')
            for op in ['+', '-', '*', '&', '|', '^', '<<', '>>']:
                for arg in ['z', '2', '(y + 1)']:
                    add('38.9 arithmetic', task, f'{var} = {var} {op} {arg};', f'{var} {op}= {arg};')
            for op in ['==', '!=', '<=', '>=', '<', '>']:
                add('38.9 compare', task, f'{var} = {var} {op} z;')
            for op in ['+', '-']:
                add('38.9 increment', task, f'{var} = {var} {op} 1;', f'{op}{op}{var};')
                add('38.9 increment', task, f'{var} = (int)({var} {op} 1);', f'{op}{op}{var};')
            for exp in [f'{var} && y', f'{var} || y']:
                add('38.9 logical', task, f'{var} = (int)({exp});', None if '&&' in exp else f'{var} = {exp};')
        for prefix in ['x = ', 'v1 = ', 'return ', 'case 1: return ', 'default: return ']:
            kind = 'case' if ':' in prefix else 'stmt'
            for value in ['y + f', 'f + y', 'missing + 1', 'y + missing', 'missing + y', '(float)y + z',
                    '(double)y + z', '(int)y + f', '(int)y + missing', '(int) y + f', '(int) f + f',
                    '(int) f + missing', '(int)f + (float)z', '(int)f + (double)y', 'y + (float)f',
                    '(int)f + missing + z', '(int)f + (int)y + missing', 'y + fn("text")', 'y + arr[1]',
                    '(int)f + fn("z")', 'y + (int)(f + 1)', '(int *)p != p', '(int)f + (float)y', 'y + *p']:
                add('38.5-8 keep cast', task, prefix + '(int)(' + value + ');', None, kind)
            for value in ['y + z', 'y << 2', '(int)f + y', '(int) f + z', '(int)missing + z', '(int) y + z',
                    '(int) f + (int) missing', 'u >> 2', '2 + y', '(int)f + (int)y + z', 'y + 2',
                    'sizeof z + y', '(int) f + (int) f']:
                add('38.5-8 arithmetic', task, prefix + '(int)(' + value + ');', prefix + value + ';', kind)
        for src, want in [('x = (int)(x + 1);', '++x;'), ('v1 = (int)(v1 + 1);', '++v1;'), ('v1 = v1 - 1;',
                '--v1;'), ('v1 = 4 + v1;', 'v1 += 4;'), ('return (int)(0xFFFFFFFFU);', 'return -1;'),
                ('case 1: return (int)(v1);', 'case 1: return v1;'), ('return (int)(y);', 'return y;'),
                ('x = x + (int)f;', 'x += (int)f;'), ('x = x & (y + z);', 'x &= (y + z);')]:
            add('38.control', task, src, want, 'case' if ':' in src else 'stmt')
    for code, want in [('if (((x) + (y)) == (1)) return (z);', 'if ((x + y) == 1) return z;'), ('x-(-1);',
            'x-(-1);'), ('(int)(-1);', '(int)(-1);')]:
        add('37.control', 'p', code, want)
    add('37.control', 'n', 'if (!(x >= y)) return 0;', 'if (x < y) return 0;')
    add('37.control', 'n', 'if (!(x >= 1.5)) return 0;')


def independent(add):
    for t in ('s', 'S'):
        for txt in ('"a /* b */"', '"a \\" b"', '"a \\\\ b"', "'a'", "'\\''", '"// (a)"', '"b" "a"',
                '"a含む b"'):
            add('A37 literals', t, f'emit({txt}, a, b);', f'emit({txt}, alpha, beta);')
        for nl in ('\n', '\r', '\r\n'):
            for cm in ('// a', '// b ' + chr(92) + nl + ' a',
                    '// !((a))' + chr(92) + nl + ' b' + chr(92) + nl + ' a'):
                add('A37 line continuation', t, 'a += b; ' + cm + nl + 'b += a;',
                        'alpha += beta; ' + cm + nl + 'beta += alpha;')
        for sep in ('', ' ', '\t', ' /* a b */ ', '/**/', ' // a\n ', '/* a */ /* b */\n'):
            for record, member in [('obj.', 'a'), ('ptr->', 'b')]:
                left = record + sep + member
                target = record + sep + ({'a': 'alpha', 'b': 'beta'}[member] if t == 'S' else member)
                add('A37 members', t, left + ' = a + b;', target + ' = alpha + beta;')
        for cm in ['/* a */', '/* a // b */', '/* a " b */', '/* a ) ( */']:
            add('A37 comments', t, f'a = {cm} b;', f'alpha = {cm} beta;')
        add('A37 identifiers', t, 'aa = b1 + _a + a + b + a2 + bb;', 'aa = b1 + _a + alpha + beta + a2 + bb;')
    for prefix in ('a', 'b', 'c'):
        for gap in ('', ' ', '\t'):
            for suffix in ('*r', '-b', '+c'):
                sep = {'*': '/', '-': '-', '+': '+'}[suffix[0]]
                add('A37/A38 token boundary', 'p', prefix + gap + sep + gap + '(' + suffix + ')', kind='expr')
    for value in ('a', 'a+b', 'fn("b")', 'a/*note*/+b', '1', 'a ? b : c'):
        add('A37 return boundary', 'p', f'return({value});')
        add('A37 ordinary grouping', 'p', f'return ({value});', f'return {value};')
    for sep in ('/*a*/', ' /*note*/ ', ' // explanation\n ', ' // comment\\\nmore\n '):
        for stmt in (f'num{sep}(a);', f'(*r){sep}++;', f'if{sep}(a) b++;', f'(*ptr){sep}.a++;'):
            add('A37 adjacent comments', 'p', stmt)
    for nl in ('\n', '\r\n', '\r'):
        for text in ('// comment', '// b a ) text', '// b' + chr(92) + nl + ' c'):
            for prefix in ('a = ', 'return '):
                for task in ('p', 't', 'T'):
                    add('A37/A38 newline', task, prefix + '(b ' + text + nl + ');')
            add('A37/A38 newline', 'p', 'num((b ' + text + nl + '));')
            add('A37/A38 newline', 'p', 'if (((a ' + text + nl + '))) return (b);',
                    'if (((a ' + text + nl + '))) return b;')
    for q in ['")"', '"("', '"((a))"', '"\\" ) b ("', '"!(a < b)"', '"// !()"', '"comma , (b)"']:
        for task in ('p', 'n'):
            add('A37 opaque text', task, 'emit(' + q + ', a, b);')
        add('A37 ordinary grouping', 'p', f'return (fn({q}));', f'return fn({q});')
    for s, w in [('a/(((*r)))', 'a/(*r)'), ('num(((a+b)))', 'num(a+b)'), ('((a+b))*c', '(a+b)*c'), ('a+(b*c)',
            'a+(b*c)'), ('a/(b + c)', 'a/(b + c)'), ('a-(b-c)', 'a-(b-c)'), ('a / (*r)', 'a / (*r)'),
            ('(*r)++', '(*r)++'), ('(*ptr).a', '(*ptr).a'), ('(a)+(b)', 'a+b'), ('(a)+(b+c)', 'a+(b+c)'),
            ('num((a,b))', 'num((a,b))'), ('(*r) + (*r)', '*r + *r'), ('(int)(-1)', '(int)(-1)')]:
        add('A37 ordinary grouping', 'p', s, w, 'expr')
    ops = {'<': '>=', '>': '<=', '<=': '>', '>=': '<', '==': '!=', '!=': '=='}
    for op, inv in ops.items():
        for text in ('a++ & b @ c', 'a--& b @ c', 'a @ b++ & c', 'a @ b--&c', 'a @ b & c', 'a & b @ c',
                'a @ b ^ c', 'a @ b | c', 'a @ b, c', 'a @ b ? c : d', 'a = b @ c', 'a &= b @ c',
                'a |= b @ c', 'a <<= b @ c', 'a @ b && c', 'a @ b || c', 'a @ b /* ) */ && c', "a @ ')' || b",
                'a @ fn(")") || b'):
            category = 'A37 postfix bitwise' if '++' in text or '--' in text else 'A37 precedence'
            add(category, 'n', '!(' + text.replace('@', op) + ')', kind='expr')
        for atom in ('b', "'>'", "')'", 'fn(")")', 'fn("(")', 'fn("1.75")', '0xFEE1', '0x1e2', 'ptr->b',
                'b >> 1', 'num(a)'):
            add('A37 integer negation', 'n', f'!(a {op} {atom})', f'a {inv} {atom}', kind='expr')
            add('A38 float context', 'N', f'!(a {op} {atom})', kind='expr')
        for lit in ('.5', '0.5', '5.', '7.0f', '1.e-1', '100e-1', '2E3', '0x1p3', '0X2P-2', '0x1.4p+2f',
                '(float)b', '(double)b'):
            for expr in (f'!(a {op} {lit})', f'!({lit} {op} b)'):
                add('A38 float context', 'n', expr, kind='expr')
    add('A37 integer negation', 'n', '!(r == &b)', 'r != &b', 'expr')
    for task in ('t', 'T'):
        for var in ('a', 'b'):
            for op in ('&&', '||'):
                for gap in ('', ' ', '\t'):
                    for val in ('c', '!c', '*r', '(c != d)', '(c && d)', '(c || d)', '(int)f', 'fn("a")'):
                        add('A38 logical', task, f'{var} = {var}{gap}{op}{gap}{val};')
                        add('A38 logical', task, f'{var} = {val}{gap}{op}{gap}{var};')
            for op in ('<<', '>>', '+', '-', '&', '|', '^', '*'):
                for val in ('c', '(c + 1)', '(c, d)', '(int)f'):
                    add('A38 compound', task, f'{var} = {var} {op} {val};', f'{var} {op}= {val};')
            for op in ('+', '-'):
                add('A38 compound', task, f'{var} = (int)({var} {op} 1);', f'{op}{op}{var};')
            for op in ('<', '>', '<=', '>=', '==', '!='):
                add('A38 comparison', task, f'{var} = {var} {op} c;')
            for expr in ('c, d', 'c + 1, d', 'b, c, d', 'c, d << 1'):
                add('A38 assignment comma', task, f'{var} = (int)({expr});', f'{var} = ({expr});')
        for prefix in ('a = ', 'return ', 'case 1: return ', 'default: return '):
            kind = 'case' if ':' in prefix else 'stmt'
            for expr in ('b + f', 'b + q', 'b + other', '(int)f + f', '(int)f + other', 'b + (float)c',
                    'b + (double)c', '(int)(b + f) + c', 'b + *r', 'fn("d") + b', 'b + unknown[1]',
                    'b + (int)(f+1)'):
                add('A38 uncertain', task, prefix + '(int)(' + expr + ');', kind=kind)
            for lit in ('.5', '5.', '0.25', '1e-2', '1E+3', '0x1p2', '0X2P-1', '2.5f'):
                for expr in ('b + ' + lit, lit + ' + c'):
                    add('A38 cast float constant', task, prefix + '(int)(' + expr + ');', kind=kind)
            for expr in ('b', 'b + 1', 'b + (int)f', '(int)f + (int)other', '(int)f + d', 'b + c', 'b << 2',
                    'u >> 2', 'b + 0xCAFE', 'b + 0x1e2', 'sizeof b + c'):
                add('A38 integer', task, prefix + '(int)(' + expr + ');', prefix + expr + ';', kind)


PRELUDE = {
    "a": """int x, y, z, fresh, other, x0, xy, x2, x_y, v1;
unsigned u;
float f, missing;
int *p, *q, arr[100];
struct Update { int x, y, fresh, other, b; struct Update *next; };
struct Update *node, obj, a1;
int fn(const char *text);
void show(const char *text, ...);
""",
    "i": """int a,b,c,d,x,alpha,beta,aa,bb,b1,a2,_a,unknown[5],*r;
unsigned u; float f; double q, other;
struct T {int a,b,alpha,beta;} obj,*ptr;
int fn(const char *); int num(int); int emit();
""",
}


def matrix(make, n, digest):
    rows = []

    def add(group, task, text, want=None, kind="stmt"):
        rows.append((group, task, text, text if want is None else want, kind))

    make(add)
    rows = list(dict.fromkeys(rows))
    raw = json.dumps(rows, ensure_ascii=True, separators=(",", ":")).encode()
    require(len(rows) == n and sha256(raw).hexdigest() == digest,
            f"{make.__name__}: case inventory or hand-written expected texts changed")
    return rows


def compile_fixture(out, sources, level):
    subprocess.run([*FLAGS, level, "-ffunction-sections", "-fdata-sections", "-Wl,--gc-sections",
                    *sources, "-o", out], cwd=ROOT, check=True)


def direct(tmp):
    base = [SOURCE]
    layout = [Path("cpp/src/analysis/type_arena.cpp"), CPP / "ida_style_ctrl.cpp", CPP / "ida_style_prep.cpp"]
    groups = {"a36": ("code: 76/76\nquoted/comment: 95/95\nordinary controls: 20/20\ndivision: 6/6\n", base),
              "a37-a38": ("A37/A38 C text: 117/117\n", base),
              "a44": ("A44: 17/17\n", base + layout)}
    for name, (expected, sources) in groups.items():
        driver = DOC / f"repro-pr-9993-{name}.cpp"
        compile_fixture(tmp / name, [driver, *sources], "-O1")
        raw = subprocess.check_output([tmp / name])
        require(raw == expected.encode(), f"{name}: unexpected totals: {raw!r}")
        print(name, raw.decode().strip().replace("\n", "; "))


def syntax(suite, rows, texts):
    body = [PRELUDE[suite]]
    for index, ((_, _, _, _, kind), text) in enumerate(zip(rows, texts)):
        if kind == "expr":
            text = f"return {text};"
        if kind == "case":
            text = f"switch({'x' if suite == 'a' else 'a'}) {{ {text} }}"
        body.append(f'#line 1 "{suite}{index}"\nint unit{index}(void){{\n{text}\nreturn 0;\n}}')
    for compiler in ("gcc", "clang"):
        subprocess.run([compiler, "-x", "c", "-std=c11", "-w", "-fsyntax-only", "-"],
                       input="\n".join(body).encode(), check=True)


def compare(rows, raw):
    # Byte framing is significant: text-mode pipe I/O would hide CR/CRLF changes.
    out = raw.decode().split(SEP)
    require(len(out) == len(rows) + 1 and not out[-1], "missing, extra or truncated display result")
    for (group, task, text, want, _), actual in zip(rows, out):
        require(actual == want, f"{group}/{task} {text!r}: expected {want!r}, got {actual!r}")
    return out[:-1]


def negative_controls(suite, rows, raw):
    # Change only the returned text, never a source file. Include syntactically
    # legal mistakes and the old substring check's false positives.
    faults = {
        "e": [("-2", "-1"), ("\t// part one\n", " // part one\t\n"),
              ('print("黒色の猫");', 'print("黒色の猫"); print("黒色の猫");')],
        "a": [("x = x && z;", "x &= z;"), ('show("x", fresh);', 'show("fresh", fresh);')],
        "i": [("return(a);", "returna;"), ("a = (c, d);", "a = c, d;"),
              ("\r\n", "\n"), ("a = (int)(b + .5);", "a = b + .5;")],
    }
    broken = [raw[:-1]] + [raw.replace(old.encode(), new.encode(), 1) for old, new in faults[suite]]
    for candidate in broken:
        require(candidate != raw, "negative control no longer targets a case")
        try:
            compare(rows, candidate)
        except ValueError:
            continue
        raise ValueError(f"{suite}: a corrupted replay unexpectedly passed")
    return len(broken)


def run(probe, suite, rows):
    payload = "".join(suite + task + text + SEP for _, task, text, _, _ in rows)
    raw = subprocess.check_output([probe], input=payload.encode())
    texts = compare(rows, raw)
    if suite in PRELUDE:
        syntax(suite, rows, [row[2] for row in rows])
        syntax(suite, rows, texts)
    detected = negative_controls(suite, rows, raw)
    name = {"e": "A36 PRE+POST", "a": "A37/A38 assigned (604 + 1260 + 220)", "i": "A37/A38 independent"}
    print(name[suite], f"{len(rows)}/{len(rows)}; {detected} negative controls rejected"
          + ("; GCC+Clang C11 input/output" if suite in PRELUDE else ""))


def main():
    sources = inputs()
    e = matrix(entry, 411, "6d4b7862108dd2fee459b31db65c7d3155bbe1b56f4428ba2c8b16f03fc20da6")
    a = matrix(assigned, 2084, "c05daa8a0ee2af031c5ab071687e8a64c9681bf8553b7a51575e908d18a2dbce")
    i = matrix(independent, 1497, "4d8633573791b097d435cc6e2316530c231c431ee9600a8bda5d2b83e6eeb181")
    require(Counter(row[0].split(".")[0].split()[0] for row in a) == {"37": 604, "38": 1260, "37+38": 220},
            "A37/A38 per-group totals changed")
    with TemporaryDirectory() as temp:
        tmp = Path(temp)
        direct(tmp)
        probe = tmp / "probe"
        compile_fixture(probe, sources, "-O0")
        for suite, rows in (("e", e), ("a", a), ("i", i)):
            run(probe, suite, rows)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"A36–A38 replay failed: {error}") from None
