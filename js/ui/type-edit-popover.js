import { prettyName } from '../rtti.js';
import { bindPopoverDialogFocus } from './dialog-focus.js';
/*
 * Track 10 (§9): Contextual Y-key / click Type-Edit Popover.
 *
 * Pure ESM, zero external runtime dependencies, strictly XSS-safe DOM
 * construction (`textContent` only, never `innerHTML`).
 * Testable in Node without a real browser via injected `document` or pure
 * controller API.
 */

import { pick } from '../i18n.js';
import { normalizeVaHex } from '../analysis/common/v6-auto-contracts.js';

export const DEFAULT_UNDO_LIMIT = 50;
export const MAX_SLOT_VALUE_LEN = 80;
export const DEFAULT_DEBOUNCE_MS = 80;

export const TARGET_KINDS = Object.freeze([
  'function',
  'local',
  'param',
  'field',
  'global',
  'struct',
]);

const VALID_TARGET_KIND_SET = new Set(TARGET_KINDS);

const C_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_HTML_RE = /[<>]/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const KNOWN_CALLING_CONVENTIONS = new Set([
  '__cdecl',
  '__stdcall',
  '__fastcall',
  '__thiscall',
  '__vectorcall',
  '__usercall',
  '__userpurge',
  '__aapcs64',
  '__swiftcc',
]);

const VALID_ARM64_REG_RE = /^(?:[xw](?:[0-9]|[12][0-9]|30)|[vqdshb](?:[0-9]|[12][0-9]|3[01]))$/i;
const VALID_X64_REG_RE = /^(?:r(?:ax|bx|cx|dx|si|di|bp|8|9|1[0-5])|e(?:ax|bx|cx|dx|si|di|bp)|xmm(?:[0-9]|1[0-5]))$/i;
const VALID_STACK_LOC_RE = /^(?:0x[0-9a-f]+|\d+)\[(?:sp|rsp|esp)\]$/i;

// PR #9993: 4096n, "4096" and "0X001000" must share one editor and note
// key. Preserve opaque labels. See tests/v6-track10-ui-gate-e.test.mjs.
function canonicalizeVa(va) {
  if ((typeof va === 'bigint' || Number.isSafeInteger(va)) && va < 0) {
    return `-0x${(-va).toString(16)}`;
  }
  return normalizeVaHex(va) ?? (String(va ?? '').trim() || '0x0');
}

function normalizeSpaces(str) {
  return String(str ?? '').trim().replace(/\s+/g, ' ');
}

function checkBalancedDelimiters(str) {
  const stack = [];
  const pairs = { ')': '(', ']': '[' };
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(' || ch === '[') {
      stack.push(ch);
    } else if (ch === ')' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== pairs[ch]) {
        return false;
      }
      stack.pop();
    }
  }
  return stack.length === 0;
}

export function canonicalPhysicalReg(reg) {
  const r = String(reg ?? '').trim().toLowerCase();
  let m;
  if ((m = /^[xw](\d{1,2})$/.exec(r))) return `arm64:gp:${m[1]}`;
  if ((m = /^[bhsdqv](\d{1,2})$/.exec(r))) return `arm64:fp:${m[1]}`;
  if ((m = /^(?:xmm|ymm|zmm)(\d{1,2})$/.exec(r))) return `x64:fp:${m[1]}`;
  if ((m = /^r(\d{1,2})[dwb]?$/.exec(r))) return `x64:gp:r${m[1]}`;
  if (/^(?:rax|eax|ax|al|ah)$/.test(r)) return 'x64:gp:ax';
  if (/^(?:rbx|ebx|bx|bl|bh)$/.test(r)) return 'x64:gp:bx';
  if (/^(?:rcx|ecx|cx|cl|ch)$/.test(r)) return 'x64:gp:cx';
  if (/^(?:rdx|edx|dx|dl|dh)$/.test(r)) return 'x64:gp:dx';
  if (/^(?:rsi|esi|si|sil)$/.test(r)) return 'x64:gp:si';
  if (/^(?:rdi|edi|di|dil)$/.test(r)) return 'x64:gp:di';
  if (/^(?:rbp|ebp|bp|bpl)$/.test(r)) return 'x64:gp:bp';
  return r;
}

function validateUsercallLocation(locRaw) {
  const loc = String(locRaw ?? '').trim();
  if (!loc) return { ok: false, error: 'Empty @<...> register/stack location' };
  if (/^(?:sp|rsp|esp|xzr|wzr)$/i.test(loc)) {
    return { ok: false, error: `Forbidden register location: ${loc}` };
  }
  if (VALID_STACK_LOC_RE.test(loc)) return { ok: true, kind: 'stack', loc };
  // Pair syntax: x0:x1 or rdx:rax
  if (loc.includes(':')) {
    const parts = loc.split(':').map((p) => p.trim());
    if (parts.length !== 2) return { ok: false, error: `Invalid register pair: ${loc}` };
    const [hi, lo] = parts;
    const armHi = VALID_ARM64_REG_RE.test(hi);
    const armLo = VALID_ARM64_REG_RE.test(lo);
    const x64Hi = VALID_X64_REG_RE.test(hi);
    const x64Lo = VALID_X64_REG_RE.test(lo);
    if (!((armHi && armLo) || (x64Hi && x64Lo))) {
      return { ok: false, error: `Invalid or cross-architecture register pair: ${loc}` };
    }
    if (canonicalPhysicalReg(hi) === canonicalPhysicalReg(lo)) {
      return { ok: false, error: `Duplicate physical register in pair: ${loc}` };
    }
    return { ok: true, kind: 'pair', loc, regs: [hi.toLowerCase(), lo.toLowerCase()] };
  }
  if (VALID_ARM64_REG_RE.test(loc) || VALID_X64_REG_RE.test(loc)) {
    return { ok: true, kind: 'reg', loc };
  }
  return { ok: false, error: `Invalid ABI location: ${loc}` };
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let angle = 0;
  let cur = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '<' && str[i - 1] === '@') angle += 1;
    else if (ch === '>' && angle > 0) angle -= 1;
    if (ch === ',' && depth === 0 && angle === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || parts.length > 0) parts.push(cur.trim());
  return parts;
}

