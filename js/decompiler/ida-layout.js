/**
 * IDA-style view: declaration hygiene, grouping, and layout polish (Lane L8).
 *
 * Operates on a single function's structured record list `recs`
 * (`sigRec`, `{`, body..., `}`) and returns a new record list only when a
 * safe, semantics-preserving layout improvement was made; otherwise `null`.
 *
 * Responsibilities:
 *  1. Remove unused local declarations (uninitialized or pure literal-constant
 *     initialized scalars/pointers; never arrays, side-effecting initializers,
 *     static/extern/volatile, or function pointers).
 *  2. Group homogeneous simple declarations of the same type (and identical
 *     trailing comment, or no comment) up to `maxVarsPerLine` (default 4),
 *     strictly preserving C pointer declarator syntax (`int *p, *q;`).
 *  3. Hoist uninitialized top-level declarations to the function header,
 *     place exactly one blank line between declarations and executable body,
 *     normalize blank lines (collapse multiples, trim after `{` / before `}`),
 *     vertically align trailing comments in the declaration block, and remove
 *     redundant standalone empty `;` statements without breaking loops/labels.
 */

const KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'return',
  'break', 'continue', 'goto', 'sizeof', 'typeof', 'typedef', 'asm', '__asm',
  '__asm__',
]);

const KNOWN_TYPES = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'bool', '_Bool',
  'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t',
  'uint8', 'uint16', 'uint32', 'uint64', 'int8', 'int16', 'int32', 'int64',
  '__int8', '__int16', '__int32', '__int64', '__int128',
  '_BYTE', '_WORD', '_DWORD', '_QWORD', '_OWORD', '_UNKNOWN',
  'BOOL', 'BYTE', 'WORD', 'DWORD', 'QWORD', 'PVOID', 'LPVOID', 'HANDLE',
  'FILE', 'va_list', 'id', 'SEL', 'IMP', 'Class',
]);

const TYPE_SPEC_MODIFIERS = new Set([
  'const', 'volatile', 'restrict', '__restrict', '__restrict__',
  'static', 'extern', 'register', 'auto',
  'unsigned', 'signed', 'short', 'long',
]);

const PROTECTED_STORAGE = /\b(?:static|extern|volatile|register|typedef)\b/;
const PREPROC_RE = /^#\s*(?:if|ifdef|ifndef|elif|else|endif|define|undef|pragma|include)\b/;
const INLINE_ASM_RE = /\b(?:__asm__|__asm|asm)\b/;
const LABEL_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|case\b[^:]*|default)\s*:$/;
const BRACELESS_CTRL_RE = /^(?:(?:\}\s*)?(?:else\s+if|if|while|for|switch)\s*\(.*\)|(?:\}\s*)?else|do)$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PURE_LITERAL_RE = /^(?:[+-]?\s*(?:0[xX][0-9A-Fa-f]+|0[bB][01]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)(?:[uUlLfF]{0,3})?|NULL|nullptr|true|false)$/;

const cloneRec = (r) => ({
  ...r,
  lits: Array.isArray(r.lits) ? [...r.lits] : [],
  code: typeof r.code === 'string' ? r.code : '',
  cmt: typeof r.cmt === 'string' ? r.cmt : '',
  indent: Number.isInteger(r.indent) ? r.indent : 0,
  blank: Boolean(r.blank) || ((typeof r.code !== 'string' || r.code.trim() === '') && (!r.cmt || r.cmt.trim() === '')),
});

const unmask = (code, lits) => (Array.isArray(lits) && lits.length
  ? code.replace(/__hexlit(\d+)__/g, (_, i) => lits[Number(i)] ?? '')
  : code);

