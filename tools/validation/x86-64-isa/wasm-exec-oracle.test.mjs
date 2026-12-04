// x86-64 ISA execution oracle, WASM product path.
//
// Runs the byte cases from ./cases.json through the exported hex_engine_decompile_x86_64 of a
// WASM build, compiles and runs the emitted C in every compile mode, and compares with the native
// oracle values stored in cases.json. Verdict rules match
// cpp/tests/test_x86_64_isa_exec_oracle_native.cpp (see its header comment):
//   - compile modes O0 (-O0 -fwrapv), O2 (-O2), UBSAN (-O1 -fsanitize=undefined -fno-sanitize-recover=all)
//   - a trap (SIGFPE, SIGILL, SIGTRAP) on both sides passes; SIGSEGV is its own failure class
//   - mem cases: rdi is a 256-byte buffer; the full buffer after the call is compared as well
//   - a UBSan runtime error in any mode is a failure. UBSAN is skipped with a note when the C
//     compiler cannot build and run UBSan.
//
// Run:
//   node scripts/build-wasm.mjs                                  (writes wasm/hex_engine.wasm)
//   HEX_X86_WASM=<abs path>/wasm/hex_engine.wasm node --test tools/validation/x86-64-isa/wasm-exec-oracle.test.mjs
// Without HEX_X86_WASM the suite is skipped.
//
// Regenerate cases.json with the native test (links the same way as scripts/run-cpp-native-tests.mjs):
//   HEX_X86_ORACLE_REPORT=1 HEX_X86_ORACLE_DUMP=tools/validation/x86-64-isa/cases.json <native test binary>
// The C compiler is ${CC:-cc}.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES_PATH = path.join(HERE, 'cases.json');
const HEX_OK = 0;
const HEX_STATUS_NAMES = [
  'HEX_OK',
  'HEX_ERR_INVALID_ARG',
  'HEX_ERR_OOM',
  'HEX_ERR_RESOURCE_LIMIT',
  'HEX_ERR_UNSUPPORTED',
  'HEX_ERR_INTERNAL',
];

// Same modes, in the same order, as kModes in the native test.
const MODES = [
  { id: 'O0', flags: ['-std=c11', '-O0', '-fwrapv'], needsUbsan: false },
  { id: 'O2', flags: ['-std=c11', '-O2'], needsUbsan: false },
  {
    id: 'UBSAN',
    flags: ['-std=c11', '-O1', '-fsanitize=undefined', '-fno-sanitize-recover=all'],
    needsUbsan: true,
  },
];
const UBSAN_MODE = MODES.find((m) => m.needsUbsan);

const SIG_FPE = 8;
const SIG_ILL = 4;
const SIG_TRAP = 5;
const SIG_SEGV = 11;
const ARCH_TRAPS = new Set([SIG_FPE, SIG_ILL, SIG_TRAP]);
const SIG_NAMES = new Map([
  [SIG_ILL, 'SIGILL'],
  [SIG_TRAP, 'SIGTRAP'],
  [6, 'SIGABRT'],
  [7, 'SIGBUS'],
  [SIG_FPE, 'SIGFPE'],
  [SIG_SEGV, 'SIGSEGV'],
  [14, 'SIGALRM'],
]);

// Same prelude as the native driver. The emitter sometimes repeats these typedefs; identical
// redefinitions are legal C11. _POSIX_C_SOURCE is needed for fork() under -std=c11.
const DRIVER_PRELUDE = [
  '#define _POSIX_C_SOURCE 200809L',
  '#include <stdio.h>',
  '#include <sys/types.h>',
  '#include <sys/wait.h>',
  '#include <unistd.h>',
  'typedef __UINT8_TYPE__ uint8;',
  'typedef __INT8_TYPE__ int8;',
  'typedef __UINT16_TYPE__ uint16;',
  'typedef __INT16_TYPE__ int16;',
  'typedef __UINT32_TYPE__ uint32;',
  'typedef __INT32_TYPE__ int32;',
  'typedef __UINT64_TYPE__ uint64;',
  'typedef __INT64_TYPE__ int64;',
  'typedef __UINT8_TYPE__ uint8_t;',
  'typedef __UINTPTR_TYPE__ uintptr_t;',
].join('\n') + '\n';

