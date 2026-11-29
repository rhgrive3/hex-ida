/**
 * IDA-style view: stack slots of the emulated frame become local variables.
 *
 * The faithful output keeps the machine stack as memory:
 *
 *     uint8_t __hex_stack_frame[4096] = {0};
 *     uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
 *     sp = sp - 32;
 *     *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;
 *     x8 = *(uint32_t *)((uintptr_t)(sp) + 12);
 *
 * Hex-Rays shows such a slot as a local (`int v3; // [sp+Ch]`). This pass does
 * the same where it keeps the meaning: a slot that is read and written only at
 * one known offset and width, never overlaps another access and is never
 * reachable through an address that leaves the function, becomes a variable
 * that starts at 0 (the frame starts zeroed). A slot that only saves a
 * callee-saved register for the epilogue is a variable even next to an escaped
 * buffer: no C object reaches it.
 *
 * The frame pointer (`x29 = sp + 16;`) is followed as a second base. Anything
 * unexpected leaves the function unchanged.
 */

const LIT = String.raw`(0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})`;
const OFF_CHAIN = String.raw`(?:\s*([+-])\s*${LIT})+`;
const TYPE_WIDTH = new Map([
  ['uint64', 8], ['uint64_t', 8], ['int64_t', 8], ['int64', 8], ['uint32_t', 4], ['int32_t', 4], ['uint32', 4], ['int32', 4],
  ['uint16_t', 2], ['int16_t', 2], ['uint8_t', 1], ['int8_t', 1], ['uint128', 16], ['double', 8], ['float', 4],
]);
const FLOATS = new Set(['double', 'float']);
const CALLEE_SAVED_RE = /^(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5]))$/;
const num = (s) => Number(BigInt(s));
const countName = (code, v) => new RegExp(String.raw`(?<![A-Za-z0-9_])${v}(?![A-Za-z0-9_])`).test(code);
const hex = (n) => (n < 0 ? `m${(-n).toString(16).toUpperCase()}` : n.toString(16).toUpperCase());

class Bail extends Error {}
const bail = () => { throw new Bail(); };

/** Sum a chain of `± C` terms such as ` + 88 - 48`. */
function sumOffsetChain(chain) {
  if (!chain) return 0;
  let total = 0;
  const re = new RegExp(String.raw`([+-])\s*${LIT}`, 'g');
  let m;
  while ((m = re.exec(chain)) !== null) {
    const v = num(m[2]);
    total += m[1] === '-' ? -v : v;
  }
  return total;
}

/** `*(T *)((uintptr_t)(B) + C ...)`, `*(T *)((uintptr_t)(B) - C ...)` and `*(T *)(uintptr_t)B`. */
function derefRe(base) {
  return new RegExp(
    String.raw`(&\s*)?\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*(?:\(\s*\(uintptr_t\)\s*\(\s*${base}\s*\)\s*((?:\s*[+-]\s*${LIT})+)\s*\)|\(uintptr_t\)\s*${base}\b(?!\s*[-+*/%&|^<>[(.]))`,
    'g',
  );
}

