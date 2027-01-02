/*
 * 逆コンパイル。
 *
 * アセンブリは「CPU への指示」がそのまま並んだもので、人間が読む形ではありません。
 * ここでは同じ内容を C 風の書き方に直します。IDA の Hex-Rays や Ghidra の
 * Decompiler と同じ考え方です。
 *
 *   ldr  x8, [x0, #0x20]        →   x8 = obj->hp;
 *   subs w8, w8, w1             →   x8 = x8 - w1;
 *   b.le loc_100A400            →   if (x8 <= 0) { … }
 *   bl   _objc_release          →   objc_release(x0);
 *   ret                         →   return x0;
 *
 * 大事な前提が 2 つあります。
 *
 *   1. これは「訳」であって、元のソースコードではありません。
 *      変数名も、型も、命令の並びから推測したものです。
 *   2. 分からないところは分からないと書きます（__asm や goto が残る）。
 *      きれいに見せるために嘘を書かないことを優先しています。
 *
 * 作りは 2 段階です。
 *   A. 制御フローの復元 — basic block のつながりから if / while / for を組み立てる
 *   B. 式の復元       — 命令 1 つ 1 つを式に直し、使い捨ての一時変数をたたむ
 */

import { autoWasmRequired } from './core/wasm-telemetry.js';
import { typeFromAccess, inferTypes, signatureOf, arm64FmovTransfer } from './types.js';
import { integerSumReduction, lowerAddvCExpr } from './decompiler/arm64-extra-semantics.js';
import { shortName } from './rtti.js';
import { objcMessageCallee } from './apple/selector-stubs.js';
import { buildValues, render as renderExpr, sizeOf as exprSize, blocksWithoutDirectEntry, isUnresolvedIndirectBranch, constOf as exprConst } from './expr.js';
import { findAccumulators } from './comprehend.js';
import { analyzeGraph } from './controlflow.js';
import { knownCallPrototype, knownCallSignature } from './decompiler/call-prototypes.js';

/* ── 出力の 1 行 ────────────────────────────────────────────
   kind: 'sig' 見出し / 'decl' 変数宣言 / 'stmt' 文 / 'ctrl' 制御 /
         'label' ラベル / 'comment' 注釈 / 'blank' 空行 */
function line(kind, indent, text, row, addr) {
  return { kind, indent, text, row: row == null ? null : row, addr: addr || null, note: null };
}

/* ── 条件の言い換え ────────────────────────────────────── */

const COND_OPS = {
  eq: '==', ne: '!=',
  lt: '<', le: '<=', gt: '>', ge: '>=',
  lo: '<', ls: '<=', hi: '>', hs: '>=',
  cc: '<', cs: '>=',
  mi: '< 0', pl: '>= 0', vs: 'overflow', vc: '!overflow',
  al: 'true', nv: 'true', never: 'false',
};

/** 条件を反対にする（if の中身と外側を入れ替えるときに使う）。 */
const COND_INVERSE = {
  eq: 'ne', ne: 'eq', lt: 'ge', ge: 'lt', gt: 'le', le: 'gt',
  lo: 'hs', hs: 'lo', hi: 'ls', ls: 'hi', cc: 'cs', cs: 'cc',
  mi: 'pl', pl: 'mi', vs: 'vc', vc: 'vs',
  al: 'never', nv: 'never', never: 'al',
};

const COND_JA = {
  eq: '等しい', ne: '等しくない', lt: '小さい', le: '以下', gt: '大きい', ge: '以上',
  lo: '小さい（符号なし）', ls: '以下（符号なし）', hi: '大きい（符号なし）', hs: '以上（符号なし）',
  cc: '桁上がりなし', cs: '桁上がりあり', mi: 'マイナス', pl: 'プラス以上',
  vs: 'あふれた', vc: 'あふれていない', al: 'いつでも', nv: '決してない',
};

/* ── メイン ─────────────────────────────────────────────── */

// #10308: a null slot before (or after) FMOV must not throw in either
// selector. Normalize the compatibility model once, without mutating an
// embedder's array. See arm64-scalar-entry-bits.test.mjs.
export function normalizeManualInstructions(model) {
  const raw = model?.instructions;
  if (!Array.isArray(raw)) return model;
  let clean = null;
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') {
      clean ??= raw.slice(0, i);
      continue;
    }
    const badMn = entry.mnemonic != null && typeof entry.mnemonic !== 'string';
    const badOps = entry.ops != null && !Array.isArray(entry.ops);
    if (badMn || badOps) {
      clean ??= raw.slice(0, i);
      clean.push({...entry, ...(badMn ? {mnemonic:''} : {}), ...(badOps ? {ops:[]} : {})});
    } else if (clean) clean.push(entry);
  }
  return clean ? {...model, instructions:clean} : model;
}

/**
 * @param {object} model  blocks.js の Semantic Model
 * @param {object} opts
 *   name          関数名
 *   addr          関数の先頭アドレス（BigInt）
 *   rowOfAddress(addr) → 行番号 | null
 *   addrOfRow(row)     → BigInt
 *   symbolFor(addr)    → 名前 | null
 *   fieldFor(baseReg, offset, row) → {name, type} | null   （self->hp のような名前）
 *   notes         NoteStore（自分で付けた名前）
 *   beginner      true なら日本語の注釈を厚めに付ける
 * @returns {{lines:Array, signature:string, types:object, warnings:Array, labels:Set}}
 */
export function decompile(model, opts) {
  // REG-ARM64-RENDERER-BOUNDARY (wasm-first-migration.test.mjs):
  // even ADD W0,W0,#1; RET must never satisfy a strict request via a
  // direct compatibility import. Use decompile.js for engine requests.
  if (opts?.autoWasm || opts?.engineOnly) autoWasmRequired('decompile', 'js_fallback');
  const o = opts || {};
  model = normalizeManualInstructions(model);
  const insns = Array.isArray(model?.instructions) ? model.instructions : [];
  const out = [];
  const warnings = [];
  if (!insns.length) {
    return { lines: [line('comment', 0, '// 命令が読み取れませんでした。', null)], signature: '', types: null, warnings: ['命令なし'], labels: new Set(), objcSyntax: o?.objcSyntax === 'c' ? 'c' : 'objc' };
  }
  const ctx = buildContext(model, o);
  const types = inferTypes(model);
  ctx.types = types;
  ctx.pointerReloads = pointerReloadSlots(ctx, insns);
  augmentLegacyFpSignature(model, types, ctx);
  if (ctx.packedReturn) {
    types.ret = { type:ctx.packedReturn, conf:0.75, why:[{ why:'FMOV to scalar V0 remains live at RET' }] };
  }
  const rt = (o.notes && o.notes.typeOf(o.addr, 'ret')) || (types.ret ? types.ret.type : 'void');
  ctx.callerReturnType = rt === 'unknown' ? 'int64' : rt;
  ctx.callerIsVoid = /^void\s*$/i.test(ctx.callerReturnType);
  ctx.flagSnapshots = new Map();
  const cfg = buildFlow(model, ctx);
  // Discover flag consumers before emitting their producer blocks. A branch
  // may be in another block, and conditional selects may be emitted later.
  for (const n of cfg.nodes) if (n.cond) condText(n.cond, ctx);
  for (const insn of insns) {
    if (!/^(csel|csinc|csinv|csneg|cset|csetm|cinc|cinv|cneg)$/.test(insn.mnemonic || '')) continue;
    // Value-graph selects already carry the pre-write comparison operands.
    const dst = regOf(insn.ops?.[0]);
    const value = dst && ctx.values?.defAt(insn.row, dst);
    if (value && value.k !== 'reg' && insn.writes.length === 1) continue;
    const cc = insn.ops?.at(-1);
    if (cc?.k === 'cond') {
      const cmp = findCompare(insn, ctx);
      if (cmp?.op === 'adds' || /^(lt|le|gt|ge)$/.test(cc.text)) condText({ kind:'flag', cc:cc.text, cmp }, ctx);
    }
  }

  /* どのラベルが本当に要るかは、構造化してみないと分からない。
     まず本体を組み立て、そのあとで使われたラベルだけを差し込む。 */
  const body = [];
  let state = newEmitState();
  emitRange(cfg, 0, cfg.nodes.length - 1, 1, body, ctx, state, null);

  /*
   * A structured rendering is only trustworthy if it consumed the complete
   * function.  Mixing a pretty prefix with hundreds of recovered blocks at
   * the end is technically complete but visually lies about address order.
   * If even one Basic Block was left behind, restart in faithful linear-CFG
   * mode: physical addresses stay monotonic and every control edge is explicit.
   */
  const structuredMissing = cfg.nodes.length - state.emitted.size;
  let coverage;
  if (structuredMissing > 0) {
    body.length = 0;
    state = newEmitState();
    if (ctx.usedVars && ctx.usedVars.clear) ctx.usedVars.clear();
    emitLinearCfg(cfg, body, ctx, state);
    coverage = recoverUnemittedBlocks(cfg, body, ctx, state);
    coverage.mode = 'linear';
    coverage.structuredMissing = structuredMissing;
  } else {
    coverage = recoverUnemittedBlocks(cfg, body, ctx, state);
    coverage.mode = 'structured';
    coverage.structuredMissing = 0;
  }

  /* 見出し（シグネチャ） */
  const rawName = (o.notes && o.notes.nameOf(o.addr)) ||
    (o.name ? shortName(o.name) : null) ||
    ('sub_' + (o.addr != null ? o.addr.toString(16).toUpperCase() : '0'));
  const name = sanitizeLegacyCallLabel(rawName);
  const signature = signatureOf(name, types, o.notes, o.addr);
  // The stack protector is an external compiler runtime ABI, not a stripped
  // libc alias. Declare it before the function even without libc headers.
  const stackProtectorCall = body.find((item) => /\b__stack_chk_fail\s*\(/.test(item.text));
  if (stackProtectorCall) out.push(line('decl', 0, 'extern void __stack_chk_fail(void);', stackProtectorCall.row, stackProtectorCall.addr));
  out.push(line('sig', 0, signature, insns[0].row, insns[0].address));
  out.push(line('ctrl', 0, '{', insns[0].row));

  /* 変数の宣言。どこに何があるかを先に見せる（本文に出てくるものだけ） */
  const decls = declarations(ctx, types, o, body);
  for (const d of decls) out.push(d);
  if (decls.length) out.push(line('blank', 0, ''));

  const bodyText = body.map((l) => l.text).join('\n');
  for (const arg of (types && Array.isArray(types.args)) ? types.args : []) {
    const m = arg && /^x([0-7])$/.exec(arg.reg || '');
    if (!m || (ctx.aliases && ctx.aliases.has(arg.reg))) continue;
    if (!ctx.material || !ctx.material.lost || !ctx.material.lost.has(arg.reg)) continue;
    const lhs = varOf(arg.reg, ctx);
    const rhs = argName(Number(m[1]), ctx);
    if (lhs !== rhs && hasWholeWord(bodyText, lhs)) {
      out.push(line('stmt', 1, lhs + ' = ' + rhs + ';', insns[0].row));
    }
  }

  const emittedBody = [];
  for (const l of body) {
    if (l.kind === 'label' && !state.labels.has(l.text.replace(/:$/, ''))) continue;
    emittedBody.push(l);
  }
  emittedBody.push(line('ctrl', 0, '}', insns[insns.length - 1].row));
  for (let i = 0; i < emittedBody.length; i++) {
    const l = emittedBody[i];
    out.push(l);
    if (l.kind === 'label') {
      let next = null;
      for (let j = i + 1; j < emittedBody.length; j++) {
        const cand = emittedBody[j];
        if (!cand || cand.kind === 'blank' || cand.kind === 'comment' || !String(cand.text || '').trim()) continue;
        next = cand;
        break;
      }
      if (next && next.kind === 'ctrl' && String(next.text || '').trim() === '}') {
        out.push(line('stmt', (l.indent || 1) + 1, ';', l.row, l.addr));
      }
    }
  }

  dedupeNotes(out);
  breatheOut(out);

  if (state.gotos) {
    warnings.push('制御の流れが複雑で、' + state.gotos + ' か所は goto のまま残しました（コンパイラの最適化でよくあります）。');
  }
  if (coverage.mode === 'linear') {
    warnings.push('制御フローが高度に最適化されているため、アドレス順の正確モードで表示しています（関数内の処理は省略していません）。');
  }
  if (coverage.recovered) {
    warnings.push('構造化できなかった共有・間接経路 ' + coverage.recovered + ' ブロックを goto で安全に補完しました（関数内の処理は省略していません）。');
  }
  if (coverage.missing) warnings.push('内部エラー: 到達可能な ' + coverage.missing + ' ブロックを出力できませんでした。');
  if (model.truncated) warnings.push('関数が大きいため、途中までを訳しています。');
  if (ctx.unknown.size) {
    warnings.push('訳せなかった命令が ' + ctx.unknown.size + ' 種類あります（__asm として残しています）。');
  }

  return { lines: out, signature, types, warnings, labels: state.labels, ctx, coverage, objcSyntax: o?.objcSyntax === 'c' ? 'c' : 'objc' };
}

/* ────────────────────────────────────────────────────────────
   下ごしらえ
   ──────────────────────────────────────────────────────────── */

/** シンボルを引く関数を、短い名前を返す関数に包む。 */
function nameReader(fn) {
  const raw = fn || (() => null);
  return (addr) => {
    const n = raw(addr);
    return n ? shortName(n) : null;
  };
}

function buildContext(model, o) {
  const byRow = new Map();
  const byAddr = new Map();
  const ctxInsns = Array.isArray(model?.instructions) ? model.instructions : [];
  for (const i of ctxInsns) {
    if (!i || typeof i !== 'object') continue;
    byRow.set(i.row, i);
    if (i.address != null) {
      try { byAddr.set(BigInt(i.address), i); } catch { /* ignore */ }
    }
  }
  const fallbackRowOfAddress = (addr) => {
    if (addr == null) return null;
    try {
      const hit = byAddr.get(BigInt(addr));
      return hit ? hit.row : null;
    } catch {
      return null;
    }
  };
  const resolvedRowOfAddress = (addr) => {
    if (o.rowOfAddress) {
      const r = o.rowOfAddress(addr);
      if (r != null) return r;
    }
    return fallbackRowOfAddress(addr);
  };
  const branchTargetRows = new Set();
  for (const i of ctxInsns) {
    if (!i || typeof i !== 'object') continue;
    if (i.isCall || i.isReturn) continue;
    const mn = (typeof i.mnemonic === 'string' ? i.mnemonic : '').toLowerCase();
    if (!isPcRelBranchMnemonic(mn)) continue;
    const tAddr = parseBranchImmTarget(i);
    if (tAddr == null) continue;
    const hit = byAddr.get(tAddr);
    if (hit) {
      branchTargetRows.add(hit.row);
    } else {
      const r = resolvedRowOfAddress(tAddr);
      if (r != null && byRow.has(r)) branchTargetRows.add(r);
    }
  }

  const textOf = new Map();       // row -> 文字列リテラル
  const refOf = new Map();        // row -> {addr, load, bytes} 命令が指している絶対アドレス
  for (const r of model.addressRefs || []) {
    if (r.text) textOf.set(r.row, r.text);
    if (r.addr != null) {
      if (!refOf.has(r.row)) refOf.set(r.row, { addr: r.addr, load: !!r.load, viaPointer: !!r.viaPointer, bytes: r.bytes || null });
      else if (r.bytes && !refOf.get(r.row).bytes) refOf.get(r.row).bytes = r.bytes;
    }
  }
  const callOf = new Map();       // row -> call 情報
  for (const c of model.calls || []) callOf.set(c.row, c);

  /*
   * 関数の入口で x19〜x30 を預けたスタックの場所を覚えておく。
   *
   * 出口の `ldp x26, x25, [sp, #0x140]` は、その預けたものを取り戻しているだけ。
   * 「関数の終わりの近く」で判定していたころ、例外処理の後始末がうしろに付く
   * 関数では窓から外れて、`x26 = var_140;   result = var_140_2;` が
   * return の直前に 5 行そのまま出ていた。預けた場所と突き合わせれば確実に分かる。
   */
  const savedSlots = new Set();
  const calleeSavedOnly = (insn) => {
    const regs = insn.ops.filter((x) => x.k === 'reg');
    return regs.length > 0 && regs.every((x) => x.cls === 'gp' && x.num >= 19 && x.num <= 30);
  };
  for (const insn of model.instructions) {
    const m = insn.memory;
    if (!m || !m.stack || m.kind !== 'store' || m.disp == null) continue;
    if (!/^(stp|str|stur)$/.test((insn.mnemonic || '').toLowerCase())) continue;
    if (calleeSavedOnly(insn)) savedSlots.add((m.base || m.baseReg || 'sp') + ':' + m.disp.toString());
  }

  /*
   * 値グラフ。ここが入って、逆コンパイル結果はようやく「訳」になった。
   *
   * それまでは 1 命令 ＝ 1 行で、5 行に散らばった 1 つの割り算は
   * 5 行のまま（しかも 2 行は __asm）出ていた。値グラフを持つと、
   * その 5 行が作っている値が 1 つの式として手に入るので、
   *
   *   ・意味を持たない中間の行は消せる（誰も変数として使っていないので）
   *   ・残った行には、命令ではなく **計算** が書ける
   *
   * どの値を変数として残し、どの値を式に埋め込むかは decideMaterial が決める。
   */
  const plan = packedFmovPlanNormalized(model, o);
  const packedFmov = plan?.registers ?? new Set();
  let values = null;
  try { values = buildValues(model, { symbolFor: o.symbolFor, knownCallSignature, mutableMemoryBases: true, packedFmov }); } catch { values = null; }

  /*
   * 持ち回っている値には `result` という名前を付ける。
   *
   *   x25 = x25 * (int32)(x0 + 100) / 100;      ← どの x25 の話か、読む人には分からない
   *   result = result * (int32)(x0 + 100) / 100;
   *
   * 同じレジスタを 19 回作り変えている関数で、これが「1 本の値を組み立てている」と
   * 見えるかどうかは、名前ひとつで決まる。持ち回りが 3 段以上あるときだけ名乗らせる
   * （1〜2 回なら、ただの受け渡しかもしれないので、レジスタ名のほうが正直）。
   */
  let carry = null;
  if (values) {
    try {
      const best = (findAccumulators(model, values) || [])[0];
      if (best && best.count >= 3) carry = { reg: best.reg, steps: best.count };
    } catch { carry = null; }
  }

  const aliases = values ? argAliases(model, values) : new Map();

  const material = values ? decideMaterial(model, values, packedFmov) : null;
  // REG-FMOV-PACKED-BITS: LDR before CSEL is unconditional. Never sink
  // it into one arm or reload after an aliasing store.
  if (material && packedFmov.size) {
    const overwritten = new Set();
    for (let i = model.instructions.length - 1; i >= 0; --i) {
      const insn = model.instructions[i];
      const move = arm64FmovTransfer(insn);
      const reg = insn.writes[0], value = values.defAt(insn.row, reg);
      // REG-FMOV-PACKED-BITS: two FMOV reads separated by another
      // LDR Q1 must not both read the second V1 at a later subtraction.
      if (value && move?.toGp && overwritten.has(move.v)) {
        material.material.add(value);
        material.names.set(value, '__hex_fmov_' + insn.row);
      }
      if (!packedFmov.has(reg)) continue;
      overwritten.add(reg);
      if (value && (insn.memory?.kind === 'load' || (move && !move.toGp))) {
        material.material.add(value);
        material.names.set(value, reg);
      }
    }
  }
  if (material && aliases.size) {
    for (const [v, n] of material.names) {
      if (aliases.has(n)) material.names.set(v, aliases.get(n));
    }
  }
  if (carry && material) {
    const head = carry.reg + '_';
    for (const [v, n] of material.names) {
      if (n === carry.reg || n.startsWith(head)) material.names.set(v, 'result');
    }
  }

  const frame = frameOf(model);
  const escapedStackRanges = collectEscapedStackRanges(model, frame, savedSlots);
  const blocks = model.basicBlocks || [];
  let liveOut = material && material.liveOut ? material.liveOut : null;
  if (!liveOut) {
    const bOf = new Map();
    blocks.forEach((b, i) => { for (const r of b.rows) bOf.set(r, i); });
    liveOut = liveOutSets(model, blocks, bOf);
  }
  const symbolFor = nameReader(o.symbolFor);
  const { scalarFpKinds, vecRegs } = computeFpVecKinds(model, callOf, symbolFor);
  for (const reg of packedFmov) {
    vecRegs.add(reg);
    scalarFpKinds.get(reg)?.add('vec');
  }

  let memWritesByRow = null;
  if (values && Array.isArray(values.memWrites) && values.memWrites.length) {
    memWritesByRow = new Map();
    for (const w of values.memWrites) {
      let arr = memWritesByRow.get(w.row);
      if (!arr) { arr = []; memWritesByRow.set(w.row, arr); }
      arr.push(w);
    }
  }
  let writeRowsByReg = null;
  let callRows = null;
  const modelInsns = (model && model.instructions) || [];
  let insnsSortedByRow = true;
  let prevInsnRow = -Infinity;
  for (let i = 0; i < modelInsns.length; i++) {
    const r = modelInsns[i].row;
    if (r == null || r < prevInsnRow) { insnsSortedByRow = false; break; }
    prevInsnRow = r;
  }
  if (insnsSortedByRow && modelInsns.length) {
    writeRowsByReg = new Map();
    callRows = [];
    for (let i = 0; i < modelInsns.length; i++) {
      const insn = modelInsns[i];
      if (insn.isCall) callRows.push(insn.row);
      const writes = insn.writes;
      if (writes) {
        for (let j = 0; j < writes.length; j++) {
          const wReg = writes[j];
          let arr = writeRowsByReg.get(wReg);
          if (!arr) { arr = []; writeRowsByReg.set(wReg, arr); }
          arr.push(insn.row);
        }
      }
    }
  }

  return {
    memWritesByRow,
    writeRowsByReg,
    callRows,
    model,
    opts: o,
    byRow,
    byAddr,
    branchTargetRows,
    textOf,
    refOf,
    callOf,
    savedSlots,
    frame,
    escapedStackRanges,
    liveOut,
    scalarFpKinds,
    vecRegs,
    packedFmov,
    packedReturn: plan?.returnType,
    values,
    material,
    carry,
    aliases,
    rowOfAddress: resolvedRowOfAddress,
    addrOfRow: o.addrOfRow || (() => null),
    /*
     * 名前は、必ずここを通してから行に置く。
     *
     * リンカが残す C++ の名前は
     *   __ZNSt3__1plIcNS_11char_traitsIcEENS_9allocatorIcEEEENS_12basic_stringI…
     * のような記号の列で、そのまま逆コンパイル結果に出すと 1 行が読めなくなる。
     * ここで std::operator+ / std::string::append まで短くしてから渡す。
     * 元の名前は、その行を押したときに出す（消してしまわない）。
     */
    symbolFor,
    rawSymbolFor: o.symbolFor || (() => null),
    fieldFor: o.fieldFor || (() => null),
    notes: o.notes || null,
    funcAddr: o.addr != null ? o.addr : null,
    beginner: o.beginner !== false,
    firstRow: model.instructions.length ? model.instructions[0].row : 0,
    lastRow: model.instructions.length ? model.instructions[model.instructions.length - 1].row : 0,
    unknown: new Set(),
    stackNames: new Map(),
    usedVars: new Set(),
  };
}

/**
 * 「関数の頭で引数を預けたきり、最後まで触っていないレジスタ」を見つける。
 *
 * ARM64 の呼び出し規約では、引数は x0〜x7 で来る。ところが x0〜x7 は
 * 呼び出しで壊れるので、コンパイラはまず x19〜x28 へ写す。その結果、
 * 逆コンパイル結果の頭にはいつもこれが並ぶ:
 *
 *     x19 = a1; x20 = a2; x21 = a3; x24 = a4; x27 = a6; x22 = a7; x26 = a8;
 *
 * そのあと本文は x19 や x24 で書かれるので、読む人は 8 行ぶんの対応表を
 * 覚えながら読むことになる。関数の中で **一度しか代入されていない** なら、
 * そのレジスタは最後まで引数そのものなので、名前ごと a1, a4 … に直してよい。
 * 一度しか代入されていないことは値グラフから確かめられる（推測ではない）。
 *
 * @returns Map<レジスタ, 'aN'>
 */
function argAliases(model, vg) {
  const out = new Map();
  const defCount = new Map();
  const firstValue = new Map();
  for (const insn of model.instructions || []) {
    const made = vg.defs.get(insn.row);
    if (!made) continue;
    /*
     * 関数の終わりで x19〜x28 を取り戻す ldp は「代入」に数えない。
     * 数えてしまうと、どの引数も「2 回代入されている」ことになって、
     * この見分けは 1 つも当たらない（実際そうなっていた）。
     */
    const m = insn.memory;
    if (m && m.stack && m.kind === 'load' &&
        insn.writes.every((w) => /^x(19|2[0-9]|30)$/.test(w))) continue;
    for (const reg of Object.keys(made)) {
      defCount.set(reg, (defCount.get(reg) || 0) + 1);
      if (!firstValue.has(reg)) firstValue.set(reg, made[reg]);
    }
  }
  for (const [reg, n] of defCount) {
    if (n !== 1) continue;
    if (!/^x(19|2[0-8])$/.test(reg)) continue;   // 呼び出しをまたいで残るレジスタだけ
    const v = firstValue.get(reg);
    if (v && v.k === 'arg') out.set(reg, 'a' + (v.n + 1));
  }
  return out;
}

/* ────────────────────────────────────────────────────────────
   どの値を「変数」として残すか
   ────────────────────────────────────────────────────────────

   命令 1 つに 1 行を割り当てると、逆コンパイル結果は代入だらけになって読めない。
   かといって全部を埋め込むと、1 行が 400 文字の式になって、これも読めない。

   人が書く C との違いはここで、人は「2 回以上使う値」と「名前を付けたい値」
   だけに変数を作る。同じ規則を使う。

     ・2 か所以上から使われている        → 変数として残す（でないと計算が二重に出る）
     ・別のブロックから使われている      → 変数として残す（式が飛び越えられない）
     ・式が大きい                        → 変数として残す（読めなくなるので）
     ・呼び出しの結果                    → 原則は残す（順序が意味を持つため）
     ・それ以外                          → 使う側へ埋め込む（行ごと消える）

   これで、意味を持たない中間の行は 1 行も出なくなる。 */

const INLINE_MAX = 14;      // 埋め込みを許す式の大きさ

function decideMaterial(model, vg, packedFmov) {
  const insns = model.instructions || [];
  const blocks = model.basicBlocks || [];
  const blockOf = new Map();
  blocks.forEach((b, i) => { for (const r of b.rows) blockOf.set(r, i); });
  const liveOut = liveOutSets(model, blocks, blockOf);

  const uses = new Map();          // ノード → 使われた回数
  const crossed = new Set();       // 別ブロックから使われたノード
  const firstUse = new Map();      // ノード → いちばん早く使われた行
  const highProductPinnedDefs = vg.highProductPinnedDefs || new Set();
  const pinnedPrevDefs = new Set(highProductPinnedDefs);
  const childNodes = (cur) => {
    if (!cur) return [];
    if (cur.k === 'reg') return cur.prevDef ? [cur.prevDef] : [];
    if (cur.k === 'bin') return [cur.a, cur.b];
    if (cur.k === 'un') return [cur.a];
    if (cur.k === 'sel') return [cur.a, cur.b, cur.predicate, cur.cmp && cur.cmp.a, cur.cmp && cur.cmp.b];
    if (cur.k === 'flagcond') return [cur.a, cur.b];
    if (cur.k === 'mem') return [cur.base, cur.index];
    if (cur.k === 'call') return (cur.args || []).map((a) => a.value);
    return [];
  };
  const memWriteNodes = (w) => {
    const out = [];
    if (w.value) out.push(w.value);
    if (w.base) out.push(w.base);
    const idxNode = w.indexVal || (typeof w.index === 'string' ? vg.at(w.row, w.index) : w.index);
    if (idxNode) out.push(idxNode);
    return out;
  };
  const bump = (nodeValue, atRow, pinPrevDef = true) => {
    if (!nodeValue) return;
    if (nodeValue.k === 'reg' && nodeValue.prevDef) {
      if (pinPrevDef && vg.nodeDef.has(nodeValue.prevDef)) pinnedPrevDefs.add(nodeValue.prevDef);
      bump(nodeValue.prevDef, atRow, pinPrevDef);
      return;
    }
    const def = vg.nodeDef.get(nodeValue);
    if (!def) return;
    uses.set(nodeValue, (uses.get(nodeValue) || 0) + 1);
    if (!firstUse.has(nodeValue) || atRow < firstUse.get(nodeValue)) firstUse.set(nodeValue, atRow);
    if (blockOf.get(def.row) !== blockOf.get(atRow)) crossed.add(nodeValue);
  };

  for (const insn of insns) {
    for (const r of insn.reads) bump(vg.at(insn.row, r), insn.row);
    if (insn.isTailCall || insn.tailCall) {
      for (let a = 0; a <= 7; a++) {
        bump(vg.at(insn.row, 'x' + a), insn.row);
        bump(vg.at(insn.row, 'v' + a), insn.row);
      }
    }
  }
  for (const w of vg.memWrites || []) {
    for (const n of memWriteNodes(w)) bump(n, w.row);
  }
  for (const r of vg.returns || []) {
    bump(r.value, r.row);
    if (r.fpValue) bump(r.fpValue, r.row);
  }
  /*
   * 引数は数に入れない。呼び出しの行が中身をそのまま書き出すので、
   * `x1 = a4;` という行を別に立てる必要がない。
   * （消えてしまわないよう、あとの掃除では「使われている」として数える。）
   */

  /*
   * そのブロックの中で、そのレジスタへの **最後の** 代入だけが外へ出ていける。
   * ここを見ずに「外へ出るレジスタなら全部残す」にしていたころ、
   * `x8 = 2; x8 = 4; x8 = 8; …` という、次の行で上書きされるだけの代入が
   * 12 行並んでいた。
   */
  const lastInBlock = new Map();
  const lastInBlockRow = new Map();
  const lastCallRow = new Map();
  const packedGpDefs = new Set();
  const defRows = new Map();       // ノード → そのノードを置いた行の一覧
  for (const insn of insns) {
    const bi = blockOf.get(insn.row);
    const made = vg.defs.get(insn.row) || {};
    for (const w of insn.writes || []) {
      if (!(w in made)) {
        lastInBlock.delete(bi + ':' + w);
        lastInBlockRow.delete(bi + ':' + w);
      }
    }
    for (const reg of Object.keys(made)) {
      // #10308: MOV X9,X8 can share FMOV X8,D1's value. A W/X
      // conversion creates a new value that may itself have GP aliases.
      const value = made[reg];
      if (packedFmov.size && reg[0] === 'x' &&
          (arm64FmovTransfer(insn)?.toGp || (value?.k === 'un' &&
           (value.op === 'uxt32' || value.op === 'uxt64') && packedGpDefs.has(value.a)))) {
        packedGpDefs.add(value);
      }
      lastInBlock.set(bi + ':' + reg, made[reg]);
      lastInBlockRow.set(bi + ':' + reg, insn.row);
      const list = defRows.get(made[reg]) || [];
      list.push({ row: insn.row, reg });
      defRows.set(made[reg], list);
    }
    if (insn.isCall) lastCallRow.set(bi, insn.row);
  }

  /*
   * 1 つの値が、2 つのレジスタに置かれることがある。
   *
   *   asr x8, x8, #0x25            ← ここで「÷100」が完成する
   *   add x25, x8, x8, lsr #63     ← 符号を直して x25 へ。値としては同じもの
   *
   * 値グラフから見ると同じ 1 つのノードなので、行を出すのは 1 回でよい。
   * 問題はどちらの行に出すか ——「最後に置いた行」に出すのが読みやすい
   * （x8 という使い捨てではなく、result という持ち回りの名前で出るため）。
   * ただし、途中でその値が使われているなら、使われるより前に出さないといけない。
   */
  const wbBaseRegs = new Set();
  for (const insn of insns) {
    if (insn.memory && (insn.memory.mode === 'post' || insn.memory.mode === 'pre') &&
        insn.memory.base && insn.memory.base !== 'sp' && !insn.memory.stack) {
      wbBaseRegs.add(insn.memory.base);
    }
  }
  const canonical = new Map();
  for (const [nodeValue, list] of defRows) {
    /*
     * 呼び出しだけは動かせない。呼んだ行がそのまま処理なので、
     * あとの `mov x26, x0` を「置いた行」にすると、呼び出しが 2 行に見える
     * （実際 `x26 = f(...)` が 2 回続けて出ていた）。
     */
    if (nodeValue.k === 'call') { canonical.set(nodeValue, list[0]); continue; }
    // Use the recorded original definition of a captured value, not a
    // later aliasing MOV that could re-evaluate the same load or call.
    if (highProductPinnedDefs.has(nodeValue) || packedGpDefs.has(nodeValue)) {
      const origin = vg.nodeDef.get(nodeValue);
      const actual = origin && list.find(d => d.row === origin.row && d.reg === origin.reg);
      if (actual) { canonical.set(nodeValue, actual); continue; }
    }
    const limit = firstUse.has(nodeValue) ? firstUse.get(nodeValue) : Infinity;
    let pick = list[0];
    for (const d of list) {
      if (d.row <= limit && (!wbBaseRegs.has(d.reg) || wbBaseRegs.has(pick.reg))) pick = d;
    }
    canonical.set(nodeValue, pick);
  }
  /*
   * 呼び出しは x0〜x17 を壊す（AAPCS64）。だから同じブロックの中で
   * 呼び出しより手前にある x0〜x17 への代入は、そのブロックの外へは出ていけない。
   * 引数を用意する `mov x1, x24` が「外へ出るから残す」と判定されて、
   * すぐ下の呼び出しの行に同じ中身が書いてある、という重複はここで消える。
   */
  const killedByCall = (def) => {
    if (!/^(?:x([0-9]|1[0-7])|v([0-7]|1[6-9]|2[0-9]|3[01]))$/.test(def.reg)) return false;
    const bi = blockOf.get(def.row);
    const call = lastCallRow.get(bi);
    return call != null && call > def.row;
  };
  const isDefLiveOut = (def, nodeValue) => {
    if (!def) return false;
    const bi = blockOf.get(def.row);
    return bi != null && !!(liveOut[bi] && liveOut[bi].has(def.reg)) &&
      lastInBlock.get(bi + ':' + def.reg) === nodeValue && !killedByCall(def);
  };
  const hasAnyLiveOutDef = (nodeValue, fallbackDef) => {
    const list = defRows.get(nodeValue);
    if (list && list.length) return list.some((d) => isDefLiveOut(d, nodeValue));
    return isDefLiveOut(fallbackDef, nodeValue);
  };

  /*
   * 「あとで名前として出てくるのに、その行を消してしまった」を絶対に起こさない。
   *
   * 値グラフは分岐の合流で追跡をやめる。やめた先で同じレジスタが読まれると、
   * そこには式ではなく `x25` という名前が出る。名前が出るなら、その名前へ
   * 値を入れる行が残っていなければならない。
   *
   * 判定は素直に生存区間で行う。ブロックの中では値を見失うことはないので、
   * **そのブロックの外へ生きて出るレジスタ** への代入は必ず行として残す。
   * ここを「直前の代入と同じ値か」で近似していたころ、分岐の反対側で
   * 同じレジスタに代入があるだけで判定がすり抜けて、
   * `x25 = …` の行だけが消えるという壊れ方をしていた。
   */
  const material = new Set();
  /*
   * Some instructions are intentionally left outside the expression graph and
   * are rendered as a builtin/raw-asm compatibility statement.  Their textual
   * renderer still names hardware source registers, so a one-use producer must
   * not be inlined away or the output would reference an undefined register.
   */
  const opaqueInputs = new Set();
  const rawFallbackRegs = new Set();
  const pinnedPhysicalCopies = new Set();
  const rawReadNodes = new Set();
  // #10308: raw assembly names each physical input, even when several
  // registers hold the same graph node. Pin only the definition reaching
  // this read. A subsequent overwrite can give the same register a new value.
  const preserveRawInput = (insn, reg) => {
    const input = vg.at(insn.row, reg);
    // A write to the address register can evict the expression for the
    // vector load, but the captured GP value still reaches the consumer.
    const value = input?.k === 'reg' && packedGpDefs.has(input.prevDef) ? input.prevDef : input;
    if (!value || !vg.nodeDef.has(value)) return;
    opaqueInputs.add(value);
    rawReadNodes.add(value);
    if (!highProductPinnedDefs.has(value) && !packedGpDefs.has(value)) return;
    const candidates = defRows.get(value) || [];
    for (let i = candidates.length - 1; i >= 0; --i) {
      const d = candidates[i];
      if (d.row < insn.row && d.reg === reg && blockOf.get(d.row) === blockOf.get(insn.row)) {
        pinnedPhysicalCopies.add(d.row + ':' + d.reg);
        break;
      }
    }
  };
  // A SUBS operand may feed both a result and a condition. Preserve original
  // GP loads (including wrapped W values) instead of repeating their read.
  const snapshotLoads = new Set();
  const instructionsByRow = new Map(insns.map(i => [i.row, i]));
  const visitedSnapshotInputs = new Set();
  for (const i of insns) {
    if ((i.mnemonic || '').toLowerCase() !== 'subs') continue;
    const dst = regOf(i.ops?.[0]);
    if (!dst || dst === 'zr' || (dst !== regOf(i.ops?.[1]) && dst !== regOf(i.ops?.[2]))) continue;
    const pending = (i.reads || []).map(r => vg.at(i.row, r));
    while (pending.length) {
      const v = pending.pop();
      if (!v || visitedSnapshotInputs.has(v)) continue;
      visitedSnapshotInputs.add(v);
      const def = vg.nodeDef.get(v);
      const load = def && instructionsByRow.get(def.row);
      // A writeback address has the same defining row as a loaded value,
      // but must not acquire a load-only temporary.
      const memoryIndex = load?.ops?.findIndex(op => op?.k === 'mem') ?? -1;
      const isLoadDestination = memoryIndex > 0 &&
        load.ops.slice(0, memoryIndex).some(op => regOf(op) === def?.reg);
      if (load?.memory?.kind === 'load' && isLoadDestination && /^x\d+$/.test(def.reg || '')) {
        snapshotLoads.add(v);
        opaqueInputs.add(v);
      }
      pending.push(...childNodes(v));
    }
  }
  for (const insn of insns) {
    if (insn.memory && (insn.memory.mode === 'post' || insn.memory.mode === 'pre') &&
        insn.memory.base && insn.memory.base !== 'sp' && !insn.memory.stack) {
      wbBaseRegs.add(insn.memory.base);
      const baseVal = vg.at(insn.row, insn.memory.base);
      if (baseVal && vg.nodeDef.has(baseVal)) opaqueInputs.add(baseVal);
      if (insn.memory.kind === 'load' && insn.writes.length) {
        const loaded = vg.defAt(insn.row, insn.writes[0]);
        if (loaded && vg.nodeDef.has(loaded)) opaqueInputs.add(loaded);
      }
      continue;
    }
    if (insn.isReturn) {
      const bi = blockOf.get(insn.row);
      const lastV0 = bi != null ? lastInBlock.get(bi + ':v0') : null;
      if (lastV0 && vg.nodeDef.has(lastV0)) {
        const def = canonical.get(lastV0) || vg.nodeDef.get(lastV0);
        if (!def || !killedByCall(def)) opaqueInputs.add(lastV0);
      }
      continue;
    }
    if (insn.memory && insn.memory.kind === 'load' && (insn.memory.mode === 'post' || insn.memory.mode === 'pre')) {
      for (const w of insn.writes || []) {
        if (w && w !== insn.memory.base) {
          const lv = vg.defAt(insn.row, w);
          if (lv && lv.k !== 'reg') material.add(lv);
        }
      }
    }
        if (insn.isCall || insn.isTailCall || insn.tailCall) {
      continue;
    }
    if (insn.data || insn.memory || insn.isBranch) continue;
    const base = (insn.mnemonic || '').toLowerCase();
    const writes = (insn.writes || []).filter((reg) => reg !== 'nzcv');
    const resolvedFallback = /^(mov|movi|fmov|movz|movn|movk|csel|csinc|csinv|csneg|cset|csetm|cinc|cinv|cneg|add|adds|sub|subs|mul|udiv|sdiv|and|ands|orr|eor|bic|bics|lsl|lsr|asr|ror|fadd|fsub|fmul|fdiv|fsqrt|frinta|frintn|frintm|frintp|frintz|fcvtms|fcvtps|fcvtns|fcvtas|fcvtmu|fcvtpu|fcvtnu|fcvtau|smull|umull|neg|negs|fneg|rbit|clz|mvn|madd|msub|sxtb|sxth|sxtw|uxtb|uxth|uxtw|scvtf|ucvtf|fcvtzs|fcvtzu|fcvt|bfi|bfxil|ubfx|sbfx|ubfiz)$/.test(base) ||
      (base === 'rev64' && insn.ops?.[0]?.arr === '2s' && insn.ops?.[1]?.arr === '2s');
    const resolvedNoWrite = SKIP_MN.test(base) || /^(cmp|cmn|tst|fcmp|fcmpe|ccmp|ccmn|bics|brk|udf|svc)$/.test(base);
    const modeled = writes.some((reg) => {
      const value = vg.defAt(insn.row, reg);
      return value && value.k !== 'reg';
    });
    if ((base === 'bfi' || base === 'bfxil' || (base === 'movk' && !modeled)) && writes.length) {
      const d = writes[0];
      rawFallbackRegs.add(d);
      preserveRawInput(insn, d);
    }
    if (writes.length && resolvedFallback) {
      if (!modeled) {
        for (const reg of insn.reads || []) {
          const val = vg.at(insn.row, reg);
          if (!val || val.k === 'reg') rawFallbackRegs.add(reg);
        }
      }
      continue;
    }
    if (!writes.length && resolvedNoWrite) continue;
    if (modeled) continue;
    for (const reg of insn.reads || []) {
      rawFallbackRegs.add(reg);
      preserveRawInput(insn, reg);
    }
  }
  for (const [nodeValue, first] of vg.nodeDef) {
    /*
     * 生存の判定は「行として出す側」で行う。
     *
     * vg.nodeDef が覚えているのは、その値を **最初に** 置いた行で、
     * たいてい使い捨ての x8 のほう。x8 の生存を見て「誰も使わない」と判定し、
     * 実際には x25（＝ result）として最後まで持ち回る値の行を、
     * まるごと消していた。÷100 の段が 8 か所そろって消えたのはこれ。
     */
    const def = canonical.get(nodeValue) || first;
    const n = uses.get(nodeValue) || 0;
    const big = visibleSize(nodeValue, material) > INLINE_MAX;
    const live = hasAnyLiveOutDef(nodeValue, def);
    /* 呼び出しは、結果を使っていなくても必ず行として残す（呼んだこと自体が処理）。 */
    if (nodeValue.k === 'call') { material.add(nodeValue); continue; }
    if (pinnedPrevDefs.has(nodeValue)) { material.add(nodeValue); continue; }
    if (opaqueInputs.has(nodeValue)) { material.add(nodeValue); continue; }
    if (live) { material.add(nodeValue); continue; }
    if (n === 0) continue;                       // 誰も使わない値。行ごと消える。
    if (n > 1 || crossed.has(nodeValue) || big) material.add(nodeValue);
  }
  /*
   * 大きさの判定は、変数として残すと決めたところで止まる。
   * 最初の 1 巡では止め先がまだ決まっていないので、決まったぶんを踏まえて数え直す。
   */
  for (let round = 0; round < 2; round++) {
    for (const [nodeValue] of vg.nodeDef) {
      if (material.has(nodeValue) || !(uses.get(nodeValue) > 0)) continue;
      if (visibleSize(nodeValue, material) > INLINE_MAX) material.add(nodeValue);
    }
  }

  /*
   * ここまでの「使われた回数」は、命令がそのレジスタを読んでいるかで数えている。
   * ところが式に戻す過程で、読んでいた値そのものが消えることがある。
   *
   *   smulh x8, x8, x9        ← 割り算の途中。数え上げでは 2 回読まれている
   *   asr   x9, x8, #6
   *   add   x25, x9, x8, lsr #63   →  x25 = … / 100;   ← smulh は式から消えた
   *
   * 消えた値の行を残すと、誰も使わない中間結果が 1 行だけ取り残される。
   * 最後に、実際に書き出す式の中に出てくるかどうかで数え直して落とす。
   */
  for (let round = 0; round < 3; round++) {
    const seen = new Set();
    const visited = new Set();
    const mark = (n, self) => {
      if (!n) return;
      const stack = [n];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur) continue;
        if (cur !== self && visited.has(cur)) {
          if (material.has(cur)) seen.add(cur);
          continue;
        }
        if (cur !== self) visited.add(cur);
        if (cur.k === 'reg' && cur.prevDef) {
          if (vg.nodeDef.has(cur.prevDef)) {
            material.add(cur.prevDef);
            pinnedPrevDefs.add(cur.prevDef);
            seen.add(cur.prevDef);
          }
          stack.push(cur.prevDef);
          continue;
        }
        if (cur !== self && material.has(cur)) { seen.add(cur); continue; }
        for (const c of childNodes(cur)) if (c) stack.push(c);
      }
    };
    for (const nodeValue of Array.from(material)) mark(nodeValue, nodeValue);
    for (const w of vg.memWrites || []) {
      for (const n of memWriteNodes(w)) mark(n, null);
    }
    for (const r of vg.returns || []) {
      mark(r.value, null);
      if (r.fpValue) mark(r.fpValue, null);
    }
    for (const insn of insns) {
      if (insn.isCall || insn.isTailCall || insn.tailCall) {
        for (let a = 0; a <= 7; a++) {
          mark(vg.at(insn.row, 'x' + a), null);
          mark(vg.at(insn.row, 'v' + a), null);
        }
      } else {
        const b = (insn.mnemonic || '').toLowerCase();
        if (insn.isBranch || /^(cmp|cmn|tst|fcmp|fcmpe|ccmp|ccmn|cbz|cbnz|tbz|tbnz)$/.test(b)) {
          for (const r of insn.reads || []) mark(vg.at(insn.row, r), null);
        }
      }
    }
    let dropped = 0;
    for (const nodeValue of Array.from(material)) {
      if (nodeValue.k === 'call') continue;                 // 呼び出しは残す（副作用）
      if (pinnedPrevDefs.has(nodeValue)) continue;          // evicted before clobber; must stay materialized
      if (opaqueInputs.has(nodeValue)) continue;              // raw/builtin renderer still names this register
      const def = canonical.get(nodeValue) || vg.nodeDef.get(nodeValue);
      const magicOnly = nodeValue.k === 'bin' && (nodeValue.op === 'smulh' || nodeValue.op === 'umulh');
      if (!magicOnly && hasAnyLiveOutDef(nodeValue, def)) continue;
      if (seen.has(nodeValue)) continue;
      material.delete(nodeValue);
      dropped++;
    }
    if (!dropped) break;
  }

  /*
   * 最後に「1 か所からしか参照されない中間値」を畳む。
   *
   *   x8_2   = result * (int32)(x27 + x28 + 100);
   *   result = x8_2 / 100;
   *        ↓
   *   result = result * (int32)(x27 + x28 + 100) / 100;
   *
   * 割り算に戻す前は x8 が 2 回読まれていた（積を smulh へ、そのあと補正へ）ので
   * 「2 回使われている ＝ 変数として残す」に当たっていた。割り算に戻した時点で
   * 読む側は 1 つになっているのに、数え直していなかったので 2 行のまま出ていた。
   * 1 か所からしか参照されず、ブロックをまたがず、外へも出ていかない値だけを畳む。
   */
  const MERGE_MAX = 26;
  for (let round = 0; round < 3; round++) {
    const refs = new Map();
    const tally = (n, self) => {
      if (!n) return;
      const stack = [n];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur) continue;
        if (cur.k === 'reg' && cur.prevDef) {
          if (vg.nodeDef.has(cur.prevDef)) pinnedPrevDefs.add(cur.prevDef);
          if (cur.prevDef !== self && material.has(cur.prevDef)) {
            refs.set(cur.prevDef, (refs.get(cur.prevDef) || 0) + 1);
          } else {
            stack.push(cur.prevDef);
          }
          continue;
        }
        if (cur !== self && material.has(cur)) { refs.set(cur, (refs.get(cur) || 0) + 1); continue; }
        for (const c of childNodes(cur)) if (c) stack.push(c);
      }
    };
    for (const nodeValue of material) tally(nodeValue, nodeValue);
    for (const w of vg.memWrites || []) {
      for (const n of memWriteNodes(w)) tally(n, null);
    }
    for (const r of vg.returns || []) {
      tally(r.value, null);
      if (r.fpValue) tally(r.fpValue, null);
    }
    for (const insn of insns) {
      if (insn.isCall || insn.isTailCall || insn.tailCall) {
        for (let a = 0; a <= 7; a++) {
          tally(vg.at(insn.row, 'x' + a), null);
          tally(vg.at(insn.row, 'v' + a), null);
        }
      } else {
        const b = (insn.mnemonic || '').toLowerCase();
        if (insn.isBranch || /^(cmp|cmn|tst|fcmp|fcmpe|ccmp|ccmn|cbz|cbnz|tbz|tbnz)$/.test(b)) {
          for (const r of insn.reads || []) tally(vg.at(insn.row, r), null);
        }
      }
    }
    let merged = 0;
    for (const nodeValue of Array.from(material)) {
      if (nodeValue.k === 'call') continue;             // 呼び出しは順序が意味を持つ
      if (pinnedPrevDefs.has(nodeValue)) continue;      // evicted before clobber; do not inline past clobber
      if (opaqueInputs.has(nodeValue)) continue;          // raw/builtin renderer still names this register
      if (crossed.has(nodeValue)) continue;             // 別のブロックから使われている
      if ((refs.get(nodeValue) || 0) !== 1) continue;
      const def = canonical.get(nodeValue) || vg.nodeDef.get(nodeValue);
      if (hasAnyLiveOutDef(nodeValue, def)) continue;
      if (visibleSize(nodeValue, material) > MERGE_MAX) continue;
      material.delete(nodeValue);
      merged++;
    }
    if (!merged) break;
  }

  /*
   * 変数として残した値に、名前を付ける。
   *
   * レジスタ名をそのまま使うと、同じ x0 に 40 回別の値が入るので、
   * 式の中の `x0` がどの x0 なのか決まらない（そして必ず間違って読まれる）。
   * かといって v1, v2 … にすると、アセンブリと突き合わせられなくなる。
   *
   * だから「そのレジスタに入った何番目の値か」を名前にする。
   *   x0 に 1 個しか入らない関数なら  → x0
   *   x0 に何度も入る関数なら         → x0_1, x0_2, …
   * これならアセンブリの側から追えるし、どの値かも 1 つに決まる。
   */
  /*
   * ただし、値を見失ったレジスタは番号を振らない。
   *
   * 分岐の合流で追跡が切れると、そこから先の式には `x25` という素の名前が出る。
   * その状態で代入の側だけ `x25_4` と名乗ると、`x25` に値を入れる行が
   * どこにも無いことになる — いちばんまずい壊れ方をする。
   * 見失うレジスタについては、素直にレジスタ名を変数名として使う
   * （アセンブリと同じ読み方になるので、突き合わせもしやすい）。
   */
  const lost = new Set();
  for (const r of wbBaseRegs) lost.add(r);
  for (const r of rawFallbackRegs) lost.add(r);
  const markLostInNode = (root) => {
    if (!root) return;
    const seen = new Set();
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);
      if (cur.k === 'reg') {
        if (cur.reg) lost.add(cur.reg);
        if (cur.prevDef) stack.push(cur.prevDef);
        continue;
      }
      for (const c of childNodes(cur)) if (c) stack.push(c);
    }
  };
  for (const insn of insns) {
    for (const r of insn.reads) {
      const at = vg.at(insn.row, r);
      if (!at || (at.k === 'reg' && at.reg === r)) lost.add(r);
      // LEGACY-WB-LOAD (tests/decompiler/pass5-legacy-fp-postindex.test.mjs,
      // idx 674): ldr s1,[x0],#4; fabd s1,s1,s2 reads v1 after writeback
      // invalidates the load address. Only a same-row evicted load must
      // retain the register name. Other materialized values can stay split.
      if (at?.k === 'reg' && at.reg === r && at.clobberedReg && !at.prevDef) {
        const loaded = vg.defAt(at.row, r);
        if (loaded?.k === 'mem' && loaded.row === at.row && loaded.baseReg === at.clobberedReg) {
          rawReadNodes.add(loaded);
        }
      }
      if (at && at.k === 'reg' && at.prevDef) markLostInNode(at.prevDef);
    }
    if (insn.isReturn) {
      for (const r of ['x0', 'v0']) {
        const at = vg.at(insn.row, r);
        if (!at || (at.k === 'reg' && at.reg === r)) lost.add(r);
      }
    }
    if (insn.isCall || insn.isTailCall || insn.tailCall) {
      for (let a = 0; a <= 7; a++) {
        for (const r of ['x' + a, 'v' + a]) {
          const at = vg.at(insn.row, r);
          if (at && at.k === 'reg' && at.reg === r) lost.add(r);
        }
      }
    }
  }
  for (const nodeValue of material) markLostInNode(nodeValue);
  for (const w of vg.memWrites || []) {
    for (const n of memWriteNodes(w)) markLostInNode(n);
  }
  for (const r of vg.returns || []) {
    if (!r.value) lost.add('x0');
    else markLostInNode(r.value);
  }
  const hasV0LostRet = (vg.returns || []).some((r) => {
    if (r.fpValue != null) return false;
    const bi = blockOf.get(r.row);
    return bi == null || lastInBlock.get(bi + ':v0') == null;
  });
  if (hasV0LostRet) {
    const hasV0JoinKill = vg.joins instanceof Map
      && Array.from(vg.joins.values()).some((j) => j && (j.all || j.killed?.has('v0')));
    const hasV0Def = Array.from(lastInBlock.keys()).some((k) => k.endsWith(':v0'))
      || Array.from(defRows.values()).some((list) => list.some((d) => d.reg === 'v0'));
    if (hasV0JoinKill && hasV0Def) lost.add('v0');
  }

  const names = new Map();
  const perReg = new Map();
  for (const insn of insns) {
    const made = vg.defs.get(insn.row) || {};
    for (const reg of Object.keys(made)) {
      const v = made[reg];
      if (!material.has(v) || names.has(v)) continue;
      /* 同じ値を 2 か所に置いているときは、行を出す側の名前だけを使う。 */
      const can = canonical.get(v);
      if (can && (can.row !== insn.row || can.reg !== reg)) continue;
      /*
       * 見失うレジスタは、そのブロックの **最後の** 代入だけが素の名前を名乗る。
       * 合流の先で `x0` と書かれたときに指しているのは、どの道を通っても
       * 「その道の最後に入れた値」だから。同じブロックの途中の代入まで
       * 素の名前にすると、1 つの式の中に `x0 + x0` が出て意味が壊れる。
       */
      // Keep the source immutable for later copies after a GP overwrite.
      if (rawReadNodes.has(v) && packedGpDefs.has(v)) {
        names.set(v, '__hex_fmov_' + insn.row);
        continue;
      }
      if (rawReadNodes.has(v) ||
          (lost.has(reg) && lastInBlock.get(blockOf.get(insn.row) + ':' + reg) === v) ||
          isDefLiveOut({ row: insn.row, reg }, v)) {
        names.set(v, reg);
        continue;
      }
      // Preserve ordinary register names for live-out/raw consumers and
      // writeback base lookup; only isolated loads need a private snapshot.
      if (snapshotLoads.has(v) && !wbBaseRegs.has(reg)) {
        names.set(v, '__hex_subs_load' + insn.row + '_' + reg);
        continue;
      }
      const list = perReg.get(reg) || [];
      list.push(v);
      perReg.set(reg, list);
      names.set(v, reg + '_' + list.length);
    }
  }
  for (const [reg, list] of perReg) {
    if (list.length === 1 && !lost.has(reg)) names.set(list[0], reg);
  }
  const liveOutNonCanonical = new Set();
  const byRowLocal = new Map();
  for (const insn of insns) byRowLocal.set(insn.row, insn);
  const callerClobberRe = /^(?:x([0-9]|1[0-7])|v([0-7]|1[6-9]|2[0-9]|3[01]))$/;
  const copyReadAfterClobber = (d, matName) => {
    if (!matName || !isBareRegName(matName) || matName === d.reg) return false;
    const bi = blockOf.get(d.row);
    if (bi == null || !blocks[bi]) return false;
    const isCaller = callerClobberRe.test(matName);
    let clobbered = false;
    for (const row of blocks[bi].rows) {
      if (row <= d.row) continue;
      const insn = byRowLocal.get(row);
      if (!insn) continue;
      if (clobbered) {
        if ((insn.reads || []).includes(d.reg)) return true;
        if ((insn.isCall || insn.isTailCall || insn.tailCall) && /^(?:x[0-7]|v[0-7])$/.test(d.reg)) return true;
        if (insn.isReturn && (d.reg === 'x0' || d.reg === 'v0')) return true;
      }
      if ((insn.writes || []).includes(d.reg)) return false;
      if (insn.isCall && callerClobberRe.test(d.reg)) return false;
      if ((insn.writes || []).includes(matName) || (isCaller && insn.isCall)) clobbered = true;
    }
    return false;
  };
  for (const [nodeValue, list] of defRows) {
    const magicOnly = nodeValue.k === 'bin' && (nodeValue.op === 'smulh' || nodeValue.op === 'umulh');
    if (magicOnly) continue;
    const can = canonical.get(nodeValue);
    const matName = names.get(nodeValue);
    for (const d of list) {
      if (can && d.row === can.row && d.reg === can.reg) continue;
      if (isDefLiveOut(d, nodeValue) || wbBaseRegs.has(d.reg) ||
          pinnedPhysicalCopies.has(d.row + ':' + d.reg) || copyReadAfterClobber(d, matName)) {
        liveOutNonCanonical.add(d.row + ':' + d.reg);
      }
    }
  }
  return { material, snapshotLoads, rawReadNodes, uses, crossed, blockOf, names, lost, canonical, liveOutNonCanonical, liveOut, lastInBlock, lastInBlockRow, killedByCall };
}

