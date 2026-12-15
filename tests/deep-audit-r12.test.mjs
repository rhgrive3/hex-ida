import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../js/words.js';
import {
  INSN_CLASS,
  classifyInsn,
  decodeRegUsage,
  isCallOrRet,
  isPauthBlr,
} from '../js/analysis/arm64-insn-bits.js';
import { closeFunctionOutput } from '../js/decompiler/c-output-closure.js';
import { parseTbd, tbdToSdkIrUnit } from '../js/analysis/types/core/tbd-parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../wasm/hex_engine.wasm');
const W = globalThis.Words;

const wasmBytes = fs.readFileSync(WASM_PATH);
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const ex = wasmInstance.exports;
if (typeof ex.hex_runtime_init === 'function') ex.hex_runtime_init();

function wasmMemoryAccessValid(word) {
  ex.hex_engine_scratch_reset();
  const outPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
  assert.ok(outPtr > 0);
  return ex.hex_arm64_memory_access(word >>> 0, outPtr) | 0;
}

function wasmPairedOffsetValid(word) {
  ex.hex_engine_scratch_reset();
  const outPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
  assert.ok(outPtr > 0);
  return ex.hex_arm64_paired_offset(word >>> 0, outPtr) | 0;
}

function wasmFingerprintSingleWord(word) {
  ex.hex_engine_scratch_reset();
  const bytesPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
  const outPtr = ex.hex_engine_scratch_alloc(128) >>> 0;
  assert.ok(bytesPtr > 0 && outPtr > 0);
  new DataView(ex.memory.buffer, bytesPtr, 4).setUint32(0, word >>> 0, true);
  const rc = ex.hex_fingerprint_arm64_func(bytesPtr, 4, outPtr) >>> 0;
  assert.ok(rc > 0);
  return new Uint8Array(ex.memory.buffer, outPtr, 128).slice();
}

