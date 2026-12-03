/*
 * ir.js — 解析エンジンの中心にある中間表現（IR）と SSA。
 *
 * これまで arm64.js / blocks.js / expr.js / dataflow.js / decompile.js は、
 * それぞれが命令列を自分なりに読み直して意味を拾っていた。同じ「加算」を
 * 5 か所が別々に見つけ、別々に間違える。ここはその共通の土台になる。
 *
 *     ARM64 命令
 *        ↓  lift        1 命令 → 1 つ以上の IR 命令（推測を入れない）
 *     Instruction IR
 *        ↓  SSA         レジスタに版番号を振り、合流点に φ を置く
 *     SSA
 *        ↓  Memory SSA  メモリの場所ごとに版番号を振る（store → load の辺）
 *     Typed Semantic IR
 *
 * ここで得られるもの:
 *
 *   use-def / def-use   … その値はどこで作られ、どこで使われたか
 *   φ                   … 「if の両方の道から来た値」を 1 つの名前で扱える
 *   Memory SSA          … `self->coins` を読んだ load が、どの store の値かを指す
 *   stack variable      … sp/fp からの固定オフセットをローカル変数として畳む
 *   alias               … 「別の場所」と言い切れるときだけ言い切る
 *   const / range / 符号 … 分かる範囲だけ。分からないものは unknown のまま残す
 *
 * これがあると、
 *
 *     ldr w8, [x19,#0x20]
 *     add w8, w8, w21
 *     cmp w8, w22
 *     csel w8, w22, w8, gt
 *     str w8, [x19,#0x20]
 *
 * を「命令が 5 つ」ではなく
 *
 *     [x19+0x20] = min([x19+0x20] + w21, w22)
 *
 * という 1 つの意味単位として扱える。
 *
 * きまり:
 *   1. 分からないものは unknown にする。埋めない。
 *   2. 名前を作らない。ここは形と辺だけを返す。日本語は narrate.js の仕事。
 *   3. 「たぶん別の場所」は alias 無しとして扱わない。危険側に倒さない。
 */

import { buildCfg } from './cfg.js';
import { analyzeGraph } from './controlflow.js';

/* ── IR の語彙 ──────────────────────────────────────────────── */

export const OP = {
  CONST: 'const',       // dst = imm
  MOV: 'mov',           // dst = a
  BIN: 'bin',           // dst = a ⊕ b
  UN: 'un',             // dst = ⊖ a
  MAC: 'mac',           // dst = a ± b*c
  BFX: 'bfx',           // dst = ビット取り出し
  BFI: 'bfi',           // dst = ビット埋め込み
  CMP: 'cmp',           // flags = compare(a, b)
  SEL: 'sel',           // dst = cond ? a : b
  LOAD: 'load',         // dst = *(addr)
  STORE: 'store',       // *(addr) = a
  ADDR: 'addr',         // dst = 定数アドレス（adrp / adr / リテラルプール）
  CALL: 'call',
  RET: 'ret',
  BR: 'br',             // 無条件
  CBR: 'cbr',           // 条件つき
  PHI: 'phi',
  CLOBBER: 'clobber',   // メモリを壊す目印（呼び出しなど）
  UNKNOWN: 'unknown',   // 意味を持たせられなかった命令。dst は ⊥ になる
};

/* 値の出どころ。 */
export const VK = {
  ARG: 'arg',           // 関数に入ってきた時点の値（x0..x7 は引数）
  CONST: 'const',
  DEF: 'def',           // IR 命令が作った値
  PHI: 'phi',
  UNDEF: 'undef',       // 定義に届かなかった（到達不能・解析打ち切り）
};

/* メモリの場所の種類。 */
export const MK = {
  STACK: 'stack',       // sp / fp からの固定オフセット
  FIELD: 'field',       // ある値 + 固定オフセット（オブジェクトのフィールド）
  GLOBAL: 'global',     // 固定アドレス
  UNKNOWN: 'unknown',   // 添字が実行時に決まるなど
};

const MAX_INSTRUCTIONS = 6000;        // これ以上は IR を作らない（表示は続く）
const MAX_PHI_ROUNDS = 64;

/* ── 小道具 ────────────────────────────────────────────────── */

const M64 = (1n << 64n) - 1n;

function mask(v, bits) {
  if (v == null) return null;
  const m = bits >= 64 ? M64 : (1n << BigInt(bits)) - 1n;
  return BigInt.asUintN(64, v) & m;
}

/** 符号つきとして読む。 */
function signedOf(v, bits) {
  if (v == null) return null;
  return BigInt.asIntN(bits, v);
}

function regKeyOf(op) {
  if (!op || op.k !== 'reg') return null;
  if (op.cls === 'zr') return null;                 // zr は値を持たない
  if (op.cls === 'sp') return 'sp';
  if (op.cls === 'gp') return 'x' + op.num;
  if (op.cls === 'fp' || op.cls === 'vec') return 'v' + op.num;
  return null;
}

function regBits(op) {
  if (!op || op.k !== 'reg') return 64;
  return op.bits || 64;
}

/* ── 命令 1 つを IR に持ち上げる ──────────────────────────────
 *
 * 出てくるのは「まだレジスタ名のままの IR」。SSA 化はこのあとの工程。
 * オペランドは次の形にそろえる:
 *
 *   { t:'reg',  reg:'x8', bits:32, shift:{op,amount} }
 *   { t:'imm',  value: BigInt }
 *   { t:'cond', cond:'gt' }
 *   { t:'zero' }                       ← zr。値としては定数 0
 */

const BIN_OF = Object.assign(Object.create(null), {
  add: 'add', adds: 'add', sub: 'sub', subs: 'sub',
  mul: 'mul', mneg: 'mul', smull: 'smull', umull: 'umull',
  smulh: 'smulh', umulh: 'umulh', sdiv: 'sdiv', udiv: 'udiv',
  and: 'and', ands: 'and', orr: 'or', eor: 'xor', bic: 'bic', bics: 'bic', orn: 'orn', eon: 'eon',
  lsl: 'shl', lslv: 'shl', lsr: 'lshr', lsrv: 'lshr', asr: 'ashr', asrv: 'ashr',
  ror: 'ror', rorv: 'ror',
  fadd: 'fadd', fsub: 'fsub', fmul: 'fmul', fdiv: 'fdiv',
});

const UN_OF = Object.assign(Object.create(null), {
  neg: 'neg', negs: 'neg', mvn: 'not', fneg: 'fneg', fabs: 'fabs', fsqrt: 'fsqrt',
  sxtb: 'sxt8', sxth: 'sxt16', sxtw: 'sxt32',
  uxtb: 'uxt8', uxth: 'uxt16', uxtw: 'uxt32',
  clz: 'clz', rbit: 'rbit', rev: 'rev', rev16: 'rev16', rev32: 'rev32',
  scvtf: 'i2f', ucvtf: 'u2f', fcvtzs: 'f2i', fcvtzu: 'f2u',
  fmov: 'fmov', abs: 'abs',
});

const SEL_OF = Object.assign(Object.create(null), { csel: 'sel', fcsel: 'sel', csinc: 'inc', csinv: 'inv', csneg: 'neg', cset: 'set', csetm: 'setm', cinc: 'cinc', cneg: 'cneg', cinv: 'cinv' });

/* 条件コード → 比較の意味。signed が null のものは符号に関係しない。 */
export const COND = Object.assign(Object.create(null), {
  eq: { op: '==', signed: null }, ne: { op: '!=', signed: null },
  hs: { op: '>=', signed: false }, cs: { op: '>=', signed: false },
  lo: { op: '<', signed: false }, cc: { op: '<', signed: false },
  hi: { op: '>', signed: false }, ls: { op: '<=', signed: false },
  ge: { op: '>=', signed: true }, lt: { op: '<', signed: true },
  gt: { op: '>', signed: true }, le: { op: '<=', signed: true },
  mi: { op: '<', signed: true, vsZero: true }, pl: { op: '>=', signed: true, vsZero: true },
  vs: null, vc: null, al: null, nv: null,
});

const INVERSE_COND = Object.assign(Object.create(null), {
  eq: 'ne', ne: 'eq', hs: 'lo', lo: 'hs', cs: 'cc', cc: 'cs',
  hi: 'ls', ls: 'hi', ge: 'lt', lt: 'ge', gt: 'le', le: 'gt',
  mi: 'pl', pl: 'mi', vs: 'vc', vc: 'vs',
});

export function inverseCondition(c) { return INVERSE_COND[c] || null; }

function opnd(op) {
  if (!op) return null;
  if (op.k === 'reg') {
    if (op.cls === 'zr') return { t: 'imm', value: 0n, zero: true };
    return { t: 'reg', reg: regKeyOf(op), bits: regBits(op), shift: op.shift || null };
  }
  if (op.k === 'imm') {
    if (op.value == null) return op.float != null ? { t:'imm', value:null, float:Number(op.float), constKind:'float', bits:op.bits || 64, shift:op.shift || null } : null;
    return { t:'imm', value:op.value, bits:op.bits || 64, shift:op.shift || null };
  }
  if (op.k === 'cond') return { t: 'cond', cond: op.text };
  return null;
}

/**
 * 1 命令 → IR 命令の配列（ふつうは 1 つ、ldp/stp は 2 つ）。
 * 意味を付けられない命令は OP.UNKNOWN を返す。ここで嘘を作らない。
 */
function callPrototypeOf(insn, opts) {
  let proto = insn?.callPrototype || null;
  if (!proto) {
    try { proto = opts?.callPrototypeFor?.(insn?.callTarget ?? null, insn) || null; } catch { proto = null; }
  }
  return proto;
}

function callParameterList(proto) {
  const list = proto && (proto.args || proto.parameters || proto.params || proto.arguments);
  return Array.isArray(list) ? list : null;
}

function parameterAbiClass(param) {
  const type = String(param?.type || param?.name || '').toLowerCase();
  const cls = String(param?.abiClass || param?.class || param?.kind || '').toLowerCase();
  const pointer = param?.pointer === true || param?.isPointer === true || /\*|pointer|ptr|object|class|block|closure/.test(type + ' ' + cls);
  const hva = param?.hva === true || cls.includes('hva');
  const hfa = !hva && (param?.hfa === true || cls.includes('hfa') || cls.includes('homogeneous'));
  const vector = cls.includes('vector') || /vector|simd/.test(type);
  // AAPCS64 classification authorities (#3285): member counts and bit widths
  // accept only primitive safe-integer numbers. Structured values fail closed
  // to the defaults instead of laundering through Number().
  const abiCount = (value, fallback) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  const rawMembers = param?.members ?? param?.elements ?? param?.count;
  const members = Math.max(1, Math.min(4, abiCount(rawMembers, 1)));
  // Keep the declared width before the compat display clamp. Large composite
  // classification needs the original >128-bit fact (#4984).
  const declaredBits = abiCount(param?.bits ?? param?.sizeBits, 64);
  const bits = Math.max(8, Math.min(128, declaredBits));
  const hvaLayoutProven = !hva || (
    typeof rawMembers === 'number' && Number.isSafeInteger(rawMembers)
    && rawMembers >= 1 && rawMembers <= 4
    && (declaredBits === 64 || declaredBits === 128)
  );
  const fp = hfa || (hva && hvaLayoutProven) || vector || cls.includes('float') || cls.includes('fp') || /^(float|double|__fp16)/.test(type);
  const composite = param?.aggregate === true || members > 1
    || /aggregate|composite|homogeneous|struct|union|class/.test(cls)
    || /^(struct|union|class)[\s_]/.test(type);
  const integral128 = /(?:unsigned\s+)?__int128|int128_t|uint128_t/.test(type + ' ' + cls)
    || (cls.includes('integer') && bits === 128);
  const indirectComposite = !pointer && !hfa && !hva && !vector && !fp && composite && declaredBits > 128;
  const wideIntegral = !pointer && !hfa && !hva && !vector && !fp && !composite && integral128;
  return { pointer, hfa, hva, hvaLayoutProven, vector, fp, members, bits, declaredBits, composite, indirectComposite, wideIntegral };
}

function abiReturnBits(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 64;
}

/** AAPCS64-visible call inputs. Unknown prototypes deliberately include both
 * GP and SIMD argument banks and mark stack arguments as unknown instead of
 * pretending x0-x7 is a complete ABI description. */
