/*
 * 解析ツール一式の画面。
 *
 * IDA や Ghidra にある道具を、初心者にも分かる言葉で並べたところです。
 * どれも「何のための道具か」を最初に 1 行で説明してから中身を出します。
 *
 *   逆コンパイル    … アセンブリを C 風に読み直す
 *   制御フロー図    … 分かれ道と合流を絵にする
 *   呼び出し図      … 誰が誰を呼ぶかを絵にする
 *   型と変数        … 引数・戻り値・ローカル変数の見当をつける
 *   構造体          … オブジェクトの中身の並びを組み立てる
 *   C++ クラス      … vtable と RTTI からクラスを取り出す
 *   名前とメモ      … 自分で名前を付けて覚えておく
 *   外部API  … インポート・エクスポート・ライブラリ
 *   グローバル変数  … どこからでも触れる置き場
 *   パッチ          … 命令を書き換えて試す
 *   デバッガ    … 1 命令ずつ動かす（エミュレータ）
 *   スクリプト      … 同じ作業をまとめて自動化する
 *   プラグイン      … 自分で機能を足す
 *   Unity           … global-metadata.dat から C# の名前を戻す
 */

import {
  Sheet, el, button, list, groupRow, kvRow, tapRow, para, heading, noteBox,
  codeBlock, block, disclosure, toast, alertDialog, copyText, menu, userError,
} from './ui.js';
import { cleanName, cleanComment, MAX_NAME_LENGTH, MAX_COMMENT_LENGTH } from './names.js';
import { addrHex } from './format.js';
import { arm64DisplayOptions, decompile, decompiledText } from './decompile.js';
import { decompileOffThread } from './platform/decompile-rpc.js';
import { engineRequired } from './core/hex-engine-bridge.js';
import { formatCleanViewLines } from './decompiler/clean-view.js';
import { explainDecompiledLine } from './decompiler/line-notes.js';
import { idaStyleLines } from './decompiler/ida-style.js';
import { loadDisplayDataForApp, nameDataSlots, globalSlotLabels } from './decompiler/data-slots.js';
import { indexDecompilerInstructions, formatDecompilerSource, fullDecompilerSourceText, hasSingleDecompilerInstruction, primaryDecompilerAddress } from './decompiler/provenance.js';
import { showDecompilerProvenanceSheet } from './ui/decompiler-provenance-sheet.js';
import { cfgGraph, callGraph, renderGraph, graphLegend } from './graphview.js';
import { inferFunctionTypes, recoverStruct, TypeStore, structToC, BASIC_TYPES, typeJa } from './types.js';
import { demangleSymbol } from './analysis/types/core/symbol-demangler.js';
import { prettyName, readableName, shortName, isMangled, cxxAbiFunctionIdentity, findCxxClasses, readVtable, rttiPointerContextForSlice } from './rtti.js';
import { splitCppClassPath } from './analysis/cxx/stripped-rtti-resolver.js';
import { collectInvestigationRtti } from './analysis/investigation-rtti.js';
import { importInventory, importsByFramework, exportList, findGlobals } from './linkage.js';
import { assemble, parseHexBytes, isHexBytes, hexOf, validatePatchRange, validateMultiInstructionPatchRange, instructionPatchArchitectureSupported } from './patch.js';
import { ARM64_PATCH_MNEMONICS, arm64SyntaxHelp } from './patch-arm64-asm.js';
import { serializePatchFile, parsePatchFile, formatPatchList } from './patch-files.js';
import { patchQuickActions, buildPatchInput, editorSeedText, planPatchPreview, looksLikeHexInput } from './ui/patch-studio-model.js';
import { runScript, SAMPLES, makeEmulator } from './script.js';
import { examplePluginSource, isLegacyBundledExample, isPreviousBundledExample, isPrefixBundledExample, MAX_PLUGIN_SOURCE_BYTES } from './plugins.js';
import { layoutButton } from './ui/panels/engine-layouts.js';
import { parseMetadataAuto, looksLikeUnity, bindMethodAddresses, MAX_IL2CPP_METADATA_BYTES } from './il2cpp.js';
import { parseMetadataFileInWorker } from './il2cpp-runtime.js';
import { brief } from './arm64.js';
import { pick, lang, t } from './i18n.js';
import { plainTextInput } from './ui/primitives.js';
import { EMPTY_INDEX } from './symbols.js';
import { recordFallback } from './core/wasm-telemetry.js';
import { patchHazards, loadPatchContext, editedFunction, startsFunction } from './ui/patch-hazards.js';
import { patchStart } from './ui/value-producer.js';

function captureAppEpoch(app) {
  return { epoch: app?.backend?.gen, sliceIndex: app?.store?.get?.('sliceIndex') };
}
function isAppEpochCurrent(app, snap, sheet = null) {
  if (sheet && sheet.root && sheet.root.isConnected === false) return false;
  if (snap.epoch !== app?.backend?.gen) return false;
  if (snap.sliceIndex !== app?.store?.get?.('sliceIndex')) return false;
  return true;
}
function closeChildSheet(child) {
  if (!child) return;
  const parent = child.parent;
  if (parent) {
    child.back();
    parent.destroyForward();
  } else {
    child.close();
  }
}

/* ── 小道具 ─────────────────────────────────────────────── */

function input(placeholder, value) {
  const n = el('input');
  n.type = 'text';
  plainTextInput(n);
  if (placeholder) n.placeholder = placeholder;
  if (value != null) n.value = value;
  return n;
}

function field(node, label, onGo) {
  const f = el('div', 'field');
  if (node) f.append(node);
  if (label) f.append(button(label, 'chip strong', onGo));
  return f;
}

function textArea(value, rows) {
  const n = el('textarea', 'code-input');
  n.rows = rows || 8;
  n.spellcheck = false;
  n.autocapitalize = 'off';
  if (value) n.value = value;
  return n;
}

/** いま見ている関数の先頭アドレス。分からなければ null。 */
export function currentFunctionAddr(app) {
  const sym = app.symbols;
  const row = app.viewer ? app.viewer.selectedRow : -1;
  const region = app.store.get('currentRegion');
  if (region && row >= 0) {
    const addr = app.viewer?.rowAddress ? app.viewer.rowAddress(row) : null;
    if (addr == null) return null;
    const fn = sym && sym.functionCount ? sym.functionAt(addr) : null;
    if (fn) return fn.start;
    return addr;
  }
  if (app.semantic && app.semantic.result) return app.semantic.result.startAddr;
  const list2 = sym && sym.functionCount ? sym.functionList(app.codeRegion(), 1) : [];
  return list2.length ? list2[0].addr : null;
}

function fnName(app, addr) {
  if (addr == null) return '—';
  const n = app.symbols ? (app.symbols.nameAt(addr) || app.symbols.label(addr)) : null;
  return n ? prettyName(n) : 'sub_' + addr.toString(16).toUpperCase();
}

function needFunction(app) {
  const addr = currentFunctionAddr(app);
  if (addr == null) {
    toast(pick('先に関数を選択してください（「関数」一覧から選ぶか、命令をタップします）。', 'Select a function first (from Functions or by tapping an instruction).'));
    return null;
  }
  return addr;
}

/** 関数を解析して model を得る。 */
export async function modelOf(app, addr) {
  const snap = captureAppEpoch(app);
  const region = app.store.get('currentRegion');
  if (!region) return null;
  const owner = app.executableRegionFor?.(addr) ?? app.regionForAddress?.(addr) ?? null;
  if (owner?.exec && owner !== region) app.selectRegion(owner, { silent:true });
  const fn = app.symbols?.functionAt?.(addr);
  if (!fn && owner?.exec && app.backend?.guessFunctions) {
    const res = await (engineRequired(app)
      ? app.backend.guessFunctions(owner.id, undefined, null, { autoWasm:true })
      : app.backend.guessFunctions(owner.id));
    if (!isAppEpochCurrent(app, snap)) return null;
    if (res?.starts?.length && app.symbols?.addFunctions) {
      app.symbols.addFunctions(res.starts);
    }
  }
  const result = await app.analyzeFunctionAt(addr);
  if (!isAppEpochCurrent(app, snap)) return null;
  return result;
}

function rowMapper(app) {
  const region = app.store.get('currentRegion');
  return {
    rowOfAddress: (a) => (a == null || !region || !app.viewer?.rowOfAddress ? null : app.viewer.rowOfAddress(a)),
    addrOfRow: (row) => (region && app.viewer?.rowAddress ? app.viewer.rowAddress(row) : null),
  };
}


export function parseDebuggerArgument(value) {
  const raw = String(value ?? '').trim();
  if (!raw || !/^-?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(raw)) {
    return { ok: false, value: null, error: pick('10 進整数または 0x 付きの 16 進整数を入力してください。', 'Enter a decimal integer or a 0x-prefixed hex integer.') };
  }
  try {
    if (/^-0[xX]/.test(raw)) return { ok: true, value: -BigInt(raw.slice(1)), error: null };
    return { ok: true, value: BigInt(raw), error: null };
  } catch { return { ok: false, value: null, error: pick('整数として読み取れません。', 'Could not parse as an integer.') }; }
}

/** Zeroed space for one missing pointer. A game object is easily larger than
 * a page, so 4 KiB made the next field fail outside the buffer. */
const DUMMY_BYTES = 0x10000;
/** C++ thunks and Swift metadata read in front of the pointer they are given. */
const DUMMY_BEFORE = 0x4000;
const ZERO_PAGE = 0x4000n;

/**
 * What a zeroed buffer can do about the current stop.
 *
 * REG-DEBUG-DUMMY-SOURCE (tests/debugger-dummy-source.test.mjs). Failing input:
 * `ldr x8,[x0]` then `ldr x9,[x8,#0x18]` with a buffer in x0: x8 is NULL from
 * that buffer, so the button was disabled although this is the usual second
 * stop of a method. The same held for `add x8,x0,#0x1,lsl #12` and for a call
 * out of the file that returned 0. Expected: the button supplies the pointer
 * where it was missing. A zero that the function itself wrote, an address made
 * of two registers and an unknown source are not offered a buffer.
 *
 * @returns {{kind:'argument', index:number}|{kind:'load', slot:bigint}|{kind:'external', at:bigint, label:string}
 *   |{kind:'zerofill', start:bigint, end:bigint, name:string}|{kind:'none', reason:string, source:any}|null} null when this is no such stop
 */
export function dummyTarget(emu, supplied = null) {
  const access = emu?.faultDetails?.accessStart;
  if (emu?.faultCode !== 'unmapped-memory' || access == null) return null;
  const base = emu.faultBase;
  const source = base?.source;
  const none = (reason) => ({ kind:'none', reason, source });
  if (!source) {
    const zero = emu.io?.zeroFillAt?.(access);
    if (!zero) return none('unknown');
    const size = zero.declaredSize > zero.size ? zero.declaredSize : zero.size;
    const page = access / ZERO_PAGE * ZERO_PAGE;
    const last = zero.vmAddr + size;
    return { kind:'zerofill', start:page > zero.vmAddr ? page : zero.vmAddr, end:page + ZERO_PAGE < last ? page + ZERO_PAGE : last,
      name:zero.section || zero.name || '__bss' };
  }
  const distance = BigInt.asIntN(64, access);
  if (distance < -BigInt(DUMMY_BEFORE) || distance >= BigInt(DUMMY_BYTES)) return none('too-far');
  if (source.kind === 'argument') return { kind:'argument', index:source.index };
  if (source.kind === 'load') return supplied?.pointers?.has(source.slot) ? none('overwritten') : { kind:'load', slot:source.slot };
  if (source.kind === 'external') return { kind:'external', at:source.at, label:source.label };
  return none(source.kind === 'stored' ? 'stored' : 'unknown');
}

const dummyLabel = (target) => (target.kind === 'argument'
  ? pick('ダミー領域を引数にセット', 'Set dummy buffer as arg') + ` (x${target.index})`
  : target.kind === 'zerofill' ? pick('この区画を 0 で埋めて使う', 'Fill this section with zeros')
  : target.kind === 'load' ? pick('読み出し元にダミー領域をセット', 'Put dummy buffer where it was read')
    : pick('戻り値にダミー領域をセット', 'Return a dummy buffer'));

/** Why the run stopped here, in terms of the missing pointer, and what to do next. */
function dummyAdvice(emu, target) {
  const reg = emu.faultBase?.register;
  const hex = (value) => '0x' + value.toString(16);
  if (target?.kind === 'argument' && target.index > 7) {
    return pick(`${reg} の元になった x${target.index} は、呼び出し元が値を入れておくレジスタで、0 のままです${target.index === 20 ? '（Swift では self）' : ''}。「ダミー領域を引数にセット」で x${target.index} に仮の領域を割り当ててから、再実行できます。`,
      `x${target.index}, which ${reg} came from, is filled in by the caller${target.index === 20 ? ' (self in Swift)' : ''} and is still 0. Use “Set dummy buffer as arg” for x${target.index}, then rerun.`);
  }
  if (target?.kind === 'zerofill') {
    return pick(`ここは ${target.name} です。起動時に 0 で始まる区画で、ファイルに中身がありません。「この区画を 0 で埋めて使う」を押すと、起動直後と同じ状態で再実行できます。`,
      `This is ${target.name}, a section that starts as zeros and has no bytes in the file. Use “Fill this section with zeros” to rerun with the state right after launch.`);
  }
  if (target?.kind === 'argument') {
    return pick(`引数 x${target.index} が 0 です。「ダミー領域を引数にセット」で x${target.index} に仮の領域を割り当ててから、再実行できます。`,
      `Argument x${target.index} is zero. Use “Set dummy buffer as arg” for x${target.index}, then rerun.`);
  }
  if (target?.kind === 'load') {
    return pick(`${reg} は ${hex(target.slot)} から読んだポインタで、そこが 0 です。引数の値ではありません。「読み出し元にダミー領域をセット」で仮の領域を割り当ててから、再実行できます。`,
      `${reg} is a pointer read from ${hex(target.slot)}, which holds 0. It is not an argument. Use “Put dummy buffer where it was read”, then rerun.`);
  }
  if (target?.kind === 'external') {
    return pick(`${reg} は外部関数 ${target.label} の戻り値 0 です。引数の値ではありません。「戻り値にダミー領域をセット」で仮の領域を返すようにしてから、再実行できます。`,
      `${reg} is the 0 returned by the external function ${target.label}. It is not an argument. Use “Return a dummy buffer”, then rerun.`);
  }
  const source = target?.source;
  if (target?.reason === 'stored') {
    return pick(`${reg} は、この関数が ${hex(source.at)} で書き込んだ 0 です。ダミー領域では直りません。${hex(source.at)} にブレークポイントを置き、0 になる理由を確認してください。`,
      `${reg} is a 0 this function wrote at ${hex(source.at)}. A dummy buffer cannot help. Set a breakpoint at ${hex(source.at)} to see why it is 0.`);
  }
  if (target?.reason === 'overwritten') {
    return pick(`${hex(source.slot)} には仮の領域を置きましたが、実行中に 0 へ戻されました。ダミー領域では直りません。「直近の命令」で、そこへ書き込む命令を確認してください。`,
      `A dummy buffer was placed at ${hex(source.slot)}, but the run set it back to 0. A dummy buffer cannot help. Check the recent instructions for the one that writes there.`);
  }
  if (target?.reason === 'too-far') {
    return pick(`${source.kind === 'argument' ? `引数 x${source.index}` : reg} が 0 ですが、先頭から離れすぎていて、仮の領域（64 KiB）に収まりません。正しいアドレスを引数に入力してください。`,
      `${source.kind === 'argument' ? `Argument x${source.index}` : reg} is zero, but the access is past the end of a dummy buffer (64 KiB). Enter the real address as an argument.`);
  }
  return pick('引数との対応は確認できません。通った命令とメモで、ポインタの読み出し元や外部関数の戻り値を確認してください。引数が原因と分かったときだけ、その欄を選んで仮の領域をセットできます。',
    'No input argument could be identified. Check the trace and notes for a loaded pointer or external return value. Only if an argument turns out to be the cause, select its field to set a dummy buffer.');
}

export function explainEmulatorFault(code, message, emu = null, supplied = null) {
  const c = String(code || '').toLowerCase();
  const msg = String(message || '');
  const low = msg.toLowerCase();
  if (c === 'program-return' || msg.includes('最初の呼び出し元まで戻ってきました')) {
    return pick('関数が正常に終了して戻ってきました。', 'The function returned normally.');
  }
  if (c === 'max-steps' || c === 'step-limit' || c === 'invalid-step-budget' || msg.includes('命令ぶん進んだので、いったん止めました')) {
    return pick(
      '実行命令数の上限に達したため停止しました（無限ループ、または処理が長すぎる可能性があります）。\nヒント: 下の「通った道」で同じ場所を繰り返していないか確認し、分岐命令にパッチを当てて試してみてください。',
      'Stopped after reaching the instruction step limit (possible infinite loop or long execution).\nHint: Check the trace below for repeating addresses, or patch a branch instruction to test.',
    );
  }
  if (c === 'unresolved-fixup') {
    return pick(`外部参照などのポインタを解決できず停止しました（${msg}）。引数の変更ではこのポインタを補えません。\n次の手順: この命令の手前にブレークポイントを置いて途中の値を確認するか、この命令をパッチで nop に置き換えてください。`,
      `Stopped at an unresolved image pointer (${msg}). Changing an argument cannot supply the missing pointer.\nNext: set a breakpoint before this instruction to inspect the values, or patch it to nop.`);
  }
  if (c === 'unmapped-memory' || c === 'memory-read-failed'
      || low.includes('no backing memory') || low.includes('outside backed memory')
      || low.includes('outside synthetic mapping') || low.includes('backing memory is unavailable')
      || low.includes('write offset is outside page')) {
    const addrMatch = /0x([0-9a-f]+)/i.exec(msg);
    const faultAddr = emu?.faultDetails?.accessStart ?? (addrMatch ? BigInt('0x' + addrMatch[1]) : null);
    if (emu && faultAddr != null) {
      // REG-DEBUG-NULL-BASE (tests/patch-emulate-ux.test.mjs): a NULL
      // loaded from a dummy buffer is not the original argument.
      const base = emu.faultBase;
      const where = '0x' + emu.pc.toString(16) + (base ? ` (${base.register} = 0x${base.value.toString(16)})` : '');
      const address = (base?.value === 0n && faultAddr < 0x1000n ? 'NULL + ' : '') + '0x' + faultAddr.toString(16);
      const write = emu.faultDetails?.access === 'write';
      const reason = pick(`${where} で ${address} への${write ? '書き込み' : '読み取り'}に失敗しました。`,
        `${where} could not ${write ? 'write to' : 'read from'} ${address}.`);
      return reason + '\n' + dummyAdvice(emu, dummyTarget(emu, supplied));
    }
    if (faultAddr != null && faultAddr < 0x1000n) {
      return pick(
        `NULL（0）付近のアドレス（0x${faultAddr.toString(16)}）を読み書きしようとして停止しました。引数との対応は不明です。\nポインタ引数が原因と確認できた場合に限り、その欄を選んで「ダミー領域を引数にセット」を使えます。`,
        `Stopped on a memory access near NULL (0x${faultAddr.toString(16)}). The source is unknown.\nIf you can trace it to a pointer argument, select that field and use "Set dummy buffer as arg".`,
      );
    }
    return pick(
      `割り当てられていないメモリ領域${faultAddr != null ? `（0x${faultAddr.toString(16)}）` : ''}への読み書きが起きたため停止しました。\nヒント: 通った命令とメモで、アドレスの取得元を確認してください。`,
      `Stopped on an access to unmapped memory${faultAddr != null ? ` (0x${faultAddr.toString(16)})` : ''}.\nHint: Use the trace and notes to check where the address came from.`,
    );
  }
  if (c === 'unsupported-instruction' || c === 'pointer-authentication-unsupported'
      || c === 'unsupported-operand' || c === 'unsupported-shift'
      || c === 'unsupported-arrangement' || c === 'invalid-fmov-form'
      || msg.includes('まだ実行できません') || low.includes('not modelled') || low.includes('unsupported')) {
    return pick(
      `このエミュレータがまだ対応していない命令に到達したため停止しました（${msg || c}）。\nヒント: 該当命令をパッチで nop に置き換えるか、直前にブレークポイントを置いて途中までの値を確認してみてください。`,
      `Stopped on an instruction not yet supported by this emulator (${msg || c}).\nHint: Patch that instruction to nop, or set a breakpoint right before it to inspect intermediate values.`,
    );
  }
  if (c === 'instruction-fetch-failed' || c === 'unmapped-tail-branch' || c === 'unknown-executable'
      || msg.includes('の命令が読めませんでした') || msg.includes('間接分岐先')) {
    return pick(
      `実行できないアドレスへジャンプしたため停止しました（${msg || c}）。\nヒント: 分岐先や関数ポインタ（引数やメモリ上の値）が正しく設定されているか確認してください。`,
      `Stopped after jumping to a non-executable address (${msg || c}).\nHint: Verify the branch target or function pointer values in registers and memory.`,
    );
  }
  if (c === 'heap-exhausted' || c === 'allocation-overflow') {
    return pick(
      'エミュレータ内の仮想ヒープ容量を超えたため停止しました。\nヒント: 引数に渡しているサイズ値が大きすぎないか確認してください。',
      'Stopped because the emulator virtual heap was exhausted.\nHint: Check whether a size argument is unusually large.',
    );
  }
  return msg || pick('ブレークポイントで止まりました。', 'Stopped at a breakpoint.');
}

/* ══════════════════════════════════════════════════════════
   入口: 道具箱
   ══════════════════════════════════════════════════════════ */

/*
 * 解析の入口は、ここ 1 つ。
 *
 * 以前は「自動解析」「解析ツール」「機能」がツールバーに別々に並んでいて、
 * どれが何をする物なのか、どれが当てにならない物なのかが分からなくなっていた。
 * ここでは
 *   1. まず何をすればいいか   （自動解析 → 目的から探す）
 *   2. いま見ている関数を調べる
 *   3. ファイル全体を調べる
 *   4. 書き換える・自動化する
 * の順に置き、1 行ごとに「事実 / 推定 / 参考」の札を付ける。
 * 札の意味は「この結果はどこまで信用できるか」に 1 枚でまとめてある。
 */

/* この道具は、バイナリを読んだだけか、そこから推し量ったものか。 */
const FACT = 'fact';
const INFER = 'infer';
const HINT = 'hint';

const levelWord = (level) => (
  level === FACT ? pick('事実', 'Fact')
    : level === INFER ? pick('推定', 'Inferred')
      : pick('参考', 'Hint')
);
const LEVEL_CLASS = { fact: 'tag-fact', infer: 'tag-infer', hint: 'tag-hint' };

export function showTools(app) {
  const sheet = new Sheet(pick('解析', 'Analysis Tools'));
  const addr = currentFunctionAddr(app);

  if (addr != null) {
    const b = block(pick('表示中の関数', 'Current function'));
    b.append(el('div', 'bigval mono', fnName(app, addr)));
    b.append(el('div', 'hint', addrHex(addr)));
    sheet.body.append(b);
  }

  /** 1 行。level は「その結果をどこまで信じていいか」。 */
  const rowIn = (ul) => (level, label, sub, fn) => ul.append(tapRow(label, {
    sub,
    tag: levelWord(level),
    tagClass: LEVEL_CLASS[level],
    right: '›',
    onTap: () => { sheet.close(); fn(); },
  }));

  /* ── 1. まず何をすればいいか ── */
  const first = list();
  first.append(groupRow(pick('基本解析', 'Start here')));
  const item0 = rowIn(first);
  item0(INFER, pick('自動解析（一括解析）', 'Automatic analysis'),
    pick('ファイル全体の解析を自動で実行し、判明した事項と未確認の事項をまとめて表示します。',
      'Scan the whole binary automatically and summarise what was proved and what remained unknown.'),
    () => app.openOverview());
  item0(INFER, pick('目的から検索（HP・所持金・攻撃力など）', 'Investigate by goal (HP, currency, attack…)'),
    pick('調査対象を選ぶかキーワードを入力すると、名前・参照元（Xref）・命令の 3 方向から候補を絞り込みます。',
      'Pick a goal or describe what you are looking for. Narrows candidates by names, xrefs, and instructions.'),
    () => app.openInvestigate());
  item0(HINT, pick('機能一覧（文字列による分類）', 'Browse by feature words'),
    pick('バイナリ内の文字列を機能ごとに分類した一覧です。解析の手がかりとして利用できます。',
      'Strings grouped by feature. Treat these as starting clues rather than final proof.'),
    () => app.openFeatures());
  sheet.body.append(first);

  /* ── 2. いま見ている関数 ── */
  const perFunction = list();
  perFunction.append(groupRow(pick('現在の関数を解析', 'Inspect current function')));
  const item = rowIn(perFunction);
  const withFn = (fn) => () => { const a = needFunction(app); if (a != null) fn(a); };

  item(INFER, pick('逆コンパイル（疑似C）', 'Decompile (pseudo-C)'),
    pick('アセンブリを if / while / 代入などの疑似C 形式に変換します。推定を含むため、元のソースコードと完全には一致しません。',
      'Rewrite assembly into readable if / while / assignment form. This is a translation, not original source.'),
    withFn((a) => showDecompiler(app, a)));
  item(FACT, pick('CFG（処理の流れ図）', 'Control-flow graph (CFG)'),
    pick('基本ブロックと分岐・ループの構造を図示します。',
      'Visualise branches and basic blocks directly from the instruction stream.'),
    withFn((a) => showCfg(app, a)));
  item(FACT, pick('コールグラフ（呼び出し関係図）', 'Call graph'),
    pick('この関数の呼び出し元（Caller）と呼び出し先（Callee）を階層的に表示します。',
      'Show callers above and callees below this function.'),
    withFn((a) => showCallGraphPanel(app, a)));
  item(INFER, pick('引数・戻り値・変数の型', 'Types & variables'),
    pick('命令上の使用パターンから型を推定します（例: 4 バイト単位での比較など）。',
      'Inferred from how registers and stack slots are used.'),
    withFn((a) => showTypes(app, a)));
  item(INFER, pick('構造体を推定', 'Recover struct layout'),
    pick('[x0, #0x20] のようなオフセット参照から構造体のレイアウトを推定します。未使用の領域は空きのまま表示します。',
      'Reconstruct object fields from offset accesses such as [x0, #0x20]. Unaccessed gaps stay unknown.'),
    withFn((a) => showStructRecover(app, a)));
  item(FACT, pick('デバッガ（ステップ実行）', 'Emulate / Debugger (step by step)'),
    pick('ブラウザ上で命令をエミュレートし、レジスタとメモリの変化を追跡します。実機は不要です。',
      'Step through instructions in the browser emulator to inspect registers and memory.'),
    withFn((a) => showDebugger(app, a)));
  item(FACT, pick('リネーム・メモ', 'Rename / Add note'),
    pick('関数やデータに分かりやすい名前とメモを付けられます。',
      'Label symbols and attach notes as you analyse.'),
    withFn((a) => showRename(app, a)));
  sheet.body.append(perFunction);

  /* ── 3. ファイル全体 ── */
  const whole = list();
  whole.append(groupRow(pick('バイナリ全体を解析', 'Inspect whole binary')));
  const item2 = rowIn(whole);
  item2(FACT, pick('外部API（インポート / ライブラリ）', 'External linkage (imports / libraries)'),
    pick('インポート関数、公開シンボル、依存ライブラリを一覧表示します。',
      'Read linker tables directly to see imported APIs and linked libraries.'),
    () => showLinkage(app));
  item2(FACT, pick('グローバル変数', 'Global variables'),
    pick('複数の関数から参照される共有データ領域です（所持金や状態フラグなど）。',
      'Shared static storage referenced across functions.'), () => showGlobals(app));
  item2(FACT, pick('C++ のクラス（RTTI / vtable）', 'C++ classes (RTTI / vtable)'),
    pick('バイナリ内の型情報（RTTI / vtable）から、クラス名と仮想関数テーブルを抽出します。',
      'Extract class names and virtual method tables from binary RTTI.'), () => showCxxClasses(app));
  item2(FACT, pick('Unity（IL2CPP）の名前を戻す', 'Restore Unity (IL2CPP) names'),
    pick('global-metadata.dat を読み込むと、C# のクラス名とメソッド名を復元できます。',
      'Load global-metadata.dat to recover C# class and method names.'), () => showIl2cpp(app));
  sheet.body.append(whole);

  /* ── 4. 書き換える・ためる・自動化する ── */
  const work = list();
  work.append(groupRow(pick('編集・自動化', 'Patch & automate')));
  const item3 = rowIn(work);
  item3(FACT, pick('パッチ（命令編集）', 'Patches (edit instructions)'),
    pick('命令を書き換えて、結果を新しいファイルとして保存します。',
      'Modify instructions and export a patched binary.'), () => showPatches(app));
  item3(FACT, pick('保存した名前とメモ', 'Saved names & notes'),
    pick('保存した名前・メモの一覧表示、書き出し、読み込みを行います。',
      'View, export, and import your annotations.'), () => showNotes(app));
  item3(FACT, pick('定義済み構造体', 'Custom structs'),
    pick('定義した型・構造体の一覧表示と C ヘッダ（.h）への書き出しを行います。',
      'List your struct definitions and export C headers.'), () => showStructs(app));
  item3(FACT, pick('スクリプト（自動化）', 'Scripting (automation)'),
    pick('反復作業を JavaScript で自動化します（IDAPython 相当の機能です）。',
      'Automate repetitive analysis tasks with JavaScript.'), () => showScript(app));
  item3(FACT, pick('プラグイン', 'Plugins'), pick('JavaScript 製のプラグインを読み込んで機能を追加します。', 'Load and run custom extensions.'), () => showPlugins(app));
  sheet.body.append(work);

  /* ── 5. 札の意味 ── */
  const about = list();
  about.append(groupRow(pick('確度ラベルの意味', 'Confidence labels')));
  about.append(tapRow(pick('解析結果の確度について', 'How much can I trust these results?'), {
    sub: pick('「事実」「推定」「参考」の区分と、機能ごとの精度目安を確認できます。',
      'Differences between Fact, Inferred, and Hint, plus measured accuracy per tool.'),
    right: '›',
    onTap: () => { sheet.close(); app.openAccuracyNotes(); },
  }));
  sheet.body.append(about);
}

