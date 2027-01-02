/*
 * スクリプト（自動化）。IDAPython にあたるものです。
 *
 * 同じ作業を何百回も繰り返すとき、手で押していては終わりません。
 * 「名前に Login を含む関数を全部あげて、それぞれの呼び出し元を数える」
 * といったことを、数行で書けるようにします。言語は JavaScript です
 * （ブラウザの中で動くので、Python ではなくこちらを使います）。
 *
 * 例:
 *
 *   // 名前に "damage" が入る関数を探す
 *   for (const f of await hex.functions()) {
 *     if (f.name && f.name.includes('damage')) print(hex.hex(f.addr), f.name);
 *   }
 *
 *   // ある関数の逆コンパイル結果を表示する
 *   print(await hex.decompile(0x1000A3C0));
 *
 *   // 名前を付ける
 *   await hex.rename(0x1000A3C0, 'ダメージ計算');
 *
 * opaque-origin sandboxとCSPで、外へ通信する手段（fetch など）は使えません。
 * ファイルの中身も、あなたの端末から出ません。
 */

import { pick } from './i18n.js';
import { ProgramIndex } from './program.js';
import { engineRequired, getEngineMode, wasmCreateArm64ProgramScanSession } from './core/hex-engine-bridge.js';
import { regionContainingAddress } from './binary/region-lookup.js';
import { arm64DisplayOptions, decompiledText } from './decompile.js';
import { decompileOffThread } from './platform/decompile-rpc.js';
import { readableName } from './rtti.js';
import { inferFunctionTypes, recoverStruct } from './types.js';
import { parseHexBytes, isHexBytes, validatePatchRange, decodeArm64PatchWord } from './patch.js';
import { architectureAdapter, unsupportedArchitectureResult, UnsupportedArchitectureError } from './architecture/index.js';
import { Emulator, emulatorImage } from './emu.js';

export { UnsupportedArchitectureError } from './architecture/index.js';
import { runInSandbox, markStringPage, SANDBOX_EXECUTION_CONTEXT } from './sandbox.js';
import { investigationServiceFor } from './analysis/investigation-service.js';

function executableRegionForAddress(app, address) {
  const target = BigInt(address);
  return (app?.store?.get?.('regions') || []).find((region) => {
    if (!region?.exec) return false;
    try {
      const start = BigInt(region.vmAddr);
      const size = BigInt(region.size ?? region.declaredSize ?? 0);
      return size > 0n && target >= start && target < start + size;
    } catch { return false; }
  }) || null;
}


function isHostExecutionContext(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && value[SANDBOX_EXECUTION_CONTEXT] === true;
}
function isExecutionContext(value) {
  return isHostExecutionContext(value)
    || (!!value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, 'signal'));
}
function scriptPage(result) {
  const status = result?.status || {};
  return {
    results:Array.from(result?.value || []),
    complete:status.completeness === 'complete',
    completeness:status.completeness || 'unsupported',
    reason:status.reason || null,
    truncationReason:status.truncationReason || status.reason || null,
    scannedRegionIds:Array.from(status.scannedRegionIds || []),
    unscannedRegionIds:Array.from(status.unscannedRegionIds || []),
    page:result?.page ? { ...result.page } : null,
  };
}
function legacyRows(page) {
  const rows = Array.from(page?.results || []);
  Object.assign(rows, {
    complete:page?.complete === true,
    completeness:page?.completeness || 'unsupported',
    reason:page?.reason || null,
    truncationReason:page?.truncationReason || null,
    scannedRegionIds:Array.from(page?.scannedRegionIds || []),
    unscannedRegionIds:Array.from(page?.unscannedRegionIds || []),
    page:page?.page ? { ...page.page } : null,
  });
  return rows;
}
function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(signal?.reason == null ? 'Script execution cancelled' : String(signal.reason));
  error.name = 'AbortError'; error.code = 'ABORT_ERR'; return error;
}
function throwIfAborted(signal) { if (signal?.aborted) throw abortError(signal); }
function awaitRequest(request, signal) {
  if (signal?.aborted) {
    try { request?.cancel?.(); } catch {}
    if (request && typeof request.then === 'function') Promise.resolve(request).catch(() => {});
    throw abortError(signal);
  }
  if (!signal || !request || typeof request.then !== 'function') return Promise.resolve(request);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; signal.removeEventListener('abort', onAbort); fn(value); };
    const onAbort = () => { try { request.cancel?.(); } catch {} finish(reject, abortError(signal)); };
    signal.addEventListener('abort', onAbort, { once:true });
    if (signal.aborted) onAbort();
    Promise.resolve(request).then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

// REG-SCRIPT-PARTIAL (tests/issues-454-455-script-architecture.mjs):
// bainary-test opens with 153k symbols but no call graph. Read one WASM
// scan batch without publishing a prefix as the shared whole-file index.
async function previewScriptCalls(app, signal) {
  throwIfAborted(signal);
  const region = app.codeRegion?.();
  const slice = app.currentSlice?.();
  const backend = app.backend;
  if (!region?.exec || BigInt(region.size ?? 0) < 8n * 1024n * 1024n
      || app.store?.get('architecture') !== 'arm64' || !backend?.readAt || getEngineMode() === 'js'
      || slice?.info?.filetype === 1 || slice?.info?.dataInCode?.datasize || region.dataInCode?.length) return null;
  const epoch = backend.gen;
  const words = 32768;
  const start = BigInt(region.vmAddr);
  const read = await awaitRequest(backend.readAt(start, words * 4), signal);
  throwIfAborted(signal);
  if (app.backend !== backend || backend.gen !== epoch || app.codeRegion() !== region) {
    throw new Error(pick('実行中に解析対象が変わりました。', 'The analysis target changed during the run.'));
  }
  if (!read?.found || read.bytes?.byteLength !== words * 4) return null;
  const session = wasmCreateArm64ProgramScanSession({ rangeStart:start, totalWords:words });
  if (!session) return null; // Preserve the existing worker route if local WASM is unavailable.
  try {
    let preview;
    session.scanChunk(new Uint32Array(read.bytes.buffer, read.bytes.byteOffset, words), words,
      (_kinds, callFrom, callTo, callCount) => {
        preview = new ProgramIndex({ callFrom, callTo, callCount,
          completeness:{ complete:false, reasons:['code-prefix-128KiB'] },
        }, app.symbols, region);
      });
    return preview;
  } finally {
    session.dispose();
  }
}