function splitTop(str, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function normSpaces(s) {
  return s.trim().replace(/\s+/g, ' ');
}

/**
 * Parses a top-level local variable declaration statement.
 * Returns null if the line is not a recognized local declaration.
 */
function parseLocalDecl(rec) {
  if (rec.blank) return null;
  const code = rec.code.trim();
  if (!code.endsWith(';') || code === ';') return null;
  if (/[{}]/.test(code) && !/=\s*\{[^;]*\};$/.test(code)) return null;
  const firstWord = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(code)?.[1];
  if (!firstWord || KEYWORDS.has(firstWord)) return null;

  const withoutSemi = code.slice(0, -1).trim();

  // Tokenize leading type-specifier sequence
  const tokens = withoutSemi.match(/struct\s+[A-Za-z_][A-Za-z0-9_]*|union\s+[A-Za-z_][A-Za-z0-9_]*|enum\s+[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*|\*+|[^A-Za-z0-9_\s*]+/g);
  if (!tokens || tokens.length < 2) return null;

  let idx = 0;
  const specTokens = [];
  let hasKnownOrTag = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (TYPE_SPEC_MODIFIERS.has(tok)) {
      specTokens.push(tok);
      idx++;
      continue;
    }
    if (/^(?:struct|union|enum)\s+/.test(tok)) {
      specTokens.push(normSpaces(tok));
      hasKnownOrTag = true;
      idx++;
      continue;
    }
    if (KNOWN_TYPES.has(tok)) {
      specTokens.push(tok);
      hasKnownOrTag = true;
      idx++;
      continue;
    }
    // Custom typedef name (only if no base type seen yet and followed by declarator)
    if (!hasKnownOrTag && IDENT_RE.test(tok) && !KEYWORDS.has(tok) && idx + 1 < tokens.length) {
      const next = tokens[idx + 1];
      if (IDENT_RE.test(next) || (next.startsWith('*') && rec.kind === 'decl')) {
        specTokens.push(tok);
        hasKnownOrTag = true;
        idx++;
        continue;
      }
    }
    break;
  }

  if (!specTokens.length) return null;
  // Reject `unsigned` / `const` alone without a declarator
  if (idx >= tokens.length) return null;
  // Require a known type, tag type, or explicit decl kind if next token is `*`
  if (!hasKnownOrTag && !specTokens.some((t) => t === 'unsigned' || t === 'signed' || t === 'short' || t === 'long')) {
    return null;
  }

  // Reconstruct exact offset in `withoutSemi` after specTokens
  let pos = 0;
  for (let i = 0; i < idx; i++) {
    const t = tokens[i];
    const re = new RegExp(t.replace(/\s+/g, '\\s+'));
    const m = re.exec(withoutSemi.slice(pos));
    if (!m) return null;
    pos += m.index + m[0].length;
  }
  const rest = withoutSemi.slice(pos).trim();
  if (!rest) return null;

  const baseType = normSpaces(specTokens.join(' '));
  const isProtected = PROTECTED_STORAGE.test(baseType);

  // Function pointer declaration like `void (*fn)(int)` -> keep as opaque decl
  if (/^\*?\s*\(\s*\*/.test(rest)) {
    return {
      baseType,
      isProtected: true,
      isOpaque: true,
      hasInit: /=/.test(rest),
      declarators: [],
    };
  }

  const rawParts = splitTop(rest, ',').map((p) => p.trim());
  if (!rawParts.length || rawParts.some((p) => !p)) return null;

  const declarators = [];
  for (const part of rawParts) {
    // Split optional `= init` at top level
    const eqParts = splitTop(part, '=');
    if (eqParts.length > 2) return null;
    const lhs = eqParts[0].trim();
    const init = eqParts.length === 2 ? eqParts[1].trim() : null;
    if (eqParts.length === 2 && !init) return null;

    // Parse leading pointer stars (reject post-star qualifiers like `* const p` from merging)
    const dm = /^(\*+)?\s*([A-Za-z_][A-Za-z0-9_]*)(\s*\[[^\]]*\](?:\s*\[[^\]]*\])*)?$/.exec(lhs);
    if (!dm) {
      // Could be `* const p` or complex declarator: treat entire declaration as opaque
      if (/^\*/.test(lhs) && /\b(?:const|volatile|restrict)\b/.test(lhs)) {
        return {
          baseType,
          isProtected: true,
          isOpaque: true,
          hasInit: init !== null || rawParts.some((p) => splitTop(p, '=').length > 1),
          declarators: [],
        };
      }
      return null;
    }

    const stars = dm[1] || '';
    const name = dm[2];
    const arraySuffix = dm[3] ? dm[3].replace(/\s+/g, '') : '';
    if (KEYWORDS.has(name)) return null;

    declarators.push({
      stars,
      name,
      arraySuffix,
      init,
    });
  }

  return {
    baseType,
    isProtected,
    isOpaque: false,
    hasInit: declarators.some((d) => d.init !== null),
    declarators,
  };
}