/* ══════════════════════════════════════════════════════════
   逆コンパイル

   アセンブリを C 風に読み直した結果を出す面。

   ここは「読む」ための面なので、画面の広さを全部使う。
   以前は狭いシートの中に、1 命令 1 行の訳と、行ごとに同じ注釈が
   並んでいて、200 行の関数が 600 行になっていた。
   ══════════════════════════════════════════════════════════ */

export async function showDecompiler(app, addr) {
  const snap = captureAppEpoch(app);
  const sheet = new Sheet(pick('逆コンパイル', 'Decompile'), { size: 'full' });
  const status = el('div', 'hint', pick('解析しています…', 'Analysing…'));
  sheet.body.append(status);

  const res = await modelOf(app, addr);
  if (!isAppEpochCurrent(app, snap, sheet)) return;
  if (!res || !res.model) {
    status.textContent = pick('この場所は関数として解析できませんでした。', 'Could not analyse this location as a function.');
    return;
  }
  const map = rowMapper(app);
  let cleanView = true;
  let showAsm = false;
  /* 行ごとの訳（Clean View を切ったとき）は、説明が付いていないと読みにくい。
     自分で押すまでは「行ごと → 説明あり / Clean View → 説明なし」に合わせる。 */
  let showNotes = false;
  let notesTouched = false;
  let showPrelude = false;
  if (app?.store?.get?.('symbolsReady') === false && app?.analysisBaseSymbolsReady) {
    try { await app.analysisBaseSymbolsReady; } catch { recordFallback('tools-base:catch_L413'); /* non-fatal */ }
    if (!isAppEpochCurrent(app, snap, sheet)) return;
  }
  try { await app.ensureObjc?.(); } catch { recordFallback('tools-base:catch_L416'); /* ObjC metadata is optional */ }
  if (!isAppEpochCurrent(app, snap, sheet)) return;

  /* 呼び先の引数の数や文字列を読むため、検索の経路と同じバイナリ情報を渡す。 */
  let imageOptions = {};
  try {
    const { imageDecompilerOptionsForApp } = await import('./analysis/query/app-adapter.js');
    imageOptions = await imageDecompilerOptionsForApp(app, res.model);
  } catch { imageOptions = {}; }
  if (!isAppEpochCurrent(app, snap, sheet)) return;

  let out;
  try {
    out = await decompileOffThread(res.model, {
    ...imageOptions,
    ...(engineRequired(app) ? { engineOnly: true } : {}),
    ...arm64DisplayOptions(app, res.model),
    globalDataDisplay: true,
    originalNameAt: a => app.symbols.originalExact?.(a)?.name,
    name: app.symbols.nameAt(addr),
    addr,
    rowOfAddress: map.rowOfAddress,
    addrOfRow: map.addrOfRow,
    symbolFor: (a) => {
      const n = app.symbols.nameAt(a);
      return n ? n : null;
    },
    fieldFor: (baseReg, offset) => fieldNameFor(app, addr, baseReg, offset),
    objcModel: app.objcModel || null,
    objcRuntimeIndex: app.objcRuntime || null,
    notes: app.notes,
  });
  } catch (error) {
    if (error?.code !== 'AUTO_WASM_REQUIRED') throw error;
    // REG-ARM64-ENGINE-ONLY: no JavaScript stand-in for a rejected function.
    if (isAppEpochCurrent(app, snap, sheet)) status.textContent = error.message;
    return;
  }

  /* 文字列の場所を、ファイルの中の本物の文字列に置き換えて見せるため、必要な分だけ読む。 */
  const { stringAt, slots: dataSlots } = await loadDisplayDataForApp(app, out.lines);
  if (!isAppEpochCurrent(app, snap, sheet)) return;

  status.remove();
  sheet.body.classList.add('nogrow');

  /* 見出し。関数の名前と形は、下までスクロールしても見えるように貼り付ける。 */
  const head = el('div', 'code-head');
  // The WASM result carries its signature in the typed line stream (#10172).
  const signature = out.signature || out.lines.find(line => line.kind === 'sig')?.text;
  if (signature) head.append(el('div', 'code-sig mono', signature));
  const meta = el('div', 'code-meta');
  meta.append(el('span', null, addrHex(addr)));
  meta.append(el('span', null, t('pseudo.classicCounts', {
    instructions: res.instructions, lines: out.lines.filter((l) => l.kind === 'stmt' || l.kind === 'ctrl').length,
  })));
  if (out.ctx && out.ctx.carry) {
    meta.append(el('span', 'code-carry',
      t('pseudo.classicCarry', { reg: out.ctx.carry.reg, steps: out.ctx.carry.steps })));
  }
  head.append(meta);

  /* 表示の切り替え。押せる状態が見て分かるように、入れたものは色を付ける。 */
  const chips = el('div', 'chips code-chips');
  const cleanChip = button('Clean View', 'chip on', () => {
    cleanView = !cleanView;
    cleanChip.classList.toggle('on', cleanView);
    if (!notesTouched) {
      showNotes = !cleanView;
      noteChip.classList.toggle('on', showNotes);
    }
    render();
  });
  cleanChip.title = pick('IDA に近い読みやすい形 ⇄ 命令に 1 行ずつ対応する形', 'Switch between a readable view and one line per instruction');
  const asmChip = button(pick('アセンブリを併記', 'Show assembly'), 'chip', () => {
    showAsm = !showAsm;
    asmChip.classList.toggle('on', showAsm);
    render();
  });
  const noteChip = button(pick('日本語の注釈', 'Show annotations'), 'chip', () => {
    showNotes = !showNotes;
    notesTouched = true;
    noteChip.classList.toggle('on', showNotes);
    render();
  });
  chips.append(cleanChip, asmChip, noteChip);
  chips.append(button(t('btn.copy'), 'chip', () => copyText(decompiledText(out), pick('逆コンパイル結果', 'Pseudocode'))));
  chips.append(button(pick('命令との双方向対応', 'Map lines to instructions'), 'chip', () => showDecompilerProvenanceSheet(app, addr)));
  chips.append(button(pick('図で見る', 'View graph'), 'chip', () => { sheet.close(); showCfg(app, addr); }));
  head.append(chips);
  sheet.body.append(head);
  sheet.body.append(para(
    pick('これは命令から組み立てた読みやすい訳であり、元のソースコードではありません。', 'This pseudocode is reconstructed from the instructions. It is not the original source code.'),
    'sub'));

  for (const w of out.warnings) sheet.body.append(el('div', 'hint warn', '⚠ ' + w));

  const codeWrap = el('div', 'codeview code-full');
  sheet.body.append(codeWrap);

  const instructionsForLine = indexDecompilerInstructions(res.model.instructions);

  /* 関数の見出しより前は、コンパイル用の型定義などの「前置き」。
     命令とは対応しないので押せないようにし、行ごとの訳では 1 行にたたむ。 */
  function signatureIndex(lines) {
    return lines.findIndex((l) => l.kind === 'sig');
  }
  function prepareLines(lines) {
    const sigAt = signatureIndex(lines);
    return lines.map((l, idx) => {
      if (l.kind === 'blank') return { l, blank: true };
      if (idx < sigAt) return { l, blank: false, prelude: true, sourceInsns: [], primary: null, note: null };
      const sourceInsns = instructionsForLine(l);
      const auto = l.note ? null : explainDecompiledLine(l.text, { stringAt });
      return { l, blank: false, sourceInsns, primary: primaryDecompilerAddress(l), note: l.note || (auto ? pick(auto.ja, auto.en) : null) };
    });
  }

  const rawPreparedLines = prepareLines(out.lines);
  let cleanLinesCache = null;
  let cleanPreparedCache = null;
  function getCleanLines() {
    if (!cleanLinesCache) {
      const cleaned = formatCleanViewLines(out.lines, {
        hideTypedefPrelude: true,
        elideDeadSpills: true,
        foldCalleeSavedSpills: true,
        refineAppleSwift: true,
      });
      const base = Array.isArray(cleaned?.lines) ? cleaned.lines : out.lines;
      const styled = idaStyleLines(base, {
        hideCompilePrelude: true,
        stringAt,
        symbolFor: (a) => { try { return app.symbols?.nameAt?.(a) ?? null; } catch { return null; } },
        engineOnly: engineRequired(app),
      });
      if (styled.styleSkipped) codeWrap.before(el('div', 'hint warn', '⚠ ' + pick('整形できない関数のため、エンジンの出力をそのまま表示しています。', 'This function could not be formatted. Showing the original engine output.')));
      cleanLinesCache = nameDataSlots(styled.lines, dataSlots).lines;
    }
    return cleanLinesCache;
  }
  function getActivePreparedLines() {
    if (!cleanView) return rawPreparedLines;
    if (!cleanPreparedCache) {
      cleanPreparedCache = prepareLines(getCleanLines());
    }
    return cleanPreparedCache;
  }

  const rowLineMap = new WeakMap();
  codeWrap.addEventListener('click', (event) => {
    const target = event.target?.closest?.('.cl.tappable');
    const info = target ? rowLineMap.get(target) : null;
    if (info) lineMenu(app, sheet, info.l, info.sourceInsns);
  });

  function render() {
    const frag = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;
    const container = frag || codeWrap;
    if (!frag) codeWrap.replaceChildren();
    const preparedLines = getActivePreparedLines();
    const preludeCount = preparedLines.filter((e) => e.prelude).length;
    const foldPrelude = !cleanView && !showPrelude;
    let preludeShown = false;
    for (let i = 0; i < preparedLines.length; i++) {
      const entry = preparedLines[i];
      const l = entry.l;
      if (entry.prelude && !cleanView) {
        if (!preludeShown) {
          preludeShown = true;
          const toggleRow = el('div', 'cl note tappable');
          toggleRow.setAttribute('role', 'button');
          toggleRow.tabIndex = 0;
          toggleRow.setAttribute('aria-expanded', String(!foldPrelude));
          const toggleLabel = foldPrelude
            ? t('pseudo.preludeFoldClassic', { n: preludeCount })
            : t('pseudo.preludeExpandedClassic', { n: preludeCount });
          toggleRow.append(el('span', 'cl-addr'), el('span', 'cl-text', toggleLabel));
          const toggleClassicPrelude = (event) => {
            event.stopPropagation?.();
            showPrelude = !showPrelude;
            render();
          };
          toggleRow.addEventListener('click', toggleClassicPrelude);
          toggleRow.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault?.();
              toggleClassicPrelude(event);
            }
          });
          container.append(toggleRow);
        }
        if (foldPrelude) continue;
      }
      if (entry.blank) {
        if (foldPrelude && i > 0 && preparedLines[i - 1].prelude) continue;
        container.append(el('div', 'cl blank', ' '));
        continue;
      }
      const { sourceInsns, primary } = entry;
      const row = el('div', 'cl ' + l.kind);
      const gutter = el('span', 'cl-addr mono', entry.prelude ? '' : formatDecompilerSource(l, { maxGroups: 1 }));
      const text = el('span', 'cl-text mono');
      paintCode(text, '    '.repeat(Math.max(0, l.indent)) + l.text);
      row.append(gutter, text);
      if (primary != null) {
        row.classList.add('tappable');
        row.title = fullDecompilerSourceText(l);
        rowLineMap.set(row, entry);
      }
      container.append(row);
      if (showNotes && entry.note) {
        const n = el('div', 'cl note');
        n.append(el('span', 'cl-addr'), el('span', 'cl-text', '    '.repeat(Math.max(0, l.indent)) + '// ' + entry.note));
        container.append(n);
      }
      if (showAsm) {
        for (let j = 0; j < sourceInsns.length; j++) {
          const insn = sourceInsns[j];
          const a = el('div', 'cl asm');
          const asmAddr = insn.address != null ? insn.address.toString(16).toUpperCase().slice(-6).padStart(6, '0') : '';
          a.append(el('span', 'cl-addr mono', asmAddr), el('span', 'cl-text mono', '; ' + insn.mnemonic + ' ' + insn.operands));
          container.append(a);
        }
      }
    }
    if (frag) codeWrap.replaceChildren(frag);
  }
  render();
}

/*
 * 1 行に色を付ける。
 *
 * 全部が同じ黒で並んでいると、どこが呼び出しでどこが数か、
 * 目で追うところから始めることになる。C を読むときと同じ色分けにする。
 * innerHTML は使わない（名前に < > が入ることがあるため）。
 */
const CODE_TOKENS = new RegExp([
  '("(?:[^"\\\\]|\\\\.)*")',                                  // 文字列
  '\\b(if|else|while|for|do|return|goto|switch|case|break|continue)\\b',
  '\\b(int8|int16|int32|int64|uint8|uint16|uint32|uint64|void|double|float|char|bool|result)\\b',
  '(\\b0x[0-9A-Fa-f]+\\b|\\b\\d+\\b)',                            // 数
  '([A-Za-z_][\\w:.$]*)(?=\\s*\\()',                                // 呼び出し
  '(//.*$|/\\*.*?\\*/)',                                          // 注釈
].join('|'), 'g');

function paintCode(node, text) {
  node.replaceChildren();
  if (!text) return;
  CODE_TOKENS.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = CODE_TOKENS.exec(text)) !== null) {
    const at = m.index;
    if (at > last) node.append(document.createTextNode(text.slice(last, at)));
    const cls = m[1] ? 'c-str' : m[2] ? 'c-kw' : m[3] ? 'c-type'
      : m[4] ? 'c-num' : m[5] ? 'c-call' : 'c-cmt';
    node.append(el('span', cls, m[0]));
    last = at + m[0].length;
    if (m[0].length === 0) CODE_TOKENS.lastIndex++;
  }
  if (last < text.length) node.append(document.createTextNode(text.slice(last)));
}

/** その行に対してできること。 */
function lineMenu(app, sheet, line, sourceInsns = []) {
  const primary = primaryDecompilerAddress(line);
  if (primary == null) return;
  const items = [
    { label: pick('対応する先頭命令へ移動', 'Go to the first corresponding instruction'), action: () => { sheet.close(); app.goToAddress(primary, { announce: true }); } },
    { label: pick('対応する命令アドレスをコピー', 'Copy corresponding instruction addresses'), action: () => copyText(fullDecompilerSourceText(line), pick('命令アドレス', 'Instruction addresses')) },
  ];
  const callInsn = sourceInsns.find((x) => x?.isCall || x?.callTarget != null) || null;
  const callTarget = callInsn?.callTarget ?? null;
  const raw = callTarget != null && app.symbols ? app.symbols.nameAt(callTarget) : null;
  if (raw && isMangled(raw)) {
    items.push({ label: pick('この名前の元の形を見る', 'Show original symbol name'), action: () => showRealName(raw) });
  }
  if (hasSingleDecompilerInstruction(line) && sourceInsns.length === 1) {
    items.push({ label: pick('この命令を書き換える（パッチ）', 'Patch this instruction'), action: () => showPatchEditor(app, primary, sourceInsns[0]) });
    items.push({ label: pick('メモを書く', 'Add a note'), action: () => showComment(app, primary) });
  } else if (sourceInsns.length) {
    items.push({ label: pick('先頭命令にメモを書く', 'Add a note to the first instruction'), action: () => showComment(app, primary) });
  }
  if (callTarget != null) {
    items.push({
      label: pick('呼んでいる相手を調べる', 'Open called function'),
      action: () => { sheet.close(); app.openFunctionReport(callTarget); },
    });
  }
  menu(items, window.innerWidth / 2, window.innerHeight / 2);
}

/**
 * 名前の「元の形」を見せる。
 *
 * 行に出しているのは短くした形なので、テンプレート引数や引数の型まで
 * 確かめたいときのために、3 つの段階をぜんぶ並べる。
 */
function showRealName(raw) {
  const sheet = new Sheet(pick('この名前について', 'About this symbol'));
  const ul = list();
  ul.append(groupRow(pick('3 つの段階', 'Three forms of the name')));
  ul.append(kvRow(pick('行に出している形', 'Name shown in pseudocode'), shortName(raw)));
  ul.append(kvRow(pick('読める形に戻したもの', 'Demangled name'), readableName(raw)));
  sheet.body.append(ul);
  sheet.body.append(el('div', 'sec-title', pick('リンカが残した、そのままの名前', 'Original linker symbol')));
  sheet.body.append(codeBlock(raw));
  const chips = el('div', 'chips');
  chips.append(button(t('btn.copy'), 'chip', () => copyText(raw, pick('名前', 'Name'))));
  sheet.body.append(chips);
  sheet.body.append(el('div', 'hint',
    pick('C++ は、同じ名前の関数を引数の型で見分けます。そのため引数の型まで名前に' +
    '埋め込まれていて（マングリング）、そのままでは記号の列に見えます。',
      'C++ encodes argument types in symbol names so that overloaded functions can be distinguished.')));
}

/** [x0, #0x20] に名前が付けられるか（Objective-C のクラス表から）。 */
function fieldNameFor(app, funcAddr, baseReg, offset) {
  if (!app.fields || !app.fields.classCount) return null;
  const owner = app.ownerOf(funcAddr);
  if (!owner) return null;
  const f = app.fields.fieldAt(owner.className || owner.name || owner, offset);
  return f ? { name: f.name, type: f.type } : null;
}

/* ══════════════════════════════════════════════════════════
   図（CFG / コールグラフ）
   ══════════════════════════════════════════════════════════ */

export async function showCfg(app, addr) {
  const snap = captureAppEpoch(app);
  let currentGraph = null;
  /* 図は画面いっぱいで見せる。小さい窓に押し込むと、結局そのたびに広げることになる。 */
  const sheet = new Sheet(pick('CFG（処理の流れ図）', 'Control Flow Graph'), {
    size: 'full',
    onClose: () => {
      currentGraph?.dispose?.();
      currentGraph = null;
    },
  });
  const status = el('div', 'hint', pick('解析しています…', 'Analysing…'));
  sheet.body.append(status);
  const res = await modelOf(app, addr);
  if (!isAppEpochCurrent(app, snap, sheet)) return;
  if (!res || !res.model) { status.textContent = pick('この場所は関数として解析できませんでした。', 'Could not analyse this location as a function.'); return; }
  status.remove();
  sheet.setTitle(pick('CFG（処理の流れ図）', 'Control Flow Graph') + ' — ' + fnName(app, addr));

  const map = rowMapper(app);
  const { nodes, edges } = cfgGraph(res.model, {
    rowOfAddress: map.rowOfAddress,
    nameAt: target => prettyName(app.symbols?.nameAt?.(target)),
    onNode: (b, a) => { sheet.close(); app.goToAddress(a, { announce: true }); },
  });
  if (!nodes.length) { sheet.body.append(el('div', 'hint', pick('図にできる情報がありませんでした。', 'No graph data is available.'))); return; }

  const head = el('div', 'graph-head');
  head.append(el('span', null,
    pick(nodes.length + ' ブロック · ' + edges.length + ' エッジ · ノードを押すと該当箇所へ移動します', nodes.length + ' blocks · ' + edges.length + ' edges · Select a block to go to its address.')));
  head.append(button(pick('この図の読み方', 'How to read this graph'), 'chip', () => showGraphHelp('cfg')));
  sheet.body.classList.add('nogrow');
  currentGraph = renderGraph(nodes, edges, { instructions: true });
  sheet.body.append(head, currentGraph, graphLegend('cfg'));
}

export async function showCallGraphPanel(app, addr) {
  const snap = captureAppEpoch(app);
  let currentGraph = null;
  const disposeCurrentGraph = () => {
    currentGraph?.dispose?.();
    currentGraph = null;
  };
  const sheet = new Sheet(pick('コールグラフ', 'Call graph'), {
    size: 'full',
    onClose: () => { disposeCurrentGraph(); },
  });
  const status = el('div', 'hint', pick('呼び出し関係を集めています…', 'Collecting call relationships…'));
  sheet.body.append(status);
  await app.ensureProgram();
  if (!isAppEpochCurrent(app, snap, sheet)) return;
  if (!app.program) { status.textContent = pick('呼び出し関係を作れませんでした。', 'Could not build call relationships.'); return; }
  status.remove();
  sheet.body.append(el('div', 'hint', fnName(app, addr)));

  let depth = 1;
  const head = el('div', 'graph-head');
  const count = el('span', null, '');
  head.append(count);
  const chips = el('div', 'chips inline');
  for (const d of [1, 2, 3]) {
    chips.append(button(pick(d + ' 段', 'Depth ' + d), 'chip' + (d === depth ? ' on' : ''), (e) => {
      depth = d;
      for (const c of chips.children) c.classList.remove('on');
      e.currentTarget.classList.add('on');
      draw();
    }));
  }
  head.append(chips, button(pick('この図の読み方', 'How to read this graph'), 'chip', () => showGraphHelp('call')));

  const wrap = el('div', 'graph-host');
  sheet.body.classList.add('call-graph-body');
  sheet.body.append(head, wrap, graphLegend('call'));

  function draw() {
    const { nodes, edges } = callGraph(app.program, app.symbols, addr, {
      depth, limit: depth >= 3 ? 4 : 8,
      label: (a) => fnName(app, a),
      onNode: (a) => { sheet.close(); app.openFunctionReport(a); },
    });
    count.textContent = pick('上が呼び出し元・下が呼び出し先 · ' + nodes.length + ' 関数 · ノードを押すとその関数を開きます', 'Callers above, callees below · ' + nodes.length + ' functions · Select a node to open it.');
    disposeCurrentGraph();
    currentGraph = renderGraph(nodes, edges, {});
    wrap.replaceChildren(currentGraph);
  }
  draw();
}

/** 図の読み方。凡例だけでは足りない人のために、言葉でも置いておく。 */
function showGraphHelp(kind) {
  const sheet = new Sheet(pick('この図の読み方', 'How to read this graph'));
  const ul = list();
  if (kind === 'call') {
    ul.append(groupRow(pick('コールグラフ（呼び出し関係図）', 'Call graph')));
    ul.append(kvRow(pick('まん中の太枠', 'Thick outline in the centre'), pick('いま見ている関数', 'The current function')));
    ul.append(kvRow(pick('上のノード', 'Nodes above'), pick('この関数を呼んでいる側', 'Callers of this function')));
    ul.append(kvRow(pick('下の破線のノード', 'Dashed nodes below'), pick('この関数が呼んでいる相手', 'Functions called by this one')));
    ul.append(kvRow(pick('段', 'Depth'), pick('たどる深さ。値を増やすほど広範囲になりますが処理時間が増えます。', 'Higher values follow more calls and take longer.')));
  } else {
    ul.append(groupRow(pick('CFG（処理の流れ図）', 'Control flow graph')));
    ul.append(kvRow(pick('四角', 'Rectangle'), pick('基本ブロック（basic block）。上から下へ連続して実行される命令列です。', 'A basic block: instructions executed in order from top to bottom.')));
    ul.append(kvRow(pick('緑の線', 'Green edge'), pick('条件が成り立ったときに進む道', 'Path when the condition is true')));
    ul.append(kvRow(pick('赤の線', 'Red edge'), pick('成り立たなかったときに進む道', 'Path when the condition is false')));
    ul.append(kvRow(pick('破線で戻る', 'Dashed back edge'), pick('ループ。同じ処理を繰り返します。', 'A loop leading back to earlier instructions.')));
    ul.append(kvRow(pick('太枠', 'Thick outline'), pick('エントリポイント。関数の実行開始地点です。', 'The entry point of the function.')));
  }
  sheet.body.append(ul);
  const ops = list();
  ops.append(groupRow(pick('動かし方', 'Controls')));
  ops.append(kvRow(pick('押したまま動かす', 'Drag'), pick('図をつかんで動かします', 'Pan the graph')));
  ops.append(kvRow(pick('2 本指でつまむ', 'Pinch'), pick('拡大・縮小します', 'Zoom in or out')));
  ops.append(kvRow(pick('全体', 'Fit'), pick('全部が入る大きさに戻します', 'Fit the entire graph on screen')));
  ops.append(kvRow(pick('ノードを押す', 'Select a node'), pick('その場所・その関数へ移動します', 'Go to that address or function')));
  sheet.body.append(ops);
}

/* ══════════════════════════════════════════════════════════
   型・変数
   ══════════════════════════════════════════════════════════ */

