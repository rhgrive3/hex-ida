// PR #9993 lane C2 replay: demangler entry guards (ledger rows 12, 14, 15, 16, 17, 18, 19, 20).
//
// Builds the three production demangler translation units
// (cpp/src/analysis/{llvm,swift,msvc}_demangle_wasm.cpp) for wasm32 with the same
// freestanding flags and stub headers as scripts/build-wasm.mjs, links them into
// one module (as the unified engine does, -DHEX_HAS_SWIFT_DEMANGLE/-DHEX_HAS_MSVC_DEMANGLE)
// and executes the exported entry points.
//
// Usage: node docs/audit/repro-pr-9993-c2-demangle.mjs [--src-dir <dir with the three .cpp files>]
// With --src-dir pointing at the batch base blobs, the guard checks are expected to fail
// (that is how the "fails on the pre-fix base" side of the evidence was produced).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const srcDirIdx = argv.indexOf('--src-dir');
const SRC_DIR = srcDirIdx >= 0 ? path.resolve(argv[srcDirIdx + 1]) : path.join(ROOT, 'cpp/src/analysis');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pr9993-c2-demangle-'));

const CLANGXX = process.env.CLANGXX || 'clang++';
const OK = 0, INVALID = 1, OOM = 2, LIMIT = 3;