describe('Round 12 deep audit regression tests', () => {
  it('wasm/hex_engine.wasm has zero external imports', () => {
    assert.deepEqual(WebAssembly.Module.imports(wasmModule), []);
  });

  describe('R12-T02-1: js/words.js <-> WASM arm64_decode.cpp single-transfer & PAuth parity', () => {
    const unallocatedSingleTransfers = [
      ['SIMD unsigned-offset scale=7 (0xFD800400)', 0xFD800400],
      ['int unsigned-offset opc=3,size=3 (0xF9C00400)', 0xF9C00400],
      ['reg-offset option<1>=0 (0xF8610802)', 0xF8610802],
      ['reg-offset PRFM option=000 (0xF8A10800)', 0xF8A10800],
      ['reg-offset SIMD scale=7 (0xFC817802)', 0xFC817802],
      ['pre-index PRFM unallocated (0xF8800C00)', 0xF8800C00],
      ['post-index PRFM unallocated (0xF8800400)', 0xF8800400],
      ['pre-index int opc=3,size=3 (0xF8C00C00)', 0xF8C00C00],
      ['pre-index SIMD scale=7 (0xFC800C00)', 0xFC800C00],
    ];

    for (const [label, word] of unallocatedSingleTransfers) {
      it(`rejects ${label} in both JS Words and WASM`, () => {
        const wasmKind = ex.hex_arm64_classify_word(word >>> 0) >>> 0;
        const jsKind = W.classifyWord(word >>> 0);
        assert.equal(wasmKind, 0, `WASM classifyWord should be OTHER for ${label}`);
        assert.equal(jsKind, W.KIND.OTHER, `JS classifyWord should be OTHER for ${label}`);
        assert.equal(wasmMemoryAccessValid(word), 0, `WASM memoryAccess should reject ${label}`);
        assert.equal(W.memoryAccess(word >>> 0), null, `JS memoryAccess should reject ${label}`);
        assert.equal(wasmPairedOffsetValid(word), 0, `WASM pairedOffset should reject ${label}`);
        assert.equal(W.pairedOffset(word >>> 0), null, `JS pairedOffset should reject ${label}`);
      });
    }

    it('accepts valid PRFUM, PRFM (immediate), PRFM (register option<1>=1), and LDR/STR in parity', () => {
      const validPrefetches = [
        0xF9800400, // PRFM PLDL1KEEP, [X0, #8]
        0xF8800000, // PRFUM PLDL1KEEP, [X0, #0]
        0xF8A16800, // PRFM PLDL1KEEP, [X0, X1] (option=011, bit14=1)
      ];
      for (const word of validPrefetches) {
        assert.equal(W.classifyWord(word), W.KIND.OTHER);
        assert.equal(ex.hex_arm64_classify_word(word >>> 0) >>> 0, 0);
        const ma = W.memoryAccess(word);
        assert.ok(ma && ma.prefetch === true && ma.load === false && ma.store === false);
        assert.notEqual(wasmMemoryAccessValid(word), 0);
      }
      assert.equal(W.isPrefetchRegister(0xF8A10800), false);
      assert.equal(W.isPrefetchRegister(0xF8A16800), true);
    });

    it('rejects unallocated PAuth BLRAAZ (Z=0, Rm!=31) and bad-op2 BRAA/BLRAA in JS & WASM', () => {
      const unallocatedPauth = [
        0xD63F0800, // Z=0, Rm=0 != 31
        0xD7200800, // BLRAA with op2=0 != 0x1F
        0xD7000800, // BRAA with op2=0 != 0x1F
      ];
      for (const word of unallocatedPauth) {
        assert.equal(W.isIndirectCall(word), false);
        assert.equal(W.isBr(word), false);
        assert.equal(W.classifyWord(word), W.KIND.OTHER);
        assert.equal(ex.hex_arm64_classify_word(word >>> 0) >>> 0, 0);
      }
      // Valid PAuth branches/calls still recognized
      assert.equal(W.isIndirectCall(0xD63F0A1F), true); // BLRAAZ X16
      assert.equal(W.isIndirectCall(0xD73F0A11), true); // BLRAA X16, X17
      assert.equal(W.isBr(0xD61F0A1F), true);           // BRAAZ X16
      assert.equal(W.isBr(0xD71F0A11), true);           // BRAA X16, X17
    });
  });

  describe('R12-T05-1 & R12-T05-2: arm64_insn_bits (JS + C++ WASM)', () => {
    it('classifies unallocated pre/post-index single transfers as OTHER in JS & WASM', () => {
      const words = [0xF8800C00, 0xF8800400, 0xF8C00C00, 0xFC800C00];
      const nopFp = wasmFingerprintSingleWord(0xD503201F); // NOP -> OTHER
      for (const w of words) {
        assert.equal(classifyInsn(w), INSN_CLASS.OTHER, `JS classifyInsn(0x${w.toString(16)})`);
        const fp = wasmFingerprintSingleWord(w);
        assert.deepEqual(fp, nopFp, `WASM fingerprint for unallocated 0x${w.toString(16)} should classify as OTHER`);
      }
      // Valid pre/post-index LDR/STR still classified properly
      assert.equal(classifyInsn(0xF8408401), INSN_CLASS.LOAD);  // LDR X1, [X0], #8
      assert.equal(classifyInsn(0xF8008C01), INSN_CLASS.STORE); // STR X1, [X0, #8]!
    });

    it('rejects unallocated BLRAAZ (Z=0, Rm!=31) and tracks Rm read on BLRAA/BLRAB (Z=1)', () => {
      assert.equal(isPauthBlr(0xD63F0800), false);
      assert.equal(isCallOrRet(0xD63F0800), false);
      assert.equal(classifyInsn(0xD63F0800), INSN_CLASS.OTHER);
      assert.equal(decodeRegUsage(0xD63F0800).isCall, false);

      // Valid BLRAAZ X16 (Z=0, Rm=31)
      assert.equal(isPauthBlr(0xD63F0A1F), true);
      assert.equal(isCallOrRet(0xD63F0A1F), true);
      assert.equal(classifyInsn(0xD63F0A1F), INSN_CLASS.CALL_IND);
      const uZ = decodeRegUsage(0xD63F0A1F);
      assert.equal(uZ.isCall, true);
      assert.equal(uZ.gpRead, (1 << 16) >>> 0);

      // Valid BLRAA X16, X17 (Z=1, Rn=16, Rm=17) -> must read BOTH X16 and X17
      assert.equal(isPauthBlr(0xD73F0A11), true);
      assert.equal(classifyInsn(0xD73F0A11), INSN_CLASS.CALL_IND);
      const uM = decodeRegUsage(0xD73F0A11);
      assert.equal(uM.isCall, true);
      assert.equal(uM.gpRead, ((1 << 16) | (1 << 17)) >>> 0);

      // Valid BLRAA X16, SP (Z=1, Rn=16, Rm=31) -> gpRead only X16 (bit 31 intentionally excluded)
      const uSp = decodeRegUsage(0xD73F0A1F);
      assert.equal(uSp.isCall, true);
      assert.equal(uSp.gpRead, (1 << 16) >>> 0);

      // WASM fingerprint confirms 0xD63F0800 is NOT CALL_IND (matches OTHER/NOP)
      const nopFp = wasmFingerprintSingleWord(0xD503201F);
      const badBlraazFp = wasmFingerprintSingleWord(0xD63F0800);
      assert.deepEqual(badBlraazFp, nopFp);
    });
  });

  describe('R12-T06-1: c-output-closure.js linear-time pointer-qualifier regexes (no ReDoS)', () => {
    it('processes pathological repeated-asterisk declarations in linear time (<200ms)', () => {
      const stars = '*'.repeat(60);
      const pathological = [
        `int64_t f(int ${stars}! a) {`,
        `  int ${stars}! x = 0;`,
        `  const int ${stars}! y = (int ${stars}!) x;`,
        '  return 0;',
        '}',
      ].join('\n');
      const t0 = performance.now();
      const out = closeFunctionOutput(pathological, { mode: 'clean' });
      const elapsed = performance.now() - t0;
      assert.equal(typeof out, 'string');
      assert.ok(elapsed < 200, `Expected linear time (<200ms), got ${elapsed.toFixed(1)}ms`);
    });
  });

  describe('R12-T09-1: tbd-parser.js handles >125k symbols without stack overflow', () => {
    it('parses a .tbd with 150,000 symbols without throwing RangeError', () => {
      const count = 150000;
      const syms = new Array(count);
      for (let i = 0; i < count; i++) syms[i] = `_sym_${i}`;
      const tbdText = [
        '--- !tapi-tbd',
        'tbd-version: 4',
        'targets: [ arm64-ios ]',
        'install-name: /usr/lib/libHugeTest.dylib',
        'exports:',
        '  - targets: [ arm64-ios ]',
        `    symbols: [ ${syms.join(', ')} ]`,
        '...',
      ].join('\n');
      const parsed = parseTbd(tbdText);
      assert.ok(parsed && Array.isArray(parsed.exportSlices));
      assert.equal(parsed.exportSlices.length, 1);
      assert.equal(parsed.exportSlices[0].symbols.length, count);
      assert.equal(parsed.symbols.length, count);
      assert.equal(parsed.symbols[0], '_sym_0');
      assert.equal(parsed.symbols[count - 1], `_sym_${count - 1}`);
    });
  });
});