const CHK_FAIL_CALL_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*|return\s+(?:\([^;()]*\)\s*)?))?__stack_chk_fail\s*\([^;]*\);$/;
const SPILL_BEFORE_CHK_RE = /^\*\([^=]*\)\s*=\s*x(?:19|2\d)\s*;$/;
const AFTER_CHK_DEAD_RE = /^(?:\(void\)\s*\([^;]*\);|return(?:\s+[^;]*)?;|goto\s+[A-Za-z_][A-Za-z0-9_]*;)$/;
const CANARY_LOAD_RE = new RegExp(
  String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\*\(uint64 \*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*\+\s*${LIT}\)|\(uintptr_t\)(sp|x29));$`,
);
const CANARY_STORE_RE = new RegExp(
  String.raw`^\*\(uint64 \*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*\+\s*${LIT}\)|\(uintptr_t\)(sp|x29))\s*=\s*([A-Za-z_][A-Za-z0-9_]*);$`,
);

/** True if `reg` is read before being overwritten anywhere in `live[from..]`. */
function isRegLiveAfter(live, from, reg, skip) {
  const useRe = new RegExp(String.raw`(?<![A-Za-z0-9_])${reg}(?![A-Za-z0-9_])`);
  const defRe = new RegExp(String.raw`^${reg}\s*=\s*(.*);$`);
  for (let k = from; k < live.length; k++) {
    const r = live[k];
    if (skip.has(r)) continue;
    if (!useRe.test(r.code)) continue;
    const dm = defRe.exec(r.code);
    if (dm && !useRe.test(dm[1])) return false;
    return true;
  }
  return false;
}

/**
 * Walk backwards from a stack-protector branch at `branchIdx` to collect the
 * canary load (and optional compare/subtract/xor into the tested variable).
 */
function collectCanaryPrefix(live, branchIdx, candRegs, afterIdx, drop) {
  const baseIndent = live[branchIdx].indent;
  const targets = new Set(candRegs);
  const found = [];
  const slotKeys = [];
  for (let k = branchIdx - 1; k >= 0 && k >= branchIdx - 12; k--) {
    const r = live[k];
    if (drop.has(r)) continue;
    if (r.indent !== baseIndent) break;
    if (/^(?:if|else|while|for|do|switch|case|default|goto|return|break|continue)\b|[{}]|^[A-Za-z_]\w*:$/.test(r.code)) break;

    const lm = CANARY_LOAD_RE.exec(r.code);
    if (lm && targets.has(lm[1])) {
      const reg = lm[1];
      const base = lm[2] || lm[4];
      const off = lm[3] ? num(lm[3]) : 0;
      slotKeys.push(`${base}:${off}`);
      if (!isRegLiveAfter(live, afterIdx, reg, drop)) found.push(r);
      targets.delete(reg);
      if (!targets.size) break;
      continue;
    }

    // e.g. `x3 = x3 - x2;`, `x3 = x3 ^ x2;`, `x3 = (uint64)(x3 - x2);`
    const cm = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\([^()]*\)\s*)*\(?([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\)?;$/.exec(r.code);
    if (cm && targets.has(cm[1])) {
      const dst = cm[1];
      if (!isRegLiveAfter(live, afterIdx, dst, drop)) found.push(r);
      targets.delete(dst);
      targets.add(cm[2]);
      targets.add(cm[3]);
      continue;
    }
  }
  return { found, slotKeys };
}

/** Match a stack-protector guard slot reference `(sp|x29) + off` (normalising hex/dec). */
function slotRefMatches(code, base, off) {
  const re = new RegExp(
    String.raw`(?:\(\(uintptr_t\)\(${base}\)\s*\+\s*${LIT}\)|\(uintptr_t\)${base}\b(?!\s*[-+]))`,
    'g',
  );
  let m;
  while ((m = re.exec(code)) !== null) {
    const o = m[1] ? num(m[1]) : 0;
    if (o === off) return true;
  }
  return false;
}

/**
 * Stack-protector checks (`if (canary != guard) __stack_chk_fail();`) are left
 * out, as Hex-Rays does: they only fire when memory is already corrupted. The
 * canary slot's store and loads go with them; the guard reads become dead code.
 */
export function dropStackProtector(body) {
  const live = body.filter((r) => !r.blank && !r.removed);
  if (!live.some((r) => /\b__stack_chk_fail\s*\(/.test(r.code))) return null;
  const drop = new Set();
  const dedent = new Set();
  const slotKeys = new Set();

  const findBlockEnd = (startIdx) => {
    const h = live[startIdx];
    for (let k = startIdx + 1; k < live.length; k++) {
      if (live[k].indent < h.indent) return -1;
      if (live[k].indent === h.indent) return live[k].code === '}' ? k : -1;
    }
    return -1;
  };

  for (let i = 0; i < live.length; i++) {
    const h = live[i];
    if (drop.has(h)) continue;

    // Pattern A: `if (v != 0) { [spills] __stack_chk_fail(...); [return ...] }`
    //            or `if (v != g) { ... }` or `if ((v ^ g) != 0) { ... }`
    const neqBlock = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*!=\s*0)\s*\)\s*\{$/.exec(h.code);
    if (neqBlock) {
      const end = findBlockEnd(i);
      if (end > i) {
        const inner = live.slice(i + 1, end);
        const call = inner.findIndex((r) => CHK_FAIL_CALL_RE.test(r.code));
        if (
          call >= 0 &&
          inner.slice(0, call).every((r) => r.indent === h.indent + 1 && SPILL_BEFORE_CHK_RE.test(r.code)) &&
          inner.slice(call + 1).every((r) => r.indent === h.indent + 1 && AFTER_CHK_DEAD_RE.test(r.code))
        ) {
          for (let k = i; k <= end; k++) drop.add(live[k]);
          const cands = [neqBlock[1], neqBlock[2], neqBlock[3], neqBlock[4]].filter((v) => v && v !== '0');
          const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, end + 1, drop);
          for (const r of found) drop.add(r);
          for (const key of keys) slotKeys.add(key);
          continue;
        }
      }
    }

    // Pattern B: braceless `if (v != 0)` followed by single `__stack_chk_fail(...);`
    const neqSingle = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*!=\s*0)\s*\)$/.exec(h.code);
    if (neqSingle && i + 1 < live.length && live[i + 1].indent === h.indent + 1 && CHK_FAIL_CALL_RE.test(live[i + 1].code)) {
      drop.add(h);
      drop.add(live[i + 1]);
      const cands = [neqSingle[1], neqSingle[2], neqSingle[3], neqSingle[4]].filter((v) => v && v !== '0');
      const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 2, drop);
      for (const r of found) drop.add(r);
      for (const key of keys) slotKeys.add(key);
      continue;
    }

    // Pattern C: inverted `if (v == 0) { <normal epilogue> } [spills] __stack_chk_fail(...); [return ...]`
    const eqBlock = /^if\s*\(\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*==\s*(0|[A-Za-z_][A-Za-z0-9_]*)|\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-^]\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*==\s*0)\s*\)\s*\{$/.exec(h.code);
    if (eqBlock) {
      const end = findBlockEnd(i);
      if (end > i + 1) {
        // Check that after `}` at the same indent there is only [spills], __stack_chk_fail, [dead], then block end
        let k = end + 1;
        while (k < live.length && live[k].indent === h.indent && SPILL_BEFORE_CHK_RE.test(live[k].code)) k++;
        if (k < live.length && live[k].indent === h.indent && CHK_FAIL_CALL_RE.test(live[k].code)) {
          let failEnd = k;
          while (failEnd + 1 < live.length && live[failEnd + 1].indent === h.indent && AFTER_CHK_DEAD_RE.test(live[failEnd + 1].code)) {
            failEnd++;
          }
          const nextIdx = failEnd + 1;
          const atBlockEnd = nextIdx >= live.length || live[nextIdx].indent < h.indent || (live[nextIdx].indent === h.indent && live[nextIdx].code === '}');
          if (atBlockEnd) {
            drop.add(h);
            drop.add(live[end]);
            for (let m = i + 1; m < end; m++) dedent.add(live[m]);
            for (let m = end + 1; m <= failEnd; m++) drop.add(live[m]);
            const cands = [eqBlock[1], eqBlock[2], eqBlock[3], eqBlock[4]].filter((v) => v && v !== '0');
            const { found, slotKeys: keys } = collectCanaryPrefix(live, i, cands, i + 1, drop);
            for (const r of found) drop.add(r);
            for (const key of keys) slotKeys.add(key);
            continue;
          }
        }
      }
    }
  }

  if (!drop.size) return null;

  // The prologue store of the canary into its slot
  for (const key of slotKeys) {
    const [base, offStr] = key.split(':');
    const off = Number(offStr);
    const uses = live.filter((r) => !drop.has(r) && slotRefMatches(r.code, base, off));
    if (uses.length === 1 && uses[0].indent === live[0].indent) {
      const sm = CANARY_STORE_RE.exec(uses[0].code);
      if (sm && (sm[1] || sm[3]) === base && (sm[2] ? num(sm[2]) : 0) === off) {
        drop.add(uses[0]);
      }
    }
  }

  return body
    .filter((r) => !drop.has(r))
    .map((r) => (dedent.has(r) ? { ...r, indent: Math.max(0, r.indent - 1) } : r));
}

export function promoteStackSlots(body, bodyIndent) {
  try {
    return run(body, bodyIndent);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

/**
 * Compute per-record `sp` deltas for functions containing `goto`, labels, or
 * `switch`/`case`, ONLY when the frame size is provably constant across the
 * entire body (a single prologue before any control flow, or a single entry
 * `case 0u:` in a state machine that is never re-entered, and every `sp += C`
 * immediately precedes a `return`).
 */
function computeConstantFrameDeltas(recs, bodyIndent, endsWithReturn) {
  const spAdjRe = new RegExp(String.raw`^sp\s*=\s*sp\s*([+-])\s*${LIT};$`);
  const spMutRe = /\bsp\s*(?:[-+*/%&|^]?=(?!=)|\+\+|--)/;

  const isCtrlOrLabel = (code) => /^(?:if|else|while|for|do|switch|case|default|goto)\b|[{}]|^[A-Za-z_]\w*:$/.test(code);

  // Locate all `sp` adjustments and check for arbitrary `sp` mutations
  const subIndices = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    const adj = spAdjRe.exec(r.code);
    if (adj) {
      if (adj[1] === '-') subIndices.push({ i, c: num(adj[2]) });
      continue;
    }
    if (spMutRe.test(r.code.replace(derefRe('sp'), ' ')) && !/^sp\s*=\s*sp\s*[+-]/.test(r.code)) bail();
  }
  if (!subIndices.length) bail();

  // Check whether all `sp = sp - C` belong either to:
  // (Mode 1) top-level prologue before any control flow / label, or
  // (Mode 2) `case 0u:` entry block of a `__hex_state` switch that is never re-entered.
  const firstSub = subIndices[0].i;
  const lastSub = subIndices[subIndices.length - 1].i;
  let mode = null;

  const allTopLevel = subIndices.every(({ i }) => recs[i].indent === bodyIndent);
  const noCtrlBeforeLastSub = allTopLevel && recs.slice(0, lastSub).every((r) => !isCtrlOrLabel(r.code));
  if (noCtrlBeforeLastSub) {
    mode = 'top';
  } else {
    // Mode 2: state machine `switch (__hex_state)` with `case 0u:` entry
    const swIdx = recs.findIndex((r) => /^switch\s*\(\s*__hex_state\s*\)\s*\{$/.test(r.code));
    if (swIdx >= 0 && swIdx < firstSub) {
      const case0Idx = recs.findIndex((r, idx) => idx > swIdx && /^case\s+0u?:\s*(?:\/\*.*\*\/)?$/.test(r.code));
      if (case0Idx >= 0 && case0Idx < firstSub) {
        const nextCaseIdx = recs.findIndex((r, idx) => idx > case0Idx && /^(?:case\s+|default:)/.test(r.code));
        const endCase0 = nextCaseIdx > 0 ? nextCaseIdx : recs.length;
        const caseIndent = recs[case0Idx].indent + 1;
        const allInCase0 = subIndices.every(({ i }) => i > case0Idx && i < endCase0 && recs[i].indent === caseIndent);
        const noCtrlInCase0Prologue = allInCase0 && recs.slice(case0Idx + 1, lastSub).every((r) => !isCtrlOrLabel(r.code));
        const noReenter0 = !recs.some((r, idx) => idx > swIdx && /\b__hex_state\s*=\s*0u?\s*;/.test(r.code));
        if (noCtrlInCase0Prologue && noReenter0) mode = 'state0';
      }
    }
  }
  if (!mode) bail();

  const mainD = subIndices.reduce((s, x) => s + x.c, 0);

  // Verify every `sp = sp + C` immediately leads to a `return` (or end-of-function with no later `sp`)
  // and that no label sits inside an epilogue sequence.
  const delta = new Map();
  let curD = 0;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (i <= lastSub) {
      delta.set(r, curD);
      const adj = spAdjRe.exec(r.code);
      if (adj && adj[1] === '-') {
        curD += num(adj[2]);
        r._frameAdjust = true;
      }
      continue;
    }
    const adj = spAdjRe.exec(r.code);
    if (adj) {
      // Must be `+` since lastSub was the last `-`
      const c = num(adj[2]);
      const tailClean = r.indent === bodyIndent && recs.slice(i + 1).every((x) => !/\bsp\b/.test(x.code));
      if (!endsWithReturn(i) && !tailClean) bail();
      delta.set(r, curD);
      curD -= c;
      r._frameAdjust = true;
      continue;
    }
    delta.set(r, curD);
    if (/^return\b/.test(r.code)) {
      // After an epilogue return, the next sibling/case/label is back in the constant frame
      curD = mainD;
    }
  }
  return { delta, mainD };
}

/** Format a constant-offset dereference `*(T *)((uintptr_t)(base) ± off)`. */
function formatDeref(type, base, off) {
  if (off === 0) return `*(${type} *)(uintptr_t)${base}`;
  if (off > 0) return `*(${type} *)((uintptr_t)(${base}) + ${off})`;
  return `*(${type} *)((uintptr_t)(${base}) - ${-off})`;
}

/**
 * Resolve strictly local, non-escaping frame offset aliases within a single
 * basic block:
 *     x2 = sp + 32;
 *     *(uint64 *)(uintptr_t)x2 = x0;
 *     *(uint64 *)((uintptr_t)(x2) + 8) = x1;
 *     x2 = ...; // x2 overwritten without reading old value
 * Rewrites those dereferences directly onto `sp` (or `x29`) and removes the
 * alias definition, keeping semantics identical.
 */
function resolveLocalFrameAliases(recs, fps, isDecl, foldedRemoved) {
  const baseNames = ['sp', ...fps.keys()];
  const basePat = baseNames.join('|');
  const aliasDefRe = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(${basePat})(${OFF_CHAIN})?;$`);
  const blockBreakRe = /^(?:if|else|while|for|do|switch|case|default|goto|return|break|continue)\b|[{}]|^[A-Za-z_]\w*:$/;

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.removed || isDecl(r) || r._frameAdjust) continue;
    const m = aliasDefRe.exec(r.code);
    if (!m) continue;
    const [, reg, base, chain] = m;
    if (reg === 'sp' || fps.has(reg)) continue;
    const baseOff = sumOffsetChain(chain);
    const dre = derefRe(reg);
    const useRe = new RegExp(String.raw`(?<![A-Za-z0-9_])${reg}(?![A-Za-z0-9_])`);
    const defRe = new RegExp(String.raw`^${reg}\s*=(?!=)`);
    const baseMutRe = new RegExp(String.raw`^${base}\s*=(?!=)`);

    let ok = true;
    let killed = false;
    const edits = []; // { rec, newCode }
    for (let j = i + 1; j < recs.length; j++) {
      const x = recs[j];
      if (x.removed) continue;
      if (x.indent !== r.indent || x._frameAdjust || blockBreakRe.test(x.code) || baseMutRe.test(x.code)) {
        ok = false;
        break;
      }
      if (!useRe.test(x.code)) continue;

      // Replace all valid constant-offset dereferences of `reg`
      let badDeref = false;
      let hitCount = 0;
      dre.lastIndex = 0;
      const rewritten = x.code.replace(dre, (full, amp, type, cChain, ...tail) => {
        const offset = tail[tail.length - 2];
        const str = tail[tail.length - 1];
        if (amp || !TYPE_WIDTH.has(type)) { badDeref = true; return full; }
        const after = str.slice(offset + full.length);
        if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(str.slice(0, offset))) {
          badDeref = true;
          return full;
        }
        hitCount++;
        return formatDeref(type, base, baseOff + sumOffsetChain(cChain));
      });
      if (badDeref) { ok = false; break; }

      // Check whether `reg` still appears outside those dereferences
      if (defRe.test(rewritten)) {
        const rhs = rewritten.slice(rewritten.indexOf('=') + 1);
        if (useRe.test(rhs)) { ok = false; break; }
        if (hitCount > 0) edits.push({ rec: x, newCode: rewritten });
        killed = true;
        break;
      }
      if (useRe.test(rewritten)) { ok = false; break; }
      if (hitCount > 0) edits.push({ rec: x, newCode: rewritten });
    }

    if (ok && killed && edits.length > 0) {
      for (const e of edits) e.rec.code = e.newCode;
      foldedRemoved.add(r);
      r.removed = true;
    }
  }
}