function stripShiftedAnnotation(typeStr) {
  const shiftedRe = /\b__shifted\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([-+]?(?:0x[0-9a-fA-F]+|\d+))\s*\)/g;
  const matches = [];
  const cleaned = typeStr.replace(shiftedRe, (_m, parentType, delta) => {
    matches.push({ parentType, delta: Number.parseInt(delta, 0) });
    return '';
  });
  return { cleaned: normalizeSpaces(cleaned), shifted: matches };
}

function validateSimpleTypeExpr(rawType) {
  const errors = [];
  const { cleaned, shifted } = stripShiftedAnnotation(rawType);
  const shiftedMentionCount = (rawType.match(/__shifted\b/g) || []).length;
  if (shiftedMentionCount > shifted.length) {
    errors.push('Malformed __shifted(Type, delta) annotation');
  }
  if (!cleaned) {
    errors.push('Empty type expression');
    return { valid: false, errors, normalized: '', shifted };
  }
  if (UNSAFE_HTML_RE.test(cleaned)) {
    errors.push('Invalid characters (< or >) in C type');
  }
  if (/[^A-Za-z0-9_\s*[\](),.]/.test(cleaned)) {
    errors.push('Disallowed punctuation in C type expression');
  }
  if (!checkBalancedDelimiters(cleaned)) {
    errors.push('Unbalanced parentheses or brackets');
  }
  // Check array dimensions if present
  const arrayMatches = [...cleaned.matchAll(/\[([^\]]*)\]/g)];
  for (const m of arrayMatches) {
    const dim = m[1].trim();
    if (dim !== '' && !/^(?:0x[0-9a-fA-F]+|\d+)$/.test(dim)) {
      errors.push(`Invalid array bound: [${dim}]`);
    }
  }
  // Validate every non-bracket identifier token (allowing `...` for varargs)
  const withoutArrays = cleaned.replace(/\[[^\]]*\]/g, ' ');
  const tokens = withoutArrays.split(/[\s*(),]+/).filter(Boolean);
  let hasIdent = false;
  for (const tok of tokens) {
    if (tok === '...') continue;
    if (!C_IDENT_RE.test(tok)) {
      errors.push(`Invalid C identifier token: ${tok}`);
    } else {
      hasIdent = true;
    }
  }
  if (!hasIdent) {
    errors.push('Type expression must contain a valid C type name');
  }
  return {
    valid: errors.length === 0,
    errors,
    normalized: normalizeSpaces(rawType),
    shifted,
  };
}

/**
 * Live C-type / function signature / struct field syntax validator.
 * Supports standard C11 types, function prototypes, bitfields (`uint32_t f : 4`),
 * `__shifted(T, delta)`, and IDA-style `__usercall` / `__userpurge` locations.
 */