function formatDecl(baseType, declarators) {
  const items = declarators.map((d) => {
    const core = `${d.stars}${d.name}${d.arraySuffix}`;
    return d.init !== null ? `${core} = ${d.init}` : core;
  });
  return `${baseType} ${items.join(', ')};`;
}

function containsIdent(code, name) {
  const re = new RegExp(`(?<![0-9A-Za-z_])${name}(?![0-9A-Za-z_])`);
  return re.test(code);
}

function countBraces(code) {
  let delta = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') delta++;
    else if (code[i] === '}') delta--;
  }
  return delta;
}

function findFunctionBounds(recs) {
  if (!Array.isArray(recs) || recs.length < 3) return null;

  let sigIdx = -1;
  for (let i = 0; i < recs.length; i++) {
    if (!recs[i].blank) { sigIdx = i; break; }
  }
  if (sigIdx < 0) return null;
  const sig = recs[sigIdx];
  if (sig.code === '{' || sig.code === '}' || PREPROC_RE.test(sig.code)) return null;
  if (sig.kind !== 'sig' && !/\)\s*$/.test(sig.code.trim())) return null;

  let openIdx = -1;
  for (let i = sigIdx + 1; i < recs.length; i++) {
    if (!recs[i].blank) { openIdx = i; break; }
  }
  if (openIdx < 0 || recs[openIdx].code.trim() !== '{') return null;

  let closeIdx = -1;
  for (let i = recs.length - 1; i > openIdx; i--) {
    if (!recs[i].blank) { closeIdx = i; break; }
  }
  if (closeIdx <= openIdx || recs[closeIdx].code.trim() !== '}') return null;
  if (recs[closeIdx].indent !== recs[openIdx].indent) return null;

  // Verify brace balance inside (openIdx, closeIdx)
  let depth = 1;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const r = recs[i];
    if (r.blank) continue;
    if (PREPROC_RE.test(r.code.trim()) || INLINE_ASM_RE.test(r.code)) return null;
    depth += countBraces(r.code);
    if (depth <= 0) return null; // premature closing brace -> multi-function or malformed
  }
  if (depth !== 1) return null;

  return { sigIdx, openIdx, closeIdx };
}

function isPureLiteralInit(init) {
  return typeof init === 'string' && PURE_LITERAL_RE.test(init.trim());
}

function canRemoveDeclarator(declInfo, d) {
  if (declInfo.isProtected || declInfo.isOpaque) return false;
  if (d.arraySuffix) return false;
  if (d.init !== null && !isPureLiteralInit(d.init)) return false;
  return true;
}

function isSimpleGroupableDecl(declInfo) {
  if (!declInfo || declInfo.isProtected || declInfo.isOpaque || declInfo.hasInit) return false;
  if (!declInfo.declarators.length) return false;
  if (declInfo.declarators.some((d) => d.arraySuffix || d.init !== null)) return false;
  const firstStars = declInfo.declarators[0].stars;
  if (declInfo.declarators.some((d) => d.stars !== firstStars)) return false;
  return true;
}

function recordsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (Boolean(x.blank) !== Boolean(y.blank)) return false;
    if ((x.indent ?? 0) !== (y.indent ?? 0)) return false;
    if ((x.code ?? '') !== (y.code ?? '')) return false;
    if ((x.cmt ?? '') !== (y.cmt ?? '')) return false;
  }
  return true;
}