export async function showTypes(app, addr) {
  const snap = captureAppEpoch(app);
  const sourceNotes = app.notes;
  const sheet = new Sheet(pick('引数・戻り値・変数', 'Arguments, Return & Variables'), { size: 'inspector' });
  const sourceCurrent = () => app.notes === sourceNotes && isAppEpochCurrent(app, snap, sheet);
  const guardEdit = () => {
    if (sourceCurrent()) return true;
    toast(pick('編集対象が変わりました。変更は保存していません。', 'The active document changed. No edits were saved.'));
    return false;
  };
  const status = el('div', 'hint', pick('解析しています…', 'Analysing…'));
  sheet.body.append(status);
  const res = await modelOf(app, addr);
  if (!sourceCurrent()) return;
  if (!res || !res.model) { status.textContent = pick('この場所は関数として解析できませんでした。', 'Could not analyse this location as a function.'); return; }
  status.remove();

  const types = inferFunctionTypes(app, res.model);
  sheet.body.append(el('div', 'hint', fnName(app, addr)));

  const render = () => {
    if (!sourceCurrent()) return;
    body.replaceChildren();
    const evidence = el('details', 'type-evidence');
    evidence.append(el('summary', null, pick('型の推定根拠', 'Type evidence')));
    // A type may have several observations pointing to the same evidence.
    const explain = (name, observations) => {
      const reasons = [...new Set(observations.map(w => w.why).filter(Boolean).map(typeEvidenceLabel))];
      if (reasons.length) evidence.append(el('p', null, name + ' · ' + reasons.join(' / ')));
    };
    const localsShown = types.locals.slice(0, 60);
    // REG-TYPE-OVERRIDE (workbench-boundaries.browser.mjs): a replaced return
    // type has no inferred confidence and must not supply evidence for other rows.
    const overrides = new Map();
    for (const a of types.args) overrides.set(a, app.notes.typeOf(addr, 'a' + a.index));
    overrides.set(types.ret, app.notes.typeOf(addr, 'ret'));
    for (const l of localsShown) overrides.set(l, app.notes.typeOf(addr, l.slot));
    const marks = new Set();
    for (const [value, custom] of overrides) {
      if (!custom && value.source !== 'objc') marks.add(confidenceMark(value.conf));
    }
    const declared = types.ret.source === 'objc';
    const mark = v => overrides.get(v) ? pick('自分で決めた型', 'Custom type')
      : v.source !== 'objc' && (declared || marks.size > 1) ? confidenceMark(v.conf) : '';

    const args = list();
    args.append(groupRow(declared ? pick('引数（Objective-C の宣言）', 'Arguments (Objective-C declaration)') : pick('受け取っているもの（引数）', 'Arguments')));
    if (!types.args.length) args.append(tapRow(pick('命令から引数を特定できません', 'No arguments identified from the instructions'), { disabled: true, sub: pick('x0〜x7 を値の設定前に参照していません。', 'No reads of x0–x7 before assignment.') }));
    for (const a of types.args) {
      const custom = overrides.get(a);
      const name = a.name ?? 'a' + (a.index + 1);
      if (!declared && !custom) explain(name, a.why);
      args.append(tapRow((custom || a.type) + '  ' + name, {
        mono: true,
        sub: pick('レジスタ ', 'Register ') + a.reg + '  ·  ' + pick(typeJa(custom || a.type), custom || a.type),
        right: mark(a),
        onTap: event => pickType(app, addr, 'a' + a.index, custom || a.type, render, event.currentTarget, guardEdit),
      }));
    }
    body.append(args);

    const ret = list();
    ret.append(groupRow(declared ? pick('戻り値（Objective-C の宣言）', 'Return type (Objective-C declaration)') : pick('返しているもの（戻り値）', 'Return value')));
    const rt = overrides.get(types.ret) || types.ret.type;
    if (declared) {
      // REG-TYPE-OVERRIDE: a custom return can leave declared arguments visible.
      const original = [types.ret, ...types.args].find(v => !overrides.get(v));
      if (original) explain(pick('メソッドの型', 'Method encoding'), original.why);
    } else if (!overrides.get(types.ret)) {
      explain(pick('戻り値', 'Return value'), types.ret.why);
    }
    ret.append(tapRow(rt, {
      mono: true,
      sub: pick(typeJa(rt) === rt ? '' : typeJa(rt), ''),
      right: mark(types.ret),
      onTap: event => pickType(app, addr, 'ret', rt, render, event.currentTarget, guardEdit),
    }));
    body.append(ret);

    const locals = list();
    locals.append(groupRow(pick('スタック上の変数（ローカル変数）', 'Stack variables (locals)')));
    if (!types.locals.length) locals.append(tapRow(pick('ローカル変数は見つかりませんでした', 'No local variables found'), { disabled: true }));
    for (const l of localsShown) {
      const custom = overrides.get(l);
      const name = 'var_' + Math.abs(l.offset).toString(16).toUpperCase();
      if (!custom) explain(name, l.why);
      locals.append(tapRow((custom || l.type) + '  ' + name, {
        mono: true,
        sub: l.slot + '  ·  ' + pick(typeJa(custom || l.type), custom || l.type),
        right: mark(l),
        onTap: event => pickType(app, addr, l.slot, custom || l.type, render, event.currentTarget, guardEdit),
      }));
    }
    body.append(locals);

    if (!declared && marks.size === 1) body.append(el('div', 'hint', pick('推定した型すべて · ', 'Confidence for all inferred types · ') + [...marks][0]));
    if (evidence.childElementCount > 1) body.append(evidence);
    body.append(noteBox(declared
      ? pick('自分で決めた型を除き、引数と戻り値は Objective-C の宣言に基づきます。選択して変更できます。', 'Unless customized, argument and return types come from Objective-C declarations. Select a type to change it.')
      : pick('自分で決めた型を除き、命令から推定した型です。選択して変更できます。', 'Unless customized, types are inferred from instructions. Select a type to change it.')));
  };

  const body = el('div');
  sheet.body.append(body);
  render();
}

// Translate only built-in observations; keep identifiers and other evidence intact.
function typeEvidenceLabel(why) {
  if (lang() !== 'en') return why;
  if (why === '帰る前に x0 を作っていない') return 'x0 is not assigned before return';
  if (why === '帰る直前に x0 を作っている行') return 'x0 is assigned just before return';
  if (why === 'objc_msgSend の第 1 引数 → Objective-C のオブジェクト') return 'First argument to objc_msgSend → Objective-C object';
  const access = /^(読み出し|書き込み) (\d+) バイト$/.exec(why);
  if (access) return (access[1] === '読み出し' ? 'Read' : 'Write') + ': ' + access[2] + ' B';
  return why.replace(/^(\[.+, …\]) のベースに使っている → 何かを指している$/, 'Used as the base of $1 → pointer')
    .replace(/^(.+) に渡している → 文字列$/, 'Passed to $1 → string');
}

function confidenceMark(conf) {
  const n = conf >= 0.85 ? 3 : conf >= 0.6 ? 2 : 1;
  return ['', pick('確度 低', 'Low'), pick('確度 中', 'Medium'), pick('確度 高', 'High')][n];
}

function pickType(app, funcAddr, key, current, onDone, anchor, guardEdit) {
  if (!guardEdit()) return;
  /** @type {Array<'-' | { label: string, checked?: boolean, literalLabel?: boolean, action: () => void }>} */
  const items = BASIC_TYPES.map((t) => ({
    label: pick(t.name + ' — ' + t.ja, t.name),
    checked: t.name === current,
    action: () => {
      if (!guardEdit()) return;
      if (!app.notes.setType(funcAddr, key, t.name)) { notePersistenceFailure(app, pick('型', 'Type')); onDone(); return; }
      toast(pick('型を ' + t.name + ' にしました', 'Type set to ' + t.name)); onDone();
    },
  }));
  // REG-NARROW-TOOLS: an inferred or custom type need not occur in BASIC_TYPES.
  // Include it without converting an inferred value into a user override.
  if (current && !BASIC_TYPES.some(t => t.name === current)) {
    items.unshift({ label: current, literalLabel: true, checked: true, action: () => {} });
  }
  items.push('-');
  items.push({ label: pick('推測にもどす', 'Use inferred type'), action: () => {
    if (!guardEdit()) return;
    if (!app.notes.setType(funcAddr, key, '')) notePersistenceFailure(app, pick('型', 'Type'));
    onDone();
  } });
  const rect = anchor?.getBoundingClientRect?.();
  menu(items, rect ? rect.left + rect.width / 2 : window.innerWidth / 2, rect?.bottom ?? 120, anchor, { wrapLabels: true });
}

/* ══════════════════════════════════════════════════════════
   構造体
   ══════════════════════════════════════════════════════════ */

export async function showStructRecover(app, addr) {
  const snap = captureAppEpoch(app);
  const sheet = new Sheet(pick('構造体を推定', 'Recover Struct'), { size: 'inspector' });
  const status = el('div', 'hint', pick('解析しています…', 'Analysing…'));
  sheet.body.append(status);
  const res = await modelOf(app, addr);
  if (!isAppEpochCurrent(app, snap, sheet)) return;
  if (!res || !res.model) { status.textContent = pick('解析できませんでした。', 'Could not analyse.'); return; }
  status.remove();

  // REG-STRUCT-PCREL: only label complete, resolved loads inside an
  // actual reference table. A page alone does not establish the section.
  const tables = (app.store.get('regions') || []).filter(r =>
    r.section === '__objc_selrefs' || r.section === '__objc_classrefs' || r.section === '__objc_superrefs');
  const examples = new Map();
  for (const ref of res.model.addressRefs || []) {
    if (!ref.load || typeof ref.addr !== 'bigint' || ref.value?.partial || ref.value?.page) continue;
    // An eight-byte LDUR at 0x403C straddles a table ending at 0x4040.
    // Regression: tests/pass3-track-f-ui-platform.test.mjs.
    const width = ref.value?.size;
    if (!Number.isSafeInteger(width) || width <= 0) continue;
    const start = ref.accessStart ?? ref.addr;
    const end = start + BigInt(width);
    const table = tables.find(r => r.vmAddr <= start && end <= r.vmAddr + r.size);
    if (table && !examples.has(table.section)) examples.set(table.section, addrHex(ref.addr));
    if (examples.size === tables.length) break;
  }
  for (const [section, address] of examples) {
    sheet.body.append(el('div', 'hint', pick(
      address + ' は ' + section + ' の参照なので、構造体の推定から除外しました。',
      address + ' is in the ' + section + ' table and was excluded from the layout.')));
  }
  const rec = recoverStruct(res.model, null);
  if (!rec) {
    sheet.body.append(noteBox(pick('この関数では、構造体として扱える連続アクセスは見つかりませんでした。', 'No accesses suitable for a struct layout were found in this function.')));
    return;
  }

  const head = block(pick(rec.base + ' が指す構造体', 'Structure at ' + rec.base));
  head.append(el('div', 'hint', pick(
    '推定範囲 ' + rec.size + ' バイト、' + rec.members.length + ' フィールドを使用しています。',
    'Estimated span ' + rec.size + ' bytes  ·  ' + rec.members.length + ' fields')));
  sheet.body.append(head);

  const members = list();
  for (const m of rec.members) {
    members.append(tapRow('+0x' + m.offset.toString(16).toUpperCase() + '  ' + m.type + ' ' + m.name, {
      sub: pick(m.size + ' バイト  ·  読み ' + m.reads + ' 回 / 書き ' + m.writes + ' 回',
        m.size + ' bytes  ·  ' + m.reads + ' reads / ' + m.writes + ' writes'),
      onTap: () => toast(pick(typeJa(m.type), m.type)),
    }));
  }
  sheet.body.append(members);

  sheet.body.append(codeBlock(structToC(rec)));

  const actions = el('div', 'chips');
  actions.append(button(pick('この形を保存する', 'Save layout'), 'chip', () => {
    const store = new TypeStore(app.notes);
    const name = 'struct_' + addr.toString(16).toUpperCase();
    try {
      store.adopt(rec, name);
      toast(name + pick(' として保存しました', ' saved'));
    } catch (error) {
      if (error?.name !== 'PersistenceError') throw error;
      notePersistenceFailure(app, pick('構造体', 'Struct'));
    }
  }));
  actions.append(button(pick('C としてコピー', 'Copy as C'), 'chip', () => copyText(structToC(rec), pick('構造体', 'Struct'))));
  sheet.body.append(actions, el('div', 'hint', pick(
    '同じレジスタを基準にした読み書きから配置を推定しています。',
    'Layout inferred from accesses relative to the same register.',
  )));
}

// Match structToC for display only. A missing offset follows the high-water
// mark; negative offsets are comments and never advance that cursor.
function visitSavedMembers(members, visit) {
  let cursor = 0;
  for (const m of members) {
    const offset = Number.isFinite(m.offset) ? m.offset : cursor;
    if (offset >= 0) cursor = Math.max(cursor, offset + (m.size || 8));
    visit?.(m, offset);
  }
  return cursor;
}

export function showStructs(app) {
  const sheet = new Sheet(pick('構造体', 'Struct'), { size: 'inspector' });
  sheet.body.append(el('div', 'hint',
    pick('ユーザー定義の型一覧です。関数画面の「構造体を推定」から作成できます。', 'Create a custom type with Recover Struct in the function view.')));

  const render = () => {
    const store = new TypeStore(app.notes);
    body.replaceChildren();
    const l = list();
    if (!store.list().length) l.append(tapRow(pick('まだ 1 つもありません', 'No saved structs yet'), { disabled: true }));
    for (const s of store.list()) {
      const members = store.membersOf(s);
      l.append(tapRow(s.name, {
        sub: members.length + pick(' 項目  ·  ', ' fields  ·  ') + (s.size ?? visitSavedMembers(members)) + pick(' バイト', ' bytes'),
        onTap: () => showStructDetail(app, s, render),
      }));
    }
    body.append(l);
  };
  const body = el('div');
  sheet.body.append(body);
  render();
}

function showStructDetail(app, s, onChange) {
  const sheet = new Sheet(s.name);
  const currentStore = () => new TypeStore(app.notes);
  const backToList = () => { closeChildSheet(sheet); onChange(); };
  const render = () => {
    const store = currentStore();
    // #9993: keep the clicked row, including when two imports share its name.
    // See the list selection cases in tests/pass3-track-f-ui-platform.test.mjs.
    if (!store.hasRecord(s)) { backToList(); return; }
    sheet.body.replaceChildren();
    sheet.body.append(codeBlock(structToC(s)));
    const l = list();
    visitSavedMembers(store.membersOf(s), (m, offset) => {
      const label = (offset < 0 ? '-0x' : '+0x') + Math.abs(offset).toString(16).toUpperCase();
      // A preview position is not an identity for edits or mirrored fields.
      const inferred = !Number.isFinite(m.offset);
      l.append(tapRow(label + '  ' + m.type + ' ' + m.name, {
        sub: (m.size || 8) + pick(' バイト', ' bytes') + (inferred ? '  ·  ' + pick('推定位置（表示のみ）', 'Inferred offset (read-only)') : ''),
        disabled: inferred,
        onTap: () => {
          const nameIn = input(pick('項目の名前', 'Field name'), m.name);
          const d = el('div');
          d.append(para(pick('この項目に名前を付けます。', 'Name this field.')), field(nameIn, pick('決定', 'Save'), () => {
            try {
              if (!currentStore().renameMember(s, m, nameIn.value.trim() || m.name)) {
                closeChildSheet(sh);
                backToList();
                return;
              }
            } catch (error) {
              if (error?.name !== 'PersistenceError') throw error;
              onChange(); notePersistenceFailure(app, pick('構造体', 'Struct')); return;
            }
            closeChildSheet(sh);
            render();
            onChange();
            toast(pick('名前を付けました', 'Field renamed'));
          }));
          const sh = new Sheet(pick('項目の名前', 'Field name'));
          sh.body.append(d);
        },
      }));
    });
    sheet.body.append(l);
    const chips = el('div', 'chips');
    chips.append(button(pick('C としてコピー', 'Copy as C'), 'chip', () => {
      if (!currentStore().hasRecord(s)) { backToList(); return; }
      copyText(structToC(s), pick('構造体', 'Struct'));
    }));
    chips.append(button(pick('削除', 'Delete'), 'chip danger', () => {
      try {
        if (!currentStore().removeRecord(s)) { backToList(); return; }
      } catch (error) {
        if (error?.name !== 'PersistenceError') throw error;
        onChange(); notePersistenceFailure(app, pick('構造体の削除', 'Delete struct')); return;
      }
      backToList();
      toast(pick('削除しました', 'Struct deleted'));
    }));
    sheet.body.append(chips);
  };
  render();
}

/* ══════════════════════════════════════════════════════════
   C++ のクラス（RTTI / vtable）
   ══════════════════════════════════════════════════════════ */