// Same formula as fill_mem_pattern() in the native test.
const MEM_PATTERN = Array.from({ length: 256 }, (_, j) => (((j * 131) + 17) ^ (j >> 2)) & 0xff);

const wasmPath = process.env.HEX_X86_WASM || '';
let skipReason = '';
if (!wasmPath) {
  skipReason = 'HEX_X86_WASM is not set (point it at wasm/hex_engine.wasm from node scripts/build-wasm.mjs)';
} else if (!fs.existsSync(wasmPath)) {
  skipReason = `HEX_X86_WASM does not exist: ${wasmPath}`;
}

function hex64(v) {
  return '0x' + BigInt.asUintN(64, v).toString(16).padStart(16, '0');
}

function maskForBits(bits) {
  return (1n << BigInt(bits)) - 1n;
}

function retWidthBits(t) {
  if (t === 'uint8' || t === 'int8') return 8;
  if (t === 'uint16' || t === 'int16') return 16;
  if (t === 'uint32' || t === 'int32') return 32;
  if (t === 'uint64' || t === 'int64' || t === 'uintptr_t') return 64;
  return 0;
}

// Returns the return-type token of a definition "<type> <name>(" that starts a line.
function findReturnType(text, fname) {
  const needle = `${fname}(`;
  let pos = 0;
  while ((pos = text.indexOf(needle, pos)) !== -1) {
    const nl = text.lastIndexOf('\n', pos);
    const lineStart = nl === -1 ? 0 : nl + 1;
    const head = text.slice(lineStart, pos);
    if (head.length > 0 && head.endsWith(' ')) {
      const toks = head.split(' ').filter((t) => t.length > 0);
      if (toks.length === 1 || (toks.length === 2 && toks[0] === 'static')) {
        return toks[toks.length - 1];
      }
    }
    pos += 1;
  }
  return null;
}

function firstErrorLine(text) {
  for (const line of String(text).split('\n')) {
    if (line.includes('error') || line.includes('undefined reference')) return line;
  }
  return String(text).split('\n')[0];
}

function firstUbsanLine(text) {
  for (const line of String(text).split('\n')) {
    if (line.includes('runtime error:')) return line;
  }
  return '';
}