/**
 * Polishes declarations, blank lines, empty statements, and declaration comment
 * alignment for a single function's record array.
 *
 * @param {Array<object>} recs - Function record sequence (`sigRec`, `{`, body..., `}`).
 * @param {object} [options]
 * @param {number} [options.maxVarsPerLine=4] - Maximum variables grouped per declaration line.
 * @param {number} [options.bodyIndent] - Expected indentation level of top-level body lines.
 * @returns {Array<object>|null} New record list if modified, or `null` if unchanged / unsupported.
 */
export function polishLayout(recs, options = {}) {
  if (!Array.isArray(recs) || recs.length < 3) return null;
  if (recs.some((r) => !r || typeof r !== 'object')) return null;

  const cloned = recs.filter((r) => !r.removed).map(cloneRec);
  const bounds = findFunctionBounds(cloned);
  if (!bounds) return null;

  const { sigIdx, openIdx, closeIdx } = bounds;
  const bodyIndent = Number.isInteger(options.bodyIndent)
    ? options.bodyIndent
    : cloned[openIdx].indent + 1;
  const maxVarsPerLine = Number.isInteger(options.maxVarsPerLine) && options.maxVarsPerLine >= 1
    ? options.maxVarsPerLine
    : 4;

  let body = cloned.slice(openIdx + 1, closeIdx);

  // 1. Remove redundant standalone empty `;` statements in body
  body = removeRedundantEmptyStatements(body);

  // 2. Parse top-level declarations and remove unused simple local declarations
  body = removeUnusedDeclarations(body, bodyIndent);

  // 3. Hoist uninitialized top-level declarations to the top declaration block
  //    and split body into [topDecls, execBody]
  const { topDecls, execBody } = partitionAndHoistDecls(body, bodyIndent);

  // 4. Safely group homogeneous declarations (same type, pointer depth, and comment)
  const groupedDecls = groupDeclarations(topDecls, maxVarsPerLine);

  // 5. Vertically align trailing comments within the declaration block
  alignDeclComments(groupedDecls, options);

  // 6. Normalize blank lines inside execBody and assemble with exact 1 blank line
  //    between declaration block and executable body
  const cleanExec = normalizeBlankLines(options?.elideBraces ? elideSingleStmtBraces(execBody) : execBody);
  const finalBody = [];
  if (groupedDecls.length) {
    finalBody.push(...groupedDecls);
    if (cleanExec.length) {
      finalBody.push({
        src: null,
        indent: bodyIndent,
        code: '',
        lits: [],
        cmt: '',
        kind: 'blank',
        blank: true,
      });
    }
  }
  finalBody.push(...cleanExec);

  const result = [
    ...cloned.slice(0, sigIdx),
    cloned[sigIdx],
    cloned[openIdx],
    ...finalBody,
    cloned[closeIdx],
    ...cloned.slice(closeIdx + 1),
  ];

  if (recordsEqual(recs, result)) return null;
  return result;
}

function removeRedundantEmptyStatements(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (!r.blank && r.code.trim() === ';' && !r.cmt.trim()) {
      // Find previous non-blank record
      let prev = null;
      for (let p = out.length - 1; p >= 0; p--) {
        if (!out[p].blank) { prev = out[p]; break; }
      }
      // Find next non-blank record
      let next = null;
      for (let n = i + 1; n < body.length; n++) {
        if (!body[n].blank) { next = body[n]; break; }
      }
      const prevCode = prev ? prev.code.trim() : '';
      const nextCode = next ? next.code.trim() : '';

      // Keep `;` if it is the empty body of a braceless control statement
      if (prev && BRACELESS_CTRL_RE.test(prevCode)) {
        out.push(r);
        continue;
      }
      // Keep `;` if it follows a label/case/default right before `}` (or end of block)
      if (prev && LABEL_RE.test(prevCode) && (!next || nextCode.startsWith('}'))) {
        out.push(r);
        continue;
      }
      // Otherwise redundant standalone `;` -> drop
      continue;
    }
    out.push(r);
  }
  return out;
}