/** 変数として残したところで止めた、見た目の大きさ。 */
function visibleSize(n, material, depth, memo = new Map()) {
  if (!n || (depth || 0) > 24) return 1;
  if (memo.has(n)) return memo.get(n);
  memo.set(n, 1);
  let total = 1;
  const kids = n.k === 'bin' ? [n.a, n.b]
    : n.k === 'un' ? [n.a]
      : n.k === 'sel' ? [n.a, n.b]
        : n.k === 'mem' ? [n.base, n.index].filter(Boolean)
          : n.k === 'call' ? (n.args || []).map((a) => a.value) : [];
  for (const c of kids) {
    if (!c) continue;
    total += material.has(c) ? 1 : visibleSize(c, material, (depth || 0) + 1, memo);
  }
  memo.set(n, total);
  return total;
}

/**
 * ブロックごとの「外へ生きて出るレジスタ」。教科書どおりの後ろ向き解析。
 * 飛び先が読めない分岐があるブロックは、安全側に全部生きているものとして扱う。
 */
function liveOutSets(model, blocks, blockOf) {
  const n = blocks.length;
  const use = [], def = [], succ = [];
  const rowAt = new Map();
  for (const insn of model.instructions || []) {
    if (insn.address != null) rowAt.set(insn.address.toString(), insn.row);
  }
  const byRow = new Map();
  for (const insn of model.instructions || []) byRow.set(insn.row, insn);

  for (let i = 0; i < n; i++) {
    const u = new Set(), d = new Set(), s = new Set();
    for (const row of blocks[i].rows) {
      const insn = byRow.get(row);
      if (!insn) continue;
      for (const r of insn.reads) if (!d.has(r)) u.add(r);
      if (insn.isCall || insn.isTailCall || insn.tailCall) {
        for (let a = 0; a <= 7; a++) {
          if (!d.has('x' + a)) u.add('x' + a);
          if (!d.has('v' + a)) u.add('v' + a);
        }
      }
      if (insn.isReturn) {
        if (!d.has('x0')) u.add('x0');
        if (!d.has('v0')) u.add('v0');
      }
      for (const w of insn.writes) d.add(w);
      if (insn.isCall && !insn.isTailCall && !insn.tailCall) {
        for (let a = 0; a <= 17; a++) d.add('x' + a);
        for (let a = 0; a <= 7; a++) d.add('v' + a);
        for (let a = 16; a <= 31; a++) d.add('v' + a);
      }
    }
    const last = byRow.get(blocks[i].endRow);
    if (last && last.isBranch && !last.isCall && !last.isReturn) {
      if (last.branchTarget != null) {
        const t = rowAt.get(last.branchTarget.toString());
        if (t != null && blockOf.has(t)) s.add(blockOf.get(t));
      }
      if (last.isConditional && i + 1 < n) s.add(i + 1);
    } else if (i + 1 < n && !(last && last.isReturn)) s.add(i + 1);
    use.push(u); def.push(d); succ.push(Array.from(s));
  }

  // An unresolved `br xN` may enter any block that has no direct entry
  // (REG-INDIRECT-BRANCH-ORPHANS, see blocksWithoutDirectEntry).
  const orphans = blocksWithoutDirectEntry(model).map((row) => blockOf.get(row)).filter((i) => i != null);
  if (orphans.length) {
    for (let i = 0; i < n; i++) {
      if (isUnresolvedIndirectBranch(byRow.get(blocks[i].endRow))) succ[i].push(...orphans);
    }
  }

  const out = blocks.map(() => new Set());
  const inSet = blocks.map(() => new Set());
  let converged = false;
  for (let round = 0; round < 40; round++) {
    let changed = false;
    for (let i = n - 1; i >= 0; i--) {
      const o = out[i];
      const ni = inSet[i];
      const d = def[i];
      const prevOutSize = o.size;
      const prevInSize = ni.size;
      if (round === 0) {
        for (const r of use[i]) ni.add(r);
      }
      for (const s of succ[i]) {
        for (const r of inSet[s]) {
          o.add(r);
          if (!d.has(r)) ni.add(r);
        }
      }
      if (o.size !== prevOutSize || ni.size !== prevInSize) changed = true;
    }
    if (!changed) { converged = true; break; }
  }
  if (!converged) {
    const allRegs = new Set();
    for (let i = 0; i < n; i++) {
      for (const r of use[i]) allRegs.add(r);
      for (const r of def[i]) allRegs.add(r);
    }
    for (let i = 0; i < n; i++) for (const r of allRegs) out[i].add(r);
  }
  return out;
}

function hasRowInOpenRange(sortedRows, loExclusive, hiExclusive) {
  if (!sortedRows || !sortedRows.length || loExclusive >= hiExclusive) return false;
  let lo = 0, hi = sortedRows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedRows[mid] <= loExclusive) lo = mid + 1;
    else hi = mid;
  }
  return lo < sortedRows.length && sortedRows[lo] < hiExclusive;
}

/**
 * 式を C の文にする。ほかの行で変数として残した値は、その名前で止める。
 * 止めないと、同じ計算が何行にも重複して出てしまう。
 */
function isBareRegName(name) {
  return typeof name === 'string' && /^(?:x(?:[0-9]|[12][0-9]|30)|v(?:[0-9]|[12][0-9]|3[01]))$/.test(name);
}

function isClobberedMatName(ctx, matName, targetNode, atRow, sourceReg = null, regNode = null) {
  if (!matName || !isBareRegName(matName)) return false;
  if (sourceReg && matName === sourceReg) return false;
  if (!ctx || !ctx.values) return false;
  const callerClobbered = /^(?:x([0-9]|1[0-7])|v([0-7]|1[6-9]|2[0-9]|3[01]))$/.test(matName);
  if (regNode && regNode.clobberedReg) {
    if (regNode.clobberedReg === matName) return true;
    if (regNode.clobberedReg === 'call' && callerClobbered) return true;
  }
  if (atRow != null) {
    const liveAt = ctx.values.at(atRow, matName);
    if (liveAt && liveAt !== targetNode) return true;
  }
  const can = ctx.material && ctx.material.canonical ? ctx.material.canonical.get(targetNode) : null;
  const def = can || (ctx.values.nodeDef ? ctx.values.nodeDef.get(targetNode) : null);
  if (!def || def.row == null) return false;
  const limitRow = atRow != null ? atRow : (regNode && regNode.row != null && regNode.row >= 0 ? regNode.row + 1 : null);
  if (limitRow == null) return false;
  if (ctx.writeRowsByReg) {
    if (hasRowInOpenRange(ctx.writeRowsByReg.get(matName), def.row, limitRow)) return true;
    if (callerClobbered && hasRowInOpenRange(ctx.callRows, def.row, limitRow)) return true;
    return false;
  }
  const insns = (ctx.model && ctx.model.instructions) || [];
  for (const i of insns) {
    if (i.row <= def.row) continue;
    if (i.row >= limitRow) break;
    if ((i.writes || []).includes(matName)) return true;
    if (callerClobbered && i.isCall) return true;
  }
  return false;
}

