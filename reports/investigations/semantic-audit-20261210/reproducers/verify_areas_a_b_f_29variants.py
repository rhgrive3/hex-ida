#!/mnt/workspace/.local/venv-re/bin/python
import json, os, struct, subprocess, sys, tempfile
from elftools.elf.elffile import ELFFile
import unicorn
from unicorn import arm64_const as uc_a64

RUNNER = "/tmp/hex-ida-audit/.audit-build/audit-diag-runner"
CLANG = "clang-18"
LLD = "ld.lld-18"
INC_DIR = os.path.join(os.path.dirname(__file__), "inc")

# Exact IEEE-754 compiler-rt helpers for linking (unsigned __int128)(float/double) in BUG-05
FIXUNS_C = r"""
#include <stdint.h>
void* memcpy(void* dst, const void* src, unsigned long n) {
    unsigned char* d = (unsigned char*)dst;
    const unsigned char* s = (const unsigned char*)src;
    for (unsigned long i = 0; i < n; ++i) d[i] = s[i];
    return dst;
}
unsigned __int128 __fixunsdfti(double a) {
    if (a < 0.0 || a != a) return 0;
    if (a < 18446744073709551616.0) return (unsigned __int128)(uint64_t)a;
    uint64_t bits; __builtin_memcpy(&bits, &a, 8);
    int exp = ((bits >> 52) & 0x7FF) - 1023;
    uint64_t sig = (bits & 0x000FFFFFFFFFFFFFULL) | 0x0010000000000000ULL;
    if (exp >= 128) return ~(unsigned __int128)0;
    return ((unsigned __int128)sig) << (exp - 52);
}
unsigned __int128 __fixunssfti(float a) {
    return __fixunsdfti((double)a);
}
"""

def f32(v): return struct.unpack("<I", struct.pack("<f", v))[0]
def f64(v): return struct.unpack("<Q", struct.pack("<d", v))[0]
def pack_4s(a, b, c, d):
    return f32(a) | (f32(b) << 32) | (f32(c) << 64) | (f32(d) << 96)
def pack_2d(a, b):
    return f64(a) | (f64(b) << 64)
def pack_4h(a, b, c, d):
    return (a & 0xFFFF) | ((b & 0xFFFF) << 16) | ((c & 0xFFFF) << 32) | ((d & 0xFFFF) << 48)
def pack_4i(a, b, c, d):
    return (a & 0xFFFFFFFF) | ((b & 0xFFFFFFFF) << 32) | ((c & 0xFFFFFFFF) << 64) | ((d & 0xFFFFFFFF) << 96)

def assemble_arm64(asm_code: str, name: str = "f"):
    with tempfile.TemporaryDirectory() as td:
        s_path = os.path.join(td, "in.s")
        o_path = os.path.join(td, "in.o")
        with open(s_path, "w") as f:
            f.write(f".text\n.global {name}\n.align 2\n{name}:\n{asm_code}\n")
        r = subprocess.run([CLANG, "--target=aarch64-linux-gnu", "-c", s_path, "-o", o_path],
                           capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"Assemble failed: {r.stderr}")
        with open(o_path, "rb") as f:
            data = ELFFile(f).get_section_by_name(".text").data()
        words = list(struct.unpack(f"<{len(data)//4}I", data))
        return data, words

def decompile_words(words, name="f", flags=512, abi="aapcs64", base=0x1000):
    hex_csv = ",".join(f"0x{w:08x}" for w in words)
    line = f"case1\t0x{base:x}\t{name}\t{flags}\t{abi}\tprod\t{hex_csv}\n"
    r = subprocess.run([RUNNER], input=line, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"Runner failed: {r.stderr}")
    return json.loads(r.stdout.strip().splitlines()[0])

