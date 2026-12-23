/**
 * O(N) sound dead pre-call argument register store elimination.
 *
 * Exact 1:1 JS mirror of `OptDriver::eliminate_dead_pre_call_stores` in
 * `cpp/src/decompiler/ida_style_opt.cpp`.
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/` (zero external imports).
 */

const BRACELESS_HEAD_RE = /^\s*(?:\}\s*)?(?:else\s+if|if|while|for)\s*\(.*\)\s*$|^\s*(?:\}\s*)?(?:else|do)\s*$/;
function isCommentOnlyText(t) {
  let i = 0;
  while (i < t.length) {
    while (i < t.length && (t.charCodeAt(i) <= 32 || (t.charCodeAt(i) >= 128 && /\s/.test(t[i])))) i++;
    if (i >= t.length) return true;
    if (t[i] === '/' && t[i + 1] === '/') {
      const nl = t.indexOf('\n', i + 2);
      if (nl < 0) return true;
      i = nl + 1;
      continue;
    }
    if (t[i] === '/' && t[i + 1] === '*') {
      const end = t.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    return false;
  }
  return true;
}
// Path compression skips monotonically removed/blank/comment records without
// rescanning long dead prefixes. Each cached link points strictly backwards.
function makeBracelessHeadCheck(list) {
  const links = new Int32Array(list.length).fill(-2);
  return (idx) => {
    let p = idx - 1;
    while (p >= 0) {
      if (links[p] !== -2) { p = links[p]; continue; }
      const prev = list[p], t = (prev?.code || '').trim();
      if (prev && !prev.removed && !prev.blank && !isCommentOnlyText(t)) break;
      links[p] = p - 1;
      p--;
    }
    for (let q = idx - 1; q > p; ) { const next = links[q]; links[q] = p; q = next; }
    return p >= 0 && BRACELESS_HEAD_RE.test((list[p].code || '').trim());
  };
}
const LABEL_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*)\s*:\s*$/;
const CONTROL_KW_RE = /^\s*(?:goto|break|continue|case|default|return)\b/;
const CALL_SKIP_KWS = new Set([
  'if', 'else', 'while', 'for', 'switch', 'return', 'sizeof', 'typeof', '_Alignof',
]);
const IDENT_SCAN_RE = /[A-Za-z_][A-Za-z0-9_]*/g;
const SIMPLE_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=][\s\S]*);\s*$/;
const ATOMIC_BUILTIN_RE = /\b__atomic_[A-Za-z0-9_]*\s*\(/;
const CALL_IN_EXPR_RE = /\b[A-Za-z_][A-Za-z0-9_]*\s*\(/;
const INDIRECT_CALL_RE = /[)\]]\s*\(/;

function isWordChar(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function countIdent(code, name) {
  if (!code || !name) return 0;
  let count = 0;
  let pos = 0;
  const nlen = name.length;
  while (pos <= code.length - nlen) {
    const at = code.indexOf(name, pos);
    if (at < 0) break;
    const lb = at === 0 || !isWordChar(code[at - 1]);
    const rb = at + nlen >= code.length || !isWordChar(code[at + nlen]);
    if (lb && rb) count++;
    pos = at + nlen;
  }
  return count;
}

function parseSimpleAssign(code) {
  if (!code) return null;
  const m = SIMPLE_ASSIGN_RE.exec(code.trim());
  if (!m) return null;
  return { lhs: m[1], rhs: m[2].trim() };
}

function hasAtomicBuiltinCall(expr) {
  return Boolean(expr) && ATOMIC_BUILTIN_RE.test(expr);
}

function isPureExprFallback(expr) {
  if (!expr) return false;
  if (CALL_IN_EXPR_RE.test(expr) || INDIRECT_CALL_RE.test(expr)) return false;
  // REG-IDA-MESSAGE-SEND-IS-CALL: `v = [x setSdkPackage:y];` is a call; a `[`
  // that follows no operand is never a subscript.
  if (/(?:^|[^\w)\]\s])\s*\[/.test(expr)) return false;
  if (expr.includes('++') || expr.includes('--') || expr.includes(',')) return false;
  if (/\b(?:volatile|asm|__asm__|__asm)\b/.test(expr)) return false;
  // Reject any embedded assignment operator (`=` not part of `==`, `!=`, `<=`, `>=`)
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] !== '=') continue;
    const prev = i > 0 ? expr[i - 1] : '';
    const next = i + 1 < expr.length ? expr[i + 1] : '';
    if (next === '=') { i++; continue; }
    if (prev === '!' || ((prev === '<' || prev === '>') && (i < 2 || expr[i - 2] !== prev))) continue;
    return false;
  }
  return true;
}