// REG-FMOV-PACKED-BITS (arm64-scalar-entry-bits.test.mjs). LDR Q1,[X0]
// can be unaligned and can overlap STR W1,[X0]. Only admit simple direct
// accesses whose decoded operands, transfer metadata and encoding agree.
// Pre/post-indexed loads also define the base and require a separate proof.
function packedAccess(insn) {
  const m = insn.memory;
  if (!m || !/^(?:ldr|str|ldur|stur)$/.test(insn.mnemonic) || insn.ops?.length !== 2 ||
      m.stack || m.indexed || m.index || m.mode !== 'offset' || m.writebackDisp != null ||
      m.pcRelativeBase || m.read || m.write || !Number.isInteger(m.size) ||
      !Array.isArray(insn.reads) || !Array.isArray(insn.writes)) return false;
  const [op, mem] = insn.ops;
  const base = mem?.base;
  const load = insn.mnemonic[0] === 'l', fp = op?.cls === 'fp';
  if (m.kind !== (load ? 'load' : 'store') || mem?.k !== 'mem' || mem.mode !== 'offset' ||
      mem.index || mem.shift || mem.writebackDisp || base?.k !== 'reg' || base.cls !== 'gp' ||
      base.bits !== 64 || !Number.isInteger(base.num) || base.num < 0 || base.num > 30 ||
      base.num === 29 || base.text !== 'x'+base.num || m.base !== base.text ||
      op?.k !== 'reg' || !Number.isInteger(op.num) || op.num < 0 || op.num > (fp ? 31 : 30) ||
      (!fp && (op.cls !== 'gp' || load)) || m.size * 8 !== op.bits) return false;
  const prefix = fp ? {32:'s',64:'d',128:'q'}[op.bits] : {32:'w',64:'x'}[op.bits];
  if (!prefix || op.text !== prefix+op.num) return false;
  const reg = (fp ? 'v' : 'x') + op.num;
  const reads = new Set(load ? [m.base] : [m.base,reg]);
  if (insn.reads?.length !== reads.size || !insn.reads.every(r => reads.delete(r)) ||
      insn.writes?.length !== (load ? 1 : 0) || (load && insn.writes[0] !== reg)) return false;
  const disp = m.disp ?? 0n;
  if (typeof disp !== 'bigint' || disp !== (mem.disp?.value ?? 0n) ||
      disp !== (mem.addressDisp?.value ?? 0n)) return false;
  const unscaled = insn.mnemonic.endsWith('ur');
  if (unscaled ? (disp < -256n || disp > 255n)
      : (disp < 0n || disp % BigInt(m.size) || disp >= BigInt(m.size) * 4096n)) return false;
  const opcode = {s:0xbd000000,d:0xfd000000,q:0x3d800000,w:0xb9000000,x:0xf9000000}[prefix];
  const offset = unscaled ? ((Number(disp) & 511) << 12) - 0x1000000 : (Number(disp) / m.size) << 10;
  const word = opcode + (load ? 0x400000 : 0) + offset + (base.num << 5) + op.num;
  return insn.word == null || insn.word === word;
}

// REG-FMOV-PACKED-BITS (arm64-scalar-entry-bits.test.mjs). A chain of
// UADDLV D2,V1.4S and UADDLV H3,V2.8B must materialize V2 even when only
// V3 is moved to a GP register. Accept the entire straight-line set of
// carriers together, so a later mixed FP use cannot invalidate a producer.
export function packedFmovRegisters(model, opts = {}) {
  return packedFmovPlan(model, opts)?.registers ?? new Set();
}

// REG-FMOV-GP-RETURN (arm64-scalar-entry-bits.test.mjs). An FMOV to
// X8 can feed the returned ADD, but a later write to X8 breaks the link.
// Follow the same integer expressions the renderer uses, excluding memory
// addresses, conditionals and unknown definitions.
function projectedGpBits(model, registers, copies, lastX0) {
  const dst = lastX0?.ops?.[0];
  if (!copies.length || dst?.k !== 'reg' || dst.cls !== 'gp' || dst.num !== 0 ||
      (dst.bits !== 32 && dst.bits !== 64)) return 0;
  if (copies.includes(lastX0)) return dst.bits;
  let graph;
  try { graph = buildValues(model, { mutableMemoryBases:true, packedFmov:registers }); }
  catch { return 0; }
  const projections = new Set(copies.map(i => graph.defAt(i.row, i.writes[0])));
  const stack = [graph.returns[0]?.value], seen = new Set();
  while (stack.length) {
    const value = stack.pop();
    if (!value || seen.has(value)) continue;
    if (projections.has(value)) return dst.bits;
    seen.add(value);
    if (value.k === 'un') stack.push(value.a);
    if (value.k === 'bin') stack.push(value.a, value.b);
  }
  return 0;
}

export function packedFmovPlan(model, opts = {}) {
  // #10308: the exported plan is also called directly by embedders. Do not
  // require a caller to pass through the rendering facade to normalize it.
  return packedFmovPlanNormalized(normalizeManualInstructions(model), opts);
}

function packedFmovPlanNormalized(model, opts) {
  const insns = model?.instructions;
  if (!Array.isArray(insns) || !insns.some(i => i.mnemonic === 'fmov') || model.basicBlocks?.length > 1) return null;
  const widths = new Map(), moved = new Set(), packed = new Set();
  const copies = [];
  let lastV0 = null, storedV0 = false, lastX0 = null;
  for (const insn of insns) {
    if (insn.isCall || (insn.isBranch && !insn.isReturn) || insn.data || insn.parseError ||
        insn.unknownMnemonic || (insn.isReturn && insn !== insns.at(-1))) return null;
    const move = arm64FmovTransfer(insn), reduction = integerSumReduction(insn);
    const access = packedAccess(insn);
    if (insn.memory && !access) return null;
    if (insn.writes?.includes('x0')) lastX0 = insn;
    if (move?.toGp && move.v === 'v0') copies.push(insn);
    if (move) moved.add(move.v);
    if (reduction && (widths.get(reduction.source) ?? 0) < reduction.width) return null;
    for (const reg of insn.reads || []) {
      if (!/^v\d+$/.test(reg)) continue;
      if (!widths.has(reg) || (!move && !reduction && !access)) return null;
      if (reg === 'v0' && access && insn.memory.kind === 'store') storedV0 = true;
      if (reduction || widths.get(reg) !== (move?.bits ?? insn.ops[0].bits)) packed.add(reg);
    }
    for (const reg of insn.writes || []) {
      if (!/^v\d+$/.test(reg)) continue;
      if (!move && !reduction && !access) return null;
      if (reg === 'v0') {
        lastV0 = insn;
        storedV0 = false;
        copies.length = 0;
      }
      widths.set(reg, insn.ops[0].bits);
      if (reduction) packed.add(reg);
    }
  }
  if (![...moved].some(reg => packed.has(reg))) return null;
  // REG-FMOV-JS-SELECTOR (arm64-scalar-entry-bits.test.mjs). STR D0
  // reads but never kills the result of FMOV D0,X1. Keep its scalar
  // return only if we can expose exactly those bits at RET. An ambiguous
  // ABI must not fall through to a numeric conversion of the packed bits.
  const registers = new Set(widths.keys());
  let returnType = null;
  if (lastV0 && insns.at(-1).isReturn) {
    const declared = opts.notes?.typeOf?.(opts.addr, 'ret') ??
      (opts.functionPrototype ?? model.functionPrototype)?.returnType;
    const gpBits = projectedGpBits(model, registers, copies, lastX0);
    const ambiguous = { loss:'unmodeled-arm64-packed-return' };
    if (gpBits) {
      const compatible = gpBits === 32
        ? /^(?:u?int32(?:_t)?|int|(?:unsigned|signed)(?: int)?)$/
        : /^(?:u?int64(?:_t)?|(?:(?:unsigned|signed) )?long long(?: int)?)$/;
      if (declared && !compatible.test(declared)) return ambiguous;
    } else {
      const scalar = arm64FmovTransfer(lastV0);
      if (!scalar || !storedV0 || lastX0) return ambiguous;
      returnType = scalar.bits === 32 ? 'float' : 'double';
      if (declared && declared !== returnType) return ambiguous;
    }
  }
  return { registers, returnType };
}

function computeFpVecKinds(model, callOf, symbolFor) {
  const scalarFpKinds = new Map();
  const wordReductions = new Map();
  const otherScalarUses = new Set();
  for (const insn of (model && Array.isArray(model.instructions) ? model.instructions : [])) {
    if (!insn || typeof insn !== 'object') continue;
    const mn = (typeof insn.mnemonic === 'string' ? insn.mnemonic : '').toLowerCase();
    if (insn.isCall) {
      const c = callOf && callOf.get(insn.row);
      const cname = (c && c.name) || (insn.callTarget != null && symbolFor ? symbolFor(insn.callTarget) : null);
      const csig = cname ? knownCallSignature(cname) : null;
      if (csig && (csig.retType === 'float' || csig.retType === 'double')) {
        if (!scalarFpKinds.has('v0')) scalarFpKinds.set('v0', new Set());
        scalarFpKinds.get('v0').add(csig.retType);
        otherScalarUses.add('v0');
      }
    }
    const insnOps = Array.isArray(insn.ops) ? insn.ops : [];
    for (const op of insnOps) {
      if (!op || op.k !== 'reg' || (op.cls !== 'fp' && op.cls !== 'vec')) continue;
      const reg = 'v' + op.num;
      const w = fpRegWidth(op);
      if (w) {
        if (!scalarFpKinds.has(reg)) scalarFpKinds.set(reg, new Set());
        scalarFpKinds.get(reg).add(w);
        // LEGACY-ADDV-STORE (audit-decompile-entry-ir-fixes.test.mjs):
        // ADDV s0,v1.4s; STR s0,[x0] stores an integer word. Treating s0
        // as float numerically converts that word and loses low bits.
        // Only infer integer storage when scalar uses are reductions and
        // their word stores, never when there is separate FP evidence.
        if (mn === 'addv' && op === insnOps[0] && w === 'float' && insnOps[1]?.arr === '4s') {
          wordReductions.set(reg, false);
        } else if (wordReductions.has(reg) && w === 'float' && /^(?:str|stur)$/.test(mn)) {
          wordReductions.set(reg, true);
        } else {
          otherScalarUses.add(reg);
        }
      } else if (!(mn === 'movi' && insn.ops[1]?.k === 'imm' && insn.ops[1].value === 0n)) {
        if (!scalarFpKinds.has(reg)) scalarFpKinds.set(reg, new Set());
        scalarFpKinds.get(reg).add('vec');
      }
    }
  }
  if (wordReductions.size && model.instructions.some(i => i?.isCall || (i?.isBranch && !i.isReturn))) {
    wordReductions.clear();
  }
  const vecRegs = new Set();
  for (const [reg, kinds] of scalarFpKinds) {
    if (wordReductions.get(reg) && !otherScalarUses.has(reg)) kinds.add('vec');
    if (kinds.has('vec')) vecRegs.add(reg);
  }
  return { scalarFpKinds, vecRegs };
}

function scalarFpRegWidth(op, ctx) {
  if (!op || op.k !== 'reg') return null;
  if ((op.cls === 'fp' || op.cls === 'vec') && ctx && ctx.vecRegs && ctx.vecRegs.has('v' + op.num)) return null;
  return fpRegWidth(op);
}

function exprText(ctx, nodeValue, self, atRow = null, sourceReg = null) {
  if (!nodeValue) return null;
  const mat = ctx.material;
  const opts = {
    symbolFor: (addr) => {
      const s = ctx.symbolFor(addr);
      return s ? sanitizeLegacyCallLabel(s) : null;
    },
    maxLen: 400,
    nameOf: (n) => {
      /*
       * 置き場の番地は、番地ではなく置き場の名前で書く。
       * `sub_10000477C(sp - 264, …)` では、それが var_88 のことだと誰にも分からない。
       * 自分自身より先に見る — `x26 = sp - 368;` も `x26 = &var_20;` のほうがよい。
       */
      if (n.k === 'bin' || n.k === 'reg') {
        const d = stackDispOf(n, ctx);
        if (inFrame(d, ctx)) {
          if (isEscapedStackDisp(d, ctx)) return stackAddrExpr(d, ctx);
          return '&' + slotName('sp', d, ctx);
        }
      }
      if (n.k === 'reg') {
        if (n.prevDef && mat && mat.names.has(n.prevDef)) {
          const pn = mat.names.get(n.prevDef);
          if (!isClobberedMatName(ctx, pn, n.prevDef, atRow, n.reg, n)) {
            ctx.usedVars.add(pn);
            return pn;
          }
        }
        return varOf(n.reg, ctx);
      }
      const formatCallNode = (c) => {
        if (c.sel ?? c.selector) return null;
        const label = callLabel(c, ctx);
        const calleeKey = c.name || label;
        const proto = knownCallPrototype(calleeKey);
        if (!proto) return null;
        const rawArgs = new Map();
        for (const a of c.args || []) {
          if (a && a.index != null && a.value) rawArgs.set(a.index, renderExpr(a.value, opts));
        }
        const args = normalizeKnownCallArgs(calleeKey, rawArgs, ctx, c.row != null ? c.row : null);
        return args ? label + '(' + args.join(', ') + ')' : null;
      };
      if (n === self) {
        if (n.k === 'bin' && n.op === 'ror') {
          const rorInsn = atRow != null ? ctx.byRow.get(atRow) : null;
          const rorBits = n.bits === 32 || rorInsn?.ops?.[0]?.bits === 32 ? 32 : 64;
          return rorExpr(renderExpr(n.a, opts), renderExpr(n.b, opts), rorBits);
        }
        if (n.k === 'call') {
          const formatted = formatCallNode(n);
          if (formatted != null) return formatted;
        }
        return null;                             // 自分自身は展開する
      }
      if (n.k === 'arg') return argName(n.n, ctx);
      if (mat && mat.names.has(n)) {
        const mn = mat.names.get(n);
        if (atRow != null && sourceReg && n === nodeValue && isClobberedMatName(ctx, mn, n, atRow, sourceReg)) {
          return varOf(sourceReg, ctx);
        }
        ctx.usedVars.add(mn);
        return mn;
      }
      if (n.k === 'call') {
        const formatted = formatCallNode(n);
        if (formatted != null) return formatted;
      }
      if (n.k === 'bin' && n.op === 'ror') {
        const rorInsn = n.row != null ? ctx.byRow.get(n.row) : (atRow != null ? ctx.byRow.get(atRow) : null);
        const rorBits = n.bits === 32 || rorInsn?.ops?.[0]?.bits === 32 ? 32 : 64;
        return rorExpr(renderExpr(n.a, opts), renderExpr(n.b, opts), rorBits);
      }
      return null;
    },
    memName: (m) => {
      const named = memNodeName(m, ctx);
      if (named != null) return named;
      const loadInsn = m && m.row != null ? ctx.byRow.get(m.row) : null;
      const fpW = loadInsn && loadInsn.memory && loadInsn.memory.kind === 'load'
        ? scalarFpRegWidth(loadInsn.ops && loadInsn.ops[0], ctx)
        : null;
      if (!fpW) return null;
      const raw = renderExpr(m, { ...opts, memName: (sub) => (sub === m ? null : opts.memName(sub)) });
      if (fpW === 'float' && /^\*\(\s*uint32\s*\*\)/.test(raw)) {
        return raw.replace(/^\*\(\s*uint32\s*\*\)/, '*(float *)');
      }
      if (fpW === 'double' && /^\*\(\s*uint64\s*\*\)/.test(raw)) {
        return raw.replace(/^\*\(\s*uint64\s*\*\)/, '*(double *)');
      }
      return null;
    },
    callName: (c) => callLabel(c, ctx),
  };
  return renderExpr(nodeValue, opts);
}

/**
 * その行がその レジスタ に入れた値の呼び名。
 * 値グラフが名前を持っていればそれを使う（式の中の名前とそろえるため）。
 */
function nameForDef(ctx, row, reg) {
  if (ctx.values && ctx.material) {
    const v = ctx.values.defAt(row, reg);
    if (v) {
      const can = ctx.material.canonical ? ctx.material.canonical.get(v) : null;
      if (!can || (can.row === row && can.reg === reg)) {
        const n = ctx.material.names.get(v);
        if (n) { ctx.usedVars.add(n); return n; }
      }
    }
  }
  return varOf(reg, ctx);
}

/** 引数の呼び名。types.js が付けた a1, a2 … にそろえる。 */
function argName(n, ctx) {
  const custom = ctx.notes && ctx.funcAddr != null ? ctx.notes.varName(ctx.funcAddr, 'x' + n) : null;
  return custom || ('a' + (n + 1));
}

function isFpMemNode(m, ctx) {
  if (!m || m.row == null || !ctx || !ctx.byRow) return false;
  const loadInsn = ctx.byRow.get(m.row);
  if (!loadInsn || !loadInsn.memory || loadInsn.memory.kind !== 'load') return false;
  const op0 = loadInsn.ops && loadInsn.ops[0];
  return !!(op0 && op0.k === 'reg' && (op0.cls === 'fp' || op0.cls === 'vec'));
}

function decodeRodataFloatLiteral(bytes, size, byteOffset = 0) {
  if (!bytes || (size !== 4 && size !== 8)) return null;
  const off = Number(byteOffset || 0);
  if (!Number.isInteger(off) || off < 0 || bytes.length < off + size) return null;
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = Number(bytes[off + i]) & 0xff;
  const dv = new DataView(buf.buffer);
  const val = size === 4 ? dv.getFloat32(0, true) : dv.getFloat64(0, true);
  if (Number.isNaN(val)) return size === 4 ? '(0.0f / 0.0f)' : '(0.0 / 0.0)';
  if (!Number.isFinite(val)) {
    if (val > 0) return size === 4 ? '(1.0f / 0.0f)' : '(1.0 / 0.0)';
    return size === 4 ? '(-1.0f / 0.0f)' : '(-1.0 / 0.0)';
  }
  if (Object.is(val, -0)) return size === 4 ? '-0.0f' : '-0.0';
  if (Object.is(val, 0)) return size === 4 ? '0.0f' : '0.0';
  let s = size === 4 ? String(Math.fround(val)) : String(val);
  if (!/[.eE]/.test(s)) s += '.0';
  return size === 4 ? s + 'f' : s;
}

function decodeRodataIntLiteral(bytes, size, byteOffset = 0, signed = false) {
  if (!bytes || (size !== 1 && size !== 2 && size !== 4 && size !== 8)) return null;
  const off = Number(byteOffset || 0);
  if (!Number.isInteger(off) || off < 0 || bytes.length < off + size) return null;
  let val = 0n;
  for (let i = 0; i < size; i++) {
    val |= BigInt(Number(bytes[off + i]) & 0xff) << BigInt(i * 8);
  }
  if (signed) val = BigInt.asIntN(size * 8, val);
  return hexImm(val);
}

const RODATA_TEXT_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function encodeCStringBytes(text) {
  if (typeof text !== 'string') return null;
  if (RODATA_TEXT_ENCODER) {
    const utf8 = RODATA_TEXT_ENCODER.encode(text);
    const out = new Uint8Array(utf8.length + 1);
    out.set(utf8);
    out[utf8.length] = 0;
    return out;
  }
  const out = new Uint8Array(text.length + 1);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  out[text.length] = 0;
  return out;
}

function resolveRodataBytesAt(addr, size, ctx) {
  if (addr == null || !ctx || (size !== 1 && size !== 2 && size !== 4 && size !== 8)) return null;
  let target;
  try { target = BigInt(addr); } catch { return null; }
  const sz = BigInt(size);
  const refs = (ctx.model && ctx.model.addressRefs) || [];
  for (const r of refs) {
    if (!r || r.addr == null) continue;
    let baseAddr;
    try { baseAddr = BigInt(r.addr); } catch { continue; }
    if (target < baseAddr) continue;
    const off = Number(target - baseAddr);
    if (!Number.isSafeInteger(off) || off < 0) continue;
    if (r.bytes && target + sz <= baseAddr + BigInt(r.bytes.length)) {
      return { bytes: r.bytes, offset: off };
    }
    if (typeof r.text === 'string') {
      const encoded = encodeCStringBytes(r.text);
      if (encoded && target + sz <= baseAddr + BigInt(encoded.length)) {
        return { bytes: encoded, offset: off };
      }
    }
  }
  const stringFor = ctx.opts && typeof ctx.opts.stringFor === 'function' ? ctx.opts.stringFor : null;
  if (stringFor) {
    for (const r of refs) {
      if (!r || r.addr == null) continue;
      let baseAddr;
      try { baseAddr = BigInt(r.addr); } catch { continue; }
      if (target < baseAddr || (target - baseAddr) >= 4096n) continue;
      const s = stringFor(baseAddr);
      if (typeof s !== 'string') continue;
      const encoded = encodeCStringBytes(s);
      if (encoded && target + sz <= baseAddr + BigInt(encoded.length)) {
        return { bytes: encoded, offset: Number(target - baseAddr) };
      }
    }
    const direct = stringFor(target);
    if (typeof direct === 'string') {
      const encoded = encodeCStringBytes(direct);
      if (encoded && encoded.length >= size) {
        return { bytes: encoded, offset: 0 };
      }
    }
  }
  return null;
}

/** メモリ参照の呼び名。スタックなら var_XX、名前が読めるなら self->hp。 */
function memNodeName(m, ctx) {
  if (!m.stack && !m.index && m.row != null) {
    const loadInsn = ctx.byRow.get(m.row);
    const fpW = loadInsn && loadInsn.memory && loadInsn.memory.kind === 'load'
      ? scalarFpRegWidth(loadInsn.ops && loadInsn.ops[0], ctx)
      : null;
    const ref = ctx.refOf.get(m.row);
    if (fpW) {
      const sz = fpW === 'float' ? 4 : 8;
      if (ref && ref.bytes) {
        const fpLit = decodeRodataFloatLiteral(ref.bytes, sz, 0);
        if (fpLit != null) return fpLit;
      }
    } else if (ref && ref.load && ref.bytes && (m.size === 1 || m.size === 2 || m.size === 4 || m.size === 8)) {
      const sym = m.addr != null ? ctx.symbolFor(m.addr) : null;
      if (!sym) {
        const intLit = decodeRodataIntLiteral(ref.bytes, m.size, 0, !!m.signed);
        if (intLit != null) return intLit;
      }
    }
    const effAddr = m.addr != null
      ? m.addr
      : (m.base && (m.base.k === 'str' || m.base.k === 'addr') && m.base.addr != null
        ? m.base.addr + (m.disp != null ? m.disp : 0n)
        : null);
    if (effAddr != null && !fpW && (m.size === 1 || m.size === 2 || m.size === 4 || m.size === 8)) {
      const sym = ctx.symbolFor(effAddr);
      if (!sym) {
        const hit = resolveRodataBytesAt(effAddr, m.size, ctx);
        if (hit) {
          const intLit = decodeRodataIntLiteral(hit.bytes, m.size, hit.offset, !!m.signed);
          if (intLit != null) return intLit;
        }
      }
    }
  }
  if (!m.stack && !m.index && m.addr != null) {
    const sym = ctx.symbolFor(m.addr);
    if (sym) return sanitizeLegacyCallLabel(sym);
    if (m.size === 8 && !m.signed && !isFpMemNode(m, ctx)) {
      return 'global_' + m.addr.toString(16).toUpperCase();
    }
  }
  if (!m.stack && !m.index && m.base && m.base.k === 'mem' && m.base.addr != null && !m.base.stack) {
    const baseNamed = memNodeName(m.base, ctx);
    if (baseNamed && /^global_[0-9A-F]+$/.test(baseNamed)) {
      const type = memAccessType(m.size || 8, isFpMemNode(m, ctx));
      const addrExpr = m.disp != null && m.disp !== 0n ? baseNamed + ' + ' + hexImm(m.disp) : baseNamed;
      return '*(' + type + ' *)(uintptr_t)(' + addrExpr + ')';
    }
  }
  if (m.stack && !m.index) { // REG-INDEXED-STACK-SLOT
    const b = m.baseReg === 'x29' ? 'x29' : 'sp';
    const disp = m.disp != null ? m.disp : 0n;
    const spDisp = toSpDisp(b, disp, ctx);
    if (spDisp != null && isEscapedStackDisp(spDisp, ctx)) {
      const type = memAccessType(m.size || 8, isFpMemNode(m, ctx));
      return '*(' + type + ' *)(uintptr_t)' + stackAddrExpr(spDisp, ctx);
    }
    return slotName(b, disp, ctx);
  }
  /*
   * オペランドが `[sp, #N]` の形をしていなくても、番地の式が置き場を指していれば
   * 同じ置き場。`*(uint32 *)(sp - 372)` と `var_1C` が同じものだと分かる。
   */
  if (!m.index && m.base) {
    const d = stackDispOf(m.base, ctx);
    if (d != null) {
      const at = d + (m.disp != null ? m.disp : 0n);
      if (inFrame(at, ctx)) {
        if (isEscapedStackDisp(at, ctx)) {
          const type = memAccessType(m.size || 8, isFpMemNode(m, ctx));
          return '*(' + type + ' *)(uintptr_t)' + stackAddrExpr(at, ctx);
        }
        return slotName('sp', at, ctx);
      }
    }
  }
  if (m.baseReg && m.disp != null && !m.index && ctx.fieldFor) {
    const named = ctx.fieldFor(m.baseReg, Number(m.disp), m.row);
    if (named && named.name) {
      const resolvedBase = m.base ? exprText(ctx, m.base, null, m.row != null ? m.row : null) : null;
      const baseText = resolvedBase || varOf(m.baseReg, ctx);
      const fieldName = named.name.includes('$') ? sanitizeLegacyCallLabel(named.name) : named.name;
      return (needsParens(baseText) ? '(' + baseText + ')' : baseText) + '->' + fieldName;
    }
  }
  return null;
}

const isMalformedObjcSelector = (s) => typeof s !== 'string' || !s.length || !/^[A-Za-z_][A-Za-z0-9_:]*$/.test(s);

function callLabel(c, ctx) {
  const custom = ctx.notes && c.target != null ? ctx.notes.nameOf(c.target) : null;
  if (custom) return sanitizeLegacyCallLabel(custom);
  const sel = c.sel ?? c.selector;
  if (sel) return (ctx.opts?.objcSyntax === 'c' || isMalformedObjcSelector(sel)) ? 'objc_msgSend' : '[' + sel + ']';
  if (c.name) return sanitizeLegacyCallLabel(shortName(c.name));
  return c.target != null ? 'sub_' + c.target.toString(16).toUpperCase() : 'unknown_call';
}

/**
 * 制御フローの図。basic block を、行番号順の節点にならしたもの。
 * succ[i] は「次に来る可能性のある節点」。cond は分岐の条件。
 */
function buildFlow(model, ctx) {
  const blocks = model.basicBlocks || [];
  const nodes = blocks.map((b, i) => ({
    index: i, startRow: b.startRow, endRow: b.endRow, rows: b.rows,
    succ: [], condTarget: null, cond: null, fall: null,
    isLoopHeader: b.isLoopHeader, terminator: null,
  }));
  const nodeOfRow = (row) => {
    for (let i = 0; i < nodes.length; i++) if (row >= nodes[i].startRow && row <= nodes[i].endRow) return i;
    return -1;
  };

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const last = lastRealInstruction(n, ctx);
    n.terminator = last;
    const next = i + 1 < nodes.length ? i + 1 : null;
    if (!last) { n.fall = next; if (next != null) n.succ.push(next); continue; }
    const base = (last.mnemonic || '').toLowerCase();

    if (last.isReturn) continue;                      // 出口
    if (last.isTailCall) { n.tail = true; continue; } // 最後に別の関数へ跳んで終わる
    if (last.isCall) { n.fall = next; if (next != null) n.succ.push(next); continue; }

    if (last.isConditional || /^b\./.test(base) || /^(cbz|cbnz|tbz|tbnz)$/.test(base)) {
      const tAddr = parseBranchImmTarget(last);
      const trow = tAddr != null ? ctx.rowOfAddress(tAddr) : null;
      const ti = trow != null ? nodeOfRow(trow) : -1;
      const exactBlockStart = ti >= 0 && nodes[ti].startRow === trow;
      n._condInsn = last;
      n.condTarget = exactBlockStart ? ti : null;
      n.fall = next;
      if (exactBlockStart) n.succ.push(ti);
      if (next != null) n.succ.push(next);
      continue;
    }
    if (base === 'b') {
      const tAddr = parseBranchImmTarget(last);
      const trow = tAddr != null ? ctx.rowOfAddress(tAddr) : null;
      const ti = trow != null ? nodeOfRow(trow) : -1;
      if (ti >= 0 && nodes[ti].startRow === trow) { n.succ.push(ti); n.jump = ti; }
      else if (ti < 0) n.tail = true;                  // 関数の外へ跳ぶ（末尾呼び出し）
      continue;
    }
    if (base === 'br') { n.tail = true; continue; }    // レジスタ経由の飛び先
    n.fall = next;
    if (next != null) n.succ.push(next);
  }

  const preds = nodes.map(() => []);
  for (const n of nodes) for (const s of n.succ) preds[s].push(n.index);
  nodes.forEach((n, i) => { n.pred = preds[i]; });
  ctx.flowNodes = nodes;
  ctx.nodeOfRow = nodeOfRow;
  for (const n of nodes) {
    if (n._condInsn) {
      n.cond = conditionOf(n._condInsn, ctx);
      delete n._condInsn;
    }
  }

  const graph = analyzeGraph(nodes.map((n) => n.succ), nodes.length ? 0 : -1);
  const loopByHeader = new Map();
  for (const loop of graph.loops) {
    const sorted = Array.from(loop.nodes).sort((a, b) => a - b);
    const min = sorted.length ? sorted[0] : loop.header;
    const max = sorted.length ? sorted[sorted.length - 1] : loop.header;
    const contiguous = min === loop.header && sorted.length === max - min + 1 &&
      sorted.every((x, k) => x === min + k);
    const exits = Array.from(loop.exits);
    const singleNaturalExit = exits.length === 0 || (exits.length === 1 && exits[0] === max + 1);
    const tailIsLatch = loop.latches.has(max);
    loopByHeader.set(loop.header, Object.assign({}, loop, {
      min, max, contiguous,
      structurable: contiguous && singleNaturalExit && tailIsLatch,
      exit: exits.length === 1 ? exits[0] : null,
    }));
  }
  return { nodes, nodeOfRow, graph, reachable: graph.reachable,
    loopByHeader, ipdom: graph.immediatePostDominators };

}

/** ブロックの最後の「本物の」命令（nop や pac は飛ばす）。 */
function lastRealInstruction(node, ctx) {
  for (let r = node.endRow; r >= node.startRow; r--) {
    const insn = ctx.byRow.get(r);
    if (!insn || insn.data) continue;
    return insn;
  }
  return null;
}

/* ────────────────────────────────────────────────────────────
   A. 制御フローの復元
   ──────────────────────────────────────────────────────────── */

function newEmitState() {
  return { labels: new Set(), gotos: 0, depth: 0, openLoops: new Set(), emitted: new Set(), recovered: 0 };
}

/**
 * [from, to] の節点を順に訳す。
 *
 * ここは「素直な形から順に当てはめる」方式です。
 *   1. 後ろへ戻る辺があれば   → ループ（while / do-while）
 *   2. 前へ飛ぶ条件分岐なら    → if （合流点があれば if/else）
 *   3. どれにも当てはまらない  → goto とラベル（正直に残す）
 *
 * clang が吐く普通のコードはほぼ 1 と 2 で片づきます。
 */
function emitRange(cfg, from, to, indent, out, ctx, state, loop) {
  let i = from;
  let guard = 0;
  if (state.depth > 60) {                    // 入れ子が深すぎる = 素直な形ではない
    out.push(line('comment', indent, '// ここから先は入れ子が深すぎるため、アセンブリを直接ご覧ください', null));
    state.gotos++;
    return -1;
  }
  state.depth++;
  try {
  while (i >= 0 && i <= to && guard++ < 20000) {
    const n = cfg.nodes[i];
    if (state.emitted.has(i)) return -1;

    /* ループ: natural loop と証明できるものだけ構造化する。 */
    const back = state.openLoops.has(i) ? -1 : backEdgeInto(cfg, i, to);
    if (back >= i) {
      i = emitLoop(cfg, i, back, to, indent, out, ctx, state);
      continue;
    }

    /* 条件分岐。構造化できなければ、taken/fall の両方を明示して絶対に捨てない。 */
    if (n.cond && n.condTarget != null) {
      const nextI = emitIf(cfg, i, to, indent, out, ctx, state, loop);
      if (nextI != null) { i = nextI; continue; }
      emitBlockBody(n, indent, out, ctx, state, { skipTerminator: true });
      const targetLabel = labelOf(cfg.nodes[n.condTarget], ctx);
      if (loop && n.condTarget === loop.header) {
        out.push(line('ctrl', indent, 'if (' + condText(n.cond, ctx) + ') continue;', n.endRow, addrOf(ctx, n.endRow)));
      } else if (loop && loop.exit != null && n.condTarget === loop.exit) {
        out.push(line('ctrl', indent, 'if (' + condText(n.cond, ctx) + ') break;', n.endRow, addrOf(ctx, n.endRow)));
      } else {
        out.push(line('ctrl', indent, 'if (' + condText(n.cond, ctx) + ') goto ' + targetLabel + ';', n.endRow, addrOf(ctx, n.endRow)));
        state.labels.add(targetLabel); state.gotos++;
      }
      if (n.fall == null) return -1;
      if (loop && loop.exit != null && n.fall === loop.exit) {
        out.push(line('ctrl', indent, 'break;', n.endRow, addrOf(ctx, n.endRow)));
        return -1;
      }
      if (loop && n.fall === loop.header) {
        out.push(line('ctrl', indent, 'continue;', n.endRow, addrOf(ctx, n.endRow)));
        return -1;
      }
      if (loop && loop.members && !loop.members.has(n.fall)) {
        const fallLabel = labelOf(cfg.nodes[n.fall], ctx);
        out.push(line('ctrl', indent, 'goto ' + fallLabel + ';', n.endRow, addrOf(ctx, n.endRow)));
        state.labels.add(fallLabel); state.gotos++;
        return -1;
      }
      i = n.fall;
      continue;
    }

    /* ふつうの並び */
    emitBlockBody(n, indent, out, ctx, state);

    if (n.jump != null) {
      const target = n.jump;
      if (loop && target === loop.header) { out.push(line('ctrl', indent, 'continue;', n.endRow)); return -1; }
      if (loop && loop.exit != null && target === loop.exit) { out.push(line('ctrl', indent, 'break;', n.endRow)); return -1; }
      if (target === i + 1) { i = i + 1; continue; }
      const label = labelOf(cfg.nodes[target], ctx);
      out.push(line('ctrl', indent, 'goto ' + label + ';', n.endRow, addrOf(ctx, n.endRow)));
      state.labels.add(label); state.gotos++;
      // A non-fallthrough jump ends this linear path. Other reachable blocks are
      // emitted by their owning branch or by the final coverage recovery pass.
      return -1;
    }
    if (n.tail || !n.succ.length) return -1;             // ret / 末尾呼び出し
    if (loop && loop.exit != null && n.fall === loop.exit) {
      out.push(line('ctrl', indent, 'break;', n.endRow, addrOf(ctx, n.endRow)));
      return -1;
    }
    if (loop && n.fall != null && loop.members && !loop.members.has(n.fall)) {
      const fallLabel = labelOf(cfg.nodes[n.fall], ctx);
      out.push(line('ctrl', indent, 'goto ' + fallLabel + ';', n.endRow, addrOf(ctx, n.endRow)));
      state.labels.add(fallLabel); state.gotos++;
      return -1;
    }
    i = n.fall != null ? n.fall : i + 1;
  }
  return i;
  } finally { state.depth--; }
}