// REG-CXX-SCOPES (metadata-extractors-hygiene.test.mjs): a nested
// function name proves a scope, not a class or a virtual table. Keep
// candidates local to the view, never feed them back into findCxxClasses.
export function cxxScopeTree(symbols, classes = []) {
  const root = { children: new Map(), path: '' };
  const nodes = [];
  let partial = false;
  function insert(path) {
    let parent = root;
    for (const part of splitCppClassPath(path)) {
      if (!parent.children.has(part)) {
        if (nodes.length >= 32768) { partial = true; return null; }
        const node = { label: part, path: parent === root ? part : parent.path + '::' + part,
          children: new Map(), symbols: 0, addr: null, rtti: null };
        parent.children.set(part, node);
        nodes.push(node);
      }
      parent = parent.children.get(part);
    }
    return parent === root ? null : parent;
  }
  const names = symbols?.names || [];
  let budget = 1 << 20;
  for (let i = 0; i < names.length; i++) {
    if (i >= 200000 || partial) { partial = true; break; }
    const name = names[i];
    if (typeof name !== 'string' || !/^(_?_ZN|\?)/.test(name)) continue;
    budget -= name.length;
    if (budget < 0) { partial = true; break; }
    let owner = cxxAbiFunctionIdentity(name)?.owner;
    if (name.startsWith('?')) {
      const readable = demangleSymbol(name);
      if (readable && readable !== name) {
        owner = /(?:^|\s)([\w$]+(?:::[\w$]+)*)::~?[\w$]+\(/.exec(readable)?.[1];
      }
    }
    if (!owner) continue;
    const node = insert(owner);
    if (!node) continue;
    node.symbols++;
    const addr = symbols.addrs?.[i];
    if (typeof addr === 'bigint' && addr > 0n) node.addr ??= addr;
  }
  for (const cls of classes) {
    if (typeof cls?.className !== 'string' || !cls.className || typeof cls.rttiVa !== 'bigint' || cls.rttiVa <= 0n) continue;
    const node = insert(cls.className);
    if (!node) break;
    node.rtti ??= cls.rttiVa;
  }
  return { root, nodes, partial };
}

async function showCxxScopes(app, sheet, signal) {
  const snap = captureAppEpoch(app);
  const status = el('div', 'hint', pick('名前空間を確認中…', 'Looking for C++ scopes…'));
  sheet.body.append(status);
  let rtti = app.v6Workbench?.getCxxRtti?.() ?? app.autoReport?.report?.wasmAnalysis?.cxxRtti;
  let incomplete = rtti?.truncated || rtti?.completeness === 'partial';
  if (!rtti?.classes?.length && app.backend?.readAt) {
    try {
      const result = await collectInvestigationRtti(app, { symbols: app.symbols, signal });
      rtti = result.rtti;
      incomplete = result.truncated || result.unavailable;
    } catch (error) {
      if (signal.aborted) return;
      recordFallback('tools:cxx-scopes:rtti', error);
      incomplete = true;
    }
  }
  if (signal.aborted || !isAppEpochCurrent(app, snap, sheet)) return;
  const { root, nodes, partial } = cxxScopeTree(app.symbols, rtti?.classes);
  status.textContent = pick(
    'シンボルと型情報から得た名前空間の候補です。クラスとは限りません。',
    'Scopes from demangled symbols and recovered type information. A scope may be a namespace or a class.');
  if (incomplete || partial) status.textContent += pick(' 一部のみ確認済みです。', ' Partial results.');
  if (!nodes.length) {
    sheet.body.append(noteBox(pick('C++ の名前空間や型情報が見つかりませんでした。', 'No C++ scopes or type information found.')));
    return;
  }
  const search = input(pick('名前空間を検索', 'Search C++ scopes'));
  const rows = list();
  const stack = [root];
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const parent = stack.at(-1);
    const hits = q ? nodes.filter(n => n.path.toLowerCase().includes(q)) : [...parent.children.values()];
    rows.replaceChildren();
    if (!q && parent !== root) rows.append(tapRow('‹ ' + parent.path, { onTap: () => { stack.pop(); render(); } }));
    const addTarget = n => {
      const addr = n.rtti ?? n.addr;
      if (addr == null) return;
      const label = n.rtti != null ? 'RTTI' : pick('シンボル', 'Symbol');
      rows.append(tapRow(label + '  ' + addrHex(addr), {
        sub: n.path, onTap: () => { sheet.close(); app.goToAddress(addr, { announce: true }); },
      }));
    };
    if (!q) addTarget(parent);
    const more = button(pick('続きを表示', 'Show more'), 'chip', () => appendPage());
    let offset = 0;
    function appendPage() {
      more.remove();
      for (const n of hits.slice(offset, offset + 100)) {
        rows.append(tapRow(q ? n.path : n.label, {
          right: '›', sub: [n.rtti != null && 'RTTI', n.symbols && pick(n.symbols + ' シンボル', n.symbols + ' symbols')].filter(Boolean).join(' · '),
          onTap: () => { stack.push(n); search.value = ''; render(); },
        }));
      }
      offset += 100;
      if (offset < hits.length) rows.append(more);
    }
    appendPage();
  };
  sheet.body.append(field(search, pick('探す', 'Search'), render), rows);
  search.addEventListener('keydown', e => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') render(); });
  render();
}

export function showCxxClasses(app) {
  const controller = new AbortController();
  const sheet = new Sheet(pick('C++ のクラス', 'C++ classes'), { size: 'inspector', onClose: () => controller.abort() });
  const classes = findCxxClasses(app.symbols);
  if (!classes.length) return showCxxScopes(app, sheet, controller.signal);

  const search = input(pick('クラス名で絞り込む', 'Filter by class name'));
  sheet.body.append(field(search, pick('探す', 'Search'), () => render()));
  const status = el('div', 'hint');
  const l = list();
  sheet.body.append(status, l, el('div', 'hint', pick(
    '実行時型情報（RTTI）や仮想関数テーブルから復元した候補です。',
    'Candidates recovered from RTTI and virtual function tables.',
  )));
  const classNamesLower = classes.map((c) => c.name.toLowerCase());

  function render() {
    const q = search.value.trim().toLowerCase();
    let hits = classes;
    if (q) {
      hits = [];
      for (let i = 0; i < classes.length; i++) {
        if (classNamesLower[i].includes(q)) hits.push(classes[i]);
      }
    }
    l.replaceChildren();
    for (const c of hits.slice(0, 300)) {
      l.append(tapRow(c.name, {
        sub: (c.vtable != null ? 'vtable ' + addrHex(c.vtable) : pick('仮想関数表が見つかりません', 'No vtable found')) +
          (c.typeinfo != null ? pick('  ·  RTTI あり', '  ·  RTTI present') : ''),
        onTap: () => showVtable(app, c),
      }));
    }
    status.textContent = pick(hits.length + ' 個' + (hits.length > 300 ? '（先頭 300 個を表示）' : ''),
      `${hits.length} ${hits.length === 1 ? 'class' : 'classes'}${hits.length > 300 ? ' (showing the first 300)' : ''}`);
  }
  render();
  search.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') render(); });
}

async function showVtable(app, cls) {
  const snap = captureAppEpoch(app);
  const sheet = new Sheet(cls.name);
  if (cls.vtable == null) {
    sheet.body.append(noteBox(pick('このクラスの仮想関数表は見つかりませんでした。', 'No virtual method table was found for this class.')));
    return;
  }
  const status = el('div', 'hint', pick('読み込んでいます…', 'Loading…'));
  sheet.body.append(status);
  const read = (a, len) => app.backend.readAt(a, len).then((r) => (r && r.found ? r.bytes : null)).catch(() => null);
  const fileContext = rttiPointerContextForSlice(
    app.currentSlice?.(),
    app.pointerResolutionContextFor?.(cls.vtable) ?? {},
  );
  // REG-ELF-RELOCATED-DATA: the file word is not the pointer when a dynamic
  // relocation or a chained fixup owns it. Ask the loader, as Swift reads do.
  const resolvePointer = async (raw, { address }) => {
    const target = await app.backend.resolvePointer(raw, { address, sliceIndex:snap.sliceIndex });
    if (target != null) return target;
    return { binding:await app.backend.resolvePointerImport?.(raw, { address, sliceIndex:snap.sliceIndex }) ?? null };
  };
  const code = app.executableRegions?.() || [];
  const pointerContext = {
    ...fileContext,
    ...(typeof app.backend.resolvePointer === 'function' ? { resolvePointer } : {}),
    ...(code.length ? { isExecutable:(a) => code.some((r) => a >= r.vmAddr && a < r.vmAddr + r.size) } : {}),
  };
  const vt = await readVtable(read, cls.vtable, app.symbols, 64, pointerContext);
  if (!isAppEpochCurrent(app, snap, sheet)) return;
  if (!vt || !vt.slots.length) { status.textContent = pick('仮想関数の表を読めませんでした。', 'Could not read the virtual method table.'); return; }
  status.remove();

  const sampleOffset = 0x10;
  const sampleSlot = sampleOffset / vt.pointerBytes;
  sheet.body.append(el('div', 'hint',
    `仮想関数の各スロットは ${vt.pointerBytes} バイトです。\n` +
    `間接呼び出しが vptr からバイトオフセット 0x${sampleOffset.toString(16)} を参照している場合、\n` +
    `0x${sampleOffset.toString(16)} ÷ ${vt.pointerBytes} = ${sampleSlot} 番目のスロットです。`));

  const l = list();
  for (const s of vt.slots) {
    if (s.addr == null) {
      const raw = s.raw == null ? '' : `raw 0x${BigInt(s.raw).toString(16).toUpperCase()}`;
      const reason = s.binding ? `binding ${String(s.binding)}` : String(s.reason || 'pointer-unresolved');
      l.append(tapRow(`#${s.index}  解決できないポインタ`, {
        sub:[raw, reason].filter(Boolean).join(' · '),
        disabled:true,
      }));
      continue;
    }
    l.append(tapRow('#' + s.index + '  ' + (s.readable || s.name || 'sub_' + s.addr.toString(16).toUpperCase()), {
      sub: addrHex(s.addr) + (s.name && s.readable !== s.name ? '\n' + s.name : ''),
      onTap: () => { sheet.close(); app.openFunctionReport(s.addr); },
    }));
  }
  sheet.body.append(l);
}

/* ══════════════════════════════════════════════════════════
   外部API
   ══════════════════════════════════════════════════════════ */

export async function showLinkage(app) {
  const snap = captureAppEpoch(app);
  const controller = new AbortController();
  const sheet = new Sheet(pick('外部API', 'External Linkage'), { size: 'inspector', onClose:() => controller.abort('linkage-sheet-closed') });
  sheet.body.append(el('div', 'hint',
    pick('アプリ単体では画面描画や通信は行えず、OS 提供のライブラリを呼び出して動作します。\n利用している外部 API を見るだけで、アプリの機能をおおよそ把握できます。', 'Imported APIs show which external services an app uses, such as graphics and networking.')));

  let inventory = importInventory(app.symbols, null);
  let groups = importsByFramework(inventory.imports);
  let usageComplete = false;
  const slice = app.currentSlice();
  const dylibs = slice && slice.info ? slice.info.dylibs || [] : [];

  const tabs = el('div', 'chips');
  const body = el('div');
  const views = {
    imports: () => {
      body.replaceChildren();
      const count = inventory.imports.length.toLocaleString();
      const countLabel = inventory.mayBeLimited
        ? pick(`確認できた外部APIを ${count} 件表示。索引の上限で一部が省略されている可能性があります。`,
          `Showing ${count} indexed imports. Some imports may be missing due to the index limit.`)
        : pick(`外部API ${count} 件。`, `${count} imported APIs.`);
      const usage = usageComplete
        ? pick('呼び出し回数の多い順です。', 'Ordered by call count.')
        : pick('呼び出し回数は解析中です。', 'Analysing call counts…');
      body.append(el('div', 'hint', countLabel + ' ' + usage));
      for (const g of groups) {
        body.append(disclosure((g.name === 'その他（分類不明）' ? pick(g.name, 'Other (unclassified)') : g.name) + pick('（' + g.items.length + '）', ' (' + g.items.length + ')'), {
          build: (into) => {
            const l = list();
            for (const i of g.items.slice(0, 200)) {
              l.append(tapRow(i.readable || i.name, {
                sub: addrHex(i.addr) + (usageComplete && i.calls ? '  ·  ' + i.calls + pick(' 回呼ばれています', ' calls') : '') +
                  (i.readable !== i.name ? '\n' + i.name : ''),
                onTap: () => { sheet.close(); app.goToAddress(i.addr, { announce: true }); },
              }));
            }
            into.append(l);
            if (g.items.length > 200) into.append(el('div', 'hint', pick(
              `この分類で集まった ${g.items.length.toLocaleString()} 件のうち、先頭の 200 件を表示しています。`,
              `Showing the first 200 of ${g.items.length.toLocaleString()} indexed imports in this group.`,
            )));
          },
        }));
      }
      body.append(noteBox(pick('どのフレームワークに属するかは名前からの推定です（バイナリに対応表は含まれません）。', 'Framework groups are inferred from symbol names; the binary does not contain this mapping.')));
    },
    exports: () => {
      body.replaceChildren();
      const ex = exportList(app.symbols);
      body.append(el('div', 'hint',
        pick('外部公開シンボル ' + ex.length + ' 個。\n' +
        'アプリ本体では少なめですが、.framework では提供 API の一覧になります。', ex.length + ' exported symbols. Framework exports describe the public API.')));
      const l = list();
      for (const e of ex.slice(0, 400)) {
        l.append(tapRow(e.readable, {
          sub: addrHex(e.addr) + (e.readable !== e.name ? '\n' + e.name : ''),
          onTap: () => { sheet.close(); app.openFunctionReport(e.addr); },
        }));
      }
      body.append(l);
    },
    dylibs: () => {
      body.replaceChildren();
      body.append(el('div', 'hint',
        pick('起動時に読み込む動的ライブラリ一覧（LC_LOAD_DYLIB）。推定ではなく、ファイルヘッダに記録された事実です。', 'Dynamic libraries loaded at launch (LC_LOAD_DYLIB), as recorded in the file header.')));
      const l = list();
      for (const d of dylibs) {
        const short = d.split('/').pop();
        l.append(tapRow(short, { sub:d, onTap:() => copyText(d, pick('パス', 'Path')) }));
      }
      if (!dylibs.length) l.append(tapRow(pick('ありません', 'None'), { disabled:true }));
      body.append(l);
    },
  };

  let current = 'imports';
  for (const [key, label] of [['imports', pick('外部API', 'Imports')], ['exports', pick('公開シンボル', 'Exports')], ['dylibs', pick('ライブラリ', 'Libraries')]]) {
    const tab = button(label, 'chip', (e) => {
      current = key;
      for (const c of tabs.children) c.setAttribute('aria-pressed', String(c === e.currentTarget));
      views[key]();
    });
    tab.setAttribute('aria-pressed', String(key === current));
    tabs.append(tab);
  }
  sheet.body.append(tabs, body);
  views.imports();

  // Import/dylib facts are available immediately. ProgramIndex only enriches
  // call counts; closing the sheet detaches this consumer from late publish.
  Promise.resolve().then(() => app.ensureProgram?.()).then((program) => {
    if (controller.signal.aborted || !isAppEpochCurrent(app, snap, sheet) || !program) return;
    inventory = importInventory(app.symbols, program);
    groups = importsByFramework(inventory.imports);
    usageComplete = true;
    if (current === 'imports') views.imports();
  }).catch(() => { /* base linkage facts remain valid */ });
}

/* ══════════════════════════════════════════════════════════
   グローバル変数
   ══════════════════════════════════════════════════════════ */

export async function showGlobals(app) {
  const snap = captureAppEpoch(app);
  const controller = new AbortController();
  const sheet = new Sheet(pick('グローバル変数', 'Global Variables'), { size: 'inspector', onClose: () => controller.abort() });
  const status = el('div', 'hint', pick('参照関係を調べています…', 'Scanning references…'));
  sheet.body.append(status);
  await app.ensureProgram().catch(() => null);
  if (!isAppEpochCurrent(app, snap, sheet)) return;

  const globals = findGlobals(app.symbols, app.program, app.store.get('regions') || [], { limit: 400 });
  const labels = await globalSlotLabels(app, globals, controller.signal).catch(error => {
    recordFallback('globals:slot-read', error);
    return null;
  });
  if (controller.signal.aborted || !isAppEpochCurrent(app, snap, sheet)) return;
  status.remove();
  sheet.body.append(el('div', 'hint', pick(
    'プログラム全体から参照される領域です。所持金・ログイン状態・設定値などが配置されることが多く、参照頻度の高い順に表示されます。',
    'Shared storage reachable from anywhere (currency, login state, settings, etc.).\n' +
    'Most-referenced entries appear first.',
  )));

  if (!globals.length) {
    sheet.body.append(noteBox(pick(
      '見つかりませんでした（データセクションが存在しないか、参照を検出できていません）。',
      'No globals found (no data sections or no references could be collected).',
    )));
    return;
  }

  const l = list();
  for (const g of globals.slice(0, 300)) {
    const refText = g.refs != null
      ? pick(g.refs + ' か所から参照', g.refs + ' references')
      : pick('参照数不明', 'references unknown');
    const initial = labels?.get(g.addr);
    l.append(tapRow(initial || g.readable, {
      sub: addrHex(g.addr) + '  ·  ' + g.region + '  ·  ' + refText +
        (initial ? pick('  ·  初期値', '  ·  initial value') : g.named ? '' : '\n' + pick('（シンボル名は残っていません。参照頻度から検出しました）', '(No symbol name — found by reference count)')),
      onTap: () => { sheet.close(); app.goToAddress(g.addr, { announce: true }); },
    }));
  }
  sheet.body.append(l);
}

/* ══════════════════════════════════════════════════════════
   名前とメモ
   ══════════════════════════════════════════════════════════ */

function noteScopeHint(app, fallback) {
  return app.notes.memoryOnly ? pick(
    '変更はこのタブのみで有効です。端末には保存されません。再読み込みや終了の前に書き出してください。',
    'Changes apply in this tab only and are not saved to this device. Export before reloading or closing the tab.',
  ) : fallback;
}

function commentSaved(app, message = pick('メモを保存しました', 'Comment saved')) {
  toast(app.notes.memoryOnly ? pick('メモを反映しました（このタブのみ）', 'Comment applied in this tab only') : message);
}

function notePersistenceFailure(app, action = pick('変更', 'Changes')) {
  const code = app.notes?.lastSaveError?.code || 'STORAGE_ERROR';
  const journalHint = String(code).startsWith('ORDINARY_MEMO_JOURNAL_') ? pick(
    '\n通常の保存結果は確認できていません。回復用コピーがある場合は「保存した名前とメモ」で別途確認できます。',
    '\nThe ordinary save is not confirmed. Any available recovery copies can be reviewed separately in "Saved names & notes".',
  ) : '';
  alertDialog(
    pick('保存できませんでした', 'Could not save'),
    pick(
      `${action}はこの画面には残っていますが、端末へ保存できていません（${code}）。\n` +
      '「保存した名前とメモ」を開くと保存の再試行と書き出しができます。ページを閉じる前にバックアップしてください。',
      `${action} remain active in this view, but could not be saved locally (${code}).\n` +
      'Open "Saved names & notes" to retry saving or export a backup before closing the page.',
    ) + journalHint,
  );
}

function captureNoteEditorScope(app) {
  const noteSource = app.notes;
  const sourceGen = app.backend?.gen;
  const sourceSlice = app.store?.get?.('sliceIndex');
  return () => app.notes === noteSource && app.backend?.gen === sourceGen
    && app.store?.get?.('sliceIndex') === sourceSlice;
}

// REG-COMMENT-SAVE-RECEIPT: setComment() may have only queued a durable write.
// Confirm the captured workspace before reporting success, without letting
// a late receipt close or update a different editor.
function confirmCommentReceipt(app, sheet, commentAddr, sourceCurrent, feedback, unlock, complete, onConfirmed = null, confirmsPriorEdit = null) {
  const settle = (receipt, primarySaved = false) => {
    unlock();
    const current = sourceCurrent();
    // Primary history and the whole-workspace save indicator have different
    // receipts. The mirror can fail after the actual primary text commits.
    if (current && (receipt === 'saved' || (receipt !== 'stale' && primarySaved && confirmsPriorEdit?.()))) onConfirmed?.();
    if (!sheet.root.isConnected) return;
    if (!current || receipt === 'stale') {
      feedback.textContent = pick('この画面では保存結果を確認できません。', 'The save result could not be confirmed in this view.');
      return;
    }
    if (receipt !== 'saved' && receipt !== 'tab-only') {
      feedback.textContent = app.notes.lastSaveError?.code === 'NOTES_COMMENT_CONFLICT'
        ? pick('別の場所でメモが変更されました。入力中のメモは保存できていません。再度「保存」を押すと確定済みのメモを上書きします。',
          'Another editor changed this comment. Your draft has not been saved. Press Save again to replace the confirmed comment.')
        : String(app.notes.lastSaveError?.code || '').startsWith('ORDINARY_MEMO_JOURNAL_')
          ? pick('通常の保存結果は確認できていません。「保存した名前とメモ」で回復用コピーを確認し、必要ならバックアップしてください。',
            'The ordinary save is not confirmed. Check for separate recovery copies in "Saved names & notes" and keep a backup if needed.')
          : pick('メモはこの画面には反映されていますが、保存できていません。', 'The comment is applied here but has not been saved.');
      return;
    }
    const message = receipt === 'tab-only'
      ? pick('メモを反映しました（このタブのみ）', 'Comment applied in this tab only')
      : pick('保存しました', 'Saved');
    feedback.textContent = message;
    // A parked child can still be reopened from its parent. Never close the
    // parent, or pop a status toast over an unrelated visible screen.
    if (!sheet.root.classList.contains('parked')) complete(receipt);
  };
  const notes = app.notes;
  if (!app.workspace?.confirmEditSave && notes.memoryOnly) {
    settle('tab-only');
    return;
  }
  feedback.textContent = pick('保存中…', 'Saving…');
  // Capture the very same writer queue now, before another edit can change
  // its generation. This is a read of the receipt, not an extra save.
  let primaryReceipt = null;
  if (confirmsPriorEdit && typeof notes.confirmPrimarySave === 'function') {
    try {
      primaryReceipt = Promise.resolve(notes.confirmPrimarySave({commentAddr})).catch(() => {
        recordFallback('tools-base:comment-confirm-primary'); return false;
      });
    } catch { recordFallback('tools-base:comment-confirm-primary'); }
  }
  void (async () => {
    let receipt;
    try {
      if (app.workspace?.confirmEditSave) receipt = await app.workspace.confirmEditSave({commentAddr});
      else receipt = await (primaryReceipt || notes.confirmPrimarySave?.({commentAddr})) ? 'saved' : 'failed';
    }
    catch { recordFallback('tools-base:comment-confirm-save'); receipt = 'failed'; }
    settle(receipt, primaryReceipt ? await primaryReceipt : false);
  })();
}

// A conflict may preserve the local draft while primary storage contains the
// peer's text. An explicit retry then replaces the canonical peer value;
// record that history only after confirmation, not when the retry is queued.
function planCommentHistory(app, addr, after, pending) {
  const prior = app.notes.comment(addr) || '';
  const canonical = typeof app.notes.confirmedComment === 'function'
    ? app.notes.confirmedComment(addr) || '' : prior;
  const conflict = app.notes.lastSaveError?.code === 'NOTES_COMMENT_CONFLICT' && canonical !== prior;
  // A primary write might have succeeded while a mirror receipt failed.
  // Carry the same deferred entry through a subsequent receipt-only retry.
  const deferred = conflict ? { type:'comment', addr, before:canonical, after }
    : pending && pending.after === after && prior === after && canonical === after ? pending : null;
  return { prior, deferred };
}

function recordConfirmedCommentHistory(app, entry) {
  if (entry && entry.before !== entry.after) app.recordUndo?.(entry);
}

function notifyCommentReceipt(app, after, receipt, savedMessage = undefined) {
  if (receipt === 'tab-only') toast(pick('メモを反映しました（このタブのみ）', 'Comment applied in this tab only'));
  else if (after) commentSaved(app, savedMessage);
  else toast(pick('メモを削除しました', 'Comment deleted'));
}

// The store can receive another edit while a sheet still shows the old value.
// Keep the draft and require a second, explicit save against the new value.
function memoEditorGuard(notes, addr) {
  let observed = notes.comment(addr) || '';
  return {
    accepts(after, feedback) {
      const current = notes.comment(addr) || '';
      if (current === observed || current === after) return true;
      observed = current;
      feedback.textContent = pick('他の編集でメモが変わりました。下書きは残っています。上書きするにはもう一度保存してください。',
        'The memo changed in another editor. Your draft is still here. Save again to replace the newer memo.');
      return false;
    },
    // #10290: even a rejected local write changes the live draft. Observe
    // it immediately, never adopt another editor's text on receipt settlement.
    wrote() { observed = notes.comment(addr) || ''; },
  };
}

/** `suggested` fills an empty name field, for example with an inferred name; nothing is saved before 決定. */
export function showRename(app, addr, { suggested = '' } = {}) {
  const sourceCurrent = captureNoteEditorScope(app);
  const confirmationLifetime = new AbortController();
  const sheet = new Sheet(pick('名前を付ける', 'Rename'), { onClose: () => confirmationLifetime.abort() });
  sheet.root.classList.add('sheet-form');
  const cur = app.symbols.nameAt(addr);
  let initialName = app.notes.nameOf(addr) || '';
  let initialComment = app.notes.comment(addr) || '';
  const memoGuard = memoEditorGuard(app.notes, addr);
  sheet.body.append(el('div', 'hint',
    addrHex(addr) + '\n' +
    noteScopeHint(app, pick(
      '判明した内容にその場で名前を付けます。\n命令一覧・関数一覧・呼び出し元まで一括で反映されます。',
      'Assign a custom name here. It updates disassembly, functions, and cross-references immediately.',
    ))));
  if (cur) {
    const curList = list();
    curList.append(kvRow(pick('いまの名前', 'Current name'), readableName(cur)));
    sheet.body.append(curList);
  }

  // Start from the name the reader sees (selected), so a small edit is one
  // keystroke away and typing still replaces it.
  const shownName = initialName || (cur ? readableName(cur) : '');
  const nameIn = input(pick('例: ダメージ計算', 'e.g. calc_damage'), shownName);
  if (suggested && !initialName) nameIn.value = suggested;
  sheet.body.append(field(nameIn, pick('決定', 'Save'), apply));
  sheet.body.append(el('div', 'hint', pick(
    '日本語の名前も使えます。空白や記号を含む名前は表示用ラベルです。疑似Cの関数名にも使う場合は、文字または _ で始め、空白や句読点を避けてください。',
    'Unicode names are supported. Spaces and punctuation make a display label; for a Pseudo-C function name, start with a letter or _ and avoid spaces or punctuation.',
  )));
  const feedback = el('div', 'hint');
  feedback.setAttribute('role', 'status');
  sheet.body.append(feedback);
  function currentEditor() {
    if (!sheet.root.isConnected || sheet.root.classList.contains('parked')) return false;
    if (sourceCurrent()) return true;
    feedback.textContent = pick('編集対象が変わりました。変更は保存していません。', 'The active document changed. No edits were saved.');
    return false;
  }
  nameIn.addEventListener('input', () => { feedback.textContent = ''; nameIn.removeAttribute('aria-invalid'); });
  nameIn.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') apply();
  });
  setTimeout(() => { nameIn.focus(); nameIn.select?.(); }, 50) // clock-ok: UI focus timer;

  const memo = textArea(initialComment, 4);
  sheet.body.append(heading(pick('メモ（覚えておきたいこと）', 'Comment')), memo);
  let pendingMemoHistory = null;
  sheet.body.append(field(null, pick('メモを保存', 'Save comment'), () => {
    if (savingRename || !currentEditor()) return;
    const nextComment = cleanComment(memo.value);
    if (!memoGuard.accepts(nextComment, feedback)) return;
    const history = planCommentHistory(app, addr, nextComment, pendingMemoHistory);
    const saved = app.notes.setComment(addr, memo.value);
    memoGuard.wrote();
    if (!saved) { notePersistenceFailure(app, pick('メモ', 'Comment')); return; }
    pendingMemoHistory = history.deferred;
    if (!history.deferred && nextComment !== history.prior) {
      app.recordUndo?.({ type: 'comment', addr, before: history.prior, after: nextComment });
    }
    initialComment = nextComment;
    savingRename = true;
    nameIn.disabled = memo.disabled = true;
    confirmCommentReceipt(app, sheet, addr, () => sourceCurrent() && (app.notes.comment(addr) || '') === nextComment, feedback, () => {
      savingRename = false;
      nameIn.disabled = memo.disabled = false;
    }, receipt => notifyCommentReceipt(app, nextComment, receipt), () => {
      recordConfirmedCommentHistory(app, pendingMemoHistory);
      pendingMemoHistory = null;
    }, pendingMemoHistory ? () => (app.notes.confirmedComment(addr) || '') === nextComment : null);
  }));

  if (initialName) {
    sheet.body.append(button(pick('付けた名前を消す', 'Remove custom name'), 'tb-btn danger', () => {
      if (savingRename || !currentEditor()) return;
      const saved = app.notes.setName(addr, '');
      app.symbols.rename(addr, '');
      if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
        try { document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr } })); } catch { recordFallback('tools-base:catch_L1365'); /* ignore */ }
      }
      app.viewer.setSymbols(app.symbols);
      app.updateChrome?.();
      if (initialName) {
        app.recordUndo?.({ type: 'name', addr, before: initialName, after: '' });
        initialName = '';
      }
      if (!saved) { notePersistenceFailure(app, pick('名前の削除', 'Name removal')); return; }
      sheet.close();
      toast(pick('元の名前に戻しました', 'Restored original name'));
    }));
  }

  let savingRename = false;
  async function apply(confirmedName = null) {
    if (savingRename) return;
    if (!currentEditor()) return;
    // Keep a prefilled original name intact, even when longer than the user limit.
    let v = nameIn.value.trim();
    const keptOriginal = !initialName && v === shownName && v !== '';
    if (keptOriginal) v = '';
    else {
      const problem = !v ? pick('名前を入力してください。今の名前は変更していません。', 'Enter a name. The current name is unchanged.')
        : v.length > MAX_NAME_LENGTH ? pick(`名前は ${MAX_NAME_LENGTH} 文字分（UTF-16）以内にしてください。`, `Use at most ${MAX_NAME_LENGTH} UTF-16 code units.`)
        : /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v) ? pick('制御文字や文字方向の制御記号は使えません。', 'Control characters and bidirectional overrides are not allowed.')
        : '';
      if (problem) {
        feedback.textContent = problem;
        nameIn.setAttribute('aria-invalid', 'true');
        nameIn.focus();
        return;
      }
      v = cleanName(v);
    }
    // REG-DISPLAY-RENAME (fe-sweep-r3-track-04): aliases can collide in callers.
    if (v && v !== initialName && v !== shownName && confirmedName !== v) {
      const duplicate = app.notes.nameEntries?.().find(e => e.name === v && e.addr !== addr);
      if (duplicate) {
        alertDialog(pick('同じ名前があります', 'Name already in use'), pick(
          `「${v}」は ${addrHex(duplicate.addr)} にも付いています。`,
          `"${v}" is already assigned to ${addrHex(duplicate.addr)}.`), {
          confirmLabel: pick('同じ名前を使う', 'Use the same name'),
          signal: confirmationLifetime.signal,
          onConfirm: () => apply(v),
        });
        return;
      }
    }
    const nextComment = cleanComment(memo.value);
    const commentChanged = nextComment !== initialComment;
    if (commentChanged && !memoGuard.accepts(nextComment, feedback)) return;
    const priorComment = app.notes.comment(addr) || '';
    const savedName = app.notes.setName(addr, v);
    app.symbols.rename(addr, v);
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      try { document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr } })); } catch { recordFallback('tools-base:catch_L1384'); /* ignore */ }
    }
    app.viewer.setSymbols(app.symbols);
    let savedComment = true;
    if (commentChanged) {
      savedComment = app.notes.setComment(addr, memo.value);
      memoGuard.wrote();
      if (priorComment !== nextComment) app.recordUndo?.({ type: 'comment', addr, before: priorComment, after: nextComment });
      initialComment = nextComment;
    }
    app.updateChrome?.();
    if (v !== initialName) {
      app.recordUndo?.({ type: 'name', addr, before: initialName, after: v });
      initialName = v;
    }
    if (!savedName) { notePersistenceFailure(app, pick('名前', 'Name')); return; }
    if (!savedComment) { notePersistenceFailure(app, pick('メモ', 'Comment')); return; }
    if (app.workspace?.confirmEditSave) {
      savingRename = true;
      nameIn.disabled = memo.disabled = true;
      feedback.textContent = pick('保存中…', 'Saving…');
      let receipt;
      try { receipt = await app.workspace.confirmEditSave(); }
      catch { recordFallback('tools-base:rename-confirm-save'); receipt = 'failed'; }
      finally { savingRename = false; nameIn.disabled = memo.disabled = false; }
      if (!sheet.root.isConnected) return;
      if (!sourceCurrent() || receipt === 'stale') {
        feedback.textContent = pick('この画面では保存結果を確認できません。', 'The save result could not be confirmed in this view.');
        return;
      }
      if (receipt !== 'saved') {
        feedback.textContent = receipt === 'tab-only'
          ? pick('名前はこのタブにのみ反映されます。', 'Name applied in this tab only.')
          : pick('名前はこの画面には反映されていますが、保存できていません。', 'The name is applied here but has not been saved.');
        return;
      }
      // Back keeps this sheet as a forward entry. Closing it now would
      // destroy its parent, which may already be the visible screen.
      if (sheet.root.classList.contains('parked')) {
        feedback.textContent = pick('保存しました', 'Saved');
        return;
      }
    }
    sheet.close();
    if (keptOriginal) { if (commentChanged) commentSaved(app); return; }
    toast(v ? pick('「' + v + '」にしました', `Renamed to "${v}"`) : pick('元の名前に戻しました', 'Restored original name'));
  }
}

export function showComment(app, addr) {
  const sourceCurrent = captureNoteEditorScope(app);
  const guardEdit = () => {
    if (!sheet.root.isConnected || sheet.root.classList.contains('parked')) return false;
    if (sourceCurrent()) return true;
    feedback.textContent = pick('編集対象が変わりました。変更は保存していません。', 'The active document changed. No edits were saved.');
    return false;
  };
  const sheet = new Sheet(pick('メモ', 'Comment'));
  sheet.root.classList.add('sheet-form');
  const before = app.notes.comment(addr) || '';
  const memoGuard = memoEditorGuard(app.notes, addr);
  sheet.body.append(el('div', 'hint', addrHex(addr) + '\n' + noteScopeHint(app, pick('この行についてのメモを残します。', 'Attach a note to this address.'))));
  const memo = textArea(before, 5);
  // REG-ORDINARY-COMMENT-AX (ordinary-quality-regressions.browser.mjs):
  // the sheet's accessible title does not name its textarea.
  memo.setAttribute('aria-label', pick('メモ', 'Comment'));
  const feedback = el('div', 'hint');
  feedback.setAttribute('role', 'status');
  memo.addEventListener('input', () => {
    if (!memo.hasAttribute('aria-invalid')) return;
    memo.removeAttribute('aria-invalid');
    feedback.textContent = '';
  });
  let saving = false;
  let pendingMemoHistory = null;
  const saveValue = (value) => {
    if (saving || !guardEdit()) return;
    // REG-ORDINARY-COMMENT-LIMIT (ordinary-quality-regressions.browser.mjs):
    // cleanComment caps at MAX_COMMENT_LENGTH; approving a longer draft would
    // silently discard its tail (potentially half a surrogate pair). Reject
    // before changing the live note, primary save or undo history.
    if (value.length > MAX_COMMENT_LENGTH) {
      feedback.textContent = pick(
        `メモが長すぎます（${value.length} / ${MAX_COMMENT_LENGTH} UTF-16単位）。短くしてから保存してください。`,
        `Comment too long (${value.length} / ${MAX_COMMENT_LENGTH} UTF-16 units). Shorten it before saving.`,
      );
      memo.setAttribute('aria-invalid', 'true');
      memo.focus();
      return;
    }
    memo.removeAttribute('aria-invalid');
    const after = cleanComment(value);
    if (!memoGuard.accepts(after, feedback)) return;
    const history = planCommentHistory(app, addr, after, pendingMemoHistory);
    const saved = app.notes.setComment(addr, value);
    memoGuard.wrote();
    if (!saved) { notePersistenceFailure(app, pick('メモ', 'Comment')); return; }
    memo.value = value;
    pendingMemoHistory = history.deferred;
    if (!history.deferred && after !== history.prior) {
      app.recordUndo?.({ type: 'comment', addr, before: history.prior, after });
    }
    saving = true;
    memo.disabled = true;
    confirmCommentReceipt(app, sheet, addr, () => sourceCurrent() && (app.notes.comment(addr) || '') === after, feedback, () => {
      saving = false;
      memo.disabled = false;
    }, receipt => {
      sheet.close();
      notifyCommentReceipt(app, after, receipt, pick('保存しました', 'Comment saved'));
    }, () => {
      recordConfirmedCommentHistory(app, pendingMemoHistory);
      pendingMemoHistory = null;
    }, pendingMemoHistory ? () => (app.notes.confirmedComment(addr) || '') === after : null);
  };
  const save = () => saveValue(memo.value);
  memo.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      save();
    }
  });
  sheet.body.append(memo);
  const actions = field(null, pick('保存', 'Save'), save);
  if (before) {
    actions.append(button(pick('削除', 'Delete'), 'chip danger', () => saveValue('')));
  }
  sheet.body.append(actions, feedback);
  setTimeout(() => { memo.focus(); memo.select?.(); }, 50) // clock-ok: UI focus timer;
}