def compile_c_arm64(c_code: str, opt="-O2", name="f", link_fixuns=False):
    with tempfile.TemporaryDirectory() as td:
        c_path = os.path.join(td, "out.c")
        o_path = os.path.join(td, "out.o")
        with open(c_path, "w") as f:
            f.write(c_code)
        extra = ["-I" + INC_DIR] if "#include <math.h>" in c_code else []
        # Syntax check (host clang-18 -fsyntax-only AND aarch64 freestanding -fsyntax-only)
        rs_host = subprocess.run([CLANG, "-fsyntax-only", c_path], capture_output=True, text=True)
        rs_a64 = subprocess.run([CLANG, "--target=aarch64-linux-gnu", "-ffreestanding", "-fsyntax-only", *extra, c_path],
                                capture_output=True, text=True)
        r = subprocess.run([CLANG, "--target=aarch64-linux-gnu", "-ffreestanding", "-fno-math-errno", opt, "-c", *extra, c_path, "-o", o_path],
                           capture_output=True, text=True)
        if r.returncode != 0:
            return False, r.stderr, rs_host.returncode == 0, rs_a64.returncode == 0
        objs = [o_path]
        if link_fixuns:
            rt_c = os.path.join(td, "rt.c")
            rt_o = os.path.join(td, "rt.o")
            with open(rt_c, "w") as f:
                f.write(FIXUNS_C)
            rr = subprocess.run([CLANG, "--target=aarch64-linux-gnu", "-ffreestanding", "-O2", "-c", rt_c, "-o", rt_o],
                                capture_output=True, text=True)
            if rr.returncode != 0:
                raise RuntimeError(rr.stderr)
            objs.append(rt_o)
        elf_path = os.path.join(td, "out.elf")
        rl = subprocess.run([LLD, "-static", "-Ttext=0x100000", "--entry", name, *objs, "-o", elf_path],
                            capture_output=True, text=True)
        if rl.returncode != 0:
            return False, f"LINK_ERR: {rl.stderr}", rs_host.returncode == 0, rs_a64.returncode == 0
        with open(elf_path, "rb") as ef:
            lelf = ELFFile(ef)
            entry = lelf.header["e_entry"]
            segs = [(seg["p_vaddr"], seg.data()) for seg in lelf.iter_segments() if seg["p_type"] == "PT_LOAD"]
        return True, ("ELF", entry, segs), rs_host.returncode == 0, rs_a64.returncode == 0

def run_unicorn(code_or_elf, gp_regs=None, fp_regs=None, mem_init=None, max_insns=20000):
    mu = unicorn.Uc(unicorn.UC_ARCH_ARM64, unicorn.UC_MODE_ARM)
    cpacr = mu.reg_read(uc_a64.UC_ARM64_REG_CPACR_EL1)
    mu.reg_write(uc_a64.UC_ARM64_REG_CPACR_EL1, cpacr | (3 << 20))
    CODE_ADDR = 0x100000
    RET_ADDR  = 0x900000
    STACK_TOP = 0x400000
    STACK_SZ  = 0x100000
    mu.mem_map(RET_ADDR, 0x1000)
    mu.mem_map(STACK_TOP - STACK_SZ, STACK_SZ)
    mu.reg_write(uc_a64.UC_ARM64_REG_SP, STACK_TOP - 0x1000)
    mu.reg_write(uc_a64.UC_ARM64_REG_X30, RET_ADDR)
    if isinstance(code_or_elf, tuple) and code_or_elf[0] == "ELF":
        _, entry, segs = code_or_elf
        mapped = set()
        for vaddr, data in segs:
            p0 = vaddr & ~0xFFF
            p1 = (vaddr + len(data) + 0xFFF) & ~0xFFF
            for p in range(p0, p1, 0x1000):
                if p not in mapped:
                    mu.mem_map(p, 0x1000)
                    mapped.add(p)
            mu.mem_write(vaddr, data)
        start_pc = entry
    else:
        mu.mem_map(CODE_ADDR, max(0x1000, (len(code_or_elf) + 0xFFF) & ~0xFFF))
        mu.mem_write(CODE_ADDR, code_or_elf)
        start_pc = CODE_ADDR
    if mem_init:
        for addr, data in mem_init.items():
            p0 = addr & ~0xFFF
            p1 = (addr + len(data) + 0xFFF) & ~0xFFF
            mu.mem_map(p0, p1 - p0)
            mu.mem_write(addr, data)
    x_regs = [uc_a64.UC_ARM64_REG_X0, uc_a64.UC_ARM64_REG_X1, uc_a64.UC_ARM64_REG_X2, uc_a64.UC_ARM64_REG_X3,
              uc_a64.UC_ARM64_REG_X4, uc_a64.UC_ARM64_REG_X5, uc_a64.UC_ARM64_REG_X6, uc_a64.UC_ARM64_REG_X7]
    q_regs = [uc_a64.UC_ARM64_REG_Q0, uc_a64.UC_ARM64_REG_Q1, uc_a64.UC_ARM64_REG_Q2, uc_a64.UC_ARM64_REG_Q3,
              uc_a64.UC_ARM64_REG_Q4, uc_a64.UC_ARM64_REG_Q5, uc_a64.UC_ARM64_REG_Q6, uc_a64.UC_ARM64_REG_Q7]
    for idx, val in (gp_regs or {}).items():
        mu.reg_write(x_regs[idx], val & 0xFFFFFFFFFFFFFFFF)
    for idx, val in (fp_regs or {}).items():
        mu.reg_write(q_regs[idx], val & ((1 << 128) - 1))
    mu.emu_start(start_pc, RET_ADDR, count=max_insns)
    return {
        "x0": mu.reg_read(uc_a64.UC_ARM64_REG_X0),
        "q0": mu.reg_read(uc_a64.UC_ARM64_REG_Q0),
    }