// Mirrors the native comment stripping: "/* ... */" blocks, and an unterminated "/*" drops the rest.
function stripComments(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw.startsWith('/*', i)) {
      const end = raw.indexOf('*/', i + 2);
      i = end === -1 ? raw.length : end + 2;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

// Accepts 0x<hex> or <decimal>, each with optional u/l suffixes. Returns null otherwise.
function parseLiteral(tok) {
  let m = /^0[xX]([0-9a-fA-F]+)[uUlL]*$/.exec(tok);
  if (m) return BigInt(`0x${m[1]}`);
  m = /^([0-9]+)[uUlL]*$/.exec(tok);
  if (m) return BigInt(m[1]);
  return null;
}

function leBytes(v) {
  const out = [];
  do {
    out.push(Number(v & 0xffn));
    v >>= 8n;
  } while (v !== 0n);
  return out;
}

function containsRun(hay, needle) {
  for (let i = 0; i + needle.length <= hay.length; i += 1) {
    let ok = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (hay[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Mirrors hygiene_violation() in the native test. Returns '' when clean.
function hygieneViolation(rawText, code, forbid, memAllowed) {
  const text = stripComments(rawText);
  if (!memAllowed && text.includes('*(')) return 'memory access not present in the instruction bytes';
  for (const m of text.matchAll(/[A-Za-z0-9_]+/g)) {
    const tok = m[0];
    if (!/^[0-9]/.test(tok)) continue;
    const v = parseLiteral(tok);
    if (v === null) continue;
    const lit = leBytes(v);
    if (lit.length >= 2) {
      if (containsRun(code, lit)) return `literal 0x${v.toString(16)} is made of instruction bytes`;
    } else if (forbid.includes(lit[0])) {
      return `literal 0x${v.toString(16)} equals a mid-instruction byte`;
    }
  }
  return '';
}

// Same driver shape as make_driver() in the native test. Every input runs in a forked child.
function makeDriver(text, fname, ret, bits, inputs, mem) {
  let s = DRIVER_PRELUDE + text;
  if (!s.endsWith('\n')) s += '\n';
  const count = String(inputs.length);
  s += '\nint main(void)\n{\n';
  s += `    static const unsigned long long hex_inputs[${count}][4] = {\n`;
  for (const inp of inputs) {
    s += `        {${inp.map((v) => `${hex64(v)}ULL`).join(', ')}},\n`;
  }
  s += '    };\n';
  s += `    ${ret} (*hex_fn)() = (${ret} (*)())${fname};\n`;
  s += '    unsigned long long hex_i;\n';
  s += `    for (hex_i = 0; hex_i < ${count}ULL; ++hex_i) {\n`;
  s += '        int hex_st = 0;\n';
  s += '        pid_t hex_pid;\n';
  s += '        fflush(stdout);\n';
  s += '        hex_pid = fork();\n';
  s += '        if (hex_pid == 0) {\n';
  if (mem) {
    s += '            unsigned char hex_buf[256] __attribute__((aligned(16)));\n';
    s += '            unsigned int hex_j;\n';
  }
  s += `            ${ret} hex_r;\n`;
  if (mem) {
    s += '            for (hex_j = 0; hex_j < 256u; ++hex_j) ' +
      'hex_buf[hex_j] = (unsigned char)(((hex_j * 131u) + 17u) ^ (hex_j >> 2));\n';
  }
  s += '            alarm(2);\n';
  const arg0 = mem ? '(unsigned long long)(uintptr_t)hex_buf' : 'hex_inputs[hex_i][0]';
  s += `            hex_r = hex_fn(${arg0}, hex_inputs[hex_i][1], hex_inputs[hex_i][2], hex_inputs[hex_i][3]);\n`;
  s += `            printf("%llu ok %016llx", hex_i, (unsigned long long)hex_r & ${hex64(maskForBits(bits))});\n`;
  if (mem) {
    s += '            printf(" ");\n';
    s += '            for (hex_j = 0; hex_j < 256u; ++hex_j) printf("%02x", (unsigned int)hex_buf[hex_j]);\n';
  }
  s += '            printf("\\n");\n';
  s += '            fflush(stdout);\n';
  s += '            _exit(0);\n';
  s += '        }\n';
  s += '        if (hex_pid < 0) {\n';
  s += '            printf("%llu fork\\n", hex_i);\n';
  s += '            continue;\n';
  s += '        }\n';
  s += '        waitpid(hex_pid, &hex_st, 0);\n';
  s += '        if (WIFSIGNALED(hex_st)) {\n';
  s += '            printf("%llu signal %d\\n", hex_i, WTERMSIG(hex_st));\n';
  s += '        } else if (!WIFEXITED(hex_st) || WEXITSTATUS(hex_st) != 0) {\n';
  s += '            printf("%llu exit %d\\n", hex_i, WIFEXITED(hex_st) ? WEXITSTATUS(hex_st) : -1);\n';
  s += '        }\n';
  s += '        fflush(stdout);\n';
  s += '    }\n    return 0;\n}\n';
  return s;
}

// Parses the driver output into one entry per input: value (+ buffer), signal, exit, or null.
function parseDriverOutput(out, n) {
  const got = new Array(n).fill(null);
  for (const line of String(out).split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const k = Number(parts[0]);
    if (!Number.isInteger(k) || k < 0 || k >= n) continue;
    if (parts[1] === 'ok' && parts.length >= 3) {
      got[k] = { kind: 'value', value: BigInt(`0x${parts[2]}`), mem: parts[3] ?? null };
    } else if (parts[1] === 'signal') {
      got[k] = { kind: 'signal', num: Number(parts[2]) };
    } else if (parts[1] === 'exit') {
      got[k] = { kind: 'exit', num: Number(parts[2]) };
    }
  }
  return got;
}

function hexToBytes(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(Number.parseInt(hex.slice(i, i + 2), 16));
  return out;
}

// Calls the engine the way the bridge does: reset scratch, copy bytes and name, call, read text.
function decompileInWasm(ex, code, name, abi, flags) {
  ex.hex_engine_scratch_reset();
  const bytesPtr = ex.hex_engine_scratch_alloc(code.length);
  if (!bytesPtr) throw new Error('scratch alloc failed for bytes');
  new Uint8Array(ex.memory.buffer, bytesPtr, code.length).set(code);
  const nameBytes = new TextEncoder().encode(name);
  const namePtr = ex.hex_engine_scratch_alloc(nameBytes.length + 1);
  if (!namePtr) throw new Error('scratch alloc failed for name');
  const view = new Uint8Array(ex.memory.buffer, namePtr, nameBytes.length + 1);
  view.set(nameBytes, 0);
  view[nameBytes.length] = 0;
  const status = ex.hex_engine_decompile_x86_64(bytesPtr, code.length, 0x401000n, namePtr, nameBytes.length, abi, flags);
  let text = '';
  if (status === HEX_OK) {
    const ptr = ex.hex_x86_64_decomp_get_text_ptr();
    const len = ex.hex_x86_64_decomp_get_text_len();
    text = len > 0 ? new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, len)) : '';
  }
  return { status, text };
}

function cCompiler() {
  return process.env.CC && process.env.CC.trim() !== '' ? process.env.CC : 'cc';
}

// True when the C compiler can build and run a program with the UBSAN mode flags.
function probeUbsan(dir) {
  const src = path.join(dir, 'ubsan_probe.c');
  const bin = path.join(dir, 'ubsan_probe.bin');
  fs.writeFileSync(src, 'int main(void) { volatile int x = 1; return x - 1; }\n');
  const built = spawnSync(cCompiler(), [...UBSAN_MODE.flags, '-o', bin, src], { encoding: 'utf8' });
  if (built.error || built.status !== 0) {
    return { ok: false, why: `cannot build with UBSan: ${firstErrorLine(built.stderr || built.stdout || built.error?.message)}` };
  }
  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  if (ran.error || ran.status !== 0) return { ok: false, why: 'the UBSan probe program failed to run' };
  return { ok: true, why: '' };
}

// Compiles and runs the driver in one mode. Returns { ok: false, detail } or { ok: true, out }.
function compileAndRun(dir, name, mode, driverSrc) {
  const cc = cCompiler();
  const src = path.join(dir, `${name}.${mode.id}.c`);
  const bin = path.join(dir, `${name}.${mode.id}.bin`);
  fs.writeFileSync(src, driverSrc);
  const built = spawnSync(cc, [...mode.flags, '-o', bin, src], { encoding: 'utf8' });
  if (built.error) throw new Error(`cannot run C compiler '${cc}': ${built.error.message}`);
  if (built.status !== 0) {
    return { ok: false, detail: `COMPILE_FAIL ${firstErrorLine(built.stderr || built.stdout)}` };
  }
  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  if (ran.error) return { ok: false, detail: `RUN_FAIL driver ${ran.error.message}` };
  const combined = `${ran.stdout ?? ''}${ran.stderr ?? ''}`;
  const ub = firstUbsanLine(combined);
  if (ub) return { ok: false, detail: `UBSAN ${ub}` };
  if (ran.signal || ran.status !== 0) {
    const why = ran.signal ? `killed by ${ran.signal}` : `exit ${ran.status}`;
    return { ok: false, detail: `RUN_FAIL driver ${why}` };
  }
  return { ok: true, out: ran.stdout };
}

// Runs one mode for one case. Throws (assert.fail) with the native verdict tag on any failure.
function checkMode(mode, dir, c, text, ret, bits, inputs) {
  const mem = c.mem === true;
  const run = compileAndRun(dir, c.name, mode, makeDriver(text, c.name, ret, bits, inputs, mem));
  if (!run.ok) assert.fail(`[${mode.id}] ${run.detail}`);

  const got = parseDriverOutput(run.out, inputs.length);
  const mask = maskForBits(bits);
  for (let k = 0; k < inputs.length; k += 1) {
    const g = got[k];
    const [rdi, rsi, rdx, rcx] = inputs[k];
    const where = `[${mode.id}] input#${k} ${mem ? 'buf' : `rdi=${hex64(rdi)}`} rsi=${hex64(rsi)} ` +
      `rdx=${hex64(rdx)} rcx=${hex64(rcx)}`;
    const raw = c.expected[k];
    const expectTrap = raw === 'trap';
    const tail = ` oracle=${expectTrap ? 'trap' : hex64(BigInt(raw) & mask)} (ret ${ret})`;

    if (g === null) assert.fail(`[${mode.id}] RUN_FAIL no output for input #${k}`);
    if (g.kind === 'exit') assert.fail(`[${mode.id}] RUN_FAIL input #${k} child exit status ${g.num}`);
    if (g.kind === 'signal') {
      if (g.num === SIG_SEGV) assert.fail(`${where} SEGV candidate died of SIGSEGV${tail}`);
      if (!ARCH_TRAPS.has(g.num)) {
        assert.fail(`[${mode.id}] RUN_FAIL input #${k} candidate killed by ${SIG_NAMES.get(g.num) ?? `signal ${g.num}`}`);
      }
      if (expectTrap) continue;
      assert.fail(`MISMATCH ${where} candidate=trap(${SIG_NAMES.get(g.num) ?? g.num})${tail}`);
    }

    // The candidate returned a value.
    if (expectTrap) assert.fail(`MISMATCH ${where} candidate=${hex64(g.value & mask)}${tail}`);
    const expect = BigInt(raw) & mask;
    if ((g.value & mask) !== expect) {
      assert.fail(`MISMATCH ${where} candidate=${hex64(g.value & mask)}${tail}`);
    }
    if (mem) {
      const bytes = g.mem === null ? [] : hexToBytes(g.mem);
      if (bytes.length !== 256) assert.fail(`[${mode.id}] RUN_FAIL input #${k} malformed buffer output`);
      const expected = MEM_PATTERN.slice();
      for (const [off, val] of c.expected_mem_delta[k]) expected[off] = val;
      for (let b = 0; b < 256; b += 1) {
        if (bytes[b] !== expected[b]) {
          assert.fail(`MISMATCH ${where} buf[${b}] oracle=0x${expected[b].toString(16).padStart(2, '0')} ` +
            `candidate=0x${bytes[b].toString(16).padStart(2, '0')} (ret ${ret})`);
        }
      }
    }
  }
}

const skipOpt = skipReason ? { skip: skipReason } : {};

test('hex_engine_decompile_x86_64 (WASM) matches the native ISA oracle', { ...skipOpt, timeout: 900000 }, async (t) => {
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {});
  const ex = instance.exports;
  for (const name of ['hex_engine_scratch_reset', 'hex_engine_scratch_alloc',
    'hex_engine_decompile_x86_64', 'hex_x86_64_decomp_get_text_ptr', 'hex_x86_64_decomp_get_text_len']) {
    assert.equal(typeof ex[name], 'function', `missing export ${name}`);
  }
  if (typeof ex.hex_engine_init === 'function') ex.hex_engine_init();

  const doc = JSON.parse(fs.readFileSync(CASES_PATH, 'utf8'));
  assert.equal(doc.schema, 2, 'cases.json schema');
  assert.equal(doc.abi, 'sysv', 'cases.json abi');
  assert.deepEqual(doc.compile_modes, MODES.map((m) => m.id), 'cases.json compile_modes');
  const abi = 0;
  const flags = doc.emit_flags;
  const inputs = doc.inputs.map((row) => row.map((v) => BigInt(v)));
  assert.ok(inputs.length > 0, 'cases.json has inputs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-x86-isa-wasm-'));
  try {
    const ubsan = probeUbsan(dir);
    if (!ubsan.ok) t.diagnostic(`note: UBSAN mode skipped: ${ubsan.why}`);
    for (const c of doc.cases) {
      await t.test(c.name, () => {
        const code = Uint8Array.from(c.bytes.trim().split(/\s+/).map((h) => Number.parseInt(h, 16)));
        const { status, text } = decompileInWasm(ex, code, c.name, abi, flags);
        if (status !== HEX_OK) {
          const label = HEX_STATUS_NAMES[status] ?? `status ${status}`;
          assert.ok(c.may_be_unsupported, `UNSUPPORTED (required): ${label}`);
          return;
        }
        assert.ok(text.length > 0, 'RUN_FAIL empty output text');

        if (c.group === 'nofake') {
          const memAllowed = /push|pop|\[/.test(c.asm);
          const bad = hygieneViolation(text, code, c.mid_insn_bytes, memAllowed);
          assert.equal(bad, '', `HYGIENE ${bad}`);
        }

        const ret = findReturnType(text, c.name);
        assert.ok(ret !== null, `NO_FUNCTION no definition of ${c.name} in output`);
        const bits = retWidthBits(ret);
        assert.ok(bits > 0, `BAD_RET_TYPE return type '${ret}'`);

        for (const mode of MODES) {
          if (mode.needsUbsan && !ubsan.ok) continue;
          checkMode(mode, dir, c, text, ret, bits, inputs);
        }
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