/**
 * @typedef {{
 *   codeRegion?: () => { vmAddr?: bigint, size?: bigint, name?: string, fileOffset?: bigint, [k: string]: unknown } | null,
 *   store?: { get: (k: string) => any, set?: (v: Record<string, unknown>) => void },
 *   currentSlice?: () => { capability?: unknown, model?: string, [k: string]: unknown } | null,
 *   symbols?: {
 *     functionAt?: Function,
 *     functionList?: Function,
 *     label?: Function,
 *     nameAt?: Function,
 *     rename?: Function,
 *     setFunctionRegions?: Function,
 *     [k: string]: unknown,
 *   },
 *   analysisQueries?: {
 *     callees?: Function,
 *     functions?: Function,
 *     snapshot?: Function,
 *     xrefs?: Function,
 *     [k: string]: unknown,
 *   },
 *   notes?: { setComment?: Function, setName?: Function, [k: string]: unknown },
 *   viewer?: { setSymbols?: Function, [k: string]: unknown },
 *   backend?: { disassembleAt?: Function, fetchChunk?: Function, readAt?: Function, [k: string]: unknown },
 *   analyzeFunctionAt?: Function,
 *   stringIndex?: Record<string, unknown> | null,
 *   strings?: Array<Record<string, unknown>> | null,
 *   objcModel?: { classes?: unknown, [k: string]: unknown } | null,
 *   fields?: { classInfo?: Function, [k: string]: unknown } | null,
 *   patches?: { add?: Function, size?: number, [k: string]: unknown } | null,
 *   goToAddress?: Function,
 *   openFunctionReport?: Function,
 * }} ScriptAppHost
 */
/**
 * スクリプトから触れる道具一式を作る。
 * @param {ScriptAppHost} app
 * @param {Function} out 1 行出力する関数
 * @param {{ signal?: AbortSignal | null }} [options]
 */