// REG-ORDINARY-MEMO-JOURNAL: an independently retained copy is not a
// canonical save receipt. Only explicitly copied, witnessed records may be
// acknowledged. Ordinary notes and legacy sources are never auto-merged or
// modified here; management also exposes inactive copies to free capacity.
function appendOrdinaryMemoRecovery(notes, body, current, refresh, state) {
  if (typeof notes.ordinaryMemoRecoveryRecords !== 'function') return;
  let snapshot;
  const read = (notify=false) => {
    try { return notes.ordinaryMemoRecoveryRecords({notify,readOnly:!notify}); }
    catch { return { records:[], error:{code:'ORDINARY_MEMO_JOURNAL_READ'} }; }
  };
  snapshot = read();
  const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
  const codeOf = error => typeof error === 'string' ? error : error?.code;
  const code = codeOf(snapshot?.error) || codeOf(notes.ordinaryMemoRecoveryError);
  const unreadable = code === 'ORDINARY_MEMO_JOURNAL_READ';
  const activeRecord = r => r.phase === 'confirmed' && r.conflict && !r.superseded;
  const active = records.filter(activeRecord);
  const other = records.filter(r => !activeRecord(r));
  if (!active.length && !records.length && !code) { state.copied.clear(); return; }
  const byId = new Map(records.map(r => [r.id, r.witness]));
  for (const [id,witness] of state.copied) if (byId.get(id) !== witness) state.copied.delete(id);

  const changed = () => {
    refresh(true);
    toast(pick('回復用コピーが変わったか、確認できません。最新のコピーを取り直してください。',
      'The recovery copy changed or could not be verified. Copy the latest record and retry.'));
  };
  const verified = r => {
    const latest = read();
    if (codeOf(latest?.error) === 'ORDINARY_MEMO_JOURNAL_READ') return false;
    return latest?.records?.some(row => row.id === r.id && row.witness === r.witness) === true;
  };
  const addRecord = (parent,r) => {
    const num = records.indexOf(r) + 1;
    const predecessors = r.acknowledgeable === false ||
      (Array.isArray(r.blockedBy) && r.blockedBy.length > 0) ||
      (Array.isArray(r.supersedes) && r.supersedes.some(id => byId.has(id)));
    const label = r.phase !== 'confirmed' ? pick('保存未確認の下書き', 'Unconfirmed draft')
      : r.superseded ? pick('置き換え済みの確認用コピー', 'Superseded recovery copy')
      : r.conflict ? pick('ブラウザの予備保存領域と異なる確定済みコピー', 'Confirmed copy differs from browser fallback storage')
      : pick('ブラウザの予備保存領域と一致するコピー', 'Copy matches browser fallback storage');
    const row = el('div','ordinary-memo-recovery-record');
    const desc = el('div');
    desc.style.overflowWrap = 'anywhere';
    desc.append(el('div',null,pick(`回復用コピー ${num}: ${label}`, `Recovery copy ${num}: ${label}`)));
    if (r.beforeIncomplete === true) desc.append(el('div','hint',pick('変更前のメモは完全には確認できていません。','The previous memo state could not be verified completely.')));
    if (predecessors) desc.append(el('div','hint',pick('このコピーを確認済みにするには、置き換えた古い回復用コピーを先にコピーして確認済みにしてください。','Copy and acknowledge the older recovery copies this record supersedes first.')));
    if (typeof r.after === 'string' && r.after) desc.append(el('div','hint',r.after.slice(0,160)));
    row.append(desc);
    const actions = el('div','chips');
    const ack = button(pick('確認済みにする','Acknowledge copy'),'chip',() => {
      if (!current() || !row.isConnected || state.copied.get(r.id) !== r.witness || !verified(r)) { if (current()) changed(); return; }
      alertDialog(pick('この回復用コピーを削除しますか？','Remove this recovery copy?'),pick(
        'コピーした内容を安全な場所に保存しましたか？確認済みにすると、この回復用コピーだけを削除します。通常のメモと旧保存領域は変更しません。',
        'Have you saved the copied content somewhere safe? Acknowledging removes only this recovery copy. Your current notes and any legacy data are not changed.',
      ), {focusCancel:true,confirmLabel:pick('確認済みとして削除','Remove copied record'),onConfirm:() => {
        if (!current()) return;
        let acknowledged = false;
        try { acknowledged = state.copied.get(r.id) === r.witness && verified(r) && notes.acknowledgeOrdinaryMemoRecovery?.(r.id,r.witness) === true; }
        catch { recordFallback('tools-base:ordinary-memo-recovery-ack'); }
        if (!acknowledged) { changed(); return; }
        state.copied.delete(r.id);
        refresh(true);
      }});
    });
    ack.setAttribute('aria-label',pick(`回復用コピー ${num} を確認済みにする`,`Acknowledge recovery copy ${num}`));
    ack.disabled = unreadable || predecessors || typeof r.witness !== 'string' || state.copied.get(r.id) !== r.witness;
    const copy = button(pick('コピー','Copy'),'chip',async() => {
      if (!current() || !row.isConnected || copy.disabled) return;
      if (typeof r.witness !== 'string' || !verified(r)) { changed(); return; }
      copy.disabled = true;
      // Only the ordinary memo record schema, never a raw project payload.
      const payload = {format:'hex-ordinary-memo-recovery-v1',record:{id:r.id,kind:r.kind,generation:r.generation,key:r.key,
        before:r.before,after:r.after,phase:r.phase,conflict:r.conflict,superseded:r.superseded,
        writer:r.writer,supersedes:r.supersedes,beforeIncomplete:r.beforeIncomplete}};
      let copied = false;
      try { copied = await copyText(JSON.stringify(payload),pick('回復用コピー','Recovery copy')); }
      catch { if (current()) toast(pick('回復用コピーをコピーできませんでした。','Could not copy the recovery record.')); }
      if (!current()) return;
      if (row.isConnected) copy.disabled = false;
      if (!copied) return;
      if (!verified(r)) { changed(); return; }
      state.copied.set(r.id,r.witness);
      if (row.isConnected) ack.disabled = predecessors;
      else refresh();
    });
    copy.setAttribute('aria-label',pick(`回復用コピー ${num} をコピー`,`Copy recovery copy ${num}`));
    copy.disabled = unreadable || typeof r.witness !== 'string';
    actions.append(copy,ack); row.append(actions); parent.append(row);
  };
  // A full recovery journal may contain thousands of records. Bound the
  // rendered controls without hiding any record from manual recovery.
  const addPage = (parent,rows,which) => {
    const pageSize = 40;
    const pages = Math.max(1,Math.ceil(rows.length/pageSize));
    const page = state[which] = Math.min(state[which],pages-1);
    for (const r of rows.slice(page*pageSize,(page+1)*pageSize)) addRecord(parent,r);
    if (pages <= 1) return;
    const controls = el('div','chips');
    const previous = button(pick('前の回復用コピー','Previous recovery copies'),'chip',() => {
      if (current()) { state[which]--; refresh(true); }
    });
    previous.disabled = page === 0;
    const next = button(pick('次の回復用コピー','Next recovery copies'),'chip',() => {
      if (current()) { state[which]++; refresh(true); }
    });
    next.disabled = page === pages-1;
    controls.append(previous,el('span','hint',`${page+1}/${pages}`),next); parent.append(controls);
  };

  if (active.length || code) {
    const warning = noteBox(records.length ? pick(
      '通常の保存内容とは別の回復用コピーがあります。通常の書き出しには含まれません。自動で結合・復元することはありません。',
      'Recovery copies are separate from the current saved notes and are not included in the ordinary export. They are never automatically merged or restored.',
    ) : pick('回復用コピーの状態を確認してください。通常の書き出しとは別に管理され、自動で結合・復元することはありません。',
      'Check the recovery-copy status. Recovery records are separate from ordinary exports and are never automatically merged or restored.'),'warn');
    warning.setAttribute('role','status');
    if (unreadable) warning.append(el('p','hint',pick('回復用コピーを完全に読み取れません。再試行してください。','Could not read all recovery copies. Retry reading them.')));
    if (code === 'ORDINARY_MEMO_JOURNAL_CAPACITY') warning.append(el('p','hint',pick(
      '回復用コピーの容量不足などにより、新しい保存結果は確認できません。必要なコピーを安全な場所に保存してから確認済みにし、保存を再試行してください。',
      'Recovery storage is full or unavailable, so the new save is not confirmed. Save needed copies somewhere safe, acknowledge them, then retry saving.',
    )));
    if (code === 'ORDINARY_MEMO_JOURNAL_PENDING') warning.append(el('p','hint',pick('保存が確認できていない下書きもあります。下書きのコピーは通常の保存済みデータではありません。','Some drafts are unconfirmed. A draft recovery copy is not a confirmed ordinary save.')));
    warning.append(button(pick('回復用コピーを再読み込み','Refresh recovery copies'),'chip',() => {
      if (!current()) return;
      read(true);
      refresh(true);
    }));
    addPage(warning,active,'activePage');
    body.append(warning);
  }
  if (other.length) {
    const details = el('details','ordinary-memo-recovery-management');
    details.open = state.open;
    details.addEventListener('toggle',() => { if (details.isConnected) state.open = details.open; });
    details.append(el('summary',null,pick(`その他の回復用コピーを管理（${other.length}件）`,`Manage other recovery copies (${other.length})`)));
    if (snapshot?.capacity && Number.isFinite(snapshot.capacity.count) && Number.isFinite(snapshot.capacity.limit)) details.append(el('p','hint',pick(
      `回復用コピー ${snapshot.capacity.count}/${snapshot.capacity.limit} 件。手動で削除する場合はコピーして確認済みにしてください。`,
      `${snapshot.capacity.count}/${snapshot.capacity.limit} recovery copies. To remove a retained record manually, copy and explicitly acknowledge it.`,
    )));
    addPage(details,other,'otherPage');
    body.append(details);
  }
}

export function showNotes(app) {
  const current = captureNoteEditorScope(app);
  let retrying = false;
  let unsubNotes = null;
  const journalState = {copied:new Map(),open:false,activePage:0,otherPage:0};
  const legacyCopy = {pending:false,token:null,epoch:0};
  const sheet = new Sheet(pick('保存した名前とメモ', 'Saved names & notes'), {
    onClose: () => { unsubNotes?.(); unsubNotes = null; journalState.copied.clear(); legacyCopy.token=null; legacyCopy.epoch++; },
  });
  const render = () => {
    body.replaceChildren();
    if (!current() || !app.notes.legacyMigrationRecoveryError) {
      if (legacyCopy.token || legacyCopy.pending) legacyCopy.epoch++;
      legacyCopy.token=null;
    }
    if (current() && app.notes.legacyMigrationRecoveryError) {
      // REG-ORDINARY-LEGACY-RECOVERY: ordinary project export contains only
      // the chosen primary. Expose the preserved memo list separately.
      const notes = app.notes;
      const recovery = noteBox(notes.legacyMigrationRecoveryError.code === 'LEGACY_MIGRATION_RECOVERY_READ' ? pick(
        '旧メモの回復状態を確認できません。読み取りを再試行してください。',
        'The legacy memo recovery reminder could not be checked. Retry reading it.',
      ) : pick(
        '旧保存領域のメモは現在の書き出しに含まれません。別にコピーして確認してください。旧メモ一覧にない項目は旧側に存在しない項目です。自動で結合や削除はしません。',
        'The preserved legacy memos are not included in the current export. Copy them separately for comparison. Missing entries are absent in the legacy copy; nothing is automatically merged or deleted.',
      ), 'warn');
      const actions = el('div','chips');
      // REG-ORDINARY-LEGACY-COPY-RECEIPT: reading is only a witness,
      // not evidence the user obtained a copy. A false/rejected clipboard
      // result or another snapshot read must never dismiss the reminder.
      const copyLabel=()=>legacyCopy.pending ? pick('コピー中…','Copying…') : notes.legacyMigrationRecoveryError?.code === 'LEGACY_MIGRATION_RECOVERY_READ'
        ? pick('再試行して旧メモをコピー','Retry and copy legacy memos')
        : pick('旧メモ一覧をコピー','Copy preserved memo list');
      const copy = button(copyLabel(),'chip',async() => {
        if (legacyCopy.pending || !current() || !sheet.root.isConnected) return;
        legacyCopy.pending=true;legacyCopy.token=null;
        const epoch=++legacyCopy.epoch;
        copy.disabled=ack.disabled=true;
        copy.textContent=pick('コピー中…','Copying…');
        const previous = notes.legacyMigrationRecoveryError?.code;
        let backup=null;
        try { backup=notes.legacyMemoRecoveryBackup?.({withWitness:true}); }
        catch { recordFallback('tools-base:legacy-memo-recovery-read'); }
        if (!backup || typeof backup.text!=='string' || !backup.token) {
          legacyCopy.pending=false;
          render();
          if (!notes.legacyMigrationRecoveryError) return;
          toast(pick('旧メモの読み込みを確認できません。旧保存領域を残し、再試行してください。','The legacy memo copy could not be read completely. Leave it intact and retry.'));
          return;
        }
        if (previous !== notes.legacyMigrationRecoveryError?.code) render();
        let copied=false;
        try { copied=await copyText(backup.text,pick('旧メモ一覧','Legacy memo list'))===true; }
        catch { recordFallback('tools-base:legacy-memo-recovery-copy'); }
        finally { legacyCopy.pending=false; }
        if (!current() || !sheet.root.isConnected) return;
        if (copied && epoch===legacyCopy.epoch && notes.legacyMigrationRecoveryError) legacyCopy.token=backup.token;
        if (copy.isConnected && ack.isConnected && previous===notes.legacyMigrationRecoveryError?.code) {
          copy.disabled=false;copy.textContent=copyLabel();ack.disabled=!legacyCopy.token;
        } else render();
        if (!copied) toast(pick('旧メモのコピーを確認できませんでした。もう一度コピーしてください。','The legacy memo copy was not confirmed. Copy it again before dismissing the reminder.'));
        else if (!legacyCopy.token && notes.legacyMigrationRecoveryError) toast(pick('旧メモの回復状態が変わりました。最新のコピーを取り直してください。','The legacy recovery state changed. Copy the latest memos again.'));
      });
      copy.disabled=legacyCopy.pending;
      const ack = button(pick('確認済みにする','Mark recovery handled'),'chip',() => {
        if (legacyCopy.pending || !legacyCopy.token || !current() || !sheet.root.isConnected) return;
        const token=legacyCopy.token;
        alertDialog(pick('回復案内を閉じますか？','Dismiss recovery reminder?'),pick(
          '両方のメモを確認して必要なバックアップを取りましたか？旧保存領域のデータは削除されません。',
          'Have you inspected both copies and kept the backups you need? No data in the legacy copy will be deleted.',
        ), {focusCancel:true,onConfirm:() => {
          if (legacyCopy.pending || !current() || !sheet.root.isConnected) return;
          let acknowledged=false;
          try { acknowledged=legacyCopy.token===token && notes.acknowledgeLegacyMigrationRecovery?.(token)===true; }
          catch { recordFallback('tools-base:legacy-memo-recovery-ack'); }
          legacyCopy.token=null;
          render();
          if (!acknowledged) toast(pick('旧メモの最新のコピーまたは案内の解除を確認できません。旧メモを再度コピーして再試行してください。','Could not verify the latest legacy copy or dismiss its reminder. Copy the legacy memos again and retry.'));
        }});
      });
      ack.disabled=legacyCopy.pending||!legacyCopy.token;
      actions.append(copy,ack);
      recovery.append(actions);body.append(recovery);
    }
    if (current()) appendOrdinaryMemoRecovery(app.notes,body,() => current() && sheet.root.isConnected,
      focus => { render(); if (focus) sheet.root.focus(); },journalState);
    if (app.notes.dirty && !app.notes.memoryOnly) {
      const warning = noteBox(pick(
        '未保存の変更があります。ページを閉じる前に保存を再試行するか、「書き出す」でバックアップしてください。',
        'Some changes have not been saved locally yet. Retry saving or export a backup before closing the page.',
      ), 'warn');
      const retry = el('div', 'chips');
      // #10290 (fe-sweep-r3-track-04): a retry must finish the interrupted
      // restore before attempting a full save or announcing a receipt.
      const retryButton = button(pick('保存を再試行', 'Retry save'), 'chip', async () => {
        if (retrying || !current() || !sheet.root.isConnected) return;
        retrying = retryButton.disabled = true;
        const notes = app.notes;
        let saved = false;
        try {
          if (notes.needsMirrorSeedRecovery) await app._resumePendingDelta?.(notes);
          if (!current() || !sheet.root.isConnected) return;
          if (!notes.needsMirrorSeedRecovery) {
            saved = notes.dirty
              ? await (notes.saveAsync?.() ?? notes.save())
              : await notes.confirmPrimarySave?.();
          }
        } catch { recordFallback('tools-base:notes-retry'); }
        finally { retrying = false; }
        if (!current() || !sheet.root.isConnected) return;
        render();
        if (saved) toast(pick('保存しました', 'Saved'));
        else notePersistenceFailure(app, pick('変更', 'Changes'));
      });
      retryButton.disabled = retrying;
      retry.append(retryButton);
      warning.append(retry);
      body.append(warning);
    }
    const names = app.notes.nameEntries();
    const comments = [];
    if (app.notes?.comments instanceof Map) {
      for (const [k, v] of app.notes.comments) {
        if (!v) continue;
        try { comments.push({ addr: BigInt(k), text: v }); } catch { recordFallback('tools-base:catch_L1465'); /* skip */ }
      }
    }
    body.append(el('div', 'hint', pick(
      '名前 ' + names.length + ' 件、メモ ' + app.notes.commentCount() + ' 件。\n',
      `${names.length} names, ${app.notes.commentCount()} comments.\n`,
    ) + noteScopeHint(app, pick(
      'このブラウザ内（ローカル）に保存されており、外部には送信されません。',
      'Stored locally in this browser (never uploaded).',
    ))));

    const l = list();
    l.append(groupRow(pick('名前', 'Names')));
    if (!names.length) l.append(tapRow(pick('まだありません', 'None yet'), { disabled: true }));
    for (const n of names.slice(0, 300)) {
      l.append(tapRow(n.name, {
        sub: addrHex(n.addr),
        onTap: () => { sheet.close(); app.goToAddress(n.addr, { announce: true }); },
      }));
    }
    body.append(l);

    const cl = list();
    cl.append(groupRow(pick('メモ', 'Comments')));
    if (!comments.length) cl.append(tapRow(pick('まだありません', 'None yet'), { disabled: true }));
    for (const c of comments.slice(0, 300)) {
      const row = tapRow(c.text, {
        sub: addrHex(c.addr),
        onTap: () => { sheet.close(); app.goToAddress(c.addr, { announce: true }); },
      });
      const del = button(pick('削除', 'Delete'), 'chip danger', (e) => {
        e.stopPropagation();
        const prev = app.notes.comment(c.addr) || '';
        if (!app.notes.setComment(c.addr, '')) { notePersistenceFailure(app, pick('メモ', 'Comment')); return; }
        app.recordUndo?.({ type: 'comment', addr: c.addr, before: prev, after: '' });
        render();
        toast(pick('メモを削除しました', 'Comment deleted'));
      });
      del.addEventListener('keydown', (e) => e.stopPropagation());
      row.append(del);
      cl.append(row);
    }
    body.append(cl);

    const chips = el('div', 'chips');
    // Vars, types and structures are also exported/cleared by NoteStore.
    const empty = !(app.notes.count || names.length || comments.length || app.notes.structs?.length);
    const backup = button(pick('書き出す（バックアップ）', 'Export (backup)'), 'chip', () => {
      copyText(app.notes.toJSON(), pick('メモ', 'Notes'));
    });
    backup.disabled = empty;
    chips.append(backup);
    chips.append(button(pick('読み込む', 'Import'), 'chip', () => {
      const sh = new Sheet(pick('読み込む', 'Import notes'));
      sh.body.append(para(pick('書き出した JSON データを貼り付けてください。現在の内容にマージされます。', 'Paste exported JSON. Entries will be merged with your current notes.')));
      const ta = textArea('', 8);
      sh.body.append(ta, field(null, pick('取り込む', 'Import'), () => {
        try {
          const n = app.notes.fromJSON(ta.value);
          if (typeof app._applySymbolRenames === 'function') {
            app._applySymbolRenames(app.notes.nameEntries(), { replace: true });
          } else if (app.symbols && app.symbols !== EMPTY_INDEX) {
            if (typeof app.symbols.renameMany === 'function') app.symbols.renameMany(app.notes.nameEntries(), { replace: true });
            else for (const e of app.notes.nameEntries()) app.symbols.rename(e.addr, e.name);
          }
          app.viewer.setSymbols(app.symbols);
          try { if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { bulk: true } })); } catch { recordFallback('tools-base:catch_L1526'); /* ignore */ }
          app.updateChrome?.();
          closeChildSheet(sh);
          render();
          if (!app.notes.lastMutationSaved) { notePersistenceFailure(app, pick('取り込み', 'Import')); return; }
          toast(pick(n + ' 件を取り込みました', `Imported ${n} items`));
        } catch (err) { alertDialog(pick('読み込めません', 'Import failed'), userError(err, pick('形式が正しくありません。書き出した JSON 形式であることを確認してください。', 'Check the JSON format.'))); }
      }));
    }));
    const clear = button(pick('すべて削除', 'Clear all'), 'chip danger', () => {
      alertDialog(
        pick('すべて削除しますか？', 'Clear all notes?'),
        pick('このファイルに付けた名前とメモをすべて削除します。この操作は元に戻せません。', 'Delete all custom names and comments for this file? This cannot be undone.'),
        {
          confirmLabel: pick('削除', 'Clear'),
          onConfirm: () => {
            if (typeof app._applySymbolRenames === 'function') {
              app._applySymbolRenames([], { replace: true });
            } else if (app.symbols && app.symbols !== EMPTY_INDEX) {
              if (typeof app.symbols.renameMany === 'function') app.symbols.renameMany([], { replace: true });
              else for (const e of app.notes.nameEntries()) app.symbols.rename(e.addr, '');
            }
            const saved = app.notes.clear();
            app.clearUndoHistory?.();
            app.viewer.setSymbols(app.symbols);
            try { if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { bulk: true } })); } catch { recordFallback('tools-base:catch_L1551'); /* ignore */ }
            app.updateChrome?.();
            render();
            if (!saved) { notePersistenceFailure(app, pick('全消去', 'Clear all')); return; }
            toast(pick('削除しました', 'Cleared'));
          },
        },
      );
    });
    clear.disabled = empty;
    chips.append(clear);
    if (empty) body.append(el('p', 'hint', pick('書き出し・削除する項目はありません。', 'There are no entries to export or clear.')));
    body.append(chips);
  };
  const body = el('div');
  sheet.body.append(body);
  const unsub = app.notes?.subscribe?.(() => render());
  unsubNotes = typeof unsub === 'function' ? unsub : null;
  render();
}

/* ══════════════════════════════════════════════════════════
   パッチ
   ══════════════════════════════════════════════════════════ */

function instructionPatchCapability(app) {
  const architecture = String(app?.store?.get?.('architecture') || '').toLowerCase();
  const supported = instructionPatchArchitectureSupported(architecture);
  return {
    architecture, supported,
    reason: supported ? null : pick(
      `この CPU（${architecture || '不明'}）の命令パッチにはまだ対応していません。`,
      `Instruction patching is not yet supported for this CPU (${architecture || 'unknown'}).`,
    ),
  };
}

function patchRegionForAddress(app, addr) {
  const hasOwnerResolver = typeof app?.executableRegionFor === 'function' || typeof app?.regionForAddress === 'function';
  const owner = app?.executableRegionFor?.(addr) ?? app?.regionForAddress?.(addr) ?? null;
  if (owner) return owner.exec === false ? null : owner;
  return hasOwnerResolver ? null : app?.codeRegion?.() ?? null;
}

export function showPatches(app, targetAddr = null) {
  const sheet = new Sheet(t('patches.title'), { size: 'wide' });
  sheet.root.classList.add('patch-manager');
  sheet.body.append(el('div', 'hint', t('patches.hint')));

  const body = el('div');
  const render = () => {
    body.replaceChildren();
    const capability = instructionPatchCapability(app);
    const all = typeof app.patches.listAll === 'function'
      ? app.patches.listAll()
      : app.patches.list().map((it) => Object.assign(Object.create(null), it, { enabled: true }));
    const activeCount = app.patches.size;

    /* いちばん使う操作を上にまとめる（散らばっていたボタンを 1 か所に） */
    const chips = el('div', 'chips patch-toolbar');
    // Assembler patching needs a supported architecture; hex byte patching only
    // needs a loaded file, so the entry points stay open for either.
    let patchEntryAvailable = false;
    if (capability.supported === true) patchEntryAvailable = true;
    else if (app?.store?.get?.('file') || (app?.store?.get?.('regions')?.length > 0)) patchEntryAvailable = true;
    if (patchEntryAvailable) {
      if (targetAddr != null) {
        chips.append(button(t('patches.here', { addr: addrHex(targetAddr) }), 'chip strong', () => {
          showPatchEditor(app, targetAddr, null, { onChange: render });
        }));
      }
      chips.append(button(t('patches.byAddress'), 'chip', () => {
        const sh = new Sheet(t('patches.chooseAddress'));
        const a = input('0x100004000', targetAddr != null ? addrHex(targetAddr) : undefined);
        const goAddr = () => {
          let addr;
          const raw = a.value.trim();
          if (!raw) { toast(t('patches.invalidAddress')); return; }
          try { addr = BigInt(raw); } catch { toast(t('patches.invalidAddress')); return; }
          closeChildSheet(sh);
          showPatchEditor(app, addr, null, { onChange: render });
        };
        a.addEventListener('keydown', (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') { e.preventDefault(); goAddr(); }
        });
        sh.body.append(para(t('patches.addressHint')), field(a, t('btn.next'), goAddr));
        setTimeout(() => { a.focus(); a.select?.(); }, 50) // clock-ok: UI focus timer;
      }));
    } else {
      body.append(noteBox(capability.reason));
    }
    if (activeCount) chips.append(button(t('patches.export', { activeCount }), 'chip strong', () => savePatched(app)));
    body.append(chips);

    const l = list();
    l.append(groupRow(t('patches.count', { total: all.length, activeCount })));
    if (!all.length) l.append(tapRow(t('patches.empty'), { disabled: true, sub: t('patches.emptyHint') }));
    for (const it of all) {
      const where = it.addr != null ? addrHex(it.addr) : '+0x' + it.offset.toString(16);
      const fn = it.addr != null ? (app.symbols?.label?.(BigInt(it.addr)) || '') : '';
      const row = tapRow(where + '  ' + (it.text || hexOf(it.after)), {
        mono: true,
        sub: (fn ? fn + '\n' : '') + hexOf(it.before) + '  →  ' + hexOf(it.after),
        tag: it.enabled ? t('patches.on') : t('patches.off'),
        tagClass: it.enabled ? 'patch-on' : 'patch-off',
        onTap: () => {
          const rect = row.getBoundingClientRect?.();
          const mx = rect ? Math.round(rect.left + rect.width / 2) : window.innerWidth / 2;
          const my = rect ? Math.round(rect.bottom + 4) : 200;
          menu([
            { label: it.enabled ? t('patches.disable') : t('patches.enable'), action: () => toggle(it) },
            { label: t('patches.jump'), disabled: it.addr == null, action: () => { sheet.close(); if (it.addr != null) app.goToAddress(it.addr, { announce: true }); } },
            { label: t('patches.edit'), disabled: it.addr == null || !it.enabled, action: () => { if (it.addr != null) showPatchEditor(app, BigInt(it.addr), null, { onChange: render }); } },
            { label: t('patches.undo'), action: () => { app.patches.remove(it.offset); app.recordUndo?.({ type: 'patch', action: 'remove', offset: it.offset, before: it, after: null, meta: { addr: it.addr, text: it.text } }); app.store?.set?.({ patches: app.patches.size }); render(); toast(t('patches.undone')); } },
          ], mx, my);
        },
      });
      if (!it.enabled) row.classList.add('patch-parked');
      l.append(row);
    }
    body.append(l);

    const more = el('div', 'chips patch-toolbar');
    if (all.length) {
      const anyOff = all.some((it) => !it.enabled);
      if (typeof app.patches.setEnabled === 'function') {
        more.append(button(anyOff ? t('patches.enableAll') : t('patches.disableAll'), 'chip', () => {
          let failed = 0;
          const changes = [];
          for (const it of all) {
            const beforeEnabled = Boolean(it.enabled);
            if (beforeEnabled === anyOff) continue;
            try {
              if (app.patches.setEnabled(it.offset, anyOff)) {
                changes.push({ offset: it.offset, beforeEnabled, afterEnabled: anyOff });
              }
            } catch { failed++; }
          }
          if (changes.length) {
            app.recordUndo?.({ type: 'patch-toggle', changes });
          }
          app.store?.set?.({ patches: app.patches.size });
          render();
          if (failed) toast(t('patches.overlaps', { failed }));
        }));
      }
      more.append(button(t('patches.save'), 'chip', () => savePatchFile(app, all)));
      more.append(button(t('patches.copyOffsets'), 'chip', () => copyText(formatPatchList(all, { imageBase: patchImageBase(app) }), t('patches.offsets'))));
    }
    more.append(button(t('patches.load'), 'chip', () => loadPatchFile(app, render)));
    if (all.length) {
      more.append(button(t('patches.clear'), 'chip danger', () => {
        alertDialog(
          t('patches.confirmClear'),
          t('patches.clearWarning', { total: all.length }),
          {
            confirmLabel: t('patches.clear'),
            onConfirm: () => {
              app.patches.clear();
              app.clearUndoHistory?.();
              app.store?.set?.({ patches: app.patches.size });
              render();
              toast(t('patches.cleared'));
            },
          },
        );
      }));
    }
    body.append(more);
    const fmt = patchFileFormat(app);
    if (fmt === 'macho') {
      body.append(noteBox(t('patches.signing')));
    }
  };

  function toggle(it) {
    const beforeEnabled = Boolean(it.enabled);
    const afterEnabled = !beforeEnabled;
    try {
      app.patches.setEnabled(it.offset, afterEnabled);
    } catch (err) {
      alertDialog(t('patches.cannotEnable'), userError(err, t('patches.overlap')));
      return;
    }
    app.recordUndo?.({
      type: 'patch-toggle',
      changes: [{ offset: it.offset, beforeEnabled, afterEnabled }],
      meta: { addr: it.addr, text: it.text },
    });
    app.store?.set?.({ patches: app.patches.size });
    render();
    toast(beforeEnabled ? t('patches.disabled') : t('patches.enabled'));
  }

  sheet.body.append(body);
  render();
}