export function validateCTypeSyntax(input, targetKind = 'local') {
  const raw = String(input ?? '');
  const normalized = normalizeSpaces(raw);
  const errors = [];

  if (!normalized) {
    return { valid: false, normalized: '', errors: ['Type expression cannot be empty'] };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { valid: false, normalized, errors: ['Control characters are not allowed'] };
  }
  if (normalized.includes(';')) {
    return { valid: false, normalized, errors: ['Remove trailing semicolons from type expression'] };
  }

  // Strip valid @<...> ABI location tags before checking for unsafe `<` / `>`
  const abiLocations = [];
  let locIndex = 0;
  const withoutValidAbiLocs = normalized.replace(/@<([^<>]+)>/g, (_m, locBody) => {
    const res = validateUsercallLocation(locBody);
    if (!res.ok) errors.push(res.error);
    abiLocations.push({ index: locIndex, raw: locBody.trim(), ...res });
    locIndex += 1;
    return ` @LOC_${locIndex - 1} `;
  });

  if (UNSAFE_HTML_RE.test(withoutValidAbiLocs)) {
    errors.push('Invalid characters (< or >) in C type');
    return { valid: false, normalized, errors };
  }
  if (!checkBalancedDelimiters(withoutValidAbiLocs)) {
    errors.push('Unbalanced parentheses or brackets');
    return { valid: false, normalized, errors };
  }

  if (targetKind === 'function') {
    let sigBody = withoutValidAbiLocs.trim();
    let purgeRaw = null;
    const purgeMatch = sigBody.match(/\s*__purge\s*\(\s*(0x[0-9a-fA-F]+|\d+)\s*\)$/);
    if (purgeMatch) {
      purgeRaw = purgeMatch[1];
      sigBody = sigBody.slice(0, purgeMatch.index).trim();
    }
    let openParenIdx = -1;
    if (sigBody.endsWith(')')) {
      let depth = 0;
      for (let i = sigBody.length - 1; i >= 0; i -= 1) {
        if (sigBody[i] === ')') depth += 1;
        else if (sigBody[i] === '(') {
          depth -= 1;
          if (depth === 0) {
            openParenIdx = i;
            break;
          }
        }
      }
    }
    if (openParenIdx <= 0) {
      errors.push('Function signature must have form: ret_type name(arg_types...)');
      return { valid: false, normalized, errors };
    }
    let header = sigBody.slice(0, openParenIdx).trim();
    let argsBody = sigBody.slice(openParenIdx + 1, -1).trim();

    if (purgeRaw != null) {
      const purgeBytes = Number.parseInt(purgeRaw, 0);
      if (!Number.isSafeInteger(purgeBytes) || purgeBytes < 0 || purgeBytes % 16 !== 0) {
        errors.push('__purge(N) must be a non-negative 16-byte aligned integer');
      }
    }

    let cc = 'default';
    let fnNameRaw = '';
    let retPart = '';

    // Handle function-pointer-returning prototypes: e.g. `void (*signal(int, void (*)(int)))(int)`
    let parsedFnPtrReturn = false;
    if (header.endsWith(')')) {
      let d = 0;
      let innerOpen = -1;
      for (let i = header.length - 1; i >= 0; i -= 1) {
        if (header[i] === ')') d += 1;
        else if (header[i] === '(') {
          d -= 1;
          if (d === 0) { innerOpen = i; break; }
        }
      }
      if (innerOpen > 0) {
        const retPrefix = header.slice(0, innerOpen).trim();
        const innerDecl = header.slice(innerOpen + 1, -1).trim();
        const outerRetArgs = argsBody;
        if (innerDecl.startsWith('*') && innerDecl.endsWith(')')) {
          let d2 = 0;
          let fnArgsOpen = -1;
          for (let i = innerDecl.length - 1; i >= 0; i -= 1) {
            if (innerDecl[i] === ')') d2 += 1;
            else if (innerDecl[i] === '(') {
              d2 -= 1;
              if (d2 === 0) { fnArgsOpen = i; break; }
            }
          }
          if (fnArgsOpen > 0) {
            const declHead = innerDecl.slice(1, fnArgsOpen).trim();
            const declTokens = declHead.split(/\s+/).filter(Boolean);
            const nameTokens = [];
            for (const tok of declTokens) {
              if (KNOWN_CALLING_CONVENTIONS.has(tok)) cc = tok;
              else if (!tok.startsWith('@LOC_')) nameTokens.push(tok);
            }
            if (nameTokens.length === 1) {
              fnNameRaw = nameTokens[0];
              argsBody = innerDecl.slice(fnArgsOpen + 1, -1).trim();
              retPart = `${retPrefix} (*)(${outerRetArgs})`;
              parsedFnPtrReturn = true;
            }
          }
        }
      }
    }

    if (!parsedFnPtrReturn) {
      // Extract calling convention, function name, return type
      const headerTokens = header.split(/\s+/).filter(Boolean);
      const filteredTokens = [];
      for (const tok of headerTokens) {
        if (KNOWN_CALLING_CONVENTIONS.has(tok)) {
          cc = tok;
        } else if (!tok.startsWith('@LOC_')) {
          filteredTokens.push(tok);
        }
      }
      if (filteredTokens.length < 2) {
        errors.push('Function signature requires both return type and function name');
        return { valid: false, normalized, errors };
      }
      const lastTok = filteredTokens[filteredTokens.length - 1];
      const starMatch = /^(\*+)(.*)$/.exec(lastTok);
      const leadingStars = starMatch ? starMatch[1] : '';
      fnNameRaw = starMatch ? starMatch[2] : lastTok;
      const retBase = filteredTokens.slice(0, -1).join(' ');
      retPart = leadingStars ? `${retBase} ${leadingStars}` : retBase;
    }

    if (!C_IDENT_RE.test(fnNameRaw)) {
      errors.push(`Invalid function name: ${fnNameRaw}`);
    }
    const retCheck = validateSimpleTypeExpr(retPart);
    if (!retCheck.valid) errors.push(...retCheck.errors);

    const parsedArgs = [];
    if (argsBody && argsBody !== 'void') {
      const rawArgs = splitTopLevelCommas(argsBody);
      if (rawArgs.length > 12 && (cc === '__usercall' || cc === '__userpurge')) {
        errors.push('Custom ABI supports at most 12 arguments');
      }
      const seenRegs = new Set();
      for (const arg of rawArgs) {
        if (!arg) {
          errors.push('Empty parameter in argument list');
          continue;
        }
        if (arg === '...') {
          parsedArgs.push('...');
          continue;
        }
        const cleanedArg = arg.replace(/@LOC_(\d+)/g, (_m, idx) => {
          const info = abiLocations[Number(idx)];
          if (info?.ok && (info.kind === 'reg' || info.kind === 'pair')) {
            const regs = info.kind === 'pair' && Array.isArray(info.regs)
              ? info.regs
              : [info.loc.toLowerCase()];
            for (const key of regs) {
              const phys = canonicalPhysicalReg(key);
              if (seenRegs.has(phys)) errors.push(`Duplicate ABI register: ${key}`);
              seenRegs.add(phys);
            }
          }
          return '';
        }).trim();
        const argCheck = validateSimpleTypeExpr(cleanedArg);
        if (!argCheck.valid) errors.push(...argCheck.errors);
        parsedArgs.push(cleanedArg);
      }
    }

    return {
      valid: errors.length === 0,
      normalized,
      errors,
      parsed: {
        kind: 'function',
        name: fnNameRaw,
        cc,
        ret: retPart,
        args: parsedArgs,
        abiLocations,
      },
    };
  }

  if (targetKind === 'field') {
    // Support optional bitfield syntax: `uint32_t flags : 4`
    let baseExpr = withoutValidAbiLocs;
    let bitWidth = null;
    const bfMatch = withoutValidAbiLocs.match(/^(.+?)\s*:\s*(\d+)$/);
    if (bfMatch) {
      baseExpr = bfMatch[1].trim();
      bitWidth = Number.parseInt(bfMatch[2], 10);
      if (!Number.isSafeInteger(bitWidth) || bitWidth < 1 || bitWidth > 64) {
        errors.push('Bitfield width must be between 1 and 64');
      }
    } else if (withoutValidAbiLocs.includes(':')) {
      errors.push('Invalid bitfield syntax (expected `type name : width`)');
    }
    const check = validateSimpleTypeExpr(baseExpr);
    if (!check.valid) errors.push(...check.errors);
    return {
      valid: errors.length === 0,
      normalized,
      errors,
      parsed: {
        kind: 'field',
        baseExpr,
        bitWidth,
        shifted: check.shifted,
      },
    };
  }

  // local / param / global / struct
  const check = validateSimpleTypeExpr(withoutValidAbiLocs);
  if (!check.valid) errors.push(...check.errors);
  return {
    valid: errors.length === 0,
    normalized,
    errors,
    parsed: {
      kind: targetKind,
      shifted: check.shifted,
    },
  };
}

