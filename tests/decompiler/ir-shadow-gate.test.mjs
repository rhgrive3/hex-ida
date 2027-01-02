import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFixtureC } from '../../tools/decompiler/quality/fixture-c-oracle.mjs';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HEX_EMIT_FLAG_IR_SHADOW,
  computeQualityMetrics,
} from '../../tools/decompiler/golden-snapshot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const GOLDEN_SCRIPT = path.join(REPO_ROOT, 'tools/decompiler/golden-snapshot.mjs');
const MANIFEST_PATH = path.join(REPO_ROOT, 'tests/fixtures/decomp-golden/manifest.json');

function runGoldenSnapshot(args) {
  return execFileSync(process.execPath, [GOLDEN_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function assertNonNegativeInt(val, label) {
  assert.equal(typeof val, 'number', `${label}: expected number`);
  assert.ok(Number.isInteger(val) && val >= 0, `${label}: expected non-negative integer, got ${val}`);
}

function assertTierGroupSchema(group, label, shadowExportPresent) {
  assert.ok(group && typeof group === 'object', `${label}: expected object`);
  assert.ok(Array.isArray(group.tiers) && group.tiers.length > 0, `${label}.tiers: expected non-empty array`);
  assertNonNegativeInt(group.function_count, `${label}.function_count`);
  assertNonNegativeInt(group.shadow_attempted, `${label}.shadow_attempted`);
  assertNonNegativeInt(group.shadow_succeeded, `${label}.shadow_succeeded`);
  assert.ok(
    group.shadow_succeeded <= group.shadow_attempted,
    `${label}: shadow_succeeded (${group.shadow_succeeded}) must be <= shadow_attempted (${group.shadow_attempted})`,
  );
  if (!shadowExportPresent) {
    assert.equal(group.shadow_attempted, 0, `${label}: shadow_attempted should be 0 when unexported`);
    assert.equal(group.shadow_succeeded, 0, `${label}: shadow_succeeded should be 0 when unexported`);
    assert.equal(group.shadow_success_rate, null, `${label}: shadow_success_rate should be null when unexported`);
  } else if (group.shadow_attempted === 0) {
    assert.equal(group.shadow_success_rate, null, `${label}: shadow_success_rate should be null when attempted=0`);
  } else {
    assert.equal(typeof group.shadow_success_rate, 'number', `${label}: shadow_success_rate should be number`);
    assert.ok(
      group.shadow_success_rate >= 0 && group.shadow_success_rate <= 1,
      `${label}: shadow_success_rate must be in [0, 1]`,
    );
  }
}

// PR #10308. The two changed byte snapshots must also preserve actual
// memory effects. In particular the previous plain uint64_t dereference
// miscompiled the pointer-slot roundtrip under strict aliasing at -O2
// on GCC and Clang (and AArch64 GCC). Keep the original golden verifier.
test('golden memory fixtures preserve the complete caller buffer and aliases', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const fixture = id => {
    const f = manifest.functions.find(row => row.id === id);
    assert.ok(f, id);
    const result = wasmDecompileArm64Function({ words: f.words_hex.map(Number),
      baseAddr: BigInt(f.base), funcName: f.name, emitFlags: f.emit_flags });
    assert.ok(result?.pseudocode, id);
    assert.equal(result.emitterId, 1, id);
    assert.equal(result.lossFlags, 0, id);
    assert.equal(result.partial, false, id);
    return result.pseudocode;
  };
  assertFixtureC(fixture('p01_memory_01_threaded_int_entry'), `
int main(int argc,char **argv) {
  (void)argv;
  const uint64_t inputs[]={0,1,UINT64_MAX,0x8000000000000000ULL,0x0123456789abcdefULL};
  for (unsigned i=0;i<5;++i) {
    _Alignas(16) unsigned char buffer[48], ref[48];
    memset(buffer,0xa5,sizeof buffer);memcpy(ref,buffer,sizeof ref);
    uint64_t want=0x2000u^(argc>1?1u:0u);memcpy(ref+16,&want,8);
    entry(inputs[i],buffer+16);
    if(memcmp(buffer,ref,sizeof ref))return 1;
  }
  return 0;
}`, 'golden threaded stack entry');
  assertFixtureC(fixture('p01_memory_02_copy_word'), `
_Static_assert(sizeof(void*)==sizeof(uint64_t),"64-bit fixture");
__attribute__((noinline)) static int typed_slot(int **out,uint64_t *slot,uint64_t *value) {
  *out=0;copy_word(value,slot);return *out!=0;
}
int main(int argc,char **argv) {
  (void)argv;
  const uint64_t inputs[]={0,1,UINT64_MAX,0x8000000000000000ULL,0x0123456789abcdefULL};
  for(unsigned i=0;i<5;++i) {
    for(unsigned a=0;a<3;++a)for(unsigned b=0;b<3;++b) {
      uint64_t values[]={7,19,31},ref[3];values[a]=inputs[i];memcpy(ref,values,sizeof ref);
      ref[b]=inputs[i]^(argc>1?1u:0u);copy_word(&values[a],&values[b]);
      if(memcmp(ref,values,sizeof ref))return 1;
    }
  }
  int object=42;int *want=&object,*out=0;uint64_t bits;memcpy(&bits,&want,8);
  if(!typed_slot(&out,(uint64_t*)(void*)&out,&bits)||out!=want)return 2;
  return 0;
}`, 'golden word copy: pointer storage is not a uint64_t object');
});

// PR #10323. BL writes X0 but the following load restores the saved
// result. Only the unreferenced local may disappear. Keep the loss flag
// for calls with incomplete ABI information and check the observable calls.
test('unused BL results preserve arguments, effects, order and the saved return value', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const fixture = id => {
    const f = manifest.functions.find(row => row.id === id);
    assert.ok(f, id);
    const r = wasmDecompileArm64Function({ words:f.words_hex.map(Number),
      baseAddr:BigInt(f.base), funcName:f.name, emitFlags:f.emit_flags });
    assert.equal(r?.emitterId, 1, id);
    assert.equal(r.lossFlags, 2, id);
    assert.equal(r.partial, true, id);
    return r.pseudocode;
  };
  const damage = fixture('p07_frame_branch_bl_01_apply_damage');
  const main = fixture('p08_frame_multicall_01_main');
  assert.doesNotMatch(damage, /\buint64_t v19;/);
  assert.doesNotMatch(main, /\buint64_t v(?:10|14);/);
  assertFixtureC(damage, `
unsigned char unk_100000000[1461];
static unsigned calls, wrong;
static uint32_t *hp, expected;
uint64_t sub_10000053C(void *p) {
  ++calls;
  if (p != unk_100000000 + 1460 || *hp != expected) wrong = 1;
  return UINT64_MAX;
}
int main(int argc, char **argv) {
  (void)argv;
  const uint32_t cases[][4] = {
    {100, 3, 7, 79}, {21, 3, 7, 0}, {15, 3, 7, 0},
    {0, 1, 0x80000000u, 0}, {1, 0xffffffffu, 2, 3}
  };
  for (unsigned i=0; i<5; ++i) {
    uint32_t buf[12] = {0}, ref[12];
    buf[8]=cases[i][0]; buf[9]=cases[i][1]; hp=&buf[8];
    memcpy(ref,buf,sizeof ref);
    expected=ref[8]=cases[i][3];
    uint32_t got=apply_damage(buf,cases[i][2],0);
    if (wrong || calls!=i+1 || memcmp(buf,ref,sizeof ref) ||
        got!=(expected^(argc>1))) return 1;
  }
  return 0;
}`, 'clamp and notification after the word store');
  assertFixtureC(main, `
static unsigned next, wrong;
uint64_t __hex_entry_register(uint32_t reg) { return reg; }
uint32_t sub_100000440(int a,int b) {
  if (next++!=0 || a!=3 || b!=4) wrong=1;
  return 0xfffffffbu;
}
uint32_t sub_100000450(int n) {
  if (next++!=1 || n!=10) wrong=1;
  return 12;
}
uint64_t sub_100000474(uint32_t sum,uint32_t saved) {
  if (next++!=2 || sum!=7 || saved!=0xfffffffbu) wrong=1;
  return 42;
}
uint64_t sub_100000490(uint8_t *buf,int n) {
  if (next++!=3 || n!=7 || !buf) wrong=1;
  return 99;
}
int main(int argc,char **argv) {
  (void)argv;
  uint32_t got=_main(0,0,0);
  return wrong || next!=4 || got!=(7u^(argc>1));
}`, 'four ordered calls and saved 32-bit sum');
});

test('HEX_EMIT_FLAG_IR_SHADOW equals 256 (1 << 8)', () => {
  assert.equal(HEX_EMIT_FLAG_IR_SHADOW, 256);
  assert.equal(HEX_EMIT_FLAG_IR_SHADOW, 1 << 8);
});

test('golden-snapshot.mjs --verify passes 45/45 without mutating manifest.json', () => {
  const beforeHash = sha256File(MANIFEST_PATH);
  const stdout = runGoldenSnapshot(['--verify']);
  const afterHash = sha256File(MANIFEST_PATH);

  assert.equal(afterHash, beforeHash, 'manifest.json must remain untouched by --verify');
  assert.match(stdout, /\[golden-snapshot\] VERIFY PASS: 45 functions/);
  assert.match(stdout, /determinism \(2x run byte match\): 45\/45 \(100\.0%\)/);
});

test('golden-snapshot.mjs --verify --shadow-report passes, produces valid schema, and is byte-deterministic across 2 runs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ir-shadow-gate-'));
  const reportPath1 = path.join(tmpDir, 'shadow-report-1.json');
  const reportPath2 = path.join(tmpDir, 'shadow-report-2.json');
  const manifestBefore = sha256File(MANIFEST_PATH);

  try {
    const stdout1 = runGoldenSnapshot(['--verify', '--shadow-report', reportPath1]);
    const stdout2 = runGoldenSnapshot(['--verify', '--shadow-report', reportPath2]);

    assert.match(stdout1, /\[golden-snapshot\] VERIFY PASS: 45 functions/);
    assert.match(stdout2, /\[golden-snapshot\] VERIFY PASS: 45 functions/);
    assert.equal(sha256File(MANIFEST_PATH), manifestBefore, 'manifest.json must remain untouched');

    assert.ok(fs.existsSync(reportPath1), 'first shadow report file must exist');
    assert.ok(fs.existsSync(reportPath2), 'second shadow report file must exist');

    const raw1 = fs.readFileSync(reportPath1);
    const raw2 = fs.readFileSync(reportPath2);
    assert.equal(
      Buffer.compare(raw1, raw2),
      0,
      'shadow report JSON must be byte-for-byte deterministic across 2 runs',
    );

    const report = JSON.parse(raw1.toString('utf8'));

    // Top-level schema
    assert.equal(report.schema_version, 1);
    assert.equal(report.arch, 'arm64');
    assert.equal(report.engine_entry, 'hex_engine_decompile_arm64');
    assert.equal(report.shadow_flag, 256);
    assert.equal(typeof report.tier_export_present, 'boolean');
    assert.equal(typeof report.shadow_export_present, 'boolean');
    assert.equal(report.function_count, 45);
    assert.equal(report.g8_byte_identical, true, 'G8: shadow flag must not alter emitted bytes');
    assert.equal(report.g8_mismatch_count, 0);

    // Tier groups schema (kPasses[0..11], general, etc.)
    assert.ok(report.tier_groups && typeof report.tier_groups === 'object');
    assertTierGroupSchema(report.tier_groups.t0, 'tier_groups.t0', report.shadow_export_present);
    assertTierGroupSchema(
      report.tier_groups.kPasses_0_11,
      'tier_groups.kPasses_0_11',
      report.shadow_export_present,
    );
    assertTierGroupSchema(
      report.tier_groups.ir_pipeline,
      'tier_groups.ir_pipeline',
      report.shadow_export_present,
    );
    assertTierGroupSchema(
      report.tier_groups.general,
      'tier_groups.general',
      report.shadow_export_present,
    );
    assertTierGroupSchema(report.tier_groups.all, 'tier_groups.all', report.shadow_export_present);

    assert.deepEqual(report.tier_groups.kPasses_0_11.tiers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(report.tier_groups.general.tiers, [14]);
    assert.equal(
      report.tier_groups.t0.function_count +
        report.tier_groups.kPasses_0_11.function_count +
        report.tier_groups.ir_pipeline.function_count +
        report.tier_groups.general.function_count,
      45,
      'tier group counts must partition all 45 golden functions',
    );
    assert.equal(report.tier_groups.all.function_count, 45);

    // Per-tier breakdown
    assert.ok(Array.isArray(report.by_tier) && report.by_tier.length >= 15);
    let tierCountSum = 0;
    for (const row of report.by_tier) {
      assertNonNegativeInt(row.tier, 'by_tier.tier');
      assert.equal(typeof row.tier_name, 'string');
      assertNonNegativeInt(row.function_count, `by_tier[${row.tier}].function_count`);
      assertNonNegativeInt(row.shadow_attempted, `by_tier[${row.tier}].shadow_attempted`);
      assertNonNegativeInt(row.shadow_succeeded, `by_tier[${row.tier}].shadow_succeeded`);
      tierCountSum += row.function_count;
    }
    assert.equal(tierCountSum, 45);

    // Per-function records & quality metric aggregation
    assert.ok(Array.isArray(report.functions) && report.functions.length === 45);
    const sumQuality = {
      goto_count: 0,
      cast_count: 0,
      line_count: 0,
      unknown_insn_count: 0,
    };

    for (const fn of report.functions) {
      assert.equal(typeof fn.id, 'string');
      assert.equal(typeof fn.name, 'string');
      assert.equal(typeof fn.target_path, 'string');
      assert.equal(typeof fn.tier_name, 'string');
      assert.equal(fn.g8_byte_identical, true, `${fn.id}: G8 byte-identical required`);
      assert.equal(
        fn.shadow_emit_flags,
        ((fn.emit_flags | HEX_EMIT_FLAG_IR_SHADOW) >>> 0),
        `${fn.id}: shadow_emit_flags must include HEX_EMIT_FLAG_IR_SHADOW (256)`,
      );
      assert.match(fn.output_sha256, /^[0-9a-f]{64}$/);
      assertNonNegativeInt(fn.output_bytes, `${fn.id}.output_bytes`);
      assert.ok(fn.output_bytes > 0, `${fn.id}.output_bytes must be > 0`);

      assert.ok(fn.quality && typeof fn.quality === 'object', `${fn.id}.quality must exist`);
      assertNonNegativeInt(fn.quality.goto_count, `${fn.id}.quality.goto_count`);
      assertNonNegativeInt(fn.quality.cast_count, `${fn.id}.quality.cast_count`);
      assertNonNegativeInt(fn.quality.line_count, `${fn.id}.quality.line_count`);
      assert.ok(fn.quality.line_count > 0, `${fn.id}.quality.line_count must be > 0`);
      assertNonNegativeInt(fn.quality.unknown_insn_count, `${fn.id}.quality.unknown_insn_count`);

      sumQuality.goto_count += fn.quality.goto_count;
      sumQuality.cast_count += fn.quality.cast_count;
      sumQuality.line_count += fn.quality.line_count;
      sumQuality.unknown_insn_count += fn.quality.unknown_insn_count;
    }

    assert.deepEqual(
      report.quality_totals,
      sumQuality,
      'quality_totals must equal exact sum across all 45 functions',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeQualityMetrics counts goto, casts, lines, and __asm/UDF accurately while ignoring comments and prototypes', () => {
  assert.deepEqual(computeQualityMetrics(''), {
    goto_count: 0,
    cast_count: 0,
    line_count: 0,
    unknown_insn_count: 0,
  });

  const sample = [
    'typedef __UINT64_TYPE__ uint64;',
    'extern double sqrt(double);',
    'void demo(void)',
    '{',
    '    /* goto fake_label; (uint64)fake */',
    '    uint64 x = (uint64)a1 + (int32_t)a2;',
    '    uint32_t y = *(uint32_t *)ptr;',
    '    if (x == 0) goto L_exit;',
    '    __asm("svc #0");',
    '    UDF(0xdeadbeef);',
    'L_exit:',
    '    return;',
    '}',
  ].join('\n');

  assert.deepEqual(computeQualityMetrics(sample), {
    goto_count: 1,
    cast_count: 3,
    line_count: 13,
    unknown_insn_count: 2,
  });
});