/** natural loop と証明でき、今の範囲で安全に構造化できる場合だけ返す。 */
function backEdgeInto(cfg, i, to) {
  const loop = cfg.loopByHeader && cfg.loopByHeader.get(i);
  if (!loop || !loop.structurable || loop.max > to) return -1;
  return loop.max;
}

/** natural loop を訳す。証明できない後方ジャンプはここへ来ない。 */
function emitLoop(cfg, header, last, to, indent, out, ctx, state) {
  const info = cfg.loopByHeader.get(header);
  if (!info || !info.structurable) return header;
  const node = cfg.nodes[header];
  const exit = info.exit != null ? info.exit : (last + 1 <= to ? last + 1 : null);
  const loop = { header, exit, last, members: info.nodes };
  state.openLoops.add(header);
  try {
    const headCond = node.cond && node.condTarget != null && !info.nodes.has(node.condTarget);
    if (headCond) {
      const headLines = [];
      emitBlockBody(node, indent + 1, headLines, ctx, state, { skipTerminator: true });
      const headLabel = headLines.length && headLines[0].kind === 'label' ? headLines.shift() : null;
      if (headLabel) out.push({ ...headLabel, indent: Math.max(0, indent - 1) });
      const hasHeadExec = headLines.some((l) => l.kind !== 'comment' && l.kind !== 'blank');
      if (hasHeadExec) {
        out.push(line('ctrl', indent, 'while (1)  {', node.startRow, addrOf(ctx, node.startRow)));
        if (ctx.beginner) out[out.length - 1].note = condNote(negate(node.cond)) + 'あいだ、下を繰り返します。';
        for (const hl of headLines) out.push(hl);
        out.push(line('ctrl', indent + 1, 'if (' + condText(node.cond, ctx) + ') break;', node.endRow, addrOf(ctx, node.endRow)));
      } else {
        const cond = negate(node.cond);
        for (const hl of headLines) out.push({ ...hl, indent });
        out.push(line('ctrl', indent, 'while (' + condText(cond, ctx) + ')  {', node.endRow, addrOf(ctx, node.endRow)));
        if (ctx.beginner) out[out.length - 1].note = condNote(cond) + 'あいだ、下を繰り返します。';
      }
      if (last >= header + 1) emitRange(cfg, header + 1, last, indent + 1, out, ctx, state, loop);
      if (out.length && out[out.length - 1].kind === 'ctrl' && out[out.length - 1].indent === indent + 1 && out[out.length - 1].text === 'continue;') {
        out.pop();
      }
      out.push(line('ctrl', indent, '}', cfg.nodes[last].endRow));
      return exit == null ? -1 : exit;
    }

    const tail = cfg.nodes[last];
    const tailCond = tail.cond && tail.condTarget === header ? tail.cond : null;
    if (tailCond) {
      out.push(line('ctrl', indent, 'do  {', node.startRow, addrOf(ctx, node.startRow)));
      if (ctx.beginner) out[out.length - 1].note = '同じ処理を、条件が続くあいだ繰り返します。';
      if (last === header) {
        emitBlockBody(node, indent + 1, out, ctx, state, { skipTerminator: true });
      } else {
        emitRange(cfg, header, last - 1, indent + 1, out, ctx, state, loop);
        if (!state.emitted.has(last)) emitBlockBody(tail, indent + 1, out, ctx, state, { skipTerminator: true });
      }
      out.push(line('ctrl', indent, '} while (' + condText(tailCond, ctx) + ');', tail.endRow, addrOf(ctx, tail.endRow)));
      return exit == null ? -1 : exit;
    }

    // Unconditional latch: a real infinite loop. Never invent an unreadable condition.
    if (tail.jump === header) {
      out.push(line('ctrl', indent, 'while (1)  {', node.startRow, addrOf(ctx, node.startRow)));
      emitRange(cfg, header, last, indent + 1, out, ctx, state, loop);
      if (out.length && out[out.length - 1].kind === 'ctrl' && out[out.length - 1].indent === indent + 1 && out[out.length - 1].text === 'continue;') {
        out.pop();
      }
      out.push(line('ctrl', indent, '}', tail.endRow));
      return exit == null ? -1 : exit;
    }
    return header;
  } finally {
    state.openLoops.delete(header);
  }
}

/**
 * if を訳す。戻り値は次に処理する節点。当てはまらなければ null。
 *
 * よくある形:
 *      b.ne  loc_X       ← 条件が成り立たなければ飛ぶ
 *      …then…            ← 飛ばなかったときの中身
 *      b     loc_Y
 *   loc_X:
 *      …else…
 *   loc_Y:
 */
function branchRegion(cfg, start, merge, to) {
  if (start === merge) return new Set();
  const seen = new Set(), stack = [start];
  while (stack.length) {
    const x = stack.pop();
    if (x === merge || seen.has(x)) continue;
    if (!(x >= 0 && x <= to) || !cfg.reachable.has(x)) return null;
    seen.add(x);
    for (const y of cfg.nodes[x].succ) if (y !== merge) stack.push(y);
  }
  return seen;
}

function contiguousRange(set) {
  if (!set || !set.size) return null;
  const xs = Array.from(set).sort((a, b) => a - b);
  for (let k = 1; k < xs.length; k++) if (xs[k] !== xs[k - 1] + 1) return null;
  return { from: xs[0], to: xs[xs.length - 1] };
}

function disjoint(a, b) {
  for (const x of a || []) if (b && b.has(x)) return false;
  return true;
}

function emitIf(cfg, i, to, indent, out, ctx, state, loop) {
  const n = cfg.nodes[i];
  const taken = n.condTarget, fall = n.fall;
  if (taken == null || fall == null || taken <= i) return null;
  const merge = cfg.ipdom && cfg.ipdom[i] != null ? cfg.ipdom[i] : null;
  if (merge == null || merge <= i || merge > to) return null;

  const takenSet = branchRegion(cfg, taken, merge, to);
  const fallSet = branchRegion(cfg, fall, merge, to);
  if (!takenSet || !fallSet || !disjoint(takenSet, fallSet)) return null;
  const tr = contiguousRange(takenSet), fr = contiguousRange(fallSet);
  if (takenSet.size && !tr) return null;
  if (fallSet.size && !fr) return null;
  if ([...takenSet, ...fallSet].some((x) => state.emitted.has(x))) return null;

  emitBlockBody(n, indent, out, ctx, state, { skipTerminator: true });
  if (!takenSet.size && !fallSet.size) return merge;

  if (!takenSet.size) {
    const cond = negate(n.cond);
    out.push(line('ctrl', indent, 'if (' + condText(cond, ctx) + ')  {', n.endRow, addrOf(ctx, n.endRow)));
    emitRange(cfg, fr.from, fr.to, indent + 1, out, ctx, state, loop);
    out.push(line('ctrl', indent, '}', null));
    return merge;
  }
  if (!fallSet.size) {
    out.push(line('ctrl', indent, 'if (' + condText(n.cond, ctx) + ')  {', n.endRow, addrOf(ctx, n.endRow)));
    emitRange(cfg, tr.from, tr.to, indent + 1, out, ctx, state, loop);
    out.push(line('ctrl', indent, '}', null));
    return merge;
  }

  const cond = negate(n.cond); // fall-through path is the source-level "then" arm
  out.push(line('ctrl', indent, 'if (' + condText(cond, ctx) + ')  {', n.endRow, addrOf(ctx, n.endRow)));
  emitRange(cfg, fr.from, fr.to, indent + 1, out, ctx, state, loop);
  out.push(line('ctrl', indent, '} else {', cfg.nodes[taken].startRow));
  emitRange(cfg, tr.from, tr.to, indent + 1, out, ctx, state, loop);
  out.push(line('ctrl', indent, '}', null));
  return merge;
}

/**
 * Exact fallback for optimized/irreducible/disconnected layouts.
 * Blocks are emitted once in physical address order.  Internal control-flow is
 * represented with explicit gotos, so this mode never has to guess a source
 * language structure and never moves a hidden cleanup block somewhere else.
 */
function emitLinearCfg(cfg, out, ctx, state) {
  for (let i = 0; i < cfg.nodes.length; i++) {
    const n = cfg.nodes[i];
    emitBlockBody(n, 1, out, ctx, state, { skipTerminator: true });

    if (n.cond && n.condTarget != null) {
      // If both outcomes are literally the next block, the branch has no
      // observable control-flow effect and can be omitted from pseudocode.
      if (n.condTarget === n.fall) continue;
      const t = labelOf(cfg.nodes[n.condTarget], ctx);
      state.labels.add(t);
      out.push(line('ctrl', 1, 'if (' + condText(n.cond, ctx) + ') goto ' + t + ';',
        n.endRow, addrOf(ctx, n.endRow)));
      state.gotos++;
      if (n.fall != null && n.fall !== i + 1) {
        const f = labelOf(cfg.nodes[n.fall], ctx);
        state.labels.add(f);
        out.push(line('ctrl', 1, 'goto ' + f + ';', n.endRow));
        state.gotos++;
      }
      continue;
    }

    if (n.jump != null && n.jump !== i + 1) {
      const t = labelOf(cfg.nodes[n.jump], ctx);
      state.labels.add(t);
      out.push(line('ctrl', 1, 'goto ' + t + ';', n.endRow, addrOf(ctx, n.endRow)));
      state.gotos++;
    }
    // Unknown-target `br`/conditional branches are deliberately left in the
    // block as __asm by emitBlockBody; pretending to know their target is worse.
  }
}

/** Final correctness net: every Basic Block in the function must appear at least once. */
function recoverUnemittedBlocks(cfg, out, ctx, state) {
  const all = cfg.nodes.map((_, i) => i);
  const before = all.filter((i) => !state.emitted.has(i));
  for (const i of before) {
    if (state.emitted.has(i)) continue;
    const n = cfg.nodes[i];
    const own = labelOf(n, ctx);
    state.labels.add(own);
    emitBlockBody(n, 1, out, ctx, state, { skipTerminator: true });
    state.recovered++;
    if (n.cond && n.condTarget != null) {
      const t = labelOf(cfg.nodes[n.condTarget], ctx);
      state.labels.add(t);
      out.push(line('ctrl', 1, 'if (' + condText(n.cond, ctx) + ') goto ' + t + ';', n.endRow, addrOf(ctx, n.endRow)));
      state.gotos++;
      if (n.fall != null) {
        const f = labelOf(cfg.nodes[n.fall], ctx);
        state.labels.add(f);
        out.push(line('ctrl', 1, 'goto ' + f + ';', n.endRow)); state.gotos++;
      }
    } else if (n.jump != null) {
      const t = labelOf(cfg.nodes[n.jump], ctx);
      state.labels.add(t);
      out.push(line('ctrl', 1, 'goto ' + t + ';', n.endRow, addrOf(ctx, n.endRow))); state.gotos++;
    } else if (n.fall != null && n.succ.length) {
      const f = labelOf(cfg.nodes[n.fall], ctx);
      state.labels.add(f);
      out.push(line('ctrl', 1, 'goto ' + f + ';', n.endRow)); state.gotos++;
    }
  }
  const missing = all.filter((i) => !state.emitted.has(i)).length;
  const reachableMissing = Array.from(cfg.reachable).filter((i) => !state.emitted.has(i)).length;
  return { total: cfg.nodes.length, reachable: cfg.reachable.size, emitted: state.emitted.size,
    recovered: state.recovered, missing, reachableMissing };
}

function isPcRelBranchMnemonic(base) {
  return base === 'b' || /^b\.\w+$/.test(base) || /^(cbz|cbnz|tbz|tbnz)$/.test(base);
}

function parseBranchImmTarget(insn) {
  if (!insn) return null;
  if (insn.branchTarget != null) {
    try { return BigInt(insn.branchTarget); } catch { /* ignore */ }
  }
  const ops = insn.ops || [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op && op.k === 'imm' && op.value != null) {
      try { return BigInt(op.value); } catch { /* ignore */ }
    }
  }
  const raw = String(insn.operands || '').trim();
  const m = /#?(0x[0-9a-fA-F]+)\s*$/.exec(raw);
  if (m) {
    try { return BigInt(m[1]); } catch { /* ignore */ }
  }
  return null;
}

function resolveInFunctionBranchTarget(insn, ctx) {
  const targetAddr = parseBranchImmTarget(insn);
  if (targetAddr == null) return null;
  let targetInsn = ctx.byAddr ? ctx.byAddr.get(targetAddr) : null;
  if (!targetInsn) {
    const trow = ctx.rowOfAddress(targetAddr);
    if (trow != null) targetInsn = ctx.byRow.get(trow) || null;
  }
  if (!targetInsn) return null;
  const addr = targetInsn.address != null ? targetInsn.address : targetAddr;
  const label = 'loc_' + addr.toString(16).toUpperCase();
  return { insn: targetInsn, row: targetInsn.row, addr, label };
}

function labelOf(node, ctx) {
  const a = addrOf(ctx, node.startRow);
  return 'loc_' + (a != null ? a.toString(16).toUpperCase() : node.startRow);
}

function addrOf(ctx, row) {
  const insn = ctx.byRow.get(row);
  return insn ? insn.address : ctx.addrOfRow(row);
}

/* ── 条件 ───────────────────────────────────────────────── */

/**
 * 分岐命令から条件を作る。
 * cmp / subs で作られたフラグは、直前をさかのぼって左右の値を拾う。
 */
function conditionOf(insn, ctx) {
  const base = (insn.mnemonic || '').toLowerCase();
  if (base === 'cbz' || base === 'cbnz') {
    const r = insn.ops[0];
    return { kind: 'zero', reg: r ? operandText(r, ctx, insn) : '?', neg: base === 'cbnz' };
  }
  if (base === 'tbz' || base === 'tbnz') {
    const r = insn.ops[0];
    const bit = insn.ops[1] && insn.ops[1].value != null ? Number(insn.ops[1].value) : 0;
    return { kind: 'bit', reg: r ? operandText(r, ctx, insn) : '?', bit, neg: base === 'tbnz' };
  }
  const m = /^b\.(\w+)$/.exec(base);
  if (m) {
    const cmp = findCompare(insn, ctx);
    return { kind: 'flag', cc: m[1], cmp };
  }
  return { kind: 'unknown', text: insn.mnemonic + ' ' + insn.operands };
}

function parseFlagProducer(p, ctx, consumer) {
  if (!p || typeof p !== 'object') return null;
  const b = (typeof p.mnemonic === 'string' ? p.mnemonic : '').toLowerCase();
  if (!/^(cmp|cmn|tst|subs|adds|ands|bics|fcmp|fcmpe)$/.test(b)) return null;
  const pOps = Array.isArray(p.ops) ? p.ops : [];
  const isTwoOp = b === 'cmp' || b === 'cmn' || b === 'tst' || b === 'fcmp' || b === 'fcmpe';
  const a = pOps[isTwoOp ? 0 : 1];
  const c = pOps[isTwoOp ? 1 : 2];
  const widthOp = a || pOps[0];
  const bits = widthOp && widthOp.k === 'reg' && widthOp.bits === 32 ? 32 : 64;
  let inPlaceDst = null;
  if ((b === 'subs' || b === 'adds') && pOps[0] && pOps[1]) {
    const dstReg = regOf(pOps[0]);
    const srcReg = regOf(pOps[1]);
    // REG-ARM64-ADDS-FLAGS (#10101): ADDS X10,X9,X10 overwrites
    // the second input. The same result rule applies to either input.
    if (dstReg && dstReg !== 'zr' && (b === 'adds' || dstReg === srcReg)) {
      const defNode = ctx?.values?.defAt?.(p.row, dstReg);
      const isMaterialized = !ctx?.material || !defNode || Boolean(ctx.material.material?.has(defNode));
      if (isMaterialized) {
        inPlaceDst = nameForDef(ctx, p.row, dstReg);
      }
    }
  }
  return {
    op: b,
    left: a ? operandText(a, ctx, p) : '?',
    right: c ? operandText(c, ctx, p) : '0',
    leftOp: a || null,
    rightOp: c || null,
    cmpInsn: p,
    row: p.row,
    bits,
    inPlaceDst,
    adjacent:consumer?.row === p.row + 1,
  };
}

function clobbersNzcv(p) {
  if (!p) return false;
  if (p.isCall || p.isReturn) return true;
  const b = (p.mnemonic || '').toLowerCase();
  if (/^(fccmp|fccmpe|negs|adcs|sbcs|ngcs|rmif|setf8|setf16|cfinv|axflag|xaflag)$/.test(b)) return true;
  if (b === 'msr') {
    if (/^\s*nzcv\b/i.test(String(p.operands || ''))) return true;
    const op0 = p.ops?.[0];
    if (op0 && String(op0.reg || op0.name || op0.text || '').toLowerCase() === 'nzcv') return true;
  }
  if (Array.isArray(p.writes) && p.writes.includes('nzcv')) return true;
  return false;
}

/** フラグを作った直前の cmp / subs / tst を探す（基本ブロック内→CFG前任者）。 */
function findCompare(insn, ctx) {
  const parseCcmpOp = (p) => {
    const b = (p.mnemonic || '').toLowerCase();
    if (b !== 'ccmp' && b !== 'ccmn') return null;
    const ops = p.ops || [];
    if (ops.length < 4) return null;
    const a = ops[0], c = ops[1], nzcvOp = ops[2], condOp = ops[3];
    const nzcv = nzcvOp && nzcvOp.k === 'imm' && nzcvOp.value != null ? Number(nzcvOp.value) & 0xf : null;
    const cond = condOp && condOp.k === 'cond' ? String(condOp.cond || condOp.text || '').toLowerCase() : null;
    if (nzcv == null || !cond) return null;
    const bits = a && a.k === 'reg' && a.bits === 32 ? 32 : 64;
    return {
      op: b === 'ccmn' ? 'cmn' : 'cmp',
      left: a ? operandText(a, ctx, p) : '?',
      right: c ? operandText(c, ctx, p) : '0',
      leftOp: a || null,
      rightOp: c || null,
      nzcv,
      cond,
      row: p.row,
      bits,
    };
  };
  const scanRows = (rows, beforeRow) => {
    const ccmpChain = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (beforeRow != null && r >= beforeRow) continue;
      const p = ctx.byRow.get(r);
      if (!p || p.data) continue;
      const cc = parseCcmpOp(p);
      if (cc) { ccmpChain.push(cc); continue; }
      const hit = parseFlagProducer(p, ctx, insn);
      if (hit) {
        if (ccmpChain.length) {
          ccmpChain.reverse();
          return Object.assign({}, hit, { ccmpChain });
        }
        return hit;
      }
      if (clobbersNzcv(p)) return 'CLOBBERED';
    }
    return ccmpChain.length ? 'CLOBBERED' : null;
  };
  const nodes = ctx.flowNodes;
  const bi = ctx.nodeOfRow ? ctx.nodeOfRow(insn.row) : -1;
  if (nodes && bi >= 0 && nodes[bi]) {
    const local = scanRows(nodes[bi].rows, insn.row);
    if (local === 'CLOBBERED') return null;
    if (local) {
      const clobberedBetween = new Set();
      for (const r of nodes[bi].rows) {
        if (r <= local.row || r >= insn.row) continue;
        const mid = ctx.byRow.get(r);
        if (!mid) continue;
        for (const w of mid.writes || []) {
          if (w && w !== 'nzcv') clobberedBetween.add(w);
        }
        const midBase = (mid.mnemonic || '').toLowerCase();
        if (midBase === 'movi' && mid.ops?.[0]?.k === 'reg') {
          const rk0 = regOf(mid.ops[0]);
          if (rk0) clobberedBetween.add(rk0);
        }
      }
      if (clobberedBetween.size && ctx.values) {
        const resolveClobberedOp = (op, fallback) => {
          const rk = op && op.k === 'reg' ? regOf(op) : null;
          if (!rk || !clobberedBetween.has(rk)) return fallback;
          const rawV = ctx.values.at(local.row, rk);
          const v = rawV && rawV.k === 'reg' && rawV.prevDef ? rawV.prevDef : rawV;
          if (!v || v.k === 'reg') return fallback;
          const rendered = exprText(ctx, v, v, local.row);
          return rendered || fallback;
        };
        const newLeft = resolveClobberedOp(local.leftOp, local.left);
        const newRight = resolveClobberedOp(local.rightOp, local.right);
        if (newLeft !== local.left || newRight !== local.right) {
          return Object.assign({}, local, { left: newLeft, right: newRight });
        }
      }
      return local;
    }
    const resolvePred = (idx, depth, visited) => {
      if (depth > 6 || visited.has(idx)) return null;
      visited.add(idx);
      const nd = nodes[idx];
      if (!nd) return null;
      const hit = scanRows(nd.rows, null);
      if (hit === 'CLOBBERED') return 'CLOBBERED';
      if (hit) return hit;
      const preds = (nd.pred || []).filter((pIdx) => pIdx !== idx && !visited.has(pIdx));
      if (!preds.length) return null;
      if (preds.length === 1) return resolvePred(preds[0], depth + 1, visited);
      let agreed = null;
      for (const pIdx of preds) {
        const sub = resolvePred(pIdx, depth + 1, new Set(visited));
        if (!sub || sub === 'CLOBBERED') return null;
        if (!agreed) agreed = sub;
        else if (agreed.row !== sub.row) return null;
      }
      return agreed;
    };
    const startPreds = (nodes[bi].pred || []).filter((pIdx) => pIdx !== bi);
    if (startPreds.length === 1) {
      const res = resolvePred(startPreds[0], 0, new Set([bi]));
      return res === 'CLOBBERED' ? null : res;
    }
    if (startPreds.length > 1) {
      let agreed = null;
      for (const pIdx of startPreds) {
        const res = resolvePred(pIdx, 0, new Set([bi]));
        if (!res || res === 'CLOBBERED') return null;
        if (!agreed) agreed = res;
        else if (agreed.row !== res.row) return null;
      }
      return agreed;
    }
    return null;
  }
  const blocks = (ctx.model && ctx.model.basicBlocks) || [];
  const blk = blocks.find((b) => insn.row >= b.startRow && insn.row <= b.endRow);
  if (blk) {
    const local = scanRows(blk.rows, insn.row);
    return local === 'CLOBBERED' ? null : local;
  }
  for (let r = insn.row - 1; r >= insn.row - 12; r--) {
    const p = ctx.byRow.get(r);
    if (!p) continue;
    const hit = parseFlagProducer(p, ctx, insn);
    if (hit) return hit;
    if (clobbersNzcv(p)) break;
  }
  return null;
}

function negate(cond) {
  if (!cond) return cond;
  if (cond.kind === 'flag') return Object.assign({}, cond, { cc: COND_INVERSE[cond.cc] || cond.cc });
  if (cond.kind === 'zero' || cond.kind === 'bit') return Object.assign({}, cond, { neg: !cond.neg });
  return cond;
}

function condText(cond, ctx) {
  if (!cond) return '1';
  if (cond.kind === 'zero') return cond.reg + (cond.neg ? ' != 0' : ' == 0');
  if (cond.kind === 'bit') {
    const one = Number(cond.bit) >= 31 ? '1ULL' : '1';
    return '(' + cond.reg + ' & (' + one + ' << ' + cond.bit + '))' + (cond.neg ? ' != 0' : ' == 0');
  }
  if (cond.kind === 'flag') {
    const op = COND_OPS[cond.cc] || cond.cc;
    if (cond.cc === 'al') return '1';
    if (cond.cc === 'nv') return '1';
    if (cond.cc === 'never') return '0';
    if (!cond.cmp) return 'flag_' + cond.cc;
    if (Array.isArray(cond.cmp.ccmpChain) && cond.cmp.ccmpChain.length) {
      const evalNzcv = (nzcv, cc) => {
        const N = (nzcv >> 3) & 1, Z = (nzcv >> 2) & 1, C = (nzcv >> 1) & 1, V = nzcv & 1;
        switch (cc) {
          case 'eq': return Z === 1;
          case 'ne': return Z === 0;
          case 'cs': case 'hs': return C === 1;
          case 'cc': case 'lo': return C === 0;
          case 'mi': return N === 1;
          case 'pl': return N === 0;
          case 'vs': return V === 1;
          case 'vc': return V === 0;
          case 'hi': return C === 1 && Z === 0;
          case 'ls': return C === 0 || Z === 1;
          case 'ge': return N === V;
          case 'lt': return N !== V;
          case 'gt': return Z === 0 && N === V;
          case 'le': return Z === 1 || N !== V;
          default: return null;
        }
      };
      const baseCmp = Object.assign({}, cond.cmp, { ccmpChain: null });
      const evalChain = (idx, targetCc) => {
        if (idx < 0) return condText({ kind: 'flag', cc: targetCc, cmp: baseCmp }, ctx);
        const step = cond.cmp.ccmpChain[idx];
        const fb = evalNzcv(step.nzcv, targetCc);
        if (fb == null) return 'flag_' + targetCc;
        const stepExpr = condText({ kind: 'flag', cc: targetCc, cmp: step }, ctx);
        if (fb) {
          const invCond = COND_INVERSE[step.cond] || step.cond;
          const priorFalse = evalChain(idx - 1, invCond);
          return '((' + priorFalse + ') || (' + stepExpr + '))';
        }
        const priorTrue = evalChain(idx - 1, step.cond);
        return '((' + priorTrue + ') && (' + stepExpr + '))';
      };
      return evalChain(cond.cmp.ccmpChain.length - 1, cond.cc);
    }
    // REG-ARM64-ADDS-FLAGS (#10101, expr-magic-division-evicted).
    // With -16 + 8, MI must test -8, not a second addition. Only an
    // adjacent Z/N use can rely on the result register. A later write
    // (e.g. ADD X10,X2,#16 before B.NE) or a C/V consumer needs both
    // original inputs, captured before the producer modifies either.
    if (cond.cmp.op === 'adds' && cond.cmp.inPlaceDst) {
      const width = cond.cmp.bits;
      if (cond.cmp.adjacent && /^(eq|ne|mi|pl)$/.test(cond.cc)) {
        const sign = cond.cc === 'mi' || cond.cc === 'pl';
        return '(' + (sign ? 'int' : 'uint') + width + ')(' + cond.cmp.inPlaceDst + ') ' + op + (sign ? '' : ' 0');
      }
      const saved = flagOperandSnapshot(cond.cmp, ctx);
      if (!saved) return 'flag_' + cond.cc;
      const {left, right} = saved;
      const sum = '(' + left + ' + ' + right + ')';
      if (cond.cc === 'hi') return '(' + sum + ' < ' + left + ' && ' + sum + ' != 0)';
      if (cond.cc === 'ls') return '(' + sum + ' >= ' + left + ' || ' + sum + ' == 0)';
      if (cond.cc === 'vs' || cond.cc === 'vc') {
        return '(int' + width + ')(~(' + left + ' ^ ' + right + ') & (' + left + ' ^ ' + sum + ')) ' +
          (cond.cc === 'vs' ? '< 0' : '>= 0');
      }
      cond = { ...cond, cmp:{ ...cond.cmp, left, right } };
    }
    if (cond.cc === 'vs') return 'flag_vs /* overflow(' + cond.cmp.left + ', ' + cond.cmp.right + ') */';
    if (cond.cc === 'vc') return '!flag_vs /* !overflow(' + cond.cmp.left + ', ' + cond.cmp.right + ') */';
    if (cond.cmp.op === 'tst' || cond.cmp.op === 'ands' || cond.cmp.op === 'bics') {
      const expr = cond.cmp.op === 'bics'
        ? '(' + cond.cmp.left + ' & ~(' + cond.cmp.right + '))'
        : '(' + cond.cmp.left + ' & ' + cond.cmp.right + ')';
      const signedTy = cond.cmp.bits === 32 ? 'int32' : 'int64';
      if (cond.cc === 'eq') return expr + ' == 0';
      if (cond.cc === 'ne') return expr + ' != 0';
      if (cond.cc === 'mi' || cond.cc === 'lt') return '((' + signedTy + ')' + expr + ' < 0)';
      if (cond.cc === 'pl' || cond.cc === 'ge') return '((' + signedTy + ')' + expr + ' >= 0)';
      if (cond.cc === 'le') return '((' + signedTy + ')' + expr + ' <= 0)';
      if (cond.cc === 'gt') return '((' + signedTy + ')' + expr + ' > 0)';
      if (cond.cc === 'hi' || cond.cc === 'cs' || cond.cc === 'hs') return '0';
      if (cond.cc === 'ls' || cond.cc === 'cc' || cond.cc === 'lo') return '1';
      return expr + ' != 0';
    }
    if (cond.cmp.op === 'cmn' || cond.cmp.op === 'adds') {
      const sum = '(' + cond.cmp.left + ' + ' + cond.cmp.right + ')';
      const uTy = cond.cmp.bits === 32 ? 'uint32' : 'uint64';
      const sTy = cond.cmp.bits === 32 ? 'int32' : 'int64';
      const uSum = '((' + uTy + ')(' + cond.cmp.left + ') + (' + uTy + ')(' + cond.cmp.right + '))';
      if (cond.cc === 'eq' || cond.cc === 'ne') {
        return sum + ' ' + op + ' 0';
      }
      if (cond.cc === 'lt' || cond.cc === 'le' || cond.cc === 'gt' || cond.cc === 'ge') {
        const sA = '(' + sTy + ')(' + cond.cmp.left + ')';
        const sB = '(' + sTy + ')(' + cond.cmp.right + ')';
        const sSum = '(' + sTy + ')' + uSum;
        const nNeV = '((' + sA + ' < 0 && ' + sB + ' < 0) || ((' + sA + ' < 0 || ' + sB + ' < 0) && ' + sSum + ' < 0))';
        if (cond.cc === 'lt') return nNeV;
        if (cond.cc === 'ge') return '!(' + nNeV + ')';
        if (cond.cc === 'le') return '(' + uSum + ' == 0 || ' + nNeV + ')';
        return '(' + uSum + ' != 0 && !(' + nNeV + '))';
      }
      if (cond.cc === 'mi' || cond.cc === 'pl') return '(' + sTy + ')' + uSum + ' ' + op;
      if (cond.cc === 'cs' || cond.cc === 'hs') {
        return '(' + uSum + ' < (' + uTy + ')(' + cond.cmp.left + '))';
      }
      if (cond.cc === 'cc' || cond.cc === 'lo') {
        return '(' + uSum + ' >= (' + uTy + ')(' + cond.cmp.left + '))';
      }
    }
    if (cond.cmp.op === 'fcmp' || cond.cmp.op === 'fcmpe') {
      if (cond.cc === 'mi' || cond.cc === 'lo' || cond.cc === 'cc') return cond.cmp.left + ' < ' + cond.cmp.right;
      if (cond.cc === 'ls') return cond.cmp.left + ' <= ' + cond.cmp.right;
      if (cond.cc === 'ge') return cond.cmp.left + ' >= ' + cond.cmp.right;
      if (cond.cc === 'gt') return cond.cmp.left + ' > ' + cond.cmp.right;
      if (cond.cc === 'hi') return '!(' + cond.cmp.left + ' <= ' + cond.cmp.right + ')';
      if (cond.cc === 'pl' || cond.cc === 'hs' || cond.cc === 'cs') return '!(' + cond.cmp.left + ' < ' + cond.cmp.right + ')';
      if (cond.cc === 'lt') return '!(' + cond.cmp.left + ' >= ' + cond.cmp.right + ')';
      if (cond.cc === 'le') return '!(' + cond.cmp.left + ' > ' + cond.cmp.right + ')';
    }
    if (cond.cmp.op === 'subs' && /^(lt|le|gt|ge)$/.test(cond.cc)) {
      const p = cond.cmp.cmpInsn;
      const d = regOf(p?.ops?.[0]);
      if (d && d !== 'zr' && (d === regOf(p.ops[1]) || d === regOf(p.ops[2]))) {
        const snapshot = flagOperandSnapshot(cond.cmp, ctx);
        if (snapshot) {
          const ty = snapshot.bits === 32 ? 'int32' : 'int64';
          return '(' + ty + ')' + snapshot.left + ' ' + op + ' (' + ty + ')' + snapshot.right;
        }
      }
    }
    if (cond.cmp.op === 'subs' && cond.cmp.inPlaceDst &&
        /^(eq|ne|mi|pl)$/.test(cond.cc)) {
      // Equality does not depend on signedness; keep the main-line form.
      const lhs = cond.cmp.bits === 32 || /^(mi|pl)$/.test(cond.cc)
        ? '(' + (cond.cmp.bits === 32 ? 'int32' : 'int64') + ')(' + cond.cmp.inPlaceDst + ')'
        : cond.cmp.inPlaceDst;
      const cmpOp = cond.cc === 'mi' ? '<' : cond.cc === 'pl' ? '>=' : op;
      return lhs + ' ' + cmpOp + ' 0';
    }
    if ((cond.cmp.op === 'subs' || cond.cmp.op === 'cmp') && (cond.cc === 'mi' || cond.cc === 'pl')) {
      const rel = cond.cc === 'mi' ? '< 0' : '>= 0';
      const castTy = cond.cmp.bits === 32 ? 'int32' : 'int64';
      if (cond.cmp.right === '0' || cond.cmp.right === '#0') {
        return '(' + castTy + ')(' + cond.cmp.left + ') ' + rel;
      }
      const uTy = cond.cmp.bits === 32 ? 'uint32' : 'uint64';
      return '(' + castTy + ')((' + uTy + ')(' + cond.cmp.left + ') - (' + uTy + ')(' + cond.cmp.right + ')) ' + rel;
    }
    if (/^(< 0|>= 0)$/.test(op)) return cond.cmp.left + ' ' + op;
    if (/^(lo|ls|hi|hs|cc|cs)$/.test(cond.cc) && cond.cmp.op !== 'fcmp' && cond.cmp.op !== 'fcmpe') {
      const uTy = cond.cmp.bits === 32 ? 'uint32' : 'uint64';
      return '(' + uTy + ')(' + cond.cmp.left + ') ' + op + ' (' + uTy + ')(' + cond.cmp.right + ')';
    }
    if (/^(lt|le|gt|ge)$/.test(cond.cc) && cond.cmp.op !== 'fcmp' && cond.cmp.op !== 'fcmpe') {
      const ty = cond.cmp.bits === 32 ? 'int32' : 'int64';
      const operand = value => /^-?[0-9]+$/.test(value) && Number(value) >= -2147483647 &&
        Number(value) <= 2147483647 || hasOuterCast(value, ty) ? value : '(' + ty + ')(' + value + ')';
      return operand(cond.cmp.left) + ' ' + op + ' ' + operand(cond.cmp.right);
    }
    return cond.cmp.left + ' ' + op + ' ' + cond.cmp.right;
  }
  void ctx;
  return '/* ' + (cond.text || '?') + ' */ 1';
}