export function createApi(app, out, options = {}) {
  const print = (...args) => {
    out(args.map((a) => format(a)).join(' '));
  };
  const MAX_STRING_SCAN = 10_000;
  const MAX_SCRIPT_READ_BYTES = 1024 * 1024;
  const boundedReadLength = (value, fallback) => {
    if (value == null) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(MAX_SCRIPT_READ_BYTES, Math.trunc(n));
  };
  const signalOf = (context) => (isExecutionContext(context) && context.signal != null)
    ? context.signal
    : (options.signal ?? null);
  const searchCollectedIndex = Symbol('searchCollectedIndex');
  const resolveExecution = (rawArgs, maxPositional) => {
    const args = Array.from(rawArgs);
    if (args.length > 0 && isHostExecutionContext(args[args.length - 1])) {
      const hostContext = args.pop();
      return {
        args,
        context: hostContext,
        signal: hostContext.signal ?? (options.signal ?? null),
        hasHostContext: true,
      };
    }
    let context = null;
    if (args.length > maxPositional && isExecutionContext(args[args.length - 1])) {
      context = args.pop();
    }
    return {
      args,
      context,
      signal: signalOf(context),
      hasHostContext: false,
    };
  };

  const region = () => app.codeRegion();
  const architecture = () => String(
    app.store.get('architecture') || app.currentSlice?.()?.capability?.architecture || 'unknown'
  ).toLowerCase();
  const adapter = () => architectureAdapter(architecture());
  const rowOf = (addr) => adapter().rowForAddress(region(), BigInt(addr));
  const addressOfRow = (row) => adapter().addressForRow(region(), row);

  /*
   * Stateful objects cannot cross MessageChannel because methods/functions are
   * not structured-cloneable. Keep Emulator instances on the trusted side and
   * expose opaque handles. sandbox.js turns the handle back into an ergonomic
   * proxy for scripts (`const e = await hex.emulator()`).
   */
  const emulators = new Map();
  let emulatorSeq = 1;
  const MAX_EMULATORS = 16;
  const MAX_EMULATOR_STEPS = 100000;
  const MAX_EMULATOR_DUMP = 1024 * 1024;

  const emulatorOf = (id) => {
    const emu = emulators.get(String(id || ''));
    if (!emu) throw new Error('そのエミュレータは終了済みか、存在しません。');
    return emu;
  };
  const emulatorState = (emu) => ({
    x0: emu.x[0] || 0n,
    pc: emu.pc, sp: emu.sp, steps: emu.steps, stopped: emu.stopped,
    flags: emu.flagText(), regs: emu.registerList(),
    log: emu.log.slice(-256),
    callStack: emu.callStack.slice(-256),
    trace: emu.trace.slice(-256),
  });
  const boundedSteps = (n) => Math.max(1, Math.min(MAX_EMULATOR_STEPS, Math.trunc(Number(n) || 20000)));

  const api = {
    /* ── 基本 ─────────────────────────────────────────── */

    /** 数を 0x… の文字列にする。 */
    hex(v, pad = 8) { return '0x' + BigInt(v).toString(16).toUpperCase().padStart(pad, '0'); },

    /** 開いているファイルの情報。 */
    file() {
      const info = app.store.get('fileInfo');
      const f = app.store.get('file');
      const slice = app.currentSlice();
      return {
        name: f ? f.name : null,
        size: f ? f.size : 0,
        arch: app.store.get('architecture'),
        uuid: slice && slice.info ? slice.info.uuid : null,
        platform: slice && slice.info ? slice.info.platform : null,
        dylibs: slice && slice.info ? slice.info.dylibs : [],
        sections: (app.store.get('regions') || []).map((r) => ({
          name: r.name, addr: r.vmAddr, size: r.size, exec: !!r.exec,
        })),
        raw: info,
      };
    },

    /* ── 関数 ─────────────────────────────────────────── */

    /** 関数の一覧。legacy Array shapeを維持しつつpartial/capを明示する。 */
    functions(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 1);
      let [limit = 100000, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(limit)) { userContext = limit; limit = 100000; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      // #10273 (patch-studio-ui.test.mjs): {limit:5} and zero used to
      // become 100000. Bound the host response before structured cloning.
      const request = limit != null && typeof limit === 'object' ? limit : null;
      const requested = Number(request ? request.limit ?? 100000 : limit);
      if (!Number.isSafeInteger(requested) || requested < 0) throw new RangeError('Invalid function limit');
      const max = Math.min(hasHostContext ? 4096 : 400000, requested);
      if (request?.sort === 'size') {
        // Reuse Explorer ordering, including its distinction between a known
        // byte length and the estimated distance to the next indexed entry.
        const symbols = app.symbols;
        const epoch = app.backend?.gen;
        return import('./ui/explorer-index.js').then(async ({ queryFunctionsFast }) => {
          throwIfAborted(signal);
          const result = await queryFunctionsFast(app, '', { limit:max, sort:'size', signal });
          throwIfAborted(signal);
          if (symbols !== app.symbols || epoch !== app.backend?.gen) throw new Error('Function index changed');
          const capped = result.total != null && result.total > result.items.length;
          const complete = result.complete && !capped;
          return Object.assign(result.items, {
            complete, completeness:complete ? 'complete' : 'partial',
            total:result.complete ? result.total : null, capped, indexComplete:result.complete,
            reason:result.reason || (capped ? 'function-limit' : null),
          });
        });
      }
      const regions = app.store?.get?.('regions') || [];
      const execRegions = regions.filter((r) => r && r.exec);
      const rows = [];
      for (const r of max === 0 ? [] : execRegions.length ? execRegions : [region()].filter(Boolean)) {
        throwIfAborted(signal);
        const list = app.symbols.functionList(r, Math.max(0, max - rows.length));
        for (let i = 0; i < list.length && rows.length < max; i++) rows.push(list[i]);
        if (rows.length >= max) break;
      }
      const total=Number(app.symbols?.funcs?.length ?? rows.length);
      const complete=app.symbols?.functionStartsComplete === true && rows.length === total && rows.length < max + 1;
      Object.assign(rows, {
        complete,
        completeness:complete?'complete':'partial',
        total:app.symbols?.functionStartsComplete === true ? total : null,
        capped:rows.length >= max && total > rows.length,
        reason:complete?null:(rows.length >= max && total > rows.length?'function-limit':'function-discovery-incomplete'),
        scannedRegionIds:execRegions.map((r)=>String(r.id)),
        unscannedRegionIds:[],
      });
      return rows;
    },

    /** Paged canonical function query for >100k automation. */
    async queryFunctions(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [page = {}, query = {}, userContext = null] = args;
      if (!hasHostContext && !trailingContext) {
        if (isExecutionContext(page)) { userContext = page; page = {}; query = {}; }
        else if (isExecutionContext(query)) { userContext = query; query = {}; }
      }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const snapshot=await app.analysisQueries.snapshot({signal});
      const result=await app.analysisQueries.functions(snapshot,query,page,{signal});
      return scriptPage(result);
    },

    /** そのアドレスの関数名（自分で付けた名前が優先）。 */
    name(addr) {
      const a = BigInt(addr);
      return app.symbols.nameAt(a) || app.symbols.label(a) || null;
    },

    /** 読める形にした名前（C++ / Swift のマングル解除つき）。 */
    readableName(addr) {
      const n = api.name(addr);
      return n ? readableName(n) : null;
    },

    /** 名前を付ける（IDA の Rename）。 */
    rename(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      const [addr, name] = args;
      const a = BigInt(addr);
      if (app.notes.setName(a, name) === false) return false;
      app.symbols.rename(a, name);
      app.viewer.setSymbols(app.symbols);
      try { if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr: a } })); } catch { /* ignore */ }
      return true;
    },

    /** その行にメモを書く。 */
    comment(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      const [addr, text] = args;
      return app.notes.setComment(BigInt(addr), text) !== false;
    },

    /** そのアドレスを含む関数の {start, end}。 */
    functionAt(addr) {
      /* Bind containment to the active slice's executable regions before lookup. */
      app.symbols.setFunctionRegions(app.store.get('regions') || [], false);
      return app.symbols.functionAt(BigInt(addr));
    },

    /* ── 中身を読む ───────────────────────────────────── */

    /** 生バイトを読む。 */
    async bytes(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, len = 16, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(len)) { userContext = len; len = 16; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      const clampedLen = boundedReadLength(len, 16);
      const r = await awaitRequest(app.backend.readAt(BigInt(addr), clampedLen), signal);
      return r && r.found ? r.bytes : null;
    },

    /** 0 終端の文字列として読む。 */
    async string(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, max = 200, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(max)) { userContext = max; max = 200; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      const clampedMax = boundedReadLength(max, 200);
      const r = await awaitRequest(app.backend.readAt(BigInt(addr), clampedMax, true), signal);
      return r && r.found ? (r.text || null) : null;
    },

    /** 逆アセンブル。[{addr, mn, ops}] */
    async disasm(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, count = 16, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(count)) { userContext = count; count = 16; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const a = BigInt(addr);
      const r = executableRegionForAddress(app, a);
      if (!r) return [];
      const arch = architecture();
      const archAdapter = adapter();
      const limit = Math.max(0, Math.min(10000, Math.trunc(Number(count) || 0)));
      if (!limit) return [];

      // Fixed-size legacy viewers have a stable row<->address mapping owned by
      // the architecture adapter. Variable-length ISAs must use decoder output.
      if (archAdapter.fixedInstructionSize != null) {
        const out2 = [];
        let row = archAdapter.rowForAddress(r, a);
        if (row == null) return [];
        for (let i = 0; i < limit; i++, row++) {
          throwIfAborted(signal);
          const instructionAddress = archAdapter.addressForRow(r, row);
          if (instructionAddress == null) break;
          const chunk = Math.floor(row / 1024);
          // Cancellation contract matches the variable-length path: a hung
          // fetchChunk must not trap the script past the stop button (#5894).
          const e = await awaitRequest(app.backend.fetchChunk(r.id, chunk, true), signal);
          const k = row - chunk * 1024;
          if (!e.mn || !e.mn[k]) break;
          out2.push({ addr:instructionAddress, mn:e.mn[k], ops:e.ops ? e.ops[k] : '' });
        }
        return out2;
      }

      if (typeof app.backend.disassembleAt !== 'function') return unsupportedArchitectureResult('disassemble', arch);
      const decoded = await app.backend.disassembleAt(a, {
        architecture:arch,
        length:Math.min(1024 * 1024, Math.max(64, limit * 16)),
        signal,
      });
      if (!decoded?.supported) return unsupportedArchitectureResult('disassemble', arch);
      return (decoded.instructions || []).slice(0, limit).map((instruction) => ({
        addr:BigInt(instruction.address),
        size:Number(instruction.size || 0),
        mn:instruction.mnemonic || '',
        ops:instruction.opStr || '',
      }));
    },

    /** 逆コンパイル結果（文字列）。 */
    async decompile(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 1);
      const [addr] = args;
      throwIfAborted(signal);
      const a = BigInt(addr);
      const arch = architecture();
      const archAdapter = adapter();
      if (archAdapter.fixedInstructionSize == null && arch !== 'arm64' && arch !== 'arm64e') {
        return unsupportedArchitectureResult('decompile', arch);
      }
      const r = executableRegionForAddress(app, a);
      if (!r) return null;
      const res = await app.analyzeFunctionAt(a, { signal });
      if (!res || !res.model) return null;
      const map = archAdapter.fixedInstructionSize != null ? {
        rowOfAddress: (value) => archAdapter.rowForAddress(r, BigInt(value)),
        addrOfRow: (row) => archAdapter.addressForRow(r, row),
      } : {
        rowOfAddress: (a) => a,
        addrOfRow: (row) => row,
      };
      const out2 = await decompileOffThread(res.model, {
        ...arm64DisplayOptions(app, res.model),
        name: api.name(a), addr:a,
        rowOfAddress: map.rowOfAddress,
        addrOfRow: map.addrOfRow,
        symbolFor: (a) => app.symbols.nameAt(a),
        notes: app.notes,
        ...(engineRequired(app) ? { engineOnly:true } : {}),
      }, { signal });
      return decompiledText(out2);
    },

    /** 引数・戻り値・ローカル変数の推定。 */
    async types(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 1);
      const [addr] = args;
      throwIfAborted(signal);
      const res = await app.analyzeFunctionAt(BigInt(addr), { signal });
      return res ? inferFunctionTypes(app, res.model) : null;
    },

    /** 構造体の自動復元。 */
    async struct(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, reg, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(reg)) { userContext = reg; reg = null; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const res = await app.analyzeFunctionAt(BigInt(addr), { signal });
      return res ? recoverStruct(res.model, reg) : null;
    },

    /* ── 参照関係 ─────────────────────────────────────── */

    /** Canonical typed incoming references. */
    async queryXrefsTo(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, page = {}, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(page)) { userContext = page; page = {}; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const snapshot=await app.analysisQueries.snapshot({signal});
      return scriptPage(await app.analysisQueries.xrefs(snapshot,BigInt(addr),page,{signal}));
    },

    /** Legacy Array compatibility; completeness is preserved as metadata. */
    async xrefsTo(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, limit = 200, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(limit)) { userContext = limit; limit = 200; }
      const context = hasHostContext ? trailingContext : (trailingContext ?? userContext);
      const page=await api.queryXrefsTo(addr,{offset:0,limit:Math.max(1,Math.min(5000,Number(limit)||200))},context);
      return legacyRows(page);
    },

    /** Canonical typed outgoing calls. */
    async queryXrefsFrom(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, page = {}, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(page)) { userContext = page; page = {}; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const snapshot=await app.analysisQueries.snapshot({signal});
      return scriptPage(await app.analysisQueries.callees(snapshot,BigInt(addr),page,{signal}));
    },

    async xrefsFrom(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [addr, limit = 200, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(limit)) { userContext = limit; limit = 200; }
      const context = hasHostContext ? trailingContext : (trailingContext ?? userContext);
      const page=await api.queryXrefsFrom(addr,{offset:0,limit:Math.max(1,Math.min(5000,Number(limit)||200))},context);
      return legacyRows(page);
    },

    /** Prefer a current shared index, including incomplete call counts. */
    async queryMostCalled(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 1);
      let [limit = 20, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(limit)) { userContext = limit; limit = 20; }
      const signal = hasHostContext ? (trailingContext.signal ?? (options.signal ?? null)) : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const service = investigationServiceFor(app);
      const preview = rawArgs[1]?.preview === true;
      const partial = preview ? await service.buildProgram({ signal, cachedOnly:true })
        ?? await previewScriptCalls(app, signal) : null;
      const program = partial ?? await service.buildProgram({ signal });
      throwIfAborted(signal);
      if (!program) return {results:[],complete:false,completeness:'unsupported',reason:'program-index-unavailable',page:null};
      const results=Array.from(program.mostCalled(Math.max(1,Math.min(5000,Number(limit)||20))) || []);
      const graph = program.graphCompleteness;
      const complete = (graph?.callsComplete ?? program.completeness?.complete) === true
        && !program.callsCapped && !program.unsupported && program.queryIncompleteReason == null;
      const reason = complete ? null : program.queryIncompleteReason || graph?.reasons?.[0]
        || program.completeness?.reasons?.[0] || (program.callsCapped ? 'calls-source-capped' : 'program-partial');
      return { results, complete, completeness:complete ? 'complete' : 'partial', reason, page:null };
    },

    async mostCalled(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 1);
      let [limit = 20, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(limit)) { userContext = limit; limit = 20; }
      const context = hasHostContext ? trailingContext : (trailingContext ?? userContext);
      const page = await api.queryMostCalled(limit, { preview:rawArgs[1]?.preview === true }, context);
      // One RPC for the sample instead of a round trip per function.
      if (args[1]?.includeNames === true) {
        page.results = page.results.map(row => ({ ...row, name:api.name(row.addr) }));
      }
      return legacyRows(page);
    },

    /* ── 文字列 ───────────────────────────────────────── */

    /** 収集済みの文字列。引数なしで一覧、await hex.strings('coin') は必要に応じて収集し、結果件数を制限して返す。 */
    // REG-STRINGS-QUERY (tests/issue-5900-findstrings-cancellation.test.mjs):
    // keep strings() synchronous on the host. Filter queries before the RPC.
    strings(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      return args.length ? api.findStrings(searchCollectedIndex, ...rawArgs) : app.stringIndex || [];
    },

    async loadStrings(...rawArgs) {
      const { signal } = resolveExecution(rawArgs, 0);
      throwIfAborted(signal);
      return investigationServiceFor(app).collectStrings({ signal });
    },

    /** Script queries share the collected index. Standalone index scans remain bounded. */
    async findStrings(...rawArgs) {
      // REG-STRING-RPC-PARITY (tests/sandbox.mjs): a script's findStrings
      // missed matches beyond row 10,000. Keep the direct host budget (#5900)
      // and cap explicit maxScanned budgets on either RPC (Track10-1).
      const collected = rawArgs[0] === searchCollectedIndex;
      if (collected) rawArgs.shift();
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      const full = collected || hasHostContext || typeof app.ensureStrings === 'function';
      let [query, limit = 200, userContext = null] = args;
      let userOptions = userContext;
      if (limit && typeof limit === 'object' && !Array.isArray(limit)) {
        userOptions = limit;
        limit = limit.limit ?? 200;
      }
      const signal = hasHostContext
        ? (trailingContext.signal ?? (options.signal ?? null))
        : signalOf(trailingContext ?? userOptions);
      throwIfAborted(signal);
      const q = String(query ?? '').toLowerCase();
      const max = Math.max(1, Math.min(5000, Number(limit) || 200));
      const requestedScan = userOptions?.maxScanned ?? trailingContext?.maxScanned;
      const bounded = Number.isSafeInteger(requestedScan) && requestedScan > 0;
      let source = app.stringIndex ?? app.strings?.items;
      // REG-STRING-HYDRATION-BUDGET (#10313; issue-5900-findstrings-cancellation):
      // maxScanned:1 must not hydrate 24,000 more rows before returning a
      // matching first row. An explicitly bounded query uses the available
      // prefix, or one initial collection batch when no index is available.
      // Incomplete prefixes retain their partial receipt; only unbounded full
      // queries may request complete index collection.
      if (full && (!source || (!source.length && source.complete !== true) || (!bounded && source.complete === false))
          && typeof app.ensureStrings === 'function') {
        source = await app.ensureStrings({signal, completeScan:!bounded});
        throwIfAborted(signal);
      }
      const missing = full && !source;
      source ??= [];
      const results = [];
      const maxScanned = bounded ? Math.min(MAX_STRING_SCAN, requestedScan) : full ? source.length : MAX_STRING_SCAN;
      const total = source.length;
      let scanned = 0;
      while (scanned < total && scanned < maxScanned) {
        throwIfAborted(signal);
        const s = source[scanned++];
        const text = s?.text;
        if (typeof text === 'string' && (!q || text.toLowerCase().includes(q))) {
          results.push(s);
          if (results.length >= max) break;
        }
        if (scanned % (full ? 1024 : 256) === 0) {
          // clock-ok: cooperative event-loop yield (never alters results)
          await new Promise((resolve) => setTimeout(resolve, 0));
          throwIfAborted(signal);
        }
      }
      throwIfAborted(signal);
      const complete = scanned >= total && !missing && source.complete !== false;
      Object.assign(results, {
        complete,
        completeness: complete ? 'complete' : 'partial',
        scanned,
        total,
        capped: results.length >= max && total > results.length,
        reason: complete ? null : scanned >= total ? 'index-incomplete' : (scanned >= maxScanned ? 'scan-budget-exhausted' : 'result-limit'),
      });
      if (hasHostContext) markStringPage(results);
      return results;
    },

    /* ── Objective-C ──────────────────────────────────── */

    /** クラス一覧。 */
    classes() {
      const m = app.objcModel;
      return m ? m.classes.map((c) => ({ name: c.name, superclass: c.superclass, methods: c.methods.length, ivars: c.ivars.length })) : [];
    },

    /** クラス 1 つの中身。 */
    classInfo(name) { return app.fields ? app.fields.classInfo(name) : null; },

    /* ── 書き換え ─────────────────────────────────────── */

    /** 現在のarchitecture用に命令を組み立てる。 */
    assemble(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      const [text, at = 0n] = args;
      const arch = architecture();
      const archAdapter = adapter();
      if (typeof archAdapter.assemble !== 'function') return unsupportedArchitectureResult('assemble', arch);
      return archAdapter.assemble(text, BigInt(at));
    },

    /** 書き換えを登録する（保存するまでファイルは変わりません）。 */
    async patch(...rawArgs) {
      const { args, context, signal } = resolveExecution(rawArgs, 2);
      const [addr, textOrHex] = args;
      throwIfAborted(signal);
      const a = BigInt(addr);
      const r = executableRegionForAddress(app, a);
      if (!r) return { error: 'セクションが選ばれていません。' };
      const raw = isHexBytes(textOrHex);
      const arch = architecture();
      const archAdapter = adapter();
      let built;
      if (raw) built = { bytes:parseHexBytes(textOrHex) };
      else {
        if (typeof archAdapter.assemble !== 'function') return unsupportedArchitectureResult('assemble', arch);
        built = archAdapter.assemble(textOrHex, a);
      }
      if (!built?.bytes) return built;
      if (!raw) {
        if (built.bytes.length > 4 && built.bytes.length % 4 === 0 && archAdapter.fixedInstructionSize === 4) {
          for (let off = 0; off < built.bytes.length; off += 4) {
            const placement = archAdapter.validateInstructionPlacement(r, a + BigInt(off), 4);
            if (!placement?.ok) return placement;
          }
        } else {
          const placement = archAdapter.validateInstructionPlacement(r, a, built.bytes.length);
          if (!placement?.ok) return placement;
        }
      }
      const file = app.store.get('file');
      // Explicit raw bytes are ISA-neutral and may be any in-range length/alignment.
      const valid = validatePatchRange(r, a, built.bytes.length, file && file.size, false);
      if (valid.error) return valid;
      const before = await api.bytes(a, built.bytes.length, context);
      if (!before || before.length !== built.bytes.length) return { error: '元のバイトを読み取れません。' };
      const mode = raw ? 'raw' : 'assembly';
      app.patches.add(valid.fileOffset, before, built.bytes, { addr:a, text:textOrHex, mode, architecture:arch });
      app.store?.set?.({ patches: app.patches.size });
      return { ok:true, bytes:built.bytes, mode, architecture:arch };
    },

    /* ── 実行してみる ─────────────────────────────────── */

    /**
     * 関数を動かしてみる。
     * @returns {Promise<{ x0?: unknown, regs?: unknown, steps?: unknown, stopped?: unknown, log?: unknown }>}
     */
    async run(...rawArgs) {
      const { args: callArgs, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 3);
      let [addr, args = [], maxSteps = 20000, userContext = null] = callArgs;
      if (!hasHostContext && !trailingContext) {
        if (isExecutionContext(args)) {
          userContext = args;
          args = [];
          maxSteps = 20000;
        } else if (isExecutionContext(maxSteps)) {
          userContext = maxSteps;
          maxSteps = 20000;
        }
      }
      if (!Array.isArray(args)) throw new TypeError('run args must be an array');
      const signal = hasHostContext
        ? (trailingContext.signal ?? (options.signal ?? null))
        : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const applyPatches = (userContext?.applyPatches ?? trailingContext?.applyPatches) !== false;
      const emu = makeEmulator(app, { applyPatches });
      emu.setup(BigInt(addr), args.map((v) => BigInt(v)));
      await emu.run(boundedSteps(maxSteps), { signal });
      return {
        x0: emu.x[0], steps: emu.steps, stopped: emu.stopped,
        log: emu.log.slice(-256), regs: emu.registerList(),
      };
    },

    /**
     * Stateful emulator for scripts. Only the handle crosses the sandbox RPC;
     * sandbox.js presents it as an object with setup/step/run/get/set/... methods.
     */
    emulatorCreate(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 3);
      throwIfAborted(signal);
      const [addr = null, emuArgs = [], emuOptions = null] = args;
      if (emulators.size >= MAX_EMULATORS) throw new Error('同時に作成できるエミュレータは 16 個までです。');
      const emu = makeEmulator(app, { applyPatches: emuOptions?.applyPatches !== false });
      if (addr != null) emu.setup(BigInt(addr), (emuArgs || []).map((v) => BigInt(v)));
      const id = 'emu' + emulatorSeq++;
      emulators.set(id, emu);
      return { id, state: emulatorState(emu) };
    },

    /* Direct callers get the same clone-safe descriptor. In the sandbox, the
       special `hex.emulator()` proxy calls emulatorCreate automatically. */
    emulator(...rawArgs) { return api.emulatorCreate(...rawArgs); },

    emulatorSetup(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 3);
      throwIfAborted(signal);
      const [id, addr, emuArgs = []] = args;
      const emu = emulatorOf(id);
      emu.setup(BigInt(addr), (emuArgs || []).map((v) => BigInt(v)));
      return emulatorState(emu);
    },

    async emulatorStep(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 1);
      const [id] = args;
      throwIfAborted(signal);
      const emu = emulatorOf(id);
      const result = await emu.step({ signal });
      return { result, state: emulatorState(emu) };
    },

    async emulatorRun(...rawArgs) {
      const { args, context: trailingContext, hasHostContext } = resolveExecution(rawArgs, 2);
      let [id, maxSteps = 20000, userContext = null] = args;
      if (!hasHostContext && !trailingContext && isExecutionContext(maxSteps)) {
        userContext = maxSteps;
        maxSteps = 20000;
      }
      const signal = hasHostContext
        ? (trailingContext.signal ?? (options.signal ?? null))
        : signalOf(trailingContext ?? userContext);
      throwIfAborted(signal);
      const emu = emulatorOf(id);
      const result = await emu.run(boundedSteps(maxSteps), { signal });
      return { result, state: emulatorState(emu) };
    },

    emulatorState(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 1);
      const [id] = args;
      return emulatorState(emulatorOf(id));
    },
    emulatorGetRegister(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      const [id, reg] = args;
      return emulatorOf(id).get(String(reg || ''));
    },
    emulatorSetRegister(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 3);
      const [id, reg, value] = args;
      const emu = emulatorOf(id);
      emu.set(String(reg || ''), BigInt(value));
      return emu.get(String(reg || ''));
    },

    async emulatorDump(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 3);
      throwIfAborted(signal);
      const [id, addr, len = 64] = args;
      const n = Math.max(0, Math.min(MAX_EMULATOR_DUMP, Math.trunc(Number(len) || 0)));
      return awaitRequest(emulatorOf(id).dump(BigInt(addr), n), signal);
    },

    async emulatorStore(...rawArgs) {
      const { args, signal } = resolveExecution(rawArgs, 4);
      throwIfAborted(signal);
      const [id, addr, size, value] = args;
      const n = Math.trunc(Number(size));
      if (![1, 2, 4, 8].includes(n)) throw new Error('書き込みサイズは 1 / 2 / 4 / 8 バイトだけ使えます。');
      await awaitRequest(emulatorOf(id).store(BigInt(addr), n, BigInt(value)), signal);
      return true;
    },

    emulatorAddBreakpoint(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      const [id, addr] = args;
      const emu = emulatorOf(id);
      emu.breakpoints.add(BigInt(addr).toString());
      return true;
    },
    emulatorRemoveBreakpoint(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 2);
      const [id, addr] = args;
      const emu = emulatorOf(id);
      return emu.breakpoints.delete(BigInt(addr).toString());
    },
    emulatorBreakpoints(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 1);
      const [id] = args;
      return Array.from(emulatorOf(id).breakpoints, (v) => BigInt(v));
    },
    emulatorReset(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 1);
      const [id] = args;
      const emu = emulatorOf(id);
      emu.reset();
      return emulatorState(emu);
    },
    emulatorDestroy(...rawArgs) {
      const { args } = resolveExecution(rawArgs, 1);
      const [id] = args;
      return emulators.delete(String(id || ''));
    },

    /* ── 画面を動かす ─────────────────────────────────── */

    goto(addr) { app.goToAddress(BigInt(addr)); return true; },

    open(addr) { app.openFunctionReport(BigInt(addr)); return true; },
  };

  return { api, print };
}