function isDirectCallExpr(expr) {
  if (!expr) return false;
  const s = expr.trim();
  if (!s || !isIdentStart(s[0])) return false;
  let p = 1;
  while (p < s.length && isWordChar(s[p])) p++;
  const callee = s.slice(0, p);
  if (CALL_SKIP_KWS.has(callee)) return false;
  while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
  if (p >= s.length || s[p] !== '(') return false;
  let depth = 0;
  for (let i = p; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i === s.length - 1;
    }
  }
  return false;
}

function isDirectCallStmt(code) {
  if (!code) return false;
  const a = parseSimpleAssign(code);
  if (a) return isDirectCallExpr(a.rhs);
  const trimmed = code.trim();
  if (!trimmed.endsWith(';')) return false;
  return isDirectCallExpr(trimmed.slice(0, -1));
}

function stmtReadsIdent(code, name) {
  const a = parseSimpleAssign(code);
  if (a) return countIdent(a.rhs, name) > 0;
  return countIdent(code, name) > 0;
}

function isSimpleStmtRec(r, declRecs) {
  if (!r || r.removed || r.blank) return false;
  if (declRecs && declRecs.has(r)) return false;
  if (r.kind === 'decl') return false;
  const c = typeof r.code === 'string' ? r.code.trim() : '';
  if (!c) return false;
  const len = c.length;
  if (c.charCodeAt(len - 1) !== 59) return false; // ';'
  if (c.indexOf(';') !== len - 1 || c.includes('{') || c.includes('}')) return false;
  return !LABEL_RE.test(c) && !BRACELESS_HEAD_RE.test(c) && !CONTROL_KW_RE.test(c);
}

function collectAddrTaken(body) {
  const taken = new Set();
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (!r || r.removed || r.blank || !r.code || !r.code.includes('&')) continue;
    const c = r.code;
    for (let k = 0; k < c.length; k++) {
      if (c[k] !== '&') continue;
      if (k + 1 < c.length && (c[k + 1] === '&' || c[k + 1] === '=')) { k++; continue; }
      if (k > 0 && c[k - 1] === '&') continue;
      let j = k + 1;
      while (j < c.length && (c[j] === ' ' || c[j] === '\t' || c[j] === '(')) j++;
      if (j < c.length && isIdentStart(c[j])) {
        const s = j;
        j++;
        while (j < c.length && isWordChar(c[j])) j++;
        // A C++ assignment is an lvalue: &(x = v) can escape x.
        // Without a syntax proof, keep even ambiguous ampersand uses.
        taken.add(c.slice(s, j));
      }
    }
  }
  return taken;
}

function addReadIdents(expr, isLocal, readSet) {
  if (!expr) return;
  IDENT_SCAN_RE.lastIndex = 0;
  let m;
  while ((m = IDENT_SCAN_RE.exec(expr)) !== null) {
    const tok = m[0];
    if (isLocal(tok)) readSet.add(tok);
  }
}

/**
 * Eliminates dead pre-call argument register stores in O(N) time with sound CFG liveness.
 * @typedef {object} PreCallDceRecord
 * @property {string} [code]
 * @property {string} [indent]
 * @property {string} [kind]
 * @property {boolean} [removed]
 * @property {boolean} [blank]
 *
 * @typedef {object} PreCallDceContext
 * @property {Map<string, { rec?: PreCallDceRecord, removed?: boolean }>} [decls]
 * @property {Set<PreCallDceRecord>} [declRecs]
 * @property {Set<string>} [locals]
 * @property {(name: string) => boolean} [isLocal]
 * @property {(r: PreCallDceRecord) => void} [markRecRemoved]
 * @property {(expr: string) => boolean} [isPureExpr]
 * @property {() => boolean} [overBudgetStep]
 *
 * @param {Array<PreCallDceRecord>} body - Full function body records (including decls/blanks).
 * @param {Array<PreCallDceRecord>|null} cur - Live statement records (filtered in-place when removed).
 * @param {Set<string>|Map<string, { rec?: PreCallDceRecord, removed?: boolean }>|PreCallDceContext} locals - Local variable set, decls Map, or ctx object.
 * @returns {boolean} True if at least one dead pre-call store was removed.
 */