function run(body, bodyIndent) {
  const frameAt = body.findIndex((r) => !r.blank && /^uint8_t\s+__hex_stack_frame\[\d+\]\s*=\s*\{\s*0\s*\};$/.test(r.code));
  const spAt = body.findIndex((r) => !r.blank && /^uint64\s+sp\s*=\s*\(uintptr_t\)\(__hex_stack_frame\s*\+\s*(?:sizeof\(__hex_stack_frame\)|\d+)\);$/.test(r.code));
  if (frameAt < 0 || spAt < 0) return null;
  const recs = body.filter((r, i) => !r.blank && !r.removed && i !== frameAt && i !== spAt);
  if (recs.some((r) => /__hex_stack_frame/.test(r.code))) return null;
  const isDecl = (r) => r.kind === 'decl' && r.indent === bodyIndent;
  const hasUnstructured = recs.some((r) => /^[A-Za-z_]\w*:$|^goto\b|\bswitch\s*\(|^case\b/.test(r.code));

  /* 1. the stack pointer's distance from its entry value at every record */
  const endsWithReturn = (from) => {
    // the rest of this block, after an epilogue `sp = sp + C;`, must only leave
    const ind = recs[from].indent;
    for (let j = from + 1; j < recs.length; j++) {
      const n = recs[j];
      if (n.indent < ind) return false;
      if (n.indent > ind) return false;
      if (/^[A-Za-z_]\w*:$|^case\b|^default:|^goto\b/.test(n.code)) return false;
      // register reloads and a second pop may follow (`sp += 0x570; x29 = *sp; sp += 32;`)
      const reload = /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*\*\(uint64 \*\)\s*(?:\(\(uintptr_t\)\(sp\) \+ (?:0[xX][0-9A-Fa-f]+|\d+)\)|\(uintptr_t\)sp);$/.test(n.code);
      const pop = /^sp\s*=\s*sp\s*\+\s*(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*;$/.test(n.code);
      if (/\bsp\b/.test(n.code) && !reload && !pop) return false;
      if (/^return\b/.test(n.code)) return true;
      if (/[{}]/.test(n.code)) return false;
    }
    return false;
  };

  let delta;
  let mainD = 0;
  if (hasUnstructured) {
    ({ delta, mainD } = computeConstantFrameDeltas(recs, bodyIndent, endsWithReturn));
  } else {
    delta = new Map();
    let D = 0;
    const stack = [];
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (/^\}/.test(r.code)) {
        const top = stack.pop();
        if (!top) bail();
        // a block that adjusted the stack must have returned
        if (D !== top.D && !top.returned) bail();
        D = top.D;
        if (/\{$/.test(r.code)) stack.push({ D, returned: false });
      }
      delta.set(r, D);
      const adj = new RegExp(String.raw`^sp\s*=\s*sp\s*([+-])\s*${LIT};$`).exec(r.code);
      if (adj) {
        const c = num(adj[2]);
        if (adj[1] === '-') {
          if (r.indent !== bodyIndent || stack.length) bail();
          D += c;
          mainD = Math.max(mainD, D);
        } else {
          if (!endsWithReturn(i) && !(r.indent === bodyIndent && !stack.length && recs.slice(i + 1).every((x) => !/\bsp\b/.test(x.code)))) bail();
          D -= c;
          if (stack.length) stack[stack.length - 1].returned = true;
        }
        r._frameAdjust = true;
        continue;
      }
      if (/\bsp\s*(?:[-+*/%&|^]?=(?!=)|\+\+|--)/.test(r.code.replace(derefRe('sp'), ' ')) && !/^sp\s*=\s*sp\s*[+-]/.test(r.code)) bail();
      if (/^return\b/.test(r.code) && stack.length) stack[stack.length - 1].returned = true;
      if (/\{$/.test(r.code) && !/^\}/.test(r.code)) stack.push({ D, returned: false });
    }
    if (stack.length) bail();
  }

  /* 2. frame pointers: `F = sp + K;` once at the top level (or in state0 prologue) */
  const fps = new Map(); // name -> key of its value
  for (const r of recs) {
    const m = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*sp(?:\s*\+\s*${LIT})?;$`).exec(r.code);
    if (!m || m[1] === 'sp') continue;
    if (!hasUnstructured && r.indent !== bodyIndent) continue;
    const name = m[1];
    if (!CALLEE_SAVED_RE.test(name) || name !== 'x29') continue;
    if (fps.has(name)) { fps.set(name, null); continue; }
    fps.set(name, { key: (m[2] ? num(m[2]) : 0) - delta.get(r), def: r });
  }
  for (const [name, fp] of fps) if (!fp) fps.delete(name);
  for (const [name, fp] of fps) {
    // every other write is an epilogue restore; every read lies between def and restore
    const defAt = recs.indexOf(fp.def);
    let ok = true;
    for (let i = 0; i < recs.length && ok; i++) {
      const r = recs[i];
      if (r === fp.def || isDecl(r)) continue;
      if (!new RegExp(String.raw`\b${name}\b`).test(r.code)) continue;
      const restore = new RegExp(String.raw`^${name}\s*=\s*[^;]*;$`).test(r.code);
      if (restore) {
        if (i < defAt) { ok = false; break; }
        // nothing reads it again before the block returns
        for (let j = i + 1; j < recs.length; j++) {
          const n = recs[j];
          if (n.indent !== r.indent) { ok = false; break; }
          if (new RegExp(String.raw`\b${name}\b`).test(n.code)) { ok = false; break; }
          if (/^return\b/.test(n.code)) break;
        }
        continue;
      }
      // the save of the entry value (`*(sp + 16) = x29;`) comes before the def
      if (i < defAt) {
        const save = new RegExp(String.raw`^\*[^=]*=\s*${name};$|^local_sp_[0-9A-Fa-f]+\s*=\s*${name};$`).test(r.code);
        if (!save) ok = false;
        continue;
      }
      if (new RegExp(String.raw`=\s*${name};$`).test(r.code)) ok = false; // copied or stored away
    }
    if (!ok) bail();
  }

  /* 2.5. fold adjacent constant base offset pairs: `r = sp + 88; r = r - 48;` -> `r = sp + 40;` */
  const before = new Map(recs.map((r) => [r, r.code]));
  const foldedRemoved = new Set();
  const baseNames = ['sp', ...fps.keys()];
  const basePat = baseNames.join('|');
  const baseDefRe = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(${basePat})(${OFF_CHAIN})?;$`);
  for (let i = 0; i + 1 < recs.length; i++) {
    const r1 = recs[i];
    const r2 = recs[i + 1];
    if (isDecl(r1) || r1._frameAdjust || r1.indent !== r2.indent) continue;
    const m1 = baseDefRe.exec(r1.code);
    if (!m1) continue;
    const [, reg, base, chain1] = m1;
    if (reg === 'sp' || fps.has(reg)) continue;
    const adjRe = new RegExp(String.raw`^${reg}\s*=\s*${reg}(${OFF_CHAIN});$`);
    const m2 = adjRe.exec(r2.code);
    if (!m2) continue;
    const off = sumOffsetChain(chain1) + sumOffsetChain(m2[1]);
    r1.code = off === 0 ? `${reg} = ${base};` : off > 0 ? `${reg} = ${base} + ${off};` : `${reg} = ${base} - ${-off};`;
    foldedRemoved.add(r2);
    r2.removed = true;
    i++;
  }

  /* 2.6. fold non-escaping local frame offset aliases (`x2 = sp + 32; *x2 = ...; x2 = ...;`) */
  resolveLocalFrameAliases(recs, fps, isDecl, foldedRemoved);

  const rollback = () => {
    for (const [r, code] of before) r.code = code;
    for (const r of foldedRemoved) r.removed = false;
    for (const r of recs) delete r._frameAdjust;
  };

  /* 3. every use of the frame: direct slot accesses and escaping addresses */
  const accesses = [];
  const escapes = [];
  const bases = [['sp', null], ...[...fps].map(([n, fp]) => [n, fp])];
  try {
    for (const r of recs) {
      if (isDecl(r) || r._frameAdjust || r.removed) continue;
      let rest = r.code;
      for (const [base, fp] of bases) {
        const re = derefRe(base);
        let m;
        while ((m = re.exec(r.code)) !== null) {
          const [, amp, type, chain] = m;
          const w = TYPE_WIDTH.get(type);
          if (!w || amp) bail();
          const c = sumOffsetChain(chain);
          const key = fp ? fp.key + c : c - delta.get(r);
          const after = r.code.slice(m.index + m[0].length);
          const isStore = /^\s*=(?!=)/.test(after);
          if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(r.code.slice(0, m.index))) bail();
          accesses.push({ r, at: m.index, len: m[0].length, text: m[0], type, w, key, isStore });
        }
        rest = rest.replace(re, ' ');
      }
      // what is left is an address of the frame
      for (const [base, fp] of bases) {
        const are = new RegExp(String.raw`\b${base}\b(${OFF_CHAIN})?`, 'g');
        let m;
        while ((m = are.exec(rest)) !== null) {
          if (fp && r === fp.def) continue;
          if (fp && new RegExp(String.raw`^${base}\s*=`).test(r.code)) continue; // a restore
          if (fp && new RegExp(String.raw`=\s*${base};$`).test(r.code)) continue; // the entry-value save
          if (!fp && fps.size && [...fps.values()].some((f) => f.def === r)) continue;
          const c = sumOffsetChain(m[1]);
          const key = fp ? fp.key + c : c - delta.get(r);
          // the address may only be passed on, never stored for a later dereference
          const target = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*${base}\b`).exec(r.code);
          if (target) {
            // registers holding the address (and their copies) may be indexed upwards: that
            // stays inside the escaped region, which keeps its memory. They may not go down.
            // followed in text order (twice, for loops): a copy holds it, any other write ends it
            let holding = new Set();
            const start = recs.indexOf(r);
            for (let pass = 0; pass < 2; pass++) {
              for (let k = pass ? 0 : start; k < recs.length; k++) {
                const x = recs[k];
                if (x.removed) continue;
                if (x === r) { holding.add(target[1]); continue; }
                for (const v of holding) {
                  const below = new RegExp(String.raw`\(uintptr_t\)\s*\(\s*${v}\s*\)\s*-|\b${v}\s*-\s*[A-Za-z0-9_(]|\b${v}\s*-=`);
                  if (countName(x.code, v) && below.test(x.code)) bail();
                }
                const wm = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*);$/.exec(x.code);
                if (!wm) continue;
                const cm = /^(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)$/.exec(wm[2].trim());
                if (cm && holding.has(cm[1])) holding.add(wm[1]);
                else holding.delete(wm[1]);
              }
            }
          }
          escapes.push(key);
        }
      }
    }
  } catch (e) {
    rollback();
    throw e;
  }

  if (!accesses.length && !escapes.length) {
    // the stack pointer only moves: nothing lives in the frame
    return body.filter((r, i) => i !== frameAt && i !== spAt && !r._frameAdjust && !r.removed).map((r) => { delete r._frameAdjust; return r; });
  }
  if (!accesses.length) { rollback(); return null; }

  // an escaped address can come back through memory or a call: if any non-frame
  // pointer is dereferenced below its base, it could reach below `minEscape`,
  // so keep every non-spill slot inside the contiguous `stack_buf` region.
  let hasNegPtrDeref = false;
  if (escapes.length) {
    const fpNames = new Set(fps.keys());
    for (const r of recs) {
      if (r.removed) continue;
      for (const m of r.code.matchAll(/\(uintptr_t\)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*-/g)) {
        if (m[1] !== 'sp' && !fpNames.has(m[1])) { hasNegPtrDeref = true; break; }
      }
      if (hasNegPtrDeref) break;
    }
  }

  /* 4. which slots become variables */
  const slots = new Map();
  for (const a of accesses) {
    const s = slots.get(a.key) ?? { key: a.key, w: a.w, types: new Set(), list: [], ok: true };
    if (s.w !== a.w) s.ok = false;
    s.types.add(a.type);
    s.list.push(a);
    slots.set(a.key, s);
  }
  const all = [...slots.values()].sort((a, b) => a.key - b.key);
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length && all[j].key < all[i].key + all[i].w; j++) { all[i].ok = false; all[j].ok = false; }
    const ts = [...all[i].types];
    if (ts.length > 1 && ts.some((t) => FLOATS.has(t))) all[i].ok = false;
  }
  const minEscape = hasNegPtrDeref ? -Infinity : (escapes.length ? Math.min(...escapes) : Infinity);
  const isSpill = (s) => {
    // one store of a callee-saved register's entry value, loads back into it only
    const stores = s.list.filter((a) => a.isStore);
    if (stores.length !== 1) return false;
    const sm = /=\s*([A-Za-z_][A-Za-z0-9_]*);$/.exec(stores[0].r.code);
    if (!sm || !CALLEE_SAVED_RE.test(sm[1])) return false;
    if (!hasUnstructured && stores[0].r.indent !== bodyIndent) return false;
    const reg = sm[1];
    const storeAt = recs.indexOf(stores[0].r);
    if (recs.slice(0, storeAt).some((x) => !isDecl(x) && !x.removed && new RegExp(String.raw`^${reg}\s*=`).test(x.code))) return false;
    return s.list.every((a) => a.isStore || new RegExp(String.raw`^${reg}\s*=\s*\*`).test(a.r.code));
  };
  const chosen = all.filter((s) => s.ok && (s.key + s.w <= minEscape || isSpill(s)));
  // what stays memory becomes one local byte array when it lies inside this frame
  const chosenKeys = new Set(chosen.map((s) => s.key));
  const rest = accesses.filter((a) => !chosenKeys.has(a.key));
  let region = null;
  if (rest.length || escapes.length) {
    const lo = Math.min(...rest.map((a) => a.key), ...escapes);
    const hi = Math.max(...rest.map((a) => a.key + a.w), ...escapes);
    if (lo < 0 && hi <= 0) region = { lo, size: -lo };
  }
  if (!chosen.length && !region) { rollback(); return null; }

  /* 5. rewrite */
  const used = new Set();
  for (const r of body) for (const m of String(r.code ?? '').matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) used.add(m[0]);
  const nameOf = new Map();
  for (const s of chosen) {
    let n = `local_frame_${hex(s.key + mainD)}`;
    while (used.has(n)) n += '_';
    used.add(n);
    nameOf.set(s.key, n);
    s.type = [...s.types][0];
  }
  const byRec = new Map();
  for (const s of chosen) for (const a of s.list) {
    if (!byRec.has(a.r)) byRec.set(a.r, []);
    byRec.get(a.r).push({ ...a, name: nameOf.get(s.key), slotType: s.type });
  }
  let bufName = null;
  if (region) {
    bufName = 'stack_buf';
    while (used.has(bufName)) bufName += '_';
    used.add(bufName);
    const at = (key) => (key - region.lo ? `${bufName} + ${key - region.lo}` : bufName);
    for (const a of rest) {
      if (!byRec.has(a.r)) byRec.set(a.r, []);
      byRec.get(a.r).push({ ...a, text: `*(${a.type} *)(${at(a.key)})`, raw: true });
    }
    region.at = at;
  }
  for (const [r, list] of byRec) {
    list.sort((a, b) => b.at - a.at);
    let code = r.code;
    for (const a of list) {
      const repl = a.raw ? a.text : a.isStore || a.type === a.slotType ? a.name : `((${a.type})${a.name})`;
      code = code.slice(0, a.at) + repl + code.slice(a.at + a.len);
    }
    r.code = code;
  }
  const decls = chosen.map((s) => {
    const ref = body[spAt];
    return { ...ref, code: `${s.type === 'uint64_t' ? 'uint64' : s.type} ${nameOf.get(s.key)} = 0;`, lits: [], cmt: '', kind: 'decl', indent: bodyIndent, blank: false, frameSlot: s.key + mainD };
  });

  // addresses inside the array
  if (region) {
    let ok = true;
    for (const r of recs) {
      if (isDecl(r) || r._frameAdjust || r.removed || !ok) continue;
      if ([...fps.values()].some((fp) => fp.def === r)) continue;
      for (const [base, fp] of bases) {
        if (fp && (new RegExp(String.raw`^${base}\s*=`).test(r.code) || new RegExp(String.raw`=\s*${base};$`).test(r.code))) continue;
        r.code = r.code.replace(new RegExp(String.raw`(?<![A-Za-z0-9_])${base}(?![A-Za-z0-9_])(${OFF_CHAIN})?`, 'g'), (all, chain) => {
          const c = sumOffsetChain(chain);
          const key = fp ? fp.key + c : c - delta.get(r);
          if (key < region.lo || key > 0) { ok = false; return all; }
          return `(uintptr_t)(${region.at(key)})`;
        });
      }
    }
    if (!ok) {
      // put everything back: the array view does not cover every use
      rollback();
      return null;
    }
    const ref = body[spAt];
    decls.unshift({ ...ref, code: `uint8_t ${bufName}[${region.size}] = {0};`, lits: [], cmt: `// [sp+0x${hex(region.lo + mainD)}]`, kind: 'decl', indent: bodyIndent, blank: false });
  }

  // the frame itself goes when nothing reaches it any more
  const fpDead = (name, fp) => {
    const others = recs.filter((x) => x !== fp.def && !isDecl(x) && !x.removed && new RegExp(String.raw`\b${name}\b`).test(x.code));
    return others.every((x) => new RegExp(String.raw`^${name}\s*=`).test(x.code) || new RegExp(String.raw`=\s*${name};$`).test(x.code));
  };
  for (const [name, fp] of fps) if (fpDead(name, fp)) fp.def.removed = true;
  const spLeft = recs.some((x) => !x.removed && !x._frameAdjust && !isDecl(x) && /\bsp\b/.test(x.code));
  const out = [];
  body.forEach((r, i) => {
    if (i === spAt) {
      if (spLeft) out.push(r);
      out.push(...decls);
      return;
    }
    if (i === frameAt) { if (spLeft) out.push(r); return; }
    if (r.removed) return;
    if (r._frameAdjust && !spLeft) return;
    out.push(r);
  });
  for (const r of out) delete r._frameAdjust;
  return out;
}