function removeUnusedDeclarations(body, bodyIndent) {
  let current = body.slice();
  // Fixed-point loop in case removing an unused decl wasn't needed elsewhere
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    const nextBody = [];
    for (let i = 0; i < current.length; i++) {
      const r = current[i];
      if (r.blank || r.indent !== bodyIndent) {
        nextBody.push(r);
        continue;
      }
      const info = parseLocalDecl(r);
      if (!info || info.isProtected || info.isOpaque || !info.declarators.length) {
        nextBody.push(r);
        continue;
      }

      const kept = [];
      for (const d of info.declarators) {
        if (!canRemoveDeclarator(info, d)) {
          kept.push(d);
          continue;
        }
        // Check if referenced in any other non-blank record in the function body
        let used = false;
        for (let j = 0; j < current.length; j++) {
          if (j === i || current[j].blank) continue;
          if (containsIdent(current[j].code, d.name)) {
            used = true;
            break;
          }
        }
        // Also check if referenced by another declarator on the SAME line
        if (!used) {
          for (const other of info.declarators) {
            if (other === d) continue;
            if (other.init && containsIdent(other.init, d.name)) {
              used = true;
              break;
            }
          }
        }
        if (used) kept.push(d);
        else changed = true;
      }

      if (kept.length === info.declarators.length) {
        nextBody.push(r);
      } else if (kept.length > 0) {
        nextBody.push({ ...r, code: formatDecl(info.baseType, kept) });
      }
      // If kept.length === 0, the entire declaration line is dropped
    }
    current = nextBody;
    if (!changed) break;
  }
  return current;
}

function partitionAndHoistDecls(body, bodyIndent) {
  // First, identify the contiguous leading declaration block (ignoring blank lines)
  const topDecls = [];
  const declaredNames = new Set();
  let execStart = 0;

  while (execStart < body.length) {
    const r = body[execStart];
    if (r.blank) {
      execStart++;
      continue;
    }
    if (r.indent === bodyIndent && parseLocalDecl(r)) {
      const info = parseLocalDecl(r);
      topDecls.push(r);
      for (const d of info.declarators) declaredNames.add(d.name);
      execStart++;
      continue;
    }
    break;
  }

  // Scan the remaining executable body for safe hoistable uninitialized top-level decls
  const execBody = [];
  for (let i = execStart; i < body.length; i++) {
    const r = body[i];
    if (!r.blank && r.indent === bodyIndent) {
      const info = parseLocalDecl(r);
      if (
        info &&
        !info.isProtected &&
        !info.isOpaque &&
        !info.hasInit &&
        info.declarators.length > 0 &&
        info.declarators.every((d) => !d.arraySuffix && !declaredNames.has(d.name))
      ) {
        topDecls.push(r);
        for (const d of info.declarators) declaredNames.add(d.name);
        continue;
      }
    }
    execBody.push(r);
  }

  return { topDecls, execBody };
}