export function eliminateDeadPreCallStores(body, cur, locals) {
  if (!Array.isArray(body) || body.length === 0) return false;

  /** @type {Set<PreCallDceRecord>|null} */
  let declRecs = null;
  /** @type {(name: string) => boolean} */
  let isLocal;
  /** @type {(r: PreCallDceRecord) => void} */
  let markRemoved = (r) => { r.removed = true; };
  /** @type {(expr: string) => boolean} */
  let isPureExpr = isPureExprFallback;
  /** @type {(() => boolean)|null} */
  let overBudgetStep = null;

  const ctx = locals && typeof locals === 'object' && !(locals instanceof Set) && !(locals instanceof Map)
    ? locals
    : null;
  const declMap = locals instanceof Map ? locals : (ctx?.decls instanceof Map ? ctx.decls : null);
  if (locals instanceof Set) {
    isLocal = (name) => locals.has(name);
  } else if (declMap) {
    declRecs = ctx?.declRecs instanceof Set ? ctx.declRecs : new Set([...declMap.values()].map((d) => d?.rec).filter(Boolean));
    isLocal = typeof ctx?.isLocal === 'function' ? ctx.isLocal : (name) => declMap.has(name) && !declMap.get(name)?.removed;
  } else if (ctx) {
    if (ctx.declRecs instanceof Set) declRecs = ctx.declRecs;
    if (typeof ctx.isLocal === 'function') isLocal = ctx.isLocal;
    else if (ctx.locals instanceof Set) {
      const localSet = ctx.locals;
      isLocal = (name) => localSet.has(name);
    } else return false;
  } else {
    return false;
  }
  if (ctx) {
    if (typeof ctx.markRecRemoved === 'function') markRemoved = ctx.markRecRemoved;
    if (typeof ctx.isPureExpr === 'function') isPureExpr = ctx.isPureExpr;
    if (typeof ctx.overBudgetStep === 'function') overBudgetStep = ctx.overBudgetStep;
  }

  if (overBudgetStep && overBudgetStep()) return false;
  const CTRL_KW_RE = /^\s*(?:if|else|while|for|do|switch|return|goto|break|continue|case|default)\b/;
  const ss = Array.isArray(cur)
    ? cur
    : body.filter((r) => r && !r.removed && !r.blank && !(declRecs && declRecs.has(r)) && r.kind !== 'decl');
  if (ss.length === 0) return false;

  // O(N) precomputation of readSet and addrTaken across the entire function body
  const readSet = new Set();
  for (let bi = 0; bi < body.length; bi++) {
    const r = body[bi];
    if (!r || r.removed || r.blank || !r.code) continue;
    const isDecl = (declRecs && declRecs.has(r)) || r.kind === 'decl';
    if (isDecl) {
      const eq = r.code.indexOf('=');
      if (eq >= 0) addReadIdents(r.code.slice(eq + 1), isLocal, readSet);
      continue;
    }
    if (isSimpleStmtRec(r, declRecs)) {
      const a = parseSimpleAssign(r.code);
      if (a) {
        addReadIdents(a.rhs, isLocal, readSet);
        continue;
      }
    } else if (r.code.length >= 2 && r.code[0] === '{' && r.code[r.code.length - 1] === '}') {
      const inner = r.code.slice(1, -1);
      if (!inner.includes('{') && !inner.includes('}')) {
        let pos = 0;
        while (pos < inner.length) {
          const start = pos;
          let depth = 0;
          while (pos < inner.length) {
            const ch = inner[pos];
            if (ch === '"' || ch === "'") {
              const q = ch;
              pos++;
              while (pos < inner.length) {
                if (inner[pos] === '\\' && pos + 1 < inner.length) { pos += 2; continue; }
                if (inner[pos] === q) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (ch === '(' || ch === '[') depth++;
            else if ((ch === ')' || ch === ']') && depth > 0) depth--;
            else if (ch === ';' && depth === 0) { pos++; break; }
            pos++;
          }
          const sub = inner.slice(start, pos).trim();
          if (!sub) continue;
          const sa = parseSimpleAssign(sub);
          addReadIdents(sa && !CTRL_KW_RE.test(sub) ? sa.rhs : sub, isLocal, readSet);
        }
        continue;
      }
    }
    addReadIdents(r.code, isLocal, readSet);
  }
  const addrTakenSet = collectAddrTaken(body);

  let changed = false;

  const precededInStatements = makeBracelessHeadCheck(ss);
  const precededInBody = ss === body ? precededInStatements : makeBracelessHeadCheck(body);
  const bodyIdxMap = new Map();
  for (let bi = 0; bi < body.length; bi++) if (body[bi]) bodyIdxMap.set(body[bi], bi);
  const isAfterBraceless = (i, r) => {
    if (precededInStatements(i)) return true;
    const bi = bodyIdxMap.get(r);
    return bi !== undefined && precededInBody(bi);
  };

  // Pass A: Function-wide zero-read pure local store DCE (CFG-sound across loops/branches)
  for (let i = 0; i < ss.length; i++) {
    const r = ss[i];
    if (!r || r.removed || !isSimpleStmtRec(r, declRecs) || CTRL_KW_RE.test(r.code)) continue;
    if (isAfterBraceless(i, r)) continue;
    const a = parseSimpleAssign(r.code);
    if (!a || !isLocal(a.lhs) || addrTakenSet.has(a.lhs) || readSet.has(a.lhs)) continue;
    if (!isPureExpr(a.rhs) || hasAtomicBuiltinCall(a.rhs)) continue;
    markRemoved(r);
    changed = true;
  }

  // Pass B: Pre-call lookback + straight-line overwrite DCE
  const MAX_LOOKBACK = 8;
  const MAX_FORWARD = 16;

  for (let cIdx = 0; ss.length >= 2 && cIdx < ss.length; cIdx++) {
    const callRec = ss[cIdx];
    if (!isSimpleStmtRec(callRec, declRecs) || !isDirectCallStmt(callRec.code)) continue;
    const callAssign = parseSimpleAssign(callRec.code);
    const callReadExpr = callAssign ? callAssign.rhs : callRec.code;
    const callIndent = callRec.indent;

    for (let k = 1; k <= MAX_LOOKBACK && k <= cIdx; k++) {
      const i = cIdx - k;
      const r = ss[i];
      if (!r || r.removed) continue;
      if (r.indent !== callIndent) break;
      if (!isSimpleStmtRec(r, declRecs) || CTRL_KW_RE.test(r.code)) break;

      const a = parseSimpleAssign(r.code);
      if (!a) break;

      // Mandatory safety guards
      if (isAfterBraceless(i, r)) continue;
      if (!isLocal(a.lhs) || addrTakenSet.has(a.lhs)) continue;
      if (!isPureExpr(a.rhs) || hasAtomicBuiltinCall(a.rhs)) continue;

      // Must not be read in any intervening statement or in the call statement itself
      let readBeforeOrAtCall = countIdent(callReadExpr, a.lhs) > 0;
      for (let m = i + 1; m < cIdx && !readBeforeOrAtCall; m++) {
        if (!ss[m] || ss[m].removed) continue;
        if (stmtReadsIdent(ss[m].code, a.lhs)) readBeforeOrAtCall = true;
      }
      if (readBeforeOrAtCall) continue;

      // Sound deadness proof:
      // (a) Zero reads across the ENTIRE function
      let isDead = !readSet.has(a.lhs);

      // (b) Unconditional overwrite at the call itself (`lhs = fn(...)`) or within <= 16
      //     straight-line same-indent statements after the call before any read/control-flow
      if (!isDead) {
        if (callAssign && callAssign.lhs === a.lhs) {
          isDead = true;
        } else {
          const fwdEnd = Math.min(ss.length, cIdx + 1 + MAX_FORWARD);
          for (let f = cIdx + 1; f < fwdEnd; f++) {
            const fr = ss[f];
            if (!fr || fr.removed) continue;
            if (fr.indent !== callIndent) break;
            if (!isSimpleStmtRec(fr, declRecs) || CTRL_KW_RE.test(fr.code)) break;
            const fa = parseSimpleAssign(fr.code);
            if (fa && fa.lhs === a.lhs) {
              if (countIdent(fa.rhs, a.lhs) === 0) isDead = true;
              break;
            }
            if (countIdent(fa ? fa.rhs : fr.code, a.lhs) > 0) break;
          }
        }
      }

      if (isDead) {
        markRemoved(r);
        changed = true;
      }
    }
  }

  // Filter `cur` in-place cleanly if a separate statement array was provided
  if (changed && Array.isArray(cur) && cur !== body) {
    let w = 0;
    for (let i = 0; i < cur.length; i++) if (cur[i] && !cur[i].removed) cur[w++] = cur[i];
    cur.length = w;
  }

  return changed;
}