function patchFileFormat(app) {
  const info = app?.store?.get?.('fileInfo');
  return String(
    info?.formatId
    || info?.capability?.format
    || app?.currentSlice?.()?.capability?.format
    || info?.detection?.formatId
    || ''
  ).toLowerCase();
}

function patchImageBase(app) {
  try {
    const textVM = app.currentSlice?.()?.info?.textVM;
    return textVM != null ? BigInt(textVM) : null;
  } catch { return null; }
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000) // clock-ok: blob URL cleanup timer;
}

function savePatchFile(app, entries) {
  const file = app.store.get('file');
  const text = serializePatchFile(entries, { fileName: file?.name || null, fileSize: file?.size ?? null, architecture: app.store.get('architecture') || null });
  try {
    downloadBlob(new Blob([text], { type: 'application/json' }), (file?.name || 'binary') + '.hexpatch.json');
    toast(pick('パッチファイルを保存しました', 'Patch file saved'));
  } catch (err) {
    alertDialog(pick('保存できません', 'Cannot save'), userError(err, pick('ブラウザの保存設定を確認してください。', 'Check your browser download settings.')));
  }
}

function loadPatchFile(app, render) {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = '.json,application/json';
  picker.addEventListener('change', async () => {
    const chosen = picker.files && picker.files[0];
    if (!chosen) return;
    const snap = captureAppEpoch(app);
    let parsed;
    try { parsed = parsePatchFile(await chosen.text()); } catch { parsed = { ok: false, error: 'read-failed' }; }
    if (!isAppEpochCurrent(app, snap)) return;
    if (!parsed.ok) { alertDialog(pick('読み込めません', 'Cannot load'), pick('Hex のパッチファイルではないか、破損しています。', 'Not a Hex patch file, or it is damaged.') + '\n(' + parsed.error + ')'); return; }
    const file = app.store.get('file');
    let added = 0;
    const skipped = [];
    for (const entry of parsed.entries) {
      const at = Number(entry.offset);
      try {
        if (!file || !Number.isSafeInteger(at) || at + entry.before.length > file.size) throw new Error('range');
        const actual = new Uint8Array(await file.slice(at, at + entry.before.length).arrayBuffer());
        if (!isAppEpochCurrent(app, snap)) return;
        if (actual.length !== entry.before.length || actual.some((b, i) => b !== entry.before[i])) throw new Error('mismatch');
        const meta = { addr: entry.addr, text: entry.text };
        if (entry.source) meta.source = entry.source;
        if (entry.enabled === false && typeof app.patches.addDisabled === 'function') app.patches.addDisabled(entry.offset, entry.before, entry.after, meta);
        else app.patches.add(entry.offset, entry.before, entry.after, meta);
        added++;
      } catch {
        skipped.push('+0x' + entry.offset.toString(16));
      }
    }
    app.store?.set?.({ patches: app.patches.size });
    render();
    if (skipped.length) {
      alertDialog(pick('一部を読み込めませんでした', 'Some patches were skipped'), pick(
        `${added} 件を読み込みました。${skipped.length} 件は元のバイト列の不一致・範囲外・重複のためスキップしました:\n${skipped.slice(0, 20).join(', ')}`,
        `Loaded ${added}. Skipped ${skipped.length} because the original bytes differ, the offset is out of range, or it overlaps:\n${skipped.slice(0, 20).join(', ')}`,
      ));
    } else {
      toast(pick(`${added} 件のパッチを読み込みました`, `Loaded ${added} patches`));
    }
  });
  picker.click();
}

async function instructionAt(app, addr) {
  if (!instructionPatchCapability(app).supported) return null;
  const region = patchRegionForAddress(app, addr);
  if (!region) return null;
  const file = app.store.get('file');
  if (validatePatchRange(region, addr, 4, file && file.size, true).error) return null;
  const row = app.viewer?.rowOfAddress ? app.viewer.rowOfAddress(addr) : null;
  if (row == null) {
    // Variable-length ISA: ask the architecture backend for an instruction at
    // this exact address rather than manufacturing a 4-byte row.
    const decoded = await app.backend.disassembleAt(addr, { length: 32 });
    const hit = decoded?.instructions?.find((i) => i.address === addr || BigInt(i.address ?? -1) === addr);
    return hit ? { mnemonic: hit.mnemonic || hit.mn || '', operands: hit.operands || hit.opStr || '', address: addr } : null;
  }
  const chunk = Math.floor(row / 1024);
  try {
    const e = await app.backend.fetchChunk(region.id, chunk, true);
    const k = row - chunk * 1024;
    return { mnemonic: e.mn ? e.mn[k] : '', operands: e.ops ? e.ops[k] : '', address: addr, bytes: e.bytes?.slice(k * 4, k * 4 + 4) };
  } catch { return null; }
}

export async function showPatchEditor(app, addr, insnArg, options = {}) {
  const snap = captureAppEpoch(app);
  const onChange = typeof options?.onChange === 'function' ? options.onChange : null;
  const sheet = new Sheet(pick('命令を書き換える', 'Patch instruction'), { size: 'wide' });
  sheet.root.classList.add('patch-studio');
  const capability = instructionPatchCapability(app);
  const asmSupported = capability.supported === true;
  if (!asmSupported) {
    sheet.body.append(noteBox(pick(
      `${capability.reason} 16 進バイト編集とクイックパッチは利用できます。`,
      `${capability.reason} Hex byte editing and quick patches remain available.`,
    )));
  }
  let normalizedAddr = null;
  if (typeof addr === 'bigint') {
    normalizedAddr = addr;
  } else if (typeof addr === 'number' && Number.isSafeInteger(addr)) {
    normalizedAddr = BigInt(addr);
  } else if (typeof addr === 'string' && addr.trim()) {
    try { normalizedAddr = BigInt(addr.trim()); } catch { normalizedAddr = null; }
  }
  if (normalizedAddr == null) {
    sheet.body.append(noteBox(pick('アドレスが不正です。', 'Invalid address.')));
    return;
  }
  addr = normalizedAddr;
  const region = patchRegionForAddress(app, addr);
  if (!region) { sheet.body.append(noteBox(pick('コードのセクションが見つかりません。', 'Code section not found.'))); return; }
  const file = app.store.get('file');
  const range = validatePatchRange(region, addr, asmSupported ? 4 : 1, file && file.size, asmSupported);
  if (range.error) { sheet.body.append(noteBox(pick(range.error, range.errorEn || range.error))); return; }
  const fileOffset = range.fileOffset;
  const activePatch = app.patches?.at?.(fileOffset)
    || app.patches?.byAddress?.(addr)
    || (app.patches?.list?.() || []).find((it) => fileOffset >= it.offset && fileOffset < it.offset + BigInt(it.after.length))
    || null;
  // The viewer shows patched text on patched rows; the editor always starts
  // from the original instruction so "before" stays truthful.
  const safeInstructionAt = (at) => instructionAt(app, at).catch(() => null);
  const original = activePatch || !insnArg?.bytes ? await safeInstructionAt(addr) : null;
  const insn = activePatch ? original || insnArg : insnArg || original;
  const context = asmSupported ? await loadPatchContext(app, addr) : null;
  if (!isAppEpochCurrent(app, snap, sheet)) return;

  const fnRange = editedFunction(app.symbols, addr);
  const fnLabel = prettyName(app.symbols?.label?.(addr)) || null;
  sheet.body.append(el('div', 'hint mono patch-where', addrHex(addr) + (fnLabel ? '  ·  ' + fnLabel : '') + pick('  ·  ファイル +0x', '  ·  file +0x') + fileOffset.toString(16)));
  if (insn) {
    const b = block(pick('いまの命令', 'Current instruction'));
    b.append(el('div', 'bigval mono', (insn.mnemonic + ' ' + insn.operands).trim()));
    try {
      b.append(el('div', 'hint', brief(insn.mnemonic, insn.operands, lang(), { address: addr })));
    } catch { recordFallback('tools-base:catch_L1909'); /* 説明が作れなくても続ける */ }
    sheet.body.append(b);
  }

  // REG-PATCH-SHARED (tests/ui/patch-editor-safety.browser.mjs): one edit changes
  // the function for every caller, which the editor never mentioned.
  let callers = [];
  try { callers = (fnRange?.start != null && app.program?.callersOf?.(BigInt(fnRange.start), 100)) || []; } catch { recordFallback('tools-base:patch-callers'); }
  if (callers.length > 1) {
    const count = callers.length >= 100 ? pick('100 か所以上', '100 or more places') : pick(`${callers.length} か所`, `${callers.length} places`);
    sheet.body.append(el('div', 'hint patch-callers', pick(`この関数は ${count}から呼ばれています。書き換えは、そのすべてに効きます。`,
      `This function is called from ${count}. The edit applies to all of them.`)));
  }
  const related = el('div', 'patch-related');
  sheet.body.append(related);
  if (asmSupported) void showRelatedInstructions();

  if (activePatch) {
    const activeBlock = block(pick('適用中のパッチ', 'Active patch'));
    activeBlock.append(el('div', 'bigval mono patch-active-text', activePatch.text || hexOf(activePatch.after)));
    activeBlock.append(el('div', 'hint mono', hexOf(activePatch.before) + '  →  ' + hexOf(activePatch.after)));
    const undoBar = el('div', 'chips');
    undoBar.append(button(pick('元に戻す（Undo）', 'Undo patch'), 'chip danger', () => {
      app.patches.remove(activePatch.offset);
      app.recordUndo?.({ type: 'patch', action: 'remove', offset: activePatch.offset, before: activePatch, after: null, meta: { addr: activePatch.addr, text: activePatch.text } });
      app.store?.set?.({ patches: app.patches.size });
      onChange?.();
      closeChildSheet(sheet);
      toast(pick('パッチを元に戻しました', 'Patch undone'));
    }));
    activeBlock.append(undoBar);
    sheet.body.append(activeBlock);
  }

  const regionRem = Number(region.size - (addr - region.vmAddr));
  const fileRem = file && Number.isFinite(Number(file.size)) ? Number(BigInt(file.size) - fileOffset) : regionRem;
  const fnRem = fnRange && fnRange.end != null && BigInt(fnRange.end) > addr ? Number(BigInt(fnRange.end) - addr) : regionRem;
  const availableBytes = Math.max(0, Math.min(regionRem, fileRem, fnRem));

  const atFunctionStart = startsFunction(app.symbols, addr);
  const arch = String(app?.store?.get?.('architecture') || app?.store?.get?.('fileInfo')?.arch || '').toLowerCase();

  /* ワンタップの書き換え（Never / Always / Invert branch など）。表示はエディタの下。 */
  const quick = patchQuickActions(insn, { addr, availableBytes, atFunctionStart, arch });
  const l = list();
  l.append(groupRow(pick('よく使う書き換え（1 タップで登録）', 'Quick patches (one tap)')));
  for (const s of quick) {
    l.append(tapRow(s.label, { sub: s.detail === s.text ? '→ ' + s.text : s.detail + '\n→ ' + s.text, mono: false, onTap: () => (s.hex ? applyRawHex(s.text) : apply(s.text)) }));
  }

  /* 自分で書く — 打つそばから組み立てて、前 → 後 を見せる */
  sheet.body.append(heading(pick('命令を入力', 'Assemble (live)')));
  const preferHex = !asmSupported || options?.mode === 'hex' || (!options?.mode && app?.viewer?.mode === 'hex');
  let mode = activePatch && typeof activePatch.text === 'string' && isHexBytes(activePatch.text) && !activePatch.source ? 'hex' : (preferHex ? 'hex' : 'asm');
  const modeBar = el('div', 'chips patch-mode');
  const asmModeBtn = button(pick('アセンブリ', 'Assembly'), 'chip', () => setMode('asm'));
  const hexModeBtn = button(pick('16 進', 'Hex'), 'chip', () => setMode('hex'));
  if (!asmSupported) asmModeBtn.disabled = true;
  modeBar.append(asmModeBtn, hexModeBtn);
  sheet.body.append(modeBar);

  const seed = typeof options?.seedText === 'string' && options.seedText.trim()
    ? options.seedText.split(';').map((x) => x.trim()).filter(Boolean).join('\n')
    : editorSeedText(insn, activePatch);
  const src = textArea(mode === 'hex' ? (activePatch ? hexOf(activePatch.after) : '') : seed, 3);
  src.classList.add('patch-src');
  src.setAttribute('aria-label', pick('書き換える命令', 'Patch source'));
  sheet.body.append(src);
  const syntaxBox = el('div', 'patch-syntax');
  const status = el('div', 'patch-status hint');
  const preview = el('div', 'patch-preview mono');
  const warnBox = el('div', 'patch-warnings');
  sheet.body.append(syntaxBox, status, preview, warnBox);

  const actions = el('div', 'chips patch-actions');
  const applyBtn = button(pick('適用する', 'Apply'), 'chip strong', () => applyEditor());
  const resetBtn = button(pick('元の命令に戻す', 'Reset to original'), 'chip', () => {
    src.value = mode === 'hex' ? '' : editorSeedText(insn, null);
    refresh();
  });
  actions.append(applyBtn, resetBtn);
  const totalPatches = app.patches?.totalSize ?? app.patches?.size ?? 0;
  if (totalPatches > 0) actions.append(button(pick(`すべてのパッチ（${totalPatches}）`, `All patches (${totalPatches})`), 'chip', () => showPatches(app, addr)));
  sheet.body.append(actions);
  // One-tap list sits right under the editor: the live preview stays in view
  // for typing, and the common edits are one scroll away for beginners.
  sheet.body.append(l);
  const patchHelp = el('div', 'hint');
  patchHelp.append(el('span', 'inline-patch-keys', pick('Enter で適用、Shift+Enter で改行。', 'Enter applies the patch. Shift+Enter adds a line. ')));
  patchHelp.append(el('span', null, pick(
    '命令は改行か「;」で区切ります。// 以降はコメントです。飛び先にはアドレスか関数名を指定できます。',
    'Separate instructions with new lines or a semicolon. // starts a comment. Use an address or symbol name for a branch target.',
  )));
  sheet.body.append(patchHelp);
  if (asmSupported) sheet.body.append(disclosure(pick('書ける命令の一覧', 'Supported instructions'), /** @type {any} */ ({
    build: (body) => {
      body.append(para(ARM64_PATCH_MNEMONICS.join('  '), 'mono'));
      const ex = list();
      for (const sample of ['mov w0, #1\nret', 'cmp w0, #0\ncset w0, eq', 'ldr x0, [sp, #8]', 'stp x29, x30, [sp, #-16]!', 'bl 0x' + addr.toString(16)]) {
        ex.append(tapRow(sample.replace(/\n/g, '; '), { mono: true, onTap: () => { setMode('asm'); src.value = sample; refresh(); src.focus?.(); } }));
      }
      body.append(ex);
    },
  })));

  const resolveSymbol = symbolResolver(app);

  // Seed before rendering. An async loader with nothing to await used to
  // re-enter refresh() and append the same preview twice (REG-UI-10172-PATCH).
  const originals = insn ? [original || insn] : [];
  let originalsFetching = false;
  const ensureOriginals = async (count) => {
    if (originalsFetching || originals.length >= Math.min(64, count)) return;
    originalsFetching = true;
    try {
      while (originals.length < count && originals.length < 64) {
        const at = addr + BigInt(originals.length * 4);
        const next = await safeInstructionAt(at);
        if (!isAppEpochCurrent(app, snap, sheet)) return;
        originals.push(next);
      }
    } finally {
      originalsFetching = false;
    }
    refresh();
  };

  let candidate = null;
  function setMode(next) {
    if (next === 'asm' && !asmSupported) return;
    if (next === mode) return;
    if (candidate?.ok) src.value = next === 'hex' ? hexOf(candidate.bytes) : (candidate.lines || []).filter(Boolean).join('\n');
    mode = next;
    refresh();
  }
  function refresh() {
    if (mode === 'asm' && !asmSupported) mode = 'hex';
    asmModeBtn.setAttribute('aria-pressed', String(mode === 'asm'));
    hexModeBtn.setAttribute('aria-pressed', String(mode === 'hex'));
    src.placeholder = mode === 'hex' ? (asmSupported ? '1F 20 03 D5' : '90 / 31 C0 C3') : pick('例: mov w0, #1 ⏎ ret', 'e.g. mov w0, #1 ⏎ ret');
    candidate = buildPatchInput(mode, src.value, addr, { resolveSymbol, alignment: asmSupported ? 4 : 1 });
    renderSyntax();
    preview.replaceChildren();
    warnBox.replaceChildren();
    if (!candidate.ok) {
      status.className = 'patch-status ' + (candidate.empty ? 'hint' : 'patch-error');
      status.textContent = candidate.error;
      applyBtn.disabled = true;
      return;
    }
    applyBtn.disabled = false;
    const n = candidate.bytes.length / 4;
    status.className = 'patch-status patch-ok';
    status.textContent = asmSupported && candidate.bytes.length % 4 === 0
      ? pick(`${n} 命令 · ${candidate.bytes.length} バイト`, `${n} instruction${n === 1 ? '' : 's'} · ${candidate.bytes.length} bytes`)
      : pick(`${candidate.bytes.length} バイト`, `${candidate.bytes.length} byte${candidate.bytes.length === 1 ? '' : 's'}`);
    if (originals.length < n) ensureOriginals(n);
    const plan = planPatchPreview({ addr, bytes: candidate.bytes, lines: candidate.lines, originals, availableBytes, functionEnd: fnRange?.end ?? null, context, statements: candidate.statements ?? null });
    if (!activePatch && plan.rows.length && plan.rows.every(row => row.unchanged)) {
      applyBtn.disabled = true;
      status.textContent = pick('変更はありません。', 'No changes.');
      for (const w of plan.warnings) {
        if (w.level !== 'info') warnBox.append(el('div', 'patch-warn ' + w.level, w.text));
      }
      return;
    }
    const head = el('div', 'patch-row patch-row-head');
    head.append(el('span', 'patch-addr', pick('アドレス', 'Address')), el('span', 'patch-before', pick('前', 'Before')), el('span', 'patch-after', pick('後', 'After')), el('span', 'patch-hex', pick('バイト', 'Bytes')));
    preview.append(head);
    for (const row of plan.rows) {
      const r = el('div', 'patch-row' + (row.unchanged ? ' same' : ''));
      r.append(el('span', 'patch-addr', addrHex(row.address)), el('span', 'patch-before', row.before), el('span', 'patch-after', row.after), el('span', 'patch-hex', row.hex));
      if (row.explain) r.append(el('span', 'patch-explain', row.explain));
      preview.append(r);
    }
    for (const w of plan.warnings) warnBox.append(el('div', 'patch-warn ' + w.level, w.text));
  }
  /* いま書いている行の「書き方の見本」と、命令名の候補（タップで入る） */
  function currentLine() {
    const v = src.value;
    const pos = typeof src.selectionStart === 'number' ? src.selectionStart : v.length;
    const start = v.lastIndexOf('\n', pos - 1) + 1;
    const end = v.indexOf('\n', pos);
    return { text: v.slice(start, end < 0 ? v.length : end), start, end: end < 0 ? v.length : end };
  }
  function renderSyntax() {
    syntaxBox.replaceChildren();
    if (mode !== 'asm') return;
    const line = currentLine();
    const help = arm64SyntaxHelp(line.text.split(';').pop());
    for (const word of help.completions) {
      syntaxBox.append(button(word, 'chip patch-complete', () => {
        const v = src.value;
        const before = v.slice(0, line.start) + line.text.replace(/[^\s;]*$/, word + ' ');
        src.value = before + v.slice(line.end);
        try { src.setSelectionRange(before.length, before.length); } catch { recordFallback('tools-base:catch_L2081'); /* old engines */ }
        src.focus?.();
        refresh();
      }));
    }
    for (const [form, ja, en] of help.forms) {
      const f = el('div', 'patch-form');
      f.append(el('span', 'mono', form), el('span', 'patch-form-note', pick(ja, en)));
      syntaxBox.append(f);
    }
  }
  src.addEventListener('input', () => refresh());
  src.addEventListener('keyup', (e) => { if (e.key && e.key.startsWith('Arrow')) renderSyntax(); });
  src.addEventListener('click', () => renderSyntax());
  src.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !globalThis.matchMedia?.('(pointer: coarse)')?.matches) {
      e.preventDefault();
      if (!applyBtn.disabled) applyEditor();
    }
  });
  refresh();

  /* 値を計算する命令と、その値を保存する命令を行き来できるようにする。 */
  async function showRelatedInstructions() {
    const site = typeof options?.valueSite === 'bigint' ? options.valueSite : addr;
    const start = await patchStart(app, site, options?.argument).catch(() => null);
    // Which argument of an arbitrary call matters is only known from an answer.
    if (!start || (site === addr && (start.producer == null || (start.call && options?.valueSite == null))) || !isAppEpochCurrent(app, snap, sheet)) return;
    const rows = list();
    const row = async (at, label) => {
      if (at == null || at === addr) return;
      const found = await safeInstructionAt(at);
      if (!found || !isAppEpochCurrent(app, snap, sheet)) return;
      rows.append(tapRow(label, { sub: addrHex(at) + '  ' + (found.mnemonic + ' ' + found.operands).trim(), right: '›', onTap: () => {
        closeChildSheet(sheet);
        showPatchEditor(app, at, null, { ...options, valueSite: site });
      } }));
    };
    await row(start.producer, pick('値を計算する命令', 'Calculates the value'));
    if (site !== addr) await row(site, start.call ? pick('値を保存する処理を呼ぶ命令', 'Calls the code that stores it') : pick('値を書き込む命令', 'Writes the value'));
    if (rows.children.length) related.append(rows);
  }

  function applyEditor() {
    if (mode === 'asm' && !capability.supported) { toast(capability.reason); return; }
    candidate = buildPatchInput(mode, src.value, addr, { resolveSymbol, alignment: asmSupported ? 4 : 1 });
    if (!candidate.ok) { refresh(); toast(candidate.error); return; }
    const kind = candidate.kind;
    const text = kind === 'hex' ? hexOf(candidate.bytes) : candidate.lines.join('; ');
    commit(candidate.bytes, text, { rawHex: kind === 'hex' && !asmSupported, lines: kind === 'asm' ? candidate.lines : null, source: kind === 'asm' ? src.value.trim() : null, statements: candidate.statements ?? null });
  }

  function applyRawHex(text) {
    const bytes = parseHexBytes(text);
    if (!bytes || !bytes.length) { toast(pick('16進バイトの形式が不正です', 'Invalid hex bytes')); return; }
    commit(bytes, text, { rawHex: true });
  }

  async function apply(text) {
    if (!capability.supported) { toast(capability.reason); return; }
    const built = assemble(text, addr);
    if (built.error) { alertDialog(pick('組み立てられません', 'Assembly error'), pick(built.error, built.errorEn || built.error)); return; }
    commit(built.bytes, built.lines.join('; '), { lines: built.lines });
  }

  let committing = false;
  async function commit(bytes, text, { rawHex = false, lines = null, source = null, statements = null } = {}) {
    if (committing) return;
    committing = true;
    try {
      const staged = await stageInstructionPatch(app, { addr, region, bytes, text, rawHex, lines, source, statements, confirm: confirmHazards, replacing: activePatch, snap, sheet });
      if (staged.stale || staged.hazards) return;
      if (!staged.ok) { alertDialog(pick('登録できません', 'Cannot stage patch'), staged.error); return; }
      onChange?.();
      closeChildSheet(sheet);
      toast(pick('書き換えを登録しました（エミュレータでそのまま試せます）', 'Patch staged (ready to test in the emulator)'));
    } finally {
      committing = false;
    }
  }
}

/**
 * Validate, read the original bytes, and stage one patch (with undo record).
 * Shared by the editor, one-tap menu actions and keyboard shortcuts.
 * Returns { ok:true, offset } | { ok:false, error } | { stale:true }, or
 * { ok:false, error, hazards } when a dangerous edit was not confirmed.
 */