it('#9993 161 malformed v5 JSON is distinguishable from an empty valid document', () => {
  for (const input of ['{', '{"main_library":', '[]']) {
    const result = parseTbd(input);
    assert.equal(result.tbdVersion, 0);
    assert.match(result.error, /Invalid TBD v5 JSON/);
    assert.deepEqual(result.symbols, []);
  }
  assert.equal(parseTbd('{}').tbdVersion,5);
  assert.equal(parseTbd('').tbdVersion,0);
});

it('#9993 161 keep valid text and data exports even when other fields are wrong shapes', () => {
  const info = parseTbd(JSON.stringify({main_library:{
    target_info:[null,{target:42},{target:'arm64-ios'}],
    install_names:[{name:88}],install_name:'/lib/safe.dylib',current_versions:{},compatibility_versions:[{version:[]}],
    swift_abi:[null],reexported_libraries:[null,{names:[2,'/base']}],
    exported_symbols:[null,{targets:[null,'arm64-ios'],text:{global:['_A',42],weak:['_W']},
      data:{global:['_B',null],objc_class:['View',{}],objc_ivar:['View.field'],objc_eh_type:['E'],weak:['_W']}}],
  }}));
  assert.deepEqual(info.targets,['arm64-ios']);
  assert.deepEqual(info.archs,['arm64']);
  assert.equal(info.installName,'/lib/safe.dylib');
  assert.equal(info.compatibilityVersion,'1.0.0');
  assert.equal(info.swiftAbiVersion,null);
  assert.deepEqual(info.symbols,['_A','_B']);
  assert.deepEqual(info.reExports,['/base']);
  assert.deepEqual(info.objcClasses,['View']);
  assert.deepEqual(info.objcIvars,['View.field']);
  assert.deepEqual(info.objcEhTypes,['E']);
  assert.deepEqual(tbdToSdkIrUnit(info).functions.map(f=>f.name),['A','B','W']);
});