function patchVirtualAddress(item, regions) {
  if (!item) return null;
  if (item.addr != null) {
    try { return BigInt(item.addr); } catch { return null; }
  }
  if (item.offset == null) return null;
  const off = BigInt(item.offset);
  for (const r of regions || []) {
    if (!r || r.zerofill || r.fileOffset == null || r.vmAddr == null || r.size == null) continue;
    try {
      if (r.fileSize != null && BigInt(r.fileSize) <= 0n) continue;
      const fileStart = BigInt(r.fileOffset);
      const size = r.fileSize != null ? BigInt(r.fileSize) : BigInt(r.size);
      if (size > 0n && off >= fileStart && off < fileStart + size) {
        return BigInt(r.vmAddr) + (off - fileStart);
      }
    } catch { /* ignore malformed region */ }
  }
  return null;
}

/** ステージング中のパッチをメモリ読み取りバイト列へ重ねる。 */
export function overlayStagedPatches(patches, regions, addr, bytes, mask = null) {
  if (!bytes || !bytes.length || !patches || typeof patches.list !== 'function' || !(patches.size > 0)) return bytes;
  const start = BigInt(addr);
  const end = start + BigInt(bytes.length);
  let out = null;
  for (const item of patches.list()) {
    if (!item?.after?.length) continue;
    const patchStart = patchVirtualAddress(item, regions);
    if (patchStart == null) continue;
    const patchEnd = patchStart + BigInt(item.after.length);
    if (patchEnd <= start || patchStart >= end) continue;
    if (!out) out = Uint8Array.from(bytes);
    const lo = patchStart > start ? patchStart : start;
    const hi = patchEnd < end ? patchEnd : end;
    for (let cur = lo; cur < hi; cur++) {
      const offset = Number(cur - start);
      out[offset] = item.after[Number(cur - patchStart)];
      // REG-EMU-OVERLAY (patch-emulate-ux.test.mjs): an explicit patch
      // supplies even unchanged bytes of a bind, never a mapping for a gap.
      if (mask?.[offset] === 2) mask[offset] = 1;
    }
  }
  return out || bytes;
}