export function classifyCallArguments(insn, opts = {}) {
  const proto = callPrototypeOf(insn, opts);
  const params = callParameterList(proto);
  const srcs = [];
  const arguments_ = [];
  const stackArguments = [];
  let gp = 0, fp = 0, stackOffset = 0;
  let stackArgsMayContainPointers = false;
  if (!params) {
    for (let i=0;i<8;i++) { srcs.push({t:'reg',reg:`x${i}`,bits:64}); arguments_.push({index:i,location:'register',reg:`x${i}`,abiClass:'unknown-gp'}); }
    for (let i=0;i<8;i++) { srcs.push({t:'reg',reg:`v${i}`,bits:128}); arguments_.push({index:8+i,location:'register',reg:`v${i}`,abiClass:'unknown-fp-vector'}); }
    return { srcs, arguments:arguments_, stackArguments, stackArgsUnknown:true, stackArgsMayContainPointers:false, evidence:'conservative-aapcs64' };
  }
  params.forEach((param,index) => {
    const c=parameterAbiClass(param);
    if (c.hva && !c.hvaLayoutProven) {
      arguments_.push({ index, location:'unknown', abiClass:'hva-unproven', pointer:false,
        bits:c.declaredBits, aggregate:true, partial:true, reason:'aapcs64-hva-layout-unmodelled' });
      return;
    }
    const regsNeeded=(c.hfa || c.hva) ? c.members : 1;
    if (c.fp && fp + regsNeeded <= 8) {
      const regs=[];
      for(let n=0;n<regsNeeded;n++){const reg=`v${fp++}`;regs.push(reg);srcs.push({t:'reg',reg,bits:c.vector?128:c.bits});}
      arguments_.push({index,location:'register',regs,reg:regs[0],abiClass:c.hfa?'hfa':c.hva?'hva':c.vector?'vector':'fp',pointer:c.pointer,bits:c.bits});
      return;
    }
    if (c.fp) {
      // AAPCS64 Stage C rule C.3 (#3272): an HFA/HVA that does not fit in the
      // remaining SIMD registers is assigned to the stack AND sets NSRN to 8,
      // so every later FP argument is also assigned to the stack.
      fp = 8;
    }
    if (!c.fp) {
      if (c.indirectComposite) {
        const reg = gp < 8 ? `x${gp++}` : null;
        const entry = reg
          ? { index, location:'register', reg, abiClass:'aggregate-indirect-copy', pointer:true,
            bits:64, bytes:8, pointeeBits:c.declaredBits, aggregate:true, callerCopy:true }
          : { index, location:'stack', offset:stackOffset, bytes:8, abiClass:'aggregate-indirect-copy',
            pointer:true, bits:64, pointeeBits:c.declaredBits, aggregate:true, callerCopy:true };
        if (reg) srcs.push({ t:'reg', reg, bits:64, purpose:'aggregate-indirect-copy' });
        else { stackArguments.push(entry); stackOffset += 8; }
        arguments_.push(entry);
        stackArgsMayContainPointers = true;
        return;
      }
      if (c.wideIntegral) {
        // AAPCS64 Stage C rules C.10/C.11 (#4939): a 16-byte Integral Type
        // rounds NGRN up to an even register and consumes the consecutive
        // pair; without a fitting pair the argument (and NGRN) moves to the
        // stack so later GP arguments cannot reuse a phantom x7 half.
        if ((gp & 1) !== 0) gp += 1;
        if (gp <= 6) {
          const regs=[`x${gp}`,`x${gp+1}`]; gp += 2;
          for (const reg of regs) srcs.push({t:'reg',reg,bits:64});
          arguments_.push({index,location:'registers',regs,reg:regs[0],abiClass:'wide-integer',pointer:false,bits:128});
          return;
        }
        gp = 8;
      } else if (gp < 8) {
        const reg=`x${gp++}`; srcs.push({t:'reg',reg,bits:64});
        arguments_.push({index,location:'register',reg,abiClass:c.pointer?'pointer':'integer',pointer:c.pointer,bits:c.bits});
        return;
      }
    }
    const slots=Math.max(1,Math.ceil(((c.hfa || c.hva)?c.members*c.bits:c.bits)/64));
    // AAPCS64 Stage C: NSAA is rounded up to the argument's natural alignment
    // before stack placement (C.4 for HFA/short-vector/quad-FP candidates,
    // C.14 max(8, natural alignment) otherwise) (#4942). Quad-precision FP is
    // a canonical classifier record (fp class at a proven 128-bit width), not
    // broadened metadata. Only primitive declared alignments are honored;
    // structured evidence is never coerced.
    const declaredAlign = param?.alignment;
    const quadFp = c.fp && !c.hfa && !c.hva && !c.vector && c.bits === 128;
    const naturalAlign = c.hfa || c.hva || c.vector || quadFp
      ? Math.max(8, Math.ceil(c.bits / 8))
      : (typeof declaredAlign === 'number' && Number.isSafeInteger(declaredAlign) && declaredAlign > 0
        ? Math.max(8, declaredAlign)
        : 8);
    const alignedOffset = Math.ceil(stackOffset / naturalAlign) * naturalAlign;
    const entry={index,location:'stack',offset:alignedOffset,bytes:slots*8,abiClass:c.hfa?'hfa':c.hva?'hva':c.vector?'vector':c.fp?'fp':c.pointer?'pointer':'integer',pointer:c.pointer,bits:c.bits};
    stackArguments.push(entry);arguments_.push(entry);stackOffset=alignedOffset+slots*8;
    if(c.pointer || param?.mayContainPointers === true || param?.containsPointers === true) stackArgsMayContainPointers=true;
  });
  return { srcs, arguments:arguments_, stackArguments, stackArgsUnknown:proto?.variadic===true||proto?.varargs===true, stackArgsMayContainPointers, evidence:'prototype-aapcs64' };
}

function callResultLocation(insn, opts) {
  const proto = callPrototypeOf(insn, opts);
  if (!proto) return null;
  const type = String(proto.returnType || proto.ret || proto.result || '').toLowerCase();
  const cls = String(proto.returnClass || proto.abiClass || proto.resultClass || '').toLowerCase();
  if (proto.void === true || type === 'void' || cls === 'void') return null;
  if (proto.indirectResult === true || cls === 'indirect') return null;
  const bits = abiReturnBits(proto.returnBits ?? proto.bits ?? 64);
  if (proto.aggregate === true || cls.includes('hfa') || cls.includes('hva')
    || cls.includes('homogeneous') || cls.includes('aggregate')) {
    // HFA/HVA/composite results return in a multi-register layout that is
    // not modelled here; a single-register record would fabricate exact
    // ABI authority the prototype did not prove (#4946). Fail closed: the
    // record keeps the prototype evidence but claims no result location.
    return { reg:null, regs:[], bits, partial:true, reason:'aapcs64-composite-return-multi-register-layout-unmodelled' };
  }
  if (cls.includes('fp') || cls.includes('float') || cls.includes('vector') || /^(float|double|__fp16)/.test(type)) {
    return { reg:'v0', regs:['v0'], bits };
  }
  if (type || cls || proto.returnsValue === true) {
    // AAPCS64 Result Return (#4946): a 16-byte Integral result returns in the
    // consecutive pair x0/x1. A single {reg,bits:128} record claims a 128-bit
    // value inside one 64-bit register and strands the x1 dataflow. Only an
    // explicit integral authority (int128 spelling, or an integer class at
    // proven 128-bit width) opens the pair path; composites already failed
    // closed above.
    const integral128 = /(?:unsigned\s+)?__int128|int128_t|uint128_t/.test(type + ' ' + cls)
      || (cls.includes('integer') && bits === 128);
    return integral128
      ? { reg:'x0', regs:['x0','x1'], bits }
      : { reg:'x0', regs:['x0'], bits };
  }
  return null;
}

function functionReturnLocation(opts) {
  const proto = opts?.functionPrototype || opts?.prototype || null;
  const type = String(opts?.returnType || proto?.returnType || proto?.ret || proto?.result || '').toLowerCase();
  const cls = String(opts?.returnClass || proto?.returnClass || proto?.abiClass || proto?.resultClass || '').toLowerCase();
  if (opts?.returnsValue === false || proto?.returnsValue === false || proto?.void === true || type === 'void' || cls === 'void') return null;
  if (proto?.indirectResult === true || cls === 'indirect') return null;
  const bits = abiReturnBits(proto?.returnBits ?? proto?.bits ?? opts?.returnBits ?? 64);
  if (proto?.aggregate === true || cls.includes('hfa') || cls.includes('hva')
    || cls.includes('homogeneous') || cls.includes('aggregate')) {
    // Same composite fail-closed contract as callResultLocation (#4946).
    return { reg:null, regs:[], bits, partial:true, reason:'aapcs64-composite-return-multi-register-layout-unmodelled' };
  }
  if (cls.includes('fp') || cls.includes('float') || cls.includes('vector') || /^(float|double|__fp16)/.test(type)) {
    return { reg:'v0', regs:['v0'], bits };
  }
  if (type || cls || opts?.returnsValue === true || proto?.returnsValue === true) {
    // Same AAPCS64 Result Return pair rule as callResultLocation (#4946):
    // only an explicit integral authority takes the x0/x1 pair; composites
    // already failed closed above.
    const integral128 = /(?:unsigned\s+)?__int128|int128_t|uint128_t/.test(type + ' ' + cls)
      || (cls.includes('integer') && bits === 128);
    return integral128
      ? { reg:'x0', regs:['x0','x1'], bits }
      : { reg:'x0', regs:['x0'], bits };
  }
  return null;
}