// True when `text` is already `(ty)` applied to one identifier or one
// parenthesized group, so another `(ty)` cast would only repeat it.
function hasOuterCast(text, ty) {
  const prefix = '(' + ty + ')';
  if (typeof text !== 'string' || !text.startsWith(prefix)) return false;
  const rest = text.slice(prefix.length);
  if (/^[A-Za-z_]\w*$/.test(rest)) return true;
  if (!rest.startsWith('(')) return false;
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '(') depth++;
    else if (rest[i] === ')' && --depth === 0) return i === rest.length - 1;
  }
  return false;
}

// Capture pre-write values at the ADDS or SUBS instruction, rather than comparing
// the wrapped result against zero (which drops the overflow flag).
function flagOperandSnapshot(cmp, ctx) {
  if (!ctx?.flagSnapshots || !Number.isSafeInteger(cmp.row) || cmp.row < 0) return null;
  const old = ctx.flagSnapshots.get(cmp.row);
  if (old) return old;
  const p = cmp.cmpInsn;
  const bits = cmp.bits === 32 ? 32 : 64;
  const left = operandText(p.ops[1], ctx, p, { unsigned:true });
  let right = operandText(p.ops[2], ctx, p, { unsigned:true });
  const sh = p.ops[2]?.k === 'reg' ? p.ops[2].shift : null;
  if (sh) {
    const amount = Number(sh.amount ?? 0);
    const u = 'uint' + bits + '_t';
    const si = 'int' + bits + '_t';
    const ext = /^(s|u)xt([bhwx])$/.exec(sh.op);
    if (ext) {
      const width = {b:8,h:16,w:32,x:64}[ext[2]];
      const et = (ext[1] === 's' ? 'int' : 'uint') + width + '_t';
      right = '(' + u + ')((' + (ext[1] === 's' ? si : u) + ')((' + et + ')(' + right + ')))';
      if (amount) right = '(' + right + ' << ' + amount + ')';
    } else if (sh.op === 'ror') {
      right = rorExpr('(' + u + ')(' + right + ')', amount, bits);
    } else if (sh.op === 'lsl' || sh.op === 'lsr' || sh.op === 'asr') {
      right = '((' + (sh.op === 'asr' ? si : u) + ')(' + right + ') ' +
        shiftOp(sh.op) + ' ' + amount + ')';
    } else return null;
  }
  const prefix = cmp.op === 'adds' ? '__hex_adds_' : '__hex_subs_';
  const snapshot = {
    bits, left:prefix + 'l' + cmp.row, right:prefix + 'r' + cmp.row, operator:cmp.op === 'adds' ? ' + ' : ' - ',
    leftExpr:left, rightExpr:right,
  };
  ctx.flagSnapshots.set(cmp.row, snapshot);
  return snapshot;
}

function condNote(cond) {
  if (!cond) return '条件が成り立つ';
  if (cond.kind === 'zero') return cond.reg + ' が 0 ' + (cond.neg ? 'でない' : 'の');
  if (cond.kind === 'bit') return cond.reg + ' の ' + cond.bit + ' ビット目が ' + (cond.neg ? '1 である' : '0 である');
  if (cond.kind === 'flag') {
    const ja = COND_JA[cond.cc] || cond.cc;
    if (cond.cmp) return cond.cmp.left + ' が ' + cond.cmp.right + ' より ' + ja;
    return ja;
  }
  return '条件が成り立つ';
}

/* ────────────────────────────────────────────────────────────
   B. 式の復元
   ──────────────────────────────────────────────────────────── */

function regOf(op) {
  if (!op || op.k !== 'reg') return null;
  if (op.cls === 'zr') return 'zr';
  if (op.cls === 'sp') return 'sp';
  if (op.cls === 'gp') return 'x' + op.num;
  if (op.cls === 'fp' || op.cls === 'vec') return 'v' + op.num;
  return null;
}

/** レジスタの変数名。引数は a1, a2 … に、それ以外はレジスタ名のまま。 */
function varOf(reg, ctx) {
  if (!reg) return '0 /* unknown */';
  if (reg === 'zr') return '0';
  if (reg === 'sp') return 'sp';
  const custom = ctx.notes && ctx.funcAddr != null ? ctx.notes.varName(ctx.funcAddr, reg) : null;
  if (custom) return custom;
  if (ctx.carry && reg === ctx.carry.reg) { ctx.usedVars.add('result'); return 'result'; }
  const alias = ctx.aliases ? ctx.aliases.get(reg) : null;
  if (alias) return alias;
  ctx.usedVars.add(reg);
  return reg;
}

function hexImm(v) {
  if (v == null) return '0';
  const neg = v < 0n;
  const a = neg ? -v : v;
  if (a < 10n) return (neg ? '-' : '') + a.toString();
  return (neg ? '-' : '') + '0x' + a.toString(16).toUpperCase();
}