function patchedTextSlot(item, patchStart, addr) {
  if (!item || typeof item.text !== 'string' || isHexBytes(item.text)) return null;
  const rel = Number(addr - patchStart);
  if (rel < 0 || rel % 4 !== 0) return null;
  const slot = rel / 4;
  const parts = item.text.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
  const line = parts[slot];
  if (!line) return null;
  const sp = line.indexOf(' ');
  return sp < 0 ? { mn: line.toLowerCase(), ops: '' } : { mn: line.slice(0, sp).toLowerCase(), ops: line.slice(sp + 1).trim() };
}

async function patchedInstructionAt(app, regions, addr, readMemory, adapter = null) {
  const patches = app?.patches;
  if (!patches || typeof patches.list !== 'function' || !(patches.size > 0)) {
    return { patched: false, insn: null };
  }
  const target = BigInt(addr);
  const targetEnd = target + 4n;
  let overlapping = null;
  let covering = null;
  let coveringStart = null;
  for (const item of patches.list()) {
    if (!item?.after?.length) continue;
    const patchStart = patchVirtualAddress(item, regions);
    if (patchStart == null) continue;
    const patchEnd = patchStart + BigInt(item.after.length);
    if (patchEnd <= target || patchStart >= targetEnd) continue;
    overlapping = item;
    if (patchStart <= target && patchEnd >= targetEnd) {
      covering = item;
      coveringStart = patchStart;
      break;
    }
  }
  if (!overlapping) return { patched: false, insn: null };
  let four = null;
  if (covering && coveringStart != null) {
    const off = Number(target - coveringStart);
    four = covering.after.slice(off, off + 4);
  } else {
    four = await readMemory(target, 4);
  }
  if (four && four.length === 4) {
    const word = (four[0] | (four[1] << 8) | (four[2] << 16) | (four[3] << 24)) >>> 0;
    const decoded = decodeArm64PatchWord(word, target);
    if (decoded) return { patched: true, insn: decoded };
    if (typeof adapter?.disassemble === 'function') {
      try {
        const dis = await adapter.disassemble(four, target);
        const first = Array.isArray(dis) ? dis[0] : dis?.instructions?.[0] || dis;
        const mn = first?.mn || first?.mnemonic || '';
        if (mn) return { patched: true, insn: { mn, ops: first?.ops ?? first?.operands ?? '' } };
      } catch { /* fall through to fail closed */ }
    }
  }
  if (covering && coveringStart != null) {
    const fallback = patchedTextSlot(covering, coveringStart, target);
    if (fallback) return { patched: true, insn: fallback };
  }
  return { patched: true, insn: null };
}

