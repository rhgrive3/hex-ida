// x86-64 ISA execution oracle, WASM product path.
//
// Runs the byte cases from ./cases.json through the exported hex_engine_decompile_x86_64 of a
// WASM build, compiles and runs the emitted C the same way as the native test, and compares with
// the native oracle values stored in cases.json. Verdict rules match
// cpp/tests/test_x86_64_isa_exec_oracle_native.cpp (see its header comment).
//
// Run:
//   node scripts/build-wasm.mjs                                  (writes wasm/hex_engine.wasm)
//   HEX_X86_WASM=<abs path>/wasm/hex_engine.wasm node --test tools/validation/x86-64-isa/wasm-exec-oracle.test.mjs
// Without HEX_X86_WASM the suite is skipped.
//
// Regenerate cases.json with the native test (links the same way as scripts/run-cpp-native-tests.mjs):
//   HEX_X86_ORACLE_REPORT=1 HEX_X86_ORACLE_DUMP=tools/validation/x86-64-isa/cases.json <native test binary>
// The C compiler is ${CC:-cc}. It is run with -std=c11 -O0 -fwrapv.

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

// Same prelude as the native driver. The emitter sometimes repeats these typedefs; identical
// redefinitions are legal C11.
const DRIVER_PRELUDE = [
  '#include <stdio.h>',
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

function makeDriver(text, fname, ret, bits, inputs) {
  let s = DRIVER_PRELUDE + text;
  if (!s.endsWith('\n')) s += '\n';
  s += '\nint main(void)\n{\n';
  s += `    static const unsigned long long hex_inputs[${inputs.length}][4] = {\n`;
  for (const inp of inputs) {
    s += `        {${inp.map((v) => `${hex64(v)}ULL`).join(', ')}},\n`;
  }
  s += '    };\n';
  s += `    ${ret} (*hex_fn)() = (${ret} (*)())${fname};\n`;
  s += '    unsigned long long hex_i;\n';
  s += `    for (hex_i = 0; hex_i < ${inputs.length}ULL; ++hex_i) {\n`;
  s += `        ${ret} hex_r = hex_fn(hex_inputs[hex_i][0], hex_inputs[hex_i][1], hex_inputs[hex_i][2], hex_inputs[hex_i][3]);\n`;
  s += `        printf("%llu %016llx\\n", hex_i, (unsigned long long)hex_r & ${hex64(maskForBits(bits))});\n`;
  s += '    }\n    return 0;\n}\n';
  return s;
}

function parseBytes(spaced) {
  return Uint8Array.from(spaced.trim().split(/\s+/).map((h) => Number.parseInt(h, 16)));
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

function compileAndRun(dir, name, driverSrc) {
  const cc = process.env.CC && process.env.CC.trim() !== '' ? process.env.CC : 'cc';
  const src = path.join(dir, `${name}.c`);
  const bin = path.join(dir, `${name}.bin`);
  fs.writeFileSync(src, driverSrc);
  const built = spawnSync(cc, ['-std=c11', '-O0', '-fwrapv', '-o', bin, src], { encoding: 'utf8' });
  if (built.error) throw new Error(`cannot run C compiler '${cc}': ${built.error.message}`);
  if (built.status !== 0) {
    return { ok: false, detail: `COMPILE_FAIL ${firstErrorLine(built.stderr || built.stdout)}` };
  }
  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  if (ran.error || ran.status !== 0 || ran.signal) {
    const why = ran.signal ? `killed by ${ran.signal}` : `exit ${ran.status}`;
    return { ok: false, detail: `RUN_FAIL driver ${why}` };
  }
  return { ok: true, out: ran.stdout };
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
  assert.equal(doc.abi, 'sysv', 'cases.json abi');
  const abi = 0;
  const flags = doc.emit_flags;
  const inputs = doc.inputs.map((row) => row.map((v) => BigInt(v)));
  assert.ok(inputs.length > 0, 'cases.json has inputs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-x86-isa-wasm-'));
  try {
    for (const c of doc.cases) {
      await t.test(c.name, () => {
        const code = parseBytes(c.bytes);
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

        const driver = makeDriver(text, c.name, ret, bits, inputs);
        const run = compileAndRun(dir, c.name, driver);
        assert.ok(run.ok, run.detail);

        const got = new Array(inputs.length).fill(null);
        for (const line of run.out.split('\n')) {
          const m = /^(\d+) ([0-9a-f]+)$/.exec(line);
          if (m && Number(m[1]) < inputs.length) got[Number(m[1])] = BigInt(`0x${m[2]}`);
        }
        const missing = got.findIndex((v) => v === null);
        assert.equal(missing, -1, `RUN_FAIL no output for input #${missing}`);

        const mask = maskForBits(bits);
        for (let k = 0; k < inputs.length; k += 1) {
          const expect = BigInt(c.expected[k]) & mask;
          if (got[k] !== expect) {
            const [rdi, rsi, rdx, rcx] = inputs[k];
            assert.fail(`MISMATCH input#${k} rdi=${hex64(rdi)} rsi=${hex64(rsi)} rdx=${hex64(rdx)} ` +
              `rcx=${hex64(rcx)} oracle=${hex64(expect)} candidate=${hex64(got[k])} (ret ${ret})`);
          }
        }
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