function lift(insn, opts = {}) {
  const base = (insn.mnemonic || '').toLowerCase();
  const ops = insn.ops || [];
  const at = { row: insn.row, address: insn.address, text: base + ' ' + (insn.operands || '') };
  const out = [];
  const push = (o) => { out.push(Object.assign({}, at, o)); return out[out.length - 1]; };

  const dstReg = () => (ops[0] && ops[0].k === 'reg' && ops[0].cls !== 'zr') ? regKeyOf(ops[0]) : null;
  const dstBits = () => regBits(ops[0]);
  const flags = () => ({ dstReg: 'nzcv', dstBits: 4 });

  /* ── 分岐と呼び出し ── */
  // AAPCS64 does not define a universal return register. Without prototype
  // evidence RET carries only control-flow semantics; consumers may recover a
  // return value from typed reaching definitions separately.
  if (insn.isReturn) {
    const result = functionReturnLocation(opts);
    const resultRegs = result?.regs || (result?.reg ? [result.reg] : []);
    push({
      op: OP.RET,
      // Each result register is a 64-bit machine location: multi-register
      // results publish one narrow src per register rather than a widened
      // first register. Single-register records keep the prototype's
      // authoritative width (#4974 authority pins, #4946 pair shape).
      srcs: resultRegs.map((reg) => ({ t:'reg', reg, bits: resultRegs.length > 1 ? 64 : (result.bits || 64) })),
      returnReg: result?.reg || null,
      returnRegs: resultRegs,
      returnBits: resultRegs.length ? (result?.bits ?? null) : null,
      // Composite returns keep the prototype evidence but claim no result
      // location until their multi-register layout is modelled (#4946).
      returnPartial: result?.partial === true,
      returnReason: result?.reason || null,
      returnEvidence: result ? 'prototype' : null,
    });
    return out;
  }
  if (insn.isCall) {
    const result = callResultLocation(insn, opts);
    const callArgs = classifyCallArguments(insn, opts);
    const callSrcs = callArgs.srcs.slice();
    if (insn.callTarget == null && ops[0] && ops[0].k === 'reg') {
      const targetReg = regKeyOf(ops[0]);
      if (targetReg && !callSrcs.some((src) => src.reg === targetReg)) callSrcs.push({ t: 'reg', reg: targetReg, bits: 64 });
    }
    const resultRegs = result?.regs || (result?.reg ? [result.reg] : []);
    push({
      op: OP.CALL,
      target: insn.callTarget != null ? insn.callTarget : null,
      indirect: insn.callTarget == null,
      srcs: callSrcs,
      callArguments: callArgs.arguments,
      stackArguments: callArgs.stackArguments,
      stackArgsUnknown: callArgs.stackArgsUnknown,
      stackArgsMayContainPointers: callArgs.stackArgsMayContainPointers,
      argumentEvidence: callArgs.evidence,
      dstReg: result?.reg || null,
      dstBits: resultRegs.length > 1 ? 64 : (result?.bits || 64),
      // Multi-register results keep the primary def narrow and publish the
      // remaining result registers as extra writes so x1 dataflow survives
      // use-def instead of folding into a fake 128-bit x0 (#4946).
      extraWrites: resultRegs.slice(1),
      returnRegs: resultRegs,
      returnBits: resultRegs.length ? (result?.bits ?? null) : null,
      // Composite returns keep the prototype evidence but claim no result
      // location until their multi-register layout is modelled (#4946).
      returnPartial: result?.partial === true,
      returnReason: result?.reason || null,
      returnEvidence: result ? 'prototype' : null,
      clobbers: CALL_CLOBBERS,
      wideClobbers: CALL_WIDE_CLOBBERS,
    });
    return out;
  }
  if (base === 'cbz' || base === 'cbnz') {
    push({ op: OP.CBR, kind: base, target: insn.branchTarget,
      srcs: [opnd(ops[0])].filter(Boolean) });
    return out;
  }
  if (base === 'tbz' || base === 'tbnz') {
    push({ op: OP.CBR, kind: base, target: insn.branchTarget,
      bit: ops[1] && ops[1].value != null ? Number(ops[1].value) : null,
      srcs: [opnd(ops[0])].filter(Boolean) });
    return out;
  }
  if (/^b\.[a-z]{2}$/.test(base)) {
    push({ op: OP.CBR, kind: 'cond', cond: base.slice(2), target: insn.branchTarget,
      srcs: [{ t: 'reg', reg: 'nzcv', bits: 4 }] });
    return out;
  }
  if (base === 'b' || base === 'br') {
    push({ op: OP.BR, target: insn.branchTarget,
      indirect: base === 'br',
      srcs: base === 'br' && ops[0] ? [opnd(ops[0])].filter(Boolean) : [] });
    return out;
  }

  /* ── PC相対リテラルロード (ldr / ldrsw Xt, #addr) ── */
  if (!insn.memory && (base === 'ldr' || base === 'ldrsw') && ops.length === 2
      && ops[0]?.k === 'reg' && ops[1]?.k === 'imm') {
    const target = insn.pcRelTarget != null ? insn.pcRelTarget : ops[1].value;
    if (target != null && target >= 0n) {
      const signedLoad = base === 'ldrsw';
      const each = signedLoad ? 4 : Math.max(1, (regBits(ops[0]) || 64) / 8);
      push({
        op: OP.LOAD,
        dstReg: ops[0].cls !== 'zr' ? regKeyOf(ops[0]) : null,
        dstBits: regBits(ops[0]),
        addr: {
          base: null,
          disp: target,
          index: null,
          scale: 0,
          extend: null,
          mode: 'literal',
          literalAddress: target,
          stack: false,
          size: each,
        },
        size: each,
        signed: signedLoad,
        srcs: [],
      });
      return out;
    }
  }

  /* ── メモリ ── */
  if (insn.memory) {
    const mem = ops.find((o) => o.k === 'mem');
    const addressDispOp = mem ? (mem.addressDisp ?? mem.disp ?? null) : null;
    const writebackDispOp = mem ? (mem.writebackDisp ?? (mem.mode === 'pre' ? addressDispOp : null)) : null;
    const addr = {
      base: mem ? regKeyOf(mem.base) : null,
      disp: addressDispOp && addressDispOp.value != null ? addressDispOp.value : (mem?.mode === 'post' || (mem && mem.base && !mem.index) ? 0n : null),
      index: mem && mem.index ? regKeyOf(mem.index) : null,
      scale: mem && mem.shift ? (mem.shift.amount || 0) : 0,
      extend: mem && mem.shift && mem.shift.op !== 'lsl' ? mem.shift.op : null,
      mode: mem ? mem.mode : 'offset',
      stack: !!insn.memory.stack,
      size: insn.memory.size,
    };
    const isExclusiveStore = /^(stxr|stlxr|stxrb|stxrh|stlxrb|stlxrh|stxp|stlxp)$/.test(base);
    const pair = base === 'ldp' || base === 'stp' || base === 'ldnp' || base === 'stnp' || base === 'ldpsw' ||
      base === 'ldxp' || base === 'ldaxp' || base === 'stxp' || base === 'stlxp';
    const each = insn.memory.size && pair ? insn.memory.size / 2 : insn.memory.size;
    const signedLoad = /^(ldrs|ldurs|ldpsw)/.test(base);
    if (insn.memory.kind === 'load') {
      const regs = pair ? [ops[0], ops[1]] : [ops[0]];
      regs.forEach((r, i) => {
        const dstReg = r && r.k === 'reg' && r.cls !== 'zr' ? regKeyOf(r) : null;
        const deferBaseOverwrite = pair && i === 0 && dstReg != null && (dstReg === addr.base || dstReg === addr.index);
        push({
          op: OP.LOAD, dstReg,
          dstBits: regBits(r),
          addr: Object.assign({}, addr, { disp: addr.disp == null ? null : addr.disp + BigInt(i * (each || 0)), size: each }),
          size: each, signed: signedLoad, srcs: [],
          ...(deferBaseOverwrite ? { deferDef: true } : {}),
        });
      });
    } else if (insn.memory.kind === 'atomic') {
      for (const w of insn.writes || []) {
        if (mem && (mem.mode === 'pre' || mem.mode === 'post') && w === addr.base) continue;
        const wOp = ops.find((o) => o.k === 'reg' && regKeyOf(o) === w) || null;
        push({
          op: OP.LOAD,
          dstReg: w,
          dstBits: wOp ? regBits(wOp) : (each ? each * 8 : 64),
          addr: Object.assign({}, addr, { size: each }),
          size: each,
          signed: false,
          srcs: [],
          deferDef: true,
        });
      }
      const isCas = /^cas(?:al|a|l)?(?:b|h)?$/.test(base);
      const srcRegs = isCas ? [ops[1], ops[0]] : [ops[0]];
      push({
        op: OP.STORE,
        addr: Object.assign({}, addr, { size: each }),
        size: each,
        srcs: srcRegs.map((r) => opnd(r)).filter(Boolean),
      });
    } else {
      const regs = isExclusiveStore
        ? (pair ? [ops[1], ops[2]] : [ops[1]])
        : (pair ? [ops[0], ops[1]] : [ops[0]]);
      regs.forEach((r, i) => {
        push({
          op: OP.STORE,
          addr: Object.assign({}, addr, { disp: addr.disp == null ? null : addr.disp + BigInt(i * (each || 0)), size: each }),
          size: each, srcs: [opnd(r)].filter(Boolean),
        });
      });
      if (isExclusiveStore && ops[0] && ops[0].k === 'reg' && ops[0].cls !== 'zr') {
        push({
          op: OP.UNKNOWN,
          mnemonic: base,
          dstReg: regKeyOf(ops[0]),
          dstBits: regBits(ops[0]) || 32,
          srcs: [],
        });
      }
    }
    // 事前 / 事後インデックス付きは、ベースレジスタ自身も書き換わる
    const writebackDisp = writebackDispOp && writebackDispOp.value != null ? writebackDispOp.value : null;
    if (mem && (mem.mode === 'pre' || mem.mode === 'post') && addr.base && writebackDisp != null) {
      push({ op: OP.BIN, sub: 'add', dstReg: addr.base, dstBits: 64,
        srcs: [{ t: 'reg', reg: addr.base, bits: 64 }, { t: 'imm', value: writebackDisp }] });
    }
    return out;
  }

  /* ── アドレス生成 ── */
  if (base === 'adrp' || base === 'adr') {
    push({ op: OP.ADDR, sub: base, dstReg: dstReg(), dstBits: 64,
      value: insn.pcRelTarget != null ? insn.pcRelTarget : null, srcs: [] });
    return out;
  }

  /* ── 比較 ── */
  if (base === 'cmp' || base === 'cmn' || base === 'tst') {
    push(Object.assign(flags(), {
      op: OP.CMP, sub: base === 'cmp' ? 'sub' : base === 'cmn' ? 'add' : 'and',
      bits: regBits(ops[0]),
      srcs: [opnd(ops[0]), opnd(ops[1])].filter(Boolean),
    }));
    return out;
  }
  if (base === 'ccmp' || base === 'ccmn') {
    const cond = ops.find((o) => o.k === 'cond');
    const fallback = ops.find((o, index) => index >= 2 && o.k === 'imm' && o.value != null);
    push(Object.assign(flags(), {
      op: OP.CMP, sub: base === 'ccmp' ? 'sub' : 'add', conditional: true,
      cond: cond ? cond.text : null, bits: regBits(ops[0]),
      fallbackNzcv: fallback ? Number(fallback.value & 0xfn) : null,
      srcs: [opnd(ops[0]), opnd(ops[1]), { t: 'reg', reg: 'nzcv', bits: 4 }].filter(Boolean),
    }));
    return out;
  }
  if (base === 'fcmp' || base === 'fcmpe') {
    push(Object.assign(flags(), {
      op: OP.CMP, sub: 'fsub', float: true, bits: regBits(ops[0]),
      srcs: [opnd(ops[0]), opnd(ops[1])].filter(Boolean),
    }));
    return out;
  }

  /* ── 条件つき選択 ── */
  if (SEL_OF[base]) {
    const cond = ops.find((o) => o.k === 'cond');
    const regOps = ops.filter((o) => o.k === 'reg' || o.k === 'imm');
    const srcs = [];
    if (base === 'cset' || base === 'csetm') {
      srcs.push({ t: 'imm', value: base === 'cset' ? 1n : -1n }, { t: 'imm', value: 0n });
    } else {
      srcs.push(opnd(regOps[1]) || { t: 'imm', value: 0n });
      srcs.push(opnd(regOps[2]) || opnd(regOps[1]) || { t: 'imm', value: 0n });
    }
    srcs.push({ t: 'reg', reg: 'nzcv', bits: 4 });
    push({ op: OP.SEL, sub: SEL_OF[base], cond: cond ? cond.text : null,
      dstReg: dstReg(), dstBits: dstBits(), srcs });
    return out;
  }

  /* ── mov 系 ── */
  if (base === 'movi' && ops[1]?.k === 'imm' && ops[1].value === 0n) {
    push({ op: OP.CONST, dstReg: dstReg(), dstBits: dstBits(), value: 0n, srcs: [] });
    return out;
  }
  if (base === 'mov' || base === 'movz' || base === 'movn' || base === 'fmov') {
    const src = opnd(ops[1]);
    if (!src) { push({ op: OP.UNKNOWN, dstReg: dstReg(), dstBits: dstBits(), srcs: [] }); return out; }
    if (base === 'movn' && src.t === 'imm' && src.value != null) {
      let v = src.value;
      if (src.shift && src.shift.op === 'lsl') v <<= BigInt(src.shift.amount || 0);
      push({ op:OP.CONST, dstReg:dstReg(), dstBits:dstBits(), value:mask(~v, dstBits()), srcs:[] });
      return out;
    }
    if (src.t === 'imm' && src.value != null) {
      let v = src.value;
      if (src.shift && src.shift.op === 'lsl') v = v << BigInt(src.shift.amount || 0);
      push({ op: OP.CONST, dstReg: dstReg(), dstBits: dstBits(), value: mask(v, dstBits()), srcs: [] });
      return out;
    }
    push({ op: OP.MOV, dstReg: dstReg(), dstBits: dstBits(), srcs: [src] });
    return out;
  }
  if (base === 'movk') {
    const dst = dstReg();
    if (!dst) return out;
    const src = opnd(ops[1]);
    const lsb = src?.shift?.op === 'lsl' ? (src.shift.amount || 0) : 0;
    const insert = src ? { ...src, shift:null } : { t:'imm', value:0n };
    push({ op:OP.BFI, dstReg:dst, dstBits:dstBits(), lsb, width:16,
      srcs:[{ t:'reg', reg:dst, bits:dstBits() }, insert] });
    return out;
  }

  /* ── 掛けて足す ── */
  if (base === 'madd' || base === 'msub' || base === 'smaddl' || base === 'smsubl' ||
      base === 'umaddl' || base === 'umsubl') {
    push({ op: OP.MAC, sub: /sub/.test(base) ? 'msub' : 'madd',
      widen: /l$/.test(base) ? (base[0] === 's' ? 'signed' : 'unsigned') : null,
      dstReg: dstReg(), dstBits: dstBits(),
      srcs: [opnd(ops[3]), opnd(ops[1]), opnd(ops[2])].filter(Boolean) });
    return out;
  }

  /* ── ビット取り出し / 埋め込み ── */
  if (/^[su]bfx$/.test(base) || /^[su]bfiz$/.test(base) || base === 'bfxil' || base === 'bfi') {
    const lsb = ops[2] && ops[2].value != null ? Number(ops[2].value) : null;
    const width = ops[3] && ops[3].value != null ? Number(ops[3].value) : null;
    if (base === 'bfi' || base === 'bfxil') {
      const dst = dstReg();
      if (!dst) return out;
      push({ op:OP.BFI, dstReg:dst, dstBits:dstBits(), lsb, width, bitfieldKind:base,
        srcs:[{ t:'reg', reg:dst, bits:dstBits() }, opnd(ops[1])].filter(Boolean) });
    } else {
      push({ op: OP.BFX, dstReg: dstReg(), dstBits: dstBits(), lsb, width,
        signed: base[0] === 's', toward: /iz$/.test(base) ? 'left' : 'right',
        srcs: [opnd(ops[1])].filter(Boolean) });
    }
    return out;
  }

  /* ── 単項 ── */
  if (UN_OF[base]) {
    push({ op: OP.UN, sub: UN_OF[base], dstReg: dstReg(), dstBits: dstBits(),
      srcs: [opnd(ops[1])].filter(Boolean) });
    /* Flag-setting unary forms are an explicit ISA set (`negs`), never a
     * mnemonic-suffix guess: `abs`/`fabs` end in "s" as words but never
     * write NZCV (#5687). */
    if (base === 'negs') push(Object.assign(flags(), { op: OP.CMP, sub: 'sub', bits: dstBits(), srcs: [{ t: 'imm', value: 0n }, opnd(ops[1])].filter(Boolean) }));
    return out;
  }

  /* ── 二項 ── */
  if (BIN_OF[base]) {
    const a = opnd(ops[1]);
    const b = opnd(ops[2]);
    if (!a) { push({ op: OP.UNKNOWN, dstReg: dstReg(), dstBits: dstBits(), srcs: [] }); return out; }
    const inst = push({ op: OP.BIN, sub: BIN_OF[base], dstReg: dstReg(), dstBits: dstBits(),
      negate: base === 'mneg', srcs: b ? [a, b] : [a] });
    if (/s$/.test(base) && /^(adds|subs|ands|bics)$/.test(base)) {
      const cmpSub = BIN_OF[base] === 'add' ? 'add' : BIN_OF[base] === 'and' ? 'and' : BIN_OF[base] === 'bic' ? 'bic' : 'sub';
      push(Object.assign(flags(), { op: OP.CMP, sub: cmpSub,
        bits: dstBits(), srcs: inst.srcs.slice() }));
    }
    return out;
  }

  /* ── Pointer Authentication aliases ──
   * PAC/AUT/XPAC change LR even when the exact signed pointer value is not
   * representable in this legacy IR. Preserve the read dependencies and cut
   * the old x30 definition with an explicit unknown write. */
  if (/^(paciasp|pacibsp|autiasp|autibsp)$/.test(base)) {
    push({ op: OP.UNKNOWN, mnemonic: base, dstReg: 'x30', dstBits: 64,
      srcs: [{ t:'reg', reg:'x30', bits:64 }, { t:'reg', reg:'sp', bits:64 }] });
    return out;
  }
  if (base === 'xpaclri') {
    push({ op: OP.UNKNOWN, mnemonic: base, dstReg: 'x30', dstBits: 64,
      srcs: [{ t:'reg', reg:'x30', bits:64 }] });
    return out;
  }

  /* ── 何も起きない命令 ── */
  if (/^(nop|hint|bti|dmb|dsb|isb|prfm|yield|wfe|wfi|sev)$/.test(base)) {
    return out;
  }

  /* ── ここへ来たものは「分からない」。書き込み先だけ壊す。 ── */
  push({ op: OP.UNKNOWN, mnemonic: base,
    dstReg: (insn.writes && insn.writes.length) ? insn.writes[0] : null,
    dstBits: dstBits(),
    extraWrites: (insn.writes || []).slice(1),
    srcs: (insn.reads || []).map((r) => ({ t: 'reg', reg: r, bits: 64 })) });
  return out;
}