function groupDeclarations(topDecls, maxVarsPerLine) {
  if (topDecls.length < 2) return topDecls;

  // Assign each groupable declaration to a bucket keyed by (baseType, stars, cmt)
  // anchored at the FIRST appearance of that bucket so no declaration ever moves later.
  const buckets = new Map(); // key -> { firstIdx, baseType, stars, cmt, templateRec, decls: [] }
  const slots = [];

  for (let i = 0; i < topDecls.length; i++) {
    const r = topDecls[i];
    const info = parseLocalDecl(r);
    if (!isSimpleGroupableDecl(info)) {
      slots.push({ type: 'single', rec: r });
      continue;
    }
    const stars = info.declarators[0].stars;
    const cmtNorm = r.cmt.trim();
    const key = `${info.baseType}\0${stars}\0${cmtNorm}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        baseType: info.baseType,
        stars,
        cmt: cmtNorm,
        templateRec: r,
        declarators: [],
      };
      buckets.set(key, bucket);
      slots.push({ type: 'bucket', bucket });
    }
    bucket.declarators.push(...info.declarators);
  }

  const out = [];
  for (const slot of slots) {
    if (slot.type === 'single') {
      out.push(slot.rec);
      continue;
    }
    const { baseType, cmt, templateRec, declarators } = slot.bucket;
    for (let i = 0; i < declarators.length; i += maxVarsPerLine) {
      const chunk = declarators.slice(i, i + maxVarsPerLine);
      out.push({
        ...templateRec,
        code: formatDecl(baseType, chunk),
        cmt,
        kind: templateRec.kind ?? 'decl',
      });
    }
  }
  return out;
}

function alignDeclComments(decls, options = {}) {
  if (options?.alignComments === false) return;
  const commented = decls.filter((r) => !r.blank && r.code.trim() && r.cmt.trim());
  if (commented.length < 2) return;

  let maxCodeLen = 0;
  for (const r of commented) {
    const len = unmask(r.code, r.lits).length;
    if (len > maxCodeLen) maxCodeLen = len;
  }

  const targetCol = maxCodeLen + 2;
  for (const r of commented) {
    const codeLen = unmask(r.code, r.lits).length;
    const gap = Math.max(2, targetCol - codeLen);
    // recToLine adds 1 space between code and cmt, so pad cmt with (gap - 1) leading spaces
    r.cmt = `${' '.repeat(gap - 1)}${r.cmt.trim()}`;
  }
}


const CTRL_HEADER_RE = /^(?:if\s*\(.*\)|else\s+if\s*\(.*\)|else|while\s*\(.*\)|for\s*\(.*\))$/;
const NESTED_OR_UNSAFE_STMT_RE = /^(?:if|else|while|for|do|switch|case|default)\b|^[A-Za-z_][A-Za-z0-9_]*\s*:/;

function isSimpleSingleStmt(r) {
  if (!r || r.blank || r.removed) return false;
  const c = r.code.trim();
  if (!c || c === '{' || c === '}') return false;
  if (c.includes('{') || c.includes('}')) return false;
  if (NESTED_OR_UNSAFE_STMT_RE.test(c)) return false;
  if (r.kind === 'decl' || parseSimpleDecl(c)) return false;
  return c.endsWith(';');
}

function elideSingleStmtBraces(body) {
  let cur = body;
  for (let pass = 0; pass < 3; pass++) {
    const out = [];
    let changed = false;
    for (let i = 0; i < cur.length; i++) {
      const r = cur[i];
      if (!r || r.blank) { out.push(r); continue; }
      const c = r.code.trim();
      // Allman style: header / { / singleStmt / }
      if (CTRL_HEADER_RE.test(c) && i + 3 < cur.length
          && !cur[i + 1].blank && cur[i + 1].code.trim() === '{' && cur[i + 1].indent === r.indent
          && isSimpleSingleStmt(cur[i + 2]) && cur[i + 2].indent === r.indent + 1
          && !cur[i + 3].blank && cur[i + 3].code.trim() === '}' && cur[i + 3].indent === r.indent) {
        out.push(r);
        out.push(cur[i + 2]);
        i += 3;
        changed = true;
        continue;
      }
      // K&R style: header { / singleStmt / }
      if (c.endsWith('{') && i + 2 < cur.length) {
        const hdr = c.slice(0, -1).trim();
        if (CTRL_HEADER_RE.test(hdr)
            && isSimpleSingleStmt(cur[i + 1]) && cur[i + 1].indent === r.indent + 1
            && !cur[i + 2].blank && cur[i + 2].code.trim() === '}' && cur[i + 2].indent === r.indent) {
          out.push({ ...r, code: hdr });
          out.push(cur[i + 1]);
          i += 2;
          changed = true;
          continue;
        }
      }
      out.push(r);
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

function normalizeBlankLines(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (r.blank) {
      // Drop leading blank lines (immediately after function `{` or decl separator)
      if (!out.length) continue;
      // Collapse consecutive blank lines
      if (out[out.length - 1].blank) continue;
      // Drop blank line immediately after `{`
      if (out[out.length - 1].code.trim().endsWith('{')) continue;
      // Drop blank line immediately before `}` (or trailing blank lines before function `}`)
      let nextNonBlank = null;
      for (let n = i + 1; n < body.length; n++) {
        if (!body[n].blank) { nextNonBlank = body[n]; break; }
      }
      if (!nextNonBlank || nextNonBlank.code.trim().startsWith('}')) continue;
      out.push(r);
    } else {
      out.push(r);
    }
  }
  return out;
}