/**
 * Formats a function signature into §9.3 80-character-safe slot keys
 * (`fn:<va>:ret`, `fn:<va>:arg<i>`, `fn:<va>:cc`).
 */
export function buildNotesTypeSlots(va, validationResult) {
  const vaKey = canonicalizeVa(va);
  const slots = Object.create(null);
  if (!validationResult?.valid || !validationResult.parsed) return slots;
  const p = validationResult.parsed;
  if (p.kind === 'function') {
    slots[`fn:${vaKey}:ret`] = String(p.ret ?? 'void');
    slots[`fn:${vaKey}:cc`] = String(p.cc ?? 'default');
    for (let i = 0; i < (p.args?.length ?? 0); i += 1) {
      slots[`fn:${vaKey}:arg${i}`] = String(p.args[i]);
    }
  } else {
    slots[`type:${vaKey}`] = String(validationResult.normalized);
  }
  return slots;
}

/**
 * Creates a pure, framework-free controller for the contextual Type-Edit Popover.
 */
export function createTypeEditPopoverController(options = {}) {
  const undoLimit = Number.isSafeInteger(options.undoLimit) && options.undoLimit > 0
    ? options.undoLimit
    : DEFAULT_UNDO_LIMIT;
  const onCommit = typeof options.onCommit === 'function' ? options.onCommit : null;
  const onUndo = typeof options.onUndo === 'function' ? options.onUndo : null;
  const onRedo = typeof options.onRedo === 'function' ? options.onRedo : null;
  const history = options.history && typeof options.history === 'object' ? options.history : null;
  const onDirtyConeAbort = typeof options.onDirtyConeAbort === 'function' ? options.onDirtyConeAbort : null;

  let state = {
    open: false,
    target: null,
    draftText: '',
    pinned: false,
    validation: { valid: true, normalized: '', errors: [] },
    diffPreview: null,
    revision: 0,
  };

  let historyEpoch = 0;
  const undoStack = [];
  const redoStack = [];
  const listeners = new Set();
  let activeAbortController = null;

  function emit() {
    const snap = getState();
    for (const fn of listeners) fn(snap);
  }

  function computeDiffPreview(target, draftText, pinned) {
    if (!target) return null;
    const beforeType = String(target.currentType ?? '');
    const afterType = normalizeSpaces(draftText);
    const beforePinned = Boolean(target.pinned);
    const afterPinned = Boolean(pinned);
    return {
      changed: beforeType !== afterType || beforePinned !== afterPinned,
      beforeType,
      afterType,
      beforePinned,
      afterPinned,
    };
  }

  function getState() {
    return Object.freeze({
      open: state.open,
      target: state.target ? Object.freeze({ ...state.target }) : null,
      draftText: state.draftText,
      pinned: state.pinned,
      validation: Object.freeze({
        valid: state.validation.valid,
        normalized: state.validation.normalized,
        errors: Object.freeze([...(state.validation.errors ?? [])]),
      }),
      diffPreview: state.diffPreview ? Object.freeze({ ...state.diffPreview }) : null,
      canUndo: history ? Boolean(history.canUndo?.()) : undoStack.length > 0,
      canRedo: history ? Boolean(history.canRedo?.()) : redoStack.length > 0,
      undoDepth: history ? Number(history.undoDepth?.() ?? (history.canUndo?.() ? 1 : 0)) : undoStack.length,
      redoDepth: history ? Number(history.redoDepth?.() ?? (history.canRedo?.() ? 1 : 0)) : redoStack.length,
      revision: state.revision,
    });
  }

  function setActiveAbortController(ctrl) {
    activeAbortController = ctrl || null;
  }

  function abortInFlight(reason) {
    if (activeAbortController && typeof activeAbortController.abort === 'function') {
      try { activeAbortController.abort(reason); } catch { /* ignore */ }
    }
    if (onDirtyConeAbort) onDirtyConeAbort(reason);
  }

  function openForTarget(target) {
    if (!target || typeof target !== 'object') {
      throw new Error('openForTarget requires a target descriptor object');
    }
    const kind = VALID_TARGET_KIND_SET.has(target.kind) ? target.kind : 'local';
    const persistedType = target.persistedType !== undefined
      ? (target.persistedType == null || target.persistedType === '' ? null : String(target.persistedType))
      : (target.currentType != null ? String(target.currentType) : null);
    const normalizedTarget = {
      kind,
      ref: String(target.ref ?? target.name ?? ''),
      name: String(target.name ?? target.ref ?? ''),
      va: canonicalizeVa(target.va),
      varKey: target.varKey != null ? String(target.varKey) : null,
      notesKey: target.notesKey != null ? String(target.notesKey) : null,
      currentType: String(target.currentType ?? ''),
      persistedType,
      pinned: Boolean(target.pinned),
      structName: target.structName != null ? String(target.structName) : null,
      fieldOffset: Number.isFinite(target.fieldOffset) ? target.fieldOffset : null,
      fieldSize: Number.isFinite(target.fieldSize) ? target.fieldSize : null,
    };
    const validation = validateCTypeSyntax(normalizedTarget.currentType, kind);
    state = {
      ...state,
      open: true,
      target: normalizedTarget,
      draftText: normalizedTarget.currentType,
      pinned: normalizedTarget.pinned,
      validation,
      diffPreview: computeDiffPreview(normalizedTarget, normalizedTarget.currentType, normalizedTarget.pinned),
    };
    emit();
    return getState();
  }

  function close() {
    if (!state.open) return getState();
    state = { ...state, open: false };
    emit();
    return getState();
  }

  function setDraft(text) {
    const nextText = String(text ?? '');
    const kind = state.target?.kind ?? 'local';
    const validation = validateCTypeSyntax(nextText, kind);
    state = {
      ...state,
      draftText: nextText,
      validation,
      diffPreview: computeDiffPreview(state.target, nextText, state.pinned),
    };
    emit();
    return state.validation;
  }

  function togglePinned(explicitValue) {
    const nextPinned = typeof explicitValue === 'boolean' ? explicitValue : !state.pinned;
    state = {
      ...state,
      pinned: nextPinned,
      diffPreview: computeDiffPreview(state.target, state.draftText, nextPinned),
    };
    emit();
    return nextPinned;
  }

  // PR #9993: two local variables can have the same display name and VA.
  // An undo for one must never replace the other variable's draft.
  function isCurrentTarget(target) {
    const current = state.target;
    return current && current.kind === target.kind && current.ref === target.ref
      && current.va === target.va && current.notesKey === target.notesKey
      && current.varKey === target.varKey;
  }

  // PR #9993 (tests/v6-track10-ui-gate-e.test.mjs): when saving "long"
  // throws, leave the draft, pin and both history stacks retryable.
  function publishEdit(tx, nextState, callback, from, to) {
    const previous = state;
    const epoch = historyEpoch;
    // Workbench rolls back failed saves and returns a rejection instead of
    // throwing. Never publish that draft as persisted or consume its history.
    const result = callback?.(tx);
    if (result?.ok === false) return result;
    // A synchronous refresh can replace the target without owning our
    // history. Only a reset or another edit invalidates the stack operation.
    if (historyEpoch === epoch) {
      historyEpoch += 1;
      if (!history) {
        if (from) from.pop();
        else redoStack.length = 0;
        to.push(tx);
        if (to.length > undoLimit) to.shift();
      }
      state = state.target === previous.target
        ? { ...nextState, open: state.open }
        : { ...state, revision: state.revision + 1 };
      emit();
    }
    return { ok: true, transaction: tx };
  }

  function commit() {
    if (!state.target) {
      return { ok: false, errors: ['No active target to commit'] };
    }
    const validation = validateCTypeSyntax(state.draftText, state.target.kind);
    if (!validation.valid) {
      state = { ...state, validation };
      emit();
      return { ok: false, errors: [...validation.errors] };
    }
    const beforeDisplayType = state.target.currentType;
    const beforeType = state.target.persistedType !== undefined ? state.target.persistedType : beforeDisplayType;
    const afterType = validation.normalized;
    const beforePinned = state.target.pinned;
    const afterPinned = state.pinned;

    const tx = Object.freeze({
      id: `type-tx-${state.revision + 1}`,
      target: Object.freeze({ ...state.target }),
      beforeType,
      beforeDisplayType,
      afterType,
      beforePinned,
      afterPinned,
      pinMaskDelta: { before: beforePinned ? 1 : 0, after: afterPinned ? 1 : 0 },
      notesDelta: buildNotesTypeSlots(state.target.va, validation),
      requiresPathA2ReDecompile: state.target.kind === 'struct' || state.target.kind === 'field' || state.target.kind === 'function',
      parsed: validation.parsed ?? null,
    });

    const committedTarget = { ...state.target, currentType: afterType, persistedType: afterType, pinned: afterPinned };
    const nextState = {
      ...state,
      target: committedTarget,
      draftText: afterType,
      validation,
      diffPreview: computeDiffPreview(committedTarget, afterType, afterPinned),
      revision: state.revision + 1,
    };

    return publishEdit(tx, nextState, onCommit, null, undoStack);
  }

  function undo() {
    if (history) {
      if (!history.canUndo?.()) return { ok: false, reason: 'nothing_to_undo' };
      abortInFlight('undo-redo');
      const res = history.undo?.();
      const ok = typeof res === 'object' ? Boolean(res?.ok) : Boolean(res);
      if (!ok) return { ok: false, reason: res?.reason || 'nothing_to_undo' };
      emit();
      return typeof res === 'object' ? res : { ok: true };
    }
    if (undoStack.length === 0) return { ok: false, reason: 'nothing_to_undo' };
    abortInFlight('undo-redo');
    const tx = undoStack[undoStack.length - 1];

    const sameTarget = isCurrentTarget(tx.target);
    const nextTarget = sameTarget
      ? { ...state.target, currentType: tx.beforeDisplayType ?? tx.beforeType ?? '', persistedType: tx.beforeType, pinned: tx.beforePinned }
      : state.target;

    const nextState = {
      ...state,
      target: nextTarget,
      draftText: sameTarget ? nextTarget.currentType : state.draftText,
      pinned: sameTarget ? nextTarget.pinned : state.pinned,
      validation: sameTarget ? validateCTypeSyntax(nextTarget.currentType, nextTarget.kind) : state.validation,
      diffPreview: sameTarget ? computeDiffPreview(nextTarget, nextTarget.currentType, nextTarget.pinned) : state.diffPreview,
      revision: state.revision + 1,
    };

    return publishEdit(tx, nextState, onUndo, undoStack, redoStack);
  }

  function redo() {
    if (history) {
      if (!history.canRedo?.()) return { ok: false, reason: 'nothing_to_redo' };
      abortInFlight('undo-redo');
      const res = history.redo?.();
      const ok = typeof res === 'object' ? Boolean(res?.ok) : Boolean(res);
      if (!ok) return { ok: false, reason: res?.reason || 'nothing_to_redo' };
      emit();
      return typeof res === 'object' ? res : { ok: true };
    }
    if (redoStack.length === 0) return { ok: false, reason: 'nothing_to_redo' };
    abortInFlight('undo-redo');
    const tx = redoStack[redoStack.length - 1];

    const sameTarget = isCurrentTarget(tx.target);
    const nextTarget = sameTarget
      ? { ...state.target, currentType: tx.afterType, persistedType: tx.afterType, pinned: tx.afterPinned }
      : state.target;

    const nextState = {
      ...state,
      target: nextTarget,
      draftText: sameTarget ? nextTarget.currentType : state.draftText,
      pinned: sameTarget ? nextTarget.pinned : state.pinned,
      validation: sameTarget ? validateCTypeSyntax(nextTarget.currentType, nextTarget.kind) : state.validation,
      diffPreview: sameTarget ? computeDiffPreview(nextTarget, nextTarget.currentType, nextTarget.pinned) : state.diffPreview,
      revision: state.revision + 1,
    };

    return publishEdit(tx, nextState, onRedo, redoStack, undoStack);
  }

  function reset() {
    abortInFlight('reset');
    historyEpoch += 1;
    undoStack.length = 0;
    redoStack.length = 0;
    state = {
      open: false,
      target: null,
      draftText: '',
      pinned: false,
      validation: { valid: true, normalized: '', errors: [] },
      diffPreview: null,
      revision: state.revision + 1,
    };
    emit();
    return getState();
  }

  /**
   * Token-scoped keyboard dispatcher (§9.1):
   * - `y`/`Y` on a token element opens the popover for that token's target.
   * - `Escape` closes the popover.
   * - `Ctrl/Cmd+Z` undoes; `Ctrl/Cmd+Shift+Z` or `Ctrl+Y` redoes.
   */
  function handleKeyDown(event, tokenTarget = null) {
    if (!event || event.isComposing || event.keyCode === 229) return false;
    const key = String(event.key ?? '');
    const mod = Boolean(event.ctrlKey || event.metaKey);

    if (mod && key.toLowerCase() === 'z') {
      if (event.shiftKey) {
        redo();
      } else {
        undo();
      }
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return true;
    }
    if (mod && key.toLowerCase() === 'y') {
      redo();
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return true;
    }
    if (key === 'Escape' && state.open) {
      close();
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return true;
    }
    if (!mod && !event.altKey && (key === 'y' || key === 'Y') && tokenTarget) {
      openForTarget(tokenTarget);
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return true;
    }
    return false;
  }

  function syncFromExternal(patch = null) {
    if (patch && typeof patch === 'object' && state.target) {
      const sameTarget = (
        (patch.va == null || canonicalizeVa(patch.va) === state.target.va)
        && (patch.notesKey == null || String(patch.notesKey) === String(state.target.notesKey ?? ''))
      );
      if (sameTarget) {
        const nextCurrent = patch.currentType !== undefined ? String(patch.currentType ?? '') : state.target.currentType;
        const nextPersisted = patch.persistedType !== undefined ? patch.persistedType : state.target.persistedType;
        const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : state.target.pinned;
        const nextTarget = { ...state.target, currentType: nextCurrent, persistedType: nextPersisted, pinned: nextPinned };
        state = {
          ...state,
          target: nextTarget,
          draftText: nextCurrent,
          pinned: nextPinned,
          validation: validateCTypeSyntax(nextCurrent, nextTarget.kind),
          diffPreview: computeDiffPreview(nextTarget, nextCurrent, nextPinned),
          revision: state.revision + 1,
        };
      }
    }
    emit();
  }

  function notifyHistoryChanged() {
    emit();
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    openForTarget,
    close,
    setDraft,
    togglePinned,
    commit,
    undo,
    redo,
    reset,
    handleKeyDown,
    setActiveAbortController,
    syncFromExternal,
    notifyHistoryChanged,
    getState,
    subscribe,
  };
}