/* 呼び出しで壊れるレジスタ（AAPCS64）。 */
const CALL_CLOBBERS = ['x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'x8',
  'x9', 'x10', 'x11', 'x12', 'x13', 'x14', 'x15', 'x16', 'x17', 'x30', 'nzcv',
  ...Array.from({length:8}, (_x,i)=>`v${i}`), ...Array.from({length:16}, (_x,i)=>`v${i+16}`)];

/* v8–v15 are callee-saved only in their bottom 64 bits; the upper half of a
 * 128-bit value held there is caller-saved (AAPCS64). The single-location IR
 * cannot split the halves, so a CALL kills a v8–v15 definition only when it
 * claims more than the callee-saved low half (#4979); a proven ≤64-bit
 * definition still survives the call. */
const CALL_WIDE_CLOBBERS = Array.from({length:8}, (_x,i)=>`v${i+8}`);

/* A v8–v15 location is killed by a call only when its reaching definition
 * claims more than the callee-saved low half. */
function wideSimdDefReaches(stacks, reg) {
  const st = stacks.get(reg);
  const top = st && st.length ? st[st.length - 1] : null;
  return !!top && Number.isSafeInteger(top.bits) && top.bits > 64;
}

/* ── SSA ────────────────────────────────────────────────────── */

function immediateDominators(dominators, entry, count) {
  const idom = new Array(count).fill(-1);
  for (let b = 0; b < count; b++) {
    if (b === entry) continue;
    const dom = dominators[b];
    if (!dom || dom.size <= 1) continue;
    let best = -1, bestSize = -1;
    for (const d of dom) {
      if (d === b) continue;
      const size = dominators[d] ? dominators[d].size : 0;
      if (size > bestSize) { bestSize = size; best = d; }
    }
    idom[b] = best;
  }
  return idom;
}

function dominanceFrontiers(pred, idom, count) {
  const df = Array.from({ length: count }, () => new Set());
  for (let b = 0; b < count; b++) {
    const ps = pred[b] || [];
    if (ps.length < 2) continue;
    for (const p of ps) {
      let runner = p;
      let guard = 0;
      while (runner >= 0 && runner !== idom[b] && guard++ < count + 4) {
        df[runner].add(b);
        runner = idom[runner];
      }
    }
  }
  return df;
}

/* ── 本体 ───────────────────────────────────────────────────── */

let nextIrId = 1;

/**
 * 関数 1 つぶんの SSA 形式 IR を作る。
 *
 * @param {object} model buildSemanticModel の結果
 * @param {object} opts  { rowOfAddress(addr), cfg }
 * @returns {object|null} IR（命令が無ければ null）
 */
export function buildIR(model, opts) {
  const o = opts || {};
  if (!model || !model.instructions || !model.instructions.length) return null;
  const truncatedByBudget = model.instructions.length > MAX_INSTRUCTIONS;
  const insns = truncatedByBudget ? model.instructions.slice(0, MAX_INSTRUCTIONS) : model.instructions;

  // The CFG and lifted instruction universe must be identical. A full-function
  // CFG paired with a 6000-instruction IR creates successors/PHIs whose defining
  // instructions do not exist. Clip block metadata to the same final row and
  // deliberately ignore a caller-supplied full CFG when the IR budget truncates.
  const maxRow = insns.length ? insns[insns.length - 1].row : -1;
  const cfgModel = truncatedByBudget ? {
    ...model,
    instructions: insns,
    basicBlocks: (model.basicBlocks || []).filter((b) => b.startRow <= maxRow).map((b) => ({
      ...b, endRow: Math.min(b.endRow, maxRow),
      rows: Array.isArray(b.rows) ? b.rows.filter((r) => r <= maxRow) : b.rows,
    })),
    semantic: (model.semantic || []).filter((b) => b.startRow <= maxRow).map((b) => ({ ...b, endRow: Math.min(b.endRow, maxRow) })),
  } : model;
  const cfg = truncatedByBudget ? buildCfg(cfgModel, o) : (o.cfg || buildCfg(cfgModel, o));
  const nodes = cfg.nodes || [];
  if (!nodes.length) return null;

  const entryIdx = Number.isInteger(cfg.entry) && cfg.entry >= 0 && cfg.entry < nodes.length ? cfg.entry : 0;
  const succ = nodes.map((n) => n.succ.filter((s) => s.to >= 0).map((s) => s.to));
  // buildCfg が既に計算していれば、それを使う（2 乗の計算を 2 回しない）
  const graph = cfg.graph && cfg.graph.predecessors && cfg.graph.dominators
    ? cfg.graph
    : analyzeGraph(succ, entryIdx);
  const pred = graph.predecessors;
  const idom = immediateDominators(graph.dominators, entryIdx, nodes.length);
  const df = dominanceFrontiers(pred, idom, nodes.length);

  const ir = {
    name: model.name || null,
    startAddress: model.startAddress ?? null,
    truncated: model.instructions.length > MAX_INSTRUCTIONS || !!model.truncated,
    values: [],
    instructions: [],
    blocks: nodes.map((n, i) => ({
      index: i, startRow: n.startRow, endRow: n.endRow,
      succ: succ[i], pred: pred[i] || [],
      idom: idom[i], insts: [], phis: [], memPhis: [],
      isEntry: i === entryIdx, isExit: !!n.isExit, isLoopHeader: !!n.isLoopHeader,
    })),
    entry: entryIdx,
    locations: new Map(),      // key → 場所の説明
    byRow: new Map(),          // row → IR 命令の配列
    args: new Map(),           // レジスタ名 → 入口の値
    reachable: graph.reachable,
    loops: graph.loops,
    idom,
    dominators: graph.dominators,
  };

  const newValue = (kind, extra) => {
    const v = Object.assign({
      id: ir.values.length, vid: nextIrId++, kind,
      reg: null, version: 0, bits: 64,
      def: null, uses: [],
      const: null, range: null, signed: null, nullable: null,
      type: null, label: null,
    }, extra || {});
    ir.values.push(v);
    return v;
  };
  // `newValue` is used here through its closure. It is deliberately not
  // attached as `ir.newValue`: that published a second runtime function on the
  // Semantic IR (nothing in the tree ever read it), which is the same ownership
  // defect as `defUse` and would keep the IR an unserializable value.

  /* ── 1. 素の IR に持ち上げる ── */
  const rowToBlock = new Map();
  for (const b of ir.blocks) for (let r = b.startRow; r <= b.endRow; r++) rowToBlock.set(r, b.index);

  const lifted = ir.blocks.map(() => []);
  for (const insn of insns) {
    if (insn.data) continue;
    const bi = rowToBlock.get(insn.row);
    if (bi == null) continue;
    let parts;
    try { parts = lift(insn, o); } catch { parts = []; }
    for (const p of parts) {
      p.block = bi;
      p.insn = insn;
      lifted[bi].push(p);
    }
  }

  /* ── 2. どのレジスタがどのブロックで定義されるか ── */
  const defBlocks = new Map();     // reg → Set(block)
  const allRegs = new Set();
  const noteDef = (reg, bi) => {
    if (!reg) return;
    allRegs.add(reg);
    let s = defBlocks.get(reg);
    if (!s) { s = new Set(); defBlocks.set(reg, s); }
    s.add(bi);
  };
  for (let bi = 0; bi < lifted.length; bi++) {
    for (const p of lifted[bi]) {
      noteDef(p.dstReg, bi);
      for (const w of p.extraWrites || []) noteDef(w, bi);
      for (const c of p.clobbers || []) noteDef(c, bi);
      for (const c of p.wideClobbers || []) noteDef(c, bi);
      for (const s of p.srcs || []) if (s && s.t === 'reg') allRegs.add(s.reg);
    }
  }

  /* ── 3. 生きているレジスタだけに φ を置く（φ の爆発を防ぐ） ── */
  const liveIn = livenessOf(ir, lifted, allRegs);

  const phiSites = new Map();      // block → Map(reg → phi 命令)
  for (const [reg, blocks] of defBlocks) {
    const worklist = Array.from(blocks);
    const placed = new Set();
    let guard = 0;
    while (worklist.length && guard++ < nodes.length * MAX_PHI_ROUNDS) {
      const b = worklist.pop();
      for (const y of df[b] || []) {
        if (placed.has(y)) continue;
        placed.add(y);
        if (!graph.reachable.has(y)) continue;
        if (!liveIn[y] || !liveIn[y].has(reg)) continue;
        let m = phiSites.get(y);
        if (!m) { m = new Map(); phiSites.set(y, m); }
        /*
         * φ の**命令そのもの**をここで作っておく。
         *
         * 名前の付け替えは dominator tree を降りながら行うので、
         * 合流ブロックより先に、そこへ流れ込むブロックを通ることがある
         * （if の両側は、合流点より前に訪れる）。命令を訪問時に作っていたころ、
         * 先に通った側は「まだ φ が無い」と言って値を捨てていた。
         * その結果 φ の来た道が 1 本しか無く、合流した値が定数に潰れていた。
         */
        if (!m.has(reg)) {
          const inst = {
            id: ir.instructions.length, op: OP.PHI, block: y,
            row: ir.blocks[y].startRow, address: null, args: [], incoming: [], reg,
            text: 'phi ' + reg,
          };
          ir.instructions.push(inst);
          m.set(reg, { op: OP.PHI, block: y, reg, inst });
        }
        if (!blocks.has(y)) worklist.push(y);
      }
    }
  }

  /* ── 4. 名前を付け替える（dominator tree を降りながら） ── */
  const stacks = new Map();        // reg → 値のスタック
  const counter = new Map();
  const children = ir.blocks.map(() => []);
  for (let b = 0; b < ir.blocks.length; b++) if (idom[b] >= 0) children[idom[b]].push(b);

  for (const reg of allRegs) {
    const entryValue = newValue(VK.ARG, { reg, version: 0, label: reg, bits: reg === 'nzcv' ? 4 : 64 });
    ir.args.set(reg, entryValue);
    stacks.set(reg, [entryValue]);
    counter.set(reg, 0);
  }

  const topOf = (reg) => {
    const st = stacks.get(reg);
    if (st && st.length) return st[st.length - 1];
    const v = newValue(VK.UNDEF, { reg, label: reg });
    if (st) st.push(v); else stacks.set(reg, [v]);
    return v;
  };
  const pushDef = (reg, value) => {
    const n = (counter.get(reg) || 0) + 1;
    counter.set(reg, n);
    value.reg = reg;
    value.version = n;
    let st = stacks.get(reg);
    if (!st) { st = []; stacks.set(reg, st); }
    st.push(value);
    return value;
  };

  const resolve = (src) => {
    if (!src) return null;
    if (src.t === 'imm') {
      const v = newValue(VK.CONST, { const:src.value, bits:src.bits || 64 });
      if (src.float != null) { v.float=Number(src.float); v.floatConst=Number(src.float); v.constKind='float'; }
      return { value:v, shift:src.shift || null, bits:src.bits || 64 };
    }
    if (src.t === 'cond') return { cond: src.cond };
    if (src.t === 'reg') return { value: topOf(src.reg), shift: src.shift || null, bits: src.bits || 64 };
    return null;
  };

  const emit = (p, marks = null, deferredDefs = null) => {
    const inst = {
      id: ir.instructions.length,
      op: p.op, sub: p.sub || null, block: p.block,
      row: p.row, address: p.address, text: p.text,
      args: [], dst: null, extra: p,
      stackArguments: p.stackArguments || null,
      stackArgsUnknown: !!p.stackArgsUnknown,
      stackArgsMayContainPointers: !!p.stackArgsMayContainPointers,
      argumentEvidence: p.argumentEvidence || null,
    };
    for (const s of p.srcs || []) {
      const r = resolve(s);
      if (!r) continue;
      if (r.cond) { inst.cond = r.cond; continue; }
      r.value.uses.push(inst);
      inst.args.push(r);
    }
    if (p.cond && !inst.cond) inst.cond = p.cond;
    // メモリ参照はここでベースと添字を解決する
    if (p.addr) {
      inst.addr = {
        base: p.addr.base ? topOf(p.addr.base) : null,
        baseReg: p.addr.base,
        disp: p.addr.disp,
        index: p.addr.index ? topOf(p.addr.index) : null,
        scale: p.addr.scale || 0,
        extend: p.addr.extend || null,
        size: p.addr.size,
        stack: !!p.addr.stack,
      };
      if (inst.addr.base) inst.addr.base.uses.push(inst);
      if (inst.addr.index) inst.addr.index.uses.push(inst);
    }
    if (p.dstReg) {
      const v = newValue(VK.DEF, { def: inst, bits: p.dstBits || 64 });
      inst.dst = v;
      if (p.deferDef && deferredDefs) {
        deferredDefs.push({ reg: p.dstReg, value: v });
      } else {
        pushDef(p.dstReg, v);
        if (marks) marks.push(p.dstReg);
      }
    }
    for (const w of p.extraWrites || []) {
      const v = newValue(VK.DEF, { def: inst, bits: 64 });
      pushDef(w, v);
      if (marks) marks.push(w);
    }
    for (const c of p.clobbers || []) {
      // Result registers carry real return-value definitions from this
      // instruction; a clobber def would shadow them with "unknown" (#4946).
      if (c === p.dstReg || (p.extraWrites || []).includes(c)) continue;
      const v = newValue(VK.DEF, { def: inst, bits: 64, clobbered: true });
      pushDef(c, v);
      if (marks) marks.push(c);
    }
    for (const c of p.wideClobbers || []) {
      // A CALL keeps only the callee-saved low 64 bits of v8–v15 (#4979): a
      // definition claiming the full register cannot survive it, while a
      // proven ≤64-bit low-half definition still does.
      if (c === p.dstReg || (p.extraWrites || []).includes(c)) continue;
      if (!wideSimdDefReaches(stacks, c)) continue;
      const v = newValue(VK.DEF, { def: inst, bits: 64, clobbered: true });
      pushDef(c, v);
      if (marks) marks.push(c);
    }
    if (!p.deferDef && deferredDefs && deferredDefs.length) {
      for (const d of deferredDefs) {
        pushDef(d.reg, d.value);
        if (marks) marks.push(d.reg);
      }
      deferredDefs.length = 0;
    }
    ir.instructions.push(inst);
    ir.blocks[p.block].insts.push(inst);
    let list = ir.byRow.get(p.row);
    if (!list) { list = []; ir.byRow.set(p.row, list); }
    list.push(inst);
    return inst;
  };

  /*
   * 名前の付け替えは dominator tree を降りながら行う。
   * 再帰にするとブロックが 1500 を超える関数（The Battle Cats の巨大な更新処理）で
   * 呼び出し段数が足りなくなるので、明示スタックで回す。
   */
  renameIterative(ir, children, phiSites, lifted, stacks, emit, topOf, pushDef, newValue);

  /* ── 5. メモリ SSA ── */
  buildMemorySSA(ir, df, idom, children);

  /* ── 6. 値の性質（定数 / 範囲 / 符号 / null） ── */
  propagateValues(ir);
  inferSignedness(ir);
  recoverStackVariables(ir);

  // The def-use index is the published `values` table itself (each value
  // carries its `uses`). It is read through the canonical `defUseFor(ir)`
  // accessor instead of being attached here as a runtime closure, which would
  // make the Semantic IR an unserializable carrier of producer state.
  return ir;
}

