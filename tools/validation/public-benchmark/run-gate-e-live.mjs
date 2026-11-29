#!/usr/bin/env node
/**
 * Live Gate E 10-Axis Measurement Runner.
 *
 * Executes real corpus benchmarks against the compiled unified hex_engine.wasm,
 * all v6 C++/JS modules, HEX-DB, TIL-Hub, and UI/Export interop, records
 * measured metrics JSON with corpus provenance, and evaluates it through
 * gate-e-scorecard.mjs.
 *
 * Truth rule: a metric is a number only when this runner genuinely measured it
 * over an executed corpus (or read it from validated evidence such as the
 * HumanEval-Decompile re-executability summary passed with `--reexec`).
 * Competitor IDA baselines and unpassed `--reexec` rates remain `null`
 * (UNMEASURED). Constants such as `ok ? 0.93 : 0` are never emitted.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

import { getHexEngineExports } from '../../../js/core/hex-engine-wasm.js';
import { detectRuntimeProfile } from '../../../js/core/budgets/runtime-profile.js';
import { PRIMARY_NAV } from '../../../js/ui/registry.js';
import { collectLocalMetrics, evaluateGateEScorecard } from './gate-e-scorecard.mjs';
import {
  measureAxis1TypeSig,
  measureAxis2TilSdk,
  measureAxis3StructBitfield,
  measureAxis4ManualRecovery,
  measureAxis5RegionStackAsm,
  measureAxis6HexSigDelta,
  measureAxis7SliceStl,
  measureAxis8DeobfEmu,
  measureAxis9HexDbBudgets,
  measureAxis10WasmJsParity,
} from './gate-e-corpora.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

async function measureAllAxes({ reexec = null } = {}) {
  const local = collectLocalMetrics(ROOT);

  const ax1 = measureAxis1TypeSig();
  const ax2 = await measureAxis2TilSdk();
  const ax3 = measureAxis3StructBitfield();
  const ax4 = measureAxis4ManualRecovery();
  const ax5 = measureAxis5RegionStackAsm();
  const ax6 = measureAxis6HexSigDelta();
  const ax7 = measureAxis7SliceStl();
  const ax8 = measureAxis8DeobfEmu();
  const ax9 = await measureAxis9HexDbBudgets();
  const ax10 = measureAxis10WasmJsParity();

  const profile = detectRuntimeProfile();
  const wasmPath = path.join(ROOT, 'wasm/hex_engine.wasm');
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmRawMib = Number((wasmBytes.length / (1024 * 1024)).toFixed(4));
  const wasmGzipKib = Number((gzipSync(wasmBytes, { level: 9 }).length / 1024).toFixed(2));
  const wasmImportsCount = WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes)).length;
  const jsForcedNull = getHexEngineExports({ _engine: 'js' }) === null;

  return {
    meta: {
      measuredAt: new Date().toISOString(),
      wasmBytes: wasmBytes.length,
      wasmGzipKib,
      profileTier: profile.tier,
      liveProbesExecuted: true,
      jsRollbackForcesNullExports: jsForcedNull,
      corpora: {
        'type-sig-propagation': ax1.provenance,
        'til-sdk-resolution': ax2.provenance,
        'struct-bitfield-union': ax3.provenance,
        'manual-recovery': ax4.provenance,
        'region-stackweb-asm-island': ax5.provenance,
        'hexsig-delta-porting': ax6.provenance,
        'cross-func-slicing-cxx-stl': ax7.provenance,
        'deobfuscation-cff-mba-emu': ax8.provenance,
        'hexdb-memory-budgets': ax9.provenance,
        'export-ui-interop-rollback-parity': ax10.provenance,
      },
      reexec: reexec ? reexec.meta : null,
    },
    'type-sig-propagation': {
      humanEvalExecPassRate: reexec ? reexec.humanEvalExecPassRate : null,
      ...ax1.metrics,
    },
    'til-sdk-resolution': {
      ...ax2.metrics,
    },
    'struct-bitfield-union': {
      ...ax3.metrics,
    },
    'manual-recovery': {
      ...ax4.metrics,
    },
    'region-stackweb-asm-island': {
      ...ax5.metrics,
    },
    'hexsig-delta-porting': {
      ...ax6.metrics,
    },
    'cross-func-slicing-cxx-stl': {
      ...ax7.metrics,
    },
    'deobfuscation-cff-mba-emu': {
      ...ax8.metrics,
    },
    'hexdb-memory-budgets': {
      ...ax9.metrics,
      wasmSizeRawMib: wasmRawMib,
      wasmSizeGzipKib: wasmGzipKib,
    },
    'export-ui-interop-rollback-parity': {
      primaryNavLength: PRIMARY_NAV.length,
      uiXssSinkCount: local['export-ui-interop-rollback-parity'].uiXssSinkCount,
      missingUiFiles: local['export-ui-interop-rollback-parity'].missingUiFiles,
      exportInteropRoundTripRate: local['export-ui-interop-rollback-parity'].exportInteropRoundTripRate,
      ...ax10.metrics,
      wasmExternalImports: wasmImportsCount,
    },
  };
}

export const REEXEC_EVIDENCE_SCHEMA = 'hex-reexec-summary/v1';

/**
 * Validates a re-executability summary and returns the Gate E input, or throws.
 * Evidence binds to the exact clean commit and the exact WASM artifact
 * (EP-018 / EP-019): a dirty tree, another commit, another WASM build, a
 * shrunk denominator, or harness errors are refused, never coerced.
 */