def strip_helpers(c):
    idx = c.rfind("#endif\n")
    return c[idx+7:].strip() if idx >= 0 else c.strip()

CASES = [
    ("BUG-01a", "FP add reassociation",
     "fadd s1, s1, s2\nfadd s0, s0, s1\nret",
     {"fp": {0: f32(1.0), 1: f32(1e20), 2: f32(-1e20)}}, "q0", 0xFFFFFFFF, False),
    ("BUG-01b", "FP mul reassociation",
     "fmul s1, s1, s2\nfmul s0, s0, s1\nret",
     {"fp": {0: f32(1e-30), 1: f32(1e30), 2: f32(1e30)}}, "q0", 0xFFFFFFFF, False),

    ("BUG-02a", "NEON fcvtzs 4s uses floor instead of trunc",
     "fcvtzs v0.4s, v0.4s\numov w0, v0.s[0]\nret",
     {"fp": {0: pack_4s(-1.5, 0.0, 0.0, 0.0)}}, "x0", 0xFFFFFFFF, False),
    ("BUG-02b", "NEON fcvtzs 2d uses floor instead of trunc",
     "fcvtzs v0.2d, v0.2d\numov x0, v0.d[0]\nret",
     {"fp": {0: pack_2d(-1.5, 0.0)}}, "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-03a", "NEON sshr 16b negative lane zero-filled",
     "sshr v0.16b, v0.16b, #1\numov w0, v0.b[0]\nret",
     {"fp": {0: 0x80}}, "x0", 0xFF, False),
    ("BUG-03b", "NEON sshr 4s negative lane zero-filled",
     "sshr v0.4s, v0.4s, #4\numov w0, v0.s[0]\nret",
     {"fp": {0: 0x80000000}}, "x0", 0xFFFFFFFF, False),

    ("BUG-04a", "Scalar S->D overlap numeric cast instead of bitcast",
     "fadd s0, s0, s1\nfadd d0, d0, d2\nret",
     {"fp": {0: f32(1.0), 1: f32(2.0), 2: f64(1.0)}}, "q0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-04b", "Scalar D->S overlap numeric cast instead of bitcast",
     "fadd d0, d0, d1\nfadd s0, s0, s2\nret",
     {"fp": {0: f64(1.5), 1: f64(0.25), 2: f32(1.0)}}, "q0", 0xFFFFFFFF, False),
    ("BUG-04c", "Scalar S->STR D0 numeric cast instead of bitcast",
     "fadd s0, s0, s1\nstr d0, [x0]\nldr x0, [x0]\nret",
     {"gp": {0: 0x500000}, "fp": {0: f32(1.0), 1: f32(2.0)}, "mem": {0x500000: b"\x00"*16}},
     "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-05a", "NEON FP binop numeric (unsigned __int128)double cast",
     "fadd d0, d0, d1\nfadd d1, d1, d2\nfsub v0.2d, v0.2d, v1.2d\numov x0, v0.d[0]\nret",
     {"fp": {0: f64(1.5), 1: f64(2.25), 2: f64(1.0)}}, "x0", 0xFFFFFFFFFFFFFFFF, True),
    ("BUG-05b", "Scalar FP-by-elem FMLA numeric (unsigned __int128)double cast",
     "fadd d0, d0, d1\nfmla d0, d0, v2.d[1]\nret",
     {"fp": {0: f64(1.5), 1: f64(2.25), 2: pack_2d(1.0, 2.0)}}, "q0", 0xFFFFFFFFFFFFFFFF, True),
    ("BUG-05c", "NEON ST1 lane numeric (unsigned __int128)double cast",
     "fadd d0, d0, d1\nst1 {v0.d}[0], [x0]\nldr x0, [x0]\nret",
     {"gp": {0: 0x500000}, "fp": {0: f64(1.5), 1: f64(2.25)}, "mem": {0x500000: b"\x00"*16}},
     "x0", 0xFFFFFFFFFFFFFFFF, True),

    ("BUG-06", "NEON 64-bit TBX Vd.8B fails to zero upper 64 bits",
     "tbx v0.8b, {v1.16b}, v2.8b\numov x0, v0.d[1]\nret",
     {"fp": {0: (0xDEADBEEFCAFEBABE << 64) | 0x1122334455667788, 1: 0x0F0E0D0C0B0A09080706050403020100, 2: 0x0001020304050607}},
     "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-07", "NEON FMAX fails to quiet sNaN",
     "fmax v0.4s, v0.4s, v1.4s\numov w0, v0.s[0]\nret",
     {"fp": {0: 0x7f800001, 1: f32(1.0)}}, "x0", 0xFFFFFFFF, False),

    ("BUG-08a", "32-bit signed OP_SEXT sign-extended in 64-bit CMP",
     "sxtb w0, w0\ncmp x0, x1\ncset x0, eq\nret",
     {"gp": {0: 0x80, 1: 0xFFFFFF80}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-08b", "32-bit signed OP_SEXT sign-extended in 64-bit LSR",
     "sxtb w0, w0\nlsr x0, x0, #1\nret",
     {"gp": {0: 0x80}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-08c", "32-bit signed OP_FP_FCVTZS sign-extended in 64-bit CMP",
     "fcvtzs w0, s0\ncmp x0, x1\ncset x0, eq\nret",
     {"gp": {1: 0xFFFFFFFB}, "fp": {0: f32(-5.0)}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-08d", "32-bit recovered signed modulo sign-extended in 64-bit CMP",
     "mov w8, #3\nsdiv w9, w0, w8\nmsub w0, w9, w8, w0\ncmp x0, x1\ncset x0, eq\nret",
     {"gp": {0: 0xFFFFFFFFFFFFFFFB, 1: 0xFFFFFFFE}}, "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-09", "32-bit OP_SELECT leaks upper 32 bits of 64-bit operands",
     "cmp w0, #0\ncsel w0, w1, w2, eq\ncmp x0, x3\ncset x0, eq\nret",
     {"gp": {0: 0, 1: 0x1122334455667788, 2: 0, 3: 0x55667788}}, "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-10a", "ir_expr_simplify double-NOT width-32 OP_COPY drops W zeroing",
     "mvn w0, w0\nmvn w0, w0\nadd x0, x0, x1\nret",
     {"gp": {0: 0x1234567800000005, 1: 1}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-10b", "ir_expr_simplify MBA width-32 OP_COPY drops W zeroing",
     "and w8, w0, w1\nbic w9, w0, w1\norr w0, w8, w9\nadd x0, x0, x2\nret",
     {"gp": {0: 0x1234567800000005, 1: 0xFF, 2: 1}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-10c", "ir_expr_simplify const-folded select width-32 OP_COPY drops W zeroing",
     "cmp w0, #0\ncsel w0, w1, w2, al\nadd x0, x0, x3\nret",
     {"gp": {0: 0, 1: 0x1122334455667788, 2: 0, 3: 1}}, "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-11", "extract_scaled_term ignores 32-bit wrap -> 64-bit OOB array index",
     "lsl w1, w1, #2\nldr w0, [x0, x1]\nret",
     {"gp": {0: 0x500000, 1: 0x40000001}, "mem": {0x500000: struct.pack("<4I", 11, 22, 33, 44)}},
     "x0", 0xFFFFFFFF, False),

    ("BUG-12", "propagate_phi narrows 64-bit diamond PHI & incoming 64-bit op to 32-bit",
     "cmp w2, #0\nb.eq 1f\nldr w0, [x0]\nb 2f\n1:\nadd x0, x1, x3\n2:\nret",
     {"gp": {0: 0x500000, 1: 0x100000000, 2: 0, 3: 5}, "mem": {0x500000: struct.pack("<I", 99)}},
     "x0", 0xFFFFFFFFFFFFFFFF, False),

    ("BUG-13a", "TAIL_SQDMULH_ELEM 4h uses IR_NEON_DUP_SCALAR (lanes 1..3 zeroed)",
     "sqdmulh v0.4h, v0.4h, v1.h[2]\numov w0, v0.h[1]\nret",
     {"fp": {0: pack_4h(0x4000, 0x4000, 0x2000, 0x1000), 1: pack_4h(0x1000, 0x2000, 0x4000, 0x3000)}},
     "x0", 0xFFFF, False),
    ("BUG-13b", "TAIL_SQDMULH_ELEM 4s uses IR_NEON_DUP_SCALAR (lanes 1..3 zeroed)",
     "sqdmulh v0.4s, v0.4s, v1.s[1]\numov w0, v0.s[2]\nret",
     {"fp": {0: pack_4i(0x40000000, 0x40000000, 0x40000000, 0x40000000), 1: pack_4i(0, 0x40000000, 0, 0)}},
     "x0", 0xFFFFFFFF, False),

    ("BUG-14", "32-bit signed modulo by negative constant prints +4294967293 instead of -3",
     "mov w8, #-3\nsdiv w9, w0, w8\nmsub w0, w9, w8, w0\nret",
     {"gp": {0: 10}}, "x0", 0xFFFFFFFF, False),

    ("BUG-15a", "match_magic_div_mod Case E (add-bias) ignores 32-bit OP_ADD width",
     "asr x1, x0, #63\nlsr x1, x1, #62\nadd w1, w0, w1\nasr x0, x1, #2\nret",
     {"gp": {0: 0xFFFFFFFFFFFFFFFC}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
    ("BUG-15b", "match_magic_div_mod Case E (select) ignores 32-bit CMP width",
     "cmp w0, #0\nadd x1, x0, #3\ncsel x1, x1, x0, lt\nasr x0, x1, #2\nret",
     {"gp": {0: 0x00000001FFFFFFFF}}, "x0", 0xFFFFFFFFFFFFFFFF, False),
]

all_ok = True
report = []
for bid, desc, asm, inp, ck, mask, link_rt in CASES:
    orig_bytes, words = assemble_arm64(asm)
    words_csv = ",".join(f"0x{w:08x}" for w in words)
    orig_r = run_unicorn(orig_bytes, gp_regs=inp.get("gp"), fp_regs=inp.get("fp"), mem_init=inp.get("mem"))
    orig_val = orig_r[ck] & mask
    entry = {"id": bid, "desc": desc, "words": words_csv, "orig": hex(orig_val), "modes": {}}
    for fl in (0, 512):
        dec = decompile_words(words, flags=fl)
        st, loss, c = dec.get("status"), dec.get("loss"), dec.get("text", "")
        mode_res = {"status": st, "loss": loss, "c_body": strip_helpers(c), "opts": {}}
        assert st == 0 and loss == 0, f"{bid} fl={fl} did not have status=0 loss=0: st={st} loss={loss}"
        for opt in ("-O0", "-O2"):
            ok, compiled, syn_host, syn_a64 = compile_c_arm64(c, opt=opt, link_fixuns=link_rt)
            assert ok, f"{bid} fl={fl} {opt} compile failed: {compiled}"
            assert syn_host and syn_a64, f"{bid} fl={fl} {opt} syntax check failed: host={syn_host} a64={syn_a64}"
            try:
                re_r = run_unicorn(compiled, gp_regs=inp.get("gp"), fp_regs=inp.get("fp"), mem_init=inp.get("mem"))
                re_val = hex(re_r[ck] & mask)
                diverged = (re_r[ck] & mask) != orig_val
            except unicorn.UcError as e:
                re_val = f"CRASH:{e}"
                diverged = True
            mode_res["opts"][opt] = {"re": re_val, "diverged": diverged, "syn_host": syn_host, "syn_a64": syn_a64}
            if not diverged:
                all_ok = False
        entry["modes"][fl] = mode_res
    report.append(entry)
    m0 = entry["modes"][0]["opts"]
    m512 = entry["modes"][512]["opts"]
    print(f"[{bid}] orig={entry['orig']} | fl=0: -O0={m0['-O0']['re']} -O2={m0['-O2']['re']} | fl=512: -O0={m512['-O0']['re']} -O2={m512['-O2']['re']} | words={words_csv}")

with open("/tmp/hex-ida-audit/.audit-tools/sub1/verified_results.json", "w") as f:
    json.dump(report, f, indent=2)
print(f"\nALL_CONFIRMED_DIVERGENT = {all_ok} (total={len(report)})")