/* 名前の付け替え本体。dominator tree の行きと帰りで、値のスタックを積み下ろす。 */
function renameIterative(ir, children, phiSites, lifted, stacks, emit, topOf, pushDef, newValue) {
  const ENTER = 0, LEAVE = 1;
  const stack = [{ kind: ENTER, block: ir.entry }];
  const markStack = new Map();

  while (stack.length) {
    const job = stack.pop();
    if (job.kind === LEAVE) {
      for (const reg of markStack.get(job.block) || []) {
        const st = stacks.get(reg);
        if (st && st.length > 1) st.pop();
      }
      markStack.delete(job.block);
      continue;
    }
    const bi = job.block;
    const block = ir.blocks[bi];
    const marks = [];
    markStack.set(bi, marks);

    const phis = phiSites.get(bi);
    if (phis) {
      for (const [reg, phi] of phis) {
        const inst = phi.inst;
        const v = newValue(VK.PHI, { def: inst, bits: reg === 'nzcv' ? 4 : 64 });
        inst.dst = v;
        block.phis.push(inst);
        pushDef(reg, v);
        marks.push(reg);
      }
    }

    const deferredDefs = [];
    for (const p of lifted[bi]) {
      emit(p, marks, deferredDefs);
    }
    if (deferredDefs.length) {
      for (const d of deferredDefs) {
        pushDef(d.reg, d.value);
        marks.push(d.reg);
      }
      deferredDefs.length = 0;
    }

    for (const s of block.succ) {
      const sphis = phiSites.get(s);
      if (!sphis) continue;
      for (const [reg, phi] of sphis) {
        if (!phi.inst) continue;
        const value = topOf(reg);
        phi.inst.incoming.push({ from: bi, value });
        phi.inst.args.push({ value });
        value.uses.push(phi.inst);
      }
    }

    stack.push({ kind: LEAVE, block: bi });
    const kids = children[bi] || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ kind: ENTER, block: kids[i] });
  }
}

/* ── 生存解析（φ を置く場所を絞るため） ────────────────────── */

function livenessOf(ir, lifted, allRegs) {
  const n = ir.blocks.length;
  const use = Array.from({ length: n }, () => new Set());
  const def = Array.from({ length: n }, () => new Set());
  for (let b = 0; b < n; b++) {
    const deferredDefs = [];
    for (const p of lifted[b]) {
      for (const s of p.srcs || []) {
        if (s && s.t === 'reg' && s.reg && !def[b].has(s.reg)) use[b].add(s.reg);
      }
      if (p.addr) {
        if (p.addr.base && !def[b].has(p.addr.base)) use[b].add(p.addr.base);
        if (p.addr.index && !def[b].has(p.addr.index)) use[b].add(p.addr.index);
      }
      if (p.dstReg) {
        if (p.deferDef) deferredDefs.push(p.dstReg);
        else def[b].add(p.dstReg);
      }
      for (const w of p.extraWrites || []) def[b].add(w);
      for (const c of p.clobbers || []) def[b].add(c);
      if (!p.deferDef && deferredDefs.length) {
        for (const r of deferredDefs) def[b].add(r);
        deferredDefs.length = 0;
      }
    }
    for (const r of deferredDefs) def[b].add(r);
  }
  const liveIn = Array.from({ length: n }, () => new Set());
  const liveOut = Array.from({ length: n }, () => new Set());
  for (let round = 0; round < n * 2 + 8; round++) {
    let changed = false;
    for (let b = n - 1; b >= 0; b--) {
      const out = new Set();
      for (const s of ir.blocks[b].succ) for (const r of liveIn[s]) out.add(r);
      const inn = new Set(use[b]);
      for (const r of out) if (!def[b].has(r)) inn.add(r);
      if (inn.size !== liveIn[b].size || out.size !== liveOut[b].size) changed = true;
      liveIn[b] = inn; liveOut[b] = out;
    }
    if (!changed) break;
  }
  void allRegs;
  return liveIn;
}

/* ── Memory SSA ─────────────────────────────────────────────────
 *
 * メモリを 1 本の大きな配列として扱うと、`self->hp` の store と
 * `other->coins` の load が同じ版を見ることになり、何も言えなくなる。
 * ここでは「場所」に分けて版を振る。
 *
 *   stack:-0x18        sp / fp から固定オフセット      → ローカル変数
 *   field:<値id>+0x20  ある SSA 値 + 固定オフセット    → オブジェクトのフィールド
 *   global:0x1009...   固定アドレス
 *   unknown            添字が実行時に決まるなど        → ここは触ると全部壊れる
 */

function pointerShiftedConst(arg) {
  if (!arg || !arg.value || arg.value.const == null) return null;
  let v = arg.value.const;
  const shift = arg.shift;
  if (!shift) return v;
  const rawAmount = Number(shift.amount || 0);
  if (!Number.isSafeInteger(rawAmount) || rawAmount < 0 || rawAmount >= 64) return null;
  const amount = BigInt(rawAmount);
  if (shift.op === 'lsl') return v << amount;
  if (shift.op === 'lsr') {
    const bits = Number(arg.bits || arg.value?.bits) === 32 ? 32 : 64;
    return BigInt.asUintN(bits, v) >> amount;
  }
  return null;
}

function pointerProvenanceKey(p) {
  if (!p) return null;
  return [p.kind, p.root, String(p.offset || 0n), p.address == null ? '' : String(p.address)].join(':');
}

const defaultPointerProvenanceMemo = new WeakMap();

/**
 * Conservative SSA pointer provenance. `must` only means every represented path
 * has the same symbolic root+constant offset; different roots are never assumed
 * distinct. Memory SSA passes a private memo because it runs before full value
 * propagation, while public consumers use the default post-build memo.
 */
const MAX_PROVENANCE_DEPTH = 128;

export function pointerProvenance(value, active = null, memo = defaultPointerProvenanceMemo, depth = 0) {
  if (!value) return null;
  if (memo.has(value)) return memo.get(value);
  if (depth >= MAX_PROVENANCE_DEPTH) return { kind:'unknown', root:'value:' + value.id, rootValue:value, offset:0n, must:false, valueId:value.id };
  const visiting = active || new Set();
  if (visiting.has(value)) return { kind:'unknown', root:'value:' + value.id, rootValue:value, offset:0n, must:false, valueId:value.id };
  visiting.add(value);

  let out = null;
  const def = value.def;
  const reg = String(value.reg || '');
  if (value.kind === VK.ARG && (reg === 'sp' || reg === 'x29')) {
    out = { kind:'stack', root:'stack', rootValue:value, offset:0n, must:true, valueId:value.id };
  } else if (value.kind === VK.ARG && /^x[0-7]$/.test(reg)) {
    out = { kind:'arg', root:'arg:' + reg, rootValue:value, offset:0n, arg:reg, must:true, valueId:value.id };
  } else if (value.kind === VK.ARG && /^x(?:[89]|1\d|2\d|30)$/.test(reg)) {
    out = { kind:'entry-register', root:'entry:' + reg, rootValue:value, offset:0n, reg, must:true, valueId:value.id };
  } else if (def && def.op === OP.ADDR) {
    const address = value.const != null ? value.const : def.extra?.value;
    if (address != null) out = { kind:'global', root:'global', rootValue:value, offset:0n, address, must:true, valueId:value.id };
  } else if (def && def.op === OP.CALL) {
    out = { kind:'return', root:'return:' + def.id, rootValue:value, offset:0n,
      target:def.extra?.target ?? null, must:true, valueId:value.id };
  } else if (def && def.op === OP.LOAD) {
    out = { kind:'field', root:'loaded:' + value.id, rootValue:value, offset:0n,
      location:def.loc || null, must:true, valueId:value.id };
  } else if (def && def.op === OP.MOV && def.args?.[0]?.value) {
    // #8747: a MOV only preserves full pointer identity when the write is a
    // complete 64-bit register copy. A W-register (or otherwise narrowed) MOV
    // zero-extends/truncates the source, so the destination must NOT be treated
    // as a must-alias of the original 64-bit pointer; degrade to a distinct,
    // non-canonical root instead of forwarding provenance.
    const movBits = Number(value.bits) || Number(def.dstBits) || 64;
    if (movBits < 64) {
      out = { kind: 'unknown', root: 'value:' + value.id, rootValue: value, offset: 0n, must: false, valueId: value.id, via: 'mov-narrow' };
    } else {
      const source = pointerProvenance(def.args[0].value, visiting, memo, depth + 1);
      if (source) out = { ...source, valueId: value.id, via: 'mov' };
    }
  } else if (def && def.op === OP.PHI && def.args?.length) {
    const alternatives = def.args.map((arg) => arg?.value ? pointerProvenance(arg.value, visiting, memo, depth + 1) : null);
    const keys = alternatives.map(pointerProvenanceKey);
    if (keys[0] && keys.every((key) => key === keys[0])) {
      out = { ...alternatives[0], valueId:value.id, via:'phi', must:alternatives.every((x) => x && x.must !== false) };
    } else {
      out = { kind:'phi', root:'phi:' + value.id, rootValue:value, offset:0n, must:false,
        alternatives:alternatives.filter(Boolean), valueId:value.id };
    }
  } else if (def && def.op === OP.BIN && (def.sub === 'add' || def.sub === 'sub') && def.args?.length >= 2) {
    const dstBits = Number(value.bits) || Number(def.dstBits) || 64;
    if (dstBits < 64) {
      out = { kind: 'unknown', root: 'value:' + value.id, rootValue: value, offset: 0n, must: false, valueId: value.id, via: 'bin-narrow' };
    } else {
      const a = def.args[0], b = def.args[1];
      const ac = pointerShiftedConst(a), bc = pointerShiftedConst(b);
      if (bc != null && a?.value) {
        if (a.shift != null || a.extend != null) {
          out = { kind: 'unknown', root: 'value:' + value.id, rootValue: value, offset: 0n, must: false, valueId: value.id, via: 'bin-shifted-base' };
        } else {
          const source = pointerProvenance(a.value, visiting, memo, depth + 1);
          if (source && source.kind !== 'phi') {
            const delta = def.sub === 'sub' ? -bc : bc;
            out = { ...source, offset:(source.offset || 0n) + delta, valueId:value.id, via:def.sub + '-constant' };
          }
        }
      } else if (def.sub === 'add' && ac != null && b?.value) {
        if (b.shift != null || b.extend != null) {
          out = { kind: 'unknown', root: 'value:' + value.id, rootValue: value, offset: 0n, must: false, valueId: value.id, via: 'bin-shifted-base' };
        } else {
          const source = pointerProvenance(b.value, visiting, memo, depth + 1);
          if (source && source.kind !== 'phi') {
            out = { ...source, offset:(source.offset || 0n) + ac, valueId:value.id, via:'add-constant' };
          }
        }
      }
    }
  }

  if (!out) out = { kind:'unknown', root:'value:' + value.id, rootValue:value, offset:0n, must:true, valueId:value.id };
  visiting.delete(value);
  memo.set(value, out);
  return out;
}

