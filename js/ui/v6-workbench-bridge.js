/*
 * Hex-IDA v6 E2E Workbench Bridge.
 *
 * Connects js/app.js and js/ui/product-base.js to all v6 engines and contextual
 * UI popovers without adding top-level navigation tabs (PRIMARY_NAV.length === 4)
 * and without blocking initial binary load (loaderOpenLatency +0 ms).
 */

import { recordFallback } from '../core/wasm-telemetry.js';
import { detectRuntimeProfile } from '../core/budgets/runtime-profile.js';
import { MemoryBudget } from '../core/budgets/memory-budget.js';
import { HexDbSessionPersistence, canonicalRecoveryCollection, decodeSessionSnapshot } from '../cache/hexdb/session-persistence.js';
import {
  STAGED_AUTO_ANALYSIS_STAGES,
  STAGED_AUTO_ANALYSIS_VERSION,
  normalizeStagedAutoAnalysis,
} from '../cache/delta-session.js';
import { pick } from '../i18n.js';
import { visibleDialogTabStops } from './dialog-focus.js';
import { TilLiteResolver } from '../analysis/types/core/til-lite-resolver.js';
import {
  TilPackManager,
  PACK_LIMITS,
  validateCommunityMirrorUrl,
  validateManifestPayload,
} from '../analysis/types/core/til-pack-manager.js';
import {
  AUTO_ANALYSIS_STATUS,
  isSafeAssetUrl,
  isStrippedFunctionName,
  normalizeVaHex,
  safeInvokeCallback,
} from '../analysis/common/v6-auto-contracts.js';
import { buildAutoAnalysisProgressModel, rankStarterFunctions } from './beginner/auto-analysis-guide.js';
import { narrateV6Enrichment } from './beginner/enrichment-narrator.js';
import { assessPatchRisk } from './beginner/patch-risk-advisor.js';
import { annotateGlossaryTerms, getGlossaryEntry } from './beginner/glossary-translator.js';
import { renderBeginnerWorkflowPanel } from './beginner/beginner-workflow-panel.js';
import { buildBeginnerFunctionCard } from './function-analysis-presentation.js';
import { DirtyConeIndex } from '../analysis/types/core/dirty-cone.js';
import { TypeTransactionManager } from '../analysis/types/core/type-transaction.js';
import { GlobalTypeMap } from '../analysis/types/core/global-type-map.js';
import { demangleSymbol, detectMangleKind, DEMANGLE_KIND } from '../analysis/types/core/symbol-demangler.js';
import { demangleSwift } from '../rtti.js';
import { ManualSegmentMap } from '../analysis/recovery/manual-segment-map.js';
import { FuncChunkTable } from '../analysis/recovery/func-chunk-table.js';
import {
  CustomAbiStore,
  ABI_LOC_KIND,
  ABI_FLAGS,
  ABI_LOC_FLAGS,
} from '../analysis/recovery/custom-abi-spec.js';
import {
  StackSlotOverrideRegistry,
  STACK_SLOT_FLAGS,
} from '../analysis/recovery/stack-slot-override.js';
import { ShiftedPtrRegistry } from '../analysis/recovery/shifted-ptr-spec.js';
import { HexSigIndex } from '../analysis/signature/hex-sig-index.js';
import { decodeHsig1Pack } from '../analysis/signature/hex-sig-pack.js';
import {
  HEXSIG_HUB_SCHEMA,
  createHexSigHubLoader,
  gunzipBounded,
  mountHexSigPackToWasm,
} from '../analysis/signature/hexsig-hub-loader.js';
import { DeobfOverlayStore, DEOBF_RECORD_KIND } from '../analysis/deobf/deobf-overlay-store.js';
import { unflattenCffIr, CFF_STATUS } from '../analysis/deobf/cff-unflatten.js';
import { simplifyMbaDag } from '../analysis/deobf/mba-simplifier.js';
import { createStlPatternRecognizer } from '../analysis/cxx/stl-pattern-recognizer.js';
import { SliceService } from '../analysis/slicing/slice-service.js';
import { JevQueryOverlay } from '../analysis/query/jev-overlay.js';
import { createTypeEditPopoverController, renderTypeEditPopover, validateCTypeSyntax } from './type-edit-popover.js';
import { createSlicePanelController, renderSlicePanel } from './slice-panel.js';
import { createExportInteropController, renderExportInteropModal } from './export-interop.js';
import { createManualRecoveryPopoverController, renderManualRecoveryPopover } from './manual-recovery-popover.js';
import { refineAppleSwiftDecompile } from '../decompiler/apple-arc-swift-pass.js';
import { formatCleanViewLines, formatCleanViewText } from '../decompiler/clean-view.js';
import { getCanonicalCounts } from './canonical-counts.js';
import { buildVirtualFolderTree } from '../analysis/virtual-tree.js';

const CALLGRAPH_ROLE_NAMES = Object.freeze({
  0: 'normal',
  1: 'leaf_compute',
  2: 'dispatcher',
  3: 'utility_hub',
  4: 'recursive_scc',
});

const DEFAULT_HEXSIG_HUB_MANIFEST = Object.freeze({
  schema: HEXSIG_HUB_SCHEMA,
  format: 'HSIG1',
  packs: [],
});

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_HEXSIG_MANIFEST_MAX_BYTES = 1024 * 1024;
const DEFAULT_HEXSIG_PACK_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIL_AUTO_TIMEOUT_MS = 8_000;

async function _fetchBoundedBytes(url, {
  signal = null,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxBytes = PACK_LIMITS.MAX_PACK_BYTES,
} = {}) {
  if (!isSafeAssetUrl(url)) {
    throw new Error('unsafe_asset_url');
  }
  const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
  if (!fetchImpl) {
    throw new Error('fetch_unavailable');
  }
  if (signal?.aborted) {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const ctrl = new AbortController();
  let timer = null;
  const onParentAbort = () => {
    try { ctrl.abort(); } catch { recordFallback('v6-workbench-bridge:catch_L118'); }
  };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      try { ctrl.abort(); } catch { recordFallback('v6-workbench-bridge:catch_L125'); }
    }, timeoutMs);
    timer.unref?.();
  }

  try {
    const resp = await fetchImpl(url, { signal: ctrl.signal, redirect: 'error' });
    if (!resp || !resp.ok) {
      await resp?.body?.cancel?.().catch(() => {});
      throw new Error(`http_${resp?.status ?? 'error'}`);
    }
    const contentLen = resp.headers?.get?.('content-length');
    if (contentLen != null) {
      const parsedLen = Number(contentLen);
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        await resp.body?.cancel?.().catch(() => {});
        throw new Error('response_too_large');
      }
    }
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          if (ctrl.signal.aborted) {
            await reader.cancel().catch(() => {});
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          total += chunk.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error('response_too_large');
          }
          chunks.push(chunk);
        }
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      return out;
    }
    if (typeof resp.arrayBuffer === 'function') {
      const buf = await resp.arrayBuffer();
      if (ctrl.signal.aborted) {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (buf.byteLength > maxBytes) {
        throw new Error('response_too_large');
      }
      return new Uint8Array(buf);
    }
    throw new Error('response_unreadable');
  } finally {
    if (timer != null) clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}

function createBoundedTilFetcher(signal = null, {
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxBytes = PACK_LIMITS.MAX_PACK_BYTES,
} = {}) {
  return async (url) => {
    const bytes = await _fetchBoundedBytes(url, { signal, timeoutMs, maxBytes });
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    };
  };
}

export { STAGED_AUTO_ANALYSIS_STAGES };

function makeInitialStagedState(initialStatus = AUTO_ANALYSIS_STATUS.IDLE) {
  return {
    status: initialStatus,
    activeStage: null,
    restoredFromCache: false,
    overviewRunning: false,
    overviewFailed: false,
    overviewFailure: null,
    stages: {
      names: {
        status: initialStatus,
        completed: 0,
        total: 0,
        objcCount: 0,
        swiftCount: 0,
        hexsigCount: 0,
        restoredFromCache: false,
        completedAt: null,
        detail: '',
      },
      strings: {
        status: initialStatus,
        completed: 0,
        total: 0,
        count: 0,
        restoredFromCache: false,
        completedAt: null,
        detail: '',
      },
      callgraph: {
        status: initialStatus,
        completed: 0,
        total: 0,
        functionCount: 0,
        callCount: 0,
        refCount: 0,
        restoredFromCache: false,
        completedAt: null,
        detail: '',
      },
      goals: {
        status: initialStatus,
        completed: 0,
        total: 0,
        count: 0,
        restoredFromCache: false,
        completedAt: null,
        detail: '',
      },
    },
    recoveredNamesSummary: {
      named: 0,
      total: 0,
      objc: 0,
      swift: 0,
      hexsig: 0,
      entries: [],
    },
    goalCandidatesSummary: [],
  };
}

function cloneStagedState(staged) {
  if (!staged || typeof staged !== 'object') return makeInitialStagedState(AUTO_ANALYSIS_STATUS.IDLE);
  return {
    status: staged.status,
    activeStage: staged.activeStage ?? null,
    restoredFromCache: Boolean(staged.restoredFromCache),
    overviewRunning: Boolean(staged.overviewRunning),
    overviewFailed: Boolean(staged.overviewFailed),
    overviewFailure: staged.overviewFailure ?? null,
    stages: {
      names: { ...staged.stages.names },
      strings: { ...staged.stages.strings },
      callgraph: { ...staged.stages.callgraph },
      goals: { ...staged.stages.goals },
    },
    recoveredNamesSummary: {
      ...staged.recoveredNamesSummary,
      entries: Array.isArray(staged.recoveredNamesSummary?.entries)
        ? staged.recoveredNamesSummary.entries.map((e) => ({ ...e }))
        : [],
    },
    goalCandidatesSummary: Array.isArray(staged.goalCandidatesSummary)
      ? staged.goalCandidatesSummary.map((g) => ({ ...g }))
      : [],
  };
}

function formatNumberEn(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return '0';
  return Math.trunc(num).toLocaleString('en-US');
}

export function formatStagedAutoAnalysisStatus(stateOrStaged, { lang = null } = {}) {
  const staged = stateOrStaged?.staged || stateOrStaged;
  const choose = (ja, en) => (lang === 'en' ? en : (lang === 'ja' ? ja : pick(ja, en)));
  if (!staged || typeof staged !== 'object' || !staged.stages) {
    return {
      visible: false,
      running: false,
      done: false,
      cancelled: false,
      restored: false,
      activeStage: null,
      text: '',
      cancelLabel: choose('停止', 'Stop'),
      canCancel: false,
    };
  }
  const status = staged.status;
  const activeStage = staged.activeStage || null;
  const names = staged.stages.names || {};
  const running = status === AUTO_ANALYSIS_STATUS.RUNNING || Boolean(activeStage);
  const failed = !running && status === AUTO_ANALYSIS_STATUS.ERROR;
  const partial = !running && status === AUTO_ANALYSIS_STATUS.DONE && Object.values(staged.stages)
    .some(stage => stage?.partial || stage?.status === AUTO_ANALYSIS_STATUS.SKIPPED);
  const done = !partial && status === AUTO_ANALYSIS_STATUS.DONE;
  const cancelled = status === AUTO_ANALYSIS_STATUS.ABORTED;
  const restored = Boolean(staged.restoredFromCache);

  let text = '';
  if (running) {
    if (activeStage === 'names' || names.status === AUTO_ANALYSIS_STATUS.RUNNING) {
      const completed = Number(names.completed || 0);
      const total = Number(names.total || 0);
      if (total > 0) {
        // REG-COUNT-GROWING: the call graph adds functions after this stage.
        const growing = staged.stages.callgraph?.status !== AUTO_ANALYSIS_STATUS.DONE;
        text = choose(
          `名前 ${formatNumberEn(completed)} / ${formatNumberEn(total)}${growing ? '（増加中）' : ''}`,
          `Names ${formatNumberEn(completed)} / ${formatNumberEn(total)}${growing ? ' (still growing)' : ''}`,
        );
      } else {
        text = choose('名前を復元中…', 'Recovering names…');
      }
    } else if (activeStage === 'strings' || staged.stages.strings?.status === AUTO_ANALYSIS_STATUS.RUNNING) {
      text = choose('文字列の参照を索引中…', 'Indexing string references…');
    } else if (activeStage === 'callgraph' || staged.stages.callgraph?.status === AUTO_ANALYSIS_STATUS.RUNNING) {
      text = choose('呼び出しグラフを構築中…', 'Building call graph…');
    } else if (staged.overviewRunning && staged.stages.goals?.status === AUTO_ANALYSIS_STATUS.DONE) {
      // REG-HUD-OVERVIEW (tests/ui/progress-measured.test.mjs): the overview runs
      // for seconds after the last step, and the line still named that step.
      text = choose('概要を作成しています…', 'Writing the overview…');
    } else if (activeStage === 'goals' || staged.stages.goals?.status === AUTO_ANALYSIS_STATUS.RUNNING) {
      text = choose('読み始める関数を選択中…', 'Selecting starting functions…');
    } else {
      text = choose('バックグラウンド解析中…', 'Running background analysis…');
    }
  } else if (failed) {
    text = choose('索引の作成に失敗した項目があります', 'Some indexing steps failed');
  } else if (partial) {
    // Say which part is unfinished: "一部のみ" alone left the reader guessing
    // whether functions, names or callers were missing (REG-HUD-PARTIAL).
    const labels = { names: ['名前', 'names'], strings: ['文字列の参照', 'string references'], callgraph: ['呼び出し', 'calls'], goals: ['候補', 'suggestions'] };
    const unfinished = Object.entries(staged.stages)
      .filter(([id, stage]) => labels[id] && (stage?.partial || stage?.status === AUTO_ANALYSIS_STATUS.SKIPPED))
      .map(([id]) => labels[id]);
    text = unfinished.length
      ? choose(`索引は一部のみです（途中まで: ${unfinished.map((pair) => pair[0]).join('・')}）`, `Partial index (unfinished: ${unfinished.map((pair) => pair[1]).join(', ')})`)
      : choose('索引は一部のみです', 'Partial index');
  } else if (done) {
    const named = Number(staged.recoveredNamesSummary?.named ?? names.completed ?? 0);
    const total = Number(staged.recoveredNamesSummary?.total ?? names.total ?? 0);
    if (total > 0) {
      text = choose(
        `索引作成完了 · 名前 ${formatNumberEn(named)} / ${formatNumberEn(total)}`,
        `Index ready · Names ${formatNumberEn(named)} / ${formatNumberEn(total)}`,
      );
    } else {
      text = choose('索引作成完了', 'Index ready');
    }
  } else if (cancelled) {
    text = choose('自動解析を停止しました', 'Auto-analysis stopped');
  }

  // One short line for the narrow strip; counts and reasons are in its steps.
  const order = STAGED_AUTO_ANALYSIS_STAGES;
  let step = 0;
  let label = text;
  if (running) {
    if (staged.overviewRunning && staged.stages.goals?.status === AUTO_ANALYSIS_STATUS.DONE) label = choose('概要を作成中', 'Writing overview');
    else {
      const id = order.includes(activeStage) ? activeStage : order.find(key => staged.stages[key]?.status === AUTO_ANALYSIS_STATUS.RUNNING);
      step = order.indexOf(id) + 1;
      label = {
        names: choose('名前を確認中', 'Finding names'),
        strings: choose('文字列を確認中', 'Finding strings'),
        callgraph: choose('呼び出し確認中', 'Finding calls'),
        goals: choose('入口を選択中', 'Picking entries'),
      }[id] || choose('ファイルを確認中', 'Studying the file');
    }
  } else if (failed) label = choose('一部を調べられませんでした', 'Some steps failed');
  else if (partial) label = choose('一部だけ調べました', 'Partly finished');
  else if (done) label = choose('調べ終わりました', 'Finished');
  else if (cancelled) label = choose('停止しました', 'Stopped');

  return {
    visible: Boolean(text),
    label,
    step,
    steps: order.length,
    running,
    done,
    failed,
    partial,
    cancelled,
    restored,
    activeStage,
    text,
    cancelLabel: choose('停止', 'Stop'),
    canCancel: running,
  };
}

function makeInitialAutoAnalysisState(initialStatus = AUTO_ANALYSIS_STATUS.IDLE, binaryKey = null) {
  return {
    binaryKey,
    generation: 0,
    til: { status: initialStatus, completed: 0, total: 0, loadedPacks: [], errors: [], detail: '' },
    hexsig: { status: initialStatus, completed: 0, total: 0, scanned: 0, named: 0, detail: '' },
    deobf: { status: initialStatus, completed: 0, total: 0, processed: 0, deobfHits: 0, stlHits: 0, detail: '' },
    staged: makeInitialStagedState(initialStatus),
  };
}

// REG-EDIT-SOURCE-SIGNATURE (tests/v6-wiring-integration.test.mjs):
// 4096:a1 and imported 0x1000:a1 override the same slot. Bare a1
// applies everywhere, but a bare address like 0x2000 is a saved type
// for that address alone, not an unscoped slot.
function hasSignatureEdits(notes, vaHex) {
  for (const entries of [notes?.vars, notes?.types]) {
    if (!entries) continue;
    for (const key of entries instanceof Map ? entries.keys() : Object.keys(entries)) {
      const text = String(key);
      const colon = text.indexOf(':');
      const scope = normalizeVaHex(colon < 0 ? text : text.slice(0, colon));
      if (scope === vaHex || (colon < 0 && scope === null)) return true;
    }
  }
  return false;
}

