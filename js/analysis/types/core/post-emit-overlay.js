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

function formatDisplayHint(valueNum, hint) {
  if (!hint || typeof valueNum !== 'number' || !Number.isFinite(valueNum)) return null;
  if (hint.enumLabel) return hint.enumLabel;
  if (hint.radix === 'hex') {
    return valueNum < 0 ? `-0x${Math.abs(valueNum).toString(16)}` : `0x${valueNum.toString(16)}`;
  }
  if (hint.radix === 'dec') {
    return String(valueNum);
  }
  if (hint.signFlip) {
    return String(-valueNum);
  }
  return null;
}

const CONTROL_KEYWORDS = new Set([
  'return', 'else', 'goto', 'case', 'sizeof', 'if', 'while', 'for', 'switch', 'do', 'break', 'continue',
]);

function hexPatternCaseInsensitive(absInt) {
  const digits = Math.abs(absInt).toString(16).replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`);
  return `0[xX]${digits}`;
}

function replaceCodeSegments(line, transformCode) {
  let out = '';
  let codeStart = 0;
  let i = 0;
  const len = line.length;
  while (i < len) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      if (i > codeStart) out += transformCode(line.slice(codeStart, i));
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (line[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += line.slice(i, j);
      i = j;
      codeStart = i;
    } else if (ch === '/' && i + 1 < len && line[i + 1] === '/') {
      if (i > codeStart) out += transformCode(line.slice(codeStart, i));
      out += line.slice(i);
      return out;
    } else if (ch === '/' && i + 1 < len && line[i + 1] === '*') {
      if (i > codeStart) out += transformCode(line.slice(codeStart, i));
      const endIdx = line.indexOf('*/', i + 2);
      const j = endIdx === -1 ? len : endIdx + 2;
      out += line.slice(i, j);
      i = j;
      codeStart = i;
    } else {
      i += 1;
    }
  }
  if (codeStart < len) out += transformCode(line.slice(codeStart));
  return out;
}

function applyOverlayToSingleLine(baseLine, lineIdx, state) {
  let line = String(baseLine);

  const transformCode = (code) => {
    let seg = code;

    // 1. Struct field deref labels: e.g. *(uint64_t *)(ptr + 0x18) or *(int *)(ptr - 0x10) or ptr->field_18
    if (state.structFields.size > 0) {
      for (const [key, fieldLabel] of state.structFields.entries()) {
        const sep = key.indexOf(':');
        if (sep <= 0) continue;
        const baseVar = key.slice(0, sep);
        const offNum = Number(key.slice(sep + 1));
        if (!Number.isFinite(offNum)) continue;
        const absOff = Math.abs(offNum);
        const hexPat = hexPatternCaseInsensitive(absOff);
        const signPat = offNum < 0 ? '-' : '\\+';
        const escVar = escapeRegExp(baseVar);
        const label = `${baseVar}->${fieldLabel}`;
        // Rewrite *(T *)(baseVar +/- 0x18) -> baseVar->fieldLabel
        const derefRe = new RegExp(
          `\\*[ \\t]*\\([^()]+\\*[ \\t]*\\)[ \\t]*\\([ \\t]*${escVar}[ \\t]*${signPat}[ \\t]*(?:${hexPat}|${absOff})[ \\t]*\\)`,
          'g'
        );
        seg = seg.replace(derefRe, () => label);
        // Rewrite baseVar->field_18 (positive) or baseVar->field_neg_18 (negative, no collision)
        const hexDigits = absOff.toString(16).replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`);
        const fieldToken = offNum < 0 ? `field_(?:neg_|m)${hexDigits}` : `field_${hexDigits}`;
        const defaultFieldRe = new RegExp(`\\b${escVar}->${fieldToken}\\b`, 'g');
        seg = seg.replace(defaultFieldRe, () => label);
      }
    }

    // 2. Shifted pointer ADJ(p)->member projection (§15.4 Path A-1)
    if (state.shiftedPtrs.size > 0) {
      for (const [varName, spec] of state.shiftedPtrs.entries()) {
        const escVar = escapeRegExp(varName);
        if (spec.declType && lineIdx === 0) {
          const paramRe = new RegExp(`\\b(?:void[ \\t]*\\*|uint64_t|int64_t|uintptr_t)[ \\t]+${escVar}\\b`);
          const shiftedDecl = `${spec.declType} *__shifted(${spec.declType}, 0x${Math.abs(spec.shiftOffset || 0).toString(16)}) ${varName}`;
          seg = seg.replace(paramRe, () => shiftedDecl);
        }
        if (spec.memberName && Number.isFinite(spec.rawAccessOffset)) {
          const off = spec.rawAccessOffset;
          const sign = off < 0 ? '-' : '\\+';
          const absOff = Math.abs(off);
          const hexPat = hexPatternCaseInsensitive(absOff);
          const shiftedDerefRe = new RegExp(
            `\\*[ \\t]*\\([^()]+\\*[ \\t]*\\)[ \\t]*\\([ \\t]*${escVar}[ \\t]*${sign}[ \\t]*(?:${hexPat}|${absOff})[ \\t]*\\)`,
            'g'
          );
          const adjLabel = `ADJ(${varName})->${spec.memberName}`;
          seg = seg.replace(shiftedDerefRe, () => adjLabel);
        }
      }
    }

    // 3. Type overrides on declarations (e.g. `int64_t x0` -> `Player *x0`, never `b * x0`)
    if (state.typeOverrides.size > 0) {
      for (const [sym, newType] of state.typeOverrides.entries()) {
        const escSym = escapeRegExp(sym);
        const declRe = new RegExp(
          `(^|[({,;])([ \\t]*)((?:(?:const|unsigned|signed|struct|union|enum)[ \\t]+){0,4}[A-Za-z_][A-Za-z0-9_]*)(?:[ \\t]*\\*(?:[ \\t]*\\*){0,7}[ \\t]*|[ \\t]+)(?=${escSym}\\b)`,
          'g'
        );
        seg = seg.replace(declRe, (full, prefix, indent, typeToken) => {
          const trimmed = typeToken.trim();
          if (CONTROL_KEYWORDS.has(trimmed)) {
            return full;
          }
          const formatted = newType.endsWith('*') ? `${newType}` : `${newType} `;
          return `${prefix}${indent}${formatted}`;
        });
      }
    }

    // 4. Identifier renames (single-pass token replacement, skipping struct/object member names after -> or .)
    if (state.renames.size > 0) {
      seg = seg.replace(IDENT_RE, (tok, offset, str) => {
        if (!state.renames.has(tok)) return tok;
        let k = offset - 1;
        while (k >= 0 && (str[k] === ' ' || str[k] === '\t')) k -= 1;
        if (k >= 0 && str[k] === '.') return tok;
        if (k >= 1 && str[k] === '>' && str[k - 1] === '-') return tok;
        return state.renames.get(tok);
      });
    }

    // 5. Display hints (Enum / Bitmask / Hex / Dec / Sign flip) with word boundaries
    if (state.displayHints.size > 0) {
      for (const [key, hint] of state.displayHints.entries()) {
        if (hint.lineIndex !== undefined && hint.lineIndex !== lineIdx) continue;
        let lit = null;
        let num = NaN;
        if (hint.literalText !== undefined && hint.literalText !== null && hint.literalText !== '') {
          lit = String(hint.literalText);
          num = hint.numericValue !== undefined ? Number(hint.numericValue) : Number(lit);
        } else if (key.startsWith(`L${lineIdx}:`)) {
          lit = key.slice(`L${lineIdx}:`.length);
          num = hint.numericValue !== undefined ? Number(hint.numericValue) : Number(lit);
        }
        if (!lit) continue;
        const replacement = formatDisplayHint(num, hint);
        if (replacement) {
          const litRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(lit)}(?![A-Za-z0-9_])`);
          seg = seg.replace(litRe, () => replacement);
        }
      }
    }

    return seg;
  };

  line = replaceCodeSegments(line, transformCode);

  // 6. Inline comment (appended on same line — preserves line count & line index 0-diff)
  const comment = state.comments.get(lineIdx) ?? state.comments.get(String(lineIdx));
  if (comment) {
    const cleanComment = String(comment).replace(/[\r\n]+/g, ' ').trim();
    if (cleanComment) {
      line = `${line}  // ${cleanComment}`;
    }
  }

  return line;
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

  const projectedLines = new Array(baseLines.length);
  for (let i = 0; i < baseLines.length; i++) {
    projectedLines[i] = applyOverlayToSingleLine(baseLines[i], i, state);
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
    for (let i = 0; i < this.baseLines.length; i++) {
      const line = String(this.baseLines[i]);
      const seen = new Set();
      let m;
      IDENT_RE.lastIndex = 0;
      while ((m = IDENT_RE.exec(line)) !== null) {
        const tok = m[0];
        if (!seen.has(tok)) {
          seen.add(tok);
          let set = this.symbolLineIndex.get(tok);
          if (!set) {
            set = new Set();
            this.symbolLineIndex.set(tok, set);
          }
          set.add(i);
        }
      }
    }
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
        this.projectedLines[idx] = applyOverlayToSingleLine(this.baseLines[idx], idx, state);
        touched.push(idx);
      }
    }
    this.revision += 1;
    this.lastTouchedLines = touched;
    return touched;
  }

  setRename(oldName, newName) {
    if (newName === null || newName === undefined || newName === oldName) {
      this.renames.delete(oldName);
    } else {
      this.renames.set(oldName, String(newName));
    }
    const lines = this.symbolLineIndex.get(oldName) || [];
    return this._reprojectLines(lines);
  }

  setTypeOverride(sym, newType) {
    if (!newType) this.typeOverrides.delete(sym);
    else this.typeOverrides.set(sym, String(newType));
    const lines = this.symbolLineIndex.get(sym) || [];
    return this._reprojectLines(lines);
  }

  setStructFieldLabel(baseVar, offset, fieldName) {
    const key = `${baseVar}:${offset}`;
    if (!fieldName) this.structFields.delete(key);
    else this.structFields.set(key, String(fieldName));
    const lines = this.symbolLineIndex.get(baseVar) || [];
    return this._reprojectLines(lines);
  }

  setComment(lineIndex, commentText) {
    const idx = Number(lineIndex);
    if (!commentText) this.comments.delete(idx);
    else this.comments.set(idx, String(commentText));
    return this._reprojectLines([idx]);
  }

  setDisplayHint(lineIndex, literalText, hint) {
    const idx = Number(lineIndex);
    const litStr = String(literalText);
    const key = `L${idx}:${litStr}`;
    if (!hint) this.displayHints.delete(key);
    else {
      const numericValue = hint.numericValue !== undefined ? hint.numericValue : Number(litStr);
      this.displayHints.set(key, { ...hint, lineIndex: idx, literalText: litStr, numericValue });
    }
    return this._reprojectLines([idx]);
  }

  setShiftedPtr(varName, spec) {
    if (!spec) this.shiftedPtrs.delete(varName);
    else this.shiftedPtrs.set(varName, { ...spec });
    const lines = this.symbolLineIndex.get(varName) || [];
    return this._reprojectLines(lines);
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
