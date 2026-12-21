// Non-destructive post-emit overlay engine (§0.1, §7.3, §9.1, §15.4).
// Applies user renames, type overrides, struct field labels, display hints,
// shifted-pointer ADJ() labels, and inline comments onto decompiled pseudocode
// lines in O(1) per touched line without full re-decompile when possible.
// Pure architecture-neutral core (INV-005).

const IDENT_RE = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;

function toMap(src) {
  if (!src) return new Map();
  if (src instanceof Map) return src;
  return new Map(Object.entries(src));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// #9993: do not coerce absent data to zero or round wide display integers.
// See tests/audit-9993-display-numbers.test.mjs.
function displayNumber(raw) {
  if (typeof raw === 'bigint') return raw;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (typeof raw !== 'number' && !text) return null;
  const n = typeof raw === 'number' ? raw : Number(text);
  if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n;
  // An already-rounded Number cannot be recovered. Only reparse exact text.
  if (!/^[+-]?(?:[0-9]+|0x[0-9a-f]+|0o[0-7]+|0b[01]+)$/i.test(text)) return null;
  const magnitude = BigInt(text.replace(/^[+-]/, ''));
  return text.startsWith('-') ? -magnitude : magnitude;
}

function formatDisplayHint(lit, hint) {
  const valueNum = displayNumber(hint.numericValue ?? lit);
  if (valueNum == null) return null;
  if (hint.enumLabel) return hint.enumLabel;
  if (hint.radix === 'hex') {
    return valueNum < 0 ? `-0x${(-valueNum).toString(16)}` : `0x${valueNum.toString(16)}`;
  }
  if (hint.radix === 'dec') {
    return String(valueNum);
  }
  if (hint.signFlip) {
    return String(-valueNum);
  }
  return null;
}

// #9993: lex the original text, not successive replacement strings. An
// incremental edit may start on the second line of a block comment; retain
// the line-entry state while indexing symbols. See v6-track07 overlay tests.
function mapCode(line, inBlock, transform) {
  let out = '';
  let start = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (inBlock || (ch === '/' && line[i + 1] === '*')) {
      if (i > start) out += transform(line.slice(start, i));
      const end = line.indexOf('*/', inBlock ? i : i + 2);
      if (end < 0) return { text: out + line.slice(i), inBlock: true };
      out += line.slice(i, end + 2);
      i = start = end + 2;
      inBlock = false;
    } else if (ch === '/' && line[i + 1] === '/') {
      if (i > start) out += transform(line.slice(start, i));
      return { text: out + line.slice(i), inBlock: false };
    } else if (ch === '"' || ch === "'") {
      if (i > start) out += transform(line.slice(start, i));
      const quote = i++;
      while (i < line.length) {
        const token = line[i++];
        if (token === '\\') i++;
        else if (token === ch) break;
      }
      out += line.slice(quote, i);
      start = i;
    } else {
      i++;
    }
  }
  if (start < line.length) out += transform(line.slice(start));
  return { text: out, inBlock };
}

function hexDigits(offset) {
  return Math.abs(offset).toString(16).replace(/[a-f]/g, c => '[' + c + c.toUpperCase() + ']');
}

// Bind an edit on a displayed alias to the original symbol once. Direct
// bindings win; replacements are always applied in one pass.
function expandAliases(renames, entries, fields = false) {
  if (!entries.size || !renames.size) return entries;
  const reverse = new Map();
  for (const [original, alias] of renames) {
    if (!reverse.has(alias)) reverse.set(alias, []);
    reverse.get(alias).push(original);
  }
  const out = new Map(entries);
  for (const [key, value] of entries) {
    const split = fields ? key.indexOf(':') : -1;
    const name = split < 0 ? key : key.slice(0, split);
    const suffix = split < 0 ? '' : key.slice(split);
    for (const original of reverse.get(name) || []) {
      if (!out.has(original + suffix)) out.set(original + suffix, value);
    }
  }
  return out;
}

const C_CONTROL_KEYWORDS = new Set(['return', 'else', 'goto', 'case', 'sizeof', 'if', 'while', 'for', 'switch', 'do', 'break', 'continue']);

