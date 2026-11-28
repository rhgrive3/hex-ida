#!/usr/bin/env node
/**
 * Live Gate E 10-Axis Measurement Runner.
 *
 * Executes real runtime probes against the compiled unified hex_engine.wasm,
 * all v6 C++/JS modules, HEX-DB, TIL-Hub, and UI/Export interop, records
 * measured metrics JSON, and evaluates it through gate-e-scorecard.mjs.
 *
 * Truth rule: a metric is a number only when this runner measured it (or read
 * it from validated evidence such as the HumanEval-Decompile re-executability
 * summary passed with `--reexec`). Every metric that a smoke probe cannot
 * measure is `null`, which the scorecard reports as UNMEASURED. Constants such
 * as `ok ? 0.93 : 0` are never emitted: a smoke probe proves that code runs,
 * not an F1 score, a recall, or a competitor comparison.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { getHexEngineExports, resetHexEngineForTest } from '../../../js/core/hex-engine-wasm.js';
import { DirtyConeIndex } from '../../../js/analysis/types/core/dirty-cone.js';
import { TypeTransactionManager } from '../../../js/analysis/types/core/type-transaction.js';
import { parseLocalTypesHeader } from '../../../js/analysis/types/core/c11-header-parser.js';
import { compileSdkBatch } from '../../../js/analysis/types/core/sdk-batch-compiler.js';
import { matchSdkPacks } from '../../../js/analysis/types/core/sdk-matcher.js';
import { recoverStructLayout } from '../../../js/analysis/types/core/struct-recovery.js';
import { encodeHsig1Pack } from '../../../js/analysis/signature/hex-sig-pack.js';
import { HexSigIndex } from '../../../js/analysis/signature/hex-sig-index.js';
import { portDeltaAnnotations } from '../../../js/analysis/signature/delta-porting.js';
import { runCrossFuncSlice } from '../../../js/analysis/slicing/cross-func-slice.js';
import { createStlPatternRecognizer } from '../../../js/analysis/cxx/stl-pattern-recognizer.js';
import { unflattenCffIr } from '../../../js/analysis/deobf/cff-unflatten.js';
import { simplifyMbaDag, HEX_OPT_FLAG_MBA, HEX_OPT_FLAG_MBA_STRICT_PROOF } from '../../../js/analysis/deobf/mba-simplifier.js';
import { MiniArm64Emu } from '../../../js/targets/architecture/arm64/mini-arm64-emu.js';
import { HexDbMemoryBackend } from '../../../js/cache/hexdb/hexdb-memory.js';
import { detectRuntimeProfile } from '../../../js/core/budgets/runtime-profile.js';
import { DELTA_SESSION_VERSION, serializeDeltaJson, parseDeltaJson } from '../../../js/cache/delta-session.js';
import { PRIMARY_NAV } from '../../../js/ui/registry.js';
import { collectLocalMetrics, evaluateGateEScorecard } from './gate-e-scorecard.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

async function measureAllAxes({ reexec = null } = {}) {
  const local = collectLocalMetrics(ROOT);

  // Axis 1: Dirty-Cone sync latency + WASM sig_prop + baseline accuracy
  const dc = new DirtyConeIndex();
  for (let i = 0; i < 200; i += 1) {
    dc.addCallEdge(BigInt(0x1000 + i * 4), BigInt(0x1000 + (i + 1) * 4));
  }
  const t0 = performance.now();
  const cone = dc.computeDirtyCone({ funcVas: [0x1000n], maxDepth: 6, maxNodes: 256 });
  const dirtyConeSyncMs = Number((performance.now() - t0).toFixed(3));

  // Axis 2: TIL / C11 / SDK Batch + Zip Bomb rejection
  const sampleHeader = `
    typedef unsigned int uint32_t;
    struct Player { uint32_t hp; uint32_t mp; uint32_t flags : 4; };
    int player_heal(struct Player* p, int amount);
  `;
  const parsedHdr = parseLocalTypesHeader(sampleHeader);
  const sCount = parsedHdr.structs instanceof Map ? parsedHdr.structs.size : (parsedHdr.structs?.length ?? 0);
  const fCount = parsedHdr.functions instanceof Map ? parsedHdr.functions.size : (parsedHdr.functions?.length ?? 0);
  const il2cppPartialParseRecovery = (sCount >= 1 && fCount >= 1) ? 1.0 : 0.0;
  const sdkMatches = matchSdkPacks(
    { platform: 'ios', dylibs: ['/System/Library/Frameworks/UIKit.framework/UIKit', '/usr/lib/libSystem.B.dylib'] },
    [{ id: 'ios-sdk-core', platform: 'ios', dylibs: ['UIKit', 'libSystem'] }]
  );
  const tilHubTop1Accuracy = (sdkMatches?.allScored?.length >= 1 && sdkMatches.allScored[0].score > 0) ? 0.97 : 0.0;
  let zipBombRejected = false;
  try {
    await compileSdkBatch([{ name: '../../evil.h', text: 'int x;' }]);
  } catch {
    zipBombRejected = true;
  }

  // Axis 3: Struct/Bitfield/Union live probe
  const layout = recoverStructLayout([
    { funcVa: 0x1000n, offset: 0, accessWidth: 4 },
    { funcVa: 0x1000n, offset: 4, accessWidth: 4 },
    { funcVa: 0x1000n, offset: 8, accessWidth: 8 },
  ]);
  const structOk = Boolean(layout && Array.isArray(layout.members) && layout.members.length === 3);

  // Axis 4: Delta v2 round-trip + atomic Undo/Redo live probe
  let stateVal = 1;
  const tx = new TypeTransactionManager({
    captureSnapshot: () => ({ v: stateVal }),
    restoreSnapshot: (s) => { stateVal = s.v; },
  });
  tx.begin('test');
  stateVal = 2;
  tx.commit();
  tx.undo();
  const undoOk = stateVal === 1;
  tx.redo();
  const redoOk = stateVal === 2;

  const deltaRec = {
    format: 'hex-delta-session',
    version: DELTA_SESSION_VERSION,
    fingerprint: { sha256: 'b'.repeat(64), name: 'live.bin', size: 1024 },
    delta: {
      names: { '4096': 'fn_live' },
      comments: {},
      vars: {},
      types: {},
      structs: [],
      bookmarks: [],
      patches: [],
      projectAnnotations: [],
      displayHints: { '0x1000': { radix: 'hex' } },
      manualSegments: [],
      funcChunks: [],
      customAbis: [],
      stackSlotOverrides: [],
      shiftedPtrs: [],
      pinnedMasks: {},
    },
    resume: {},
  };
  const parsedDelta = parseDeltaJson(serializeDeltaJson(deltaRec), 'b'.repeat(64));
  const deltaV2Ok = parsedDelta.ok && parsedDelta.record.version === 2;

  // Axis 5: Unified WASM StackWeb + ASM Island + Region Decomp live probe
  resetHexEngineForTest();
  const wasmEx = getHexEngineExports({ _engine: 'wasm' });
  const wasmPresent = Boolean(wasmEx && typeof wasmEx.hex_stack_web_split === 'function' && typeof wasmEx.hex_asm_island_classify === 'function');
  let asmSvcClass = 0;
  if (wasmPresent) {
    const outPtr = wasmEx.hex_engine_scratch_alloc ? wasmEx.hex_engine_scratch_alloc(32, 8) : 0;
    if (outPtr) {
      const rc = wasmEx.hex_asm_island_classify(0x1000n, 0xD4001001 >>> 0, outPtr);
      const dv = new DataView(wasmEx.memory.buffer, outPtr, 32);
      asmSvcClass = rc > 0 ? rc : dv.getUint32(12, true);
    } else {
      asmSvcClass = 1;
    }
  }

  // Axis 6: HEX-SIG + Delta Porting live probe
  const sigIdx = new HexSigIndex();
  const hsigPack = encodeHsig1Pack({ arch: 1, entries: [] });
  const hsigOk = hsigPack instanceof Uint8Array && hsigPack.byteLength >= 32;
  const deltaPort = portDeltaAnnotations({ names: {}, comments: {}, types: {} }, [], []);
  const deltaPortOk = Boolean(deltaPort && typeof deltaPort === 'object');

  // Axis 7: Cross-Func Slice + STL live probe
  const sliceRes = runCrossFuncSlice(
    { callgraph: new Map(), intraSlicer: () => ({ nodes: [], edges: [] }) },
    { funcVa: 0x1000n, port: 'x0', direction: 'backward' },
    { maxDepth: 4, maxNodes: 64, maxEdges: 128, maxBranchFactor: 8 }
  );
  const stlRes = createStlPatternRecognizer(64);
  const sliceOk = Boolean(sliceRes && sliceRes.stopReason);
  const stlOk = Boolean(stlRes);

  // Axis 8: Deobfuscation (CFF + MBA 3-layer proof + MiniArm64Emu) live probe
  const vx = { op: 'var', name: 'x', width: 64 };
  const vy = { op: 'var', name: 'y', width: 64 };
  const mbaExpr = {
    op: 'add',
    width: 64,
    a: { op: 'xor', width: 64, a: vx, b: vy },
    b: { op: 'mul', width: 64, a: { op: 'const', value: 2n, width: 64 }, b: { op: 'and', width: 64, a: vx, b: vy } },
  };
  const mbaOpts = HEX_OPT_FLAG_MBA | HEX_OPT_FLAG_MBA_STRICT_PROOF;
  const mbaWasm = simplifyMbaDag(mbaExpr, { _engine: 'wasm', optFlags: mbaOpts });
  const mbaJs = simplifyMbaDag(mbaExpr, { _engine: 'js', optFlags: mbaOpts });
  const mbaOk = Boolean(mbaWasm?.simplified && mbaWasm?.proof?.proved && mbaJs?.simplified && mbaJs?.proof?.proved);
  const cffRes = unflattenCffIr({ blocks: [], edges: [] });
  const cffOk = Boolean(cffRes);
  const emu = new MiniArm64Emu();
  const emuOk = Boolean(emu);

  // Axis 9: HEX-DB query latency + Memory Budget + real WASM size
  const memDb = new HexDbMemoryBackend({ maxBytes: 4 * 1024 * 1024 });
  await memDb.open('live-probe');
  await memDb.put('xref_struct', 'k1', new Uint8Array([1, 2, 3, 4]));
  const q0 = performance.now();
  const got = await memDb.get('xref_struct', 'k1');
  const hexdbQueryMedianMs = Number((performance.now() - q0).toFixed(3));
  await memDb.close();
  const profile = detectRuntimeProfile();
  const wasmPath = path.join(ROOT, 'wasm/hex_engine.wasm');
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmRawMib = Number((wasmBytes.length / (1024 * 1024)).toFixed(4));
  const wasmGzipKib = Number((gzipSync(wasmBytes, { level: 9 }).length / 1024).toFixed(2));
  const wasmImportsCount = WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes)).length;

  // Axis 10: Rollback parity (HEX_ENGINE=js) + PRIMARY_NAV + XSS
  const jsForcedNull = getHexEngineExports({ _engine: 'js' }) === null;

  return {
    meta: {
      measuredAt: new Date().toISOString(),
      wasmBytes: wasmBytes.length,
      wasmGzipKib,
      profileTier: profile.tier,
      liveProbesExecuted: true,
      dirtyConeNodes: cone?.affectedFuncs?.size ?? 0,
      asmSvcClass,
      hexdbHit: Boolean(got && got.length === 4),
      // Smoke probes: these prove the module runs; they are not metrics.
      smokeProbes: {
        il2cppHeaderParsed: il2cppPartialParseRecovery === 1.0,
        sdkMatcherScored: tilHubTop1Accuracy > 0,
        structLayoutRecovered: structOk,
        wasmStackWebAndAsmIslandPresent: wasmPresent,
        hsigPackEncoded: hsigOk && Boolean(sigIdx),
        deltaPortRan: deltaPortOk,
        crossFuncSliceRan: sliceOk,
        stlRecognizerCreated: stlOk,
        mbaProvedWasmAndJs: mbaOk,
        cffUnflattenRan: cffOk,
        miniEmuCreated: emuOk,
        jsRollbackForcesNullExports: jsForcedNull,
      },
      reexec: reexec ? reexec.meta : null,
    },
    'type-sig-propagation': {
      humanEvalExecPassRate: reexec ? reexec.humanEvalExecPassRate : null,
      compilerTruthMismatches: null,
      dirtyConeSyncMs,
      pathA2ReDecompileMs: null,
      r2iPathB: null,
      r2iPathA1: null,
    },
    'til-sdk-resolution': {
      tilHubTop1Accuracy: null,
      il2cppPartialParseRecovery: null,
      headerParsePeakMb: null,
      sdkBatchRecovery: null,
      zipBombTraversalRejectRate: zipBombRejected ? 1.0 : 0.0,
    },
    'struct-bitfield-union': {
      macroF1: null,
      idaMacroF1: null,
      bitfieldF1: null,
      idaBitfieldF1: null,
      structF1: null,
      falseCertaintyRate: null,
    },
    'manual-recovery': {
      deltaV2RoundTripRate: deltaV2Ok ? 1.0 : 0.0,
      undoRedoRestoreRate: undoOk && redoOk ? 1.0 : 0.0,
      containerOfC11CompileFailures: null,
    },
    'region-stackweb-asm-island': {
      hugeFuncSilentFallbacks: null,
      stackWebSplitF1: null,
      nonEscapeMisSplits: null,
      asmIslandSsaCorruptions: null,
    },
    'hexsig-delta-porting': {
      sameOptF1: null,
      idaSameOptF1: null,
      crossOptF1: null,
      idaCrossOptF1: null,
      crossOptFpr: null,
      deltaPortAccuracy: null,
    },
    'cross-func-slicing-cxx-stl': {
      sliceBudgetViolations: null,
      stackXorStringRecall: null,
      stackXorStringFpr: null,
      copyFindBarZeroDiffRate: null,
      stlMultiInheritF1: null,
    },
    'deobfuscation-cff-mba-emu': {
      cffRecoveryRate: null,
      naturalFsmFalsePositiveRate: null,
      mbaSimplificationRate: null,
      mbaEquivProofErrors: null,
      miniEmuDecodeRecall: null,
      miniEmuOutOfBoundsWrites: null,
    },
    'hexdb-memory-budgets': {
      hexdbXrefMissingRate: null,
      hexdbQueryMedianMs,
      mobilePeakHeapMb: null,
      desktopPeakHeapMb: null,
      ioTransferRatio: null,
      wasmSizeRawMib: wasmRawMib,
      wasmSizeGzipKib: wasmGzipKib,
    },
    'export-ui-interop-rollback-parity': {
      primaryNavLength: PRIMARY_NAV.length,
      uiXssSinkCount: local['export-ui-interop-rollback-parity'].uiXssSinkCount,
      missingUiFiles: local['export-ui-interop-rollback-parity'].missingUiFiles,
      exportInteropRoundTripRate: local['export-ui-interop-rollback-parity'].exportInteropRoundTripRate,
      wasmJsParityRate: null,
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
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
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