/** オペランド 1 つを C の式にする。 */
function sanitizeFallbackOperand(text) {
  const s = String(text ?? '').trim();
  if (!s) return '0 /* unknown */';
  if (/^#?(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(s)) return s.replace(/^#/, '');
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return s;
  return '0 /* ' + s.replace(/\*\//g, '* /') + ' */';
}

function operandText(op, ctx, insn, opts = null) {
  if (!op) return '0 /* unknown */';
  if (op.k === 'reg') {
    const reg = regOf(op);
    const value = insn && ctx.values ? ctx.values.at(insn.row, reg) : null;
    const resolved = value ? exprText(ctx, value, null, insn ? insn.row : null, reg) : null;
    const base = resolved || varOf(reg, ctx);
    if (op.bits === 32 && op.cls === 'gp') {
      const castTy = opts?.unsigned ? 'uint32' : 'int32';
      return '(' + castTy + ')' + (resolved ? '(' + base + ')' : base);
    }
    return base;
  }
  if (op.k === 'imm') {
    if (op.value == null && op.float != null) return String(op.float);
    let s = hexImm(op.value);
    if (op.shift && op.shift.amount) s = '(' + s + ' << ' + op.shift.amount + ')';
    return s;
  }
  if (op.k === 'mem') return memText(op, ctx, insn);
  if (op.k === 'cond') return op.text;
  return op.text ? sanitizeFallbackOperand(op.text) : '0 /* unknown */';
}

/**
 * C type of a memory access, from its size.
 *
 * Guard (REG-QREG-STORE-WIDTH): `ldr q0,[x0]; str q0,[sp,#0x70]` was written
 * `*(uint64 *)(sp - 0x80) = v0`, dropping the upper 64 bits: typeFromAccess has
 * no 16-byte integer and answers uint64. Expected `*(uint128 *)(...) = v0`.
 * Regression: tests/decompiler/legacy-memory-access-fidelity.test.mjs
 */
function memAccessType(size, float) {
  return !float && size === 16 ? 'uint128' : typeFromAccess(size, { float });
}

/** [x0, #0x20] を *(型 *)(x0 + 0x20) に。名前が分かっていれば x0->hp に。 */
function memText(op, ctx, insn, extraDisp = 0n, baseOverride = null) {
  const base = regOf(op.base);
  const rawDisp = op.disp && op.disp.value != null ? op.disp.value : 0n;
  const disp = rawDisp + BigInt(extraDisp || 0n);
  const size = insn && insn.memory ? (insn.memory.size || 8) : 8;
  const op0 = insn && insn.ops && insn.ops[0];
  const op0Vec = !!(op0 && op0.k === 'reg' && (op0.cls === 'fp' || op0.cls === 'vec') &&
    ctx && ctx.vecRegs && ctx.vecRegs.has('v' + op0.num));
  const float = !op0Vec && !!(op0 && op0.k === 'reg' && (op0.cls === 'fp' || op0.cls === 'vec'));

  // REG-INDEXED-STACK-SLOT: `[sp, x9]` is not the slot at sp+0, see
  // collectEscapedStackRanges.
  if ((base === 'sp' || base === 'x29') && !op.index) {
    const spDisp = toSpDisp(base, disp, ctx);
    if (spDisp != null && isEscapedStackDisp(spDisp, ctx)) {
      return '*(' + memAccessType(size, float) + ' *)(uintptr_t)' + stackAddrExpr(spDisp, ctx);
    }
    return slotName(base, disp, ctx);
  }

  /* 行き先が 1 つに決まっているなら、レジスタ経由ではなくその場所を書く */
  const ref = insn ? ctx.refOf.get(insn.row) : null;
  if (ref && ref.load && !op.index && baseOverride == null) {
    const refAddr = ref.addr + BigInt(extraDisp || 0n);
    if (float && ref.bytes) {
      const fpLit = decodeRodataFloatLiteral(ref.bytes, size, Number(extraDisp || 0n));
      if (fpLit != null) return fpLit;
    }
    const sym = ctx.symbolFor(refAddr);
    if (sym) return sanitizeLegacyCallLabel(sym);
    if (!float && (size === 1 || size === 2 || size === 4 || size === 8)) {
      const signed = /^(ldrs|ldurs|ldpsw)/.test((insn.mnemonic || '').toLowerCase());
      if (ref.bytes) {
        const intLit = decodeRodataIntLiteral(ref.bytes, size, Number(extraDisp || 0n), signed);
        if (intLit != null) return intLit;
      }
      const hit = resolveRodataBytesAt(refAddr, size, ctx);
      if (hit) {
        const intLit = decodeRodataIntLiteral(hit.bytes, size, hit.offset, signed);
        if (intLit != null) return intLit;
      }
    }
    // `global_X` is a 64-bit object: a q-register store through it would write
    // half of the value (REG-QREG-STORE-WIDTH, see memAccessType).
    if (!float && size === 8) {
      return 'global_' + refAddr.toString(16).toUpperCase();
    }
    return '*(' + memAccessType(size, float) + ' *)0x' + refAddr.toString(16).toUpperCase();
  }
  if (!ref && !op.index && baseOverride == null && insn && ctx.values && base && !float && (size === 1 || size === 2 || size === 4 || size === 8)) {
    const bv = ctx.values.at(insn.row, base);
    if (bv && (bv.k === 'addr' || bv.k === 'str') && bv.addr != null) {
      const resolvedAddr = bv.addr + disp;
      const sym = ctx.symbolFor(resolvedAddr);
      if (sym) return sanitizeLegacyCallLabel(sym);
      const signed = /^(ldrs|ldurs|ldpsw)/.test((insn.mnemonic || '').toLowerCase());
      const hit = resolveRodataBytesAt(resolvedAddr, size, ctx);
      if (hit) {
        const intLit = decodeRodataIntLiteral(hit.bytes, size, hit.offset, signed);
        if (intLit != null) return intLit;
      }
    }
  }

  const stackBase = op.index && baseOverride == null && (base === 'sp' || base === 'x29') ? toSpDisp(base, 0n, ctx) : null;
  const baseText = stackBase != null ? stackAddrExpr(stackBase, ctx) : baseOverride != null ? baseOverride : (op.base ? operandText(op.base, ctx, insn) : varOf(base, ctx));
  const named = ctx.fieldFor ? ctx.fieldFor(base, Number(disp), insn ? insn.row : null) : null;
  if (named && named.name) {
    const fieldName = named.name.includes('$') ? sanitizeLegacyCallLabel(named.name) : named.name;
    return (needsParens(baseText) ? '(' + baseText + ')' : baseText) + '->' + fieldName;
  }

  const type = memAccessType(size, float);
  const indexText = op.index ? operandText(op.index, ctx, insn) : null;
  let indexScaled = indexText;
  if (op.index && op.shift && op.shift.amount) {
    const shOp = String(op.shift.op || 'lsl').toLowerCase();
    const shAmt = Number(op.shift.amount);
    if (shOp === 'lsr') indexScaled = '(' + indexText + ' >> ' + shAmt + ')';
    else if (shOp === 'asr') indexScaled = '((int64)' + indexText + ' >> ' + shAmt + ')';
    else if (Number.isSafeInteger(shAmt) && shAmt > 0 && shAmt <= 30) indexScaled = indexText + ' * ' + (1n << BigInt(shAmt)).toString();
    else indexScaled = '(' + indexText + ' << ' + shAmt + ')';
  }
  const inner = op.index
    ? baseText + ' + ' + indexScaled
    : (disp ? baseText + ' + ' + hexImm(disp) : baseText);
  if (/^global_[0-9A-F]+(?:\s*[+-]\s*(?:0x[0-9A-Fa-f]+|\d+))?$/.test(inner)) {
    return '*(' + type + ' *)(uintptr_t)(' + inner + ')';
  }
  return '*(' + type + ' *)(' + inner + ')';
}

/*
 * この関数のスタックの形を読む。
 *
 *   sub sp, sp, #0x190      ← 置き場のぶんだけ sp を下げる（adjust = 0x190）
 *   add x29, sp, #0x180     ← フレームポインタは、そこから 0x180 上（fpOffset = 0x180）
 *
 * これが分かると、同じ 1 つの置き場を指す 3 通りの書き方を 1 つに揃えられる。
 *
 *   [sp, #0x1c]        ← 命令のオペランド（下げたあとの sp から）
 *   [x29, #-0x60]      ← フレームポインタから
 *   sp - 372           ← 値グラフの式（sp は関数に入った時点のもの）
 *
 * 揃えないと、同じ置き場に var_1C と var_60 と `sp - 372` の 3 つの名前が付く。
 * 実際そうなっていて、逆コンパイル結果の中で同じ変数が別物に見えていた。
 * sp を定数で動かしていない関数（可変長スタック）では null を返し、
 * これまでどおりの書き方に任せる（分からないものを揃えたことにはしない）。
 */
function frameOf(model) {
  let depth = 0n;          // いま sp がどれだけ下がっているか
  let adjust = 0n;         // 本体で使う深さ（＝いちばん深いところ）
  let fpOffset = null;
  const insns = model.instructions || [];
  for (const insn of insns) {
    const base = (insn.mnemonic || '').toLowerCase();
    const ops = insn.ops || [];
    const dst = ops[0];
    /* sub sp, sp, #N */
    if ((base === 'sub' || base === 'add') && dst && dst.k === 'reg' && dst.cls === 'sp') {
      const src = ops[1], imm = ops[2];
      if (!src || src.k !== 'reg' || src.cls !== 'sp') return null;
      if (!imm || imm.k !== 'imm' || imm.value == null) return null;   // sub sp, sp, x8
      /*
       * 出口の `add sp, sp, #0x190` まで足し引きすると 0 に戻ってしまう。
       * 欲しいのは本体を実行しているあいだの深さなので、いちばん深いところを取る。
       */
      depth += base === 'sub' ? imm.value : -imm.value;
      if (depth > adjust) adjust = depth;
      continue;
    }
    /* stp x29, x30, [sp, #-0x10]! — 前置きで sp も下がる */
    const m = insn.memory;
    if (m && m.mode === 'pre' && (m.base || m.baseReg) === 'sp' && m.disp != null) {
      depth -= m.disp;
      if (depth > adjust) adjust = depth;
    }
    /* add x29, sp, #K / mov x29, sp */
    if (dst && dst.k === 'reg' && dst.cls === 'gp' && dst.num === 29 && fpOffset == null) {
      const src = ops[1];
      if (base === 'mov' && src && src.k === 'reg' && src.cls === 'sp') fpOffset = 0n;
      else if (base === 'add' && src && src.k === 'reg' && src.cls === 'sp' &&
               ops[2] && ops[2].k === 'imm' && ops[2].value != null) fpOffset = ops[2].value;
    }
  }
  if (adjust <= 0n) return null;
  return { adjust, fpOffset };
}

function collectEscapedStackRanges(model, frame, savedSlots) {
  if (!frame || !model || !Array.isArray(model.instructions)) return [];
  // Guard (REG-INDEXED-STACK-SLOT): `str x1, [sp, x9]` was written `var_0 = a2`,
  // a fixed slot, whatever x9 is. Expected `*(uint64 *)(sp - 0x60 + x9) = a2`.
  // Such an access can reach every slot, so none may be a separate variable.
  // Regression: tests/decompiler/legacy-memory-access-fidelity.test.mjs
  if (model.instructions.some((insn) => insn.memory?.stack && insn.memory.indexed)) {
    return [{ start: 0n, end: frame.adjust }];
  }
  const escapedBases = new Set();
  for (const insn of model.instructions) {
    const base = (insn.mnemonic || '').toLowerCase();
    const ops = insn.ops || [];
    const dst = ops[0];
    if (!dst || dst.k !== 'reg' || dst.cls !== 'gp' || dst.num === 29) continue;
    const src = ops[1];
    if (!src || src.k !== 'reg') continue;
    if (base === 'mov' && src.cls === 'sp') {
      escapedBases.add(0n);
      continue;
    }
    if ((base === 'add' || base === 'sub') && ops[2] && ops[2].k === 'imm' && ops[2].value != null) {
      const imm = ops[2].value;
      if (src.cls === 'sp' && base === 'add' && imm >= 0n && imm < frame.adjust) {
        escapedBases.add(imm);
      } else if (src.cls === 'gp' && src.num === 29 && frame.fpOffset != null) {
        const spDisp = base === 'sub' ? frame.fpOffset - imm : frame.fpOffset + imm;
        if (spDisp >= 0n && spDisp < frame.adjust) escapedBases.add(spDisp);
      }
    }
  }
  if (!escapedBases.size) return [];
  const savedBounds = [];
  for (const key of savedSlots || []) {
    const m = /^(sp|x29):(-?\d+)$/.exec(key);
    if (!m) continue;
    const raw = BigInt(m[2]);
    const spDisp = m[1] === 'x29' ? (frame.fpOffset != null ? frame.fpOffset + raw : null) : raw;
    if (spDisp != null && spDisp > 0n && spDisp <= frame.adjust) savedBounds.push(spDisp);
  }
  savedBounds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ranges = [];
  for (const b of escapedBases) {
    let end = frame.adjust;
    for (const sb of savedBounds) {
      if (sb > b) { end = sb; break; }
    }
    if (end > b) ranges.push({ start: b, end });
  }
  return ranges;
}

function toSpDisp(base, disp, ctx) {
  if (!ctx || !ctx.frame || disp == null) return null;
  if (base === 'sp') return disp;
  if (base === 'x29' && ctx.frame.fpOffset != null) return disp + ctx.frame.fpOffset;
  return null;
}

function isEscapedStackDisp(spDisp, ctx) {
  if (spDisp == null || !ctx || !Array.isArray(ctx.escapedStackRanges) || !ctx.escapedStackRanges.length) return false;
  for (const r of ctx.escapedStackRanges) {
    if (spDisp >= r.start && spDisp < r.end) return true;
  }
  return false;
}

function stackAddrExpr(spDisp, ctx) {
  const delta = ctx.frame.adjust - spDisp;
  if (delta === 0n) return 'sp';
  if (delta > 0n) return '(sp - ' + hexImm(delta) + ')';
  return '(sp + ' + hexImm(-delta) + ')';
}

/**
 * スタック上の場所につける名前。var_20 のように、IDA と同じ書き方にする。
 *
 * 呼び名は「下げたあとの sp から何バイト上か」で 1 つに決める。
 * どの書き方で来ても、ここを通れば同じ置き場は同じ名前になる。
 */
function slotName(base, disp, ctx) {
  let d = disp;
  let b = base;
  const f = ctx.frame;
  if (f && b === 'x29' && f.fpOffset != null) { d = disp + f.fpOffset; b = 'sp'; }
  const key = b + ':' + d.toString();
  if (ctx.stackNames.has(key)) return ctx.stackNames.get(key);
  const custom = ctx.notes && ctx.funcAddr != null ? ctx.notes.varName(ctx.funcAddr, base + disp) : null;
  const abs = d < 0n ? -d : d;
  const n = custom || ('var_' + abs.toString(16).toUpperCase());
  ctx.stackNames.set(key, n);
  return n;
}

/**
 * 値グラフの式が「スタックの置き場の番地」なら、その置き場のずれを返す。
 *
 * 値グラフの sp は **関数に入った時点** の sp なので、
 * `sp - 372` は「下げたあとの sp + 28」、つまり `[sp, #0x1c]` と同じ場所を指す。
 */
function stackDispOf(n, ctx) {
  const f = ctx.frame;
  if (!f || !n) return null;
  /* 返すのは「下げたあとの sp から何バイト上か」。
     値グラフの sp は入った時点のものなので adjust、x29 はそこから fpOffset。 */
  const fromReg = (r) => (r === 'sp' ? f.adjust : (r === 'x29' && f.fpOffset != null ? f.fpOffset : null));
  if (n.k === 'reg') {
    /*
     * 関数の入口の sp だけを「入った時点の sp」と読む。
     * 途中で作り直された reg('sp') は、いまの sp かもしれないし、
     * 例外の後始末のように別の流れから来たものかもしれない。
     * 決められないものに名前を付けると、別の置き場を同じ名前で呼ぶことになる。
     */
    if (n.reg === 'sp' && n.row !== ctx.firstRow) return null;
    const at = fromReg(n.reg);
    return at == null ? null : at;
  }
  if (n.k === 'bin' && (n.op === 'add' || n.op === 'sub')) {
    const c = exprConst(n.b);
    if (c == null) return null;
    const inner = stackDispOf(n.a, ctx);
    if (inner == null) return null;
    return n.op === 'add' ? inner + c : inner - c;
  }
  return null;
}

/** 置き場の中に入っているずれかどうか。外れていれば名前を付けない。 */
function inFrame(d, ctx) {
  return ctx.frame && d != null && d >= 0n && d < ctx.frame.adjust;
}

/**
 * 置き場の呼び名だけを付ける小道具。
 *
 * 逆コンパイル画面の外 —— レポートの「この関数が組み立てている計算」など ——
 * でも、同じ置き場が同じ名前で出るようにする。ここを分けていたころ、
 * 逆コンパイル画面では `&var_88`、レポートでは `sp - 264` と出ていて、
 * 2 つの画面を並べた人が同じものだと気づけなかった。
 *
 * @returns render() にそのまま混ぜられる {memName, nameOf}（読めなければ空）
 */
export function stackNaming(model) {
  const insns = (model && model.instructions) || [];
  const ctx = {
    frame: frameOf(model || {}),
    stackNames: new Map(),
    notes: null,
    funcAddr: null,
    firstRow: insns.length ? insns[0].row : 0,
  };
  if (!ctx.frame) return {};
  return {
    memName: (m) => {
      if (!m || m.index) return null;
      if (m.stack && m.disp != null) return slotName((m.baseReg || (typeof m.base === 'string' ? m.base : null)) === 'x29' ? 'x29' : 'sp', m.disp, ctx);
      const d = m.base ? stackDispOf(m.base, ctx) : null;
      if (d == null) return null;
      const at = d + (m.disp != null ? m.disp : 0n);
      return inFrame(at, ctx) ? slotName('sp', at, ctx) : null;
    },
    nameOf: (n) => {
      if (!n || (n.k !== 'bin' && n.k !== 'reg')) return null;
      const d = stackDispOf(n, ctx);
      return inFrame(d, ctx) ? '&' + slotName('sp', d, ctx) : null;
    },
  };
}

/* ── 1 ブロックぶんの文 ─────────────────────────────────── */

const SKIP_MN = /^(nop|hint|bti|paciasp|pacibsp|autiasp|autibsp|xpaclri|dmb|dsb|isb|prfm|pacibz|pacia|autia)$/;

function emitBlockBody(node, indent, out, ctx, state, opts) {
  if (state && state.emitted) state.emitted.add(node.index);
  void opts;
  const stmts = [];
  for (const row of node.rows) {
    const insn = ctx.byRow.get(row);
    if (!insn) continue;
    if (row !== node.startRow && ctx.branchTargetRows && ctx.branchTargetRows.has(row)) {
      const a = addrOf(ctx, row);
      const lbl = 'loc_' + (a != null ? a.toString(16).toUpperCase() : row);
      stmts.push({ kind: 'label', text: lbl + ':', row, addr: a, dst: null, reads: [], pure: false });
    }
    /* 分岐そのものは if / while / goto として書くので、ここでは出さない */
    if (insn === node.terminator && insn.isBranch && !insn.isCall && !insn.isReturn &&
        (node.jump != null || node.condTarget != null)) continue;
    const snapshot = ctx.flagSnapshots?.get(row);
    if (snapshot) {
      const ty = 'uint' + snapshot.bits + '_t';
      stmts.push({ text:snapshot.left + ' = (' + ty + ')(' + snapshot.leftExpr + ');',
        row, addr:insn.address, dst:null, reads:insn.reads.slice(), pure:false });
      stmts.push({ text:snapshot.right + ' = (' + ty + ')(' + snapshot.rightExpr + ');',
        row, addr:insn.address, dst:null, reads:insn.reads.slice(), pure:false });
    }
    const st = statementFor(insn, ctx, node, state);
    if (snapshot && st && !Array.isArray(st)) {
      const lhs = /^([A-Za-z_]\w*)\s*=/.exec(st.text);
      if (lhs) {
        st.text = lhs[1] + ' = ' + snapshot.left + snapshot.operator + snapshot.right + ';';
        st.pure = false;
      }
    }
    if (Array.isArray(st)) {
      for (const s of st) if (s) stmts.push(s);
    } else if (st) {
      stmts.push(st);
    }
  }

  /* 使い捨ての一時変数をたたむ（x8 = a + b; f(x8) → f(a + b)） */
  const termReads = new Set();
  if (node.terminator && Array.isArray(node.terminator.reads)) {
    for (const r of node.terminator.reads) termReads.add(r);
  }
  if (node.cond && node.cond.cmp && node.cond.cmp.row != null) {
    const cmpInsn = ctx.byRow.get(node.cond.cmp.row);
    if (cmpInsn && Array.isArray(cmpInsn.reads)) {
      for (const r of cmpInsn.reads) termReads.add(r);
    }
  }
  const termText = node.cond ? condText(node.cond, ctx) : '';
  const blockLiveOut = (ctx.liveOut && ctx.liveOut[node.index]) || new Set();
  inlineTemporaries(stmts, ctx, { liveOut: blockLiveOut, termReads, termText, blockIndex: node.index });
  removeDeadStores(stmts);

  /* ラベル。goto で使われたときだけ、あとから残る */
  out.push(line('label', Math.max(0, indent - 1), labelOf(node, ctx) + ':', node.startRow, addrOf(ctx, node.startRow)));

  for (const st of stmts) {
    if (st.dropped) continue;
    const lIndent = st.kind === 'label' ? Math.max(0, indent - 1) : indent;
    const l = line(st.kind || 'stmt', lIndent, st.text, st.row, st.addr);
    l.note = st.note || null;
    if (st.indirectEntry) l.indirectEntry = true;
    out.push(l);
  }
}

// The proof runner exercises the same matcher and statement text as
// statementFor, including every register position and EXT immediate.
export function vectorByteStatement(base, word, ctx, mk) {
  // REG-ARM64-VECTOR-BYTES: these operations use integer register bits.
  // Keep the assignment at its own row, including when Rd aliases a source.

  const xor3 = base === 'eor3' && ((word & 0xffe08000) >>> 0) === 0xce000000;
  const extract = base === 'ext' && (word & 0xffe08400) === 0x6e000000;
  if (xor3 || extract) {
    const reg = shift => 'v' + ((word >>> shift) & 31);
    const dst = reg(0), first = reg(5), second = reg(16);
    const a = varOf(first, ctx), b = varOf(second, ctx);
    const shift = ((word >>> 11) & 15) * 8;
    // EXT extracts the low half of (Vm:Vn) >> shift. Keep zero
    // separate so a 128-bit operand is never shifted by its width.
    const expr = xor3 ? a + ' ^ ' + b + ' ^ ' + varOf(reg(10), ctx)
      : shift ? '((uint128)' + a + ' >> ' + shift + ') | ((uint128)' + b + ' << ' + (128 - shift) + ')'
        : a;
    return mk(varOf(dst, ctx) + ' = ' + expr + ';', {
      dst, reads:xor3 ? [first, second, reg(10)] : [first, second],
    });
  }
  return null;
}

/**
 * 命令 1 つを文にする。未解決の `br` だけは、行き先ごとの分岐と合わせて配列で返す。
 * @returns {any}
 */
function statementFor(insn, ctx, node, state) {
  const base = (insn.mnemonic || '').toLowerCase();
  const row = insn.row, addr = insn.address;
  const mk = (text, extra) => Object.assign({ text, row, addr, dst: null, reads: insn.reads.slice(), pure: false }, extra || {});

  if (insn.data) {
    const rawData = String(insn.operands ?? '').trim();
    const dataArg = /^#?(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(rawData) ? rawData.replace(/^#/, '') : JSON.stringify(rawData);
    return mk('__data(' + dataArg + ');', { kind: 'comment', note: '命令ではなくデータです。' });
  }
  if (SKIP_MN.test(base)) return null;                     // 意味を持たない命令は出さない

  /*
   * 値グラフから作った文。ここが当たれば、命令の形ではなく **計算** が出る。
   *
   *   mov w9, #0x851f ; movk w9, #0x51eb, lsl #16
   *   smull x8, w8, w9 ; lsr x9, x8, #0x3f ; asr x8, x8, #0x25 ; add w8, w8, w9
   *       ↓
   *   x8 = x8 / 100;          （ほかの 5 行は、誰も使わない中間値なので消える）
   */
  if (base === 'eor3' || base === 'ext') {
    const vector = vectorByteStatement(base, insn.word >>> 0, ctx, mk);
    if (vector) return vector;
  }

  // REG-FMOV-PACKED-BITS (arm64-scalar-entry-bits.test.mjs): copy the
  // exact byte count even at bytes+1. A narrow SIMD write clears high bits.
  if (ctx.packedFmov.size && insn.memory && packedAccess(insn)) {
    const m = insn.memory;
    const addr = operandText(insn.ops[1].base, ctx, insn);
    const ptr = '(void *)((uintptr_t)(' + addr + ')' + (m.disp ? ' + ' + hexImm(m.disp) : '') + ')';
    if (m.kind === 'load') {
      const dst = nameForDef(ctx, row, insn.writes[0]);
      return mk((m.size < 16 ? dst + ' = 0; ' : '') +
        '__builtin_memcpy(&' + dst + ', ' + ptr + ', ' + m.size + ');', { dst:insn.writes[0] });
    }
    const val = storedValues(insn, ctx)[0] || operandText(insn.ops[0], ctx, insn);
    const type = m.size === 16 ? 'uint128' : 'uint' + (m.size*8) + '_t';
    return mk('__builtin_memcpy(' + ptr + ', &(' + type + '){(' + type + ')(' + val + ')}, ' + m.size + ');');
  }

  // REG-FMOV-PACKED-BITS: UADDLV of 16 bytes of 0xff is 4080.
  // Only project a proven local vector and integer result. The source
  // stays materialized even if Rd == Rn (arm64-scalar-entry-bits.test.mjs).
  if (base === 'uaddlv') {
    const sum = integerSumReduction(insn);
    if (sum && ctx.packedFmov.has(sum.destination) && ctx.packedFmov.has(sum.source)) {
      const expr = lowerAddvCExpr(varOf(sum.source, ctx), sum.arrangement, true);
      return mk(varOf(sum.destination, ctx) + ' = ' + expr + ';', { dst:sum.destination });
    }
  }

  const fromValues = valueStatement(insn, ctx, mk);
  if (fromValues !== undefined) return fromValues;
  if (base === 'ret' || base === 'retab' || base === 'retaa') {
    const ret = ctx.callerIsVoid !== undefined
      ? !ctx.callerIsVoid
      : Boolean(ctx.types && ctx.types.ret && ctx.types.ret.type !== 'void');
    // REG-FMOV-JS-SELECTOR: storage is uint128, so a numeric conversion
    // would turn 0x3ff8000000000000 into a large integer-valued double.
    // Reinterpret just the final S0/D0 bits (arm64-scalar-entry-bits.test.mjs).
    if (ret && ctx.packedReturn) {
      const type = ctx.packedReturn === 'float' ? 'uint32_t' : 'uint64_t';
      return mk('return (union { ' + type + ' u; ' + ctx.packedReturn + ' f; }){ .u = (' +
        type + ')' + varOf('v0', ctx) + ' }.f;', { kind:'ctrl', reads:['v0'] });
    }
    if (ret && ctx.fpReturnReg) {
      let fpNode = ctx.values ? ctx.values.at(row, ctx.fpReturnReg) : null;
      if (!fpNode && ctx.material?.lastInBlock && ctx.material?.blockOf) {
        const bi = ctx.material.blockOf.get(row);
        const key = bi != null ? bi + ':' + ctx.fpReturnReg : null;
        const fallbackNode = key ? ctx.material.lastInBlock.get(key) : null;
        const fallbackRow = key && ctx.material.lastInBlockRow ? ctx.material.lastInBlockRow.get(key) : null;
        if (fallbackNode && (fallbackRow == null || !ctx.material.killedByCall?.({ row: fallbackRow, reg: ctx.fpReturnReg }))) {
          fpNode = fallbackNode;
        }
      }
      const fpVal = (fpNode ? exprText(ctx, fpNode, null, row, ctx.fpReturnReg) : null) || varOf(ctx.fpReturnReg, ctx);
      const fpType = ctx.fpReturnType || 'double';
      const castExpr = '(' + fpType + ')' + (needsParens(fpVal) ? '(' + fpVal + ')' : fpVal);
      return mk('return ' + castExpr + ';', { kind: 'ctrl', reads: [ctx.fpReturnReg] });
    }
    let value = null;
    if (ret && ctx.values && ctx.material) {
      const returned = (ctx.values.returns || []).find((item) => item.row === row);
      if (returned?.value) value = exprText(ctx, returned.value, null, row, 'x0');
    }
    return mk(ret ? 'return ' + (value || varOf('x0', ctx)) + ';' : 'return;', { kind: 'ctrl' });
  }

  /* 呼び出し */
  if (insn.isCall || insn.isTailCall || insn.tailCall) return callStatement(insn, ctx, mk);

  /* スタックへの退避・復帰は「後片付け」なので隠す（読みやすさ優先） */
  if (isFrameHousekeeping(insn, ctx)) return null;

  /* PC相対リテラルロード (ldr / ldrsw Xt, #addr) */
  if (!insn.memory && (base === 'ldr' || base === 'ldrsw') && insn.ops.length === 2
      && insn.ops[0]?.k === 'reg' && insn.ops[1]?.k === 'imm') {
    const target = insn.pcRelTarget != null ? insn.pcRelTarget : insn.ops[1].value;
    const litDst = insn.writes[0] || regOf(insn.ops[0]);
    if (target != null && target >= 0n && litDst) {
      const text = ctx.textOf.get(row);
      if (text != null) return mk(varOf(litDst, ctx) + ' = "' + escapeText(text) + '";', { dst: litDst, pure: true, reads: [] });
      const addrHex = '0x' + target.toString(16).toUpperCase() + 'ULL';
      let loadExpr;
      if (base === 'ldrsw') {
        loadExpr = '(int64_t)(*(const int32_t *)(uintptr_t)' + addrHex + ')';
      } else if (insn.ops[0].cls === 'fp' || insn.ops[0].cls === 'vec') {
        const ft = insn.ops[0].bits === 32 ? 'float' : 'double';
        loadExpr = '*(const ' + ft + ' *)(uintptr_t)' + addrHex;
      } else {
        const ut = insn.ops[0].bits === 32 ? 'uint32_t' : 'uint64_t';
        loadExpr = '*(const ' + ut + ' *)(uintptr_t)' + addrHex;
      }
      return mk(varOf(litDst, ctx) + ' = ' + loadExpr + ';', { dst: litDst, reads: [] });
    }
  }

  /* メモリ */
  if (insn.memory) {
    const memStmt = memoryStatement(insn, ctx, mk, base);
    if (memStmt) return memStmt;
    ctx.unknown.add(base);
    const asmMemText = (insn.mnemonic || '') + (insn.operands ? ' ' + insn.operands : '');
    return mk('__asm(' + JSON.stringify(asmMemText) + ');', {});
  }

  /* アドレス計算 (adrp / adr / adrp+add)。行き先が決まっていれば名前で書く */
  const ref = ctx.refOf.get(row);
  const addExprDef = (base === 'add' && !ref && insn.ops.length >= 3 && insn.ops[2] && insn.ops[2].k === 'imm' && ctx.values)
    ? ctx.values.defAt(row, insn.writes[0])
    : null;
  const addExprAddr = addExprDef && addExprDef.k === 'addr' && !addExprDef.partial ? addExprDef.addr : null;
  if (base === 'adrp' || base === 'adr' ||
      (base === 'add' && ((ref && !ref.load) || addExprAddr != null) && insn.ops.length >= 3 && insn.ops[2] && insn.ops[2].k === 'imm')) {
    const dst = insn.writes[0];
    const text = ctx.textOf.get(row);
    if (text != null) return mk(varOf(dst, ctx) + ' = "' + escapeText(text) + '";', { dst, pure: true });
    const t = ref ? ref.addr : (addExprAddr != null ? addExprAddr : insn.pcRelTarget);
    if (base === 'adrp' && !ref) {
      /* ページの先頭だけを作る途中。次の add / ldr と組で 1 つのアドレスになる */
      const pageExpr = t != null ? '0x' + t.toString(16).toUpperCase() : '0 /* unresolved adrp target */';
      return mk(varOf(dst, ctx) + ' = ' + pageExpr + ';',
        { dst, pure: true, note: 'アドレスの上半分を作っています（次の行と組で 1 つの場所になります）。' });
    }
    const sym = t != null ? ctx.symbolFor(t) : null;
    const safeSym = sym ? sanitizeLegacyCallLabel(sym) : null;
    const targetExpr = safeSym
      ? '&' + safeSym
      : (t != null
        ? (t >= 0x1000n ? '(uintptr_t)&global_' + t.toString(16).toUpperCase() : '0x' + t.toString(16).toUpperCase())
        : '0 /* unresolved ' + base + ' target */');
    return mk(varOf(dst, ctx) + ' = ' + targetExpr + ';',
      // 場所が 1 つに決まったので、もう手前のレジスタには依存していない
      { dst, pure: true, reads: [] });
  }

  const dst = insn.writes.length === 1 ? insn.writes[0] : null;

  /* mov / movz / movk。movi #0 は SIMD 全laneのゼロ初期化。 */
  if (base === 'movi' && insn.ops[1]?.k === 'imm' && insn.ops[1].value === 0n) {
    return mk(varOf(regOf(insn.ops[0]) || dst || 'v0', ctx) + ' = 0; /* vector zero */', { dst, pure: true });
  }
  if (base === 'mov' || base === 'fmov' || base === 'movz') {
    const src = insn.ops[1];
    const dstOp = insn.ops[0];
    const text = ctx.textOf.get(row);
    const dstIsFp = !!(dstOp && dstOp.k === 'reg' && (dstOp.cls === 'fp' || dstOp.cls === 'vec'));
    const srcIsFp = !!(src && src.k === 'reg' && (src.cls === 'fp' || src.cls === 'vec'));
    const dstIsGp = !!(dstOp && dstOp.k === 'reg' && dstOp.cls === 'gp');
    const srcIsGp = !!(src && src.k === 'reg' && (src.cls === 'gp' || src.cls === 'zr'));
    const move = arm64FmovTransfer(insn);
    if (move && ctx.packedFmov.has(move.v)) {
      const val = operandText(src, ctx, insn, { unsigned:true });
      return mk(varOf(dst, ctx) + ' = (uint' + move.bits + ')(' + val + ');', { dst, pure: true });
    }
    if (base === 'fmov' && dstIsFp && srcIsGp) {
      const w = (src.bits === 32 || dstOp.bits === 32 || fpRegWidth(dstOp) === 'float') ? 32 : 64;
      const val = operandText(src, ctx, insn);
      const expr = w === 32
        ? '((union { uint32_t u; float f; }){ .u = (uint32_t)(' + val + ') }.f)'
        : '((union { uint64_t u; double f; }){ .u = (uint64_t)(' + val + ') }.f)';
      return mk(varOf(dst, ctx) + ' = ' + expr + ';', { dst, pure: true });
    }
    if (base === 'fmov' && dstIsGp && srcIsFp) {
      const w = (dstOp.bits === 32 || src.bits === 32 || fpRegWidth(src) === 'float') ? 32 : 64;
      const val = operandText(src, ctx, insn);
      const expr = w === 32
        ? '((union { float f; uint32_t u; }){ .f = (float)(' + val + ') }.u)'
        : '((union { double f; uint64_t u; }){ .f = (double)(' + val + ') }.u)';
      return mk(varOf(dst, ctx) + ' = ' + expr + ';', { dst, pure: true });
    }
    if (text != null && !dstIsFp) return mk(varOf(dst, ctx) + ' = "' + escapeText(text) + '";', { dst, pure: true });
    return mk(varOf(dst, ctx) + ' = ' + operandText(src, ctx, insn) + ';', { dst, pure: true });
  }
  if (base === 'movn') {
    return mk(varOf(dst, ctx) + ' = ~' + operandText(insn.ops[1], ctx, insn) + ';', { dst, pure: true });
  }
  if (base === 'movk') {
    const imm = insn.ops[1];
    const sh = imm && imm.shift && imm.shift.amount ? imm.shift.amount : 0;
    const dstVar = varOf(dst, ctx);
    const val = imm && imm.value != null ? imm.value : 0n;
    const lane = sh ? '(' + hexImm(val) + 'ULL << ' + sh + ')' : hexImm(val);
    const mask = sh ? '~(0xFFFFULL << ' + sh + ')' : '~0xFFFFULL';
    return mk(dstVar + ' = (' + dstVar + ' & ' + mask + ') | ' + lane + ';',
      { dst, pure: true, note: '大きな定数を 16 ビットずつ組み立てています。' });
  }

  /* 比較。単体では文にしないが、条件の材料として残す */
  if (base === 'bics' && insn.ops[0]?.cls === 'zr') {
    const a = operandText(insn.ops[1], ctx, insn);
    const b = operandText(insn.ops[2], ctx, insn);
    return mk('/* flags = ' + a + ' & ~' + b + ' — 次の分岐のための比較 */',
      { kind: 'comment', pure: true, compare: true });
  }
  if (/^(cmp|cmn|tst|fcmp|fcmpe|ccmp|ccmn)$/.test(base)) {
    const args = insn.ops.map((op) => operandText(op, ctx, insn)).join(', ');
    return mk('/* ' + insn.mnemonic + ' ' + args + ' — 次の分岐のための比較 */',
      { kind: 'comment', pure: true, compare: true });
  }

  /* 条件つき代入 */
  const csel = /^(csel|csinc|csinv|csneg|cset|csetm|cinc|cinv|cneg)$/.exec(base);
  if (csel) return conditionalSelect(insn, ctx, mk, base, dst);

  /* 二項演算 */
  const BIN = {
    add: '+', adds: '+', sub: '-', subs: '-', mul: '*', udiv: '/', sdiv: '/',
    and: '&', ands: '&', orr: '|', eor: '^', bic: '& ~', bics: '& ~', lsl: '<<', lsr: '>>', asr: '>>',
    fadd: '+', fsub: '-', fmul: '*', fdiv: '/', smull: '*', umull: '*',
  };
  const operandBits = insn.ops[0]?.bits === 32 || insn.ops[0]?.width === 32 || /^w\d+$/i.test(insn.ops[0]?.name || '') ? 32 : 64;
  if ((base === 'ror' || base === 'rorv') && insn.ops.length >= 3 && dst) {
    const a = operandText(insn.ops[1], ctx, insn, { unsigned: true });
    const b = operandText(insn.ops[2], ctx, insn, { unsigned: true });
    return mk(varOf(dst, ctx) + ' = ' + rorExpr(a, b, operandBits) + ';', { dst, pure: true });
  }
  if (BIN[base] && insn.ops.length >= 3 && dst) {
    if (base === 'smull' || base === 'umull') {
      const isUnsigned = base === 'umull';
      const wideTy = isUnsigned ? 'uint64' : 'int64';
      const a = operandText(insn.ops[1], ctx, insn, { unsigned: isUnsigned });
      const b = operandText(insn.ops[2], ctx, insn, { unsigned: isUnsigned });
      return mk(varOf(dst, ctx) + ' = (' + wideTy + ')' + a + ' * (' + wideTy + ')' + b + ';', { dst, pure: true });
    }
    const sh = insn.ops[2] && insn.ops[2].shift && insn.ops[2].shift.amount ? insn.ops[2].shift : null;
    const unsignedOp = base === 'udiv' || base === 'lsr';
    const unsignedB = base === 'udiv' || base === 'lsr' || sh?.op === 'lsr' || sh?.op === 'ror';
    const a = operandText(insn.ops[1], ctx, insn, { unsigned: unsignedOp });
    const b = operandText(insn.ops[2], ctx, insn, { unsigned: unsignedB });
    const expr = sh
      ? (sh.op === 'ror' ? rorExpr(b, sh.amount, operandBits) : '(' + b + ' ' + shiftOp(sh.op) + ' ' + sh.amount + ')')
      : b;
    return mk(varOf(dst, ctx) + ' = ' + a + ' ' + BIN[base] + ' ' + expr + ';', { dst, pure: true });
  }
  if (base === 'fabd' && insn.ops.length >= 3 && dst) {
    const fpW = fpRegWidth(insn.ops[0]);
    if (fpW) {
      const a = operandText(insn.ops[1], ctx, insn);
      const b = operandText(insn.ops[2], ctx, insn);
      const fn = fpW === 'float' ? 'fabsf' : 'fabs';
      return mk(varOf(dst, ctx) + ' = ' + fn + '((' + a + ') - (' + b + '));', { dst, pure: true });
    }
  }
  if (base === 'fabs' && insn.ops.length >= 2 && dst) {
    const fpW = fpRegWidth(insn.ops[0]);
    if (fpW) {
      const a = operandText(insn.ops[1], ctx, insn);
      const fn = fpW === 'float' ? 'fabsf' : 'fabs';
      return mk(varOf(dst, ctx) + ' = ' + fn + '(' + a + ');', { dst, pure: true });
    }
  }
  if (base === 'fsqrt' && insn.ops.length >= 2 && dst) {
    const fpW = fpRegWidth(insn.ops[0]);
    const a = operandText(insn.ops[1], ctx, insn);
    const fn = fpW === 'float' ? 'sqrtf' : 'sqrt';
    return mk(varOf(dst, ctx) + ' = ' + fn + '(' + a + ');', { dst, pure: true });
  }
  const frintMatch = /^frint([anmpz])$/.exec(base);
  if (frintMatch && insn.ops.length >= 2 && dst) {
    const fpW = fpRegWidth(insn.ops[0]);
    const a = operandText(insn.ops[1], ctx, insn);
    const fnBase = { a: 'round', n: 'round', m: 'floor', p: 'ceil', z: 'trunc' }[frintMatch[1]];
    const fn = fpW === 'float' ? fnBase + 'f' : fnBase;
    return mk(varOf(dst, ctx) + ' = ' + fn + '(' + a + ');', { dst, pure: true });
  }
  const fcvtRound = /^fcvt([mpna])([su])$/.exec(base);
  if (fcvtRound && insn.ops.length >= 2 && dst) {
    const srcFpW = fpRegWidth(insn.ops[1]);
    const fnBase = { m: 'floor', p: 'ceil', n: 'round', a: 'round' }[fcvtRound[1]];
    const fn = srcFpW === 'float' ? fnBase + 'f' : fnBase;
    const isSigned = fcvtRound[2] === 's';
    const to = (isSigned ? 'int' : 'uint') + (operandBits === 32 ? '32' : '64');
    return mk(varOf(dst, ctx) + ' = (' + to + ')' + fn + '(' + operandText(insn.ops[1], ctx, insn) + ');',
      { dst, pure: true });
  }
  if ((base === 'neg' || base === 'negs' || base === 'fneg') && dst) {
    return mk(varOf(dst, ctx) + ' = -' + operandText(insn.ops[1], ctx, insn) + ';', { dst, pure: true });
  }
  if (base === 'rbit' && dst && insn.ops[1]) {
    return mk(varOf(dst, ctx) + ' = reverse_bits(' + operandText(insn.ops[1], ctx, insn) + ');', { dst, pure: true });
  }
  if (base === 'rev64' && dst && insn.ops.length >= 2 &&
      insn.ops[0]?.arr === '2s' && insn.ops[1]?.arr === '2s') {
    const srcExpr = operandText(insn.ops[1], ctx, insn);
    const dstVar = varOf(dst, ctx);
    const load64 = /^[A-Za-z_]\w*$/.test(srcExpr)
      ? 'uint64_t _r64 = 0; memcpy(&_r64, &' + srcExpr + ', 8);'
      : 'uint64_t _r64 = (uint64_t)(' + srcExpr + ');';
    return mk(
      '{ ' + load64 + ' _r64 = (_r64 >> 32) | (_r64 << 32); ' +
      dstVar + ' = 0; memcpy(&' + dstVar + ', &_r64, 8); }',
      { dst, pure: false }
    );
  }
  if (base === 'clz' && dst && insn.ops[1]) {
    return mk(varOf(dst, ctx) + ' = count_leading_zeros(' + operandText(insn.ops[1], ctx, insn) + ');', { dst, pure: true });
  }
  if (base === 'mvn' && dst) {
    return mk(varOf(dst, ctx) + ' = ~' + operandText(insn.ops[1], ctx, insn) + ';', { dst, pure: true });
  }
  if ((base === 'madd' || base === 'msub') && dst && insn.ops.length >= 4) {
    const sign = base === 'madd' ? '+' : '-';
    return mk(varOf(dst, ctx) + ' = ' + operandText(insn.ops[3], ctx, insn) + ' ' + sign + ' ' +
      operandText(insn.ops[1], ctx, insn) + ' * ' + operandText(insn.ops[2], ctx, insn) + ';', { dst, pure: true });
  }
  /* 型変換 */
  const cast = /^(sxtb|sxth|sxtw|uxtb|uxth|uxtw|scvtf|ucvtf|fcvtzs|fcvtzu|fcvt)$/.exec(base);
  if (cast && dst) {
    let to = {
      sxtb: 'int8', sxth: 'int16', sxtw: 'int32', uxtb: 'uint8', uxth: 'uint16', uxtw: 'uint32',
    }[base];
    let src;
    if (base === 'fcvt') {
      to = fpRegWidth(insn.ops[0]) === 'float' ? 'float' : 'double';
      src = operandText(insn.ops[1], ctx, insn);
    } else if (base === 'scvtf' || base === 'ucvtf') {
      to = fpRegWidth(insn.ops[0]) === 'float' ? 'float' : 'double';
      if (base === 'ucvtf') {
        const srcOp = insn.ops[1];
        const srcIs32 = srcOp?.bits === 32 || srcOp?.width === 32 || /^w\d+$/i.test(srcOp?.name || srcOp?.text || '');
        const rawSrc = operandText(srcOp, ctx, insn, { unsigned: true });
        src = srcIs32
          ? rawSrc
          : (/^\(uint64\)/.test(rawSrc) ? rawSrc : '(uint64)' + (/^[A-Za-z_]\w*$/.test(rawSrc) ? rawSrc : '(' + rawSrc + ')'));
      } else {
        const srcOp = insn.ops[1];
        const srcIs32 = srcOp?.bits === 32 || srcOp?.width === 32 || /^w\d+$/i.test(srcOp?.name || srcOp?.text || '');
        const raw = operandText(srcOp, ctx, insn);
        src = '(' + (srcIs32 ? 'int32' : 'int64') + ')(' + raw + ')';
      }
    } else if (base === 'fcvtzs' || base === 'fcvtzu') {
      to = (base === 'fcvtzs' ? 'int' : 'uint') + (operandBits === 32 ? '32' : '64');
      src = operandText(insn.ops[1], ctx, insn);
    } else {
      src = operandText(insn.ops[1], ctx, insn);
    }
    return mk(varOf(dst, ctx) + ' = (' + to + ')' + src + ';',
      { dst, pure: true });
  }
  if (base === 'bfi' || base === 'bfxil' || base === 'ubfx' || base === 'sbfx' || base === 'ubfiz') {
    const bfExpr = bitfieldExpr(base, dst, insn, ctx, operandBits);
    if (bfExpr) {
      return mk(varOf(dst, ctx) + ' = ' + bfExpr + ';',
        { dst, pure: true, note: 'ビットの一部を取り出す / 差し込む処理です。' });
    }
  }
  if (base === 'brk' || base === 'udf') {
    return mk('__builtin_trap();   // ここに来たら異常', { kind: 'ctrl', note: '通常は到達しない箇所です。到達すると異常として停止します。' });
  }
  if (base === 'svc') {
    const immOp = insn.ops && insn.ops[0] && insn.ops[0].k === 'imm' && insn.ops[0].value != null ? hexImm(insn.ops[0].value) : null;
    const rawSvc = String(insn.operands ?? '').trim();
    const svcArg = immOp || (/^#?(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(rawSvc) ? rawSvc.replace(/^#/, '') : (rawSvc ? JSON.stringify(rawSvc) : '0'));
    return mk('__syscall(' + svcArg + ');', { note: 'OS を直接呼びます（システムコール）。' });
  }

  /* 関数内の PC 相対分岐 (b, b.<cond>, cbz, cbnz, tbz, tbnz) は有効な C の goto に下げる */
  if (!insn.isCall && !insn.isReturn && isPcRelBranchMnemonic(base)) {
    const resolved = resolveInFunctionBranchTarget(insn, ctx);
    if (resolved) {
      if (state && state.labels) {
        state.labels.add(resolved.label);
        state.gotos++;
      }
      if (base === 'b') {
        return mk('goto ' + resolved.label + ';', { kind: 'ctrl', reads: [] });
      }
      const cond = conditionOf(insn, ctx);
      return mk('if (' + condText(cond, ctx) + ') goto ' + resolved.label + ';', {
        kind: 'ctrl',
        reads: insn.reads.slice(),
      });
    }
  }

  // REG-INDIRECT-BRANCH-ORPHANS: `br xN` goes to the address in xN, so
  // `if (xN == A) goto loc_A;` is exact for any A. Written for every block that
  // nothing else enters; the asm stays for destinations that are not listed.
  // `braa` and friends hold a signed pointer, for which the test is not exact.
  const indirectEntries = [];
  if (base === 'br' && isUnresolvedIndirectBranch(insn) && insn.ops?.[0]?.k === 'reg' && state?.labels &&
      insn.reads.some((r) => ctx.model.instructions.some((x) => x.writes.includes(r)))) {
    ctx.indirectEntryRows ??= blocksWithoutDirectEntry(ctx.model);
    const target = operandText(insn.ops[0], ctx, insn);
    for (const row of ctx.indirectEntryRows) {
      const addr = addrOf(ctx, row);
      if (addr == null) continue;
      const label = 'loc_' + addr.toString(16).toUpperCase();
      state.labels.add(label);
      state.gotos++;
      indirectEntries.push(mk('if ((uint64)(' + target + ') == 0x' + addr.toString(16).toUpperCase() + ') goto ' + label + ';',
        { kind: 'ctrl', reads: insn.reads.slice(), indirectEntry: true }));
    }
  }

  /* 訳せなかったもの。嘘を書かず、そのまま残す */
  ctx.unknown.add(base);
  void node;
  const asmText = (insn.mnemonic || '') + (insn.operands ? ' ' + insn.operands : '');
  const asm = mk('__asm(' + JSON.stringify(asmText) + ');',
    { dst, note: 'この命令は逆コンパイルできませんでした。アセンブリのまま置いています。' });
  return indirectEntries.length ? [...indirectEntries, asm] : asm;
}

function bitfieldExpr(base, dst, insn, ctx, bits = 64) {
  if (!dst || !Array.isArray(insn.ops) || insn.ops.length < 4) return null;
  const lsbOp = insn.ops[2];
  const widthOp = insn.ops[3];
  if (lsbOp?.value == null || widthOp?.value == null) return null;
  const lsb = Number(lsbOp.value);
  const width = Number(widthOp.value);
  const w = bits === 32 ? 32 : 64;
  if (!Number.isInteger(lsb) || !Number.isInteger(width) || lsb < 0 || width <= 0 || lsb >= w || width > w) return null;
  const src = operandText(insn.ops[1], ctx, insn);
  const dstName = varOf(dst, ctx);
  const allMask = (1n << BigInt(w)) - 1n;
  const maskBig = width >= w ? allMask : ((1n << BigInt(width)) - 1n);
  const suffix = w === 64 ? 'ULL' : 'U';
  const maskHex = '0x' + maskBig.toString(16).toUpperCase() + suffix;
  if (base === 'ubfx') {
    const shifted = lsb === 0 ? src : '(' + src + ' >> ' + lsb + ')';
    return '(' + shifted + ' & ' + maskHex + ')';
  }
  if (base === 'ubfiz') {
    const masked = '(' + src + ' & ' + maskHex + ')';
    return lsb === 0 ? masked : '(' + masked + ' << ' + lsb + ')';
  }
  if (base === 'sbfx') {
    const leftShift = w - lsb - width;
    const rightShift = w - width;
    if (leftShift < 0 || rightShift < 0) return null;
    const signedTy = w === 32 ? 'int32' : 'int64';
    const shl = leftShift === 0 ? src : '(' + src + ' << ' + leftShift + ')';
    return rightShift === 0 ? '(' + signedTy + ')' + shl : '((' + signedTy + ')' + shl + ' >> ' + rightShift + ')';
  }
  if (base === 'bfi') {
    const clearMaskHex = '0x' + ((maskBig << BigInt(lsb)) & allMask).toString(16).toUpperCase() + suffix;
    const ins = lsb === 0 ? '(' + src + ' & ' + maskHex + ')' : '((' + src + ' & ' + maskHex + ') << ' + lsb + ')';
    return '((' + dstName + ' & ~' + clearMaskHex + ') | ' + ins + ')';
  }
  if (base === 'bfxil') {
    const ext = lsb === 0 ? '(' + src + ' & ' + maskHex + ')' : '((' + src + ' >> ' + lsb + ') & ' + maskHex + ')';
    return '((' + dstName + ' & ~' + maskHex + ') | ' + ext + ')';
  }
  return null;
}

function rorExpr(value, amount, bits = 64) {
  const width = bits === 32 ? 32 : 64;
  const mask = width - 1;
  const v = width === 32 && !/^\(uint32\)/.test(value) ? '(uint32)(' + value + ')' : value;
  const sh = '(' + amount + ' & ' + mask + ')';
  return '((' + v + ' >> ' + sh + ') | (' + v + ' << ((' + width + ' - ' + sh + ') & ' + mask + ')))';
}

function shiftOp(op) {
  return { lsl: '<<', lsr: '>>', asr: '>>', ror: '>>' }[op] || '<<';
}

/*
 * 値グラフから 1 命令ぶんの文を作る。
 *
 * 戻り値:
 *   undefined … この命令はここでは扱えない（従来の道に任せる）
 *   null      … 行は出さない（中間の値なので、使う側に埋め込まれる）
 *   文        … その行
 */
function valueStatement(insn, ctx, mk) {
  const vg = ctx.values;
  if (!vg || !ctx.material) return undefined;
  const base = (insn.mnemonic || '').toLowerCase();

  /*
   * 読み込みだけは、ここで「行として残すか」を決める。
   *
   *   ldr x8, [x9] ; add x8, x8, #1 ; str x8, [x9]
   *
   * 3 行それぞれに名前を付けると読めないが、読み込みには副作用がないので、
   * 誰も変数として使わないなら、使う側の式に埋め込んでしまってよい。
   * 行として残すと決まったものは、これまでどおり memoryStatement が書く
   * （self->hp や var_20 という呼び名は、あちらのほうが上手い）。
   */
  if (insn.memory && insn.memory.kind === 'load' && insn.writes.length === 1 &&
      insn.memory.mode !== 'post' && insn.memory.mode !== 'pre') {
    const v = vg.defAt(insn.row, insn.writes[0]);
    if (v && v.k !== 'reg' && !ctx.material.material.has(v)) return null;
    return undefined;
  }

  /* 呼び出し・メモリ・分岐・比較は、これまでどおり専用の道で書く。 */
  if (insn.isCall || insn.memory || insn.isBranch || insn.isReturn) return undefined;
  if (/^(cmp|cmn|tst|fcmp|fcmpe|ccmp|ccmn)$/.test(base)) return undefined;
  if (isFrameHousekeeping(insn, ctx)) return undefined;
  if (insn.writes.length !== 1) return undefined;

  const dst = insn.writes[0];
  const value = vg.defAt(insn.row, dst);
  if (!value) return undefined;
  /* 出どころが読めなかった値は、命令のまま出したほうが正直。 */
  if (value.k === 'reg') return undefined;

  /*
   * 引数をレジスタへ写しているだけの行。
   *
   *   mov x19, x0 ; mov x20, x1 ; …        →  x19 = a1; x20 = a2; …
   *
   * 呼び出し元から渡された値の呼び名は、この関数のどこでも a1, a2 … になる。
   * 写しの行を残すと、同じものに a1 と x19 の 2 つの名前が付き、
   * 関数の頭に意味のない 8 行が並ぶ。値を見失うレジスタだけは残す
   * （合流の先で素の `x19` が出るなら、そこへ入れる行が要るため）。
   */
  if (value.k === 'arg') {
    if (ctx.aliases.has(dst)) return null;
    const bi = ctx.material.blockOf ? ctx.material.blockOf.get(insn.row) : null;
    const isLiveOutArg = bi != null && !!(ctx.liveOut && ctx.liveOut[bi] && ctx.liveOut[bi].has(dst)) &&
      (!ctx.material.lastInBlock || ctx.material.lastInBlock.get(bi + ':' + dst) === value) &&
      !(ctx.material.killedByCall && ctx.material.killedByCall({ row: insn.row, reg: dst }));
    if (isLiveOutArg || ctx.material.lost.has(dst)) {
      const lhs = varOf(dst, ctx);
      const rhs = argName(value.n, ctx);
      if (lhs === rhs) return null;
      return mk(lhs + ' = ' + rhs + ';', { dst, pure: false, fromValues: true });
    }
    return null;
  }

  const isLiveOutCopy = !!(ctx.material.liveOutNonCanonical && ctx.material.liveOutNonCanonical.has(insn.row + ':' + dst));
  if (!ctx.material.material.has(value)) {
    /*
     * 誰も変数として使っていない中間の値。行ごと落とす。
     * これが「5 行の割り算が 1 行になる」の中身。
     */
    if (isLiveOutCopy) {
      const text = exprText(ctx, value, value, insn.row);
      if (text != null) return mk(varOf(dst, ctx) + ' = ' + text + ';', { dst, pure: false, fromValues: true });
    }
    return null;
  }
  /*
   * すでに別の行で名前を持っている値を、別のレジスタへ写しているだけ。
   *
   *   bl f ; mov x24, x0        →  x0 = f(); だけでよい
   *
   * 名前は値に付いているので、以後 x24 を使う式にも同じ名前が出る。
   * 写しの行を残すと、同じ値に 2 つの名前が付いて、必ず読み間違いのもとになる。
   * ただし、このブロックの外へ生きて出るレジスタへの写しは落とせない。
   */
  const can = ctx.material.canonical.get(value);
  const nonCanonical = can ? (can.row !== insn.row || can.reg !== dst)
    : (() => { const def = vg.nodeDef.get(value); return !!(def && def.row !== insn.row); })();
  if (nonCanonical) {
    if (isLiveOutCopy) {
      const matName = ctx.material.names.get(value);
      const matClobbered = !!(matName && isClobberedMatName(ctx, matName, value, insn.row));
      const canUseMatName = !!(matName && (!can || insn.row > can.row) && !matClobbered);
      // Identity operations, like ADD #0, can create a physical copy that
      // raw asm subsequently reads. When the original producer's name is
      // clobbered, use the exact same graph value in a register actually
      // read by this instruction instead of re-evaluating the producer.
      const fullDst = insn.ops?.[0]?.k === 'reg' && insn.ops[0].cls === 'gp' && insn.ops[0].bits === 64;
      const aliasOp = matClobbered && fullDst && ctx.values?.highProductPinnedDefs?.has(value)
        ? insn.ops.slice(1).find(op => {
          if (op?.k !== 'reg' || op.cls !== 'gp' || op.bits !== 64 || op.shift) return false;
          const reg = regOf(op);
          return (insn.reads || []).includes(reg) && ctx.values.at(insn.row, reg) === value;
        })
        : null;
      const exactAlias = aliasOp ? regOf(aliasOp) : null;
      const rhs = canUseMatName
        ? matName
        : exactAlias ? varOf(exactAlias, ctx)
        : (matClobbered && base === 'mov' && insn.ops?.[1]?.k === 'reg'
          ? varOf(regOf(insn.ops[1]), ctx)
          : exprText(ctx, value, value, insn.row));
      if (rhs != null) {
        if (canUseMatName) ctx.usedVars.add(matName);
        const lhs = varOf(dst, ctx);
        if (lhs === rhs) return null;
        return mk(lhs + ' = ' + rhs + ';', { dst, pure: false, fromValues: true });
      }
    }
    return null;
  }
  const text = exprText(ctx, value, value, insn.row);
  if (text == null) return undefined;
  const name = ctx.material.names.get(value);
  if (name) {
    ctx.usedVars.add(name);
    // REG-FMOV-PACKED-BITS: the private copy survives vector reloads,
    // while raw asm still reads the architectural destination.
    if (name.startsWith('__hex_fmov_') && ctx.material.rawReadNodes.has(value)) {
      ctx.usedVars.add(dst);
      return mk(dst + ' = ' + name + ' = ' + text + ';', { dst, pure: false, fromValues: true });
    }
    return mk(name + ' = ' + text + ';', { dst, pure: false, fromValues: true });
  }
  /*
   * pure を立てない。どの値を変数に残すかは、もう値グラフの側で決めてある。
   * そのうえで文字列としてもう一度たたむと、二重に消して辻褄が合わなくなる。
   */
  return mk(varOf(dst, ctx) + ' = ' + text + ';', { dst, pure: false, fromValues: true });
}

/**
 * 「後片付け」の命令かどうか。
 *
 * 関数の入口と出口には、x19〜x30 を守るための決まりきった出し入れが並びます。
 * 処理の中身とは関係がないので、逆コンパイル結果からは省きます
 * （アセンブリ側にはもちろん残っています）。
 */
function isFrameHousekeeping(insn, ctx) {
  const base = (insn.mnemonic || '').toLowerCase();
  const m = insn.memory;
  if (m && m.stack && /^(stp|ldp|str|ldr|stur|ldur)$/.test(base)) {
    const regs = insn.ops.filter((o) => o.k === 'reg');
    const calleeSaved = regs.length && regs.every((o) => o.cls === 'gp' && o.num >= 19 && o.num <= 30);
    // 入口と出口の近く、あるいは sp を動かす形（＝定型の出し入れ）だけを隠す。
    // 途中のふつうの退避は「値を覚えている」意味があるので残す。
    const atEdge = ctx && (insn.row <= ctx.firstRow + 8 || insn.row >= ctx.lastRow - 8);
    const frameish = m.mode === 'pre' || m.mode === 'post' ||
      regs.some((o) => o.cls === 'gp' && (o.num === 29 || o.num === 30));
    /* 入口で預けた場所から取り戻しているなら、それは後片付け（場所で確かめる）。 */
    const restoring = m.kind === 'load' && m.disp != null && ctx && ctx.savedSlots &&
      ctx.savedSlots.has((m.base || m.baseReg || 'sp') + ':' + m.disp.toString());
    if (calleeSaved && (atEdge || frameish || restoring)) return true;
  }
  // フレームポインタの設定 (add x29, sp, #N / mov x29, sp) と sp の増減
  if ((base === 'add' || base === 'sub' || base === 'mov') && insn.ops[0] && insn.ops[0].k === 'reg') {
    const d = insn.ops[0];
    const isFp = d.cls === 'gp' && d.num === 29;
    const isSp = d.cls === 'sp';
    if (isFp || isSp) return true;
  }
  return false;
}

function conditionalSelect(insn, ctx, mk, base, dst) {
  const ops = insn.ops;
  const cc = ops.length ? ops[ops.length - 1] : null;
  const cond = cc && cc.k === 'cond' ? { kind: 'flag', cc: cc.text, cmp: findCompare(insn, ctx) } : null;
  const c = cond ? condText(cond, ctx) : 'cond';
  if (base === 'cset' || base === 'csetm') {
    return mk(varOf(dst, ctx) + ' = (' + c + ') ? ' + (base === 'csetm' ? '-1' : '1') + ' : 0;',
      { dst, pure: true });
  }
  const a = ops[1] ? operandText(ops[1], ctx, insn) : '0 /* unknown */';
  if (base === 'cinc') {
    return mk(varOf(dst, ctx) + ' = (' + c + ') ? ((' + a + ') + 1) : (' + a + ');', { dst, pure: true });
  }
  if (base === 'cinv') {
    return mk(varOf(dst, ctx) + ' = (' + c + ') ? (~(' + a + ')) : (' + a + ');', { dst, pure: true });
  }
  if (base === 'cneg') {
    return mk(varOf(dst, ctx) + ' = (' + c + ') ? (-(' + a + ')) : (' + a + ');', { dst, pure: true });
  }
  const b = ops[2] && ops[2].k !== 'cond' ? operandText(ops[2], ctx, insn) : a;
  const alt = base === 'csinc' ? b + ' + 1' : base === 'csinv' ? '~' + b : base === 'csneg' ? '-' + b : b;
  return mk(varOf(dst, ctx) + ' = (' + c + ') ? ' + a + ' : ' + alt + ';',
    { dst, pure: true });
}

// LEGACY-POINTER-RELOAD (practical-faithful-decompiler.test.mjs, case 6):
// LDR x8,[sp]; STRB wzr,[x8,#16] can be forwarded to a different register
// in C. Retain pointer evidence before rendering, even when a subsequent
// LDP d13,d12,[sp] made inferTypes choose double. Only handle full-width
// GP accesses and double pair reloads, whose bits we can preserve below.
function pointerReloadSlots(ctx, insns) {
  const eligible = new Map();
  const pointers = new Set();
  // The display name var_8 can denote sp+8 or sp-8. Custom names can
  // collide too. Probe exact offsets without populating ctx.stackNames,
  // and decline ambiguous names (same regression, collision controls).
  if (ctx.notes) return pointers;
  for (const local of ctx.types.locals) {
    if (local.type !== 'double' || !Number.isSafeInteger(local.offset) ||
        local.slot !== 'sp+' + local.offset) continue;
    const disp = BigInt(local.offset);
    if (!isEscapedStackDisp(disp, ctx)) eligible.set(disp, local);
  }
  if (!eligible.size) return pointers;
  for (const [i, insn] of insns.entries()) {
    const m = insn.memory;
    if (!m?.stack) continue;
    const count = /^(?:ldp|stp|ldnp|stnp|ldpsw)$/.test(insn.mnemonic) ? 2 : 1;
    if (m.base !== 'sp' || m.indexed || typeof m.disp !== 'bigint' ||
        !Number.isSafeInteger(m.size) || m.size <= 0 || m.size % count) return new Set();
    const width = m.size / count;
    for (let j = 0; j < count; j++) {
      const disp = m.disp + BigInt(j * width);
      if (!Number.isSafeInteger(Number(disp))) return new Set();
      if (disp < 0n) eligible.delete(-disp);
      if (!eligible.has(disp)) continue;
      const op = insn.ops?.[j];
      if (width === 8 && count === 1 && op?.cls === 'gp' && op.bits === 64) {
        if (m.kind === 'load' && insns[i + 1]?.memory?.base === regOf(op)) pointers.add(disp);
      } else if (width !== 8 || insn.mnemonic !== 'ldp' ||
                 scalarFpRegWidth(op, ctx) !== 'double') {
        eligible.delete(disp);
      }
    }
  }
  for (const disp of pointers) {
    const local = eligible.get(disp);
    if (local) local.type = 'uint64';
    else pointers.delete(disp);
  }
  return pointers;
}

function memoryStatement(insn, ctx, mk, base) {
  const m = insn.memory;
  const ops = Array.isArray(insn.ops) ? insn.ops : [];
  const mem = ops.find((x) => x && x.k === 'mem');
  const pair = base === 'ldp' || base === 'stp' || base === 'ldnp' || base === 'stnp' || base === 'ldpsw';
  const elemSize = base === 'ldpsw' ? 4 : pair ? Math.max(1, Number(m.size || 16) / 2) : Number(m.size || 8);
  const placeInsn = pair ? { ...insn, memory: { ...m, size: elemSize } } : insn;

  const wbMode = m && (m.mode === 'post' || m.mode === 'pre') ? m.mode : null;
  const baseReg = m ? (m.base || m.baseReg || (mem && mem.base ? regOf(mem.base) : null)) : null;
  const rawWbDisp = m && m.writebackDisp != null
    ? m.writebackDisp
    : (mem && mem.writebackDisp && mem.writebackDisp.value != null
      ? mem.writebackDisp.value
      : (wbMode === 'pre' ? (m.disp != null ? m.disp : (mem && mem.disp && mem.disp.value != null ? mem.disp.value : null)) : null));
  const hasWb = !!(wbMode && baseReg && baseReg !== 'sp' && !m.stack && rawWbDisp != null && rawWbDisp !== 0n);
  let wbBaseName = null, wbDestName = null;
  if (hasWb) {
    const bv = ctx.values ? ctx.values.at(insn.row, baseReg) : null;
    const bvTarget = bv && bv.k === 'reg' && bv.prevDef ? bv.prevDef : bv;
    const bvCan = bvTarget && ctx.material && ctx.material.canonical
      ? ctx.material.canonical.get(bvTarget)
      : null;
    const rawMatBv = bvTarget && ctx.material && ctx.material.names
      ? ctx.material.names.get(bvTarget)
      : null;
    // LEGACY-WB-ARG (tests/decompiler/pass8-legacy-fixes.test.mjs, 1C):
    // mov x4,x0; ldrb w8,[x4],#1 emits x4 = a1 in the argument-copy
    // path above. Its synthetic x4_1 has no definition. Use the physical
    // copy for both access and writeback, preserving computed temporaries.
    const matBv = bvTarget?.k !== 'arg' && rawMatBv &&
      (!bvCan || bvCan.reg === baseReg) &&
      (rawMatBv === baseReg || rawMatBv.startsWith(baseReg + '_'))
      ? rawMatBv
      : null;
    wbBaseName = matBv || varOf(baseReg, ctx);
    // A multiply-high snapshot names the captured incoming value. The
    // writeback updates the base register's new definition, not its aliases.
    wbDestName = bv?.highProductSnapshot ? nameForDef(ctx, insn.row, baseReg) : wbBaseName;
    if (matBv) ctx.usedVars.add(matBv);
  }
  const wbPtrType = hasWb ? pointerTypeForReg(baseReg, ctx) : null;
  const wbSign = hasWb ? (rawWbDisp < 0n ? '-' : '+') : '+';
  const wbAbsOff = hasWb ? hexImm(rawWbDisp < 0n ? -rawWbDisp : rawWbDisp) : '0';
  const wbExpr = wbPtrType
    ? '(' + wbPtrType + ')((uint8_t *)' + wbBaseName + ' ' + wbSign + ' ' + wbAbsOff + ')'
    : wbBaseName + ' ' + wbSign + ' ' + wbAbsOff;
  const wbStmt = hasWb
    ? mk(
        wbDestName + ' = ' + wbExpr + ';',
        { dst: baseReg, reads: [baseReg], pure: false }
      )
    : null;
  const wrapWb = (memStmt) => {
    if (!hasWb || !memStmt) return memStmt;
    return wbMode === 'pre' ? [wbStmt, memStmt] : [memStmt, wbStmt];
  };

  const accessMem = hasWb && wbMode === 'pre' && mem ? { ...mem, disp: null } : mem;
  const baseOverride = hasWb ? (wbMode === 'pre' ? wbDestName : wbBaseName) : null;
  const place = accessMem ? memText(accessMem, ctx, placeInsn, 0n, baseOverride) : '*(uint64 *)(uintptr_t)0 /* unknown */';
  const place2 = pair && accessMem ? memText(accessMem, ctx, placeInsn, BigInt(elemSize), baseOverride) : null;

  /* 排他ペア命令 (ldxp/ldaxp/stxp/stlxp) は2レジスタ排他アクセスであり汎用ロード/ストアへ落とせないため fail-closed */
  if (/^(?:ldxp|ldaxp|stxp|stlxp)$/.test(base)) return null;

  /* 排他アクセス（スレッドどうしがぶつからないようにする読み書き） */
  if (/^(ldxr|ldaxr|ldxrb|ldaxrb|ldxrh|ldaxrh)/.test(base)) {
    const d = insn.ops[0] ? nameForDef(ctx, insn.row, regOf(insn.ops[0])) : 'unknown_val';
    return mk(d + ' = __atomic_load(' + addressExpr(place) + ');',
      { dst: insn.writes[0], note: '他のスレッドと取り合わないように読み出しています。' });
  }
  if (/^(stxr|stlxr|stxrb|stlxrb|stxrh|stlxrh)/.test(base)) {
    const status = insn.ops[0] ? varOf(regOf(insn.ops[0]), ctx) : 'unknown_val';
    const src = insn.ops[1] ? operandText(insn.ops[1], ctx, insn) : '0 /* unknown */';
    return mk(status + ' = __atomic_store(' + addressExpr(place) + ', ' + src + ');',
      { dst: insn.writes[0], note: '書き込めたら 0、他に取られていたら 1 が返ります。' });
  }

  if (m.kind === 'load') {
    const r0 = insn.ops[0] ? regOf(insn.ops[0]) : null;
    if (!r0) return null;
    const d0 = nameForDef(ctx, insn.row, r0);
    if (pair) {
      const r1 = insn.ops[1] ? regOf(insn.ops[1]) : null;
      if (!r1) return null;
      const d1 = nameForDef(ctx, insn.row, r1);
      const pairValue = (value, offset) => {
        if (base === 'ldp' && m.stack && m.base === 'sp' && typeof m.disp === 'bigint' &&
            ctx.pointerReloads.has(m.disp + offset)) {
          return '((union { uint64_t u; double f; }){ .u = ' + value + ' }.f)';
        }
        return base === 'ldpsw' ? '(uint64_t)(int64_t)(int32_t)(' + value + ')' : value;
      };
      // A load into XZR discards its value; `0 = ...` is not valid C.
      const parts = [];
      if (r0 !== 'zr') parts.push(d0 + ' = ' + pairValue(place, 0n) + ';');
      if (r1 !== 'zr') parts.push(d1 + ' = ' + pairValue(place2 || nextSlot(place, m), BigInt(elemSize)) + ';');
      if (!parts.length) return hasWb ? wbStmt : null;
      return wrapWb(mk(parts.join('   '),
        // writes excludes ZR; the first surviving destination is at index zero.
        { dst: insn.writes[0], pure: false }));
    }
    const dstOp0 = insn.ops[0];
    const isFpOrVecDst = fpRegWidth(dstOp0) != null || dstOp0?.cls === 'fp' || dstOp0?.cls === 'vec';
    const isSubPointerLoad = elemSize < 8 || dstOp0?.bits === 32;
    const text = (isFpOrVecDst || isSubPointerLoad) ? null : ctx.textOf.get(insn.row);
    if (text != null) {
      return wrapWb(mk(d0 + ' = "' + escapeText(text) + '";', { dst: insn.writes[0], pure: !hasWb }));
    }
    /*
     * 住所は、値グラフが持っている式のほうが正しい。
     * `*(uint64 *)(x8)` の x8 が、埋め込まれて消えた行のものだったりするので、
     * レジスタ名ではなく中身で書く。
     */
    const node = !hasWb && ctx.values ? ctx.values.defAt(insn.row, insn.writes[0]) : null;
    let viaExpr = node && node.k === 'mem' ? exprText(ctx, node, node, insn.row) : null;
    const fpW = scalarFpRegWidth(insn.ops[0], ctx);
    if (viaExpr && fpW === 'float') viaExpr = viaExpr.replace(/^\*\(\s*uint32\s*\*\)/, '*(float *)');
    else if (viaExpr && fpW === 'double') viaExpr = viaExpr.replace(/^\*\(\s*uint64\s*\*\)/, '*(double *)');
    let loaded = viaExpr || place;
    if (!viaExpr && /^(?:ldrs[bhw]|ldurs[bhw])$/.test(base) && dstOp0?.cls === 'gp') {
      const width = dstOp0.bits === 32 ? 32 : 64;
      loaded = `(uint${width}_t)(int${width}_t)(int${elemSize * 8}_t)(${loaded})`;
    }
    return wrapWb(mk(d0 + ' = ' + loaded + ';', { dst: insn.writes[0], pure: !hasWb && !ctx.material?.snapshotLoads?.has(node) }));
  }
  /*
   * 書き込む値は、レジスタ名ではなく **その中身** で書く。
   *
   *   mov w8, #2 ; str w8, [sp, #0xc8]      →   var_C8 = 2;
   *
   * レジスタ名のまま出していたころ、値を作った行（誰も変数として使わないので
   * 消える行）と食い違って、`var_C8 = x8;` の x8 がどこにも無い、という
   * いちばんまずい形になっていた。
   */
  const stored = storedValues(insn, ctx);
  const sr0 = insn.ops[0] ? regOf(insn.ops[0]) : null;
  if (!stored[0] && !sr0) return null;
  const s0 = stored[0] || varOf(sr0, ctx);
  if (pair) {
    const sr1 = insn.ops[1] ? regOf(insn.ops[1]) : null;
    if (!stored[1] && !sr1) return null;
    const s1 = stored[1] || varOf(sr1, ctx);
    return wrapWb(mk(place + ' = ' + s0 + ';   ' + (place2 || nextSlot(place, m)) + ' = ' + s1 + ';', { dst: null }));
  }
  return wrapWb(mk(place + ' = ' + s0 + ';', { dst: null }));
}

/** その書き込み命令が置いている値を、式として。読めなければ空。 */
function storedValues(insn, ctx) {
  const vg = ctx.values;
  if (!vg) return [];
  const list = ctx.memWritesByRow ? ctx.memWritesByRow.get(insn.row) : vg.memWrites;
  if (!list || !list.length) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (!ctx.memWritesByRow && w.row !== insn.row) continue;
    const text = w.value ? exprText(ctx, w.value, null, w.row) : null;
    out.push(text || null);
  }
  return out;
}

/** *(型 *)(x8) → (型 *)(x8) 。「その場所そのもの」を表す式にする。 */
function addressExpr(place) {
  const m = /^\*(\(.*)$/.exec(place);
  return m ? m[1] : '&' + place;
}

function nextSlot(place, m) {
  const step = (m && m.size ? m.size / 2 : 8) || 8;
  return place.replace(/\)$/, ' + ' + step + ')').replace(/^([A-Za-z_]\w*)$/, '$1_2');
}

/* ── 呼び出し ───────────────────────────────────────────── */

function callStatement(insn, ctx, mk) {
  const call = ctx.callOf.get(insn.row);
  const isTail = Boolean(insn.isTailCall || insn.tailCall);
  const target = insn.callTarget;
  const symbol = call?.name || (target != null ? ctx.rawSymbolFor(target) : null);
  let name = symbol ? shortName(symbol) : null;
  const custom = ctx.notes && target != null ? ctx.notes.nameOf(target) : null;
  if (custom) name = custom;

  /* Objective-C のメソッド呼び出しは [obj method:…] で書く */
  const sel = call && call.selector ? call.selector : (name ? (/objc_msgSend(?:Super2?)?\$(.+)$/.exec(name) || [])[1] : null);
  if (sel) {
    const malformedSel = isMalformedObjcSelector(sel);
    const argc = malformedSel ? 0 : (sel.match(/:/g) || []).length;
    const parts = argc ? sel.split(':').slice(0, argc) : [];
    const argv = [];
    for (let i = 0; i < argc; i++) argv.push(registerValueText(ctx, insn.row, 'x' + (i + 2)));
    const receiverValue = registerValueText(ctx, insn.row, 'x0');
    if (ctx.opts?.objcSyntax === 'c' || malformedSel) {
      // shortName strips the leading underscores that identify an __imp_ stub.
      const callee = objcMessageCallee(!custom && symbol?.startsWith('__imp_') ? symbol : name);
      const stripAt = (v) => (typeof v === 'string' && /^@"/.test(v) ? v.slice(1) : v);
      const callArgs = [stripAt(receiverValue), JSON.stringify(sel), ...argv.map(stripAt)];
      const callExpr = callee + '(' + callArgs.join(', ') + ')';
      const text = isTail
        ? (ctx.callerIsVoid ? callExpr + '; return;' : 'return ' + callExpr + ';')
        : nameForDef(ctx, insn.row, 'x0') + ' = ' + callExpr + ';';
      return mk(text,
        { dst: isTail ? null : 'x0', call: true,
          kind: isTail ? 'ctrl' : 'stmt',
          reads: ['x0'].concat(parts.map((_, i) => 'x' + (i + 2))),
          note: 'Objective-C のメソッド「' + sel + '」を呼びます。' });
    }
    const body = argc
      ? parts.map((p, i) => p + ':' + argv[i]).join(' ')
      : sel;
    const receiver = needsParens(receiverValue) ? '(' + receiverValue + ')' : receiverValue;
    const callExpr = '[' + receiver + ' ' + body + ']';
    const text = isTail
      ? (ctx.callerIsVoid ? callExpr + '; return;' : 'return ' + callExpr + ';')
      : nameForDef(ctx, insn.row, 'x0') + ' = ' + callExpr + ';';
    return mk(text,
      { dst: isTail ? null : 'x0', call: true,
        kind: isTail ? 'ctrl' : 'stmt',
        reads: ['x0'].concat(parts.map((_, i) => 'x' + (i + 2))),
        note: 'Objective-C のメソッド「' + sel + '」を呼びます。' });
  }

  const cleanName = name ? sanitizeLegacyCallLabel(name) : null;
  const label = !custom && knownCallPrototype(name)?.name === 'stack_chk_fail'
    ? '__stack_chk_fail' : (cleanName || (target != null ? 'sub_' + target.toString(16).toUpperCase() : indirectName(insn, ctx)));
  const argReads = [];
  const args = callArguments(call, ctx, name || cleanName, argReads);
  const callExpr = label + '(' + args.join(', ') + ')';
  /* 値が分かっている引数（"文字列" や 0x50）は、そのまま書けているので
     「x0 を読んだ」ことにしない。手前の準備の行を消せるようにするため。 */
  const reads = insn.reads.slice();          // blr x8 の x8 など、命令自身が読むもの
  for (const r of argReads) {
    if (!reads.includes(r)) reads.push(r);
  }
  /* 末尾呼び出し（b で別の関数へ跳んで終わる）は、そのまま return になる */
  const callSig = knownCallSignature(name || cleanName);
  const isVoidCall = callSig?.retType === 'void'
    || call?.prototype?.returnsValue === false
    || /^void\s*$/i.test(String(call?.prototype?.returnType || '').trim());
  const isFpRetCall = callSig?.retType === 'float' || callSig?.retType === 'double';
  const retReg = isFpRetCall ? 'v0' : 'x0';
  const zeroRet = /^(?:float|double)\b/i.test(String(ctx.callerReturnType || '').trim()) ? '0.0' : '0';
  const text = isTail
    ? (ctx.callerIsVoid
        ? callExpr + '; return;'
        : (isVoidCall ? callExpr + '; return ' + zeroRet + ';' : 'return ' + callExpr + ';'))
    : (isVoidCall ? callExpr + ';' : nameForDef(ctx, insn.row, retReg) + ' = ' + callExpr + ';');
  return mk(text, {
    dst: (isTail || isVoidCall) ? null : retReg, call: true, target, reads,
    kind: isTail ? 'ctrl' : 'stmt',
    note: name ? null : '行き先が固定でない呼び出しです（関数ポインタ）。',
  });
}

function sanitizeLegacyCallLabel(raw) {
  const s = String(raw || '').trim();
  if (!s || /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return s;
  let clean = s.replace(/\[\]/g, '_array').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!clean || /^[0-9]/.test(clean)) clean = 'fn_' + clean;
  return clean;
}

function indirectName(insn, ctx) {
  const r = insn.ops && insn.ops[0] ? regOf(insn.ops[0]) : null;
  if (!r) return '(*func)';
  const target = registerValueText(ctx, insn.row, r);
  return '((uint64 (*)(__HEX_ANY_ARGS))(uintptr_t)(' + target + '))';
}

function registerValueText(ctx, row, reg) {
  const value = ctx.values ? ctx.values.at(row, reg) : null;
  const text = value ? exprText(ctx, value, null, row, reg) : null;
  return text || varOf(reg, ctx);
}

/**
 * 引数。呼ぶ直前に用意された x0〜x7 のうち、実際に値が入っているものだけ。
 * 数が分からないときに 8 個並べても嘘になるので、途切れたところで止める。
 */
const VARIADIC_FORMAT_ARG = {
  printf: 0, scanf: 0, isoc99_scanf: 0,
  fprintf: 1, sprintf: 1, fscanf: 1, sscanf: 1, isoc99_fscanf: 1, isoc99_sscanf: 1, dprintf: 1, asprintf: 1,
  snprintf: 2,
  sprintf_chk: 3,
  snprintf_chk: 4,
};

const SCANF_VARIADIC_NAMES = new Set([
  'scanf', 'isoc99_scanf', 'fscanf', 'sscanf', 'isoc99_fscanf', 'isoc99_sscanf',
]);

function parsePrintfSpecifiers(fmt) {
  if (typeof fmt !== 'string') return [];
  const re = /%%|%[-+ #0']*(\*|\d+)?(?:\.(\*|\d+))?(?:hh|h|ll|l|L|j|z|t)?([diouxXeEfFgGaAcspn])/g;
  const specs = [];
  let m;
  while ((m = re.exec(fmt)) !== null) {
    if (m[0] === '%%') continue;
    if (m[1] === '*') specs.push('gp');
    if (m[2] === '*') specs.push('gp');
    specs.push(/^[fFeEgGaA]$/.test(m[3]) ? 'fp' : 'gp');
  }
  return specs;
}

function parseScanfSpecifiers(fmt) {
  if (typeof fmt !== 'string') return [];
  const re = /%%|%(\*)?(?:\d+)?(?:hh|h|ll|l|L|j|z|t)?(?:\[\^?\]?[^\]]*\]|[diuoxXeEfFgGaAcspn])/g;
  const specs = [];
  let m;
  while ((m = re.exec(fmt)) !== null) {
    if (m[0] === '%%') continue;
    if (m[1] === '*') continue;
    specs.push('gp');
  }
  return specs;
}

function pointerTypeForReg(reg, ctx) {
  if (!reg || !ctx?.types) return null;
  const args = Array.isArray(ctx.types.args) ? ctx.types.args : [];
  let matched = args.find((a) => a && a.reg === reg);
  if (!matched && ctx.aliases) {
    const alias = ctx.aliases.get(reg);
    const m = typeof alias === 'string' ? /^a(\d+)$/.exec(alias) : null;
    if (m) {
      const idx = Number(m[1]) - 1;
      matched = args.find((a) => a && a.index === idx);
    }
  }
  const t = typeof matched?.type === 'string' ? matched.type.trim() : '';
  if (!t || !t.includes('*')) return null;
  return t;
}

function normalizeKnownCallArgs(calleeName, rawArgMap, ctx, row, readRegs = null, call = null) {
  const proto = calleeName ? knownCallPrototype(calleeName) : null;
  if (!proto) return null;
  const sig = knownCallSignature(calleeName);
  const paramTypes = Array.isArray(sig?.paramTypes) ? sig.paramTypes : null;
  const hasFpParam = !proto.variadic && !!(paramTypes && paramTypes.some((t) => t === 'float' || t === 'double'));

  const gpArgAt = (gpIdx) => {
    if (rawArgMap && rawArgMap.has(gpIdx)) return rawArgMap.get(gpIdx);
    if (row != null && ctx.values) {
      const node = ctx.values.at(row, 'x' + gpIdx);
      if (node && !(node.k === 'call' && node.row === row)) {
        const text = exprText(ctx, node, null, row, 'x' + gpIdx);
        if (text) return text;
      }
    }
    const isIncoming = Array.isArray(ctx.model?.argRegs) && ctx.model.argRegs.includes(gpIdx);
    return isIncoming ? argName(gpIdx, ctx) : varOf('x' + gpIdx, ctx);
  };

  const fpArgAt = (fpIdx) => {
    const reg = 'v' + fpIdx;
    if (row != null && ctx.values) {
      const node = ctx.values.at(row, reg);
      if (node && !(node.k === 'call' && node.row === row)) {
        const text = exprText(ctx, node, null, row, reg);
        if (text) return text;
      }
    }
    return varOf(reg, ctx);
  };

  if (proto.variadic) {
    let maxRawArgIdx = -1;
    if (rawArgMap) {
      for (const idx of rawArgMap.keys()) {
        if (Number.isInteger(idx) && idx >= 0 && idx <= 7 && idx > maxRawArgIdx) maxRawArgIdx = idx;
      }
    }
    const callInfo = call || (row != null && ctx?.callOf ? ctx.callOf.get(row) : null);
    const fmtArgIdx = Number.isInteger(callInfo?.api?.formatArg)
      ? callInfo.api.formatArg
      : (VARIADIC_FORMAT_ARG[proto.name] ?? null);
    let fmtText = null;
    if (fmtArgIdx != null && fmtArgIdx >= 0 && fmtArgIdx <= 7) {
      if (row != null && ctx.values) {
        const fmtNode = ctx.values.at(row, 'x' + fmtArgIdx);
        if (fmtNode && fmtNode.k === 'str' && typeof fmtNode.text === 'string') fmtText = fmtNode.text;
      }
      if (fmtText == null && Array.isArray(callInfo?.args)) {
        const callFmt = callInfo.args.find((a) => a && a.index === fmtArgIdx);
        if (callFmt?.value?.kind === 'string' && typeof callFmt.value.text === 'string') {
          fmtText = callFmt.value.text;
        }
      }
      if (fmtText == null) {
        const rawFmt = gpArgAt(fmtArgIdx);
        const lit = typeof rawFmt === 'string' ? /^"(.*)"$/.exec(rawFmt.trim()) : null;
        if (lit) fmtText = lit[1];
      }
    }
    if (fmtText != null && fmtArgIdx != null) {
      const isScanf = SCANF_VARIADIC_NAMES.has(proto.name);
      const specs = isScanf ? parseScanfSpecifiers(fmtText) : parsePrintfSpecifiers(fmtText);
      const fixedCount = Math.min(8, Math.max(proto.arity, fmtArgIdx + 1));
      const out = [];
      for (let i = 0; i < fixedCount; i++) {
        const text = gpArgAt(i);
        out.push(text);
        if (readRegs && text === varOf('x' + i, ctx)) readRegs.push('x' + i);
      }
      let gpIdx = fixedCount;
      let fpIdx = 0;
      for (const kind of specs) {
        if (kind === 'fp') {
          if (fpIdx > 7) continue;
          const reg = 'v' + fpIdx;
          const text = fpArgAt(fpIdx);
          out.push('(double)' + (needsParens(text) ? '(' + text + ')' : text));
          if (readRegs && text === varOf(reg, ctx)) readRegs.push(reg);
          fpIdx++;
        } else {
          if (gpIdx > 7) continue;
          const reg = 'x' + gpIdx;
          const text = gpArgAt(gpIdx);
          out.push(text);
          if (readRegs && text === varOf(reg, ctx)) readRegs.push(reg);
          gpIdx++;
        }
      }
      return out;
    }
    const needed = Math.min(8, Math.max(proto.arity, maxRawArgIdx + 1));
    const out = [];
    for (let i = 0; i < needed; i++) {
      const text = gpArgAt(i);
      out.push(text);
      if (readRegs && text === varOf('x' + i, ctx)) readRegs.push('x' + i);
    }
    return out;
  }

  const arity = proto.arity;
  if (hasFpParam) {
    const out = [];
    let gpIdx = 0;
    let fpIdx = 0;
    for (let k = 0; k < arity; k++) {
      const pt = paramTypes[k];
      if (pt === 'float' || pt === 'double') {
        const reg = 'v' + fpIdx;
        const text = fpArgAt(fpIdx);
        out.push('(' + pt + ')' + (needsParens(text) ? '(' + text + ')' : text));
        if (readRegs && text === varOf(reg, ctx)) readRegs.push(reg);
        fpIdx++;
      } else {
        const text = gpArgAt(gpIdx);
        out.push(text);
        if (readRegs && text === varOf('x' + gpIdx, ctx)) readRegs.push('x' + gpIdx);
        gpIdx++;
      }
    }
    return out;
  }

  const out = [];
  for (let i = 0; i < arity; i++) {
    const text = gpArgAt(i);
    if (paramTypes && paramTypes[i] === 'ptr' && ctx?.types?.args) {
      const incoming = Array.isArray(ctx.model?.argRegs) && ctx.model.argRegs.includes(i);
      if (incoming && text === argName(i, ctx)) {
        const argRec = ctx.types.args.find((a) => a && a.reg === 'x' + i);
        if (argRec && (argRec.type === 'int64' || argRec.type === 'uint64' || argRec.type === 'unknown')) {
          argRec.type = 'void *';
        }
      }
    }
    // A computed or redefined GP value may still be represented as an integer.
    // free has a known pointer parameter; preserve address bits explicitly
    // rather than relying on an invalid implicit integer-to-pointer conversion.
    const pointerArgument = (ctx.types?.args || []).some((arg) =>
      argName(arg.index, ctx) === text && String(ctx.notes?.typeOf?.(ctx.funcAddr, 'a' + arg.index) || arg.type).includes('*'));
    out.push(proto.name === 'free' && i === 0 && text !== '0' && !pointerArgument
      ? '(void *)(uintptr_t)(' + text + ')' : text);
    if (readRegs && text === varOf('x' + i, ctx)) readRegs.push('x' + i);
  }
  return out;
}

function fpRegWidth(op) {
  if (!op || op.k !== 'reg') return null;
  if (op.cls !== 'fp' && op.cls !== 'vec') return null;
  const text = typeof op.text === 'string' ? op.text.trim().toLowerCase() : '';
  if (/^s\d+$/.test(text)) return 'float';
  if (/^d\d+$/.test(text)) return 'double';
  return null;
}

function augmentLegacyFpSignature(model, types, ctx) {
  const insns = model && Array.isArray(model.instructions) ? model.instructions : [];
  if (!insns.length || !types) return;

  const writtenFp = new Set();
  const incomingFp = new Map();
  for (const insn of insns) {
    for (const r of insn.reads || []) {
      const m = /^v([0-7])$/.exec(r);
      if (!m) continue;
      const idx = Number(m[1]);
      if (writtenFp.has(idx) || incomingFp.has(idx)) continue;
      let fpType = null;
      for (const op of insn.ops || []) {
        if (op && op.k === 'reg' && (op.cls === 'fp' || op.cls === 'vec') && op.num === idx) {
          fpType = fpRegWidth(op);
          if (fpType) break;
        }
      }
      if (fpType) incomingFp.set(idx, fpType);
    }
    for (const w of insn.writes || []) {
      const m = /^v([0-7])$/.exec(w);
      if (m) writtenFp.add(Number(m[1]));
    }
    if (insn.isCall) {
      for (let i = 0; i <= 7; i++) writtenFp.add(i);
    }
  }

  if (incomingFp.size > 0) {
    const existingArgs = Array.isArray(types.args) ? types.args : [];
    const existingRegs = new Set(existingArgs.map((a) => a.reg));
    let nextIndex = existingArgs.reduce((max, a) => Math.max(max, a.index), -1) + 1;
    for (const [fpIdx, fpType] of [...incomingFp.entries()].sort((a, b) => a[0] - b[0])) {
      const reg = 'v' + fpIdx;
      if (existingRegs.has(reg)) continue;
      const assignedIndex = nextIndex++;
      existingArgs.push({
        reg,
        index: assignedIndex,
        type: fpType,
        conf: 0.75,
        why: [{ why: '入口で ' + (fpType === 'float' ? 's' : 'd') + fpIdx + ' を読み出している' }],
      });
      if (ctx.aliases && !ctx.aliases.has(reg)) {
        const alias = 'a' + (assignedIndex + 1);
        ctx.aliases.set(reg, alias);
        if (ctx.material && ctx.material.names) {
          for (const [v, n] of ctx.material.names) {
            if (n === reg) ctx.material.names.set(v, alias);
          }
        }
      }
    }
    types.args = existingArgs;
  }

  /* Alias GP arg registers (x0..x7) whose only writes are post/pre memory writebacks */
  if (ctx.aliases && Array.isArray(types.args)) {
    const hasCall = insns.some((i) => i.isCall);
    if (!hasCall) {
      for (const arg of types.args) {
        if (!arg || !/^x[0-7]$/.test(arg.reg) || ctx.aliases.has(arg.reg)) continue;
        let wbWrites = 0;
        let otherWrites = 0;
        for (const insn of insns) {
          if (!(insn.writes || []).includes(arg.reg)) continue;
          const m = insn.memory;
          if (m && (m.mode === 'post' || m.mode === 'pre') && m.base === arg.reg) wbWrites++;
          else otherWrites++;
        }
        if (wbWrites > 0 && otherWrites === 0) {
          const alias = 'a' + (arg.index + 1);
          ctx.aliases.set(arg.reg, alias);
          if (ctx.material && ctx.material.names) {
            for (const [v, n] of ctx.material.names) {
              if (n === arg.reg) ctx.material.names.set(v, alias);
            }
          }
        }
      }
    }
  }

  let checkFpRet = !types.ret || types.ret.type === 'void';
  if (!checkFpRet) {
    /* Also detect scalar FP return when x0 was only consumed before ret (e.g. loop counter or writeback ptr) */
    let x0Unconsumed = false;
    let x0Consumed = false;
    for (let i = insns.length - 1; i >= 0; i--) {
      const insn = insns[i];
      const base = (insn.mnemonic || '').toLowerCase();
      if (insn.isCall || base === 'bl' || base === 'blr') break;
      const writes = insn.writes || [];
      const reads = insn.reads || [];
      if (writes.includes('x0')) {
        const isWbOnly = !!(insn.memory && (insn.memory.mode === 'post' || insn.memory.mode === 'pre') && insn.memory.base === 'x0');
        if (!x0Consumed && !isWbOnly) x0Unconsumed = true;
        break;
      }
      if (reads.includes('x0')) {
        const isCompare = /^(?:cmp|cmn|tst|cbz|cbnz|tbz|tbnz)\b/.test(base);
        const isStoreAddrOnly = insn.memory?.kind === 'store'
          && (insn.memory.base === 'x0' || insn.memory.index === 'x0')
          && !(insn.ops || []).some((op) => op && op.k === 'reg' && op.cls === 'gp' && op.num === 0);
        const isFpFromX0 = /^(?:fmov|scvtf|ucvtf)\b/.test(base) && writes.some((w) => /^v\d+$/.test(w));
        if (isCompare || isStoreAddrOnly || isFpFromX0) x0Consumed = true;
      }
    }
    if (!x0Unconsumed) checkFpRet = true;
  }

  if (checkFpRet) {
    let v0Consumed = false;
    let rejectedAt = null;
    for (let i = insns.length - 1; i >= 0; i--) {
      const insn = insns[i];
      const base = (insn.mnemonic || '').toLowerCase();
      if (insn.isCall || base === 'bl' || base === 'blr') {
        rejectedAt = i;
        if (!v0Consumed) {
          const c = ctx.callOf && ctx.callOf.get(insn.row);
          const cname = (c && c.name) || (insn.callTarget != null ? ctx.symbolFor(insn.callTarget) : null);
          const csig = cname ? knownCallSignature(cname) : null;
          if (csig && (csig.retType === 'float' || csig.retType === 'double')) {
            types.ret = {
              type: csig.retType,
              conf: 0.75,
              why: [{ row: insn.row, why: '帰る直前に FP 戻り値の関数を呼んでいる行' }],
            };
            ctx.fpReturnReg = 'v0';
            ctx.fpReturnType = csig.retType;
          }
        }
        break;
      }
      const writes = insn.writes || [];
      const reads = insn.reads || [];
      if (writes.includes('v0')) {
        if (v0Consumed) { rejectedAt = i; break; }
        let fpRetType = null;
        for (const op of insn.ops || []) {
          if (op && op.k === 'reg' && (op.cls === 'fp' || op.cls === 'vec') && op.num === 0) {
            fpRetType = fpRegWidth(op);
            if (fpRetType) break;
          }
        }
        if (!fpRetType) {
          if (/^f/.test(base) || base === 'scvtf' || base === 'ucvtf') fpRetType = 'double';
        }
        if (fpRetType) {
          types.ret = {
            type: fpRetType,
            conf: 0.75,
            why: [{ row: insn.row, why: '帰る直前に v0 を作っている行' }],
          };
          ctx.fpReturnReg = 'v0';
          ctx.fpReturnType = fpRetType;
        }
        break;
      }
      if (reads.includes('v0')) {
        const isStore = insn.memory?.kind === 'store' || /^(?:str|stp|stur|stlr|stnp|st1|st2|st3|st4)\b/.test(base);
        const isCompare = /^(?:fcmp|fcmpe|fccmp|fccmpe)\b/.test(base);
        const isMove = /^(?:fmov|mov|umov|smov|ins|dup)\b/.test(base);
        const isConvert = /^fcvt/.test(base);
        if (isStore || isCompare || isMove || isConvert) v0Consumed = true;
      }
    }
    // #9906 (legacy-pretty-review-fixes.test.mjs, case 3): inferTypes
    // counts even a scratch d0 as return evidence. After fadd; str d0,[x0];
    // ret this printed "return a1" from a double function. Discard only
    // that sole FP hint in a straight-line body with no GP return evidence.
    if (rejectedAt != null && !ctx.fpReturnReg && model.facts?.setsReturnValue === false &&
        insns.at(-1).isReturn && !insns.some((op, i) =>
          op.writes?.includes('x0') || (i < insns.length - 1 && op.isBranch && !op.isCall))) {
      const evidence = types.ret?.why;
      if (evidence?.length === 1 && insns.some((op, i) =>
          i <= rejectedAt && op.row === evidence[0].row && op.writes?.includes('v0'))) {
        // A final call can leave x0 live even when the caller discards it.
        // The callee signature alone cannot distinguish those two cases.
        // Retain explicit enclosing-function evidence after clearing the FP hint.
        const declared = ctx.notes?.typeOf?.(ctx.funcAddr, 'ret');
        types.ret = declared
          ? { type: declared, conf: 1, why: [{ row: insns[rejectedAt].row, why: 'declared function return type' }] }
          : { type: 'void', conf: 0.6, why: [{ row: insns[rejectedAt].row, why: 'v0 consumed or clobbered before return' }] };
      }
    }
  }
}

function callArguments(call, ctx, calleeName, readRegs = null) {
  const known = new Map((call && Array.isArray(call.args) ? call.args : []).map((a) => [a.index, a]));
  const rawArgMap = new Map();
  for (const [idx, a] of known) {
    if (idx < 0 || idx > 7) continue;
    const node = ctx.values ? ctx.values.at(call.row, 'x' + idx) : null;
    const text = node ? exprText(ctx, node, null, call.row, 'x' + idx) : null;
    rawArgMap.set(idx, text || valueText(a.value, ctx, idx));
  }
  const normalized = normalizeKnownCallArgs(calleeName, rawArgMap, ctx, call ? call.row : null, readRegs, call);
  if (normalized) return normalized;

  const out = [];
  if (!call || !call.args) return out;
  for (let i = 0; i <= 7; i++) {
    if (!rawArgMap.has(i)) break;
    /*
     * 引数も、レジスタ名ではなく中身で書く。
     * `sub_10041A334(1, a4, …)` と `sub_10041A334(x0, x1, …)` では、
     * 読む人が受け取るものがまったく違う。
     */
    const text = rawArgMap.get(i);
    out.push(text);
    if (readRegs && text === varOf('x' + i, ctx)) readRegs.push('x' + i);
  }
  return out;
}

function valueText(v, ctx, index) {
  if (!v) return varOf('x' + index, ctx);
  if (v.kind === 'string' && v.text != null) return '"' + escapeText(v.text) + '"';
  if (v.kind === 'imm' && v.value != null) return hexImm(v.value);
  if (v.kind === 'address' && v.addr != null) {
    const sym = ctx.symbolFor(v.addr);
    const safeSym = sym ? sanitizeLegacyCallLabel(sym) : null;
    return safeSym ? '&' + safeSym : (v.addr >= 0x1000n ? '(uintptr_t)&global_' + v.addr.toString(16).toUpperCase() : '0x' + v.addr.toString(16).toUpperCase());
  }
  return varOf('x' + index, ctx);
}

// String text arrives in the scanner's display form, where tab/CR/LF are
// already written as \t, \r, \n. Keep those escapes as they are; doubling
// their backslash printed "%d\\n" in the pseudocode instead of "%d\n".
function escapeText(s) {
  return String(s == null ? '' : s).slice(0, 120)
    .replace(/\\(?![nrt])/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
    .replace(/[\x00-\x1f\x7f]/g, (ch) => '\\' + ch.charCodeAt(0).toString(8).padStart(3, '0'));
}

/* ── 一時変数をたたむ ──────────────────────────────────── */

/**
 * `x8 = a + b;` の x8 がそのブロックの中で 1 回しか使われず、
 * そのあと上書きされる（＝あとに残らない）なら、使う側に埋め込む。
 * これをやらないと、逆コンパイル結果が代入だらけで読めません。
 */
const CALL_CLOBBER_REG = /^(x([0-9]|1[0-7])|v[0-7]|v1[6-9]|v2[0-9]|v3[0-1])$/;

function inlineTemporaries(stmts, ctx, blockInfo = {}) {
  const blockLiveOut = blockInfo.liveOut || new Set();
  const termReads = blockInfo.termReads || new Set();
  const termText = blockInfo.termText || '';
  const uses = new Map();       // reg -> [文の位置]
  const defs = new Map();
  stmts.forEach((st, i) => {
    if (st.dst) {
      if (!defs.has(st.dst)) defs.set(st.dst, []);
      defs.get(st.dst).push(i);
    }
    for (const r of st.reads || []) {
      if (!uses.has(r)) uses.set(r, []);
      uses.get(r).push(i);
    }
  });

  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i];
    if (!st.dst || st.dropped) continue;
    // A graph-pinned producer has an observable original evaluation point.
    // Inlining it here can move a captured read after an aliasing store.
    if (st.row != null && ctx.values?.highProductPinnedDefs?.has(ctx.values.defAt(st.row, st.dst))) continue;
    if (!st.pure && !st.call) continue;
    const reg = st.dst;
    /*
     * 呼び出しの結果は、レジスタではなく **呼び名** で数える。
     *
     * x0 は関数の中で何十回も使い回されるので、レジスタで数えると
     * 「x0 を読む行が 14 個ある」となって、1 つも埋め込めない。
     * 実際に指しているのは `x0_1` という 1 つの値で、それを読む行は 1 つしかない。
     */
    const lhs = /^([A-Za-z_]\w*)\s*=\s*/.exec(st.text.trim());
    const name = lhs ? lhs[1] : varOf(reg, ctx);
    let j = -1;
    let readerCount = 0;
    if (st.call) {
      for (let k = i + 1; k < stmts.length; k++) {
        if (!stmts[k].dropped && hasWholeWord(stmts[k].text, name)) {
          j = k;
          readerCount++;
          if (readerCount > 1) break;
        }
      }
    } else {
      const regUses = uses.get(reg);
      if (regUses) {
        for (let ui = 0; ui < regUses.length; ui++) {
          if (regUses[ui] > i) {
            j = regUses[ui];
            readerCount++;
            if (readerCount > 1) break;
          }
        }
      }
    }
    if (readerCount !== 1) continue;
    const target = stmts[j];
    if (!target || target.dropped) continue;
    if (target.call) continue;                   // 呼び出しの行に埋め込むと左辺まで書き換えてしまう
    const value = rightHandSide(st.text, reg);
    if (value == null) continue;
    const laterDefs = (defs.get(reg) || []).filter((k) => k > j && !stmts[k].dropped);
    const usedInTerminator = (termText && hasWholeWord(termText, name)) ||
      (!laterDefs.length && termReads.has(reg));
    const liveAtBlockExit = !laterDefs.length && blockLiveOut.has(reg);
    if (st.call) {
      if (usedInTerminator || liveAtBlockExit) continue;
      if (ctx.values && ctx.material && st.row != null) {
        const callNode = ctx.values.defAt(st.row, reg);
        if (callNode) {
          if (ctx.material.crossed && ctx.material.crossed.has(callNode)) continue;
          if (ctx.material.uses && (ctx.material.uses.get(callNode) || 0) > 1) continue;
        }
      }
      /*
       * 呼び出しは順番そのものが処理なので、動かせるのは「すぐ次の行」まで。
       *
       *   x0_1 = getAttackUp(1, a4);
       *   var_C4 = x0_1;              →   var_C4 = getAttackUp(1, a4);
       *
       * こういう組が 12 個続いている関数があり、24 行が 12 行になる。
       * 1 つ飛ばして埋め込むと、間の呼び出しと順番が入れ替わってしまうので、
       * 直後でなければ諦める。
       */
      if (!/^[A-Za-z_]\w*\s*=\s*/.test(target.text)) continue;
      /*
       * 間に別の呼び出しがあれば、順番が入れ替わってしまうので諦める。
       * 定数を置くだけの行なら、またいでよい（実際この形が並ぶ）。
       *
       *   x0_1 = getAttackUp(1, a4);
       *   var_C0 = 1;                     ← またぐ
       *   var_C4 = x0_1;            →     var_C0 = 1; var_C4 = getAttackUp(1, a4);
       *
       * ただし、この関数の置き場そのものを呼び先へ渡している呼び出しは動かさない
       * （呼び先がその置き場を書き換えるかもしれない）。
       */
      if (/\bsp\b|\bx29\b|var_/.test(st.text)) continue;
      let blocked = false;
      for (let k = i + 1; k < j; k++) {
        const mid = stmts[k];
        if (mid.dropped) continue;
        if (mid.call || !/^[A-Za-z_][\w>.\-[\]*() ]*\s*=\s*/.test(mid.text)) { blocked = true; break; }
      }
      if (blocked) continue;
    } else {
      if (usedInTerminator || liveAtBlockExit) continue;
      let crossesCtrl = false;
      for (let k = i + 1; k < j; k++) {
        if (!stmts[k].dropped && (stmts[k].kind === 'label' || stmts[k].kind === 'ctrl')) { crossesCtrl = true; break; }
      }
      if (crossesCtrl) continue;
      const interveningDef = (defs.get(reg) || []).some((k) => k > i && k < j && !stmts[k].dropped);
      if (interveningDef) continue;
      let clobberedRead = false;
      const stReads = st.reads || [];
      let hasCallerClobberRead = false;
      for (let ri = 0; ri < stReads.length; ri++) {
        const r = stReads[ri];
        const rDefs = defs.get(r);
        if (rDefs) {
          for (let di = 0; di < rDefs.length; di++) {
            const dk = rDefs[di];
            if (dk > i && dk < j && !stmts[dk].dropped) { clobberedRead = true; break; }
          }
        }
        if (clobberedRead) break;
        if (CALL_CLOBBER_REG.test(r)) hasCallerClobberRead = true;
      }
      if (!clobberedRead) {
        for (let k = i + 1; k < j; k++) {
          const mid = stmts[k];
          if (mid.dropped) continue;
          if (hasCallerClobberRead && mid.call) { clobberedRead = true; break; }
          const mlhs = /^([A-Za-z_]\w*)\s*=\s*/.exec(mid.text.trim());
          if (mlhs && hasWholeWord(value, mlhs[1])) { clobberedRead = true; break; }
        }
      }
      if (clobberedRead) continue;
      const isTemp = /^x(8|9|1[0-7])$/.test(reg);
      if (!laterDefs.length && !isTemp) continue; // あとで使われるかもしれない変数は残す
    }
    /* 左辺が「その変数そのもの」なら、そこは書き込み先なので触らない。
       x8 = *(x8 + 8);  の左の x8 まで置き換えると、意味が変わってしまう。 */
    const eq = target.text.indexOf(' = ');
    let head = '';
    let rest = target.text;
    if (eq > 0 && /^[A-Za-z_]\w*$/.test(target.text.slice(0, eq))) {
      head = target.text.slice(0, eq + 3);
      rest = target.text.slice(eq + 3);
    }
    if (!hasWholeWord(rest, name)) continue;
    target.text = head + replaceWholeWord(rest, name, needsParens(value) ? '(' + value + ')' : value);
    st.dropped = true;
  }
}

/**
 * 誰にも読まれないまま上書きされる代入を消す。
 *
 * adrp と add の組は 2 行に分かれますが、まとまった 1 つのアドレスが
 * 分かってしまえば前半は要りません。そういう「消えても意味の変わらない行」を落とします。
 * 同じブロックの中で上書きされることが確かめられた場合だけ消します。
 */
function removeDeadStores(stmts) {
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i];
    if (!st.dst || !st.pure || st.dropped || st.call) continue;
    const lhsMatch = /^([A-Za-z_]\w*)\s*=/.exec((st.text || '').trim());
    const lhsName = lhsMatch ? lhsMatch[1] : st.dst;
    const isRenamedVar = lhsName !== st.dst;
    const lhsRe = new RegExp('\\b' + escapeRe(lhsName) + '\\b');
    let redefined = false;
    let read = false;
    for (let j = i + 1; j < stmts.length; j++) {
      const other = stmts[j];
      if (other.dropped) continue;
      if (other.kind === 'label' || other.kind === 'ctrl') break;
      if (lhsRe.test(other.text || '')) { read = true; break; }
      if (!isRenamedVar && (other.reads || []).includes(st.dst)) { read = true; break; }
      const otherLhs = /^([A-Za-z_]\w*)\s*=/.exec((other.text || '').trim());
      if (isRenamedVar) {
        if (otherLhs && otherLhs[1] === lhsName) { redefined = true; break; }
      } else if (other.dst === st.dst) {
        redefined = true;
        break;
      }
    }
    if (redefined && !read) st.dropped = true;
  }
}