function toBigIntVa(va) {
  if (va == null) return null;
  if (typeof va === 'bigint') return va >= 0n ? va : null;
  if (typeof va === 'number') return Number.isSafeInteger(va) && va >= 0 ? BigInt(va) : null;
  if (typeof va === 'string') {
    const t = va.trim();
    if (!t) return null;
    try {
      const b = BigInt(t);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function isGzipBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function incrementMapCount(map, key, delta = 1) {
  if (!key) return;
  map.set(key, (map.get(key) || 0) + delta);
}

function pushMapList(map, key, item) {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(item);
}

const X64_GPR_IDS = Object.freeze({
  rax: 0, eax: 0,
  rcx: 1, ecx: 1,
  rdx: 2, edx: 2,
  rbx: 3, ebx: 3,
  rbp: 5, ebp: 5,
  rsi: 6, esi: 6,
  rdi: 7, edi: 7,
  r8: 8, r9: 9, r10: 10, r11: 11, r12: 12, r13: 13, r14: 14, r15: 15,
});

function parsePopoverAbiReg(rawTok) {
  const s = String(rawTok ?? '').trim().toLowerCase();
  if (!s) return null;
  const armGp = /^([xw])(\d{1,2})$/.exec(s);
  if (armGp) {
    const regId = Number(armGp[2]);
    if (regId >= 0 && regId <= 30) {
      return {
        bank: 'gpr',
        regId,
        byteWidth: armGp[1] === 'w' ? 4 : 8,
        isFpOrLr: regId === 29 || regId === 30,
      };
    }
    return null;
  }
  const armFp = /^([bhsdqv])(\d{1,2})$/.exec(s);
  if (armFp) {
    const regId = Number(armFp[2]);
    if (regId >= 0 && regId <= 31) {
      const widths = { b: 1, h: 2, s: 4, d: 8, q: 16, v: 16 };
      return { bank: 'fpr', regId, byteWidth: widths[armFp[1]], isFpOrLr: false };
    }
    return null;
  }
  if (Object.hasOwn(X64_GPR_IDS, s)) {
    return {
      bank: 'gpr',
      regId: X64_GPR_IDS[s],
      byteWidth: s.startsWith('e') ? 4 : 8,
      isFpOrLr: s === 'rbp' || s === 'ebp',
    };
  }
  const xmm = /^xmm(\d{1,2})$/.exec(s);
  if (xmm) {
    const regId = Number(xmm[1]);
    if (regId >= 0 && regId <= 15) {
      return { bank: 'fpr', regId, byteWidth: 16, isFpOrLr: false };
    }
  }
  return null;
}

function emptyAbiLoc() {
  return {
    locKind: ABI_LOC_KIND.NONE,
    regId: 0xff,
    regIdHi: 0xff,
    byteWidth: 0,
    spOffset: 0,
    locFlags: 0,
  };
}

function parsePopoverAbiLoc(locStr) {
  const raw = String(locStr ?? '').trim();
  if (!raw) return emptyAbiLoc();
  const stackMatch = /^(0x[0-9a-f]+|\d+)\[(?:sp|rsp|esp)\]$/i.exec(raw);
  if (stackMatch) {
    const spOffset = Number.parseInt(stackMatch[1], 0);
    return {
      locKind: ABI_LOC_KIND.STACK,
      regId: 0xff,
      regIdHi: 0xff,
      byteWidth: 8,
      spOffset: Number.isSafeInteger(spOffset) ? spOffset : 0,
      locFlags: 0,
    };
  }
  if (raw.includes(':')) {
    const parts = raw.split(':').map((part) => part.trim());
    if (parts.length !== 2) return null;
    const lo = parsePopoverAbiReg(parts[0]);
    const hi = parsePopoverAbiReg(parts[1]);
    if (!lo || !hi || lo.bank !== hi.bank) return null;
    return {
      locKind: lo.bank === 'fpr' ? ABI_LOC_KIND.FPR_PAIR : ABI_LOC_KIND.GPR_PAIR,
      regId: lo.regId,
      regIdHi: hi.regId,
      byteWidth: 16,
      spOffset: 0,
      locFlags: (lo.isFpOrLr || hi.isFpOrLr) ? ABI_LOC_FLAGS.ALLOW_FP_LR : 0,
    };
  }
  const single = parsePopoverAbiReg(raw);
  if (!single) return null;
  return {
    locKind: single.bank === 'fpr' ? ABI_LOC_KIND.FPR_SIMD : ABI_LOC_KIND.GPR,
    regId: single.regId,
    regIdHi: 0xff,
    byteWidth: single.byteWidth,
    spOffset: 0,
    locFlags: single.isFpOrLr ? ABI_LOC_FLAGS.ALLOW_FP_LR : 0,
  };
}

function normalizeCustomAbiForStore(abi) {
  if (!abi || typeof abi !== 'object') return abi;
  if (Array.isArray(abi.argLocs) && (abi.retLoc == null || typeof abi.retLoc === 'object')) {
    return abi;
  }
  const rawArgs = Array.isArray(abi.args) ? abi.args : [];
  const argLocs = [];
  const argTypes = [];
  for (const arg of rawArgs) {
    const locToken = typeof arg === 'string' ? arg : arg?.loc;
    const parsedLoc = parsePopoverAbiLoc(locToken);
    if (!parsedLoc) return abi;
    argLocs.push(parsedLoc);
    argTypes.push(String(arg?.decl ?? arg?.type ?? 'uint64_t'));
  }
  let retLoc = emptyAbiLoc();
  if (abi.retLoc && typeof abi.retLoc === 'object') {
    retLoc = abi.retLoc;
  } else if (typeof abi.retLoc === 'string' && abi.retLoc.trim()) {
    const parsedRet = parsePopoverAbiLoc(abi.retLoc);
    if (!parsedRet) return abi;
    retLoc = parsedRet;
  }
  const abiFlags = Number.isInteger(abi.abiFlags)
    ? abi.abiFlags
    : (abi.cc === '__userpurge' ? ABI_FLAGS.USERPURGE : 0);
  return {
    ...abi,
    abiFlags,
    retTypeStr: abi.retTypeStr ?? abi.retType ?? 'void',
    retLoc,
    argLocs,
    argCount: argLocs.length,
    argTypes,
  };
}

function normalizeStackSlotOverrideForStore(ov) {
  if (!ov || typeof ov !== 'object') return ov;
  let slotFlags = ov.slotFlags ?? ov.slot_flags;
  if (slotFlags == null) {
    slotFlags = 0;
    if (ov.forceSplit) slotFlags |= STACK_SLOT_FLAGS.FORCE_SPLIT;
    if (ov.forceMerge) slotFlags |= STACK_SLOT_FLAGS.FORCE_MERGE;
    if (ov.noRegPromote) slotFlags |= STACK_SLOT_FLAGS.NO_REG_PROMOTE;
    if (ov.fpRel) slotFlags |= STACK_SLOT_FLAGS.FP_REL;
  }
  const typeName = ov.typeName
    ?? (typeof ov.type === 'string' && ov.type.trim() ? ov.type.trim() : null);
  return {
    ...ov,
    slotFlags,
    typeName,
  };
}

export class V6Workbench {
  constructor(app, options = {}) {
    this.app = app || null;
    this.runtimeProfile = options.runtimeProfile || detectRuntimeProfile();
    this.memoryBudget = options.memoryBudget || new MemoryBudget({
      profile: this.runtimeProfile,
    });
    this.hexdb = options.hexdb || null;
    this._ownsHexdb = !options.hexdb;
    this._disposed = false;
    this._hexdbOpenedKey = null;
    this._hexdbHydratedKey = null;
    this._hexdbLifecycleChain = Promise.resolve();
    this._hexdbOpGen = 0;
    this._restoredSessionMeta = null;
    this._hexdbFactory = options.hexdbFactory;
    this._hexdbWorkerFactory = options.hexdbWorkerFactory;

    this.tilResolver = new TilLiteResolver();
    this.tilPackManager = new TilPackManager({
      resolver: this.tilResolver,
      fetcher: options.tilFetcher || createBoundedTilFetcher(null, {
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
        maxBytes: PACK_LIMITS.MAX_PACK_BYTES,
      }),
    });
    this.dirtyCone = new DirtyConeIndex();
    this.globalTypeMap = new GlobalTypeMap();
    this.manualSegments = new ManualSegmentMap();
    this.funcChunks = new FuncChunkTable();
    this.customAbis = new CustomAbiStore();
    this.stackOverrides = new StackSlotOverrideRegistry();
    this.shiftedPtrs = new ShiftedPtrRegistry();
    this.hexsigIndex = new HexSigIndex();
    this.deobfOverlay = new DeobfOverlayStore();
    this.stlRecognizer = createStlPatternRecognizer(options.stlCacheCapacity);
    this.sliceService = new SliceService();
    this.jevOverlay = new JevQueryOverlay({
      globalTypeMap: this.globalTypeMap,
    });

    this.displayHints = Object.create(null);
    this.pinnedMasks = Object.create(null);

    this._dispatchEvent = typeof options.dispatchEvent === 'function' ? options.dispatchEvent : null;
    this._syncingTypeTx = false;
    this.typeTx = new TypeTransactionManager({
      dirtyCone: this.dirtyCone,
      dirtyConeIndex: this.dirtyCone,
      captureSnapshot: () => this.exportV2DeltaFields(),
      restoreSnapshot: (snap) => {
        if (snap && typeof snap === 'object') {
          // #9993: rollback restores the original state, not a new user edit.
          // Do not queue a save for a rejected draft. Undo/redo have no active tx.
          const rollingBackEdit = this._syncingTypeTx && this.typeTx.activeTx?.label === 'type-edit';
          this.importV2DeltaFields(snap, { silent: rollingBackEdit });
        }
      },
    });

    // REG-IDB-HISTORY (tests/a3-type-var-edit-undo.test.mjs): a pending
    // variable Undo is truthy even when putDelta ultimately rejects.
    this.typeEditController = createTypeEditPopoverController({
      history: {
        canUndo: () => (typeof this.app?.canUndoEdit === 'function'
          ? this.app.canUndoEdit()
          : this.typeTx.canUndo() && this.typeTx.undoStack.some(tx => tx.label === 'type-edit')),
        canRedo: () => (typeof this.app?.canRedoEdit === 'function'
          ? this.app.canRedoEdit()
          : this.typeTx.canRedo() && this.typeTx.redoStack.some(tx => tx.label === 'type-edit')),
        undoDepth: () => (this.app?._undoStack?.length ?? 0) + (this.typeTx.undoStack?.length ?? 0),
        redoDepth: () => (this.app?._redoStack?.length ?? 0) + (this.typeTx.redoStack?.length ?? 0),
        undo: () => {
          if (typeof this.app?.undoEdit === 'function' && !this.app._applyingTypeTx) {
            return this.app.undoEdit();
          }
          return this._replayPopoverEdit('undo');
        },
        redo: () => {
          if (typeof this.app?.redoEdit === 'function' && !this.app._applyingTypeTx) {
            return this.app.redoEdit();
          }
          return this._replayPopoverEdit('redo');
        },
      },
      onCommit: (tx) => {
        if (this._syncingTypeTx || !tx?.target) return { ok: false, reason: 'type-edit-commit-failed' };
        let began = false;
        let pendingEvent = null;
        const vaKey = normalizeVaHex(tx?.target?.va) || String(tx?.target?.va ?? '0x0');
        const notesKey = tx?.target?.notesKey || vaKey;
        // The editor may display a supplied type not present in the notes map.
        // A failed commit must restore the actual saved entry, not that display.
        const types = this.app?.notes?.types;
        const hadType = types instanceof Map && types.has(notesKey);
        const savedType = hadType ? types.get(notesKey) : null;
        const savedPin = this.pinnedMasks[notesKey];
        const afterType = tx?.afterType != null && tx.afterType !== '' ? String(tx.afterType) : null;
        this._syncingTypeTx = true;
        try {
          if (!this.typeTx.activeTx) {
            this.typeTx.begin({
              label: 'type-edit',
              requiresPathA2ReDecompile: Boolean(tx.requiresPathA2ReDecompile),
            });
            began = true;
          }
          if (tx.afterPinned) this.pinnedMasks[notesKey] = 1;
          else delete this.pinnedMasks[notesKey];
          if (types instanceof Map) {
            if (afterType == null) types.delete(notesKey);
            else types.set(notesKey, afterType);
          }
          if (began) {
            this.typeTx.recordDelta('pinMaskDelta', {
              key: notesKey,
              before: tx.beforePinned ? 1 : 0,
              after: tx.afterPinned ? 1 : 0,
            });
            this.typeTx.recordDelta('notesDelta', {
              key: notesKey,
              before: tx.beforeType,
              after: afterType,
            }, { requiresPathA2ReDecompile: Boolean(tx.requiresPathA2ReDecompile) });
            this.typeTx.commit();
            this._stampLatestTypeTx();
          }
          this.app?._pseudocodeCache?.delete?.(vaKey);
          pendingEvent = {
            addr: vaKey,
            notesKey,
            action: 'commit',
            targetKind: tx?.target?.kind ?? null,
            afterType,
            afterPinned: Boolean(tx.afterPinned),
            signature: tx?.signature ?? afterType ?? null,
            deletedKeys: afterType ? [] : [notesKey],
            bulk: false,
          };
        } catch {
          if (savedPin !== undefined) this.pinnedMasks[notesKey] = savedPin;
          else delete this.pinnedMasks[notesKey];
          if (types instanceof Map) {
            if (hadType) types.set(notesKey, savedType);
            else types.delete(notesKey);
          }
          if (began && this.typeTx.activeTx) {
            try { this.typeTx.rollback(); } catch { recordFallback('v6-workbench-bridge:catch_L713'); }
          }
          return { ok: false, reason: 'type-edit-commit-failed' };
        } finally {
          this._syncingTypeTx = false;
        }
        if (pendingEvent) {
          // Commit first. A rollback or a pin-only change must not resurrect
          // a stale signature after another tab cleared its notes.
          const notes = this.app?.notes;
          if (savedType !== afterType && typeof notes?.markTypeEdited === 'function') {
            notes.markTypeEdited(notesKey);
            notes.saveTypeEdits?.(); // REG-TYPE-PRIMARY-SAVE
          } else if (typeof notes?._revCounter === 'number') notes._revCounter += 1;
          this._emitTypeChanged(pendingEvent);
          this._notifyUndoStateChanged();
          this.sessionPersistence?.notifyDeltaChanged?.();
        }
      },
    });
    this.slicePanelController = createSlicePanelController({
      onJumpToVa: (payload) => {
        const vaBig = toBigIntVa(payload?.va ?? payload?.funcVa);
        if (vaBig == null) return;
        if (typeof this.app?.goToAddress === 'function') {
          this.app.goToAddress(vaBig);
        } else if (typeof this.app?.router?.navigate === 'function') {
          this.app.router.navigate(`/code/${vaBig.toString()}`);
        }
      },
      onDirectionChange: (nextDir, rootTarget) => {
        const vaHex = normalizeVaHex(rootTarget?.va ?? rootTarget?.funcVa) || '0x0';
        const computed = this._computeSliceSteps(vaHex, nextDir, rootTarget);
        this.slicePanelController.openSlice({
          direction: nextDir,
          rootTarget,
          steps: computed.steps,
          budgetStatus: computed.budgetStatus,
        });
      },
    });
    this.exportInteropController = createExportInteropController({
      currentFingerprint: () => this.app?.store?.get?.('fileLoading') ? null : this.app?._currentDeltaFingerprint?.(),
      onImportApplied: (format, res) => {
        if (format === 'hexdb-delta-v2' && res?.state && typeof res.state === 'object') {
          this.importV2DeltaFields(res.state);
        } else if (format === 'interop-json' && res?.model && typeof res.model === 'object') {
          const notes = this.app?.notes;
          let anyNameUpdated = false;
          let anyTypeUpdated = false;
          const updatedTypeKeys = [];
          if (notes && Array.isArray(res.model.functions)) {
            for (const fn of res.model.functions) {
              const vaHex = normalizeVaHex(fn?.va);
              if (!vaHex) continue;
              const vaBig = toBigIntVa(vaHex);
              if (fn.name) {
                const nextName = String(fn.name);
                if (typeof notes.setName === 'function' && vaBig != null) {
                  notes.setName(vaBig, nextName);
                } else if (notes.names instanceof Map) {
                  notes.names.set(vaHex, nextName);
                }
                if (vaBig != null) {
                  this.app?.symbols?.rename?.(vaBig, nextName);
                }
                anyNameUpdated = true;
              }
              if (fn.sig && notes.types instanceof Map) {
                notes.types.set(vaHex, String(fn.sig));
                // REG-NOTES-EXPLICIT-TYPE (#10282): before any listener can
                // save, distinguish the import from pre-clear signatures.
                notes.markTypeEdited?.(vaHex);
                updatedTypeKeys.push(vaHex);
                anyTypeUpdated = true;
              }
            }
            if (anyNameUpdated) {
              this.app?.viewer?.setSymbols?.(this.app?.symbols);
            }
          }
          if (anyNameUpdated || anyTypeUpdated) {
            this.sessionPersistence?.notifyDeltaChanged?.();
            this._emitWorkbenchEvent('hex:symbol-renamed', { bulk: true });
            if (anyTypeUpdated) {
              this._emitTypeChanged({ addr: null, action: 'commit', updatedKeys: updatedTypeKeys, bulk: true });
              // REG-TYPE-PRIMARY-SAVE: imported signatures were lost on reload
              // too. When 0x21 fails and 0x22 is stored, the store clears its
              // own error (#10292 review), so report the receipt from here.
              void this._confirmImportedTypes();
            }
          }
        }
      },
    });
    this.manualRecoveryController = createManualRecoveryPopoverController({
      onChange: (recoveryState, meta = null) => {
        if (this._syncingTypeTx || !recoveryState || typeof recoveryState !== 'object') return;
        const isHistoryReplay = meta?.source === 'undo' || meta?.source === 'redo';
        this._syncingTypeTx = true;
        let began = false;
        try {
          if (!isHistoryReplay && !this.typeTx.activeTx) {
            this.typeTx.begin({ label: 'manual-recovery' });
            began = true;
          }
          const merged = { ...this.exportV2DeltaFields(), ...recoveryState };
          this.importV2DeltaFields(merged);
          if (began) {
            this.typeTx.recordDelta('manualSegmentsDelta', { key: 'recovery', after: recoveryState });
            this.typeTx.commit();
            this._stampLatestTypeTx();
          }
        } catch {
          if (began && this.typeTx.activeTx) {
            try { this.typeTx.rollback(); } catch { recordFallback('v6-workbench-bridge:catch_L882'); }
          }
        } finally {
          this._syncingTypeTx = false;
        }
      },
    });

    this._injectedHexSigHubLoader = options.hexsigHubLoader || null;
    this._hexsigHubLoader = this._injectedHexSigHubLoader;
    this._hexsigHubConfig = options.hexsigHubConfig || null;
    this._mountedHexSigPacks = new Map();
    this._deobfSummaries = new Map();
    this._stlByFunc = new Map();
    this._wasmAnalysis = null;
    this._wasmIndex = null;
    this._progressiveVirtualTree = null;
    this._progressiveVirtualTreeKey = null;
    this._progressiveOwners = null;

    this._activePopoverCleanup = null;
    this._activePopoverKind = null;
    this._binaryKey = null;
    this._idleTimer = null;
    this.sessionPersistence = new HexDbSessionPersistence({
      app: this.app,
      getHexdb: () => this._hexdbOpenedKey === this._binaryKey && this._hexdbHydratedKey === this._binaryKey
        ? this.hexdb : null,
      exportV2Delta: () => this.exportV2DeltaFields(),
      importV2Delta: (delta) => this.importV2DeltaFields(delta, { silent: true }),
      exportMeta: () => this._exportSessionMeta(),
      onRestoreMeta: (meta) => this._restoreSessionMeta(meta),
      debounceMs: options.sessionPersistDebounceMs,
      maxBytes: options.sessionPersistMaxBytes,
      eventTarget: options.sessionEventTarget,
      dispatchEvent: options.sessionDispatchEvent,
      enqueueHexdbOp: (fn) => {
        const key = this._binaryKey;
        const generation = this._hexdbOpGen;
        const needsRestore = this._hexdbHydratedKey !== key;
        return this._enqueueHexdbLifecycle(async () => {
          if (needsRestore) await this._activateSession(key, generation);
          return fn(needsRestore);
        });
      },
    });

    this._autoAnalysisConfig = options.autoAnalysis && typeof options.autoAnalysis === 'object'
      ? { ...options.autoAnalysis }
      : {};
    this._autoGen = 0;
    this._autoAbortController = null;
    this._activeTilAbortController = null;
    this._autoAnalysisListeners = new Set();
    this._mountedWorkflowPanels = new Set();
    this._autoNamedFunctions = new Map();
    this._autoMountedTilSlots = new Map();
    /** @type {Record<string, any>} */
    this._autoAnalysisState = makeInitialAutoAnalysisState(AUTO_ANALYSIS_STATUS.IDLE);
  }

  /**
   * @param {string} pseudoC
   * @param {{ hideTypedefPrelude?: boolean, elideDeadSpills?: boolean, foldCalleeSavedSpills?: boolean, refineAppleSwift?: boolean, collapseDuplicateAsm?: boolean, [key: string]: unknown }} [opts]
   */
  refineDecompiledCode(pseudoC, opts = {}) {
    const hints = this.displayHints && typeof this.displayHints === 'object' ? this.displayHints : {};
    const cleanViewHints = hints.cleanView && typeof hints.cleanView === 'object' ? hints.cleanView : {};
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const mergedOpts = {
      hideTypedefPrelude: safeOpts.hideTypedefPrelude ?? cleanViewHints.hideTypedefPrelude ?? hints.hideTypedefPrelude ?? true,
      elideDeadSpills: safeOpts.elideDeadSpills ?? cleanViewHints.elideDeadSpills ?? hints.elideDeadSpills ?? true,
      foldCalleeSavedSpills: safeOpts.foldCalleeSavedSpills ?? cleanViewHints.foldCalleeSavedSpills ?? hints.foldCalleeSavedSpills ?? true,
      refineAppleSwift: safeOpts.refineAppleSwift ?? cleanViewHints.refineAppleSwift ?? hints.refineAppleSwift ?? true,
      collapseDuplicateAsm: safeOpts.collapseDuplicateAsm ?? cleanViewHints.collapseDuplicateAsm ?? hints.collapseDuplicateAsm ?? true,
      ...safeOpts,
    };
    return formatCleanViewText(pseudoC, mergedOpts);
  }

  demangleDisplayName(rawName, opts = null) {
    if (typeof rawName !== 'string') return rawName == null ? '' : String(rawName);
    if (!rawName) return '';

    const kind = detectMangleKind(rawName);
    if (kind !== DEMANGLE_KIND.NONE) {
      const demangled = demangleSymbol(rawName, opts);
      if (typeof demangled === 'string' && demangled.length > 0) {
        return demangled;
      }
    }

    const swift = demangleSwift(rawName);
    if (typeof swift === 'string' && swift.length > 0) {
      return swift;
    }

    return rawName;
  }

  getHexSigHubLoader(opts = null) {
    if (this._hexsigHubLoader && !(opts && opts.manifest)) {
      return this._hexsigHubLoader;
    }
    const cfg = {
      ...(this._hexsigHubConfig || {}),
      ...(opts || {}),
    };
    const manifest = cfg.manifest || DEFAULT_HEXSIG_HUB_MANIFEST;
    const loader = createHexSigHubLoader({
      manifest,
      baseUrl: cfg.baseUrl || '',
      fetchBytes: cfg.fetchBytes || null,
      verifySha256: cfg.verifySha256 ?? true,
    });
    this._hexsigHubLoader = loader;
    return loader;
  }

  mountHexSigPack(packBytes, meta = {}, { autoMounted = false } = {}) {
    const inputBytes = toUint8Array(packBytes);
    if (!inputBytes || inputBytes.length === 0) {
      return { ok: false, reason: 'invalid_pack_bytes', entryCount: 0, wasmMounted: false };
    }

    let rawBytes = inputBytes;
    try {
      if (isGzipBytes(inputBytes)) {
        rawBytes = gunzipBounded(inputBytes, meta?.maxBytes, meta?.maxCompressedBytes);
      }
    } catch (err) {
      return { ok: false, reason: err?.message || 'gunzip_failed', entryCount: 0, wasmMounted: false };
    }

    let decoded;
    try {
      decoded = decodeHsig1Pack(rawBytes);
    } catch (err) {
      return { ok: false, reason: err?.message || 'decode_failed', entryCount: 0, wasmMounted: false };
    }

    const packId = String(meta?.packId || `pack_${this._mountedHexSigPacks.size + 1}`);
    if (this._mountedHexSigPacks.has(packId)) {
      const existing = this._mountedHexSigPacks.get(packId);
      return {
        ok: true,
        packId: existing.packId,
        entryCount: existing.entryCount,
        archMask: existing.archMask,
        wasmMounted: existing.wasmMounted,
        wasmMount: existing.wasmMount,
        decoded: existing.decoded,
        alreadyMounted: true,
      };
    }
    if (meta && meta.libId != null && Number.isInteger(meta.libId) && meta.libId >= 0) {
      this.hexsigIndex.libs[meta.libId] = {
        libId: meta.libId,
        packId,
        vendor: meta.vendor || '',
        kind: meta.libKind ?? meta.kind ?? 0,
        libName: meta.libName || packId,
        format: meta.format, platforms: meta.platforms, sourceSig: meta.sourceSig, autoMounted,
      };
    }

    for (const entry of decoded.entries) {
      this.hexsigIndex.addEntry(entry);
    }

    let wasmMount = null;
    if (meta?.preferWasm !== false && meta?._engine !== 'js') {
      wasmMount = mountHexSigPackToWasm(rawBytes, decoded, meta || {});
    }

    const record = {
      packId,
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
      entryCount: decoded.entryCount,
      archMask: decoded.archMask,
      wasmMounted: Boolean(wasmMount),
      wasmMount,
      decoded,
    };
    this._mountedHexSigPacks.set(packId, record);

    return {
      ok: true,
      packId,
      entryCount: decoded.entryCount,
      archMask: decoded.archMask,
      wasmMounted: Boolean(wasmMount),
      wasmMount,
      decoded,
    };
  }

  /**
   * @param {{ funcVa?: unknown, cfg?: Record<string, unknown>|null, mbaNodes?: unknown, opts?: { commit?: boolean, [key: string]: unknown } }} [params]
   */
  runDeobfuscationPass({ funcVa, cfg = null, mbaNodes = null, opts = {} } = {}) {
    const vaHex = normalizeVaHex(funcVa) || (funcVa != null ? String(funcVa) : null);
    const passOpts = opts && typeof opts === 'object' ? opts : {};
    const shouldCommit = passOpts.commit !== false;

    let cffResult = null;
    let cffRecovered = false;
    if (cfg && typeof cfg === 'object') {
      cffResult = unflattenCffIr(cfg, passOpts);
      cffRecovered = cffResult?.statusCode === CFF_STATUS.RECOVERED;
    }

    const mbaResults = [];
    const pendingAnnotations = [];
    const writtenVas = new Set();
    let simplifiedCount = 0;
    let nodesEliminated = 0;
    if (Array.isArray(mbaNodes)) {
      for (let i = 0; i < mbaNodes.length; i++) {
        const item = mbaNodes[i];
        if (!item || typeof item !== 'object') continue;
        const dag = item.dag || item.expr || item;
        const nodeVa = normalizeVaHex(item.insnVa ?? item.va);
        const res = simplifyMbaDag(dag, passOpts);
        mbaResults.push({
          index: i,
          insnVa: nodeVa,
          ...res,
        });
        if (res?.simplified) {
          simplifiedCount++;
          nodesEliminated += Number(res.stats?.nodesEliminated ?? Math.max(0, (res.origCost ?? 0) - (res.newCost ?? 0)));
          if (nodeVa) {
            const ann = {
              insnVa: nodeVa,
              kind: DEOBF_RECORD_KIND.LOOP_DEOBF,
              source: 'bounded_abstract_vm',
              text: `MBA simplified (${res.stage || res.engine}, cost ${res.origCost ?? '?'}->${res.newCost ?? '?'})`,
            };
            pendingAnnotations.push(ann);
            if (shouldCommit) {
              if (this.deobfOverlay.setAnnotation(ann)) {
                writtenVas.add(nodeVa);
              }
            } else {
              writtenVas.add(nodeVa);
            }
          }
        }
      }
    }

    const summaryParts = [];
    if (cffRecovered) {
      summaryParts.push(`CFF recovered (real=${cffResult.stats?.realBlocks ?? 0}, spine=${cffResult.stats?.spineBlocks ?? 0})`);
    }
    if (simplifiedCount > 0) {
      summaryParts.push(`MBA simplified (${simplifiedCount}/${mbaResults.length}, -${nodesEliminated} cost)`);
    }

    if (vaHex && summaryParts.length > 0) {
      const fnAnn = {
        insnVa: vaHex,
        kind: DEOBF_RECORD_KIND.LOOP_DEOBF,
        source: 'bounded_abstract_vm',
        text: summaryParts.join(' + '),
      };
      pendingAnnotations.push(fnAnn);
      if (shouldCommit) {
        if (this.deobfOverlay.setAnnotation(fnAnn)) {
          writtenVas.add(vaHex);
        }
      } else {
        writtenVas.add(vaHex);
      }
    }
    const overlayCount = writtenVas.size;

    const summary = {
      funcVa: vaHex,
      cff: cffResult,
      cffRecovered,
      mba: {
        total: mbaResults.length,
        simplifiedCount,
        nodesEliminated,
        results: mbaResults,
      },
      overlayCount,
      overlayRevision: this.deobfOverlay.revision,
      ...(shouldCommit ? {} : { pendingAnnotations }),
    };

    if (shouldCommit && vaHex) {
      this._deobfSummaries.set(vaHex, summary);
    }

    return summary;
  }

  /**
   * @param {{ commit?: boolean, funcVa?: unknown, va?: unknown, funcKey?: unknown, symbols?: unknown[], [key: string]: unknown }} [input]
   * @param {{ commit?: boolean, [key: string]: unknown }} [opts]
   */
  recognizeStlPattern(input = {}, opts = {}) {
    const safeInput = input && typeof input === 'object' ? input : {};
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const shouldCommit = safeOpts.commit !== false && safeInput.commit !== false;
    const vaHex = normalizeVaHex(safeInput.funcVa ?? safeInput.va);
    const funcKey = vaHex || (safeInput.funcKey != null ? String(safeInput.funcKey) : 'anonymous');

    let normalizedInput = safeInput;
    if (Array.isArray(safeInput.symbols) && safeInput.symbols.length > 0) {
      const expanded = [];
      for (const sym of safeInput.symbols) {
        const s = String(sym);
        expanded.push(s);
        const demangled = this.demangleDisplayName(s);
        if (demangled && demangled !== s) expanded.push(demangled);
      }
      normalizedInput = { ...safeInput, symbols: expanded };
    }

    const recognizer = shouldCommit ? this.stlRecognizer : createStlPatternRecognizer(4);
    const result = recognizer.recognize(funcKey, normalizedInput);
    if (shouldCommit && vaHex) {
      this._stlByFunc.set(vaHex, result);
    }
    return result;
  }

  ingestWasmAnalysis(wasmAnalysis) {
    if (!wasmAnalysis || typeof wasmAnalysis !== 'object') {
      this._wasmAnalysis = null;
      this._wasmIndex = null;
      return {
        ok: false,
        counts: {
          rmw: 0,
          x86Rmw: 0,
          vtables: 0,
          jumpTables: 0,
          constTables: 0,
          xrefFunctions: 0,
          callgraphNodes: 0,
          objcSwiftSections: 0,
          cxxClasses: 0,
          virtualTreeFolders: 0,
          semanticNames: 0,
          classFieldLayouts: 0,
          tinyFunctions: 0,
        },
      };
    }

    const rmwHits = Array.isArray(wasmAnalysis.rmw?.hits)
      ? wasmAnalysis.rmw.hits
      : (Array.isArray(wasmAnalysis.rmw) ? wasmAnalysis.rmw : []);
    const x86RmwHits = Array.isArray(wasmAnalysis.x86Rmw?.hits)
      ? wasmAnalysis.x86Rmw.hits
      : (Array.isArray(wasmAnalysis.x86Rmw) ? wasmAnalysis.x86Rmw : []);
    const vtableList = Array.isArray(wasmAnalysis.vtables?.vtables)
      ? wasmAnalysis.vtables.vtables
      : (Array.isArray(wasmAnalysis.vtables) ? wasmAnalysis.vtables : []);
    const jumpTableList = Array.isArray(wasmAnalysis.jumpTables?.tables)
      ? wasmAnalysis.jumpTables.tables
      : (Array.isArray(wasmAnalysis.jumpTables?.jumpTables)
        ? wasmAnalysis.jumpTables.jumpTables
        : (Array.isArray(wasmAnalysis.jumpTables) ? wasmAnalysis.jumpTables : []));
    const constTableList = Array.isArray(wasmAnalysis.constTables?.tables)
      ? wasmAnalysis.constTables.tables
      : (Array.isArray(wasmAnalysis.constTables) ? wasmAnalysis.constTables : []);
    const objcSwift = wasmAnalysis.objcSwift && typeof wasmAnalysis.objcSwift === 'object'
      ? wasmAnalysis.objcSwift
      : null;

    const xrefByFunc = new Map();
    const rawByFunc = wasmAnalysis.xrefLinks?.byFunction;
    if (rawByFunc instanceof Map) {
      for (const [k, entry] of rawByFunc.entries()) {
        const key = normalizeVaHex(entry?.start ?? k);
        if (key && entry && typeof entry === 'object') xrefByFunc.set(key, entry);
      }
    } else if (rawByFunc && typeof rawByFunc === 'object') {
      for (const [k, entry] of Object.entries(rawByFunc)) {
        const key = normalizeVaHex(entry?.start ?? k);
        if (key && entry && typeof entry === 'object') xrefByFunc.set(key, entry);
      }
    }

    const vtablesByFunc = new Map();
    for (const v of vtableList) {
      if (!v || typeof v !== 'object') continue;
      const fnKey = normalizeVaHex(v.firstFnVa ?? v.funcVa);
      if (fnKey) pushMapList(vtablesByFunc, fnKey, v);
    }

    const rmwCountByFunc = new Map();
    for (const hit of rmwHits) {
      if (!hit || typeof hit !== 'object') continue;
      const fnKey = normalizeVaHex(hit.funcVa ?? hit.fnVa);
      if (fnKey) incrementMapCount(rmwCountByFunc, fnKey, 1);
    }
    for (const hit of x86RmwHits) {
      if (!hit || typeof hit !== 'object') continue;
      const fnKey = normalizeVaHex(hit.funcVa ?? hit.fnVa);
      if (fnKey) incrementMapCount(rmwCountByFunc, fnKey, 1);
    }

    const jumpTablesByFunc = new Map();
    for (const jt of jumpTableList) {
      if (!jt || typeof jt !== 'object') continue;
      const fnKey = normalizeVaHex(jt.funcVa ?? jt.fnVa);
      if (fnKey) pushMapList(jumpTablesByFunc, fnKey, jt);
    }

    const callgraphByFunc = new Map();
    const cg = wasmAnalysis.callgraph;
    if (cg && typeof cg === 'object') {
      const nodes = Array.isArray(cg.nodes) ? cg.nodes : [];
      const roles = cg.role;
      const scores = cg.score;
      const sccs = cg.scc;
      for (let i = 0; i < nodes.length; i++) {
        const rawNode = nodes[i];
        const vaHex = normalizeVaHex(
          typeof rawNode === 'object' && rawNode !== null
            ? (rawNode.va ?? rawNode.addr ?? rawNode.address ?? rawNode.start)
            : rawNode
        );
        if (!vaHex) continue;
        const role = roles && i < roles.length ? Number(roles[i]) : 0;
        const score = scores && i < scores.length ? Number(scores[i]) : 0;
        const scc = sccs && i < sccs.length ? Number(sccs[i]) : null;
        callgraphByFunc.set(vaHex, {
          nodeIndex: i,
          role,
          roleName: CALLGRAPH_ROLE_NAMES[role] || 'normal',
          score,
          scc,
        });
      }
    }

    const cxxRtti = wasmAnalysis.cxxRtti && typeof wasmAnalysis.cxxRtti === 'object'
      ? wasmAnalysis.cxxRtti
      : null;
    const objcMethods = wasmAnalysis.objcMethods && typeof wasmAnalysis.objcMethods === 'object'
      ? wasmAnalysis.objcMethods
      : null;
    const unifiedMetadata = wasmAnalysis.unifiedMetadata && typeof wasmAnalysis.unifiedMetadata === 'object'
      ? wasmAnalysis.unifiedMetadata
      : null;
    const virtualTree = wasmAnalysis.virtualTree && typeof wasmAnalysis.virtualTree === 'object'
      ? wasmAnalysis.virtualTree
      : null;
    const semanticNames = wasmAnalysis.semanticNames && typeof wasmAnalysis.semanticNames === 'object'
      ? wasmAnalysis.semanticNames
      : null;
    const classFields = wasmAnalysis.classFields && typeof wasmAnalysis.classFields === 'object'
      ? wasmAnalysis.classFields
      : null;
    const tinyFunctions = wasmAnalysis.tinyFunctions && typeof wasmAnalysis.tinyFunctions === 'object'
      ? wasmAnalysis.tinyFunctions
      : null;

    const cxxClassByFunc = new Map();
    const rawCxxByFunc = cxxRtti?.byFunction;
    const hasLazyCxxMap = rawCxxByFunc instanceof Map;
    if (!hasLazyCxxMap && rawCxxByFunc && typeof rawCxxByFunc === 'object') {
      for (const [k, entry] of Object.entries(rawCxxByFunc)) {
        const key = normalizeVaHex(entry?.fnVa ?? k);
        if (key && entry && typeof entry === 'object') cxxClassByFunc.set(key, entry);
      }
    }

    const semanticNameByFunc = new Map();
    const rawSemByFunc = semanticNames?.byFunction;
    const hasLazySemMap = rawSemByFunc instanceof Map;
    if (!hasLazySemMap && rawSemByFunc && typeof rawSemByFunc === 'object') {
      for (const [k, entry] of Object.entries(rawSemByFunc)) {
        const key = normalizeVaHex(entry?.addr ?? k);
        if (key && entry && typeof entry === 'object') semanticNameByFunc.set(key, entry);
      }
    }

    const folderPathByFunc = new Map();
    const rawFnToFolder = virtualTree?.functionToFolderId;
    const hasLazyFolderMap = rawFnToFolder instanceof Map;
    const treeNodes = virtualTree?.nodes;
    const resolveFolderPath = (folderId) => {
      if (typeof folderId !== 'string' || !folderId) return null;
      const node = treeNodes instanceof Map
        ? treeNodes.get(folderId)
        : (treeNodes && typeof treeNodes === 'object' && Object.hasOwn(treeNodes, folderId) ? treeNodes[folderId] : null);
      if (node && typeof node === 'object') {
        if (typeof node.fullPath === 'string' && node.fullPath) return node.fullPath;
        if (typeof node.label === 'string' && node.label) return node.label;
      }
      return folderId;
    };
    if (!hasLazyFolderMap && rawFnToFolder && typeof rawFnToFolder === 'object') {
      for (const [k, folderId] of Object.entries(rawFnToFolder)) {
        const key = normalizeVaHex(k);
        const path = resolveFolderPath(folderId);
        if (key && path) folderPathByFunc.set(key, path);
      }
    }

    const classFieldsByName = new Map();
    const rawLayouts = classFields?.layouts;
    if (rawLayouts instanceof Map) {
      for (const [k, layout] of rawLayouts.entries()) {
        const name = typeof layout?.className === 'string' && layout.className ? layout.className : (typeof k === 'string' ? k : null);
        if (name && layout && typeof layout === 'object') classFieldsByName.set(name, layout);
      }
    } else if (rawLayouts && typeof rawLayouts === 'object') {
      for (const [k, layout] of Object.entries(rawLayouts)) {
        const name = typeof layout?.className === 'string' && layout.className ? layout.className : k;
        if (name && layout && typeof layout === 'object') classFieldsByName.set(name, layout);
      }
    }

    this._wasmAnalysis = wasmAnalysis;
    this._wasmIndex = {
      rmwHits,
      x86RmwHits,
      vtables: vtableList,
      jumpTables: jumpTableList,
      constTables: constTableList,
      objcSwift,
      objcMethods,
      cxxRtti,
      unifiedMetadata,
      virtualTree,
      semanticNames,
      classFields,
      tinyFunctions,
      xrefByFunc,
      vtablesByFunc,
      rmwCountByFunc,
      sortedRmwVas: null,
      jumpTablesByFunc,
      callgraphByFunc,
      cxxClassByFunc,
      semanticNameByFunc,
      folderPathByFunc,
      resolveFolderPath,
      classFieldsByName,
      textVa: toBigIntVa(wasmAnalysis.textVa),
    };

    const objcSwiftSections = Array.isArray(objcSwift?.sectionsScanned) ? objcSwift.sectionsScanned.length : 0;
    const cxxClassesCount = Array.isArray(cxxRtti?.classes) ? cxxRtti.classes.length : 0;
    const virtualTreeFolders = treeNodes instanceof Map
      ? treeNodes.size
      : (treeNodes && typeof treeNodes === 'object' ? Object.keys(treeNodes).length : 0);
    const tinyFunctionsCount = tinyFunctions?.byAddress instanceof Map
      ? tinyFunctions.byAddress.size
      : (tinyFunctions instanceof Map
        ? tinyFunctions.size
        : (typeof tinyFunctions?.counts?.total === 'number'
          ? tinyFunctions.counts.total
          : (tinyFunctions?.byAddress && typeof tinyFunctions.byAddress === 'object'
            ? Object.keys(tinyFunctions.byAddress).length
            : 0)));
    return {
      ok: true,
      counts: {
        rmw: rmwHits.length,
        x86Rmw: x86RmwHits.length,
        vtables: vtableList.length,
        jumpTables: jumpTableList.length,
        constTables: constTableList.length,
        xrefFunctions: xrefByFunc.size,
        callgraphNodes: callgraphByFunc.size,
        objcSwiftSections,
        cxxClasses: cxxClassesCount,
        virtualTreeFolders,
        semanticNames: hasLazySemMap ? rawSemByFunc.size : semanticNameByFunc.size,
        classFieldLayouts: classFieldsByName.size,
        tinyFunctions: tinyFunctionsCount,
      },
    };
  }

  getWasmAnalysis() {
    return this._wasmAnalysis ?? null;
  }

  _emitWorkbenchEvent(name, detail) {
    if (typeof this._dispatchEvent === 'function') {
      try { this._dispatchEvent(name, detail); } catch { recordFallback('v6-workbench-bridge:catch_L1448'); }
      return;
    }
    const doc = globalThis.document;
    if (!doc || typeof doc.dispatchEvent !== 'function') return;
    try {
      const ev = typeof CustomEvent === 'function'
        ? new CustomEvent(name, { detail })
        : { type: name, detail };
      doc.dispatchEvent(ev);
    } catch { recordFallback('v6-workbench-bridge:catch_L1458'); }
  }

  _emitTypeChanged(detail) {
    this._emitWorkbenchEvent('hex:type-changed', detail);
  }

  getCxxRtti() {
    return this._wasmIndex?.cxxRtti ?? this._wasmAnalysis?.cxxRtti ?? null;
  }

  getUnifiedMetadata() {
    return this._wasmIndex?.unifiedMetadata ?? this._wasmAnalysis?.unifiedMetadata ?? null;
  }

  getObjcMethods() {
    return this._wasmIndex?.objcMethods ?? this._wasmAnalysis?.objcMethods ?? null;
  }

  refreshProgressiveVirtualTree({ force = false } = {}) {
    const app = this.app;
    const sym = app?.symbols || null;
    const funcs = sym?.funcs || null;
    const fnCount = sym?.functionCount ?? funcs?.length ?? 0;
    const cxxRtti = this._wasmIndex?.cxxRtti ?? this._wasmAnalysis?.cxxRtti ?? app?.cxxRtti ?? null;
    const objcSwift = this._wasmIndex?.objcSwift ?? this._wasmAnalysis?.objcSwift ?? null;
    const unifiedMetadata = this._wasmIndex?.unifiedMetadata ?? this._wasmAnalysis?.unifiedMetadata ?? null;
    const hasInputs = Boolean(
      (funcs && funcs.length > 0)
      || fnCount > 0
      || (cxxRtti && (cxxRtti.classes?.length > 0 || cxxRtti.byFunction?.size > 0))
      || (objcSwift && objcSwift.counts?.total > 0)
      || (unifiedMetadata && unifiedMetadata.classes?.length > 0)
    );
    if (!hasInputs) {
      this._progressiveVirtualTree = null;
      this._progressiveVirtualTreeKey = null;
      this._progressiveOwners = null;
      return null;
    }
    const key = [
      app?.backend?.gen ?? 0,
      sym?.gen ?? 0,
      fnCount,
      this._autoNamedFunctions?.size ?? 0,
      Boolean(app?.objcModel || app?.objcRuntime),
      Boolean(app?.swiftModel || app?.swiftRuntime),
      Boolean(cxxRtti),
      Boolean(objcSwift),
      Boolean(unifiedMetadata),
      app?.fields?.classes?.size ?? 0,
      app?.fields?.methodOwner?.size ?? 0,
    ].join(':');
    if (!force && this._progressiveVirtualTree && this._progressiveVirtualTreeKey === key && this._progressiveOwners === app?.fields?.methodOwner) {
      return this._progressiveVirtualTree;
    }
    try {
      // Progressive indexing can already have method metadata even when
      // the full language pass has not been requested. Preserve shared IMPs
      // as unclassified instead of arbitrarily picking one of their owners.
      let languages = objcSwift;
      const fields = app?.fields;
      if (!unifiedMetadata && !objcSwift?.objcClasses?.length && fields?.methodOwner?.size) {
        const grouped = new Map();
        for (const [addr, owners] of fields.methodOwner) {
          const name = owners[0]?.className;
          if (!name || !owners.every(owner => owner.className === name)) continue;
          if (!grouped.has(name)) grouped.set(name, {name, methods:[]});
          grouped.get(name).methods.push({addr});
        }
        languages = {...objcSwift, objcClasses:[...grouped.values()]};
      }
      const tree = buildVirtualFolderTree({
        symbols: sym,
        functions: funcs,
        cxxRtti,
        objcSwift:languages,
        unifiedMetadata,
      });
      if (tree && typeof tree.getChildren === 'function' && ((tree.nodes?.size ?? 0) > 1 || (tree.functionToFolderId?.size ?? 0) > 0)) {
        tree.isProgressive = true;
        this._progressiveVirtualTree = tree;
        this._progressiveVirtualTreeKey = key;
        this._progressiveOwners = app?.fields?.methodOwner;
        return tree;
      }
    } catch {
      recordFallback('v6-workbench-bridge:progressive_virtual_tree');
    }
    return null;
  }

  getVirtualTree() {
    const full = this._wasmIndex?.virtualTree ?? this._wasmAnalysis?.virtualTree ?? null;
    if (full && !(full.stats?.totalFunctions > 0 && full.stats.tier4Count === full.stats.totalFunctions
        && this.app?.fields?.methodOwner?.size)) return full;
    const progressive = this.refreshProgressiveVirtualTree();
    return progressive?.stats?.tier1Count ? progressive : full ?? progressive;
  }

  getTinyFunctions() {
    return this._wasmIndex?.tinyFunctions ?? this._wasmAnalysis?.tinyFunctions ?? null;
  }

  getCocitationClusters() {
    return this._wasmIndex?.cocitationClusters ?? this._wasmAnalysis?.cocitationClusters ?? null;
  }

  /** The whole set of inferred names; a new object when the analysis changes. */
  getSemanticNames() {
    return this._wasmIndex?.semanticNames ?? null;
  }

  getSemanticName(va) {
    const idx = this._wasmIndex;
    if (!idx || va == null) return null;
    const vaHex = normalizeVaHex(va);
    if (vaHex && idx.semanticNameByFunc?.has(vaHex)) {
      return idx.semanticNameByFunc.get(vaHex) || null;
    }
    const rawMap = idx.semanticNames?.byFunction;
    if (rawMap instanceof Map) {
      const vaBig = toBigIntVa(va);
      if (vaBig != null && rawMap.has(vaBig)) return rawMap.get(vaBig) || null;
      if (vaHex && rawMap.has(vaHex)) return rawMap.get(vaHex) || null;
    }
    return null;
  }

  getClassFields(className) {
    if (typeof className !== 'string') return null;
    const trimmed = className.trim();
    if (!trimmed) return null;
    const byName = this._wasmIndex?.classFieldsByName;
    if (!byName) return null;
    return byName.get(className) ?? byName.get(trimmed) ?? null;
  }

  _countRmwInRange(vaHex, startBig, endBig, textVaBig) {
    const idx = this._wasmIndex;
    if (!idx) return 0;
    const count = idx.rmwCountByFunc.get(vaHex) || 0;
    if (startBig == null || endBig == null || endBig <= startBig) return count;
    const vas = this._sortedRmwVas(idx, textVaBig);
    // First position whose address is >= va.
    const lowerBound = (va) => {
      let lo = 0;
      let hi = vas.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (vas[mid] < va) lo = mid + 1; else hi = mid;
      }
      return lo;
    };
    return count + lowerBound(endBig) - lowerBound(startBig);
  }

  // REG-ENRICHMENT-RMW-SCAN (#10223): addresses of the hits that name no owner
  // function, sorted once per index. Scanning every hit for each of 174,698
  // functions froze the page for 21 s after the automatic overview.
  _sortedRmwVas(idx, textVaBig) {
    const cached = idx.sortedRmwVas;
    if (cached?.textVa === textVaBig
        && cached.length === idx.rmwHits.length + idx.x86RmwHits.length) return cached.vas;
    const vas = [];
    for (const hits of [idx.rmwHits, idx.x86RmwHits]) {
      for (const h of hits) {
        if (!h || typeof h !== 'object' || h.funcVa != null || h.fnVa != null) continue;
        let hitVa = toBigIntVa(h.va ?? h.insnVa ?? h.loadVa ?? h.storeVa);
        if (hitVa == null && textVaBig != null) {
          const off = h.loadOff ?? h.storeOff ?? h.off;
          if (typeof off === 'number' && Number.isFinite(off) && off >= 0) hitVa = textVaBig + BigInt(Math.trunc(off));
        }
        if (hitVa != null) vas.push(hitVa);
      }
    }
    vas.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // Keep the cache on its owner so clearing or replacing the index also drops it.
    idx.sortedRmwVas = { textVa: textVaBig, length: idx.rmwHits.length + idx.x86RmwHits.length, vas };
    return vas;
  }

  /** The C++ class of one function, without the names, types and counts of
   * getFunctionEnrichment(). Classifying a whole file asks for every function. */
  getFunctionCxxClass(funcVa) {
    const vaHex = normalizeVaHex(funcVa);
    const vaBig = toBigIntVa(funcVa);
    const idx = this._wasmIndex;
    const raw = idx?.cxxRtti?.byFunction instanceof Map ? idx.cxxRtti.byFunction : null;
    const xrefClass = vaHex ? idx?.xrefByFunc?.get(vaHex)?.cxxClass : null;
    return (vaHex && idx?.cxxClassByFunc?.get(vaHex))
      || (raw && ((vaBig != null ? raw.get(vaBig) : null) || (vaHex ? raw.get(vaHex) : null)))
      || (xrefClass && typeof xrefClass === 'object' ? xrefClass : null);
  }

  /**
   * @param {unknown} funcVa
   * @param {{ rawName?: string, name?: string, demangleOpts?: Record<string, unknown>, tilOpts?: Record<string, unknown>, funcEnd?: unknown, textVa?: unknown, stlInput?: Record<string, unknown>, [key: string]: unknown }} [opts]
   */
  getFunctionEnrichment(funcVa, opts = {}) {
    const vaHex = normalizeVaHex(funcVa);
    const vaBig = toBigIntVa(funcVa);
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const idx = this._wasmIndex;
    const xref = vaHex && idx ? (idx.xrefByFunc.get(vaHex) || null) : null;

    let rawName = typeof safeOpts.rawName === 'string' && safeOpts.rawName
      ? safeOpts.rawName
      : (typeof safeOpts.name === 'string' && safeOpts.name ? safeOpts.name : null);

    if (!rawName && vaBig != null) {
      try {
        const fromSyms = this.app?.symbols?.nameAt?.(vaBig);
        if (typeof fromSyms === 'string' && fromSyms) rawName = fromSyms;
      } catch {
        // Ignore symbol lookup errors on partial mocks.
      }
    }
    if (!rawName && vaHex) {
      const decKey = vaBig != null ? vaBig.toString() : null;
      const fromNotes = this.app?.notes?.names?.get?.(vaHex)
        ?? (decKey ? this.app?.notes?.names?.get?.(decKey) : null);
      if (typeof fromNotes === 'string' && fromNotes) rawName = fromNotes;
    }
    if (!rawName && typeof xref?.name === 'string' && xref.name) {
      rawName = xref.name;
    }
    const hexsigMatch = vaHex ? (this._autoNamedFunctions.get(vaHex) || null) : null;
    if (!rawName && typeof hexsigMatch?.newName === 'string' && hexsigMatch.newName) {
      rawName = hexsigMatch.newName;
    }

    const demangledName = rawName ? this.demangleDisplayName(rawName, safeOpts.demangleOpts || null) : null;
    const displayName = demangledName || rawName || (vaHex ? `sub_${vaHex.slice(2)}` : null);

    let tilSignature = null;
    if (rawName && typeof this.tilResolver?.resolveSymbol === 'function') {
      tilSignature = this.tilResolver.resolveSymbol(rawName, safeOpts.tilOpts || {}) || null;
      if (!tilSignature && demangledName && demangledName !== rawName) {
        tilSignature = this.tilResolver.resolveSymbol(demangledName, safeOpts.tilOpts || {}) || null;
      }
    }

    const vtableRefs = Array.isArray(xref?.vtableRefs) && xref.vtableRefs.length > 0
      ? xref.vtableRefs.slice()
      : (vaHex && idx?.vtablesByFunc.get(vaHex) ? idx.vtablesByFunc.get(vaHex).slice() : []);
    const constTableRefs = Array.isArray(xref?.constTableRefs) ? xref.constTableRefs.slice() : [];
    const tags = Array.isArray(xref?.tags) ? xref.tags.slice() : [];
    const callgraph = vaHex && idx ? (idx.callgraphByFunc.get(vaHex) || null) : null;

    const endBig = toBigIntVa(safeOpts.funcEnd ?? xref?.end);
    const textVaBig = toBigIntVa(safeOpts.textVa) ?? idx?.textVa ?? null;
    const rmwHitCount = vaHex ? this._countRmwInRange(vaHex, vaBig, endBig, textVaBig) : 0;
    const jumpTables = vaHex && idx?.jumpTablesByFunc.get(vaHex)
      ? idx.jumpTablesByFunc.get(vaHex).slice()
      : [];

    const overlayAnnotation = vaHex ? (this.deobfOverlay?.getAnnotation?.(vaHex) || null) : null;
    const overlaySummary = vaHex ? (this._deobfSummaries.get(vaHex) || null) : null;

    let stl = null;
    if (safeOpts.stlInput && typeof safeOpts.stlInput === 'object') {
      stl = this.recognizeStlPattern({ funcVa: vaHex, ...safeOpts.stlInput });
    } else if (vaHex) {
      stl = this._stlByFunc.get(vaHex) || null;
    }

    const cxxClass = this.getFunctionCxxClass(funcVa);
    const rawSemMap = idx?.semanticNames?.byFunction instanceof Map ? idx.semanticNames.byFunction : null;
    const semanticName = (vaHex && idx?.semanticNameByFunc?.get(vaHex))
      || (rawSemMap && ((vaBig != null ? rawSemMap.get(vaBig) : null) || (vaHex ? rawSemMap.get(vaHex) : null)))
      || null;
    const rawFolderMap = idx?.virtualTree?.functionToFolderId instanceof Map ? idx.virtualTree.functionToFolderId : null;
    const rawFolderId = rawFolderMap
      ? ((vaBig != null ? rawFolderMap.get(vaBig) : null) || (vaHex ? rawFolderMap.get(vaHex) : null))
      : null;
    const virtualFolderPath = (vaHex && idx?.folderPathByFunc?.get(vaHex))
      || (rawFolderId && typeof idx?.resolveFolderPath === 'function' ? idx.resolveFolderPath(rawFolderId) : null)
      || (typeof semanticName?.folderPath === 'string' && semanticName.folderPath ? semanticName.folderPath : null);

    return {
      funcVa: vaHex,
      rawName,
      displayName,
      demangledName,
      tilSignature,
      wasmHints: {
        available: Boolean(idx),
        vtableRefs,
        constTableRefs,
        tags,
        callgraph,
        rmwHitCount,
        jumpTableCount: jumpTables.length,
        jumpTables,
        hasObjcSwift: Boolean(idx?.objcSwift),
      },
      hexsigMatch,
      deobfOverlay: {
        hasOverlay: Boolean(
          overlayAnnotation
          || overlaySummary?.cffRecovered
          || (overlaySummary?.mba?.simplifiedCount > 0)
          || (overlaySummary?.overlayCount > 0)
        ),
        annotation: overlayAnnotation,
        summary: overlaySummary,
      },
      stl,
      cxxClass,
      semanticName,
      virtualFolderPath,
    };
  }

  getActivePopoverKind() {
    return this._activePopoverKind;
  }

  closeActivePopover() {
    if (typeof this._activePopoverCleanup === 'function') {
      try {
        this._activePopoverCleanup();
      } catch {
        // Ignore cleanup errors on detached nodes.
      }
    }
    this._activePopoverCleanup = null;
    this._activePopoverKind = null;
  }

  _mountPopover(kind, renderFn, controller, options = {}) {
    this.closeActivePopover();
    const doc = options.document || (typeof document !== 'undefined' ? document : null);
    const container = options.container || doc?.body || null;
    this._activePopoverKind = kind;
    if (!doc || !container) {
      this._activePopoverCleanup = () => {
        controller?.close?.();
      };
      return { kind, controller, mounted: false };
    }
    const previousFocus = doc.activeElement ?? null;
    const overlayAc = new AbortController();
    const userOnClose = typeof options.onClose === 'function' ? options.onClose : null;
    let userOnCloseCalled = false;
    const invokeUserOnClose = () => {
      if (userOnCloseCalled) return;
      userOnCloseCalled = true;
      safeInvokeCallback(userOnClose);
    };
    const teardownOverlay = () => {
      overlayAc.abort();
    };
    const safeElContains = (rootEl, node) => {
      if (!rootEl || !node || typeof rootEl.contains !== 'function') return false;
      try { return Boolean(rootEl.contains(node)); } catch { return false; }
    };
    let prevFocus = null;
    let mounted = null;
    let focusDuringMount = null;
    const insideOrLost = active => !active || active === doc.body || active === doc.documentElement
      || safeElContains(mounted?.element, active);
    // PR #9993: a renderer may call onClose from destroy; restore focus once.
    let focusRestored = false;
    const restorePopoverFocus = (activeBeforeClose, wasInsideOrLost) => {
      if (focusRestored) return;
      focusRestored = true;
      const activeAfterClose = doc.activeElement;
      const focusMovedExplicitly = activeAfterClose && activeAfterClose !== doc.body && activeAfterClose !== doc.documentElement
        && activeAfterClose !== activeBeforeClose
        && !safeElContains(mounted?.element, activeAfterClose);
      if (options.restoreFocus !== false && wasInsideOrLost && !focusMovedExplicitly && prevFocus && prevFocus.isConnected !== false && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus({ preventScroll: true }); } catch { recordFallback('v6-workbench-bridge:catch_L1758'); }
      }
    };
    try {
      mounted = renderFn(controller, {
        ...options,
        document: doc,
        container,
        managedFocus: true,
        onClose: () => {
          const activeBeforeClose = doc.activeElement;
          const wasInsideOrLost = insideOrLost(activeBeforeClose);
          teardownOverlay();
          if (this._activePopoverKind === kind) {
            this._activePopoverCleanup = null;
            this._activePopoverKind = null;
          }
          invokeUserOnClose();
          if (mounted) restorePopoverFocus(activeBeforeClose, wasInsideOrLost);
          else focusDuringMount = activeBeforeClose;
        },
      });
      // UI-CLOSE-DURING-MOUNT (tests/fe-sweep-r2-track-07.test.mjs):
      // The renderer owns insertion. A synchronous close during appendChild
      // must not reattach the dialog or install handlers on the closed view.
      prevFocus = previousFocus && !safeElContains(mounted?.element, previousFocus) ? previousFocus : null;
      if (overlayAc.signal.aborted) {
        // Only now can we tell if the focused node belonged to the closed dialog.
        restorePopoverFocus(focusDuringMount, insideOrLost(focusDuringMount));
        return { kind, controller, mounted: false };
      }
    } catch (err) {
      teardownOverlay();
      try { mounted?.destroy?.(); } catch { recordFallback('v6-workbench-bridge:catch_mount_destroy'); }
      try { controller?.close?.(); } catch { recordFallback('v6-workbench-bridge:catch_mount_close'); }
      if (this._activePopoverKind === kind) {
        this._activePopoverCleanup = null;
        this._activePopoverKind = null;
      }
      throw err;
    }
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', (ev) => {
        if (ev?.isComposing || ev?.keyCode === 229) return;
        if (ev?.key !== 'Escape' || ev.defaultPrevented) return;
        ev.preventDefault?.();
        this.closeActivePopover();
      }, { signal: overlayAc.signal, capture: true });
      doc.addEventListener('pointerdown', (ev) => {
        const el = mounted?.element;
        if (!el || !ev?.target) return;
        if (safeElContains(el, ev.target)) return;
        this.closeActivePopover();
      }, { signal: overlayAc.signal, capture: true });
    }
    const stops = mounted?.element ? visibleDialogTabStops(mounted.element) : [];
    const focusTarget = stops.find(node => node.matches?.('input:not([type=checkbox]), textarea, select'))
      || stops.find(node => node.matches?.('button[aria-pressed="true"]'))
      || stops.find(node => node.matches?.('button'))
      || stops[0] || mounted?.element;
    if (focusTarget && typeof focusTarget.focus === 'function') {
      try { focusTarget.focus(); } catch { recordFallback('v6-workbench-bridge:catch_L1743'); }
    }
    this._activePopoverCleanup = () => {
      const activeBeforeClose = doc.activeElement;
      const wasInsideOrLost = insideOrLost(activeBeforeClose);
      teardownOverlay();
      mounted?.destroy?.();
      controller?.close?.();
      invokeUserOnClose();
      restorePopoverFocus(activeBeforeClose, wasInsideOrLost);
    };
    return { kind, controller, mounted: true, view: mounted };
  }

  _nextEditSeq() {
    if (typeof this.app?.nextEditSeq === 'function') return this.app.nextEditSeq();
    if (this.app && typeof this.app === 'object') {
      this.app._editHistorySeq = (this.app._editHistorySeq || 0) + 1;
      return this.app._editHistorySeq;
    }
    this._localEditSeq = (this._localEditSeq || 0) + 1;
    return this._localEditSeq;
  }

  _stampLatestTypeTx() {
    const topTx = this.typeTx.undoStack?.[this.typeTx.undoStack.length - 1];
    if (topTx && topTx._seq == null) {
      topTx._seq = this._nextEditSeq();
    }
    if (Array.isArray(this.app?._redoStack)) {
      this.app._redoStack.length = 0;
    }
  }

  _notifyUndoStateChanged() {
    this.typeEditController?.notifyHistoryChanged?.();
    if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('hex:undo-state-changed'));
    }
  }

  _extractSigFromPseudocodeText(text, matchesTarget) {
    if (typeof text !== 'string' || !text.trim()) return null;
    for (const rawLine of text.split('\n')) {
      let line = rawLine.trim();
      if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*') || line.startsWith('#') || line.startsWith('typedef ') || line === '{' || line === '}') continue;
      line = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '').replace(/\s*\{\s*$/, '').trim();
      if (!line || !line.includes('(') || !line.endsWith(')')) continue;
      const checked = validateCTypeSyntax(line, 'function');
      if (checked.valid && matchesTarget(checked.parsed?.name)) return line;
    }
    return null;
  }

  _resolveInferredFunctionSignature(vaHex, vaBig, name, userName) {
    // REG-EDIT-SOURCE-SIGNATURE (tests/v6-wiring-integration.test.mjs):
    // Y on const_param showed uint32_t* a1 or a preceding helper instead
    // of const int * p. Seed only the draft from a matching declaration,
    // and keep the displayed edits authoritative after a rename or patch.
    const proto = vaBig != null && !userName && !this.app?.patches?.size
      ? this.app?.symbols?.functionPrototypeAt?.(vaBig) : null;
    const expected = name || proto?.name;
    // The Mach-O sample displays _sum_to as sum_to. Keep the prefix for
    // user labels and other formats. Only generated addresses ignore case.
    const rawName = !userName && vaBig != null && this.app?.backend?.formatId === 'macho'
      ? this.app?.symbols?.nameAt?.(vaBig) : null;
    const cName = rawName === expected && rawName?.startsWith('_') ? rawName.slice(1) : null;
    const matchesTarget = candidate => Boolean(candidate) && (expected
      ? candidate === expected || candidate === cName
      : vaHex && candidate.toLowerCase() === `sub_${vaHex.slice(2)}`);
    const usePrototype = proto && typeof proto === 'object' && (!proto.name || matchesTarget(proto.name))
      && !hasSignatureEdits(this.app?.notes, vaHex);
    if (usePrototype && typeof proto.signature === 'string') {
      const checked = validateCTypeSyntax(proto.signature, 'function');
      if (checked.valid && matchesTarget(checked.parsed?.name)) return proto.signature.trim();
    }
    if (typeof document !== 'undefined' && vaBig != null) {
      const fbCode = document.getElementById?.(`ui-pseudocode-fb-${vaBig.toString(16)}`);
      const sigEl = fbCode?.querySelector?.('.ui-pseudocode-line.is-sig')
        || document.querySelector?.('.ui-pseudocode .ui-pseudocode-line.is-sig');
      if (sigEl) {
        const curFn = this.app?.router?.current?.params?.address;
        let matchesActive = true;
        if (curFn) {
          try { matchesActive = BigInt(curFn) === vaBig; } catch { matchesActive = false; }
        }
        if (matchesActive) {
          const fromDom = this._extractSigFromPseudocodeText(sigEl.textContent || '', matchesTarget);
          if (fromDom) return fromDom;
        }
      }
    }
    if (vaHex && typeof this.app?._pseudocodeCache?.get === 'function') {
      const cached = this.app._pseudocodeCache.get(vaHex);
      const fromCache = this._extractSigFromPseudocodeText(cached, matchesTarget);
      if (fromCache) return fromCache;
    }
    if (usePrototype && !proto.signature && expected) {
      const ret = proto.returnType || 'int64_t';
      const params = Array.isArray(proto.params) ? proto.params : (Array.isArray(proto.parameters) ? proto.parameters : []);
      const paramsText = params.length > 0
        ? params.map((p, idx) => `${p?.type || 'int64_t'} ${p?.name || `a${idx + 1}`}`).join(', ')
        : 'void';
      const candidate = `${ret} ${expected}(${paramsText})`;
      if (validateCTypeSyntax(candidate, 'function').valid) return candidate;
    }
    return null;
  }

  _resolveInferredVarType(vaHex, varKey, displayName) {
    if (!varKey && !displayName) return null;
    const names = Array.from(new Set([displayName, varKey].filter(Boolean)));
    const matchDeclInText = (text) => {
      if (typeof text !== 'string' || !text) return null;
      for (const ident of names) {
        const esc = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|[(,;\\n])\\s*([A-Za-z_][A-Za-z0-9_\\s*]*?)\\s+${esc}\\b`);
        const m = re.exec(text);
        if (m && m[1]) {
          const candidate = m[1].trim().replace(/\s+/g, ' ');
          if (candidate && candidate !== 'return' && validateCTypeSyntax(candidate, 'local').valid) {
            return candidate;
          }
        }
      }
      return null;
    };
    if (typeof document !== 'undefined') {
      const codeEl = document.querySelector?.('.ui-pseudocode');
      if (codeEl?.textContent) {
        const found = matchDeclInText(codeEl.textContent);
        if (found) return found;
      }
    }
    if (vaHex && typeof this.app?._pseudocodeCache?.get === 'function') {
      const found = matchDeclInText(this.app._pseudocodeCache.get(vaHex));
      if (found) return found;
    }
    return null;
  }

  openTypeEditPopover(target = {}, options = {}) {
    this.closeActivePopover();
    const vaHex = normalizeVaHex(target.va ?? target.address);
    const vaBig = toBigIntVa(vaHex);
    const kind = target.kind || 'function';
    const isVarTarget = (kind === 'local' || kind === 'param') && Boolean(target.varKey);
    const userName = vaBig != null ? this.app?.notes?.nameOf?.(vaBig) : null;
    const targetName = (kind === 'function' && userName) || target.name || userName
      || (vaBig != null ? this.app?.symbols?.nameAt?.(vaBig) : null);
    const name = targetName || (vaHex ? `sub_${vaHex.slice(2)}` : 'fn');
    const notesKey = target.notesKey
      ? String(target.notesKey)
      : (isVarTarget && vaBig != null ? `${vaBig.toString()}:${target.varKey}` : (vaHex || '0x0'));
    const defaultType = kind === 'function' ? `int64_t ${name}(int64_t a1)` : 'int64_t';
    let savedType = null;
    if (!target.currentType && vaHex) {
      const typesMap = this.app?.notes?.types;
      if (isVarTarget) {
        savedType = (vaBig != null && typeof this.app?.notes?.typeOf === 'function'
          ? this.app.notes.typeOf(vaBig, target.varKey)
          : null)
          ?? (typesMap && typeof typesMap.get === 'function' ? (typesMap.get(notesKey) ?? null) : null);
      } else if (typesMap && typeof typesMap.get === 'function') {
        savedType = typesMap.get(vaHex) ?? (vaBig != null ? (typesMap.get(vaBig) ?? typesMap.get(vaBig.toString())) : null) ?? null;
      }
    }
    let inferredType = null;
    if (!target.currentType && !savedType) {
      inferredType = kind === 'function'
        ? this._resolveInferredFunctionSignature(vaHex, vaBig, targetName, userName)
        : (isVarTarget ? (target.inferredType || this._resolveInferredVarType(vaHex, target.varKey, name)) : null);
    }
    const persistedType = savedType != null && savedType !== ''
      ? String(savedType)
      : (target.currentType != null && target.hasSavedType !== false ? String(target.currentType) : null);
    const resolvedPinned = target.pinned !== undefined
      ? Boolean(target.pinned)
      : Boolean(notesKey && this.pinnedMasks && (this.pinnedMasks[notesKey] || (!isVarTarget && vaHex && this.pinnedMasks[vaHex])));
    this.typeEditController.openForTarget({
      kind,
      va: vaHex || '0x0',
      name,
      varKey: target.varKey != null ? String(target.varKey) : null,
      notesKey,
      currentType: target.currentType || savedType || inferredType || defaultType,
      persistedType,
      pinned: resolvedPinned,
    });
    const noteSource = this.app?.notes;
    const sourceGen = this.app?.backend?.gen;
    const sourceSlice = this.app?.store?.get?.('sliceIndex');
    let needsPinReceipt = false;
    return this._mountPopover('type-edit', renderTypeEditPopover, this.typeEditController, {
      ...options,
      canApply: () => this.app?.notes === noteSource && this.app?.backend?.gen === sourceGen
        && this.app?.store?.get?.('sliceIndex') === sourceSlice,
      confirmSave: this.app?.workspace?.confirmEditSave
        ? async (tx) => {
          const workspaceReceipt = this.app.workspace.confirmEditSave();
          needsPinReceipt ||= tx?.beforePinned !== tx?.afterPinned;
          const pinReceipt = needsPinReceipt ? this.sessionPersistence?.flush() : null;
          const [saved, pin] = await Promise.all([workspaceReceipt, pinReceipt]);
          if (pin?.ok) needsPinReceipt = false;
          return saved === 'saved' && needsPinReceipt ? 'failed' : saved;
        }
        : null,
    });
  }

  /** @param {any} [target] @param {any} [options] */
  openManualRecoveryPopover(target = {}, options = {}) {
    this.closeActivePopover();
    const tab = typeof target === 'string' ? target : (target?.tab || 'segment');
    const targetVa = typeof target === 'object' && target ? (normalizeVaHex(target.va ?? target.address) || null) : null;
    this.manualRecoveryController.open(tab);
    return this._mountPopover('manual-recovery', renderManualRecoveryPopover, this.manualRecoveryController, { ...options, targetVa });
  }

  _computeSliceSteps(vaHex, direction = 'backward', rootTarget = null) {
    const vaBig = toBigIntVa(vaHex);
    const funcVaHex = normalizeVaHex(rootTarget?.funcVa ?? vaHex) || vaHex;
    const funcName = rootTarget?.funcName
      || (vaBig != null && typeof this.app?.notes?.getName === 'function' ? this.app.notes.getName(vaBig) : '')
      || (vaBig != null && typeof this.app?.symbols?.nameAt === 'function' ? this.app.symbols.nameAt(vaBig) : '')
      || (vaHex !== '0x0' ? `sub_${vaHex.slice(2)}` : '');
    const steps = [];
    if (vaBig != null && typeof this.app?.computeSlice === 'function') {
      try {
        const computed = this.app.computeSlice(vaBig, { direction, maxDepth: 4, maxNodes: 256 });
        if (Array.isArray(computed?.steps) && computed.steps.length > 0) {
          return { steps: computed.steps, budgetStatus: computed.budgetStatus ?? null };
        }
      } catch { recordFallback('v6-workbench-bridge:catch_L1812'); }
    }
    if (vaHex && vaHex !== '0x0') {
      steps.push({
        va: vaHex,
        funcVa: funcVaHex,
        funcName,
        depth: 0,
        expr: rootTarget?.expr || (direction === 'forward' ? `def @ ${vaHex}` : `use @ ${vaHex}`),
        kind: direction === 'forward' ? 'def' : 'use',
        deobfBadges: [],
      });
    }
    return {
      steps,
      budgetStatus: { visitedNodes: steps.length, maxNodes: 256, depth: 0, maxDepth: 4, truncated: false },
    };
  }

  openSlicePanel(target = {}, options = {}) {
    this.closeActivePopover();
    const vaHex = normalizeVaHex(target.va ?? target.address) || '0x0';
    const funcVaHex = normalizeVaHex(target.funcVa ?? target.va ?? target.address) || vaHex;
    const direction = target.direction === 'forward' ? 'forward' : 'backward';
    const rootTarget = target.rootTarget && typeof target.rootTarget === 'object'
      ? target.rootTarget
      : {
        va: vaHex,
        funcVa: funcVaHex,
        funcName: target.funcName || '',
        varName: target.varName || '',
        expr: target.expr || '',
      };
    const hasExplicitSteps = Array.isArray(target.steps) && target.steps.length > 0;
    const computed = hasExplicitSteps ? null : this._computeSliceSteps(vaHex, direction, rootTarget);
    this.slicePanelController.openSlice({
      direction,
      rootTarget,
      steps: hasExplicitSteps ? target.steps : (computed?.steps ?? []),
      budgetStatus: target.budgetStatus ?? computed?.budgetStatus ?? null,
    });
    return this._mountPopover('slice-panel', renderSlicePanel, this.slicePanelController, { ...options, restoreFocus: false });
  }

  openExportInteropModal(options = {}) {
    this.closeActivePopover();
    const state = this._buildInteropState();
    this.exportInteropController.open({
      format: options.format || 'c-header',
      model: {
        functions: state.functions,
        selectedFunction: state.selectedFunction,
        binaryName: state.binaryName,
        binarySha256: state.binarySha256,
        arch: state.arch,
        imageBase: state.imageBase,
        structs: state.structs,
        globals: state.globals,
        fileInfo: state.fileInfo,
        summary: state.summary,
        analysisFunctions: state.analysisFunctions,
        classes: state.classes,
        fields: state.fields,
        notes: state.notes,
        pseudocodeByAddr: state.pseudocodeByAddr,
      },
      deltaState: { ...state.delta, fingerprint:this.app?._currentDeltaFingerprint?.() },
    });
    return this._mountPopover('export-interop', renderExportInteropModal, this.exportInteropController, options);
  }

  async _confirmImportedTypes() {
    const app = this.app;
    let receipt = null;
    try { receipt = await app?.workspace?.confirmEditSave?.(); }
    catch { recordFallback('v6-workbench-bridge:import-save'); receipt = 'failed'; }
    if (receipt !== 'failed') return;
    app._reportSaveError?.(app.notes?.lastSaveError
      ?? Object.assign(new Error('Some imported types are not saved.'), { code: 'STORAGE_ERROR' }));
  }

  _applyNotesDelta(tx, direction) {
    const pinEntries = tx?.deltas?.pinMaskDelta;
    if (Array.isArray(pinEntries) && this.pinnedMasks) {
      const list = direction === 'undo' ? [...pinEntries].reverse() : pinEntries;
      for (const entry of list) {
        if (!entry?.key) continue;
        const val = direction === 'undo' ? entry.before : entry.after;
        if (val) this.pinnedMasks[entry.key] = 1;
        else delete this.pinnedMasks[entry.key];
      }
    }
    const entries = tx?.deltas?.notesDelta;
    const notes = this.app?.notes;
    if (!Array.isArray(entries) || !(notes?.types instanceof Map)) return;
    const previous = new Map();
    const undo = direction === 'undo';
    for (const entry of undo ? [...entries].reverse() : entries) {
      if (!entry?.key) continue;
      if (!previous.has(entry.key)) previous.set(entry.key, notes.types.get(entry.key));
      const value = undo ? entry.before : entry.after;
      if (value == null || value === '') notes.types.delete(entry.key);
      else notes.types.set(entry.key, value);
    }
    // A transaction may touch one key several times. Persist just its final
    // change, including an explicit deletion, before notifying observers.
    let marked = false;
    if (typeof notes.markTypeEdited === 'function') {
      for (const [key, old] of previous) {
        if (notes.types.get(key) === old) continue;
        notes.markTypeEdited(key);
        marked = true;
      }
      if (marked) notes.saveTypeEdits?.(); // REG-TYPE-PRIMARY-SAVE
    }
    if (!marked && typeof notes._revCounter === 'number') notes._revCounter += 1;
  }

  _emitNotesDeltaTypeChange(tx, action) {
    const entries = tx?.deltas?.notesDelta;
    if (!Array.isArray(entries) || entries.length === 0) return;
    const valid = entries.filter((entry) => entry && entry.key);
    if (valid.length === 0) return;
    // Aggregate final value per unique key in exact _applyNotesDelta order (undo: reverse, redo: forward).
    const finalByKey = new Map();
    if (action === 'undo') {
      for (let i = valid.length - 1; i >= 0; i--) {
        const entry = valid[i];
        finalByKey.set(String(entry.key), entry.before);
      }
    } else {
      for (const entry of valid) {
        finalByKey.set(String(entry.key), entry.after);
      }
    }
    const deletedKeys = [];
    const updatedKeys = [];
    for (const [k, nextVal] of finalByKey.entries()) {
      if (nextVal == null || nextVal === '') deletedKeys.push(k);
      else updatedKeys.push(k);
    }
    if (finalByKey.size === 1) {
      const [[onlyKey, nextVal]] = finalByKey.entries();
      const afterType = nextVal != null && nextVal !== '' ? String(nextVal) : null;
      const addrPart = onlyKey.includes(':') ? onlyKey.split(':')[0] : onlyKey;
      const resolvedAddr = normalizeVaHex(addrPart) || onlyKey;
      this._emitTypeChanged({
        addr: resolvedAddr,
        notesKey: onlyKey,
        action,
        afterType,
        deletedKeys,
        updatedKeys,
        bulk: false,
      });
    } else {
      this._emitTypeChanged({
        addr: null,
        action,
        deletedKeys,
        updatedKeys,
        bulk: true,
      });
    }
    this.sessionPersistence?.notifyDeltaChanged?.();
  }

  // PR #9993 (tests/fe-sweep-r2-track-07.test.mjs): standalone popovers
  // undo just the type edit. Moving it past a display/manual edit must not
  // erase that edit on redo or revive the old pin on a later global undo.
  _replayPopoverEdit(direction) {
    const undo = direction === 'undo';
    const stack = undo ? this.typeTx.undoStack : this.typeTx.redoStack;
    let index = stack.length - 1;
    while (index >= 0 && stack[index].label !== 'type-edit') index -= 1;
    if (this.typeTx.activeTx || index < 0) return { ok: false, reason: `nothing-to-${direction}` };
    const replay = () => this._replayTypeHistory(direction, true);
    const tx = stack[index];
    if (index === stack.length - 1 && !tx.deltas?.notesDelta?.length) return replay();

    // Note values are replayed as deltas, but pins live in every snapshot.
    // Only rebase the touched pins in intervening snapshots. Reuse the
    // transaction manager for ordering, byte accounting and invalidation.
    const pins = tx.deltas?.pinMaskDelta || [];
    const withPins = (snapshot) => {
      const pinnedMasks = { ...snapshot.pinnedMasks };
      for (const pin of pins) {
        if (undo ? pin.before : pin.after) pinnedMasks[pin.key] = 1;
        else delete pinnedMasks[pin.key];
      }
      return { ...snapshot, pinnedMasks };
    };
    const original = stack.slice(index);
    const crossed = original.slice(1).map(entry => ({
      ...entry,
      beforeSnapshot: withPins(entry.beforeSnapshot),
      afterSnapshot: withPins(entry.afterSnapshot),
    }));
    const current = this.exportV2DeltaFields();
    const moved = {
      ...tx,
      beforeSnapshot: undo ? withPins(current) : current,
      afterSnapshot: undo ? current : withPins(current),
    };
    stack.splice(index, original.length, ...crossed, moved);
    try {
      return replay();
    } finally {
      // Invalidation/restore can throw before the manager moves the entry.
      if (stack[stack.length - 1] === moved) stack.splice(index, original.length, ...original);
    }
  }

  undoTypeEdit() {
    return this._replayTypeHistory('undo');
  }

  redoTypeEdit() {
    return this._replayTypeHistory('redo');
  }

  _replayTypeHistory(direction, typeOnly = false) {
    const undo = direction === 'undo';
    const history = this.typeTx;
    if (!(undo ? history.canUndo() : history.canRedo())) {
      return { ok: false, reason: `nothing-to-${direction}` };
    }
    const stack = undo ? history.undoStack : history.redoStack;
    const tx = stack[stack.length - 1];
    const syncing = this._syncingTypeTx;
    let res;
    try {
      // A type-only restore must not reload the independent manual editor
      // and clear its own undo history (#9993, R2-T7-05).
      if (typeOnly) this._syncingTypeTx = true;
      res = history[direction]();
    } finally {
      this._syncingTypeTx = syncing;
    }
    if (res?.ok && tx) {
      this._applyNotesDelta(tx, direction);
      const noteEntry = tx.deltas?.notesDelta?.[0];
      if (noteEntry?.key) {
        const field = undo ? 'before' : 'after';
        const key = String(noteEntry.key);
        const vaHex = normalizeVaHex(key.split(':', 1)[0]) || key;
        this.app?._pseudocodeCache?.delete?.(vaHex);
        this.typeEditController?.syncFromExternal?.({
          va: vaHex,
          notesKey: key,
          currentType: noteEntry[field] ?? '',
          persistedType: noteEntry[field] ?? null,
          pinned: Boolean(tx.deltas?.pinMaskDelta?.[0]?.[field]),
        });
      }
      this._emitNotesDeltaTypeChange(tx, direction);
      this._notifyUndoStateChanged();
    }
    return res;
  }

  _buildInteropState() {
    const notes = this.app?.notes;
    const functions = [];
    const functionsByVa = new Map();
    if (notes?.names instanceof Map) {
      for (const [va, name] of notes.names.entries()) {
        const vaHex = normalizeVaHex(va);
        if (!vaHex) continue;
        const vaBig = toBigIntVa(vaHex);
        const entry = {
          va: vaHex,
          name: String(name),
          sig: String(notes.types?.get?.(va) ?? notes.types?.get?.(vaHex) ?? notes.types?.get?.(vaBig) ?? ''),
        };
        const comment = notes.comments?.get?.(va) ?? notes.comments?.get?.(vaHex) ?? notes.comments?.get?.(vaBig);
        if (comment != null && String(comment) !== '') entry.comment = String(comment);
        functionsByVa.set(vaHex, entry);
        functions.push(entry);
      }
    }

    const storeFileInfo = this.app?.store?.get?.('fileInfo') || null;
    const storeFile = this.app?.store?.get?.('file') || null;
    const arch = this.app?.store?.get?.('architecture') ?? storeFileInfo?.arch ?? storeFileInfo?.architecture ?? undefined;
    const resolvedSha256 = this._binarySha256 || storeFileInfo?.sha256 || null;
    const fileInfo = {
      name: String(storeFile?.name ?? storeFileInfo?.name ?? storeFileInfo?.fileName ?? 'binary'),
      ...(storeFileInfo?.format || storeFileInfo?.formatId ? { format: String(storeFileInfo.format ?? storeFileInfo.formatId) } : {}),
      ...(arch ? { arch: String(arch) } : {}),
      ...(storeFileInfo?.bits != null ? { bits: Number(storeFileInfo.bits) } : {}),
      ...(resolvedSha256 ? { sha256: String(resolvedSha256) } : {}),
    };

    const callgraphByFunc = this._wasmIndex?.callgraphByFunc instanceof Map ? this._wasmIndex.callgraphByFunc : null;
    const cgInDegByHex = new Map();
    const cgOutDegByHex = new Map();
    const rawCg = this._wasmAnalysis?.callgraph;
    if (rawCg && typeof rawCg === 'object' && (Array.isArray(rawCg.nodes) || ArrayBuffer.isView(rawCg.nodes))) {
      const cgNodeHex = Array.from(rawCg.nodes, (n) => normalizeVaHex(n));
      if ((Array.isArray(rawCg.edgeSrc) || ArrayBuffer.isView(rawCg.edgeSrc)) && (Array.isArray(rawCg.edgeDst) || ArrayBuffer.isView(rawCg.edgeDst))) {
        const edgeLen = Math.min(rawCg.edgeSrc.length, rawCg.edgeDst.length);
        for (let i = 0; i < edgeLen; i++) {
          const s = Number(rawCg.edgeSrc[i]);
          const d = Number(rawCg.edgeDst[i]);
          if (Number.isInteger(s) && s >= 0 && s < cgNodeHex.length && Number.isInteger(d) && d >= 0 && d < cgNodeHex.length) {
            const srcHex = cgNodeHex[s];
            const dstHex = cgNodeHex[d];
            if (srcHex) cgOutDegByHex.set(srcHex, (cgOutDegByHex.get(srcHex) || 0) + 1);
            if (dstHex) cgInDegByHex.set(dstHex, (cgInDegByHex.get(dstHex) || 0) + 1);
          }
        }
      } else if (Array.isArray(rawCg.edges)) {
        for (const edge of rawCg.edges) {
          if (!edge) continue;
          const rawFrom = Array.isArray(edge) ? edge[0] : (edge.from ?? edge.caller ?? edge.source ?? null);
          const rawTo = Array.isArray(edge) ? edge[1] : (edge.to ?? edge.callee ?? edge.target ?? null);
          const srcHex = (typeof rawFrom === 'number' && Number.isInteger(rawFrom) && rawFrom >= 0 && rawFrom < cgNodeHex.length)
            ? cgNodeHex[rawFrom] : normalizeVaHex(rawFrom);
          const dstHex = (typeof rawTo === 'number' && Number.isInteger(rawTo) && rawTo >= 0 && rawTo < cgNodeHex.length)
            ? cgNodeHex[rawTo] : normalizeVaHex(rawTo);
          if (srcHex) cgOutDegByHex.set(srcHex, (cgOutDegByHex.get(srcHex) || 0) + 1);
          if (dstHex) cgInDegByHex.set(dstHex, (cgInDegByHex.get(dstHex) || 0) + 1);
        }
      }
    }
    const tinyRaw = this.getTinyFunctions?.() ?? this._wasmAnalysis?.tinyFunctions ?? null;
    const tinyMap = tinyRaw?.byAddress instanceof Map ? tinyRaw.byAddress : (tinyRaw instanceof Map ? tinyRaw : null);
    const analysisFunctions = [];
    const seenFnAddrs = new Set();
    const rawFnSources = [];
    const pushFnSource = (src) => {
      if (!src) return;
      if (Array.isArray(src) || ArrayBuffer.isView(src)) {
        for (const item of /** @type {any} */ (src)) rawFnSources.push(item);
      } else if (src instanceof Map) {
        for (const item of src.values()) rawFnSources.push(item);
      }
    };
    pushFnSource(this.app?.program?.funcs);
    pushFnSource(this.app?.symbols?.funcs ?? this.app?.symbols?.functions);
    for (const fn of rawFnSources) {
      const rawAddr = (typeof fn === 'bigint' || typeof fn === 'number' || typeof fn === 'string') ? fn : (fn?.addr ?? fn?.address ?? fn?.start ?? fn?.va);
      const vaHex = normalizeVaHex(rawAddr);
      if (!vaHex || seenFnAddrs.has(vaHex)) continue;
      seenFnAddrs.add(vaHex);
      const vaBig = toBigIntVa(vaHex);
      const cgEntry = callgraphByFunc?.get(vaHex) || null;
      const tinyEntry = tinyMap?.get(vaBig) ?? tinyMap?.get(vaHex) ?? (tinyRaw?.byAddress && typeof tinyRaw.byAddress === 'object' ? tinyRaw.byAddress[vaHex] : null);
      const resolvedName = (vaBig != null ? this.app?.symbols?.nameAt?.(vaBig) : null)
        ?? fn?.name ?? fn?.label ?? `sub_${vaHex.slice(2)}`;
      analysisFunctions.push({
        address: vaHex,
        name: String(resolvedName),
        ...(fn?.size != null ? { size: Number(fn.size) } : {}),
        ...(cgEntry || cgInDegByHex.has(vaHex) || cgOutDegByHex.has(vaHex) ? {
          callerCount: cgInDegByHex.has(vaHex)
            ? cgInDegByHex.get(vaHex)
            : (Array.isArray(cgEntry?.callers) ? cgEntry.callers.length : Number(cgEntry?.callerCount ?? 0)),
          calleeCount: cgOutDegByHex.has(vaHex)
            ? cgOutDegByHex.get(vaHex)
            : (Array.isArray(cgEntry?.callees) ? cgEntry.callees.length : Number(cgEntry?.calleeCount ?? 0)),
        } : {}),
        ...(typeof fn?.isSdk === 'boolean' ? { isSdk: fn.isSdk } : {}),
        ...(tinyEntry ? { isTiny: true } : {}),
      });
    }
    if (analysisFunctions.length === 0 && callgraphByFunc && callgraphByFunc.size > 0) {
      for (const [vaHex, cgEntry] of callgraphByFunc.entries()) {
        if (seenFnAddrs.has(vaHex)) continue;
        seenFnAddrs.add(vaHex);
        const vaBig = toBigIntVa(vaHex);
        const resolvedName = (vaBig != null ? this.app?.symbols?.nameAt?.(vaBig) : null) ?? `sub_${vaHex.slice(2)}`;
        analysisFunctions.push({
          address: vaHex,
          name: String(resolvedName),
          callerCount: cgInDegByHex.has(vaHex)
            ? cgInDegByHex.get(vaHex)
            : (Array.isArray(cgEntry?.callers) ? cgEntry.callers.length : Number(cgEntry?.callerCount ?? 0)),
          calleeCount: cgOutDegByHex.has(vaHex)
            ? cgOutDegByHex.get(vaHex)
            : (Array.isArray(cgEntry?.callees) ? cgEntry.callees.length : Number(cgEntry?.calleeCount ?? 0)),
        });
      }
    }

    const classes = [];
    const seenClasses = new Set();
    const pushClass = (entry) => {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      if (!name || seenClasses.has(name)) return;
      seenClasses.add(name);
      classes.push({
        name,
        ...(entry.kind ? { kind: String(entry.kind) } : {}),
        ...(entry.vendor !== undefined ? { vendor: entry.vendor } : {}),
        ...(typeof entry.isSdk === 'boolean' ? { isSdk: entry.isSdk } : {}),
        ...(entry.methodCount != null ? { methodCount: Number(entry.methodCount) } : {}),
        ...(entry.address ? { address: normalizeVaHex(entry.address) || String(entry.address) } : {}),
      });
    };
    const cxxRtti = this.getCxxRtti?.();
    if (Array.isArray(cxxRtti?.classes)) {
      for (const cls of cxxRtti.classes) {
        pushClass({
          name: cls?.name ?? cls?.demangled ?? cls?.className,
          kind: cls?.kind || 'cpp',
          vendor: cls?.vendor ?? null,
          isSdk: Boolean(cls?.isSdk || cls?.vendor),
          methodCount: Array.isArray(cls?.methods) ? cls.methods.length : (cls?.methodCount ?? cls?.vtableSize),
          address: cls?.vtableAddr ?? cls?.typeinfoAddr ?? cls?.address ?? cls?.va,
        });
      }
    }
    const unified = this.getUnifiedMetadata?.();
    const unifiedClasses = Array.isArray(unified?.classes) ? unified.classes : (Array.isArray(unified) ? unified : []);
    for (const cls of unifiedClasses) {
      pushClass({
        name: cls?.name ?? cls?.className,
        kind: cls?.kind ?? cls?.language,
        vendor: cls?.vendor ?? null,
        isSdk: Boolean(cls?.isSdk || cls?.vendor),
        methodCount: Array.isArray(cls?.methods) ? cls.methods.length : cls?.methodCount,
        address: cls?.address ?? cls?.va,
      });
    }
    const objc = this.getObjcMethods?.();
    if (Array.isArray(objc?.classes)) {
      for (const cls of objc.classes) {
        pushClass({
          name: cls?.name ?? cls?.className,
          kind: 'objc',
          vendor: cls?.vendor ?? null,
          isSdk: Boolean(cls?.isSdk),
          methodCount: Array.isArray(cls?.methods) ? cls.methods.length : cls?.methodCount,
          address: cls?.address ?? cls?.va,
        });
      }
    }
    const vtree = this.getVirtualTree?.() ?? this._wasmAnalysis?.virtualTree ?? null;
    const vtreeNodes = vtree?.nodes instanceof Map
      ? [...vtree.nodes.values()]
      : (vtree?.nodes && typeof vtree.nodes === 'object' ? Object.values(vtree.nodes) : []);
    for (const node of vtreeNodes) {
      if (!node || typeof node !== 'object') continue;
      const isClassNode = node.kind === 'class' || node.type === 'class' || node.nodeKind === 'class' || Boolean(node.className);
      if (!isClassNode) continue;
      pushClass({
        name: node.className ?? node.label ?? node.name,
        kind: node.language ?? node.kind ?? 'class',
        vendor: node.vendor ?? null,
        isSdk: Boolean(node.isSdk || node.vendor),
        methodCount: Array.isArray(node.functions) ? node.functions.length : (node.methodCount ?? node.count),
        address: node.address ?? node.va,
      });
    }

    const fields = [];
    const seenFields = new Set();
    const pushFieldsFromLayout = (className, layout) => {
      const list = Array.isArray(layout?.fields) ? layout.fields : (Array.isArray(layout) ? layout : []);
      for (const f of list) {
        if (!f) continue;
        const fName = String(f.name ?? f.fieldName ?? `field_${f.offset ?? fields.length}`);
        const key = `${className || ''}::${f.offset ?? ''}::${fName}`;
        if (seenFields.has(key)) continue;
        seenFields.add(key);
        fields.push({
          ...(className ? { className: String(className) } : {}),
          name: fName,
          ...(f.offset != null ? { offset: f.offset } : {}),
          ...(f.type ? { type: String(f.type) } : {}),
        });
      }
    };
    if (this._wasmIndex?.classFieldsByName instanceof Map) {
      for (const [clsName, layout] of this._wasmIndex.classFieldsByName.entries()) {
        pushFieldsFromLayout(clsName, layout);
      }
    }
    const rawLayouts = this._wasmAnalysis?.classFields?.layouts;
    if (Array.isArray(rawLayouts)) {
      for (const layout of rawLayouts) {
        pushFieldsFromLayout(layout?.className ?? layout?.name ?? '', layout);
      }
    } else if (rawLayouts instanceof Map) {
      for (const [clsName, layout] of rawLayouts.entries()) {
        pushFieldsFromLayout(clsName, layout);
      }
    }

    const serializedNotes = {
      names: notes?.names instanceof Map ? Array.from(notes.names.entries()).map(([k, v]) => [String(k), String(v)]) : [],
      comments: notes?.comments instanceof Map ? Array.from(notes.comments.entries()).map(([k, v]) => [String(k), String(v)]) : [],
      types: notes?.types instanceof Map
        ? Array.from(notes.types.entries()).filter(([, v]) => v != null && v !== '').map(([k, v]) => [String(k), String(v)])
        : [],
    };

    const pseudocodeByAddr = {};
    const pcMap = this.app?._pseudocodeCache?.map;
    if (pcMap instanceof Map) {
      for (const [k, v] of pcMap.entries()) {
        if (typeof v === 'string' && v.length > 0) {
          pseudocodeByAddr[String(k)] = v;
        }
      }
    }

    const bookmarkCount = typeof this.app?.bookmarks?.list === 'function'
      ? this.app.bookmarks.list().length
      : (this.app?.bookmarks?.size ?? 0);
    const stringCount = Array.isArray(this.app?.strings) ? this.app.strings.length : 0;
    for (const fn of analysisFunctions) {
      const vaHex = normalizeVaHex(fn?.address);
      if (!vaHex || functionsByVa.has(vaHex)) continue;
      const vaBig = toBigIntVa(vaHex);
      const entry = {
        va: vaHex,
        name: String(fn?.name ?? `sub_${vaHex.slice(2)}`),
        sig: String((vaBig != null ? notes?.types?.get?.(vaBig) : null) ?? notes?.types?.get?.(vaHex) ?? ''),
        comment: String((vaBig != null ? notes?.comments?.get?.(vaBig) : null) ?? notes?.comments?.get?.(vaHex) ?? ''),
      };
      functionsByVa.set(vaHex, entry);
      functions.push(entry);
    }
    const rawCurrentAddr = this.app?.store?.get?.('currentAddress');
    const currentVaHex = normalizeVaHex(rawCurrentAddr);
    const selectedFunction = (currentVaHex && functionsByVa.get(currentVaHex)) || functions[0] || null;
    const regions = this.app?.store?.get?.('regions') || [];
    const codeRegion = typeof this.app?.codeRegion === 'function' ? this.app.codeRegion() : null;
    const imageBase = normalizeVaHex(storeFileInfo?.imageBase ?? codeRegion?.vmAddr ?? regions[0]?.vmAddr ?? '0x0') || '0x0';

    const counts = getCanonicalCounts(this.app);
    const callGraphCount = counts.functions.callGraph ?? (analysisFunctions.length || functions.length);
    const summary = {
      functionCount: counts.functions.discovered || callGraphCount,
      discoveredFunctionCount: counts.functions.discovered,
      symbolTableFunctionCount: counts.functions.symbolTable,
      callGraphFunctionCount: callGraphCount,
      classCount: classes.length,
      stringCount,
      renameCount: serializedNotes.names.length,
      commentCount: serializedNotes.comments.length,
      bookmarkCount: Number(bookmarkCount) || 0,
    };

    return {
      functions,
      selectedFunction,
      binaryName: fileInfo.name,
      binarySha256: resolvedSha256 || '',
      arch: arch ? String(arch) : 'arm64',
      imageBase,
      structs: Array.isArray(notes?.structs) ? notes.structs.slice() : [],
      globals: this.globalTypeMap.list ? this.globalTypeMap.list() : [],
      delta: this.exportV2DeltaFields(),
      fileInfo,
      summary,
      analysisFunctions,
      classes,
      fields,
      notes: serializedNotes,
      pseudocodeByAddr,
    };
  }

  _clearRecoveryStores() {
    if (typeof this.manualSegments?.clear === 'function') {
      this.manualSegments.clear();
    } else if (Array.isArray(this.manualSegments?.entries)) {
      this.manualSegments.entries.length = 0;
    }

    if (typeof this.funcChunks?.clear === 'function') {
      this.funcChunks.clear();
    } else if (this.funcChunks) {
      this.funcChunks.byOwner?.clear?.();
      if (Array.isArray(this.funcChunks.globalIndex)) this.funcChunks.globalIndex.length = 0;
      this.funcChunks.detachedBlocklist?.clear?.();
    }

    if (typeof this.customAbis?.clear === 'function') {
      this.customAbis.clear();
    } else {
      this.customAbis?.specs?.clear?.();
    }

    if (typeof this.stackOverrides?.clear === 'function') {
      this.stackOverrides.clear();
    } else {
      this.stackOverrides?.byFunc?.clear?.();
    }

    if (typeof this.shiftedPtrs?.clear === 'function') {
      this.shiftedPtrs.clear();
    } else {
      this.shiftedPtrs?.byFunc?.clear?.();
    }
  }

  _resetBinaryScopedState({ clearInjectedHexSigLoader = false } = {}) {
    this._progressiveVirtualTree = null;
    this._progressiveVirtualTreeKey = null;
    this._progressiveOwners = null;
    this._clearRecoveryStores();
    // Transactions and the viewer retain these objects across document changes.
    this.dirtyCone.clear();
    this.globalTypeMap.clear();
    this.displayHints = Object.create(null);
    this.pinnedMasks = Object.create(null);
    this._hexsigHubLoader = clearInjectedHexSigLoader ? null : this._injectedHexSigHubLoader;
  }

  exportV2DeltaFields() {
    const rawSegments = typeof this.manualSegments?.list === 'function'
      ? this.manualSegments.list()
      : (Array.isArray(this.manualSegments?.entries) ? this.manualSegments.entries : []);
    const segments = rawSegments.map((s) => ({
      startVa: normalizeVaHex(s.startVa ?? s.baseVa) || '0x0',
      size: Number(s.size ?? s.byteLen ?? 0),
      byteLen: Number(s.byteLen ?? s.size ?? 0),
      fileOffset: Number(s.fileOffset ?? 0),
      kind: s.kind ?? 0,
      flags: s.flags ?? 0,
      name: s.name || '',
    }));

    const chunks = [];
    if (typeof this.funcChunks?.list === 'function') {
      for (const c of this.funcChunks.list()) {
        chunks.push({
          ownerVa: normalizeVaHex(c.ownerVa ?? c.ownerFnVa ?? c.ownerFuncVa ?? c.funcVa) || '0x0',
          startVa: normalizeVaHex(c.startVa) || '0x0',
          endVa: normalizeVaHex(c.endVa) || '0x0',
          kind: c.kind ?? c.chunkKind ?? 0,
          flags: c.flags ?? 0,
        });
      }
    } else if (this.funcChunks?.byOwner instanceof Map) {
      for (const [ownerVa, list] of this.funcChunks.byOwner.entries()) {
        const ownerHex = normalizeVaHex(ownerVa) || '0x0';
        for (const c of (Array.isArray(list) ? list : [])) {
          chunks.push({
            ownerVa: normalizeVaHex(c.ownerVa ?? c.ownerFnVa ?? c.ownerFuncVa ?? c.funcVa ?? ownerHex) || ownerHex,
            startVa: normalizeVaHex(c.startVa) || '0x0',
            endVa: normalizeVaHex(c.endVa) || '0x0',
            kind: c.kind ?? c.chunkKind ?? 0,
            flags: c.flags ?? 0,
          });
        }
      }
    } else if (Array.isArray(this.funcChunks?.globalIndex)) {
      for (const c of this.funcChunks.globalIndex) {
        chunks.push({
          ownerVa: normalizeVaHex(c.ownerVa ?? c.ownerFnVa ?? c.ownerFuncVa ?? c.funcVa) || '0x0',
          startVa: normalizeVaHex(c.startVa) || '0x0',
          endVa: normalizeVaHex(c.endVa) || '0x0',
          kind: c.kind ?? c.chunkKind ?? 0,
          flags: c.flags ?? 0,
        });
      }
    }

    const customAbis = [];
    if (typeof this.customAbis?.list === 'function') {
      for (const a of this.customAbis.list()) customAbis.push({ ...a });
    } else if (this.customAbis?.specs instanceof Map) {
      for (const [funcVa, spec] of this.customAbis.specs.entries()) {
        const vaHex = normalizeVaHex(spec?.funcVa ?? spec?.fnVa ?? funcVa) || '0x0';
        customAbis.push({ ...spec, funcVa: vaHex });
      }
    }

    const stackSlotOverrides = [];
    if (typeof this.stackOverrides?.list === 'function') {
      for (const o of this.stackOverrides.list()) stackSlotOverrides.push({ ...o });
    } else if (this.stackOverrides?.byFunc instanceof Map) {
      for (const [funcVa, list] of this.stackOverrides.byFunc.entries()) {
        const vaHex = normalizeVaHex(funcVa) || '0x0';
        for (const o of (Array.isArray(list) ? list : [])) {
          stackSlotOverrides.push({ ...o, funcVa: normalizeVaHex(o?.funcVa ?? o?.fnVa ?? vaHex) || vaHex });
        }
      }
    }

    const shiftedPtrs = [];
    if (this.shiftedPtrs?.byFunc instanceof Map) {
      for (const [funcVa, fnMap] of this.shiftedPtrs.byFunc.entries()) {
        const vaHex = normalizeVaHex(funcVa) || '0x0';
        const iter = fnMap instanceof Map ? fnMap.values() : (Array.isArray(fnMap) ? fnMap : []);
        for (const p of iter) {
          shiftedPtrs.push({ ...p, funcVa: normalizeVaHex(p?.funcVa ?? p?.fnVa ?? vaHex) || vaHex });
        }
      }
    }

    return {
      displayHints: { ...this.displayHints },
      manualSegments: segments,
      funcChunks: chunks,
      customAbis,
      stackSlotOverrides,
      shiftedPtrs,
      pinnedMasks: { ...this.pinnedMasks },
    };
  }

  importV2DeltaFields(delta, options = null) {
    if (!delta || typeof delta !== 'object') return;

    this.displayHints = Object.create(null);
    if (delta.displayHints && typeof delta.displayHints === 'object' && !Array.isArray(delta.displayHints)) {
      for (const [k, v] of Object.entries(delta.displayHints)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        this.displayHints[k] = v;
      }
    }

    this.pinnedMasks = Object.create(null);
    if (delta.pinnedMasks && typeof delta.pinnedMasks === 'object' && !Array.isArray(delta.pinnedMasks)) {
      for (const [k, v] of Object.entries(delta.pinnedMasks)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        this.pinnedMasks[k] = v;
      }
    }

    this._clearRecoveryStores();

    if (Array.isArray(delta.manualSegments) && typeof this.manualSegments?.add === 'function') {
      for (const seg of delta.manualSegments) {
        if (!seg || typeof seg !== 'object') continue;
        try {
          this.manualSegments.add(seg);
        } catch {
          // Ignore malformed persisted segment entries.
        }
      }
    }

    if (Array.isArray(delta.funcChunks)) {
      const attachFn = typeof this.funcChunks?.attachChunk === 'function'
        ? (ownerVa, chunk) => this.funcChunks.attachChunk(ownerVa, chunk)
        : (typeof this.funcChunks?.add === 'function' ? (_ownerVa, chunk) => this.funcChunks.add(chunk) : null);
      if (attachFn) {
        for (const chunk of delta.funcChunks) {
          if (!chunk || typeof chunk !== 'object') continue;
          try {
            attachFn(chunk.ownerVa ?? chunk.ownerFnVa ?? chunk.ownerFuncVa ?? chunk.funcVa, chunk);
          } catch {
            // Ignore malformed persisted chunk entries.
          }
        }
      }
    }

    const abiItems = canonicalRecoveryCollection('customAbis', delta.customAbis);
    if (typeof this.customAbis?.set === 'function') {
      for (const abi of abiItems) {
        if (!abi || typeof abi !== 'object') continue;
        try {
          const abiVa = abi.fnVa ?? abi.funcVa;
          if (
            !Array.isArray(abi.argLocs)
            && typeof abi.signature === 'string'
            && abi.signature.trim()
            && this.customAbis.archAdapter
            && typeof this.customAbis.setFromSignature === 'function'
          ) {
            const sigRes = this.customAbis.setFromSignature(abiVa, abi.signature);
            if (sigRes?.ok) continue;
          }
          this.customAbis.set(abiVa, normalizeCustomAbiForStore(abi));
        } catch {
          // Ignore malformed persisted ABI entries.
        }
      }
    }

    const stackItems = canonicalRecoveryCollection('stackSlotOverrides', delta.stackSlotOverrides);
    const setOverrideFn = typeof this.stackOverrides?.setOverride === 'function'
      ? (va, ov) => this.stackOverrides.setOverride(va, ov)
      : (typeof this.stackOverrides?.set === 'function' ? (va, ov) => this.stackOverrides.set(va, ov) : null);
    if (setOverrideFn) {
      for (const ov of stackItems) {
        if (!ov || typeof ov !== 'object') continue;
        try {
          setOverrideFn(ov.fnVa ?? ov.funcVa, normalizeStackSlotOverrideForStore(ov));
        } catch {
          // Ignore malformed persisted stack override entries.
        }
      }
    }

    const shiftedItems = canonicalRecoveryCollection('shiftedPtrs', delta.shiftedPtrs);
    const registerShiftedFn = typeof this.shiftedPtrs?.register === 'function'
      ? (va, sp) => this.shiftedPtrs.register(va, sp)
      : (typeof this.shiftedPtrs?.set === 'function' ? (va, sp) => this.shiftedPtrs.set(va, sp) : null);
    if (registerShiftedFn) {
      for (const sp of shiftedItems) {
        if (!sp || typeof sp !== 'object') continue;
        try {
          registerShiftedFn(sp.fnVa ?? sp.funcVa ?? sp.key, sp);
        } catch {
          // Ignore malformed persisted shifted-ptr entries.
        }
      }
    }

    if (!this._syncingTypeTx && typeof this.manualRecoveryController?.loadState === 'function') {
      this._syncingTypeTx = true;
      try {
        this.manualRecoveryController.loadState(this.exportV2DeltaFields());
      } finally {
        this._syncingTypeTx = false;
      }
    }
    if (!options?.silent) {
      this.sessionPersistence?.notifyDeltaChanged?.();
    }
  }

  _emitAutoAnalysisUpdate() {
    const snap = this.getAutoAnalysisState();
    for (const listener of [...this._autoAnalysisListeners]) {
      safeInvokeCallback(listener, snap);
    }
  }

  getAutoAnalysisState() {
    const s = this._autoAnalysisState;
    return {
      binaryKey: s.binaryKey ?? this._binaryKey ?? null,
      generation: s.generation,
      til: {
        ...s.til,
        loadedPacks: Array.isArray(s.til.loadedPacks) ? s.til.loadedPacks.slice() : [],
        errors: Array.isArray(s.til.errors) ? s.til.errors.slice() : [],
      },
      hexsig: { ...s.hexsig },
      deobf: { ...s.deobf },
      staged: cloneStagedState(s.staged),
    };
  }

  subscribeAutoAnalysis(fn) {
    if (typeof fn !== 'function') return () => {};
    this._autoAnalysisListeners.add(fn);
    return () => {
      this._autoAnalysisListeners.delete(fn);
    };
  }

  notifyAutoAnalysisUpdate({ deobfHit = false, stlHit = false } = {}) {
    if (deobfHit) this._autoAnalysisState.deobf.deobfHits += 1;
    if (stlHit) this._autoAnalysisState.deobf.stlHits += 1;
    this._emitAutoAnalysisUpdate();
  }

  cancelAutoAnalysis({ resetState = true } = {}) {
    this._autoGen += 1;
    // A superseded generation cannot clear this flag in its finally block.
    if (this._autoAnalysisState?.staged) this._autoAnalysisState.staged.overviewRunning = false;
    if (this._idleTimer != null) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._autoAbortController) {
      try { this._autoAbortController.abort(); } catch { recordFallback('v6-workbench-bridge:catch_L2548'); }
      this._autoAbortController = null;
    }
    if (this._activeTilAbortController) {
      try { this._activeTilAbortController.abort(); } catch { recordFallback('v6-workbench-bridge:catch_L2552'); }
      this._activeTilAbortController = null;
    }
    if (resetState) {
      this.deobfOverlay?.clear?.();
      this._deobfSummaries.clear();
      this._stlByFunc.clear();
      this.stlRecognizer?.clear?.();
      this._autoNamedFunctions.clear();
      this._mountedHexSigPacks.clear();
      this.hexsigIndex = new HexSigIndex();
      this._wasmAnalysis = null;
      this._wasmIndex = null;
      this._progressiveVirtualTree = null;
      this._progressiveVirtualTreeKey = null;
      this._progressiveOwners = null;
      this._resetBinaryScopedState({ clearInjectedHexSigLoader: false });

      if (typeof this.tilPackManager?.purgeAllSlots === 'function') {
        try {
          this.tilPackManager.purgeAllSlots({ releaseTidBases: true });
        } catch {
          // Non-fatal purge failure during reset.
        }
        this._autoMountedTilSlots.clear();
      } else if (this._autoMountedTilSlots.size > 0 && typeof this.tilPackManager?.getMountedSlots === 'function') {
        const slots = this.tilPackManager.getMountedSlots();
        for (const [slot, entry] of this._autoMountedTilSlots.entries()) {
          const slotInfo = slots ? slots[slot] : null;
          if (slotInfo && slotInfo.packId === entry.packId && slotInfo.lastAccess === entry.lastAccess) {
            try {
              this.tilPackManager.unmountSlot(slot, { releaseTidBase: true });
            } catch {
              // Non-fatal unmount failure during reset.
            }
          }
        }
        this._autoMountedTilSlots.clear();
      }
    }
  }

  restoreStagedAutoAnalysis(rawCached, { emit = true, invalidateGraph = false } = {}) {
    const cached = normalizeStagedAutoAnalysis(rawCached);
    // REG-10218: a manual index invalidates both graph and goals on import.
    // Clear old completions even if normalization drops the last saved stage.
    const prior = this._autoAnalysisState.staged;
    if (invalidateGraph && prior?.stages) {
      const empty = makeInitialStagedState();
      for (const id of ['callgraph', 'goals']) {
        if (prior.stages[id].status === AUTO_ANALYSIS_STATUS.DONE) prior.stages[id] = empty.stages[id];
      }
      prior.goalCandidatesSummary = [];
      if (prior.status === AUTO_ANALYSIS_STATUS.DONE) prior.status = AUTO_ANALYSIS_STATUS.IDLE;
      if (!cached && emit) this._emitAutoAnalysisUpdate();
    }
    if (!cached) return false;
    if (!this._autoAnalysisState.staged) {
      this._autoAnalysisState.staged = makeInitialStagedState(AUTO_ANALYSIS_STATUS.IDLE);
    }
    const staged = this._autoAnalysisState.staged;
    const cs = cached.stages;

    if (cs.names.completed) {
      staged.stages.names = {
        ...staged.stages.names,
        status: AUTO_ANALYSIS_STATUS.DONE,
        completed: cs.names.recovered,
        total: cs.names.total,
        objcCount: cs.names.objcCount,
        swiftCount: cs.names.swiftCount,
        hexsigCount: cs.names.hexsigCount,
        restoredFromCache: true,
        completedAt: cs.names.completedAt,
      };
    }
    if (cs.strings.completed) {
      staged.stages.strings = {
        ...staged.stages.strings,
        status: AUTO_ANALYSIS_STATUS.DONE,
        completed: cs.strings.count,
        total: cs.strings.count,
        count: cs.strings.count,
        restoredFromCache: true,
        completedAt: cs.strings.completedAt,
      };
    }
    if (cs.callgraph.completed) {
      staged.stages.callgraph = {
        ...staged.stages.callgraph,
        status: AUTO_ANALYSIS_STATUS.DONE,
        completed: cs.callgraph.functionCount,
        total: cs.callgraph.functionCount,
        autoWasm: cs.callgraph.autoWasm,
        functionCount: cs.callgraph.functionCount,
        callCount: cs.callgraph.callCount,
        refCount: cs.callgraph.refCount,
        restoredFromCache: true,
        completedAt: cs.callgraph.completedAt,
      };
    }
    if (cs.goals.completed) {
      staged.stages.goals = {
        ...staged.stages.goals,
        status: AUTO_ANALYSIS_STATUS.DONE,
        completed: cs.goals.count,
        total: cs.goals.count,
        count: cs.goals.count,
        restoredFromCache: true,
        completedAt: cs.goals.completedAt,
      };
    }

    staged.recoveredNamesSummary = {
      ...cached.recoveredNamesSummary,
      entries: Array.isArray(cached.recoveredNamesSummary?.entries)
        ? cached.recoveredNamesSummary.entries.map((e) => ({ ...e }))
        : [],
    };
    staged.goalCandidatesSummary = Array.isArray(cached.goalCandidatesSummary)
      ? cached.goalCandidatesSummary.map((g) => ({ ...g }))
      : [];

    const allDone = STAGED_AUTO_ANALYSIS_STAGES.every(
      (id) => staged.stages[id].status === AUTO_ANALYSIS_STATUS.DONE,
    );
    staged.restoredFromCache = true;
    staged.activeStage = null;
    if (allDone) {
      staged.status = AUTO_ANALYSIS_STATUS.DONE;
    }
    if (emit) this._emitAutoAnalysisUpdate();
    return true;
  }

  exportStagedAutoAnalysisCache() {
    const staged = this._autoAnalysisState?.staged;
    if (!staged || !staged.stages) return null;
    const finished = stage => stage.status === AUTO_ANALYSIS_STATUS.DONE && !stage.partial;
    const raw = {
      version: STAGED_AUTO_ANALYSIS_VERSION,
      updatedAt: Date.now(),
      stages: {
        names: {
          completed: staged.stages.names.status === AUTO_ANALYSIS_STATUS.DONE,
          recovered: staged.stages.names.completed,
          total: staged.stages.names.total,
          objcCount: staged.stages.names.objcCount,
          swiftCount: staged.stages.names.swiftCount,
          hexsigCount: staged.stages.names.hexsigCount,
          completedAt: staged.stages.names.completedAt,
        },
        strings: {
          completed: finished(staged.stages.strings),
          count: staged.stages.strings.count,
          completedAt: staged.stages.strings.completedAt,
        },
        callgraph: {
          completed: finished(staged.stages.callgraph),
          autoWasm: staged.stages.callgraph.autoWasm === true,
          functionCount: staged.stages.callgraph.functionCount,
          callCount: staged.stages.callgraph.callCount,
          refCount: staged.stages.callgraph.refCount,
          completedAt: staged.stages.callgraph.completedAt,
        },
        goals: {
          completed: STAGED_AUTO_ANALYSIS_STAGES.every(id => finished(staged.stages[id])),
          count: staged.stages.goals.count,
          completedAt: staged.stages.goals.completedAt,
        },
      },
      recoveredNamesSummary: staged.recoveredNamesSummary,
      goalCandidatesSummary: staged.goalCandidatesSummary,
    };
    return normalizeStagedAutoAnalysis(raw);
  }

  cancelStagedAutoAnalysis() {
    this.cancelAutoAnalysis({ resetState: false });
    const state = this._autoAnalysisState;
    for (const phaseKey of ['til', 'hexsig', 'deobf']) {
      const ph = state?.[phaseKey];
      if (ph && (ph.status === AUTO_ANALYSIS_STATUS.IDLE || ph.status === AUTO_ANALYSIS_STATUS.RUNNING)) {
        ph.status = AUTO_ANALYSIS_STATUS.ABORTED;
      }
    }
    const staged = state?.staged;
    if (staged && staged.stages) {
      for (const stageId of STAGED_AUTO_ANALYSIS_STAGES) {
        const st = staged.stages[stageId];
        if (st && (st.status === AUTO_ANALYSIS_STATUS.IDLE || st.status === AUTO_ANALYSIS_STATUS.RUNNING)) {
          st.status = AUTO_ANALYSIS_STATUS.ABORTED;
        }
      }
      staged.status = AUTO_ANALYSIS_STATUS.ABORTED;
      staged.activeStage = null;
    }
    this._emitAutoAnalysisUpdate();
    return true;
  }

  _enqueueHexdbLifecycle(fn) {
    const next = this._hexdbLifecycleChain.then(fn, fn);
    this._hexdbLifecycleChain = next.then(() => {}, () => {});
    return next;
  }

  // #2622: the client brings all storage backends into the startup graph.
  // Load them only for a persistent session. Keep injected factories synchronous.
  async _loadHexdbFactory() {
    const { HexDbClient } = await import('../cache/hexdb/hexdb-client.js');
    this._hexdbFactory = () => new HexDbClient({
      hostOptions: { runtimeProfile: this.runtimeProfile, memoryBudget: this.memoryBudget },
      ...(this._hexdbWorkerFactory ? { workerFactory: this._hexdbWorkerFactory } : {}),
    });
  }

  // All access runs on the lifecycle chain: a storage key alone cannot select
  // the document in a client that is still serving the previous viewer.
  async _openSessionClient(client, key, current) {
    if (this._hexdbOpenedKey === key) return true;
    if (this._hexdbOpenedKey !== null) {
      this._hexdbOpenedKey = null;
      this._hexdbHydratedKey = null;
      await client.close?.();
    }
    if (!current()) return false;
    const opened = await client.open?.({ binaryKey: key });
    if (opened?.binaryKey != null && opened.binaryKey !== key) return false;
    this._hexdbOpenedKey = key;
    return true;
  }

  async _activateSession(key, generation) {
    const current = () => !this._disposed && generation === this._hexdbOpGen && this._binaryKey === key;
    if (!current() || this._hexdbHydratedKey === key) return;
    try {
      if (!this.hexdb && !this._hexdbFactory) {
        await this._loadHexdbFactory();
        // tests/hexdb-session-persistence.test.mjs: the viewer can detach during loading.
        if (!current()) return;
      }
      const client = this.hexdb ??= this._hexdbFactory();
      if (!client || !await this._openSessionClient(client, key, current) || !current()) return;
      // A→B→A may keep the same physical client but has fresh UI stores.
      if (typeof client.get === 'function') {
        const result = await this.sessionPersistence.restoreForBinary(key, { hexdb: client, generationCheck: current });
        if (result.readFailed) return;
      }
      if (current()) this._hexdbHydratedKey = key;
    } catch {
      // Unavailable storage must not block the in-memory viewer.
    }
  }

  _takeSessionHandoff() {
    const payload = this.sessionPersistence?.takePendingSavePayload?.() || null;
    if (payload && payload.binaryKey !== this._hexdbHydratedKey) payload.deferred = true;
    this._hexdbHydratedKey = null;
    return payload;
  }

  async _writeDetachedSession(payload, existingClient) {
    // If a document closed before its first idle tick, release the temporary
    // owned client here. Never dispose an injected client.
    if (!existingClient && !this._hexdbFactory) await this._loadHexdbFactory();
    const client = existingClient ?? this._hexdbFactory();
    if (!client) return;
    try {
      if (await this._openSessionClient(client, payload.binaryKey, () => true)) {
        let bytes = payload.bytes;
        // #10298 REG-SESSION-ONLY-BACKUP-READ: the detached owner must
        // re-read its only durable backup even after previous hydration.
        const requiresBackupRead = payload.pendingNotesMirror || payload.sessionOnlyNotes;
        if (requiresBackupRead && typeof client.get !== 'function') {
          recordFallback('workbench:pending-notes-backup-read-unavailable');
          return;
        }
        if ((payload.deferred || requiresBackupRead) && typeof client.get === 'function') {
          const raw = await client.get(payload.shard, payload.key);
          if (raw != null) bytes = this.sessionPersistence.mergePendingSave(payload, decodeSessionSnapshot(raw));
        }
        if (bytes) await client.put(payload.shard, payload.key, bytes);
      }
    } finally {
      if (!existingClient) {
        this._hexdbOpenedKey = null;
        try { await client.close?.(); } finally { await client.dispose?.(); }
      }
    }
  }

  _exportSessionMeta() {
    return {
      autoNamedCount: this._autoNamedFunctions?.size ?? 0,
      mountedTilPacks: Array.from(this._autoMountedTilSlots?.keys?.() || []).slice(0, 32),
      mountedHexSigPacks: Array.from(this._mountedHexSigPacks?.keys?.() || []).slice(0, 32),
      stagedStatus: this._autoAnalysisState?.staged?.status ?? null,
      savedAt: Date.now(),
    };
  }

  _restoreSessionMeta(meta) {
    this._restoredSessionMeta = meta && typeof meta === 'object' ? { ...meta } : null;
  }

  getRestoredSessionMeta() {
    return this._restoredSessionMeta ? { ...this._restoredSessionMeta } : null;
  }

  async flushSessionPersistence() {
    if (this._disposed || !this.sessionPersistence) {
      return { ok: false, reason: 'disposed' };
    }
    return this.sessionPersistence.flush();
  }

  onBinaryReady(fingerprint, providers = null) {
    if (this._disposed) return;
    if (!fingerprint || typeof fingerprint !== 'object') return;
    const key = [
      String(fingerprint.sha256 || fingerprint.prefix || fingerprint.name || 'unknown'),
      String(fingerprint.sliceIndex ?? ''),
      String(fingerprint.uuid || fingerprint.architecture || ''),
    ].join('|');
    const isBinarySwitch = Boolean(this._binaryKey !== null && this._binaryKey !== key);
    const hasProviders = Boolean(providers && typeof providers === 'object');

    // 4-case matrix: resetState only on binary switch; initial phase status SKIPPED without providers, IDLE with providers.
    if (isBinarySwitch) {
      const pendingSave = this._takeSessionHandoff();
      this.sessionPersistence?.detachBinary?.();
      this._restoredSessionMeta = null;
      if (pendingSave) {
        const prevClient = this.hexdb;
        void this._enqueueHexdbLifecycle(() => this._writeDetachedSession(pendingSave, prevClient));
      }
      this.closeActivePopover();
      this.typeTx?.clear?.();
      this.manualRecoveryController?.loadState?.({});
      this.typeEditController?.reset?.();
      this.slicePanelController?.close?.();
      this.slicePanelController?.reset?.();
      this.sliceService?.forgetSemantics?.();
    }
    this.cancelAutoAnalysis({ resetState: isBinarySwitch });
    this._binaryKey = key;
    this._binarySha256 = fingerprint.sha256 ? String(fingerprint.sha256) : null;
    const gen = this._autoGen;
    const hexdbGen = ++this._hexdbOpGen;
    // REG-EPHEMERAL-NOTES (tests/hexdb-session-persistence.test.mjs):
    // ?ephemeral=1 must neither restore saved notes nor queue a separate
    // HEX-DB snapshot during editing, switching files or disposing the tab.
    const persistSession = !this.app?.notes?.memoryOnly && !this.app?._isEphemeralMode?.();
    if (persistSession) this.sessionPersistence?.attachBinary?.(key);
    else this.sessionPersistence?.detachBinary?.();

    const initialStatus = hasProviders ? AUTO_ANALYSIS_STATUS.IDLE : AUTO_ANALYSIS_STATUS.SKIPPED;
    this._autoAnalysisState = makeInitialAutoAnalysisState(initialStatus, key);
    this._autoAnalysisState.generation = gen;
    if (hasProviders && providers.cachedStagedAnalysis) {
      this.restoreStagedAutoAnalysis(providers.cachedStagedAnalysis, { emit: false });
    }
    this._emitAutoAnalysisUpdate();

    // Deferred idle activation so loaderOpenLatency overhead is strictly +0 ms.
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._disposed || gen !== this._autoGen || this._binaryKey !== key) return;
      if (persistSession) void this._enqueueHexdbLifecycle(() => this._activateSession(key, hexdbGen));
      if (hasProviders) {
        void this._runAutoAnalysisPipeline(gen, providers).catch(() => {});
      }
    }, 0);
    if (typeof this._idleTimer?.unref === 'function') this._idleTimer.unref();
  }

  async _runAutoAnalysisPipeline(gen, providers) {
    if (gen !== this._autoGen) return;
    const ctrl = new AbortController();
    this._autoAbortController = ctrl;
    const { signal } = ctrl;
    const cfg = this._autoAnalysisConfig || {};
    const staged = this._autoAnalysisState.staged || (this._autoAnalysisState.staged = makeInitialStagedState(AUTO_ANALYSIS_STATUS.IDLE));
    const hasStagedHooks = Boolean(
      typeof providers.recoverNames === 'function'
      || typeof providers.indexStrings === 'function'
      || typeof providers.indexCallGraph === 'function'
      || typeof providers.rankGoalCandidates === 'function',
    );
    const isStillCurrent = () => (
      gen === this._autoGen
      && !signal.aborted
      && (typeof providers.isCurrent !== 'function' || providers.isCurrent() !== false)
    );
    const yieldStage = typeof cfg.yieldFn === 'function'
      ? cfg.yieldFn
      : (typeof providers.yieldFn === 'function'
        ? providers.yieldFn
        : () => new Promise((resolve) => {
          const t = setTimeout(resolve, 0);
          if (t && typeof t === 'object' && 'unref' in t && typeof t.unref === 'function') t.unref();
        }));
    const namesAlreadyDone = staged.stages.names.status === AUTO_ANALYSIS_STATUS.DONE;
    const callgraphAlreadyDone = staged.stages.callgraph.status === AUTO_ANALYSIS_STATUS.DONE;
    const getFunctionAnchors = typeof providers.getFunctionAnchors === 'function'
      ? providers.getFunctionAnchors
      : (typeof cfg.hexsigGetFunctionAnchors === 'function' ? cfg.hexsigGetFunctionAnchors : null);
    const applyAutoNamedBatch = (batch) => {
      if (!isStillCurrent()) return;
      let accepted = batch;
      if (typeof providers.onAutoNamedBatch === 'function') {
        try {
          const res = providers.onAutoNamedBatch(batch);
          if (Array.isArray(res)) accepted = res;
        } catch {
          accepted = [];
        }
      }
      for (const m of accepted) {
        const vaHex = normalizeVaHex(m?.vaHex);
        if (vaHex && m?.newName) {
          this._autoNamedFunctions.set(vaHex, m);
        }
      }
    };
    const syncHexSigToStagedNames = () => {
      const hexsigAdded = this._autoNamedFunctions.size;
      if (hexsigAdded <= 0) return 0;
      const prevHexsigCount = Number.isFinite(staged.stages.names.hexsigCount)
        ? Math.max(0, Math.trunc(staged.stages.names.hexsigCount))
        : 0;
      const nextHexsigCount = Math.max(prevHexsigCount, hexsigAdded);
      const hexsigDelta = nextHexsigCount - prevHexsigCount;

      staged.stages.names.hexsigCount = nextHexsigCount;
      staged.recoveredNamesSummary.hexsig = nextHexsigCount;
      if (hexsigDelta > 0) {
        staged.stages.names.completed = Math.max(0, (staged.stages.names.completed || 0) + hexsigDelta);
        const hexsigTotal = Number.isFinite(this._autoAnalysisState.hexsig?.total)
          ? Math.max(0, Math.trunc(this._autoAnalysisState.hexsig.total))
          : 0;
        if (staged.stages.names.total < staged.stages.names.completed) {
          staged.stages.names.total = Math.max(staged.stages.names.completed, hexsigTotal);
        }
        staged.recoveredNamesSummary.named = Math.max(
          staged.recoveredNamesSummary.named || 0,
          staged.stages.names.completed,
        );
        staged.recoveredNamesSummary.total = Math.max(
          staged.recoveredNamesSummary.total || 0,
          staged.stages.names.total,
        );
      }

      const existingEntries = Array.isArray(staged.recoveredNamesSummary.entries)
        ? staged.recoveredNamesSummary.entries.slice(0, 256)
        : [];
      const seenVas = new Set();
      for (const entry of existingEntries) {
        const normVa = normalizeVaHex(entry?.va ?? entry?.vaHex ?? entry?.addr);
        if (normVa) seenVas.add(normVa);
      }
      for (const [vaHex, matchRec] of this._autoNamedFunctions.entries()) {
        if (existingEntries.length >= 256) break;
        const normVa = normalizeVaHex(vaHex);
        if (!normVa || seenVas.has(normVa) || !matchRec?.newName) continue;
        seenVas.add(normVa);
        existingEntries.push({
          va: normVa,
          name: String(matchRec.newName).slice(0, 160),
          source: 'hexsig',
        });
      }
      staged.recoveredNamesSummary.entries = existingEntries;
      return hexsigDelta;
    };
    const syncRecoveredNamesFromProvider = () => {
      if (typeof providers.getRecoveredNamesSummary !== 'function') return;
      let summary = null;
      try {
        summary = providers.getRecoveredNamesSummary();
      } catch {
        recordFallback('v6-workbench:sync_names_error');
        return;
      }
      if (!summary || typeof summary !== 'object') return;
      const named = Number.isFinite(summary.named) ? Math.max(0, Math.trunc(summary.named)) : null;
      const total = Number.isFinite(summary.total) ? Math.max(0, Math.trunc(summary.total)) : null;
      if (named !== null) {
        staged.stages.names.completed = Math.max(staged.stages.names.completed || 0, named);
        staged.recoveredNamesSummary.named = Math.max(staged.recoveredNamesSummary.named || 0, named);
      }
      if (total !== null) {
        staged.stages.names.total = Math.max(staged.stages.names.total || 0, total, staged.stages.names.completed || 0);
        staged.recoveredNamesSummary.total = Math.max(staged.recoveredNamesSummary.total || 0, staged.stages.names.total);
      }
      if (Number.isFinite(summary.objcCount)) {
        const objc = Math.max(0, Math.trunc(summary.objcCount));
        staged.stages.names.objcCount = Math.max(staged.stages.names.objcCount || 0, objc);
        staged.recoveredNamesSummary.objc = Math.max(staged.recoveredNamesSummary.objc || 0, objc);
      }
      if (Number.isFinite(summary.swiftCount)) {
        const swift = Math.max(0, Math.trunc(summary.swiftCount));
        staged.stages.names.swiftCount = Math.max(staged.stages.names.swiftCount || 0, swift);
        staged.recoveredNamesSummary.swift = Math.max(staged.recoveredNamesSummary.swift || 0, swift);
      }
      if (Number.isFinite(summary.hexsigCount)) {
        const hexsig = Math.max(0, Math.trunc(summary.hexsigCount));
        staged.stages.names.hexsigCount = Math.max(staged.stages.names.hexsigCount || 0, hexsig);
        staged.recoveredNamesSummary.hexsig = Math.max(staged.recoveredNamesSummary.hexsig || 0, hexsig);
      }
    };

    try {
      const [
        { createTilAutoLoader },
        { createHexSigAutoScanner },
        { createAutoAnalysisQueue },
      ] = await Promise.all([
        import('../analysis/types/core/til-auto-loader.js'),
        import('../analysis/signature/hexsig-auto-scanner.js'),
        import('../analysis/deobf/auto-analysis-queue.js'),
      ]);
      if (!isStillCurrent()) return;

      let binaryMeta = {};
      try {
        binaryMeta = (typeof providers.getBinaryMeta === 'function' ? providers.getBinaryMeta() : providers.binaryMeta) || {};
      } catch {
        binaryMeta = {};
      }

      // ── Stage 1 (names): ObjC / Swift / Symbol Name Recovery ──────────────
      let namesStageFailed = false;
      if (!isStillCurrent()) return;
      if (hasStagedHooks && !namesAlreadyDone) {
        staged.status = AUTO_ANALYSIS_STATUS.RUNNING;
        staged.activeStage = 'names';
        staged.stages.names.status = AUTO_ANALYSIS_STATUS.RUNNING;
        this._emitAutoAnalysisUpdate();
        if (typeof providers.recoverNames === 'function') {
          try {
            const nameRes = await providers.recoverNames({
              signal,
              onProgress: (ev) => {
                if (!isStillCurrent()) return;
                if (Number.isFinite(ev?.completed)) staged.stages.names.completed = Math.max(0, Math.trunc(ev.completed));
                if (Number.isFinite(ev?.total)) staged.stages.names.total = Math.max(0, Math.trunc(ev.total));
                if (typeof ev?.detail === 'string') staged.stages.names.detail = ev.detail;
                staged.recoveredNamesSummary.named = staged.stages.names.completed;
                staged.recoveredNamesSummary.total = staged.stages.names.total;
                this._emitAutoAnalysisUpdate();
              },
            });
            if (!isStillCurrent()) return;
            if (nameRes && typeof nameRes === 'object') {
              const named = Number.isFinite(nameRes.named) ? Math.max(0, Math.trunc(nameRes.named)) : staged.stages.names.completed;
              const total = Number.isFinite(nameRes.total) ? Math.max(0, Math.trunc(nameRes.total)) : staged.stages.names.total;
              staged.stages.names.completed = named;
              staged.stages.names.total = total;
              staged.stages.names.objcCount = Number.isFinite(nameRes.objcCount) ? Math.max(0, Math.trunc(nameRes.objcCount)) : staged.stages.names.objcCount;
              staged.stages.names.swiftCount = Number.isFinite(nameRes.swiftCount) ? Math.max(0, Math.trunc(nameRes.swiftCount)) : staged.stages.names.swiftCount;
              staged.stages.names.hexsigCount = Number.isFinite(nameRes.hexsigCount) ? Math.max(0, Math.trunc(nameRes.hexsigCount)) : staged.stages.names.hexsigCount;
              staged.recoveredNamesSummary = {
                named,
                total,
                objc: staged.stages.names.objcCount,
                swift: staged.stages.names.swiftCount,
                hexsig: staged.stages.names.hexsigCount,
                entries: Array.isArray(nameRes.entries) ? nameRes.entries.slice(0, 256) : staged.recoveredNamesSummary.entries,
              };
            }
          } catch (err) {
            if (!isStillCurrent()) return;
            namesStageFailed = true;
            staged.stages.names.status = AUTO_ANALYSIS_STATUS.ERROR;
            staged.stages.names.detail = err?.message || 'names_recovery_error';
            this._emitAutoAnalysisUpdate();
          }
        }
      }

      // ── Phase 1: TIL Auto-Loader ──────────────────────────────────────────
      if (!isStillCurrent()) return;
      const tilCtrl = new AbortController();
      this._activeTilAbortController = tilCtrl;
      const onParentAbortForTil = () => {
        try { tilCtrl.abort(); } catch { recordFallback('v6-workbench-bridge:catch_L3033'); }
      };
      let tilTimer = null;

      try {
        signal.addEventListener('abort', onParentAbortForTil, { once: true });
        const tilTimeoutMs = Number.isFinite(cfg.tilTimeoutMs) ? cfg.tilTimeoutMs : DEFAULT_TIL_AUTO_TIMEOUT_MS;
        if (tilTimeoutMs > 0) {
          tilTimer = setTimeout(() => {
            try { tilCtrl.abort(); } catch { recordFallback('v6-workbench-bridge:catch_L3042'); }
          }, tilTimeoutMs);
          tilTimer.unref?.();
        }

        const isEmbedRoute = typeof location !== 'undefined'
          && typeof location.pathname === 'string'
          && location.pathname.startsWith('/embed/');
        const isDevRoot = typeof document !== 'undefined' && !!document.querySelector?.('script[src="./js/app.js"]');
        const tilIsCommunityMirror = Boolean(providers.tilIsCommunityMirror ?? cfg.tilIsCommunityMirror);
        const rawTilManifestUrl = providers.tilManifestUrl ?? cfg.tilManifestUrl ?? null;
        const tilManifestUrl = rawTilManifestUrl === 'til-hub/manifest.json'
          ? (isEmbedRoute ? '/til-hub/manifest.json' : (isDevRoot ? 'dist/til-hub/manifest.json' : rawTilManifestUrl))
          : rawTilManifestUrl;
        const rawTilBaseUrl = providers.tilBaseUrl ?? cfg.tilBaseUrl ?? '';
        const tilBaseUrl = rawTilBaseUrl === 'til-hub'
          ? (isEmbedRoute ? '/til-hub' : (isDevRoot ? 'dist/til-hub' : rawTilBaseUrl))
          : (rawTilBaseUrl || (tilManifestUrl === '/til-hub/manifest.json' ? '/til-hub' : (tilManifestUrl === 'dist/til-hub/manifest.json' ? 'dist/til-hub' : '')));
        let tilFetchManifest = typeof providers.tilFetchManifest === 'function'
          ? providers.tilFetchManifest
          : (typeof cfg.tilFetchManifest === 'function' ? cfg.tilFetchManifest : null);
        if (!tilFetchManifest && tilManifestUrl) {
          tilFetchManifest = async (url, opts = {}) => {
            if (tilIsCommunityMirror) {
              const check = validateCommunityMirrorUrl(url);
              if (!check.ok) throw new Error(check.error || 'community_mirror_rejected');
            }
            const bytes = await _fetchBoundedBytes(url, {
              signal: opts.signal || tilCtrl.signal,
              timeoutMs: tilTimeoutMs,
              maxBytes: PACK_LIMITS.MAX_MANIFEST_BYTES,
            });
            const text = new TextDecoder().decode(bytes);
            const parsed = JSON.parse(text);
            const validation = validateManifestPayload(parsed);
            if (!validation.ok) throw new Error(validation.error || 'invalid_manifest');
            return parsed;
          };
        }

        // Isolate auto-analysis TilPackManager fetcher signal via Proxy so _accessSeq updates
        // stay on the single underlying tilPackManager instance without prototype shadowing.
        const customTilFetcher = typeof providers.tilFetcher === 'function'
          ? providers.tilFetcher
          : (typeof cfg.tilFetcher === 'function' ? cfg.tilFetcher : null);
        const autoTilFetcher = customTilFetcher
          ? (url, init = {}) => customTilFetcher(url, { ...init, signal: tilCtrl.signal })
          : createBoundedTilFetcher(tilCtrl.signal, {
            timeoutMs: tilTimeoutMs,
            maxBytes: PACK_LIMITS.MAX_PACK_BYTES,
          });
        const autoTilPackManager = new Proxy(this.tilPackManager, {
          get(target, prop) {
            if (prop === 'fetcher') return autoTilFetcher;
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(autoTilPackManager) : val;
          },
          set(target, prop, value) {
            return Reflect.set(target, prop, value, target);
          },
        });

        const tilLoader = createTilAutoLoader({
          tilPackManager: autoTilPackManager,
          fetchManifest: tilFetchManifest,
          manifestUrl: tilManifestUrl,
          baseUrl: tilBaseUrl,
          isCommunityMirror: tilIsCommunityMirror,
          maxPacks: cfg.tilMaxPacks ?? 2,
        });
        const tilRes = await tilLoader.run({
          binaryMeta,
          signal: tilCtrl.signal,
          onProgress: (ev) => {
            if (!isStillCurrent()) return;
            this._autoAnalysisState.til = {
              ...this._autoAnalysisState.til,
              status: ev.status,
              completed: ev.completed ?? 0,
              total: ev.total ?? 0,
              detail: ev.detail ?? '',
            };
            this._emitAutoAnalysisUpdate();
          },
        });
        if (!isStillCurrent()) return;
        if (Array.isArray(tilRes.mountedSlots)) {
          for (const entry of tilRes.mountedSlots) {
            if (entry && entry.slot && entry.packId) {
              this._autoMountedTilSlots.set(entry.slot, {
                packId: entry.packId,
                lastAccess: entry.lastAccess,
              });
            }
          }
        }
      this._autoAnalysisState.til = {
        status: tilRes.status,
        completed: tilRes.loadedPacks?.length ?? 0,
        total: tilRes.selectedPacks?.length ?? tilRes.loadedPacks?.length ?? 0,
        loadedPacks: Array.isArray(tilRes.loadedPacks) ? tilRes.loadedPacks.slice() : [],
        errors: Array.isArray(tilRes.errors) ? tilRes.errors.slice() : [],
        detail: tilRes.errors?.length ? String(tilRes.errors[0].reason || '') : '',
      };
      this._emitAutoAnalysisUpdate();
    } catch (err) {
      if (gen !== this._autoGen || (typeof providers.isCurrent === 'function' && providers.isCurrent() === false)) return;
      this._autoAnalysisState.til = {
        ...this._autoAnalysisState.til,
        status: signal.aborted ? AUTO_ANALYSIS_STATUS.ABORTED : AUTO_ANALYSIS_STATUS.ERROR,
        detail: err?.message || 'til_error',
      };
      this._emitAutoAnalysisUpdate();
    } finally {
      if (tilTimer != null) clearTimeout(tilTimer);
      signal.removeEventListener('abort', onParentAbortForTil);
      if (this._activeTilAbortController === tilCtrl) {
        this._activeTilAbortController = null;
      }
    }

    // ── Phase 2: HexSig Auto-Scanner ──────────────────────────────────────
    if (!isStillCurrent()) return;
    if (!(hasStagedHooks && namesAlreadyDone))
    try {
      let hubLoader = providers.hexsigHubLoader ?? cfg.hexsigHubLoader ?? null;
      const isEmbedRoute = typeof location !== 'undefined'
        && typeof location.pathname === 'string'
        && location.pathname.startsWith('/embed/');
      const isDevRoot = typeof document !== 'undefined' && !!document.querySelector?.('script[src="./js/app.js"]');
      const hexsigManifest = providers.hexsigManifest ?? cfg.hexsigManifest ?? null;
      const rawHexsigManifestUrl = providers.hexsigManifestUrl ?? cfg.hexsigManifestUrl ?? null;
      const hexsigManifestUrl = rawHexsigManifestUrl === 'hexsig-hub/manifest.json'
        ? (isEmbedRoute ? '/hexsig-hub/manifest.json' : (isDevRoot ? 'dist/hexsig-hub/manifest.json' : rawHexsigManifestUrl))
        : rawHexsigManifestUrl;
      const rawHexsigBaseUrl = providers.hexsigBaseUrl ?? cfg.hexsigBaseUrl ?? '';
      const hexsigBaseUrl = rawHexsigBaseUrl === 'hexsig-hub'
        ? (isEmbedRoute ? '/hexsig-hub' : (isDevRoot ? 'dist/hexsig-hub' : rawHexsigBaseUrl))
        : (rawHexsigBaseUrl || (hexsigManifestUrl === '/hexsig-hub/manifest.json' ? '/hexsig-hub' : (hexsigManifestUrl === 'dist/hexsig-hub/manifest.json' ? 'dist/hexsig-hub' : '')));
      const hexsigFetchManifest = typeof providers.hexsigFetchManifest === 'function'
        ? providers.hexsigFetchManifest
        : (typeof cfg.hexsigFetchManifest === 'function' ? cfg.hexsigFetchManifest : null);
      const customHexSigFetchBytes = typeof providers.hexsigFetchBytes === 'function'
        ? providers.hexsigFetchBytes
        : (typeof cfg.hexsigFetchBytes === 'function' ? cfg.hexsigFetchBytes : null);
      const makeHexSigFetchBytes = () => (customHexSigFetchBytes || ((url) => _fetchBoundedBytes(url, {
        signal,
        timeoutMs: cfg.hexsigTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
        maxBytes: DEFAULT_HEXSIG_PACK_MAX_BYTES,
      })));

      if (!hubLoader && hexsigManifest) {
        hubLoader = createHexSigHubLoader({
          manifest: hexsigManifest,
          baseUrl: hexsigBaseUrl,
          fetchBytes: makeHexSigFetchBytes(),
          verifySha256: cfg.hexsigVerifySha256 ?? true,
        });
      } else if (!hubLoader && (hexsigFetchManifest || hexsigManifestUrl)) {
        try {
          let manifest;
          if (hexsigFetchManifest) {
            manifest = await hexsigFetchManifest(hexsigManifestUrl, { signal });
          } else {
            const manifestBytes = await _fetchBoundedBytes(hexsigManifestUrl, {
              signal,
              timeoutMs: cfg.hexsigTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
              maxBytes: DEFAULT_HEXSIG_MANIFEST_MAX_BYTES,
            });
            manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
          }
          if (!isStillCurrent()) return;
          const derivedBase = hexsigBaseUrl
            || (hexsigManifestUrl ? String(hexsigManifestUrl).replace(/[^/]*$/, '') : '');
          hubLoader = createHexSigHubLoader({
            manifest,
            baseUrl: derivedBase,
            fetchBytes: makeHexSigFetchBytes(),
            verifySha256: cfg.hexsigVerifySha256 ?? true,
          });
        } catch (manifestErr) {
          if (!isStillCurrent()) return;
          if (!this.hexsigIndex?.entries?.length) {
            this._autoAnalysisState.hexsig = {
              status: AUTO_ANALYSIS_STATUS.OFFLINE,
              completed: 0,
              total: 0,
              scanned: 0,
              named: 0,
              detail: manifestErr?.message || 'manifest_fetch_failed',
            };
            this._emitAutoAnalysisUpdate();
            hubLoader = null;
          }
        }
      }

      if (this._autoAnalysisState.hexsig.status !== AUTO_ANALYSIS_STATUS.OFFLINE) {
        const functions = typeof providers.getFunctions === 'function'
          ? (providers.getFunctions() || [])
          : (Array.isArray(providers.functions) ? providers.functions : []);
        const readFunctionBytes = typeof providers.readFunctionBytes === 'function'
          ? providers.readFunctionBytes
          : null;

        const scanner = createHexSigAutoScanner({
          hexSigIndex: this.hexsigIndex,
          hubLoader,
          mountPack: (loaded) => this.mountHexSigPack(loaded.rawBytes, loaded.meta, { autoMounted:true }),
          isPackMounted: (packId) => this._mountedHexSigPacks.has(packId),
          extractQuery: cfg.hexsigExtractQuery || null,
          getFunctionAnchors,
          chunkSize: cfg.hexsigChunkSize ?? 32,
          maxBudgetMs: cfg.hexsigMaxBudgetMs ?? 800,
          maxPacks: cfg.hexsigMaxPacks ?? 2,
          yieldFn: cfg.yieldFn || null,
          nowFn: cfg.nowFn || (() => Date.now()),
        });

        const hexRes = await scanner.run({
          binaryMeta,
          functions,
          readFunctionBytes,
          signal,
          onBatchNamed: applyAutoNamedBatch,
          onProgress: (ev) => {
            if (!isStillCurrent()) return;
            this._autoAnalysisState.hexsig = {
              ...this._autoAnalysisState.hexsig,
              status: ev.status,
              completed: ev.completed ?? 0,
              total: ev.total ?? 0,
              detail: ev.detail ?? '',
            };
            this._emitAutoAnalysisUpdate();
          },
        });

        if (!isStillCurrent()) return;
        this._autoAnalysisState.hexsig = {
          status: hexRes.status,
          completed: hexRes.scanned ?? 0,
          total: Math.max(functions.length, hexRes.scanned ?? 0),
          scanned: hexRes.scanned ?? 0,
          named: this._autoNamedFunctions.size,
          detail: hexRes.errors?.length ? String(hexRes.errors[0].reason || '') : '',
        };
        this._emitAutoAnalysisUpdate();
      }
    } catch (err) {
      if (gen !== this._autoGen || (typeof providers.isCurrent === 'function' && providers.isCurrent() === false)) return;
      this._autoAnalysisState.hexsig = {
        ...this._autoAnalysisState.hexsig,
        status: signal.aborted ? AUTO_ANALYSIS_STATUS.ABORTED : AUTO_ANALYSIS_STATUS.ERROR,
        detail: err?.message || 'hexsig_error',
      };
      this._emitAutoAnalysisUpdate();
    }

    // ── Complete Stage 1 (names) ──────────────────────────────────────────
    if (!isStillCurrent()) return;
    if (hasStagedHooks && !namesAlreadyDone) {
      syncHexSigToStagedNames();
      this.refreshProgressiveVirtualTree();

      if (namesStageFailed) {
        staged.stages.names.status = AUTO_ANALYSIS_STATUS.ERROR;
        this._emitAutoAnalysisUpdate();
      } else {
        staged.stages.names.status = AUTO_ANALYSIS_STATUS.DONE;
        staged.stages.names.completedAt = Date.now();
        this._emitAutoAnalysisUpdate();
        safeInvokeCallback(providers.onStageComplete, 'names', {
          ...staged.stages.names,
          summary: { ...staged.recoveredNamesSummary },
        });
      }
      await yieldStage();
      if (!isStillCurrent()) return;
    }

    // ── Stage 2 (strings): String Table & Reference Indexing ──────────────
    if (hasStagedHooks && staged.stages.strings.status !== AUTO_ANALYSIS_STATUS.DONE) {
      if (typeof providers.indexStrings === 'function') {
        staged.status = AUTO_ANALYSIS_STATUS.RUNNING;
        staged.activeStage = 'strings';
        staged.stages.strings.status = AUTO_ANALYSIS_STATUS.RUNNING;
        this._emitAutoAnalysisUpdate();
        try {
          const strRes = await providers.indexStrings({
            signal,
            onProgress: (ev) => {
              if (!isStillCurrent()) return;
              if (Number.isFinite(ev?.completed)) staged.stages.strings.completed = Math.max(0, Math.trunc(ev.completed));
              if (Number.isFinite(ev?.total)) staged.stages.strings.total = Math.max(0, Math.trunc(ev.total));
              this._emitAutoAnalysisUpdate();
            },
          });
          if (!isStillCurrent()) return;
          const count = Number.isFinite(strRes?.count)
            ? Math.max(0, Math.trunc(strRes.count))
            : (Array.isArray(strRes) ? strRes.length : staged.stages.strings.count);
          staged.stages.strings.count = count;
          staged.stages.strings.completed = count;
          staged.stages.strings.total = count;
          staged.stages.strings.partial = strRes?.partial === true;
          staged.stages.strings.status = AUTO_ANALYSIS_STATUS.DONE;
          staged.stages.strings.completedAt = Date.now();
          this._emitAutoAnalysisUpdate();
          safeInvokeCallback(providers.onStageComplete, 'strings', { ...staged.stages.strings });
        } catch (err) {
          if (!isStillCurrent()) return;
          staged.stages.strings.status = AUTO_ANALYSIS_STATUS.ERROR;
          staged.stages.strings.detail = err?.message || 'strings_index_error';
          this._emitAutoAnalysisUpdate();
        }
      } else {
        staged.stages.strings.status = AUTO_ANALYSIS_STATUS.SKIPPED;
      }
      await yieldStage();
      if (!isStillCurrent()) return;
    }

    // ── Stage 3 (callgraph): Call Graph & Xref Indexing ───────────────────
    if (hasStagedHooks && staged.stages.callgraph.status !== AUTO_ANALYSIS_STATUS.DONE) {
      if (typeof providers.indexCallGraph === 'function') {
        staged.status = AUTO_ANALYSIS_STATUS.RUNNING;
        staged.activeStage = 'callgraph';
        staged.stages.callgraph.status = AUTO_ANALYSIS_STATUS.RUNNING;
        this._emitAutoAnalysisUpdate();
        try {
          const cgRes = await providers.indexCallGraph({
            signal,
            onProgress: (ev) => {
              if (!isStillCurrent()) return;
              if (Number.isFinite(ev?.completed)) staged.stages.callgraph.completed = Math.max(0, Math.trunc(ev.completed));
              if (Number.isFinite(ev?.total)) staged.stages.callgraph.total = Math.max(0, Math.trunc(ev.total));
              this._emitAutoAnalysisUpdate();
            },
          });
          if (!isStillCurrent()) return;
          if (cgRes && typeof cgRes === 'object') {
            staged.stages.callgraph.functionCount = Number.isFinite(cgRes.functionCount) ? Math.max(0, Math.trunc(cgRes.functionCount)) : getCanonicalCounts(this.app).functions.discovered;
            staged.stages.callgraph.callCount = Number.isFinite(cgRes.callCount) ? Math.max(0, Math.trunc(cgRes.callCount)) : 0;
            staged.stages.callgraph.refCount = Number.isFinite(cgRes.refCount) ? Math.max(0, Math.trunc(cgRes.refCount)) : 0;
            staged.stages.callgraph.completed = staged.stages.callgraph.functionCount;
            staged.stages.callgraph.total = staged.stages.callgraph.functionCount;
          }
          staged.stages.callgraph.autoWasm = cgRes?.autoWasm === true;
          staged.stages.callgraph.partial = cgRes?.partial === true;
          staged.stages.callgraph.status = AUTO_ANALYSIS_STATUS.DONE;
          staged.stages.callgraph.completedAt = Date.now();
          syncRecoveredNamesFromProvider();
          this._emitAutoAnalysisUpdate();
          safeInvokeCallback(providers.onStageComplete, 'callgraph', { ...staged.stages.callgraph });
        } catch (err) {
          if (!isStillCurrent()) return;
          staged.stages.callgraph.status = AUTO_ANALYSIS_STATUS.ERROR;
          staged.stages.callgraph.detail = err?.message || 'callgraph_index_error';
          this._emitAutoAnalysisUpdate();
        }
      } else {
        staged.stages.callgraph.status = AUTO_ANALYSIS_STATUS.SKIPPED;
      }
      await yieldStage();
      if (!isStillCurrent()) return;
    }

    // ── Post-Callgraph Anchor-Assisted HexSig Refinement Pass ─────────────
    // Stage 1 (names) runs before Stage 2 (strings) and Stage 3 (callgraph),
    // so string/xref anchors may only become available once callgraph finishes.
    if (
      isStillCurrent()
      && hasStagedHooks
      && !callgraphAlreadyDone
      && staged.stages.callgraph.status === AUTO_ANALYSIS_STATUS.DONE
      && typeof getFunctionAnchors === 'function'
      && this.hexsigIndex?.entries?.length > 0
      && this._autoAnalysisState.hexsig.status !== AUTO_ANALYSIS_STATUS.OFFLINE
    ) {
      try {
        const allFunctions = typeof providers.getFunctions === 'function'
          ? (providers.getFunctions() || [])
          : (Array.isArray(providers.functions) ? providers.functions : []);
        const readFunctionBytes = typeof providers.readFunctionBytes === 'function'
          ? providers.readFunctionBytes
          : null;
        const remainingFunctions = [];
        for (const fn of allFunctions) {
          if (!fn || typeof fn !== 'object') continue;
          const vaHex = normalizeVaHex(fn.vaHex ?? fn.va ?? fn.addr ?? fn.address);
          if (!vaHex || this._autoNamedFunctions.has(vaHex)) continue;
          const fnName = typeof fn.name === 'string'
            ? fn.name
            : (fn.name == null ? null : String(fn.name));
          if (!isStrippedFunctionName(fnName)) continue;
          remainingFunctions.push(fn);
        }

        if (remainingFunctions.length > 0 && readFunctionBytes) {
          const beforeNamedCount = this._autoNamedFunctions.size;
          const refineScanner = createHexSigAutoScanner({
            hexSigIndex: this.hexsigIndex,
            extractQuery: cfg.hexsigExtractQuery || null,
            getFunctionAnchors,
            chunkSize: cfg.hexsigChunkSize ?? 32,
            maxBudgetMs: cfg.hexsigAnchorRefineMaxBudgetMs ?? 1200,
            maxPacks: 0,
            yieldFn: cfg.yieldFn || null,
            nowFn: cfg.nowFn || (() => Date.now()),
          });

          const refineRes = await refineScanner.run({
            binaryMeta,
            functions: remainingFunctions,
            readFunctionBytes,
            signal,
            onBatchNamed: applyAutoNamedBatch,
            onProgress: (ev) => {
              if (!isStillCurrent()) return;
              this._autoAnalysisState.hexsig = {
                ...this._autoAnalysisState.hexsig,
                status: ev.status,
                named: this._autoNamedFunctions.size,
                detail: ev.detail || 'anchor_refinement',
              };
              this._emitAutoAnalysisUpdate();
            },
          });

          if (!isStillCurrent()) return;
          const newlyNamed = this._autoNamedFunctions.size - beforeNamedCount;
          this._autoAnalysisState.hexsig = {
            ...this._autoAnalysisState.hexsig,
            status: refineRes.status === AUTO_ANALYSIS_STATUS.DONE
              ? AUTO_ANALYSIS_STATUS.DONE
              : (this._autoAnalysisState.hexsig.status || refineRes.status),
            scanned: (this._autoAnalysisState.hexsig.scanned ?? 0) + (refineRes.scanned ?? 0),
            named: this._autoNamedFunctions.size,
            detail: refineRes.errors?.length ? String(refineRes.errors[0].reason || '') : '',
          };
          if (newlyNamed > 0) {
            syncHexSigToStagedNames();
          }
          syncRecoveredNamesFromProvider();
          this._emitAutoAnalysisUpdate();
        }
      } catch {
        // Non-fatal: anchor refinement must not block downstream goal ranking.
      }
      await yieldStage();
      if (!isStillCurrent()) return;
    }

    // ── Phase 3: CFF/MBA/STL Auto-Analysis Queue ──────────────────────────
    if (!isStillCurrent()) return;
    if (!(hasStagedHooks && staged.stages.goals.status === AUTO_ANALYSIS_STATUS.DONE))
    try {
      const candidates = typeof providers.getDeobfCandidates === 'function'
        ? (providers.getDeobfCandidates() || [])
        : (Array.isArray(providers.deobfCandidates) ? providers.deobfCandidates : []);
      const loadCandidateInput = typeof providers.loadDeobfCandidateInput === 'function'
        ? providers.loadDeobfCandidateInput
        : null;

      const queue = createAutoAnalysisQueue({
        runDeobfuscationPass: (args) => this.runDeobfuscationPass({
          ...args,
          opts: { ...(args?.opts || {}), commit: false },
        }),
        recognizeStlPattern: (input, opts) => this.recognizeStlPattern(input, {
          ...(opts || {}),
          commit: false,
        }),
        maxBudgetMs: cfg.deobfMaxBudgetMs ?? 1200,
        maxFunctions: cfg.deobfMaxFunctions ?? 64,
        maxMemoryBytes: cfg.deobfMaxMemoryBytes ?? (16 * 1024 * 1024),
        estimateMemoryBytes: cfg.deobfEstimateMemoryBytes || null,
        yieldFn: cfg.yieldFn || null,
        nowFn: cfg.nowFn || (() => Date.now()),
      });

      const queueRes = await queue.run({
        candidates,
        loadCandidateInput,
        signal,
        generation: gen,
        getCurrentGeneration: () => this._autoGen,
        onResult: ({ vaHex, deobf, stl, deobfHit, stlHit }) => {
          if (!isStillCurrent() || !vaHex) return;
          const hasDeobfHit = Boolean(
            deobfHit
            || deobf?.cffRecovered
            || (deobf?.mba?.simplifiedCount > 0)
            || (deobf?.overlayCount > 0)
            || (deobf?.pendingAnnotations?.length > 0),
          );
          if (hasDeobfHit && deobf && typeof deobf === 'object') {
            if (Array.isArray(deobf.pendingAnnotations)) {
              for (const ann of deobf.pendingAnnotations) {
                this.deobfOverlay.setAnnotation(ann);
              }
            }
            const committed = {
              ...deobf,
              overlayRevision: this.deobfOverlay.revision,
            };
            delete committed.pendingAnnotations;
            this._deobfSummaries.set(vaHex, committed);
          }
          if ((stlHit || stl?.recognized === true) && stl && typeof stl === 'object') {
            this._stlByFunc.set(vaHex, stl);
          }
        },
        onProgress: (ev) => {
          if (!isStillCurrent()) return;
          this._autoAnalysisState.deobf = {
            ...this._autoAnalysisState.deobf,
            status: ev.status,
            completed: ev.completed ?? 0,
            total: ev.total ?? 0,
            detail: ev.detail ?? '',
          };
          this._emitAutoAnalysisUpdate();
        },
      });

      if (!isStillCurrent()) return;
      this._autoAnalysisState.deobf = {
        status: queueRes.status,
        completed: queueRes.processed ?? 0,
        total: Math.max(candidates.length, queueRes.processed ?? 0),
        processed: queueRes.processed ?? 0,
        deobfHits: queueRes.deobfHits ?? 0,
        stlHits: queueRes.stlHits ?? 0,
        detail: queueRes.errors?.length ? String(queueRes.errors[0].reason || '') : '',
      };
      this._emitAutoAnalysisUpdate();
    } catch (err) {
      if (gen !== this._autoGen || (typeof providers.isCurrent === 'function' && providers.isCurrent() === false)) return;
      this._autoAnalysisState.deobf = {
        ...this._autoAnalysisState.deobf,
        status: signal.aborted ? AUTO_ANALYSIS_STATUS.ABORTED : AUTO_ANALYSIS_STATUS.ERROR,
        detail: err?.message || 'deobf_error',
      };
      this._emitAutoAnalysisUpdate();
    }
    // ── Stage 4 (goals): Lightweight Goal Candidate Ranking ───────────────
    if (!isStillCurrent()) return;
    if (hasStagedHooks && staged.stages.goals.status !== AUTO_ANALYSIS_STATUS.DONE) {
      if (typeof providers.rankGoalCandidates === 'function') {
        staged.status = AUTO_ANALYSIS_STATUS.RUNNING;
        staged.activeStage = 'goals';
        staged.stages.goals.status = AUTO_ANALYSIS_STATUS.RUNNING;
        this._emitAutoAnalysisUpdate();
        try {
          const goalRes = await providers.rankGoalCandidates({
            signal,
            onProgress: (ev) => {
              if (!isStillCurrent()) return;
              if (Number.isFinite(ev?.completed)) staged.stages.goals.completed = Math.max(0, Math.trunc(ev.completed));
              if (Number.isFinite(ev?.total)) staged.stages.goals.total = Math.max(0, Math.trunc(ev.total));
              this._emitAutoAnalysisUpdate();
            },
          });
          if (!isStillCurrent()) return;
          const candidates = Array.isArray(goalRes?.candidates)
            ? goalRes.candidates
            : (Array.isArray(goalRes) ? goalRes : []);
          const compact = [];
          for (const item of candidates.slice(0, 32)) {
            if (!item || typeof item !== 'object') continue;
            const vaHex = normalizeVaHex(item.vaHex ?? item.va ?? item.addr ?? item.address);
            if (!vaHex) continue;
            compact.push({
              vaHex,
              name: String(item.name ?? item.displayName ?? `sub_${vaHex.slice(2)}`).slice(0, 160),
              score: Number.isFinite(Number(item.score)) ? Math.round(Number(item.score) * 100) / 100 : 0,
              reason: typeof item.reason === 'string' ? item.reason.slice(0, 200) : '',
              goal: typeof item.goal === 'string' ? item.goal.slice(0, 80) : null,
            });
          }
          staged.goalCandidatesSummary = compact;
          staged.stages.goals.count = compact.length;
          staged.stages.goals.completed = compact.length;
          staged.stages.goals.total = compact.length;
          staged.stages.goals.status = AUTO_ANALYSIS_STATUS.DONE;
          staged.stages.goals.completedAt = Date.now();
          this._emitAutoAnalysisUpdate();
          safeInvokeCallback(providers.onStageComplete, 'goals', {
            ...staged.stages.goals,
            candidates: compact,
          });
        } catch (err) {
          if (!isStillCurrent()) return;
          staged.stages.goals.status = AUTO_ANALYSIS_STATUS.ERROR;
          staged.stages.goals.detail = err?.message || 'goals_rank_error';
          this._emitAutoAnalysisUpdate();
        }
      } else {
        staged.stages.goals.status = AUTO_ANALYSIS_STATUS.SKIPPED;
      }
    }
    // ── Background Overview Pass (populates Results automatically) ─────────
    if (
      isStillCurrent()
      && hasStagedHooks
      && staged.stages.goals.status === AUTO_ANALYSIS_STATUS.DONE
      && typeof providers.runAutoOverview === 'function'
    ) {
      staged.overviewRunning = true;
      this._emitAutoAnalysisUpdate();
      try {
        await providers.runAutoOverview({ signal });
      } catch (error) {
        recordFallback('v6-workbench:auto_overview_error', error);
        // REG-OVERVIEW-FAILURE (tests/ux-review-51-staged-auto-analysis.test.mjs):
        // YWP failed here and Results looked as if nothing had run. A stop
        // for a new file or by the user is not a failure.
        if (isStillCurrent()) {
          staged.overviewFailed = true;
          staged.overviewFailure = String(error?.code ?? error?.reason ?? error?.name ?? 'unknown').slice(0, 80);
        }
      } finally {
        if (gen === this._autoGen) {
          staged.overviewRunning = false;
          this._emitAutoAnalysisUpdate();
        }
      }
    }
    } finally {
      if (gen === this._autoGen) {
        staged.overviewRunning = false;
        if (this._autoAbortController === ctrl) {
          this._autoAbortController = null;
        }
        if (hasStagedHooks) {
          staged.activeStage = null;
          if (signal.aborted || (typeof providers.isCurrent === 'function' && providers.isCurrent() === false)) {
            for (const stageId of STAGED_AUTO_ANALYSIS_STAGES) {
              const st = staged.stages[stageId];
              if (st && (st.status === AUTO_ANALYSIS_STATUS.IDLE || st.status === AUTO_ANALYSIS_STATUS.RUNNING)) {
                st.status = AUTO_ANALYSIS_STATUS.ABORTED;
              }
            }
            staged.status = AUTO_ANALYSIS_STATUS.ABORTED;
            this._emitAutoAnalysisUpdate();
          } else {
            // REG-AUTO-OUTCOME: one completed stage used to mask every
            // failure. Keep successful data, but only cache successful stages.
            const statuses = STAGED_AUTO_ANALYSIS_STAGES.map(id => staged.stages[id].status);
            if (!statuses.includes(AUTO_ANALYSIS_STATUS.RUNNING)) {
              staged.status = statuses.includes(AUTO_ANALYSIS_STATUS.ERROR) ? AUTO_ANALYSIS_STATUS.ERROR
                : statuses.includes(AUTO_ANALYSIS_STATUS.DONE) ? AUTO_ANALYSIS_STATUS.DONE
                : AUTO_ANALYSIS_STATUS.SKIPPED;
              this._emitAutoAnalysisUpdate();
            }
          }
        }
      }
    }
  }

  getBeginnerAutoGuide({ limit = 5, functions = null, autoWasm = false, libraryClasses = null } = {}) {
    const progress = buildAutoAnalysisProgressModel(this.getAutoAnalysisState());
    let fnList = Array.isArray(functions) ? functions : null;
    if (!fnList) {
      try {
        const rawList = this.app?.symbols?.functionList?.();
        fnList = Array.isArray(rawList) ? rawList : [];
      } catch {
        fnList = [];
      }
    }

    const enrichmentsByVa = new Map();
    const candidateVas = new Set();
    const maxCandidates = 64;
    const addCandidate = (va) => {
      if (candidateVas.size >= maxCandidates) return;
      const vaHex = normalizeVaHex(va);
      if (vaHex) candidateVas.add(vaHex);
    };

    for (const k of this._deobfSummaries.keys()) addCandidate(k);
    for (const k of this._stlByFunc.keys()) addCandidate(k);
    for (const k of this._autoNamedFunctions.keys()) addCandidate(k);
    if (this._wasmIndex?.xrefByFunc) {
      for (const k of this._wasmIndex.xrefByFunc.keys()) addCandidate(k);
    }
    if (candidateVas.size < maxCandidates && fnList.length > 0) {
      const preRanked = rankStarterFunctions(fnList, { limit: maxCandidates, autoWasm, libraryClasses });
      for (const item of preRanked) {
        if (candidateVas.size >= maxCandidates) break;
        addCandidate(item?.vaHex);
      }
      for (let i = 0; i < fnList.length && candidateVas.size < maxCandidates; i++) {
        const fn = fnList[i];
        addCandidate(fn?.vaHex ?? fn?.va ?? fn?.start ?? fn?.startAddr ?? fn?.address ?? fn?.addr);
      }
    }
    for (const vaHex of candidateVas) {
      enrichmentsByVa.set(vaHex, this.getFunctionEnrichment(vaHex));
    }

    const starterFunctions = rankStarterFunctions(fnList, { limit, enrichmentsByVa, autoWasm, libraryClasses });
    return { progress, starterFunctions };
  }

  getBeginnerFunctionGuide(funcVa, opts = {}) {
    const vaHex = normalizeVaHex(funcVa);
    const enrichment = this.getFunctionEnrichment(funcVa, opts);
    const narration = narrateV6Enrichment(enrichment, {
      rawName: opts?.rawName ?? enrichment?.rawName ?? null,
    });

    let instructions = Array.isArray(opts?.instructions) ? opts.instructions : null;
    let cfg = opts?.cfg ?? null;
    if (!instructions || !cfg) {
      const semRes = this.app?.semantic?.result || null;
      const curModel = this.app?.semantic?.model || semRes?.model || null;
      const curVa = normalizeVaHex(
        semRes?.model?.startAddress ?? semRes?.startAddress ?? semRes?.startAddr ?? curModel?.startAddress,
      );
      if (vaHex && curVa === vaHex) {
        if (!instructions && Array.isArray(curModel?.instructions)) {
          instructions = curModel.instructions;
        }
        if (!cfg) {
          cfg = semRes?.pipeline?.cfg ?? curModel?.__canonicalCfg ?? null;
        }
      }
    }

    const patchRisk = assessPatchRisk({
      instructions,
      cfg,
      deobfOverlay: enrichment?.deobfOverlay ?? null,
      wasmHints: enrichment?.wasmHints ?? null,
      isSystemLibrary: Boolean(enrichment?.hexsigMatch || enrichment?.tilSignature),
    });

    const keySet = new Set();
    const glossaryEntries = [];
    const addKey = (k) => {
      if (typeof k !== 'string' || !k || keySet.has(k)) return;
      const entry = getGlossaryEntry(k);
      if (entry) {
        keySet.add(k);
        glossaryEntries.push(entry);
      }
    };
    for (const k of narration.glossaryKeys || []) addKey(k);
    for (const k of patchRisk.glossaryKeys || []) addKey(k);
    const textForTerms = [...(narration.summaryLines || []), ...(narration.highlights || [])].join(' ');
    for (const k of annotateGlossaryTerms(textForTerms).matchedKeys || []) addKey(k);

    return {
      vaHex,
      enrichment,
      narration,
      patchRisk,
      glossaryEntries,
    };
  }

  mountBeginnerWorkflowPanel(container, opts = {}) {
    let activeFuncVa = normalizeVaHex(opts?.activeFuncVa ?? null);
    let destroyed = false;

    const buildModel = () => {
      const { progress, starterFunctions } = this.getBeginnerAutoGuide({
        limit: opts?.limit ?? 5,
        functions: opts?.functions ?? null,
      });
      let activeCard = null;
      let patchRisk = null;
      let glossaryEntries = [];
      if (activeFuncVa) {
        const guide = this.getBeginnerFunctionGuide(activeFuncVa);
        patchRisk = guide.patchRisk;
        glossaryEntries = guide.glossaryEntries;
        const semRes = this.app?.semantic?.result || null;
        const curVa = normalizeVaHex(
          semRes?.model?.startAddress ?? semRes?.startAddress ?? semRes?.startAddr ?? this.app?.semantic?.model?.startAddress,
        );
        if (semRes && curVa === activeFuncVa) {
          activeCard = buildBeginnerFunctionCard(semRes, null, { v6Enrichment: guide.enrichment });
        } else {
          activeCard = {
            headline: guide.narration.displayName || activeFuncVa,
            whatItDoes: guide.narration.summaryLines,
            patchImpact: guide.patchRisk?.cautions?.[0] || '',
            v6Highlights: guide.narration.highlights,
            patchRisk: guide.patchRisk,
            glossaryMatches: guide.glossaryEntries.map((e) => e.key),
          };
        }
      }
      return {
        progress,
        starterFunctions,
        activeCard,
        patchRisk,
        glossaryEntries,
      };
    };

    const panelHandle = renderBeginnerWorkflowPanel(container, buildModel(), {
      doc: opts?.doc ?? null,
      onSelectFunction: opts?.onSelectFunction ?? null,
      onSelectGlossary: opts?.onSelectGlossary ?? null,
    });

    const update = () => {
      if (destroyed) return;
      panelHandle.update(buildModel());
    };

    let lastBinaryKey = this._binaryKey ?? null;
    const unsubscribe = this.subscribeAutoAnalysis((snap) => {
      const nextBinaryKey = snap?.binaryKey ?? null;
      if (nextBinaryKey !== lastBinaryKey) {
        lastBinaryKey = nextBinaryKey;
        activeFuncVa = null;
      }
      update();
    });

    const handle = {
      update,
      setActiveFunction(funcVa) {
        if (destroyed) return;
        activeFuncVa = normalizeVaHex(funcVa);
        update();
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        unsubscribe();
        panelHandle.destroy();
        self._mountedWorkflowPanels.delete(handle);
      },
    };
    const self = this;
    this._mountedWorkflowPanels.add(handle);
    return handle;
  }

  detach() {
    const pendingSave = this._takeSessionHandoff();
    this.sessionPersistence?.detachBinary?.();
    this._restoredSessionMeta = null;
    this._hexdbOpGen++;
    this.closeActivePopover();
    this.cancelAutoAnalysis({ resetState: true });
    this._hexsigHubLoader = null;
    this._binaryKey = null;
    this._binarySha256 = null;
    this.typeTx?.clear?.();
    this.manualRecoveryController?.loadState?.({});
    this.typeEditController?.reset?.();
    this.slicePanelController?.reset?.();
    this.sliceService?.forgetSemantics?.();
    const client = this.hexdb;
    if (client || pendingSave) {
      void this._enqueueHexdbLifecycle(async () => {
        try {
          if (pendingSave) await this._writeDetachedSession(pendingSave, client);
        } catch {
          // Ignore flush errors during detach.
        }
        try {
          if (typeof client?.close === 'function') {
            await client.close();
          }
        } catch {
          // Ignore close errors during detach.
        } finally {
          this._hexdbOpenedKey = null;
          this._hexdbHydratedKey = null;
        }
      });
    } else {
      this._hexdbOpenedKey = null;
    }
    this._autoAnalysisState = makeInitialAutoAnalysisState(AUTO_ANALYSIS_STATUS.IDLE);
    this._autoAnalysisState.generation = this._autoGen;
    this._emitAutoAnalysisUpdate();
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const ownsHexdb = this._ownsHexdb;
    const client = this.hexdb;
    this.detach();
    this.sessionPersistence?.dispose?.();
    if (ownsHexdb && client) {
      this.hexdb = null;
      void this._enqueueHexdbLifecycle(async () => {
        try {
          if (typeof client.dispose === 'function') {
            await client.dispose();
          }
        } catch {
          // Ignore dispose errors.
        }
      });
    }
    for (const handle of [...this._mountedWorkflowPanels]) {
      try { handle.destroy(); } catch { recordFallback('v6-workbench-bridge:catch_L3926'); }
    }
    this._mountedWorkflowPanels.clear();
    this._autoAnalysisListeners.clear();
  }
}

export function defaultHubUrls() {
  const isEmbedRoute = typeof location !== 'undefined'
    && typeof location.pathname === 'string'
    && location.pathname.startsWith('/embed/');
  const isDevRoot = typeof document !== 'undefined' && !!document.querySelector?.('script[src="./js/app.js"]');
  const prefix = isEmbedRoute ? '/' : (isDevRoot ? 'dist/' : '');
  return {
    tilManifestUrl: `${prefix}til-hub/manifest.json`,
    tilBaseUrl: `${prefix}til-hub`,
    hexsigManifestUrl: `${prefix}hexsig-hub/manifest.json`,
    hexsigBaseUrl: `${prefix}hexsig-hub`,
  };
}

export function attachV6Workbench(app, options = {}) {
  return new V6Workbench(app, options);
}