/** app からエミュレータを作る（画面側でも使う）。 */
export function makeEmulator(app, options = {}) {
  // Legacy callers predate architecture metadata and were ARM64-only. Keep that
  // compatibility path, while explicit unknown/foreign architectures fail closed.
  const detectedArchitecture = app.store.get('architecture') || app.currentSlice?.()?.capability?.architecture;
  const architecture = String(detectedArchitecture || 'arm64').toLowerCase();
  const adapter = architectureAdapter(architecture);
  if (adapter.id !== 'arm64') throw new UnsupportedArchitectureError('emulate', architecture);
  const applyPatches = options?.applyPatches !== false;
  const allRegions = app.store.get('regions') || [];
  const regions = allRegions.filter((r) => r.exec && r.size > 0n);
  const regionAt = (addr) => regionContainingAddress(regions, addr);
  const toAddressBigInt = (value) => {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^(?:0[xX][0-9a-fA-F]+|0|[1-9]\d*)$/.test(trimmed)) return BigInt(trimmed);
    }
    return null;
  };
  const isUnmappedNullPage = (addr, len) => {
    if (!allRegions.length) return false;
    const start = toAddressBigInt(addr);
    if (start == null || start < 0n) return false;
    const size = BigInt(Math.max(1, Number(len) || 1));
    const end = start + size;
    if (end > 0x1000n) return false;
    return !allRegions.some((r) => {
      if (!r || r.vmAddr == null || r.size == null) return false;
      const rStart = toAddressBigInt(r.vmAddr);
      const rSize = toAddressBigInt(r.size);
      if (rStart == null || rSize == null) return true;
      return rSize > 0n && rStart < end && rStart + rSize > start;
    });
  };
  // REG-DEBUG-NULL-BASE (tests/ui/workbench-columns.browser.mjs): the unmapped
  // NULL page (0x0..0xfff) cannot be satisfied by worker-legacy vmToFile(); skip
  // that IPC so NULL-deref diagnostics do not stall behind worker auto-analysis.
  const readMemory = (addr, len) => {
    if (isUnmappedNullPage(addr, len)) return Promise.resolve(null);
    return app.backend.readAt(addr, len)
      .then((r) => {
        if (!r || !r.found || !r.bytes) return null;
        if (!applyPatches || !(app?.patches?.size > 0)) return r.bytes;
        return overlayStagedPatches(app.patches, allRegions, BigInt(addr), r.bytes);
      }).catch(() => null);
  };
  return new Emulator({
    image: emulatorImage(app, undefined, applyPatches
      ? (addr, bytes, mask) => overlayStagedPatches(app.patches, allRegions, addr, bytes, mask) : null),
    read: readMemory,
    fetch: async (addr) => {
      const r = regionAt(addr);
      if (!r) return null;
      if (applyPatches && app?.patches?.size > 0) {
        const result = await patchedInstructionAt(app, allRegions, BigInt(addr), readMemory, adapter);
        if (result.patched) return result.insn;
      }
      const row = adapter.rowForAddress(r, addr);
      if (row == null) return null;
      const chunk = Math.floor(row / 1024);
      const e = await app.backend.fetchChunk(r.id, chunk, true);
      const k = row - chunk * 1024;
      return { mn: e.mn ? e.mn[k] : '', ops: e.ops ? e.ops[k] : '' };
    },
    isExecutable: (addr) => !!regionAt(addr),
    // Sections the loader fills with zeros (__bss): the file holds no bytes for them.
    zeroFillAt: (addr) => allRegions.find((r) => r.zerofill && addr >= r.vmAddr
      && addr < r.vmAddr + (r.declaredSize > r.size ? r.declaredSize : r.size)) ?? null,
    symbolFor: (addr) => app.symbols.nameAt(addr),
    labelFor: (addr) => app.symbols.label(addr),
  });
}