it('#9993 161 nested YAML lists retain boundaries between ordinary slices and trailing library sections', () => {
  const p = parseTbd([
    '--- !tapi-tbd','tbd-version: 4',"install-name: '/path # version' # outer","targets:","  - arm64-ios",
    'exports:','  - symbols:','      - _a','      - _b # ignore','    objc-classes:','      - V',
    '  - symbols:',"      - '_c#d'",'reexported-libraries:','  - libraries:',"      - '/one'","      - '/two'",
  ].join('\n'));
  assert.equal(p.installName,'/path # version');
  assert.deepEqual(p.targets,['arm64-ios']);
  assert.deepEqual(p.exportSlices.map(s=>s.symbols),[['_a','_b'],['_c#d']]);
  assert.deepEqual(p.objcClasses,['V']);
  assert.deepEqual(p.reExports,['/one','/two']);
});

it('#9993 162 weak C symbols are included once and mangled prefixes are not trimmed',()=>{
  const mangled=['_Z1fv','__Z1gv','___Z1hv','_$s1f','_$S1g','_T01h'];
  const d=parseTbd('exports:\n  - symbols: [ _call, '+mangled.join(', ')+' ]\n    weak-def-symbols: [ _call, _second ]');
  assert.deepEqual(tbdToSdkIrUnit(d).functions.map(f=>f.name),['call',...mangled,'second']);
});

it('#9993 162 quoted brackets, hashes and indentation do not terminate the current list',()=>{
  const p=parseTbd("exports:\n  - targets: [ arm64-ios ]\n    symbols: [ '_a]#b', # ]\n               '_c', _d ]\n    weak-symbols:\n      - _e\n  - targets: [ arm64-macos ]\n    symbols: [ _f ]");
  assert.deepEqual(p.exportSlices[0].symbols,['_a]#b','_c','_d']);
  assert.deepEqual(p.exportSlices[1].symbols,['_f']);
  assert.deepEqual(p.weakDefSymbols,['_e']);
  assert.deepEqual(p.archs,['arm64']);
});

it('#9993 163 v5 exports inherit valid targets, preserve thread locals and avoid array roots',()=>{
  const d=parseTbd(JSON.stringify({
    main_library:[],install_name:'/fallback',target_info:[{target:'x86_64-macos'}],
    exported_symbols:[{targets:[],text:{thread_local:['_t']},data:{thread_local:['_u']}}],
  }));
  assert.equal(d.installName,'/fallback');
  assert.deepEqual(d.exportSlices[0].targets,['x86_64-macos']);
  assert.deepEqual(d.exportSlices[0].threadLocalSymbols,['_t','_u']);
});

it('#9993 163 YAML escapes and multiline quote state survive a literal closing bracket, comma and comment',()=>{
  const d=parseTbd([
    'exports:',"  - symbols: [ '_a''b,]', \"_x\\\"y\", '_line",
    "        # ] end', _last ] # not another symbol",
    "    objc-classes: [ Box ]",
  ].join('\n'));
  assert.deepEqual(d.symbols,["_a'b,]",'_x"y','_line # ] end','_last']);
  assert.deepEqual(d.objcClasses,['Box']);
});

it('#9993 163 indentless sequences preserve top-level targets, re-export groups and slice separation',()=>{
  const d=parseTbd([
    'targets:','- arm64-ios','exports:','- targets: [ arm64-ios ]','  symbols:',"  - '_one''s'",'- symbols: [ _two ]',
    'reexported-libraries:', '- libraries:', '  - /one', '- libraries:', '  - /two',
  ].join('\n'));
  assert.deepEqual(d.targets,['arm64-ios']);
  assert.deepEqual(d.exportSlices.map(s=>s.symbols),[["_one's"],['_two']]);
  assert.deepEqual(d.reExports,['/one','/two']);
});