function applyCodeOverlay(line, lineIdx, state) {

  // 1. Struct field deref labels: e.g. *(uint64_t *)(ptr + 0x18) or ptr->field_18
  if (state.structFields.size > 0) {
    for (const [key, fieldLabel] of state.structFields.entries()) {
      const sep = key.indexOf(':');
      if (sep <= 0) continue;
      const baseVar = key.slice(0, sep);
      const offNum = Number(key.slice(sep + 1));
      if (!Number.isFinite(offNum)) continue;
      const sign = offNum < 0 ? '-' : '+';
      const absOff = Math.abs(offNum);
      const digits = hexDigits(absOff);
      const escVar = escapeRegExp(baseVar);
      // Rewrite *(T *)(baseVar + 0x18) or *(T *)(baseVar - 0x10) -> baseVar->fieldLabel
      const derefRe = new RegExp(
        `\\*\\s*\\([^()]+\\*\\s*\\)\\s*\\(\\s*${escVar}\\s*\\${sign}\\s*(?:0[xX]${digits}|${absOff})\\s*\\)`,
        'g'
      );
      const fieldReplacement = `${baseVar}->${fieldLabel}`;
      line = line.replace(derefRe, () => fieldReplacement);
      const fieldToken = offNum < 0 ? 'field_(?:neg_|m)' + digits : 'field_' + digits;
      const defaultFieldRe = new RegExp('\\b' + escVar + '->' + fieldToken + '\\b', 'g');
      line = line.replace(defaultFieldRe, () => fieldReplacement);
    }
  }

  // 2. Shifted pointer ADJ(p)->member projection (§15.4 Path A-1)
  if (state.shiftedPtrs.size > 0) {
    for (const [varName, spec] of state.shiftedPtrs.entries()) {
      const escVar = escapeRegExp(varName);
      if (spec.declType && lineIdx === 0) {
        const paramRe = new RegExp(`\\b(?:void\\s*\\*\\s*|(?:uint64_t|int64_t|uintptr_t)\\s+)${escVar}\\b`);
        const shiftedDecl = `${spec.declType} *__shifted(${spec.declType}, 0x${Math.abs(spec.shiftOffset || 0).toString(16)}) ${varName}`;
        line = line.replace(paramRe, () => shiftedDecl);
      }
      if (spec.memberName && Number.isFinite(spec.rawAccessOffset)) {
        const off = spec.rawAccessOffset;
        const sign = off < 0 ? '-' : '+';
        const digits = hexDigits(off);
        const shiftedDerefRe = new RegExp(
          `\\*\\s*\\([^()]+\\*\\s*\\)\\s*\\(\\s*${escVar}\\s*\\${sign}\\s*(?:0[xX]${digits}|${Math.abs(off)})\\s*\\)`,
          'g'
        );
        const adjReplacement = `ADJ(${varName})->${spec.memberName}`;
        line = line.replace(shiftedDerefRe, () => adjReplacement);
      }
    }
  }

  // 3. Type overrides on declarations (e.g. `int64_t x0` -> `Player *x0`)
  if (state.typeOverrides.size > 0) {
    for (const [sym, newType] of state.typeOverrides.entries()) {
      const escSym = escapeRegExp(sym);
      const declRe = new RegExp(
        '\\b(?:(?:const|volatile|restrict|unsigned|signed|struct|union|enum|long|short)\\s+){0,6}' +
        '[A-Za-z_][A-Za-z0-9_]*(?:\\s*\\*(?:\\s*\\*){0,7}\\s*|\\s+)(?=' + escSym + '\\b)',
        'g'
      );
      line = line.replace(declRe, (match, offset, fullStr) => {
        const firstWord = match.split(/[\s*]/, 1)[0];
        if (C_CONTROL_KEYWORDS.has(firstWord)) return match;
        // Must appear in a declaration position (start of line, or after '(', ',', ';', '{')
        let p = offset - 1;
        while (p >= 0 && /\s/.test(fullStr[p])) p--;
        const prevCh = p >= 0 ? fullStr[p] : '';
        if (prevCh !== '' && prevCh !== '(' && prevCh !== ',' && prevCh !== ';' && prevCh !== '{') {
          return match;
        }
        // Avoid matching binary multiplication like `if (a * x0)` or `foo(a * x0)`
        if (prevCh === '(') {
          let q = p - 1;
          while (q >= 0 && /\s/.test(fullStr[q])) q--;
          let qStart = q;
          while (qStart >= 0 && /[A-Za-z0-9_]/.test(fullStr[qStart])) qStart--;
          const beforeParen = fullStr.slice(qStart + 1, q + 1);
          if (C_CONTROL_KEYWORDS.has(beforeParen)) return match;
        }
        // A typedef pointer is a valid parameter, but n * x in a call
        // must not be mistaken for one merely because both use '('.
        const head = fullStr.slice(0, offset).trimStart();
        const inSignature = !C_CONTROL_KEYWORDS.has(head.match(/^\w+/)?.[0]) &&
          /^(?:[A-Za-z_]\w*[\s*]+){1,8}[A-Za-z_]\w*\s*\([^(){};]*$/.test(head);
        if (!inSignature && match.includes('*') && (prevCh === '(' || prevCh === ',')) {
          if (!/^(?:const|unsigned|signed|struct|union|enum|void|char|short|int|long|float|double|bool|_Bool|id|SEL|Class|BOOL|size_t|ssize_t|uintptr_t|intptr_t|ptrdiff_t|u?int(?:8|16|32|64)_t)$/.test(firstWord) && !firstWord.endsWith('_t')) {
            return match;
          }
        }
        return newType.endsWith('*') ? `${newType}` : `${newType} `;
      });
    }
  }

  // 4. Identifier renames (single-pass token replacement, skipping strings, comments, and member accesses)
  if (state.renames.size > 0) {
    line = line.replace(IDENT_RE, (tok, offset, fullStr) => {
      if (!state.renames.has(tok)) return tok;
      let p = offset - 1;
      while (p >= 0 && /\s/.test(fullStr[p])) p--;
      if (p >= 0 && fullStr[p] === '.') return tok;
      if (p >= 1 && fullStr[p] === '>' && fullStr[p - 1] === '-') return tok;
      return state.renames.get(tok);
    });
  }

  // 5. Display hints (Enum / Bitmask / Hex / Dec / Sign flip) with word boundaries
  if (state.displayHints.size > 0) {
    for (const [key, hint] of state.displayHints.entries()) {
      if (!hint || (hint.lineIndex !== undefined && hint.lineIndex !== lineIdx)) continue;
      let lit = null;
      if (hint.literalText != null && hint.literalText !== '') {
        lit = String(hint.literalText);
      } else if (key.startsWith(`L${lineIdx}:`)) {
        lit = key.slice(`L${lineIdx}:`.length);
      }
      if (lit) {
        const replacement = formatDisplayHint(lit, hint);
        if (replacement) {
          const litRe = new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(lit)}(?![A-Za-z0-9_.])`, 'g');
          line = line.replace(litRe, () => replacement);
        }
      }
    }
  }

  return line;
}

function applyOverlayToSingleLine(baseLine, lineIdx, state, inBlock) {
  const projected = mapCode(String(baseLine), inBlock, code => applyCodeOverlay(code, lineIdx, state));
  let line = projected.text;
  // 6. Inline comment (appended on same line — preserves line count & line index 0-diff)
  const comment = state.comments.get(lineIdx) ?? state.comments.get(String(lineIdx));
  if (comment) {
    const cleanComment = String(comment).replace(/[\r\n]+/g, ' ').trim();
    if (cleanComment) {
      line = `${line}  // ${cleanComment}`;
    }
  }

  return { text: line, inBlock: projected.inBlock };
}

/**
 * Determine if an edit requires Path A-2 structural re-decompile or can stay on Path A-1 O(1) fast overlay.
 */
export function requiresStructuralReDecompile(edit) {
  if (!edit || typeof edit !== 'object') return false;
  return Boolean(
    edit.argCountChanged ||
      edit.callingConventionChanged ||
      edit.stackFrameStructChanged ||
      edit.arrayIvChanged ||
      edit.pointerPromotionChanged ||
      edit.stackSlotSplitChanged ||
      edit.customAbiChanged
  );
}

/**
 * Non-destructive single-shot overlay projection (§0.1 `projectTypedOverlay`).
 * Guarantees `result.lines.length` and `renderProvenance.entities` keys remain invariant (Gate D-2).
 */
export function projectTypedOverlay(emitResult, overlaySpec = {}) {
  const baseLines = Array.isArray(emitResult?.lines) ? emitResult.lines : [];
  const state = {
    renames: toMap(overlaySpec.renames),
    typeOverrides: toMap(overlaySpec.typeOverrides),
    structFields: toMap(overlaySpec.structFields),
    displayHints: toMap(overlaySpec.displayHints),
    comments: toMap(overlaySpec.comments),
    shiftedPtrs: toMap(overlaySpec.shiftedPtrs),
  };

  state.typeOverrides = expandAliases(state.renames, state.typeOverrides);
  state.structFields = expandAliases(state.renames, state.structFields, true);
  state.shiftedPtrs = expandAliases(state.renames, state.shiftedPtrs);
  const projectedLines = new Array(baseLines.length);
  let inBlock = false;
  for (let i = 0; i < baseLines.length; i++) {
    const projected = applyOverlayToSingleLine(baseLines[i], i, state, inBlock);
    projectedLines[i] = projected.text;
    inBlock = projected.inBlock;
  }

  // Shallow-clone provenance while preserving exact `L<index>:<kind>` keys untouched
  const baseProv = emitResult?.renderProvenance;
  const renderProvenance = baseProv
    ? {
        ...baseProv,
        entities: baseProv.entities ? { ...baseProv.entities } : undefined,
      }
    : undefined;

  return {
    ...emitResult,
    lines: projectedLines,
    baseLines: baseLines.slice(),
    renderProvenance,
    overlayApplied: true,
    prelude: overlaySpec.prelude || emitResult?.prelude || null,
  };
}

/**
 * Stateful O(1) incremental post-emit overlay engine.
 * Indexes symbol occurrences per line once on load so subsequent single-symbol renames,
 * field label updates, or line comments touch ONLY affected lines in O(k) (O(1) amortized).
 */
export class PostEmitOverlayEngine {
  constructor(emitResult) {
    this.baseResult = emitResult;
    this.baseLines = Array.isArray(emitResult?.lines) ? emitResult.lines.slice() : [];
    this.projectedLines = this.baseLines.slice();
    this.renames = new Map();
    this.typeOverrides = new Map();
    this.structFields = new Map();
    this.displayHints = new Map();
    this.comments = new Map();
    this.shiftedPtrs = new Map();
    this.symbolLineIndex = new Map();
    this.revision = 0;
    this.lastTouchedLines = [];
    this._buildSymbolIndex();
  }

  _buildSymbolIndex() {
    this.symbolLineIndex.clear();
    this.blockAtLine = [];
    let inBlock = false;
    for (let i = 0; i < this.baseLines.length; i++) {
      this.blockAtLine.push(inBlock);
      const parsed = mapCode(String(this.baseLines[i]), inBlock, code => {
        for (const [tok] of code.matchAll(IDENT_RE)) {
          if (!this.symbolLineIndex.has(tok)) this.symbolLineIndex.set(tok, new Set());
          this.symbolLineIndex.get(tok).add(i);
        }
        return code;
      });
      inBlock = parsed.inBlock;
    }
  }

  // Resolve the displayed name before mutating a map. Carry edits through
  // repeated renames while continuing to index the unchanged base text.
  _editSymbol(name, edits, value, suffix = '') {
    const originals = [];
    if (!this.symbolLineIndex.has(name)) {
      for (const [original, alias] of this.renames) {
        if (alias === name) originals.push(original);
      }
    }
    if (!originals.length) originals.push(name);
    const lines = new Set();
    for (const original of originals) {
      const key = original + suffix;
      if (value == null || (edits === this.renames && value === original)) edits.delete(key);
      else edits.set(key, value);
      for (const i of this.symbolLineIndex.get(original) || []) lines.add(i);
    }
    return this._reprojectLines([...lines].sort((a, b) => a - b));
  }

  _state() {
    return {
      renames: this.renames,
      typeOverrides: this.typeOverrides,
      structFields: this.structFields,
      displayHints: this.displayHints,
      comments: this.comments,
      shiftedPtrs: this.shiftedPtrs,
    };
  }

  _reprojectLines(indices) {
    const state = this._state();
    const touched = [];
    for (const idx of indices) {
      if (idx >= 0 && idx < this.baseLines.length) {
        this.projectedLines[idx] = applyOverlayToSingleLine(this.baseLines[idx], idx, state, this.blockAtLine[idx]).text;
        touched.push(idx);
      }
    }
    this.revision += 1;
    this.lastTouchedLines = touched;
    return touched;
  }

  setRename(oldName, newName) {
    return this._editSymbol(oldName, this.renames, newName == null ? null : String(newName));
  }

  setTypeOverride(sym, newType) {
    return this._editSymbol(sym, this.typeOverrides, newType ? String(newType) : null);
  }

  setStructFieldLabel(baseVar, offset, fieldName) {
    return this._editSymbol(baseVar, this.structFields, fieldName ? String(fieldName) : null, ':' + offset);
  }

  setComment(lineIndex, commentText) {
    const idx = Number(lineIndex);
    if (!commentText) this.comments.delete(idx);
    else this.comments.set(idx, String(commentText));
    return this._reprojectLines([idx]);
  }

  setDisplayHint(lineIndex, literalText, hint) {
    const idx = Number(lineIndex);
    const lit = String(literalText);
    const key = `L${idx}:${lit}`;
    if (!hint) {
      this.displayHints.delete(key);
    } else {
      this.displayHints.set(key, { ...hint, lineIndex: idx, literalText: lit });
    }
    return this._reprojectLines([idx]);
  }

  setShiftedPtr(varName, spec) {
    return this._editSymbol(varName, this.shiftedPtrs, spec ? { ...spec } : null);
  }

  getLine(lineIndex) {
    return this.projectedLines[lineIndex];
  }

  getResult() {
    return {
      ...this.baseResult,
      lines: this.projectedLines.slice(),
      baseLines: this.baseLines.slice(),
      renderProvenance: this.baseResult?.renderProvenance
        ? {
            ...this.baseResult.renderProvenance,
            entities: this.baseResult.renderProvenance.entities
              ? { ...this.baseResult.renderProvenance.entities }
              : undefined,
          }
        : undefined,
      overlayApplied: true,
      revision: this.revision,
    };
  }
}