/** 何を渡されても、1 行の文字列にする。 */
function format(v) {
  if (v == null) return String(v);
  if (typeof v === 'bigint') return '0x' + v.toString(16).toUpperCase();
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) {
    return Array.from(v.slice(0, 64)).map((b) => b.toString(16).padStart(2, '0')).join(' ') +
      (v.length > 64 ? ' …' : '');
  }
  if (Array.isArray(v)) return '[' + v.slice(0, 20).map(format).join(', ') + (v.length > 20 ? ', …' : '') + ']';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v, (k, val) => (typeof val === 'bigint' ? '0x' + val.toString(16).toUpperCase() : val), 1);
    } catch { return String(v); }
  }
  return String(v);
}

/**
 * スクリプトを走らせる。
 * @param {string} code
 * @param {object} app
 * @param {function} out 出力を受け取る
 */
export async function runScript(code, app, out, options = {}) {
  const { api, print } = createApi(app, out, options);
  return runInSandbox({ source: code, mode: 'script', api, out: (...args) => print(...args), signal:options.signal ?? null });
}

/* ── はじめての人のためのお手本 ─────────────────────────── */

export const SAMPLES = [
  {
    get title() { return pick('よく呼ばれている関数を 20 個', '20 most called functions'); },
    get why() { return pick('アプリの本筋は、たいてい「たくさん呼ばれている関数」の中にあります。', 'Find functions called frequently in the indexed code.'); },
    get code() { return `const rows = await hex.mostCalled(20, { preview: true, includeNames: true });
const lines = [];
for (const f of rows) {
  lines.push([hex.hex(f.addr), f.name || '${pick('(名前なし)', '(unnamed)')}', f.count + '${pick(' 回', ' calls')}'].join(' '));
}
if (!rows.complete) lines.push('${pick('部分結果', 'Partial results')} — ' + (rows.reason === 'code-prefix-128KiB'
  ? '${pick('コード領域の先頭 128 KiB のみ', 'First 128 KiB of the code region only')}' : rows.reason));
print(lines.join('\\n'));`; },
  },
  {
    get title() { return pick('名前で関数を探す', 'Search functions by name'); },
    get why() { return pick('知りたい言葉（login, damage, purchase…）で関数を絞り込みます。', 'Filter functions by a word such as login, damage, or purchase.'); },
    get code() { return `const word = 'init';
let n = 0;
const rows = await hex.functions();
for (const f of rows) {
  if (f.name && f.name.toLowerCase().includes(word)) { print(hex.hex(f.addr), f.name); if (++n >= 30) break; }
}
print('${pick('見つかった数:', 'Matches')}', n);
if (!rows.complete) print('${pick('索引の一部だけを検索しました。', 'Searched a partial list.')}');`; },
  },
  {
    get title() { return pick('逆コンパイル結果を見る', 'Decompile a function'); },
    get why() { return pick('アドレスを 1 つ決めて、C 風の書き方で読みます。', 'Read a function as C-like code.'); },
    code: `const f = (await hex.functions(1))[0];
print(hex.hex(f.addr), f.name || '');
print(await hex.decompile(f.addr));`,
  },
  {
    get title() { return pick('動かしてみる（引数を変えて）', 'Run a function with different arguments'); },
    get why() { return pick('同じ関数に違う値を渡して、戻り値がどう変わるかを見ます。', 'Compare return values for different inputs.'); },
    get code() { return `const addr = (await hex.functions(1))[0].addr;
for (const v of [0, 1, 100]) {
  const r = await hex.run(addr, [v], 5000);
  print('${pick('引数', 'Input')}', v, '${pick('→ 戻り値', '→ Return value')}', r.x0, '(' + r.steps + '${pick(' 命令)', ' instructions)')}');
}`; },
  },
  {
    get title() { return pick('文字列を使っている関数を数える', 'Count references to strings'); },
    get why() { return pick('「どの画面の文字がどこで使われているか」をたどります。', 'Find where the code uses each string.'); },
    get code() { return `await hex.loadStrings();
const hits = await hex.findStrings('error', 10);
for (const s of hits) {
  const refs = await hex.xrefsTo(s.addr, 20);
  print(JSON.stringify(s.text).slice(0, 40), '${pick('→ 参照', '→ References')}', refs.length, '${pick('件', '')}');
}`; },
  },
  {
    get title() { return pick('タイマーを待って出力する', 'Wait for a timer and print'); },
    get why() { return pick('待ち時間も実行時間に含まれます。キャンセルすれば以降の出力はありません。', 'Waiting counts toward the run timeout. Cancelling stops further output.'); },
    code: `print('start');
await new Promise(resolve => setTimeout(resolve, 100));
print('done');`,
  },
];