/** Canonical unsigned 64-bit effective address for MK.GLOBAL identity. */
export function canonicalGlobalAddress(...terms) {
  let sum = 0n;
  for (const term of terms) sum += term == null ? 0n : BigInt(term);
  return BigInt.asUintN(64, sum);
}

function locationOf(inst, pointerMemo = defaultPointerProvenanceMemo) {
  const a = inst.addr;
  if (!a) return null;
  const size = Number(a.size || inst.extra?.size || 0) || 0;
  if (a.mode === 'literal' && a.literalAddress != null) {
    const address = canonicalGlobalAddress(a.literalAddress);
    return { key:'global:' + address.toString(16) + ':s' + size, kind:MK.GLOBAL, address, size };
  }
  if (a.index || a.disp == null || !a.base) return { key:`unknown:${inst.id}`, kind:MK.UNKNOWN, size };
  if (a.stack) {
    const baseReg = a.baseReg || a.base?.reg || 'stack';
    const frameEpoch = a.base?.id ?? -1;
    const proof = a.base ? stackPointerProvenanceOf(a.base) : null;
    if (proof && proof.must === true && proof.root === 'sp' && proof.offset != null) {
      const cdisp = BigInt(proof.offset) + BigInt(a.disp);
      return { key:`stack:sp:c${cdisp.toString()}:s${size}`, kind:MK.STACK, baseReg:'sp', frameEpoch:0, disp:cdisp, size, base:a.base };
    }
    return { key:`stack:${baseReg}:e${frameEpoch}:${a.disp.toString()}:s${size}`, kind:MK.STACK, baseReg, frameEpoch, disp:a.disp, size, base:a.base };
  }
  const base = a.base;
  if (base.const != null) {
    const address = canonicalGlobalAddress(base.const, a.disp);
    return { key:'global:' + address.toString(16) + ':s' + size, kind:MK.GLOBAL, address, size };
  }

  const provenance = pointerProvenance(base, null, pointerMemo);
  if (provenance?.must !== false && provenance?.kind === 'global' && provenance.address != null) {
    const address = canonicalGlobalAddress(provenance.address, provenance.offset || 0n, a.disp);
    return { key:'global:' + address.toString(16) + ':s' + size, kind:MK.GLOBAL, address, size, provenance };
  }

  // Canonicalize only proven same-root pointer arithmetic/copies. Ambiguous PHIs
  // keep their own root and are handled as may-alias clobbers below.
  const canonical = provenance && provenance.must !== false && provenance.kind !== 'phi';
  const aliasRoot = canonical && provenance.root ? provenance.root : 'value:' + base.id;
  const disp = canonical ? a.disp + (provenance.offset || 0n) : a.disp;
  const canonicalBase = canonical && provenance.rootValue ? provenance.rootValue : base;
  return {
    key:'field:' + aliasRoot + '+' + disp.toString() + ':s' + size,
    kind:MK.FIELD,
    base:canonicalBase,
    rawBase:base,
    aliasRoot,
    disp,
    size,
    provenance:canonical ? provenance : null,
  };
}

/** 2 つの場所が同じ番地を指しうるか。「別」と言い切れるときだけ false。 */
export function mayAlias(a, b) {
  if (!a || !b) return true;
  if (a.key === b.key) return true;
  if (a.kind === MK.UNKNOWN || b.kind === MK.UNKNOWN) return true;
  if (a.kind !== b.kind) {
    // stack と global は決して重ならない。field は何にでも化けうる。
    if (a.kind === MK.FIELD || b.kind === MK.FIELD) return true;
    return false;
  }
  if (a.kind === MK.STACK || a.kind === MK.GLOBAL) {
    if (a.kind === MK.STACK && (a.baseReg !== b.baseReg || a.frameEpoch !== b.frameEpoch)) return true;
    const pa = a.kind === MK.STACK ? a.disp : a.address;
    const pb = b.kind === MK.STACK ? b.disp : b.address;
    if (pa == null || pb == null) return true;
    const sa = BigInt(a.size || 8), sb = BigInt(b.size || 8);
    return !(pa + sa <= pb || pb + sb <= pa);
  }
  // field 同士: must-alias root が同じ場合だけoffsetでnon-overlapを証明できる。
  const ar = a.aliasRoot || (a.base ? 'value:' + a.base.id : null);
  const br = b.aliasRoot || (b.base ? 'value:' + b.base.id : null);
  if (ar && br && ar === br && a.disp != null && b.disp != null) {
    const sa = BigInt(a.size || 8), sb = BigInt(b.size || 8);
    return !(a.disp + sa <= b.disp || b.disp + sb <= a.disp);
  }
  return true;
}

/**
 * A concrete store may *define/clobber* another Memory-SSA range only when
 * overlap is established, not merely possible. mayAlias() intentionally answers
 * conservatively for query safety (e.g. an object pointer could theoretically
 * point at a stack slot); using that predicate for every store destroys stack
 * promotion. Unknown-address stores remain conservative and clobber all ranges.
 */
function storeOverlapsRange(storeLoc, otherLoc) {
  if (!storeLoc || !otherLoc) return true;
  if (storeLoc.kind === MK.UNKNOWN) return true;
  if (otherLoc.kind === MK.UNKNOWN) return false;
  const overlap = (pa, sa, pb, sb) => !(pa + sa <= pb || pb + sb <= pa);
  if (storeLoc.kind !== otherLoc.kind) {
    const pair = new Set([storeLoc.kind, otherLoc.kind]);
    if (pair.has(MK.FIELD) && pair.has(MK.GLOBAL)) return true;
    if (pair.has(MK.FIELD) && pair.has(MK.STACK)) {
      const field = storeLoc.kind === MK.FIELD ? storeLoc : otherLoc;
      const stack = storeLoc.kind === MK.STACK ? storeLoc : otherLoc;
      const proof = stackPointerProvenanceOf(field.base);
      if (proof && proof.must === true && proof.root === 'sp' && proof.offset != null && field.disp != null && stack.disp != null) {
        if (stack.baseReg !== 'sp' || stack.frameEpoch !== 0) return true;
        const fieldStart = BigInt(proof.offset) + BigInt(field.disp);
        return overlap(fieldStart, BigInt(field.size || 8), BigInt(stack.disp), BigInt(stack.size || 8));
      }
      return true;
    }
    return false;
  }
  const overlapSameKind = overlap;
  const sa=BigInt(storeLoc.size || 8), sb=BigInt(otherLoc.size || 8);
  if (storeLoc.kind === MK.GLOBAL) {
    if (storeLoc.address == null || otherLoc.address == null) return false;
    return overlapSameKind(storeLoc.address,sa,otherLoc.address,sb);
  }
  if (storeLoc.kind === MK.STACK) {
    if (storeLoc.disp == null || otherLoc.disp == null) return false;
    if (storeLoc.baseReg === otherLoc.baseReg && storeLoc.frameEpoch === otherLoc.frameEpoch) {
      return overlapSameKind(storeLoc.disp,sa,otherLoc.disp,sb);
    }
    const pa = stackPointerProvenanceOf(storeLoc.base);
    const pb = stackPointerProvenanceOf(otherLoc.base);
    if (pa?.must === true && pb?.must === true && pa.root != null && pa.root === pb.root && pa.offset != null && pb.offset != null) {
      return overlap(BigInt(pa.offset) + BigInt(storeLoc.disp),sa, BigInt(pb.offset) + BigInt(otherLoc.disp),sb);
    }
    return true;
  }
  if (storeLoc.kind === MK.FIELD) {
    const storeRoot = storeLoc.aliasRoot || (storeLoc.base ? 'value:' + storeLoc.base.id : null);
    const otherRoot = otherLoc.aliasRoot || (otherLoc.base ? 'value:' + otherLoc.base.id : null);
    if (storeRoot && otherRoot && storeRoot === otherRoot) {
      if (storeLoc.disp == null || otherLoc.disp == null) return true;
      return overlapSameKind(storeLoc.disp,sa,otherLoc.disp,sb);
    }
    // Different symbolic pointer roots are *not* proof of distinct objects.
    // Conservatively clobber the other field range so stale stores cannot become
    // semantic truth. A future noalias/distinct-object proof may refine this.
    return true;
  }
  return false;
}

export function stackPointerProvenanceOf(value, memo = new Map(), active = new Set(), depth = 0) {
  if (!value) return null;
  if (memo.has(value.id)) return memo.get(value.id);
  if (depth >= MAX_PROVENANCE_DEPTH || active.has(value.id)) return null;
  active.add(value.id);
  let out = null;
  const reg = String(value.reg || '');
  const def = value.def;
  const dstBits = Number(value.bits) || Number(def?.dstBits) || 64;
  if (value.kind === VK.ARG && reg === 'sp') {
    out = { root: 'sp', offset: 0n, must: true, via: 'root' };
  } else if (value.kind === VK.ARG && reg === 'x29') {
    out = { root: 'x29', offset: 0n, must: false, via: 'fp-root' };
  } else if (def?.op === OP.MOV && dstBits >= 64 && def.args?.[0]?.value && def.args[0].shift == null && def.args[0].extend == null) {
    const p = stackPointerProvenanceOf(def.args[0].value, memo, active, depth + 1);
    if (p) out = { ...p, via: 'mov' };
  } else if (def?.op === OP.PHI && def.args?.length) {
    const incoming = def.args.map((a) => stackPointerProvenanceOf(a?.value, memo, active, depth + 1));
    const stackIncoming = incoming.filter(Boolean);
    if (stackIncoming.length) {
      const first = stackIncoming[0].offset;
      const firstRoot = stackIncoming[0].root;
      const sameRoot = firstRoot != null && stackIncoming.every((p) => p.root === firstRoot);
      out = {
        root: sameRoot ? firstRoot : null,
        offset: sameRoot && stackIncoming.every((p) => p.offset === first) ? first : null,
        must: sameRoot && stackIncoming.length === incoming.length && stackIncoming.every((p) => p.must !== false),
        via: 'phi',
      };
    }
  } else if (def?.op === OP.BIN && (def.sub === 'add' || def.sub === 'sub') && dstBits >= 64 && def.args?.length >= 2) {
    const left = def.args[0], right = def.args[1];
    const lc = pointerShiftedConst(left), rc = pointerShiftedConst(right);
    if (rc != null && left?.value && left.shift == null && left.extend == null) {
      const p = stackPointerProvenanceOf(left.value, memo, active, depth + 1);
      if (p) out = { ...p, offset: p.offset == null ? null : p.offset + (def.sub === 'sub' ? -rc : rc), via: def.sub };
    } else if (def.sub === 'add' && lc != null && right?.value && right.shift == null && right.extend == null) {
      const p = stackPointerProvenanceOf(right.value, memo, active, depth + 1);
      if (p) out = { ...p, offset: p.offset == null ? null : p.offset + lc, via: 'add' };
    }
  }
  active.delete(value.id);
  memo.set(value.id, out);
  return out;
}