async function stageInstructionPatch(app, { addr, region, bytes, text, rawHex = false, lines = null, source = null, statements = null, confirm = null, replacing = null, snap = null, sheet = null }) {
  const file = app.store.get('file');
  const valid = rawHex
    ? validatePatchRange(region, addr, bytes.length, file && file.size, false)
    : (bytes.length === 4
      ? validatePatchRange(region, addr, bytes.length, file && file.size, true)
      : validateMultiInstructionPatchRange(region, addr, bytes.length, file && file.size));
  if (valid.error) return { ok: false, error: pick(valid.error, valid.errorEn || valid.error) };
  const prevPatch = app.patches?.anyAt?.(valid.fileOffset) || app.patches?.at?.(valid.fileOffset) || null;
  // Replacing our own patch at the same start: drop it first so "before"
  // stays the original file bytes and the new patch may change length.
  // REG-PATCH-PARKED (tests/answer-patch-site.test.mjs): a switched-off patch
  // here was deleted without a record, so undo could not bring it back.
  const wasEnabled = !prevPatch || app.patches?.isEnabled?.(valid.fileOffset) !== false;
  const replaced = replacing && replacing.offset === valid.fileOffset ? replacing : (prevPatch || null);
  const before = await app.backend.readAt(addr, bytes.length)
    .then((r) => (r && r.found ? r.bytes : null)).catch(() => null);
  if (snap && !isAppEpochCurrent(app, snap, sheet)) return { stale: true };
  if (!before || before.length !== bytes.length) return { ok: false, error: pick('元のバイトを読み取れませんでした。', 'Could not read original bytes.') };
  if (!rawHex && bytes.length % 4 === 0) {
    const context = await loadPatchContext(app, addr);
    const lost = [];
    for (let at = 0; statements && bytes.length > statements.length * 4 && at < bytes.length; at += 4) {
      const insn = await instructionAt(app, addr + BigInt(at)).catch(() => null);
      lost.push(insn ? (insn.mnemonic + ' ' + insn.operands).trim() : '');
    }
    const hazards = patchHazards({ addr, bytes, original: before, context, statements, lost }).filter((hazard) => hazard.level === 'danger');
    if (hazards.length && !(typeof confirm === 'function' && await confirm(hazards))) {
      return { ok: false, hazards, error: hazards.map((hazard) => hazard.text).join('\n') };
    }
    if (snap && !isAppEpochCurrent(app, snap, sheet)) return { stale: true };
  }
  const meta = { addr, text };
  if (Array.isArray(lines) && lines.every((x) => typeof x === 'string')) meta.lines = lines.slice();
  if (source) meta.source = source;
  try {
    if (replaced) app.patches.remove(replaced.offset);
    try {
      app.patches.add(valid.fileOffset, before, bytes, meta);
    } catch (err) {
      if (replaced && wasEnabled) app.patches.add(replaced.offset, replaced.before, replaced.after, replaced);
      else if (replaced) app.patches.addDisabled(replaced.offset, replaced.before, replaced.after, replaced);
      throw err;
    }
    app.recordUndo?.({ type: 'patch', action: 'add', offset: valid.fileOffset, before, after: bytes, prevPatch: replaced && !wasEnabled ? { ...replaced, enabled: false } : replaced, meta });
    app.store?.set?.({ patches: app.patches.size });
  } catch (err) {
    return { ok: false, error: userError(err, pick('既存のパッチと重なっています。先のパッチを元に戻してからお試しください。', 'Overlaps an existing patch. Undo the previous patch first.')) };
  }
  return { ok: true, offset: valid.fileOffset };
}

/**
 * One-tap patch from a menu or shortcut: `actionId` is a patchQuickActions id
 * ('nop', 'invert', 'always', 'ret0', …). No sheet; a toast says what changed
 * and that ⌘Z / Ctrl+Z undoes it.
 */
export async function quickPatchAt(app, addr, actionId, insnArg = null) {
  const capability = instructionPatchCapability(app);
  if (capability.supported !== true) { toast(capability.reason); return false; }
  let a;
  try { a = BigInt(addr); } catch { toast(pick('アドレスが不正です。', 'Invalid address.')); return false; }
  const region = patchRegionForAddress(app, a);
  if (!region) { toast(pick('コードのセクションが見つかりません。', 'Code section not found.')); return false; }
  const snap = captureAppEpoch(app);
  const insn = await instructionAt(app, a).catch(() => null) || insnArg;
  if (!isAppEpochCurrent(app, snap)) return false;
  const atFunctionStart = startsFunction(app.symbols, a);
  const action = patchQuickActions(insn, { addr: a, availableBytes: 8, atFunctionStart, arch: capability.architecture }).find((x) => x.id === actionId);
  if (!action) {
    if (capability.supported !== true) { toast(capability.reason); return false; }
    toast(actionId === 'invert'
      ? pick('この命令は条件分岐ではありません。', 'This instruction is not a conditional branch.')
      : pick('この命令にはその書き換えを使えません。', 'That patch does not apply to this instruction.'));
    return false;
  }
  if (!action.hex && capability.supported !== true) { toast(capability.reason); return false; }
  const built = action.hex ? { bytes: parseHexBytes(action.text), lines: null } : assemble(action.text, a);
  if (built.error || !built.bytes) { toast(pick(built.error || '組み立てられません', built.errorEn || 'Assembly error')); return false; }
  const staged = await stageInstructionPatch(app, { addr: a, region, bytes: built.bytes, text: action.hex ? action.text : built.lines.join('; '), rawHex: !!action.hex, lines: built.lines, confirm: confirmHazards, snap });
  if (staged.stale || staged.hazards) return false;
  if (!staged.ok) { alertDialog(pick('登録できません', 'Cannot stage patch'), staged.error); return false; }
  undoToast(app, pick(`${action.label} — 登録しました`, `${action.label} — staged`));
  return true;
}