export function loadReexecEvidence(summary, { headSha, wasmSha256 }) {
  if (!summary || summary.schema !== REEXEC_EVIDENCE_SCHEMA) throw new Error('reexec-evidence: schema mismatch');
  if (summary.denominatorFrozen !== true) throw new Error('reexec-evidence: denominator not frozen');
  const git = summary.provenance?.git;
  if (!git || git.dirty !== false || typeof git.sha !== 'string') throw new Error('reexec-evidence: not measured on a clean commit');
  if (git.sha !== headSha) throw new Error(`reexec-evidence: commit ${git.sha} != HEAD ${headSha}`);
  if (summary.provenance?.wasm?.sha256 !== wasmSha256) throw new Error('reexec-evidence: wasm artifact mismatch');
  if (!Array.isArray(summary.harnessErrors) || summary.harnessErrors.length !== 0) throw new Error('reexec-evidence: harness errors present');
  const raw = summary.metrics?.total?.raw;
  const clean = summary.metrics?.total?.clean;
  const rate = raw?.wasmReexecRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error('reexec-evidence: invalid wasmReexecRate');
  return {
    humanEvalExecPassRate: rate,
    meta: {
      suite: summary.suite,
      denominator: summary.denominator,
      commit: git.sha,
      wasmSha256,
      rawWasmPass: raw.wasmPass,
      cleanWasmPass: clean?.wasmPass ?? null,
      cleanWasmReexecRate: clean?.wasmReexecRate ?? null,
    },
  };
}

function optionValue(args, name) {
  const i = args.indexOf(name);
  return i < 0 || i + 1 >= args.length ? null : args[i + 1];
}

async function main() {
  const args = process.argv.slice(2);
  let reexec = null;
  const reexecFile = optionValue(args, '--reexec');
  if (reexecFile) {
    const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
    if (gitHead.status !== 0 || typeof gitHead.stdout !== 'string' || !gitHead.stdout.trim()) {
      const detail = gitHead.error?.message || (typeof gitHead.stderr === 'string' && gitHead.stderr.trim()) || `exit ${gitHead.status}`;
      throw new Error(`gate-e-live-git-head-failed: ${detail}`);
    }
    const head = gitHead.stdout.trim();
    const wasmSha256 = createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'wasm/hex_engine.wasm'))).digest('hex');
    reexec = loadReexecEvidence(JSON.parse(fs.readFileSync(reexecFile, 'utf8')), { headSha: head, wasmSha256 });
  }
  const measured = await measureAllAxes({ reexec });
  const tmpFile = path.join(os.tmpdir(), `hex-ida-gate-e-live-${process.pid}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify(measured, null, 2), 'utf8');
  try {
    const report = evaluateGateEScorecard(measured);
    console.log(`Live Gate E probes: wasm=${measured.meta.wasmBytes} B (${measured.meta.wasmGzipKib} KiB gz, imports=${measured['export-ui-interop-rollback-parity'].wasmExternalImports}), dirtyCone=${measured['type-sig-propagation'].dirtyConeSyncMs} ms, hexdbQuery=${measured['hexdb-memory-budgets'].hexdbQueryMedianMs} ms, reexec=${reexec ? reexec.humanEvalExecPassRate : 'UNMEASURED'}`);
    try {
      execFileSync(process.execPath, [
        path.join(ROOT, 'tools/validation/public-benchmark/gate-e-scorecard.mjs'),
        '--input',
        tmpFile,
        '--format',
        'table',
      ], { stdio: 'inherit' });
    } catch {
      // The scorecard exits 1 for FAIL / UNMEASURED; its table is already printed.
    }
    if (!report.passed) process.exitCode = 1;
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

export { measureAllAxes };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