const GENERIC_ASSIGN_RHS_RE = /^[A-Za-z_]\w*\s*=\s*(.*);$/;

function rightHandSide(text, reg) {
  const trimmed = text.trim();
  if (trimmed.endsWith(';') && trimmed.startsWith(reg)) {
    let idx = reg.length;
    while (idx < trimmed.length && /\s/.test(trimmed[idx])) idx++;
    if (idx < trimmed.length && trimmed[idx] === '=') {
      idx++;
      while (idx < trimmed.length && /\s/.test(trimmed[idx])) idx++;
      return trimmed.slice(idx, trimmed.length - 1);
    }
  }
  const m2 = GENERIC_ASSIGN_RHS_RE.exec(trimmed);
  return m2 ? m2[1] : null;
}

function isWrappedInBalancedParens(expr) {
  if (typeof expr !== 'string' || expr.length < 2 || expr[0] !== '(' || expr[expr.length - 1] !== ')') return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0 && i < expr.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function needsParens(expr) {
  if (typeof expr !== 'string') return false;
  if (!expr || isWrappedInBalancedParens(expr) || /^"/.test(expr)) return false;
  if (/^\*\(/.test(expr) && isWrappedInBalancedParens(expr.slice(1))) return false;
  return /[+\-*/%&|^<>?!=]/.test(expr);
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function isWordCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

const EMPTY_WHOLE_WORD_RE = /(^|[^\w>])($|[^\w])/;

function hasWholeWord(text, word) {
  if (!word) return EMPTY_WHOLE_WORD_RE.test(text);
  const wLen = word.length;
  const tLen = text.length;
  let inQuote = 0;
  for (let i = 0; i < tLen; i++) {
    const ch = text.charCodeAt(i);
    if (inQuote) {
      if (ch === 92) { i++; continue; }
      if (ch === inQuote) inQuote = 0;
      continue;
    }
    if (ch === 34 || ch === 39) { inQuote = ch; continue; }
    if (i + wLen <= tLen && text.startsWith(word, i)) {
      const leftOk = i === 0 || (!isWordCode(text.charCodeAt(i - 1)) && text.charCodeAt(i - 1) !== 62);
      const rightEnd = i + wLen;
      const rightOk = rightEnd === tLen || !isWordCode(text.charCodeAt(rightEnd));
      if (leftOk && rightOk) return true;
    }
  }
  return false;
}

function replaceWholeWord(text, word, value) {
  if (!word || !text.includes(word)) return text;
  const wLen = word.length;
  const tLen = text.length;
  let out = '';
  let last = 0;
  let inQuote = 0;
  for (let i = 0; i < tLen; i++) {
    const ch = text.charCodeAt(i);
    if (inQuote) {
      if (ch === 92) { i++; continue; }
      if (ch === inQuote) inQuote = 0;
      continue;
    }
    if (ch === 34 || ch === 39) { inQuote = ch; continue; }
    if (i + wLen <= tLen && text.startsWith(word, i)) {
      const leftOk = i === 0 || (!isWordCode(text.charCodeAt(i - 1)) && text.charCodeAt(i - 1) !== 62);
      const rightEnd = i + wLen;
      const rightOk = rightEnd === tLen || !isWordCode(text.charCodeAt(rightEnd));
      if (leftOk && rightOk) {
        out += text.slice(last, i) + value;
        i = rightEnd - 1;
        last = rightEnd;
      }
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

/* ── 変数の宣言 ─────────────────────────────────────────── */

/*
 * 変数の宣言。
 *
 * 1 行に 1 個ずつ並べていたころ、この関数の頭には
 *
 *     uint32 var_C8;
 *     // スタック（この関数のためのメモ帳）にある置き場です。
 *     uint8 var_CC;
 *     // スタック（この関数のためのメモ帳）にある置き場です。   … × 30
 *
 * が続いていて、処理が始まるまでに 60 行あった。同じ型のものは 1 行にまとめ、
 * 説明は宣言のまとまりに 1 回だけ書く。読む人が知りたいのは
 * 「どんな置き場がいくつあるか」であって、1 つずつの行ではない。
 */
function declarations(ctx, types, o, body) {
  const out = [];
  const seen = new Set();
  const text = body.map((l) => l.text).join('\n');
  for (const snapshot of ctx.flagSnapshots?.values() || []) {
    if (!hasWholeWord(text, snapshot.left) && !hasWholeWord(text, snapshot.right)) continue;
    out.push(line('decl', 1, 'uint' + snapshot.bits + '_t ' + snapshot.left + ', ' + snapshot.right + ';', null));
  }
  if (ctx.packedFmov.size) {
    const snapshots = new Set(text.match(/\b__hex_fmov_\d+\b/g) || []);
    for (const name of snapshots) out.push(line('decl', 1, 'uint64_t ' + name + ';', null));
  }
  for (const v of ctx.material?.snapshotLoads || []) {
    const name = ctx.material.names.get(v);
    if (name?.startsWith('__hex_subs_load') && hasWholeWord(text, name)) out.push(line('decl', 1, 'uint64_t ' + name + ';', null));
  }
  const parseConstSize = (raw) => {
    const s = String(raw || '').trim();
    if (/^0x[0-9a-fA-F]+$/.test(s)) return parseInt(s, 16);
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    return null;
  };
  const stackArraySizes = new Map();
  const recordStackArray = (name, sz) => {
    if (!name || !Number.isInteger(sz) || sz <= 8) return;
    if (new RegExp('(?:^|[^\\w.])' + escapeRe(name) + '\\s*=(?!=)').test(text)) return;
    const prev = stackArraySizes.get(name) || 0;
    if (sz > prev) stackArraySizes.set(name, sz);
  };
  const memBufPatterns = [
    /\b(?:memset|memcpy|memmove)\s*\(\s*&\s*(var_[0-9A-Fa-f]+)\s*,[^,)]+,\s*(0x[0-9a-fA-F]+|\d+)\s*\)/g,
    /\b(?:memcpy|memmove)\s*\(\s*[^,)]+,\s*&\s*(var_[0-9A-Fa-f]+)\s*,\s*(0x[0-9a-fA-F]+|\d+)\s*\)/g,
    /\b(?:bzero|snprintf)\s*\(\s*&\s*(var_[0-9A-Fa-f]+)\s*,\s*(0x[0-9a-fA-F]+|\d+)/g,
  ];
  for (const re of memBufPatterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const sz = parseConstSize(m[2]);
      if (sz != null && sz > 8) recordStackArray(m[1], sz);
    }
  }
  {
    const sprintfRe = /\bsprintf\s*\(\s*&\s*(var_[0-9A-Fa-f]+)\s*,/g;
    let m;
    while ((m = sprintfRe.exec(text)) !== null) {
      recordStackArray(m[1], 256);
    }
  }

  const byType = new Map();
  const arrayDecls = [];
  let hidden = 0;
  let shown = 0;
  for (const l of types.locals) {
    const disp = BigInt(l.offset);
    const name = slotName(l.slot.startsWith('x29') ? 'x29' : 'sp', disp, ctx);
    if (seen.has(name)) continue;
    seen.add(name);
    // 本文に出てこない置き場（入口と出口の退避だけに使うもの）は並べない
    if (!hasWholeWord(text, name)) { hidden++; continue; }
    if (shown >= 48) { hidden++; continue; }
    shown++;
    if (stackArraySizes.has(name)) {
      arrayDecls.push('uint8_t ' + name + '[' + stackArraySizes.get(name) + '];');
      continue;
    }
    const raw = (ctx.notes && ctx.funcAddr != null ? ctx.notes.typeOf(ctx.funcAddr, l.slot) : null) || l.type;
    let type = raw === 'unknown' ? 'int64' : raw;
    if (type === 'float' || type === 'double') {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\*\\s*\\([^;{}()]*\\*\\s*\\)\\s*\\([^;{}()]*\\b${esc}\\b`).test(text)) {
        type = 'uint64';
      }
    }
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(name);
  }
  for (const [name, sz] of stackArraySizes) {
    if (seen.has(name)) continue;
    seen.add(name);
    arrayDecls.push('uint8_t ' + name + '[' + sz + '];');
  }
  for (const declText of arrayDecls) {
    out.push(line('decl', 1, declText, null));
  }
  /* Scalar FP registers (sN -> float, dN -> double) used in body: declare with accurate FP type instead of uint128 fallback */
  const scalarFpKinds = ctx.scalarFpKinds || computeFpVecKinds(ctx.model, ctx.callOf, ctx.symbolFor).scalarFpKinds;
  const fpVarMatches = text.match(/\bv\d+(?:_\d+)?\b/g) || [];
  for (const name of fpVarMatches) {
    if (seen.has(name)) continue;
    const baseReg = name.replace(/_\d+$/, '');
    const kinds = scalarFpKinds.get(baseReg);
    if (!kinds || kinds.has('vec') || kinds.size === 0) continue;
    const fpType = kinds.has('double') ? 'double' : 'float';
    seen.add(name);
    if (!byType.has(fpType)) byType.set(fpType, []);
    byType.get(fpType).push(name);
  }

  /* 同じ型はまとめて、1 行が長くなりすぎない範囲で折り返す。 */
  for (const [type, names] of byType) {
    for (let i = 0; i < names.length; i += 8) {
      out.push(line('decl', 1, type + ' ' + names.slice(i, i + 8).join(', ') + ';', null));
    }
  }
  if (out.length && ctx.beginner) {
    out[0].note = 'スタック（この関数の一時作業領域）にある格納先です' +
      (hidden ? '。ほかに ' + hidden + ' 個、退避だけに使う置き場があります。' : '。');
  } else if (hidden) {
    out.push(line('comment', 1, '// … ほかに ' + hidden + ' 個の置き場（退避用など）があります', null));
  }
  if (ctx.carry) {
    out.unshift(line('decl', 1, 'int64 result;   // ' + ctx.carry.reg +
      '。この関数が ' + ctx.carry.steps + ' 段にわたって作り変えている値', null));
  }
  void o;
  return out;
}

/*
 * 同じ注釈を 2 度書かない。
 *
 * 注釈は「はじめて見る人がその行で詰まらないため」に付けている。
 * ところが同じ形の命令は 1 つの関数に何十回も出るので、そのまま出すと
 * 「メモリへ値を書き込みます。」が 40 行並ぶ。1 回目だけ残せば役目は果たす。
 */
function dedupeNotes(lines) {
  const seen = new Set();
  for (const l of lines) {
    if (!l.note) continue;
    if (seen.has(l.note)) { l.note = null; continue; }
    seen.add(l.note);
  }
}

/*
 * 段落を作る。
 *
 * 人が書いた C には、意味のまとまりごとに空行が入っている。命令を 1 行ずつ
 * 訳しただけの出力にはそれが無いので、200 行が 1 つのかたまりに見える。
 * 分岐とループの前後 —— つまり「話が変わるところ」に空行を入れる。
 */
function breatheOut(lines) {
  const isOpen = (l) => l.kind === 'ctrl' && /^(if|while|for|do|switch)\b/.test(l.text);
  const isClose = (l) => l.kind === 'ctrl' && /^[}]/.test(l.text.trim());
  for (let i = lines.length - 1; i > 0; i--) {
    const cur = lines[i], prev = lines[i - 1];
    if (prev.kind === 'blank' || cur.kind === 'blank') continue;
    if (prev.kind === 'sig' || prev.text === '{') continue;
    const wanted = (isOpen(cur) && prev.kind !== 'label') ||
      (isClose(prev) && !isClose(cur) && cur.indent >= prev.indent);
    if (wanted) lines.splice(i, 0, line('blank', cur.indent, ''));
  }
}

/* ── 文字列にする（コピー用） ──────────────────────────── */

export function decompiledText(result) {
  if (!result || !result.lines) return '';
  const out = [];
  for (const l of result.lines) {
    if (l.kind === 'blank') { out.push(''); continue; }
    out.push('    '.repeat(Math.max(0, l.indent)) + l.text);
  }
  return out.join('\n');
}