function buildMemorySSA(ir, df, idom, children) {
  const pointerMemo = new WeakMap();
  const locs = new Map();
  const defSites = new Map();      // key → Set(block)
  const clobberInsts = [];

  const register = (loc) => {
    if (!locs.has(loc.key)) locs.set(loc.key, loc);
    return locs.get(loc.key);
  };

  for (const inst of ir.instructions) {
    if (inst.op === OP.LOAD || inst.op === OP.STORE) {
      const loc = locationOf(inst, pointerMemo);
      if (!loc) continue;
      inst.loc = register(loc);
    } else if (inst.op === OP.CALL || inst.op === OP.UNKNOWN) {
      clobberInsts.push(inst);
    }
  }
  // Every store defines its exact range and clobbers every registered range it
  // may overlap. This is what makes byte/halfword stores kill wider reaching
  // loads without pretending the partial store supplied the entire value (#359).
  for (const inst of ir.instructions) {
    if (inst.op !== OP.STORE || !inst.loc) continue;
    for (const [key, loc] of locs) {
      if (!storeOverlapsRange(inst.loc, loc)) continue;
      let defs = defSites.get(key);
      if (!defs) { defs = new Set(); defSites.set(key, defs); }
      defs.add(inst.block);
    }
  }

  ir.locations = locs;

  const stackPointerMemo = new Map();
  let stackEscaped = false;
  for (const inst of ir.instructions) {
    if (inst.op !== OP.CALL && inst.op !== OP.STORE && inst.op !== OP.UNKNOWN) continue;
    if (inst.stackArgsMayContainPointers ||
        (inst.args || []).some((a) => stackPointerProvenanceOf(a?.value, stackPointerMemo))) {
      stackEscaped = true;
      break;
    }
  }

  for (const inst of clobberInsts) {
    for (const [key, loc] of locs) {
      if (loc.kind === MK.STACK && !stackEscaped) continue;
      let s = defSites.get(key);
      if (!s) { s = new Set(); defSites.set(key, s); }
      s.add(inst.block);
      if (!inst.memKills) inst.memKills = [];
      inst.memKills.push(loc);
    }
  }

  // 場所ごとに φ を置いて版を振る
  const phiFor = new Map();        // block → Map(key → phi)
  for (const [key, blocks] of defSites) {
    const worklist = Array.from(blocks);
    const placed = new Set();
    let guard = 0;
    while (worklist.length && guard++ < ir.blocks.length * 8 + 32) {
      const b = worklist.pop();
      for (const y of df[b] || []) {
        if (placed.has(y)) continue;
        placed.add(y);
        let m = phiFor.get(y);
        if (!m) { m = new Map(); phiFor.set(y, m); }
        if (!m.has(key)) m.set(key, { key, block: y, incoming: [] });
        if (!blocks.has(y)) worklist.push(y);
      }
    }
  }

  const stacks = new Map();
  for (const key of locs.keys()) stacks.set(key, [{ kind: 'entry', key }]);
  const top = (key) => {
    const st = stacks.get(key);
    return st && st.length ? st[st.length - 1] : { kind: 'entry', key };
  };

  const ENTER = 0, LEAVE = 1;
  const stack = [{ kind: ENTER, block: ir.entry }];
  const marks = new Map();
  while (stack.length) {
    const job = stack.pop();
    if (job.kind === LEAVE) {
      for (const key of marks.get(job.block) || []) {
        const st = stacks.get(key);
        if (st && st.length > 1) st.pop();
      }
      marks.delete(job.block);
      continue;
    }
    const bi = job.block;
    const mark = [];
    marks.set(bi, mark);

    const phis = phiFor.get(bi);
    if (phis) {
      for (const [key, phi] of phis) {
        const node = { kind: 'phi', key, block: bi, incoming: phi.incoming };
        ir.blocks[bi].memPhis.push(node);
        stacks.get(key).push(node);
        mark.push(key);
        phi.node = node;
      }
    }

    for (const inst of ir.blocks[bi].insts) {
      if (inst.op === OP.LOAD && inst.loc) {
        inst.memUse = top(inst.loc.key);
        // 「その場所を最後に書いたのは誰か」— これが store → load の辺
        if (inst.memUse && inst.memUse.kind === 'store') inst.reachingStore = inst.memUse.inst;
      } else if (inst.op === OP.STORE && inst.loc) {
        for (const [key, loc] of locs) {
          if (!storeOverlapsRange(inst.loc, loc)) continue;
          const exact = inst.loc.kind !== MK.UNKNOWN && key === inst.loc.key;
          const node = exact
            ? { kind: 'store', key, inst, block: bi, prev: top(key) }
            : { kind: 'clobber', key, inst, block: bi, reason: 'overlap-store', unknownAlias: inst.loc.kind === MK.UNKNOWN };
          if (exact) inst.memDef = node;
          stacks.get(key).push(node);
          mark.push(key);
        }
      } else if (inst.memKills) {
        for (const loc of inst.memKills) {
          const node = { kind: 'clobber', key: loc.key, inst, block: bi };
          stacks.get(loc.key).push(node);
          mark.push(loc.key);
        }
      }
    }

    for (const s of ir.blocks[bi].succ) {
      const sphis = phiFor.get(s);
      if (!sphis) continue;
      for (const [key, phi] of sphis) {
        phi.incoming.push({ from: bi, node: top(key) });
      }
    }

    stack.push({ kind: LEAVE, block: bi });
    const kids = children[bi] || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ kind: ENTER, block: kids[i] });
  }
  void idom;
}

/* ── 定数の伝播と範囲 ────────────────────────────────────────── */

function applyShift(v, shift, bits) {
  if (v == null || !shift) return v;
  const n = BigInt(shift.amount || 0);
  switch (shift.op) {
    case 'lsl': return mask(v << n, bits);
    case 'lsr': return mask(mask(v, bits) >> n, bits);
    case 'asr': return mask(signedOf(mask(v, bits), bits) >> n, bits);
    case 'uxtb': return mask((v & 0xffn) << n, bits);
    case 'uxth': return mask((v & 0xffffn) << n, bits);
    case 'uxtw': return mask((v & 0xffffffffn) << n, bits);
    case 'sxtb': return mask((BigInt.asIntN(8, v)) << n, bits);
    case 'sxth': return mask((BigInt.asIntN(16, v)) << n, bits);
    case 'sxtw': return mask((BigInt.asIntN(32, v)) << n, bits);
    default: return null;
  }
}

function argConst(a, bits) {
  if (!a || !a.value) return null;
  let v = a.value.const;
  if (v == null) return null;
  if (a.shift) v = applyShift(v, a.shift, bits || 64);
  return v;
}

function foldBin(sub, a, b, bits) {
  if (a == null || b == null) return null;
  const sa = signedOf(mask(a, bits), bits);
  const sb = signedOf(mask(b, bits), bits);
  switch (sub) {
    case 'add': return mask(a + b, bits);
    case 'sub': return mask(a - b, bits);
    case 'mul': return mask(a * b, bits);
    case 'sdiv': return sb === 0n ? 0n : mask(sa / sb, bits);
    case 'udiv': return mask(b, bits) === 0n ? 0n : mask(mask(a, bits) / mask(b, bits), bits);
    case 'and': return mask(a & b, bits);
    case 'or': return mask(a | b, bits);
    case 'xor': return mask(a ^ b, bits);
    case 'bic': return mask(a & ~b, bits);
    case 'orn': return mask(a | ~b, bits);
    case 'eon': return mask(~(a ^ b), bits);
    case 'shl': { const sh = mask(b, bits) & BigInt(bits === 32 ? 31 : 63); return mask(a << sh, bits); }
    case 'lshr': { const sh = mask(b, bits) & BigInt(bits === 32 ? 31 : 63); return mask(mask(a, bits) >> sh, bits); }
    case 'ashr': { const sh = mask(b, bits) & BigInt(bits === 32 ? 31 : 63); return mask(sa >> sh, bits); }
    case 'smull': return mask(BigInt.asIntN(32, a) * BigInt.asIntN(32, b), 64);
    case 'umull': return mask((a & 0xffffffffn) * (b & 0xffffffffn), 64);
    default: return null;
  }
}

function foldUn(sub, a, bits) {
  if (a == null) return null;
  switch (sub) {
    case 'neg': return mask(-a, bits);
    case 'not': return mask(~a, bits);
    case 'sxt8': return mask(BigInt.asIntN(8, a), bits);
    case 'sxt16': return mask(BigInt.asIntN(16, a), bits);
    case 'sxt32': return mask(BigInt.asIntN(32, a), bits);
    case 'uxt8': return mask(a & 0xffn, bits);
    case 'uxt16': return mask(a & 0xffffn, bits);
    case 'uxt32': return mask(a & 0xffffffffn, bits);
    case 'fmov': return a;
    default: return null;
  }
}

/**
 * SSA 全体に定数を流す。ワークリスト方式。
 * load は「届いている store が定数を書いていた」ときだけ値を受け取る。
 */
function propagateValues(ir) {
  /*
   * ワークリストは先頭から読むが、shift() は使わない。
   * 配列の shift() は 1 回ごとに全体をずらすので、1 万命令の関数で
   * 2 乗の時間になる（実測で 1 関数に 1 秒かかっていた）。
   * 読み取り位置を進めるだけにして、伸びきったら前を捨てる。
   */
  const queue = ir.instructions.slice();
  let head = 0;
  let guard = ir.instructions.length * 6 + 64;

  const setConst = (value, c) => {
    if (!value || c == null) return false;
    const v = mask(c, value.bits || 64);
    if (value.const != null && value.const === v) return false;
    value.const = v;
    value.kind = value.kind === VK.PHI ? VK.PHI : value.kind;
    for (const u of value.uses) queue.push(u);
    return true;
  };

  while (head < queue.length && guard-- > 0) {
    const inst = queue[head++];
    if (head > 4096 && head * 2 > queue.length) { queue.splice(0, head); head = 0; }
    if (!inst || !inst.dst) continue;
    const bits = inst.dst.bits || 64;
    switch (inst.op) {
      case OP.CONST: setConst(inst.dst, inst.extra ? inst.extra.value : null); break;
      case OP.ADDR: setConst(inst.dst, inst.extra ? inst.extra.value : null); break;
      case OP.MOV: setConst(inst.dst, argConst(inst.args[0], bits)); break;
      case OP.BIN: {
        const a = argConst(inst.args[0], bits);
        const b = inst.args.length > 1 ? argConst(inst.args[1], bits) : 0n;
        const folded = foldBin(inst.sub, a, b, bits);
        if (folded != null) setConst(inst.dst, inst.extra && inst.extra.negate ? mask(-folded, bits) : folded);
        break;
      }
      case OP.BFI: {
        const prior = argConst(inst.args[0], bits), src = argConst(inst.args[1], bits);
        if (prior != null && src != null) {
          const lsb = Math.max(0, Math.min(bits - 1, Number(inst.extra?.lsb || 0)));
          const width = Math.max(1, Math.min(bits - lsb, Number(inst.extra?.width || 16)));
          const lowMask = (1n << BigInt(width)) - 1n;
          if (inst.extra?.bitfieldKind === 'bfxil') {
            const field = (mask(src, bits) >> BigInt(lsb)) & lowMask;
            setConst(inst.dst, mask((mask(prior, bits) & ~lowMask) | field, bits));
          } else {
            const fieldMask = lowMask << BigInt(lsb);
            const field = (mask(src, bits) & lowMask) << BigInt(lsb);
            setConst(inst.dst, mask((mask(prior, bits) & ~fieldMask) | field, bits));
          }
        }
        break;
      }
      case OP.UN: setConst(inst.dst, foldUn(inst.sub, argConst(inst.args[0], bits), bits)); break;
      case OP.MAC: {
        const addend = argConst(inst.args[0], bits);
        let a = argConst(inst.args[1], bits);
        let b = argConst(inst.args[2], bits);
        if (addend != null && a != null && b != null) {
          if (inst.extra?.widen === 'signed') { a = BigInt.asIntN(32, a); b = BigInt.asIntN(32, b); }
          else if (inst.extra?.widen === 'unsigned') { a = BigInt.asUintN(32, a); b = BigInt.asUintN(32, b); }
          setConst(inst.dst, mask(inst.sub === 'msub' ? addend - a * b : addend + a * b, bits));
        }
        break;
      }
      case OP.LOAD: {
        const store = inst.reachingStore;
        if (store && store.args[0] && store.args[0].value && store.args[0].value.const != null) {
          const loadBits = Math.max(1, Math.min(64, Number(inst.extra?.size || 8) * 8));
          if (!inst.extra || !inst.extra.signed) setConst(inst.dst, mask(store.args[0].value.const, Math.min(bits, loadBits)));
          else setConst(inst.dst, mask(signedOf(mask(store.args[0].value.const, loadBits), loadBits), bits));
        }
        break;
      }
      case OP.PHI: {
        let c = null, same = true;
        for (const a of inst.args) {
          const v = a.value ? a.value.const : null;
          if (v == null) { same = false; break; }
          if (c == null) c = v; else if (c !== v) { same = false; break; }
        }
        if (same && c != null && inst.args.length) setConst(inst.dst, c);
        break;
      }
      case OP.SEL: {
        const a = argConst(inst.args[0], bits);
        const b = argConst(inst.args[1], bits);
        if (a != null && b != null && a === b && inst.sub === 'sel') setConst(inst.dst, a);
        break;
      }
      default: break;
    }
  }

  // ベースが定数になった load / store は、場所を global として読み直す
  for (const inst of ir.instructions) {
    if (!inst.addr || !inst.addr.base) continue;
    if (inst.addr.base.const == null || inst.addr.disp == null) continue;
    inst.globalAddress = canonicalGlobalAddress(inst.addr.base.const, inst.addr.disp);
  }
}

/* ── 符号と null の伝播 ─────────────────────────────────────── */