/**
 * Renders the contextual Type-Edit Popover using strictly safe DOM APIs
 * (`textContent` only; zero `innerHTML`). Supports an injected `document`
 * for headless Node testing.
 */
export function renderTypeEditPopover(controller, options = {}) {
  const doc = options.document ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('renderTypeEditPopover requires a document with createElement');
  }

  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0
    ? Number(options.debounceMs)
    : DEFAULT_DEBOUNCE_MS;
  const ac = new AbortController();
  const { signal } = ac;
  let debounceTimer = null;
  let pendingDraft = null;
  let lastTargetKey = null;
  let lastHistoryKey = null;
  const cancelDebouncedDraft = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingDraft = null;
  };

  function flushDebouncedDraft() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pendingDraft !== null) {
      const value = pendingDraft;
      pendingDraft = null;
      controller.setDraft(value);
    }
  }

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  };

  const root = el('div', 'hex-popover hex-type-edit-popover');
  root.setAttribute('role', 'dialog');
  // R2-G-05: keep focus inside the dialog and restore its actual opener.
  // Regression: tests/ui/accessibility.mjs.
  const dialogFocus = bindPopoverDialogFocus(root, doc, {
    signal, managedFocus: options.managedFocus, restoreFocus: options.restoreFocus,
  });
  root.setAttribute('data-popover', 'type-edit');
  root.setAttribute('aria-label', pick('Cの型を編集', 'Edit C Type'));

  const header = el('div', 'hex-popover-header');
  const titleEl = el('span', 'hex-popover-title', pick('型を編集（Y）', 'Edit Type (Y)'));
  const targetBadge = el('code', 'hex-popover-target-badge', '');
  const closeBtn = el('button', 'hex-popover-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', pick('閉じる', 'Close'));
  let destroyed = false;
  let closedNotified = false;
  let wasOpen = Boolean(controller.getState().open);
  let destroy = () => {};
  const notifyClosed = () => {
    if (closedNotified) return;
    closedNotified = true;
    destroy();
    if (typeof options.onClose === 'function') options.onClose();
  };
  closeBtn.addEventListener('click', () => {
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    pendingDraft = null;
    controller.close();
    notifyClosed();
  }, { signal });
  root.addEventListener('keydown', (ev) => {
    if (ev?.isComposing || ev?.keyCode === 229) return;
    if (ev?.key === 'Escape' && !ev.defaultPrevented) {
      if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
      pendingDraft = null;
      ev.preventDefault?.();
      controller.close();
      notifyClosed();
    }
  }, { signal });
  header.appendChild(titleEl);
  header.appendChild(targetBadge);
  header.appendChild(closeBtn);

  const form = el('div', 'hex-popover-body');
  const inputLabel = el('label', 'hex-popover-label', pick('Cの型 / プロトタイプ', 'C Type / Prototype'));
  const input = el('input', 'hex-type-edit-input');
  input.type = 'text';
  input.setAttribute('data-field', 'type-input');
  input.addEventListener('input', (ev) => {
    const nextVal = ev?.target?.value ?? input.value ?? '';
    if (debounceMs === 0) {
      controller.setDraft(nextVal);
      return;
    }
    pendingDraft = nextVal;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (signal.aborted) return;
      const val = pendingDraft;
      pendingDraft = null;
      if (val !== null) controller.setDraft(val);
    }, debounceMs);
  }, { signal });
  input.addEventListener('keydown', (ev) => {
    if (ev?.isComposing || ev?.keyCode === 229) return;
    if (ev?.key === 'Enter') {
      ev.preventDefault?.();
      applyDraft();
    }
  }, { signal });

  const pinRow = el('label', 'hex-pin-toggle-row');
  const pinCheckbox = el('input', 'hex-pin-checkbox');
  pinCheckbox.type = 'checkbox';
  pinCheckbox.setAttribute('data-field', 'user-pinned');
  pinCheckbox.addEventListener('change', () => {
    // PR #9993: flushing a pending edit redraws the previous checkbox value.
    const checked = Boolean(pinCheckbox.checked);
    flushDebouncedDraft();
    controller.togglePinned(checked);
  }, { signal });
  const pinLabelText = el('span', 'hex-pin-label', pick('この型で固定する（自動推定で上書きしない）', 'Pin this type (lock against auto-propagation)'));
  pinRow.appendChild(pinCheckbox);
  pinRow.appendChild(pinLabelText);

  const statusEl = el('div', 'hex-validation-status', '');
  statusEl.setAttribute('data-role', 'validation-status');

  const diffEl = el('pre', 'hex-diff-preview', '');
  diffEl.setAttribute('data-role', 'diff-preview');

  const actions = el('div', 'hex-popover-actions');
  const undoBtn = el('button', 'hex-btn-undo', pick('元に戻す', 'Undo'));
  undoBtn.type = 'button';
  undoBtn.addEventListener('click', () => {
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    pendingDraft = null;
    controller.undo();
  }, { signal });

  const redoBtn = el('button', 'hex-btn-redo', pick('やり直し', 'Redo'));
  redoBtn.type = 'button';
  redoBtn.addEventListener('click', () => {
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    pendingDraft = null;
    controller.redo();
  }, { signal });

  const applyBtn = el('button', 'hex-btn-apply', pick('適用', 'Apply'));
  applyBtn.type = 'button';
  let confirmingSave = false;
  let pendingSave = null;
  async function applyDraft() {
    if (confirmingSave) return;
    if (options.canApply?.() === false) {
      statusEl.className = 'hex-validation-status is-invalid';
      statusEl.textContent = pick('対象ファイルが変わりました。型は変更していません。', 'The active file changed. The type was not changed.');
      return;
    }
    flushDebouncedDraft();
    const before = controller.getState();
    const retry = pendingSave !== null && pendingSave.revision === before.revision
      && before.validation.valid && before.validation.normalized === pendingSave.transaction.afterType
      && before.pinned === pendingSave.transaction.afterPinned;
    // Reattempt the failed write, not the already applied edit/Undo entry.
    const res = retry ? { ok: true, transaction: pendingSave.transaction } : controller.commit();
    if (res?.reason === 'type-edit-commit-failed') {
      statusEl.className = 'hex-validation-status is-invalid';
      statusEl.textContent = pick('型を保存できませんでした。もう一度お試しください。', 'Could not save the type. Try again.');
    } else if (res?.ok) {
      const applied = controller.getState();
      if (options.confirmSave) {
        pendingSave = { revision: applied.revision, transaction: res.transaction };
        confirmingSave = true;
        applyBtn.disabled = input.disabled = pinCheckbox.disabled = undoBtn.disabled = redoBtn.disabled = true;
        statusEl.className = 'hex-validation-status';
        statusEl.textContent = pick('保存中…', 'Saving…');
        let receipt;
        try { receipt = await options.confirmSave(res.transaction); }
        catch { receipt = 'failed'; }
        confirmingSave = false;
        if (destroyed || !controller.getState().open) return;
        input.disabled = pinCheckbox.disabled = false;
        sync(controller.getState());
        if (controller.getState().revision !== applied.revision) return;
        if (receipt !== 'saved') {
          statusEl.className = receipt === 'tab-only' ? 'hex-validation-status' : 'hex-validation-status is-invalid';
          statusEl.textContent = receipt === 'tab-only'
            ? pick('型はこのタブにのみ反映されます。', 'Type applied in this tab only.')
            : pick('型はこの画面には反映されていますが、保存できていません。', 'The type is applied here but has not been saved.');
          return;
        }
      }
      pendingSave = null;
      if (options.closeOnApply !== false) {
        controller.close();
        notifyClosed();
      }
    }
  }
  applyBtn.addEventListener('click', applyDraft, { signal });

  actions.appendChild(undoBtn);
  actions.appendChild(redoBtn);
  actions.appendChild(applyBtn);

  form.appendChild(inputLabel);
  form.appendChild(input);
  form.appendChild(pinRow);
  form.appendChild(statusEl);
  form.appendChild(diffEl);
  form.appendChild(actions);

  root.appendChild(header);
  root.appendChild(form);

  function sync(snap) {
    const targetKey = snap.target
      ? `${snap.target.kind}|${snap.target.va}|${snap.target.notesKey ?? ''}|${snap.target.varKey ?? ''}|${snap.target.ref}|${snap.target.name ?? ''}`
      : '';
    // PR #9993: a same-target refresh may leave both history depths unchanged.
    // Cancel the stale timer on a newer revision, not on unrelated redraws.
    const historyKey = `${snap.revision}|${snap.undoDepth ?? 0}|${snap.redoDepth ?? 0}`;
    if (!snap.open || (lastTargetKey !== null && targetKey !== lastTargetKey) || (lastHistoryKey !== null && historyKey !== lastHistoryKey)) {
      cancelDebouncedDraft();
    }
    lastTargetKey = targetKey;
    lastHistoryKey = historyKey;
    root.setAttribute('data-open', snap.open ? 'true' : 'false');
    if (snap.target) {
      // #10172 (v6-track10-ui-gate-e): a function and its shadowing
      // locals can share both name and VA. Show the kind and variable key.
      const { kind, name, varKey, va } = snap.target;
      const label = {
        function: pick('関数', 'Function'), local: pick('ローカル変数', 'Local'),
        param: pick('引数', 'Parameter'), field: pick('フィールド', 'Field'),
        global: pick('グローバル変数', 'Global'), struct: pick('構造体', 'Struct'),
      }[kind];
      const variable = kind === 'local' || kind === 'param';
      const display = prettyName(name);
      targetBadge.textContent = [label, display, variable && varKey !== display && varKey, va].filter(Boolean).join(' · ');
      targetBadge.title = snap.target.name || "";
    } else {
      targetBadge.textContent = '';
    }
    if (pendingDraft === null && input.value !== snap.draftText) input.value = snap.draftText;
    pinCheckbox.checked = snap.pinned;
    if (confirmingSave) {
      statusEl.className = 'hex-validation-status';
      statusEl.textContent = pick('保存中…', 'Saving…');
    } else if (snap.validation.valid) {
      statusEl.className = 'hex-validation-status is-valid';
      statusEl.textContent = pick('有効な C 型構文です', 'Valid C type syntax');
    } else {
      statusEl.className = 'hex-validation-status is-invalid';
      statusEl.textContent = snap.validation.errors.join('; ');
    }
    if (snap.diffPreview && snap.diffPreview.changed) {
      diffEl.textContent = `- ${snap.diffPreview.beforeType} [pin=${snap.diffPreview.beforePinned}]\n+ ${snap.diffPreview.afterType} [pin=${snap.diffPreview.afterPinned}]`;
    } else {
      diffEl.textContent = '';
    }
    undoBtn.disabled = confirmingSave || !snap.canUndo;
    redoBtn.disabled = confirmingSave || !snap.canRedo;
    applyBtn.disabled = confirmingSave || !snap.validation.valid;
    if (wasOpen && !snap.open) {
      wasOpen = false;
      notifyClosed();
    } else {
      const shouldFocus = !wasOpen && snap.open;
      wasOpen = Boolean(snap.open);
      if (shouldFocus) dialogFocus.open();
    }
  }

  sync(controller.getState());
  const unsubscribe = controller.subscribe(sync);
  if (
    options.container
    && typeof options.container.appendChild === 'function'
    && !root.isConnected
    && root.parentNode !== options.container
  ) {
    options.container.appendChild(root);
  }
  destroy = () => {
    if (destroyed) return;
    destroyed = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingDraft = null;
    unsubscribe();
    ac.abort();
    dialogFocus.close();
  };
  dialogFocus.open();

  return {
    element: root,
    destroy,
    flushDebouncedDraft,
    sync: () => sync(controller.getState()),
  };
}