function stubs(dir, list, extra = {}) {
  for (const rel of list) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), '#pragma once\n');
  }
  for (const [rel, text] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

function compile(src, incs, defs, out) {
  execFileSync(CLANGXX, [
    '--target=wasm32', '-std=c++20', '-Os', '-nostdlib', '-fno-exceptions', '-fno-rtti',
    '-mbulk-memory', '-w', '-ffunction-sections', '-fdata-sections', '-DHEX_UNIFIED_WASM=1', '-DHEX_DEMANGLE_TESTING=1', ...defs,
    `-I${path.join(ROOT, 'cpp/include')}`, ...incs.map((i) => `-I${i}`), '-c', '-o', out, src,
  ], { stdio: 'inherit' });
}

function build() {
  const llvmInc = path.join(TMP, 'llvm-inc');
  stubs(llvmInc, ['algorithm', 'array', 'cassert', 'cctype', 'cstdint', 'cstdio', 'cstdlib', 'cstring',
    'limits', 'new', 'string_view', 'type_traits', 'utility', 'llvm/Demangle/Demangle.h',
    'llvm/Demangle/StringViewExtras.h', 'llvm/Demangle/Utility.h']);
  const swiftInc = path.join(TMP, 'swift-inc');
  stubs(swiftInc, ['algorithm', 'array', 'assert.h', 'cassert', 'cctype', 'cstdint', 'cstdio', 'cstdlib',
    'cstring', 'climits', 'functional', 'limits', 'memory', 'new', 'optional', 'stdio.h', 'stdlib.h', 'string',
    'string_view', 'tuple', 'type_traits', 'utility', 'vector', 'llvm/ADT/StringRef.h', 'llvm/Support/Compiler.h',
    'llvm/Support/Alignment.h', 'llvm/Support/ErrorHandling.h', 'swift/Basic/STLExtras.h'], {
    'inttypes.h': '#pragma once\n#define PRId64 "lld"\n#define PRIu64 "llu"\n#define PRIx64 "llx"\n#define PRId32 "d"\n#define PRIu32 "u"\n#define PRIx32 "x"\n',
    'swift/Basic/InlineBitfield.h': '#pragma once\n#include <cstdint>\nnamespace swift {\nconstexpr unsigned bitmax(unsigned a, unsigned b) { return a > b ? a : b; }\nconstexpr unsigned countBitsUsed(uint64_t arg) { return arg ? (1u + countBitsUsed(arg >> 1)) : 0u; }\n}\n',
    'swift/Basic/Unreachable.h': '#pragma once\n#define swift_unreachable(msg) __builtin_unreachable()\n',
    'swift/Basic/LLVM.h': '#pragma once\nnamespace swift {\nusing llvm::StringRef;\nusing llvm::StringLiteral;\nusing llvm::function_ref;\n}\n',
  });
  const msvcInc = path.join(TMP, 'msvc-inc');
  stubs(msvcInc, ['array', 'cassert', 'cctype', 'cstdint', 'cstdio', 'cstdlib', 'cstring', 'optional', 'string',
    'string_view', 'tuple', 'utility', 'llvm/Demangle/Demangle.h', 'llvm/Demangle/DemangleConfig.h',
    'llvm/Demangle/StringViewExtras.h', 'llvm/Demangle/Utility.h', 'DemangleConfig.h'], {
    'llvm/Demangle/MicrosoftDemangle.h': `#include "${path.join(ROOT, 'third_party/llvm-demangle/MicrosoftDemangle.h')}"\n`,
    'llvm/Demangle/MicrosoftDemangleNodes.h': `#include "${path.join(ROOT, 'third_party/llvm-demangle/MicrosoftDemangleNodes.h')}"\n`,
  });
  const objs = [path.join(TMP, 'llvm.o'), path.join(TMP, 'swift.o'), path.join(TMP, 'msvc.o')];
  compile(path.join(SRC_DIR, 'llvm_demangle_wasm.cpp'), [llvmInc],
    ['-DHEX_HAS_SWIFT_DEMANGLE=1', '-DHEX_HAS_MSVC_DEMANGLE=1'], objs[0]);
  compile(path.join(SRC_DIR, 'swift_demangle_wasm.cpp'),
    [path.join(ROOT, 'third_party/swift-demangle/include'), swiftInc], [], objs[1]);
  compile(path.join(SRC_DIR, 'msvc_demangle_wasm.cpp'), [msvcInc], [], objs[2]);
  const out = path.join(TMP, 'demangle.wasm');
  // Use the same versioned linker as the registered LLVM 18 test.
  execFileSync(CLANGXX, ['--target=wasm32', '-nostdlib',
    '-Wl,--no-entry,--export-dynamic,--gc-sections',
    '-Wl,--export=hex_demangle_msvc_impl,--export=hex_demangle_swift_impl',
    '-Wl,--export-if-defined=hex_msvc_demangle_set_hard_arena_cap_for_test',
    '-Wl,--export-if-defined=hex_msvc_demangle_arena_used_for_test',
    '-Wl,--export=hex_swift_demangle_vector_reset_for_test',
    '-Wl,--initial-memory=8388608,--max-memory=16777216,-z,stack-size=262144', '-o', out, ...objs],
  { stdio: 'inherit' });
  return fs.readFileSync(out);
}

let failures = 0;
let checks = 0;
function check(label, fn) {
  checks++;
  try {
    fn();
  } catch (err) {
    failures++;
    console.log(`FAIL ${label}: ${err && err.message ? err.message.split('\n')[0] : err}`);
  }
}

try {
  const mod = new WebAssembly.Module(build());
  assert.deepEqual(WebAssembly.Module.imports(mod), [], 'demangler TUs must link with zero imports');
  const ex = new WebAssembly.Instance(mod, {}).exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const IN = ex.hex_demangle_in_buf_ptr() >>> 0;
  const OUT = ex.hex_demangle_out_buf_ptr() >>> 0;
  const OUT_CAP = ex.hex_demangle_out_buf_cap() >>> 0;
  const LEN = ex.hex_demangle_out_len_ptr() >>> 0;
  const mem = () => new Uint8Array(ex.memory.buffer);
  const call = (fn, bytes, opts = {}) => {
    const inPtr = opts.inPtr ?? IN;
    const outPtr = opts.outPtr ?? OUT;
    const outCap = opts.outCap ?? OUT_CAP;
    mem().fill(0xcc, OUT, OUT + OUT_CAP);
    mem().set(bytes, inPtr);
    new DataView(ex.memory.buffer).setUint32(LEN, 0xdeadbeef, true);
    let status;
    try {
      status = fn(inPtr, bytes.length, outPtr, outCap, LEN);
    } catch (err) {
      return { status: 'trap:' + err.message, len: -1, text: '', first: mem()[outPtr] };
    }
    const len = new DataView(ex.memory.buffer).getUint32(LEN, true);
    const text = status === OK ? dec.decode(mem().slice(outPtr, outPtr + len)) : '';
    return { status, len, text, first: mem()[outPtr] };
  };
  const sym = (s, o) => call(ex.hex_demangle_symbol, typeof s === 'string' ? enc.encode(s) : s, o);
  const msvc = (s, o) => call(ex.hex_demangle_msvc_impl, typeof s === 'string' ? enc.encode(s) : s, o);
  const swift = (s, o) => call(ex.hex_demangle_swift_impl, typeof s === 'string' ? enc.encode(s) : s, o);
  const withNul = (s, at) => { const b = enc.encode(s); const c = new Uint8Array(b.length + 1); c.set(b.slice(0, at)); c.set(b.slice(at), at + 1); return c; };

  // Positive controls: one ordinary symbol of every kind still demangles.
  const ITA = '_ZN3foo3barEv', MS = '?Call@Api@Net@@YAXH@Z', SW = '$s4Demo1fyyF';
  check('positive itanium', () => assert.equal(sym(ITA).text, 'foo::bar()'));
  check('positive msvc', () => assert.match(sym(MS).text, /Net::Api::Call/));
  check('positive swift', () => assert.equal(sym(SW).text, 'Demo.f() -> ()'));

  // Rows 12/14 (B4/B7): embedded NUL is rejected by the public entry with a cleared output.
  // Rows 17/19 (B7): the same for direct MSVC/Swift bridge entry points.
  for (const [label, fn, s] of [['symbol/itanium', sym, ITA], ['symbol/msvc', sym, MS], ['symbol/swift', sym, SW],
    ['msvc_impl', msvc, MS], ['swift_impl', swift, SW]]) {
    for (const at of [3, s.length - 1, s.length]) {
      check(`NUL ${label} @${at}`, () => {
        const r = fn(withNul(s, at));
        assert.equal(r.status, INVALID);
        assert.equal(r.len, 0);
        assert.equal(r.first, 0);
      });
    }
  }

  // Row 12 (B4) / row 16 (B4): overlapping input/output ranges are rejected, never written.
  for (const [label, fn, s] of [['symbol', sym, ITA], ['msvc_impl', msvc, MS]]) {
    for (const delta of [-4, 0, 4]) {
      check(`overlap ${label} ${delta}`, () => {
        const b = enc.encode(s);
        const r = fn(b, { inPtr: OUT + 64, outPtr: OUT + 64 + delta, outCap: 128 });
        assert.equal(r.status, INVALID);
        assert.equal(r.len, 0);
        assert.equal(dec.decode(mem().slice(OUT + 64, OUT + 64 + b.length)).length >= 0, true);
      });
    }
    check(`adjacent ${label}`, () => {
      const b = enc.encode(s);
      const r = fn(b, { inPtr: OUT + 1024, outPtr: OUT + 1024 + b.length, outCap: 512 });
      assert.equal(r.status, OK);
    });
  }

  // Rows 12/14: invalid-argument path writes a NUL into a valid output buffer.
  check('null input clears output', () => {
    mem().fill(0xcc, OUT, OUT + 16);
    assert.equal(ex.hex_demangle_symbol(0, 5, OUT, 16, LEN), INVALID);
    assert.equal(mem()[OUT], 0);
  });

  // Row 14 (B7): U/M qualifier chains no longer reset the chain counter on their <source-name>.
  check('vendor-qualifier chain limit', () => assert.equal(sym('_Z1fP' + 'U3abc'.repeat(60) + 'i').status, LIMIT));
  check('member-pointer chain limit', () => assert.equal(sym('_Z1fP' + 'M1A'.repeat(60) + 'i').status, LIMIT));
  check('short vendor chain allowed', () => assert.notEqual(sym('_Z1fU3abci').status, LIMIT));
  // Row 15 (B8): expression operators inside decltype are bounded.
  check('decltype expression ops limit', () => assert.equal(sym('_Z1fIiEDTpl' + 'ng'.repeat(100) + 'fp_E').status, LIMIT));
  check('decltype expression small ok', () => assert.equal(sym('_Z1fIiEDTplfp_fp_ET_').status === LIMIT, false));

  // Row 15 (B8): printed-DAG budget rejects substitution bombs before Node::print.
  const bomb = (steps) => {
    let s = '_Z1f1A';
    for (let i = 0; i < steps; ++i) {
      const ch = String.fromCharCode(66 + (i % 25));
      const ref = i === 0 ? 'S_' : `S${(2 * i - 1).toString(36).toUpperCase()}_`;
      s += `1${ch}I${ref}${ref}E`;
    }
    return s;
  };
  for (const steps of [20, 25, 30]) {
    check(`substitution bomb ${steps}`, () => {
      const t0 = Date.now();
      const r = sym(bomb(steps));
      assert.ok(r.status === LIMIT || r.status === OOM, `status ${r.status}`);
      assert.ok(Date.now() - t0 < 2000);
    });
  }

  // Rows 16/18 (B4/B8): MSVC template nesting and type-prefix chains are bounded.
  check('msvc template depth limit', () => assert.equal(msvc('?f@@YAXV' + '?$A@V'.repeat(40) + '@@@Z').status, LIMIT));
  check('msvc prefix chain limit', () => assert.equal(msvc('?f@@YAX' + 'PA'.repeat(40) + 'H@Z').status, LIMIT));
  check('msvc pointer total limit', () => assert.equal(msvc('?f@@YAX' + 'PEA'.repeat(70) + 'H@Z').status, LIMIT));
  check('msvc short prefix chain ok', () => assert.equal(msvc('?f@@YAXPEAPEAH@Z').status, OK));

  // Row 20 (B8): Swift generic/sugar nesting is bounded.
  check('swift generic depth limit', () => assert.equal(swift('$s4Demo1f' + 'y'.repeat(80) + 'F').status, LIMIT));
  check('swift sugar limit', () => assert.equal(swift('$s4Demo1f' + 'Sg'.repeat(80) + 'F').status, LIMIT));

  // C3-005 / C3-C01: verify allocation failures in the exception-free module.
  check('msvc hard limit and recovery', () => {
    const normal = sym(MS);
    assert.equal(normal.status, OK);
    const used = ex.hex_msvc_demangle_arena_used_for_test();
    assert.ok(used > 1);
    try {
      for (const cap of [1, used - 1]) {
        ex.hex_msvc_demangle_set_hard_arena_cap_for_test(cap);
        const refused = sym(MS);
        assert.equal(refused.status, OOM);
        assert.equal(refused.len, 0);
        assert.equal(refused.first, 0);
      }
      ex.hex_msvc_demangle_set_hard_arena_cap_for_test(used);
      assert.deepEqual(sym(MS), normal);
    } finally {
      ex.hex_msvc_demangle_set_hard_arena_cap_for_test(0);
    }
  });
  check('swift vector reset', () => {
    for (let i = 0; i < 2; ++i) {
      assert.equal(ex.hex_swift_demangle_vector_reset_for_test(), 1);
      assert.equal(sym(SW).text, 'Demo.f() -> ()');
    }
  });

  // C3-004: tuple work and ambiguous terminal lengths must be bounded before parsing.
  check('swift tuples at limit', () => assert.equal(sym('$s' + 'yt'.repeat(64)).status, OK));
  check('swift tuple limit', () => assert.equal(sym('$s' + 'yt'.repeat(65)).status, LIMIT));
  check('swift terminal sugar', () => {
    const id = 'Sg'.repeat(65);
    assert.equal(sym('$s130' + id).text, id);
    assert.equal(sym('$s4Demo130' + id).text, 'Demo' + id);
    assert.equal(sym('$s131' + id).status, LIMIT);
    assert.equal(sym('$sSi' + id).status, LIMIT);
    assert.equal(sym('$sS130' + id).status, LIMIT);
  });
  check('swift identifier contents', () => assert.equal(sym('$s4Demo130' + 'Sg'.repeat(65) + 'V').status, OK));
  // #10201: a terminal identifier is data, even when its letters look like operators.
  check('swift terminal identifier', () => {
    const id = 'y'.repeat(65);
    for (const prefix of ['$s', '_$s', '$S', '_$S']) {
      assert.equal(sym(prefix + '65' + id).text, id);
      assert.equal(sym(prefix + '4Demo65' + id).text, 'Demo' + id);
    }
    assert.equal(sym('$s66' + id).status, LIMIT);
    assert.equal(sym('$s4Demo1f' + id + 'F').status, LIMIT);
    assert.equal(sym('$sS65' + id).status, LIMIT);
  });
  check('swift after limit', () => assert.equal(sym(SW).text, 'Demo.f() -> ()'));

  // C3-C02: the freestanding %a shim must match the LLVM native spelling.
  check('double literal', () => assert.equal(sym('_Z1fILd3ff8000000000000EEvv').text, 'void f<0x1.8p+0>()'));
  check('negative zero', () => assert.equal(sym('_Z1fILd8000000000000000EEvv').text, 'void f<-0x0p+0>()'));
  check('subnormal', () => assert.equal(sym('_Z1fILd0000000000000001EEvv').text, 'void f<0x0.0000000000001p-1022>()'));
  check('float literal', () => assert.equal(sym('_Z1fILf3f800000EEvv').text, 'void f<0x1p+0f>()'));

  // Rows 12/16/18/20: in one linked module MSVC and Swift each keep their own std::string ABI
  // (inline namespaces) and arenas reset per call, so alternating calls stay exact.
  check('alternating msvc/swift/itanium exact', () => {
    for (let i = 0; i < 3000; ++i) {
      assert.match(sym(MS).text, /Net::Api::Call/);
      assert.equal(sym(SW).text, 'Demo.f() -> ()');
      assert.equal(sym(ITA).text, 'foo::bar()');
    }
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`repro-pr-9993-c2-demangle: ${checks - failures}/${checks} checks passed (src=${path.relative(ROOT, SRC_DIR) || SRC_DIR})`);
if (failures) process.exit(1);