/** Ask once more before an edit that breaks the code around it. @returns {Promise<boolean>} */
function confirmHazards(hazards) {
  return new Promise((resolve) => {
    alertDialog(pick('動かなくなるおそれがあります', 'This edit is likely to crash'), hazards.map((hazard) => hazard.text).join('\n\n'), {
      confirmLabel: pick('それでも書き換える', 'Patch anyway'),
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

/** 「元に戻す」ボタン付きのお知らせ。⌘Z / Ctrl+Z と同じ動き。 */
function undoToast(app, message) {
  const canUndoUnified = typeof app?.undoUnifiedEdit === 'function';
  const canUndo = canUndoUnified || typeof app?.undoEdit === 'function';
  toast(message, canUndo
    ? { action: { label: pick('元に戻す', 'Undo'), onClick: () => (canUndoUnified ? app.undoUnifiedEdit() : app.undoEdit()) } }
    : {});
}

/**
 * 行内エディタ用: アセンブリか 16 進を 1 つ受け取って、その場で登録する。
 * いまの位置にあるパッチは置き換える。
 * Returns { ok:true, bytes, lines } | { ok:false, error } | { stale:true }.
 * A dangerous edit returns { ok:false, error, hazards } until `confirmed`.
 */
export async function stagePatchText(app, addr, text, { hex = null, confirmed = false } = {}) {
  const capability = instructionPatchCapability(app);
  const mode = hex === true || (hex == null && looksLikeHexInput(text)) ? 'hex' : 'asm';
  if (mode !== 'hex' && capability.supported !== true) return { ok: false, error: capability.reason };
  let a;
  try { a = BigInt(addr); } catch { return { ok: false, error: pick('アドレスが不正です。', 'Invalid address.') }; }
  const region = patchRegionForAddress(app, a);
  if (!region) return { ok: false, error: pick('コードのセクションが見つかりません。', 'Code section not found.') };
  const snap = captureAppEpoch(app);
  const asmSupported = capability.supported === true;
  const built = buildPatchInput(mode, text, a, { resolveSymbol: symbolResolver(app), alignment: asmSupported ? 4 : 1 });
  if (!built.ok) return { ok: false, error: built.error };
  const file = app.store.get('file');
  const range = validatePatchRange(region, a, asmSupported ? 4 : 1, file && file.size, asmSupported);
  const replacing = !range.error ? (app.patches?.at?.(range.fileOffset) || null) : null;
  const staged = await stageInstructionPatch(app, {
    addr: a, region, bytes: built.bytes,
    text: mode === 'hex' ? hexOf(built.bytes) : built.lines.join('; '),
    rawHex: mode === 'hex' && !asmSupported,
    lines: mode === 'asm' ? built.lines : null,
    source: mode === 'asm' ? String(text).trim() : null,
    statements: built.statements ?? null,
    confirm: confirmed ? () => Promise.resolve(true) : null,
    replacing, snap,
  });
  if (staged.stale) return staged;
  if (!staged.ok) return staged;
  const label = asmSupported && built.bytes.length % 4 === 0
    ? pick(`書き換えました（${built.bytes.length / 4} 命令）`, `Patched (${built.bytes.length / 4} instruction${built.bytes.length === 4 ? '' : 's'})`)
    : pick(`書き換えました（${built.bytes.length} バイト）`, `Patched (${built.bytes.length} byte${built.bytes.length === 1 ? '' : 's'})`);
  undoToast(app, label);
  return { ok: true, bytes: built.bytes, lines: built.lines };
}

/** 関数名 → アドレス（bl _strlen などのため）。初回だけ表を作る。 */
function symbolResolver(app) {
  let map = null;
  return (name) => {
    if (!map) {
      map = new Map();
      const names = app.symbols?.names || [];
      for (let i = 0; i < names.length; i++) if (!map.has(names[i])) map.set(names[i], app.symbols.addrs[i]);
    }
    return map.has(name) ? map.get(name) : null;
  };
}

/** Remove the active patch covering `addr` (menu "Revert patch"). */
export function revertPatchAt(app, addr) {
  let a;
  try { a = BigInt(addr); } catch { return false; }
  const region = patchRegionForAddress(app, a);
  const file = app.store?.get?.('file');
  const range = region ? validatePatchRange(region, a, 1, file && file.size, false) : null;
  const it = (range && !range.error ? app.patches?.covering?.(range.fileOffset) : null) || app.patches?.byAddress?.(a) || null;
  if (!it) { toast(pick('ここにはパッチがありません。', 'No patch here.')); return false; }
  app.patches.remove(it.offset);
  app.recordUndo?.({ type: 'patch', action: 'remove', offset: it.offset, before: it, after: null, meta: { addr: it.addr, text: it.text } });
  app.store?.set?.({ patches: app.patches.size });
  toast(pick('パッチを元に戻しました', 'Patch reverted'));
  return true;
}

async function savePatched(app) {
  const file = app.store.get('file');
  if (!file) { toast(pick('ファイルが開かれていません', 'No file is open')); return; }
  toast(pick('書き出しています…', 'Exporting…'));
  try {
    const blob = await app.patches.apply(file);
    downloadBlob(blob, (file.name || 'patched') + '.patched');
    toast(patchFileFormat(app) === 'macho'
      ? pick('保存しました。実機で動かすには再署名が必要です。', 'Saved. Re-sign it before running it on a device.')
      : pick('保存しました', 'Saved'));
  } catch (err) {
    alertDialog(pick('保存できません', 'Cannot save'), userError(err, pick('ブラウザの保存設定を確認して、もう一度お試しください。', 'Check your browser download settings and try again.')));
  }
}

/* ══════════════════════════════════════════════════════════
   デバッガ
   ══════════════════════════════════════════════════════════ */

export function showDebugger(app, addr) {
  const arch = String(app?.store?.get?.('architecture') || app?.store?.get?.('fileInfo')?.arch || '').toLowerCase();
  if (arch && !instructionPatchArchitectureSupported(arch)) {
    toast(pick(`エミュレータは現在 ARM64 のみ対応しています（現在: ${arch}）。`, `Emulator currently supports ARM64 only (current: ${arch}).`));
    return null;
  }
  let activeRun = null;
  const abortRun = (reason = 'debugger-operation-replaced') => {
    if (activeRun && !activeRun.signal.aborted) activeRun.abort(reason);
    activeRun = null;
  };
  const sheet = new Sheet(pick('デバッガ', 'Emulate / Debugger'), { onClose:() => abortRun('debugger-sheet-closed') });
  sheet.root.classList.add('sheet-debugger');
  const lastRegisters = new Map();
  const stagedPatchCount = () => (app?.patches?.size || 0);
  let applyPatches = stagedPatchCount() > 0;
  let emu = makeEmulator(app, { applyPatches });
  let args = [0n, 0n, 0n, 0n];
  let lastArgsKey = '';
  let focusedArgIndex = 0;
  const dummyArguments = new Set();
  // What the reader put in for a missing pointer. Each value is a buffer number.
  const supplied = { registers:new Map(), pointers:new Map(), externals:new Map(), zeros:new Map() };
  const suppliedCount = () => supplied.registers.size + supplied.pointers.size + supplied.externals.size;
  let pointersPlaced = false;
  const explain = (code, message) => explainEmulatorFault(code, message, emu, supplied);

  sheet.body.append(el('div', 'hint',
    fnName(app, addr) + '\n' + pick(`開始位置: ${addrHex(addr)}`, `Start address: ${addrHex(addr)}`) + '\n' +
    pick(
      'ブラウザ内で関数を実行します。実機のアプリは起動しません。',
      'Step through this function in the browser emulator without running the app.',
    )));
  sheet.body.append(noteBox(pick(
    'UIKit など外部ライブラリの呼び出しは戻り値を 0 とし、「メモ」に記録します。',
    'External system libraries (such as UIKit) are not inside this binary, so calls to them return 0 and continue.\nStubbed calls are recorded in Notes below.',
  )));

  /* 引数 */
  const argWrap = el('div', 'field wrap');
  const argInputs = [];
  for (let i = 0; i < 4; i++) {
    const n = input('x' + i, '0');
    n.style.maxWidth = '120px';
    n.setAttribute('aria-label', 'x' + i);
    n.addEventListener('input', () => dummyArguments.delete(i));
    n.addEventListener('focus', () => { focusedArgIndex = i; updatePreset(); });
    argInputs.push(n);
    const field = el('label', 'debugger-argument', 'x' + i);
    field.append(n);
    argWrap.append(field);
  }
  const argPresetBar = el('div', 'chips');
  // Separate zeroed areas outside the bump allocator, recreated on reset. The
  // gap between two of them keeps an overrun from reading the next one.
  const bufferAt = i => emu.heapBase + emu.heapSize + BigInt(i) * BigInt(DUMMY_BYTES) * 2n + BigInt(DUMMY_BEFORE);
  const mapBuffer = (at) => emu.mapZero(at - BigInt(DUMMY_BEFORE), DUMMY_BEFORE + DUMMY_BYTES, 'argument');
  const nextBuffer = () => 4 + suppliedCount();
  const atStop = () => dummyTarget(emu, supplied);
  const fixesElsewhere = (target) => !!target && target.kind !== 'none' && !(target.kind === 'argument' && target.index < argInputs.length);
  const supply = (target) => {
    let where;
    if (target.kind === 'argument' && target.index >= argInputs.length) {
      supplied.registers.set(target.index, nextBuffer());
      where = 'x' + target.index;
    } else if (target.kind === 'argument') {
      dummyArguments.add(target.index);
      argInputs[target.index].value = '0x' + bufferAt(target.index).toString(16);
      where = 'x' + target.index;
    } else if (target.kind === 'load') {
      supplied.pointers.set(target.slot, nextBuffer());
      where = '0x' + target.slot.toString(16);
    } else if (target.kind === 'zerofill') {
      supplied.zeros.set(target.start, target.end);
      where = target.name;
    } else {
      supplied.externals.set(target.at.toString(), nextBuffer());
      where = pick(`${target.label} の戻り値`, `the result of ${target.label}`);
    }
    if (!start()) return;
    status.textContent = pick(`${where} に仮の領域をセットしました。「最後まで実行」か「1 命令進む」で、最初から実行し直します。`,
      `Dummy buffer set for ${where}. Choose “Run to end” or “Step 1” to run again from the start.`);
    toast(pick(`${where} に仮の領域をセットしました`, `Dummy buffer set for ${where}`));
  };
  const preset = button('', 'chip', () => { if (focusedArgIndex != null) supply({ kind:'argument', index:focusedArgIndex }); });
  // Shown only when the pointer that was missing came from memory or from a call.
  const presetSource = button('', 'chip', () => {
    const target = atStop();
    if (fixesElsewhere(target)) supply(target);
  });
  const clearSupplied = button('', 'chip', () => {
    for (const kind of Object.values(supplied)) kind.clear();
    start();
  });
  function updatePreset() {
    const target = atStop();
    const elsewhere = fixesElsewhere(target);
    presetSource.hidden = !elsewhere;
    if (elsewhere) presetSource.textContent = dummyLabel(target);
    preset.disabled = focusedArgIndex == null;
    preset.hidden = elsewhere && preset.disabled;
    preset.textContent = preset.disabled
      ? pick('引数の欄を選択してダミー領域をセット', 'Select an argument to set a dummy buffer')
      : dummyLabel({ kind:'argument', index:focusedArgIndex });
    const count = suppliedCount() + supplied.zeros.size;
    clearSupplied.hidden = !count;
    clearSupplied.textContent = pick(`追加した仮の領域を外す（${count}）`, `Remove the other dummy buffers (${count})`);
  }
  argPresetBar.append(presetSource, preset, clearSupplied);
  sheet.body.append(heading(pick('引数（x0〜x3）', 'Arguments (x0–x3)')), argWrap, argPresetBar);

  if (stagedPatchCount() > 0) {
    const patchToggleWrap = el('label', 'chip');
    patchToggleWrap.style.display = 'inline-flex';
    patchToggleWrap.style.alignItems = 'center';
    patchToggleWrap.style.gap = '6px';
    patchToggleWrap.style.cursor = 'pointer';
    const patchCheckbox = el('input');
    patchCheckbox.type = 'checkbox';
    patchCheckbox.checked = applyPatches;
    const patchLabelText = el('span', '', pick(`パッチ適用状態で試す（${stagedPatchCount()} 件）`, `Run with staged patches (${stagedPatchCount()})`));
    patchToggleWrap.append(patchCheckbox, patchLabelText);
    patchCheckbox.addEventListener('change', () => {
      applyPatches = !!patchCheckbox.checked;
      const keep = new Set(emu.breakpoints);
      emu = makeEmulator(app, { applyPatches });
      emu.breakpoints = keep;
      start();
      toast(applyPatches
        ? pick('パッチ適用状態で実行します', 'Running with staged patches enabled')
        : pick('元の状態（パッチ無効）で実行します', 'Running original bytes (patches disabled)'));
    });
    const patchBar = el('div', 'chips');
    patchBar.append(patchToggleWrap);
    sheet.body.append(patchBar);
  }

  const chips = el('div', 'chips');
  const status = el('div', 'hint debugger-status', pick('まだ動かしていません。', 'Not started yet.'));
  const restartHint = el('div', 'hint', pick('再実行するには「はじめから」を押してください。', 'Choose “Reset” to run again.'));
  restartHint.hidden = true;
  const runButtons = [];
  let prepared = false;
  const syncRunButtons = () => {
    const finished = prepared && !!emu.stopped;
    for (const node of runButtons) node.disabled = !prepared || !!activeRun || finished;
    restartHint.hidden = !finished;
  };
  const regTable = el('div', 'regs mono');
  const traceBox = el('div', 'codeview small');
  const logBox = el('div');
  const bpBox = el('div');

  const parseAllArgs = () => {
    const parsed = argInputs.map((n) => parseDebuggerArgument(n.value));
    let invalid = false;
    parsed.forEach((result, i) => {
      const inputNode = argInputs[i];
      inputNode.setAttribute('aria-invalid', String(!result.ok));
      inputNode.classList.toggle('invalid', !result.ok);
      if (!result.ok) invalid = true;
    });
    if (invalid) {
      status.textContent = pick('引数に読み取れない値があります。赤枠の入力欄を修正してください。', 'Some arguments are invalid. Fix the highlighted fields.');
      return null;
    }
    return parsed.map((result) => result.value);
  };

  const start = () => {
    abortRun('debugger-reset');
    // REG-DEBUGGER-UI-STATE: a listing address without executable backing
    // is not a completed trial with zero executed instructions.
    if (emu.mapped(addr) === false) {
      prepared = false;
      status.textContent = pick(
        `開始位置 ${addrHex(addr)} に実行可能なコードが見つかりません。`,
        `No executable code is mapped at start address ${addrHex(addr)}.`,
      );
      syncRunButtons();
      return false;
    }
    const parsedValues = parseAllArgs();
    if (!parsedValues) { syncRunButtons(); return false; }
    args = parsedValues;
    lastArgsKey = args.map((v) => v.toString()).join(',');
    const keep = new Set(emu.breakpoints);   // 置いた目印は、やり直しても残す
    emu.reset();
    emu.breakpoints = keep;
    for (const i of dummyArguments) {
      if (args[i] === bufferAt(i)) mapBuffer(args[i]);
    }
    for (const number of [...supplied.registers.values(), ...supplied.pointers.values(), ...supplied.externals.values()]) mapBuffer(bufferAt(number));
    for (const [at, number] of supplied.externals) emu.externalResults.set(at, bufferAt(number));
    pointersPlaced = false;
    emu.setup(addr, args, { trackArguments:true });
    prepared = true;
    syncRunButtons();
    for (const [index, number] of supplied.registers) emu.x[index] = bufferAt(number);
    status.textContent = pick('準備が完了しました。「1 命令進む」または「最後まで実行」を押してください。', 'Ready. Choose "Step 1" or "Run to end".');
    render();
    return true;
  };

  const ensureReadyForRun = () => {
    if (!prepared || activeRun || emu.stopped) return false;
    const parsedValues = parseAllArgs();
    if (!parsedValues) return false;
    const nextKey = parsedValues.map((v) => v.toString()).join(',');
    if (nextKey !== lastArgsKey) {
      return start();
    }
    return true;
  };

  /* Pointers go in before the first instruction, and count for nothing in the
     origin of a value: they are what the caller would have left there. */
  const placePointers = async () => {
    if (pointersPlaced) return;
    pointersPlaced = true;
    for (const [from, to] of supplied.zeros) await emu.presetZeros(from, to);
    for (const [slot, number] of supplied.pointers) await emu.presetPointer(slot, bufferAt(number));
  };

  const addRunButton = (label, style, action) => {
    const node = button(label, style, action);
    runButtons.push(node);
    chips.append(node);
  };
  chips.append(button(pick('はじめから', 'Reset'), 'chip', start));
  addRunButton(pick('1 命令進む', 'Step 1'), 'chip', async () => {
    if (!ensureReadyForRun()) return;
    abortRun('debugger-step-replaced');
    const controller = new AbortController();
    activeRun = controller;
    syncRunButtons();
    try {
      await placePointers();
      const r = await emu.step({ signal: controller.signal });
      if (controller.signal.aborted || activeRun !== controller || !sheet.root.isConnected) return;
      status.textContent = r.text ? (pick('実行: ', 'Executed: ') + r.text) : '';
      if (r.reason || emu.stopped) {
        const explained = explain(r.code || emu.faultCode || emu.stopCode, r.reason || emu.stopped);
        status.textContent = status.textContent ? (status.textContent + '\n' + explained) : explained;
      }
      render();
    } catch (error) {
      if (!controller.signal.aborted && error?.name !== 'AbortError' && sheet.root.isConnected) {
        status.textContent = explainEmulatorFault(error?.code, error?.message || String(error));
      }
    } finally {
      if (activeRun === controller) {
        activeRun = null;
        syncRunButtons();
      }
    }
  });
  addRunButton(pick('10 命令進む', 'Step 10'), 'chip', async () => {
    if (!ensureReadyForRun()) return;
    abortRun('debugger-step10-replaced');
    const controller = new AbortController();
    activeRun = controller;
    syncRunButtons();
    try {
      await placePointers();
      for (let i = 0; i < 10 && !emu.stopped; i++) {
        if (controller.signal.aborted || activeRun !== controller || !sheet.root.isConnected) return;
        await emu.step({ signal: controller.signal });
      }
      if (controller.signal.aborted || activeRun !== controller || !sheet.root.isConnected) return;
      status.textContent = emu.stopped
        ? explain(emu.faultCode || emu.stopCode, emu.stopped)
        : pick(emu.steps + ' 命令まで進みました。', 'Stepped to ' + emu.steps + ' instructions.');
      render();
    } catch (error) {
      if (!controller.signal.aborted && error?.name !== 'AbortError' && sheet.root.isConnected) {
        status.textContent = explainEmulatorFault(error?.code, error?.message || String(error));
      }
    } finally {
      if (activeRun === controller) {
        activeRun = null;
        syncRunButtons();
      }
    }
  });
  addRunButton(pick('最後まで実行', 'Run to end'), 'chip strong', async () => {
    if (!ensureReadyForRun()) return;
    abortRun('debugger-run-replaced');
    const controller = new AbortController();
    activeRun = controller;
    syncRunButtons();
    status.textContent = pick('走らせています…', 'Running…');
    try {
      await placePointers();
      await emu.run(50000, (n) => {
        if (!controller.signal.aborted && sheet.root.isConnected) status.textContent = pick(n + ' 命令…', n + ' instructions…');
      }, { signal:controller.signal });
      if (controller.signal.aborted || activeRun !== controller || !sheet.root.isConnected) return;
      const summary = emu.stopped
        ? explain(emu.faultCode || emu.stopCode, emu.stopped)
        : pick('ブレークポイントで止まりました。', 'Stopped at a breakpoint.');
      // A run that failed halfway has no return value: x0 is only what was in it.
      const result = emu.stopCode === 'program-return' ? pick('戻り値 x0', 'return x0') : pick('停止時の x0', 'x0 at the stop');
      status.textContent = summary +
        pick(
          '\n合計 ' + emu.steps + ' 命令、' + result + ' = ' + hexBig(emu.x[0]) + '（10 進で ' + emu.x[0].toString() + '）',
          '\nTotal ' + emu.steps + ' instructions, ' + result + ' = ' + hexBig(emu.x[0]) + ' (decimal ' + emu.x[0].toString() + ')',
        );
      render();
    } catch (error) {
      if (!controller.signal.aborted && error?.name !== 'AbortError' && sheet.root.isConnected) {
        status.textContent = explainEmulatorFault(error?.code, error?.message || String(error));
      }
    } finally {
      if (activeRun === controller) {
        activeRun = null;
        syncRunButtons();
      }
    }
  });
  sheet.body.append(chips, status, restartHint);

  /* ブレークポイント: そこへ来たら止まる目印 */
  const bpInput = input(pick('0x… 止めたい場所', '0x… breakpoint address'), '');
  sheet.body.append(heading(pick('ブレークポイント', 'Breakpoints')), el('div', 'hint',
    pick('到達した時点で一時停止する目印です。「最後まで実行」使用時にここで停止します。',
      'Execution pauses here when using "Run to end".')));
  sheet.body.append(field(bpInput, pick('置く', 'Add'), () => {
    let a;
    const raw = bpInput.value.trim();
    if (!raw) { toast(pick('アドレスの形が違います', 'Invalid address format')); return; }
    try { a = BigInt(raw); } catch { toast(pick('アドレスの形が違います', 'Invalid address format')); return; }
    emu.breakpoints.add(a.toString());
    bpInput.value = '';
    renderBreakpoints();
    toast(emu.mapped(a) === false
      ? pick(`${addrHex(a)} に目印を追加しましたが、現在のファイルでは実行可能なコードがありません。`,
        `Added a marker at ${addrHex(a)}, but no executable code is mapped there in this file.`)
      : pick(addrHex(a) + ' に置きました', 'Added breakpoint at ' + addrHex(a)));
  }));
  sheet.body.append(bpBox);

  function renderBreakpoints() {
    bpBox.replaceChildren();
    const l = list();
    if (!emu.breakpoints.size) l.append(tapRow(pick('まだありません', 'None yet'), { disabled: true }));
    for (const key of emu.breakpoints) {
      const a = BigInt(key);
      l.append(tapRow(addrHex(a), {
        sub: emu.mapped(a) === false
          ? pick('実行可能なコードなし · タップすると外します', 'No executable code mapped · tap to remove')
          : pick('タップすると外します', 'Tap to remove'),
        onTap: () => { emu.breakpoints.delete(key); renderBreakpoints(); },
      }));
    }
    bpBox.append(l);
  }
  renderBreakpoints();

  const state = el('div', 'debug-state');
  const registers = el('section');
  registers.append(heading(pick('レジスタ', 'Registers')), el('div', 'hint', pick(
    '読み取り専用です。最初に渡す x0〜x3 は「引数」で変更できます。',
    'Read-only. Change the initial x0–x3 values in Arguments.',
  )), regTable);
  const trace = el('section');
  trace.append(heading(pick('直近の命令', 'Recent instructions')), traceBox);
  state.append(trace, registers);
  sheet.body.append(state);
  sheet.body.append(heading(pick('メモ', 'Notes')), logBox);

  const memWrap = el('div');
  sheet.body.append(heading(pick('メモリを覗く', 'Inspect memory')), memWrap);
  const memAddr = input(pick('0x… または x0', '0x… or x0'), '');
  memWrap.append(field(memAddr, pick('見る', 'Inspect'), async () => {
    let a;
    const v = memAddr.value.trim();
    if (/^[xw]\d+$/i.test(v) || /^(sp|wsp|pc|xzr|wzr)$/i.test(v)) {
      try { a = emu.get(v); } catch {
        memOut.replaceChildren(noteBox(pick('レジスタ名が正しくありません。', 'Invalid register name.')));
        return;
      }
    } else {
      if (!v) { toast(pick('アドレスの形が違います', 'Invalid address format')); return; }
      try { a = BigInt(v); } catch { toast(pick('アドレスの形が違います', 'Invalid address format')); return; }
    }
    try {
      const bytes = await emu.dump(a, 64);
      if (!sheet.root.isConnected) return;
      memOut.replaceChildren(codeBlock(dumpText(a, bytes)));
    } catch (err) {
      if (!sheet.root.isConnected) return;
      // Inspect is a manual read, not an instruction that stopped execution.
      memOut.replaceChildren(noteBox(pick(
        `${addrHex(a)} から 64 バイトを表示できませんでした。読み取り可能な範囲を指定してください。`,
        `Could not inspect 64 bytes at ${addrHex(a)}. Choose a readable address range.`,
      )));
    }
  }));
  const memOut = el('div');
  memWrap.append(memOut);

  function render() {
    if (emu.faultCode) {
      const target = atStop();
      focusedArgIndex = target?.kind === 'argument' && target.index < argInputs.length ? target.index : null;
    }
    updatePreset();
    regTable.replaceChildren();
    const regs = emu.registerList();
    for (const r of regs) {
      const changed = lastRegisters.has(r.name) && lastRegisters.get(r.name) !== r.value;
      lastRegisters.set(r.name, r.value);
      const row = el('div', changed ? 'reg changed' : 'reg');
      row.append(el('span', 'reg-name', r.name), el('span', 'reg-val', hexBig(r.value)));
      regTable.append(row);
    }
    const f = el('div', 'reg');
    f.append(el('span', 'reg-name', 'flags'), el('span', 'reg-val', emu.flagText()));
    regTable.append(f);

    traceBox.replaceChildren();
    if (!emu.trace.length) traceBox.append(el('div', 'hint', pick('ステップ実行で命令を記録します', 'Step to record instructions')));
    for (const t of emu.trace.slice(-40)) {
      const row = el('div', 'cl');
      row.append(el('span', 'cl-addr mono', t.addr.toString(16).toUpperCase().slice(-6)),
        el('span', 'cl-text mono', t.text));
      traceBox.append(row);
    }

    logBox.replaceChildren();
    if (!emu.log.length) logBox.append(el('div', 'hint', pick('（まだありません）', '(None yet)')));
    for (const l of emu.log.slice(-20)) {
      logBox.append(el('div', 'hint', '· ' + l.call + ' — ' + l.note));
    }
  }

  start();
}

function hexBig(v) {
  return '0x' + BigInt.asUintN(64, v).toString(16).toUpperCase().padStart(16, '0');
}

function dumpText(addr, bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = Array.from(bytes.slice(i, i + 16));
    const hex = chunk.map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = chunk.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push((addr + BigInt(i)).toString(16).toUpperCase().padStart(12, '0') + '  ' + hex.padEnd(48) + '  ' + ascii);
  }
  return lines.join('\n');
}

/* ══════════════════════════════════════════════════════════
   スクリプト
   ══════════════════════════════════════════════════════════ */

export function showScript(app) {
  const sheetController = new AbortController();
  let runController = null;
  const sheet = new Sheet(pick('スクリプト', 'Script'), {
    onClose: () => {
      sheetController.abort('script-sheet-closed');
      runController?.abort('script-sheet-closed');
      runController = null;
    },
  });
  sheet.body.append(el('div', 'hint',
    pick('hex. で解析結果を参照し、print(…) で出力します。タイマーなど非同期の処理は await してください。スクリプト終了後の出力は表示されません。',
      'Use hex. to read results and print(…) for output. Await asynchronous work such as timers: output after the script finishes is not displayed.')));

  const ta = textArea(SAMPLES[0].code, 10);
  sheet.body.append(ta);

  const chips = el('div', 'chips');
  const cancel = button(pick('キャンセル', 'Cancel'), 'chip', () => runController?.abort('script-cancelled'));
  cancel.hidden = true;
  chips.append(button(pick('実行', 'Run'), 'chip strong', run), cancel);
  chips.append(button(pick('消す', 'Clear'), 'chip', () => { ta.value = ''; }));
  chips.append(button(pick('サンプル', 'Examples'), 'chip', () => {
    // The example descriptions can wrap to several lines on phones. A child
    // sheet keeps its title and close button outside the scrollable list.
    const examples = new Sheet(pick('サンプル', 'Examples'));
    const rows = list();
    for (const sample of SAMPLES) {
      rows.append(tapRow(sample.title, { sub: sample.why, onTap: () => {
        ta.value = sample.code;
        closeChildSheet(examples);
        ta.focus({ preventScroll: true });
      } }));
    }
    examples.body.append(rows);
  }));
  chips.append(button(pick('使える命令', 'API reference'), 'chip', showScriptHelp));
  const status = el('span', 'mono');
  chips.append(status);
  sheet.body.append(chips);

  const out = el('div', 'codeview small script-result');
  sheet.body.append(heading(pick('結果', 'Output')), out);

  async function run() {
    if (sheetController.signal.aborted || !sheet.root.isConnected) return;
    runController?.abort('script-run-replaced');
    const localController = new AbortController();
    runController = localController;
    const isCurrent = () => (
      !sheetController.signal.aborted
      && runController === localController
      && sheet.root.isConnected
    );
    out.replaceChildren();
    const write = (line) => {
      if (!isCurrent() || localController.signal.aborted) return;
      const row = el('div', 'cl');
      row.append(el('span', 'cl-text mono', line));
      out.append(row);
      out.scrollTop = out.scrollHeight;
    };
    const start = performance.now(); // clock-ok: elapsed time label only, never used to stop the script.
    const elapsed = () => Math.floor((performance.now() - start) / 1000) + pick(' 秒', 's');
    const tick = () => {
      if (isCurrent()) status.textContent = pick('実行中 ', 'Running ') + elapsed();
    };
    cancel.hidden = false;
    tick();
    const timer = setInterval(tick, 1000); // clock-ok: refreshes the status label only.
    try {
      const res = await runScript(ta.value, app, write, { signal: localController.signal });
      if (!isCurrent()) return;
      if (res.aborted) status.textContent = pick('キャンセルしました ', 'Cancelled ') + elapsed();
      else if (res.timedOut) status.textContent = pick('制限時間の 30 秒を超えたため停止しました。', 'Stopped at the 30-second time limit.');
      else if (res.error) {
        status.textContent = pick('エラー ', 'Error ') + elapsed();
        const row = el('div', 'cl warn');
        row.append(el('span', 'cl-text mono', '⚠ ' + res.error));
        out.append(row);
      } else status.textContent = pick('完了 ', 'Done ') + elapsed();
    } finally {
      clearInterval(timer);
      if (runController === localController) {
        runController = null;
        cancel.hidden = true;
      }
    }
  }
}

function showScriptHelp() {
  const sheet = new Sheet(pick('スクリプトで使える命令', 'Script API reference'));
  const entry = (code, ja, en) => code.padEnd(34) + pick(ja, en);
  const groups = [
    [pick('調べる', 'Analyze'), [
      entry('await hex.functions(100)', '関数の一覧（最大4096件）。complete で部分結果か確認', 'List up to 4096 functions. Check complete for partial results.'),
      entry("await hex.functions({limit:30, sort:'size'})", ' サイズ順。estimatedSize は推定値', ' By size. estimatedSize is approximate.'),
      entry('await hex.name(addr)', '名前を引く', 'Look up a name'),
      entry('await hex.disasm(addr, 20)', '逆アセンブル', 'Disassemble instructions'),
      entry('await hex.decompile(addr)', '逆コンパイル', 'Decompile a function'),
      entry('await hex.types(addr)', '引数と戻り値の推定', 'Infer argument and return types'),
      entry('await hex.struct(addr)', '構造体の復元', 'Recover a structure'),
      entry('await hex.xrefsTo(addr)', '呼んでいる場所', 'Find incoming references'),
      entry('await hex.xrefsFrom(addr)', '呼んでいる相手', 'Find callees'),
      entry('await hex.mostCalled(20)', 'よく呼ばれる関数。索引が未完成なら complete は false', 'Most called functions. Check complete for a partial index.'),
    ]],
    [pick('読む', 'Read'), [
      entry('await hex.bytes(addr, 16)', '生バイト', 'Read bytes'),
      entry('await hex.string(addr)', '文字列として読む', 'Read a string'),
      entry('await hex.loadStrings()', '文字列を集める', 'Collect strings'),
      entry('await hex.strings("coin")', '必要な文字列を収集して検索（既定で最大200件を返す）', 'Collect and search strings (returns up to 200 by default)'),
      entry('await hex.findStrings("error")', '文字列を収集して検索（strings と同じ範囲）', 'Collect and search the same index as strings'),
    ]],
    [pick('書く・動かす', 'Edit and run'), [
      entry('await hex.rename(addr, "name")', '名前を付ける', 'Rename a function'),
      entry('await hex.comment(addr, "memo")', 'メモを書く', 'Add a comment'),
      entry('await hex.patch(addr, "nop")', '書き換え', 'Stage a patch'),
      entry('await hex.run(addr, [1, 2])', '動かしてみる', 'Run a function'),
      entry('await hex.goto(addr)', '移動する', 'Go to an address'),
      entry('await hex.open(addr)', '関数レポートを開く', 'Open the function report'),
    ]],
    [pick('その他', 'Other'), [
      entry('await hex.file()', '開いているファイルの情報', 'Get file details'),
      entry('await hex.classes()', 'Objective-C のクラス', 'List Objective-C classes'),
      entry('hex.hex(v)', '0x… の文字列にする', 'Format a hexadecimal value'),
      entry('print(…)', '結果を下に出す', 'Display output'),
    ]],
  ];
  for (const [title, lines] of groups) {
    sheet.body.append(heading(title));
    sheet.body.append(codeBlock(lines));
  }
}

/* ══════════════════════════════════════════════════════════
   プラグイン
   ══════════════════════════════════════════════════════════ */

export function showPlugins(app) {
  let runController = null;
  const sheet = new Sheet(t('plugins.title'), {
    onClose: () => runController?.abort('plugin-sheet-closed'),
  });
  sheet.body.append(el('div', 'hint', t('plugins.hint')));
  sheet.body.append(noteBox(t('plugins.review')));

  const render = () => {
    body.replaceChildren();
    const l = list();
    l.append(groupRow(t('plugins.count', { n: app.plugins.plugins.length })));
    if (!app.plugins.plugins.length) l.append(tapRow(t('plugins.empty'), { disabled: true }));
    for (const p of app.plugins.plugins) {
      const legacyExample = isLegacyBundledExample(p);
      const previousExample = isPreviousBundledExample(p);
      const prefixExample = isPrefixBundledExample(p);
      const pluginRow = tapRow(p.name, {
        sub: [p.description, t('plugins.origin', { origin: p.origin }),
          prefixExample ? pick('旧版は先頭256件だけを比較します。メニューから最新版を確認できます。', 'This older sample compares only the first 256 rows. Preview the update from the menu.')
            : legacyExample ? t('plugins.legacyExampleNotice') : previousExample && t('plugins.previousExampleNotice')].filter(Boolean).join('\n'),
        onTap: () => {
          const rect = pluginRow.getBoundingClientRect();
          menu([
            ...(legacyExample || previousExample || prefixExample ? [{ label: t('plugins.previewCurrentExample'), action: showExample }] : []),
            { label: t('plugins.run'), action: () => runPlugin(p) },
            { label: t('plugins.view'), action: () => { const s = new Sheet(p.name); s.body.append(codeBlock(p.source)); } },
            { label: t('plugins.remove'), action: () => { app.plugins.remove(p.id); render(); toast(t('plugins.removed')); } },
          ], rect.left + 12, rect.bottom);
        },
      });
      pluginRow.classList.add('plugin-row');
      l.append(pluginRow);
    }
    body.append(l);

    const chips = el('div', 'chips');
    chips.append(button(t('plugins.file'), 'chip', () => {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = '.js,text/javascript';
      picker.addEventListener('change', async () => {
        const f = picker.files && picker.files[0];
        if (!f) return;
        if (f.size > MAX_PLUGIN_SOURCE_BYTES) {
          toast(t('plugins.tooLarge'));
          return;
        }
        try {
          const text = await f.text();
          if (!sheet.root.isConnected) return;
          confirmInstall(text, f.name);
        } catch (err) {
          if (sheet.root.isConnected) alertDialog(t('plugins.loadError'), userError(err, t('plugins.fileError')));
        }
      });
      picker.click();
    }));
    chips.append(button(t('plugins.url'), 'chip', () => {
      const sh = new Sheet(t('plugins.url'));
      const u = input('https://…');
      let fetching = false;
      sh.body.append(para(t('plugins.urlHint')), field(u, t('plugins.fetch'), async () => {
        if (fetching) return;
        fetching = true;
        toast(t('plugins.fetching'));
        try {
          const res = await app.plugins.installFromUrl(u.value.trim());
          if (!sh.root.isConnected || !sheet.root.isConnected) return;
          if (res?.error) { alertDialog(t('plugins.loadError'), res.error); return; }
          closeChildSheet(sh);
          confirmInstall(res.source, res.origin);
        } catch (err) {
          if (sh.root.isConnected) alertDialog(t('plugins.loadError'), userError(err, t('plugins.urlError')));
        } finally {
          fetching = false;
        }
      }));
    }));
    chips.append(button(t('plugins.example'), 'chip', showExample));
    body.append(chips);
  };

  function showExample() {
    const s = new Sheet(t('plugins.exampleTitle'));
    s.body.append(para(t('plugins.exampleHint')));
    const example = examplePluginSource();
    s.body.append(codeBlock(example));
    const installExampleBtn = button(t('plugins.installExample'), 'tb-btn strong', async () => {
      if (installExampleBtn.disabled) return;
      installExampleBtn.disabled = true;
      try {
        const res = await app.plugins.install(example, t('plugins.exampleOrigin'));
        if (!s.root.isConnected) return;
        if (res?.error) { alertDialog(t('plugins.installError'), res.error); return; }
        closeChildSheet(s);
        render();
        toast(t('plugins.installed'));
      } catch (err) {
        if (s.root.isConnected) alertDialog(t('plugins.installError'), userError(err, t('plugins.installFailed')));
      } finally {
        installExampleBtn.disabled = false;
      }
    });
    s.body.append(installExampleBtn);
  }

  function confirmInstall(text, origin) {
    const s = new Sheet(t('plugins.confirm'));
    s.body.append(para(t('plugins.reviewSource', { n: text.length.toLocaleString(lang()) })));
    s.body.append(codeBlock(text));
    const confirmBtn = button(t('plugins.install'), 'tb-btn strong', async () => {
      if (confirmBtn.disabled) return;
      confirmBtn.disabled = true;
      try {
        const res = await app.plugins.install(text, origin);
        if (!s.root.isConnected) return;
        if (res?.error) { alertDialog(t('plugins.installError'), res.error); return; }
        closeChildSheet(s);
        render();
        toast(t('plugins.added', { n: res.added.length }));
      } catch (err) {
        if (s.root.isConnected) alertDialog(t('plugins.installError'), userError(err, t('plugins.installFailed')));
      } finally {
        confirmBtn.disabled = false;
      }
    });
    s.body.append(confirmBtn);
  }

  function runPlugin(p) {
    runController?.abort('plugin-run-replaced');
    const controller = runController = new AbortController();
    const s = new Sheet(p.name, {
      onClose: () => {
        if (!controller.signal.aborted) controller.abort('plugin-output-sheet-closed');
        if (runController === controller) runController = null;
      },
    });
    const status = el('div', 'hint', t('plugins.running'));
    status.setAttribute('role', 'status');
    const out = el('div', 'codeview small');
    out.setAttribute('role', 'region');
    out.setAttribute('aria-label', t('plugins.outputLabel'));
    out.setAttribute('tabindex', '0');
    s.body.append(status, out);
    out.classList.add('plugin-result');
    let outputEntries = 0;
    let terminal = false;
    const finishStatus = (label) => {
      terminal = true;
      status.textContent = label + ' ' + t('plugins.outputEntries', { n: outputEntries })
        + (outputEntries ? ' ' + t('plugins.outputScroll') : '');
    };
    const isCurrent = () => (
      !controller.signal.aborted
      && runController === controller
      && s.root.isConnected
      && sheet.root.isConnected
    );
    // REG-PLUGIN-ERROR-WRAP: only diagnostic rows wrap; regular tabular
    // plugin output keeps its original whitespace and scrolling.
    const write = (line, isError = false) => {
      if (!isCurrent()) return false;
      const row = el('div', isError ? 'cl warn plugin-error-message' : 'cl');
      row.append(el('span', 'cl-text mono', line));
      out.append(row);
      return true;
    };
    const print = (line) => { if (!terminal && write(line)) outputEntries++; };
    app.plugins.run(p.id, print, { signal:controller.signal }).then((res) => {
      if (!isCurrent()) return;
      if (res?.error) {
        finishStatus(t('plugins.error'));
        write('⚠ ' + (res.timedOut ? t('plugins.runTimeout') : res.error), true);
      } else {
        finishStatus(t('plugins.finished'));
        write(t('plugins.done'));
      }
    }).catch((err) => {
      if (!isCurrent()) return;
      finishStatus(t('plugins.error'));
      write('⚠ ' + userError(err, t('plugins.runFailed')), true);
    }).finally(() => {
      if (runController === controller) runController = null;
    });
  }

  const body = el('div');
  sheet.body.append(body);
  render();
}

/* ══════════════════════════════════════════════════════════
   Unity（IL2CPP）
   ══════════════════════════════════════════════════════════ */

export function showIl2cpp(app) {
  const sheet = new Sheet(pick('Unity（IL2CPP）', 'Unity (IL2CPP)'));
  let activeController = null;
  const abortActive = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };
  sheet.onClose = abortActive;

  sheet.body.append(el('div', 'hint',
    pick('Unity のアプリは C# で書かれていますが、出荷時にはクラス名やメソッド名が' +
    '実行ファイルから消え、global-metadata.dat という別ファイルに移ります。\n' +
    'そのファイルを読み込むと、名前の一覧が戻ります。', 'Unity IL2CPP apps store class and method names in global-metadata.dat. Open the matching metadata file to browse those names.')));

  sheet.body.append(codeBlock([
    'YourApp.app/',
    pick('  YourApp                                    ← いま開いているファイル', '  YourApp                                    ← currently open'),
    pick('  Data/Managed/Metadata/global-metadata.dat  ← これを読み込みます', '  Data/Managed/Metadata/global-metadata.dat  ← load this file'),
  ]));

  const unity = looksLikeUnity(app.stringIndex, app.currentSlice());
  sheet.body.append(el('div', 'hint',
    unity ? pick('✓ このファイルは Unity 製のようです。', '✓ This appears to be a Unity binary.') :
      pick('このファイルが Unity 製かどうかは、まだ分かりません（文字列を集めると精度が上がります）。', 'Unity has not been detected yet. Scanning strings may improve detection.')));

  const body = el('div');
  const loadButton = button(pick('global-metadata.dat を読み込む', 'Load global-metadata.dat'), 'tb-btn strong', () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.addEventListener('change', async () => {
      const f = picker.files && picker.files[0];
      if (!f) return;
      abortActive();
      if (f.size > MAX_IL2CPP_METADATA_BYTES) {
        body.replaceChildren(el('div', 'hint', pick(`global-metadata.dat が大きすぎます（${Math.ceil(f.size/1024/1024)} MiB）。安全のため ${MAX_IL2CPP_METADATA_BYTES/1024/1024} MiB までに対応しています。`, `global-metadata.dat is too large (${Math.ceil(f.size/1024/1024)} MiB; limit: ${MAX_IL2CPP_METADATA_BYTES/1024/1024} MiB).`)));
        return;
      }
      const snap = captureAppEpoch(app);
      const controller = new AbortController();
      activeController = controller;
      body.replaceChildren(el('div', 'hint', pick('読み込んでいます…', 'Loading…')));
      try {
        const meta = await parseMetadataFileInWorker(f, { signal:controller.signal });
        if (controller.signal.aborted || !isAppEpochCurrent(app, snap, sheet)) return;
        await bindMethodAddresses(meta, {
          regions: app.store.get('regions') || [], signal: controller.signal,
          read: (addr, len) => app.backend.readAt(addr, len)
            .then((r) => (r && r.found ? r.bytes : null)),
        });
        if (controller.signal.aborted || !isAppEpochCurrent(app, snap, sheet)) return;
        const named = meta.methods.filter((m) => m.address != null)
          .map((m) => ({ addr: m.address, name: m.full }));
        if (named.length && !controller.signal.aborted && isAppEpochCurrent(app, snap, sheet)) {
          app.symbols.addNames(named);
          app.symbols.addFunctions(named.map((n) => n.addr));
          app.viewer.setSymbols(app.symbols);
        }
        if (!controller.signal.aborted && isAppEpochCurrent(app, snap, sheet)) {
          show(meta);
        }
      } catch (err) {
        if (controller.signal.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError') return;
        if (!isAppEpochCurrent(app, snap, sheet)) return;
        body.replaceChildren(el('div', 'hint warn', userError(err,
          pick('IL2CPP メタデータを解析できませんでした。他の解析機能は引き続き利用できます。', 'Could not parse IL2CPP metadata. Other analysis tools are still available.'))));
      } finally {
        if (activeController === controller) activeController = null;
      }
    });
    picker.click();
  });
  sheet.body.append(loadButton, body);

  function show(meta) {
    body.replaceChildren();
    body.append(el('div', 'hint',
      pick('version ' + meta.version + '  ·  クラス ' + meta.classes.length +
      ' 個  ·  メソッド ' + meta.methods.length + ' 個  ·  文字列 ' + meta.literals.length + ' 個', `Version ${meta.version} · Classes: ${meta.classes.length} · Methods: ${meta.methods.length} · Strings: ${meta.literals.length}`)));
    for (const w of meta.warnings) body.append(el('div', 'hint warn', '⚠ ' + w));
    body.append(noteBox(meta.methodBinding && meta.methodBinding.bound
      ? pick(meta.methodBinding.bound + ' 個のメソッドを、検証済みの CodeRegistration 表から機械語アドレスへ対応付けました。', `Mapped ${meta.methodBinding.bound} methods to addresses using a verified CodeRegistration table.`)
      : pick('メソッド→アドレス表を検証できなかったため、名前のみ表示します（推測によるアドレス割り当ては行いません）。', 'The method-address table could not be verified. Only names are shown; no addresses were guessed.')));

    body.append(layoutButton(app, { meta }));
    const search = input(pick('クラス名・メソッド名で絞り込む', 'Filter by class or method name'));
    const results = list();
    body.append(field(search, pick('探す', 'Find'), run), results);
    let classLower = null;
    let methodLower = null;
    let literalLower = null;
    const takeMatches = (source, lowered, q, limit) => {
      const out = [];
      for (let i = 0; i < source.length && out.length < limit; i++) {
        if (lowered[i].includes(q)) out.push(source[i]);
      }
      return out;
    };

    function run() {
      const q = search.value.trim().toLowerCase();
      results.replaceChildren();
      if (!q) {
        results.append(groupRow(pick('クラス（先頭 100 個）', 'Classes (first 100)')));
        for (const c of meta.classes.slice(0, 100)) {
          results.append(tapRow(c.full, { sub: pick('クラス', 'Class'), onTap: () => copyText(c.full, pick('名前', 'Name')) }));
        }
        return;
      }
      if (!classLower) {
        classLower = meta.classes.map((c) => c.full.toLowerCase());
        methodLower = meta.methods.map((m) => m.name.toLowerCase());
        literalLower = meta.literals.map((x) => x.text.toLowerCase());
      }
      const cs = takeMatches(meta.classes, classLower, q, 60);
      const ms = takeMatches(meta.methods, methodLower, q, 100);
      const ls = takeMatches(meta.literals, literalLower, q, 60);
      if (cs.length) results.append(groupRow(pick('クラス', 'Class')));
      for (const c of cs) results.append(tapRow(c.full, { sub: pick('クラス', 'Class'), onTap: () => copyText(c.full, pick('名前', 'Name')) }));
      if (ms.length) results.append(groupRow(pick('メソッド', 'Methods')));
      for (const m of ms) {
        results.append(tapRow(m.name, {
          sub: (m.className || pick('（所属不明）', '(unknown class)')) + (m.address != null ? '\n' + addrHex(m.address) : ''),
          onTap: () => {
            if (m.address != null) { sheet.close(); app.goToAddress(m.address, { announce: true }); }
            else copyText(m.full, pick('名前', 'Name'));
          },
        }));
      }
      if (ls.length) results.append(groupRow(pick('プログラムの中の文字列', 'Program strings')));
      for (const x of ls) {
        results.append(tapRow(x.text.slice(0, 80), {
          sub: pick('この文字列で「検索」すると、使っている場所が見つかることがあります', 'Search for this string to find possible references.'),
          onTap: () => copyText(x.text, pick('文字列', 'String')),
        }));
      }
      if (!cs.length && !ms.length && !ls.length) results.append(tapRow(pick('見つかりませんでした', 'No matches'), { disabled: true }));
    }
    search.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') run(); });
    run();
  }
}

/* ══════════════════════════════════════════════════════════
   そのほか（ほかの画面から呼ぶ小さな入口）
   ══════════════════════════════════════════════════════════ */

/** 名前が読み直せるものなら、読める形にして返す。 */
export { prettyName };

/** 完全に戻した形。詳細画面で「本当の名前」を見せるときだけ使う。 */
export function fullName(name) {
  if (!name) return name;
  return isMangled(name) ? readableName(name) : name;
}