function inferSignedness(ir) {
  for (const inst of ir.instructions) {
    if (!inst.dst) continue;
    if (inst.op === OP.LOAD) {
      // Plain LDR has no signedness evidence. Only sign-extending load opcodes
      // may positively mark the SSA value signed; absence of that flag is unknown.
      if (inst.extra && inst.extra.signed === true) inst.dst.signed = true;
    }
    else if (inst.op === OP.BIN) {
      if (inst.sub === 'sdiv' || inst.sub === 'ashr' || inst.sub === 'smull' || inst.sub === 'smulh') inst.dst.signed = true;
      else if (inst.sub === 'udiv' || inst.sub === 'lshr' || inst.sub === 'umull' || inst.sub === 'umulh') inst.dst.signed = false;
    } else if (inst.op === OP.UN) {
      if (/^sxt/.test(inst.sub || '')) inst.dst.signed = true;
      else if (/^uxt/.test(inst.sub || '')) inst.dst.signed = false;
    } else if (inst.op === OP.BFX) inst.dst.signed = !!(inst.extra && inst.extra.signed);
  }
  // 比較の条件コードからも符号が分かる
  for (const inst of ir.instructions) {
    if (inst.op !== OP.CBR || inst.extra.kind !== 'cond') continue;
    const info = COND[inst.cond];
    if (!info || info.signed == null) continue;
    const flagsValue = inst.args[0] && inst.args[0].value;
    const cmp = flagsValue && flagsValue.def;
    if (!cmp || cmp.op !== OP.CMP) continue;
    for (const a of cmp.args) {
      if (a.value && a.value.signed == null && a.value.kind !== VK.CONST) a.value.signed = info.signed;
    }
  }
  // cbz / cbnz は「null かもしれない値」を教えてくれる
  for (const inst of ir.instructions) {
    if (inst.op !== OP.CBR) continue;
    if (inst.extra.kind !== 'cbz' && inst.extra.kind !== 'cbnz') continue;
    const v = inst.args[0] && inst.args[0].value;
    if (v) v.nullable = true;
  }
}

/* ── スタック変数の復元 ─────────────────────────────────────── */

/**
 * sp / fp からの固定オフセットに、番号付きの名前を与える。
 * ここで名前を作るが、これは人に見せる名前ではなく識別子（var_18 など）。
 */
function recoverStackVariables(ir) {
  const slots = new Map();
  for (const [key, loc] of ir.locations) {
    if (loc.kind !== MK.STACK) continue;
    slots.set(key, {
      key, baseReg: loc.baseReg || 'stack', frameEpoch: loc.frameEpoch ?? -1, disp: loc.disp, size: loc.size || 8,
      reads: 0, writes: 0, name: null, escapes: false,
    });
  }
  for (const inst of ir.instructions) {
    if (!inst.loc) continue;
    const slot = slots.get(inst.loc.key);
    if (!slot) continue;
    if (inst.op === OP.LOAD) slot.reads++;
    else if (inst.op === OP.STORE) slot.writes++;
  }
  const ordered = Array.from(slots.values()).sort((a, b) => {
    const da = a.disp == null ? 0n : a.disp;
    const db = b.disp == null ? 0n : b.disp;
    return da < db ? -1 : da > db ? 1 : 0;
  });
  // Keep the long-standing compact name when it is unambiguous. Identity is
  // still the full base+epoch+signed-displacement key; only collisions need the
  // disambiguating display suffix. This preserves existing UI/API names without
  // reintroducing the +/- displacement collision fixed by #137.
  const displayGroups = new Map();
  for (const s of ordered) {
    const disp = s.disp == null ? 0n : s.disp;
    const d = disp < 0n ? -disp : disp;
    const legacy = `var_${d.toString(16)}`;
    if (!displayGroups.has(legacy)) displayGroups.set(legacy, []);
    displayGroups.get(legacy).push(s);
  }
  for (const [legacy, group] of displayGroups) {
    if (group.length === 1) { group[0].name = legacy; continue; }
    for (const s of group) {
      const disp = s.disp == null ? 0n : s.disp;
      const d = disp < 0n ? -disp : disp;
      const sign = disp < 0n ? 'm' : 'p';
      const base = String(s.baseReg || 'stack').replace(/[^A-Za-z0-9_]/g, '_');
      s.name = `var_${base}_e${s.frameEpoch}_${sign}${d.toString(16)}`;
    }
  }
  ir.stackSlots = ordered;
  for (const inst of ir.instructions) {
    if (inst.loc && slots.has(inst.loc.key)) inst.slot = slots.get(inst.loc.key);
  }
}

/* ── 使う側のための入口 ─────────────────────────────────────── */

/*
 * 同じ関数の IR を、画面のあちこちが何度も組み直さないようにする。
 * モデルは解析ごとに作り直されるので、WeakMap で持てば勝手に消える。
 */
const irCache = new WeakMap();
const irCacheIds = new WeakMap();
let nextIrCacheId = 1;
function irIdentity(value) {
  if (value == null) return '-';
  if ((typeof value !== 'object' && typeof value !== 'function')) return `${typeof value}:${String(value)}`;
  if (!irCacheIds.has(value)) irCacheIds.set(value, nextIrCacheId++);
  return `@${irCacheIds.get(value)}`;
}
function prototypeParameterSignature(param) {
  if (!param) return '-';
  return JSON.stringify([
    param.type ?? '', param.name ?? '', param.abiClass ?? '', param.class ?? '', param.kind ?? '',
    param.pointer ?? '', param.isPointer ?? '', param.hfa ?? '', param.hva ?? '',
    param.aggregate ?? '', param.alignment ?? '',
    param.members ?? '', param.elements ?? '', param.count ?? '',
    param.bits ?? '', param.sizeBits ?? '',
    param.mayContainPointers ?? '', param.containsPointers ?? '',
  ]);
}
function prototypeSignature(proto) {
  if (!proto) return '-';
  const args = callParameterList(proto) || [];
  return [
    irIdentity(proto),
    proto.returnType ?? '', proto.ret ?? '', proto.result ?? '', proto.resultType ?? '',
    proto.returnClass ?? '', proto.abiClass ?? '', proto.resultClass ?? '',
    proto.returnsValue ?? '', proto.void ?? '', proto.indirectResult ?? '',
    JSON.stringify(proto.aggregate ?? ''),
    proto.returnBits ?? '', proto.bits ?? '', proto.variadic ?? '', proto.varargs ?? '',
    ...args.map(prototypeParameterSignature),
  ].join('|');
}
function irConfigurationKey(opts) {
  if (!opts) return 'default';
  return [
    prototypeSignature(opts.functionPrototype || opts.prototype),
    opts.returnType || '', opts.returnClass || '', opts.returnsValue ?? '', opts.returnBits || '',
    irIdentity(opts.callPrototypeFor), irIdentity(opts.cfg), irIdentity(opts.rowOfAddress),
    opts.prototypeRevision ?? '', opts.evidenceGeneration ?? '', opts.analysisGeneration ?? '', opts.cacheRevision ?? '',
  ].join('~');
}

/**
 * モデルから IR を得る（作れなければ null）。落ちない。
 * semantic-affecting opts are part of cache identity; failed builds are not sticky.
 */
export function irFor(model, opts) {
  if (!model || !model.instructions || !model.instructions.length) return null;
  let entries = irCache.get(model);
  if (!entries) { entries = new Map(); irCache.set(model, entries); }
  // Cache identity generation must not break the never-throw contract:
  // unserializable prototype metadata (BigInt, cycles) simply bypasses the
  // cache instead of leaking a TypeError.
  let key = null;
  try { key = irConfigurationKey(opts); } catch { key = null; }
  if (key != null && entries.has(key)) return entries.get(key);
  let ir = null;
  try { ir = buildIR(model, opts); } catch { ir = null; }
  if (ir != null && key != null) {
    if (entries.size >= 64) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
    entries.set(key, ir);
  }
  return ir;
}

/* ── 使う側のための問い合わせ ───────────────────────────────── */

/** その値を作った命令をたどって、根っこ（引数・定数・load）まで戻る。 */
export function definitionChain(value, limit = 32) {
  const out = [];
  const seen = new Set();
  let cur = value;
  while (cur && out.length < limit && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    const def = cur.def;
    if (!def) break;
    if (def.op === OP.MOV && def.args[0]) { cur = def.args[0].value; continue; }
    break;
  }
  return out;
}

/** 「この場所を書いている命令」を全部返す。Memory SSA の版から拾う。 */
export function writersOf(ir, locKey) {
  const out = [];
  for (const inst of ir.instructions) {
    if (inst.op === OP.STORE && inst.loc && inst.loc.key === locKey) out.push(inst);
  }
  return out;
}

/** 「この場所を読んでいる命令」。 */
export function readersOf(ir, locKey) {
  const out = [];
  for (const inst of ir.instructions) {
    if (inst.op === OP.LOAD && inst.loc && inst.loc.key === locKey) out.push(inst);
  }
  return out;
}

/**
 * 「読んで、計算して、同じ場所へ書き戻す」を見つける。
 * これは `self->coins += n` の形そのもので、role.js / pinpoint.js の要になる。
 *
 * @returns [{ load, store, chain, location, kind }]
 */
export function readModifyWrite(ir) {
  const out = [];
  for (const store of ir.instructions) {
    if (store.op !== OP.STORE || !store.loc) continue;
    const written = store.args[0] && store.args[0].value;
    if (!written) continue;
    const chain = [];
    const seen = new Set();
    const stack = [written];
    let load = null;
    while (stack.length && chain.length < 24) {
      const v = stack.pop();
      if (!v || seen.has(v.id)) continue;
      seen.add(v.id);
      const def = v.def;
      if (!def) continue;
      chain.push(def);
      if (def.op === OP.LOAD && def.loc && !mayAliasStrict(def.loc, store.loc)) continue;
      if (def.op === OP.LOAD && def.loc && def.loc.key === store.loc.key) { load = def; continue; }
      for (const a of def.args) if (a.value) stack.push(a.value);
    }
    if (!load) continue;
    if (store.memDef && load.memUse !== store.memDef.prev) continue;
    out.push({
      load, store, location: store.loc,
      chain: chain.filter((c) => c !== load && c.op !== OP.STORE),
      kind: classifyUpdate(chain),
    });
  }
  return out;
}

function mayAliasStrict(a, b) { return a.key === b.key; }

function classifyUpdate(chain) {
  const ops = chain.map((c) => (c.op === OP.BIN ? c.sub : c.op));
  if (ops.includes('add')) return 'add';
  if (ops.includes('sub')) return 'sub';
  if (ops.includes('mul')) return 'mul';
  if (ops.includes('sdiv') || ops.includes('udiv')) return 'div';
  if (ops.includes(OP.SEL)) return 'clamp';
  if (ops.length === 0) return 'copy';
  return 'other';
}

/* ── 表示（テストと目視のため） ─────────────────────────────── */

function valueName(v) {
  if (!v) return '?';
  if (v.const != null) return '0x' + v.const.toString(16);
  if (v.kind === VK.ARG) return v.reg;
  if (v.kind === VK.UNDEF) return '⊥';
  return '%' + (v.reg || 'v') + '.' + v.version;
}

export function irText(ir, opts) {
  const o = opts || {};
  const lines = [];
  for (const b of ir.blocks) {
    lines.push('b' + b.index + ':' + (b.pred.length ? '  ; preds ' + b.pred.map((p) => 'b' + p).join(',') : ''));
    for (const phi of b.phis) {
      lines.push('  ' + valueName(phi.dst) + ' = phi ' +
        phi.incoming.map((i) => 'b' + i.from + ':' + valueName(i.value)).join(', '));
    }
    for (const inst of b.insts) {
      lines.push('  ' + instText(inst));
    }
  }
  if (o.slots && ir.stackSlots && ir.stackSlots.length) {
    lines.push('; stack: ' + ir.stackSlots.map((s) => s.name + '(' + s.reads + 'r/' + s.writes + 'w)').join(' '));
  }
  return lines.join('\n');
}

export function instText(inst) {
  const a = (i) => {
    const arg = inst.args[i];
    if (!arg) return '?';
    const base = valueName(arg.value);
    return arg.shift ? base + ' ' + arg.shift.op + ' ' + (arg.shift.amount || 0) : base;
  };
  const dst = inst.dst ? valueName(inst.dst) + ' = ' : '';
  switch (inst.op) {
    case OP.CONST: return dst + '0x' + (inst.extra.value == null ? '?' : inst.extra.value.toString(16));
    case OP.ADDR: return dst + 'addr 0x' + (inst.extra.value == null ? '?' : inst.extra.value.toString(16));
    case OP.MOV: return dst + a(0);
    case OP.BIN: return dst + a(0) + ' ' + inst.sub + ' ' + a(1);
    case OP.UN: return dst + inst.sub + '(' + a(0) + ')';
    case OP.MAC: return dst + a(0) + (inst.sub === 'msub' ? ' - ' : ' + ') + a(1) + '*' + a(2);
    case OP.CMP: return dst + 'cmp.' + inst.sub + ' ' + a(0) + ', ' + a(1);
    case OP.SEL: return dst + 'sel.' + inst.cond + ' ' + a(0) + ', ' + a(1);
    case OP.LOAD: return dst + 'load ' + (inst.loc ? inst.loc.key : '?') +
      (inst.reachingStore ? ' <- store@' + inst.reachingStore.row : '');
    case OP.STORE: return 'store ' + (inst.loc ? inst.loc.key : '?') + ' <- ' + a(0);
    case OP.CALL: return dst + 'call ' + (inst.extra.target != null ? '0x' + inst.extra.target.toString(16) : 'indirect');
    case OP.CBR: return 'cbr.' + (inst.cond || inst.extra.kind) + ' ' + (inst.args.length ? a(0) : '') +
      (inst.extra.target != null ? ' -> 0x' + inst.extra.target.toString(16) : '');
    case OP.BR: return 'br' + (inst.extra.target != null ? ' 0x' + inst.extra.target.toString(16) : ' indirect');
    case OP.RET: return 'ret';
    case OP.PHI: return dst + 'phi';
    case OP.UNKNOWN: return dst + 'unknown(' + (inst.extra.mnemonic || '') + ')';
    default: return inst.op;
  }
}

export { valueName };
