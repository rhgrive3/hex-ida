/**
 * Clean View Decompiler Presentation Module.
 *
 * Pure, deterministic post-decompile presentation pass that:
 *  1. Hides fixed-width primitive / `id` typedef preludes while keeping recovered `typedef struct ...` definitions.
 *  2. Conservatively and soundly elides dead stack spill assignments (`var_XX = <pure>;`) and unused local declarations.
 *  3. Conservatively folds ARM64 callee-saved register prologue/epilogue stack spill save/restore pairs.
 *  4. Delegates ObjC / Swift / ARC / 4-ABI symbol demangling to `refineAppleSwiftDecompile`.
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/`.
 */

import { refineAppleSwiftDecompile } from './apple-arc-swift-pass.js';
import {
  HEX_CV_FLAG_HIDE_TYPEDEF_PRELUDE,
  HEX_CV_FLAG_ELIDE_DEAD_SPILLS,
  HEX_CV_FLAG_FOLD_CALLEE_SAVED,
  HEX_CV_FLAG_REFINE_APPLE_SWIFT,
  HEX_CV_FLAG_COLLAPSE_DUP_ASM,
  HEX_CV_FLAG_USES_LINE_OBJECTS,
  HEX_CV_FLAG_APPLE_FOLD_ARC,
  HEX_CV_FLAG_APPLE_REWRITE_OBJC,
  HEX_CV_FLAG_APPLE_DEMANGLE,
  HEX_CV_FLAG_APPLE_ANNOTATE_SWIFT,
  HEX_CV_FLAG_APPLE_LINE_BY_LINE,
  isTypedefPreludeLineWasm,
  runCleanViewWasm,
} from './clean-view-wasm-bridge.js';

const PRELUDE_TYPEDEF_ALIASES = new Set([
  'uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32', 'uint64', 'int64',
  'uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'int32_t', 'uint64_t', 'int64_t',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t', 'ptrdiff_t',
  'uint128', 'int128', 'vector128',
  'u8', 'u16', 'u32', 'u64', 's8', 's16', 's32', 's64', 'i8', 'i16', 'i32', 'i64',
  'BYTE', 'WORD', 'DWORD', 'QWORD', 'BOOL', '_BOOL', 'bool',
  'id', 'SEL', 'Class', 'IMP',
]);

const PRIMITIVE_TYPEDEF_RHS_RE = /^(?:(?:signed|unsigned)\s+)?(?:char|short(?:\s+int)?|int|long(?:\s+int)?|long\s+long(?:\s+int)?|__int128|float|double|long\s+double|__[A-Za-z0-9_]+__)$|^void\s*\*$/;
const TYPEDEF_COMPOUND_RE = /\b(?:struct|union|enum)\b/;
const TYPEDEF_VOID_ID_RE = /^typedef\s+void\s*\*\s*id\s*;$/;
const TYPEDEF_ALIAS_RE = /^typedef\s+(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/;
const MULTI_WS_RE = /\s+/g;

const VAR_NAME_RE = /^var_[0-9A-Za-z_]+$/;
const VAR_TOKEN_RE = /\b(var_[0-9A-Za-z_]+)\b/g;

const LOCAL_DECL_RE = /^\s*(?!return\b|goto\b|break\b|continue\b|case\b|else\b|typedef\b|delete\b|struct\b|union\b|enum\b)(?:(?:const|register|static|unsigned|signed|long|short)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+\s*|\s+)(var_[0-9A-Za-z_]+)\s*;\s*$/;
const ANY_LOCAL_DECL_RE = /^\s*(?!return\b|goto\b|break\b|continue\b|case\b|else\b|typedef\b|delete\b|struct\b|union\b|enum\b)(?:(?:const|register|static|unsigned|signed|long|short)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+\s*|\s+)[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]*\])?\s*;\s*$/;
const SPILL_ASSIGN_RE = /^\s*(var_[0-9A-Za-z_]+)\s*=(?!=)\s*([^;]+);\s*$/;

const CALL_IN_RHS_RE = /[A-Za-z_][\w:.$]*\s*\(/;
const INC_DEC_RE = /(\+\+|--)/;
const VOLATILE_RE = /\bvolatile\b/;

const CALLEE_SAVED_REGS = new Set([
  'x19', 'x20', 'x21', 'x22', 'x23', 'x24', 'x25', 'x26', 'x27', 'x28', 'x29', 'x30',
  'fp', 'lr',
  'd8', 'd9', 'd10', 'd11', 'd12', 'd13', 'd14', 'd15',
]);

const PROLOGUE_ONLY_CALLEE_SAVED_REGS = new Set([
  'x19', 'x20', 'x21', 'x22', 'x23', 'x24', 'x25', 'x26', 'x27', 'x28', 'x29', 'x30',
  'fp', 'lr',
]);

const STACK_PTR_TYPE_SRC = '(?:uint64(?:_t)?|int64(?:_t)?|uintptr_t|double)\\s*\\*';
const KNOWN_SCALAR_TYPE_SRC = '(?:(?:const|volatile)\\s+)*(?:(?:unsigned|signed)\\s+(?:long\\s+long|long|short|int|char)|long\\s+long|long\\s+double|void|bool|_Bool|char|short|int|long|float|double|u?int(?:8|16|32|64|128)(?:_t)?|u?intptr_t|s?size_t|id)';
const ANY_STACK_PTR_TYPE_SRC = `${KNOWN_SCALAR_TYPE_SRC}\\s*\\*+`;
const STACK_ADDR_SRC = '(?:\\(\\s*uintptr_t\\s*\\)\\s*)?(?:\\(\\s*sp\\s*\\)|\\bsp\\b)(?:\\s*([+-])\\s*(0x[0-9a-fA-F]+|\\d+))?';

const CALLEE_SAVE_RE = new RegExp(
  `^\\s*\\*\\s*\\(\\s*${STACK_PTR_TYPE_SRC}\\s*\\)\\s*\\(\\s*${STACK_ADDR_SRC}\\s*\\)\\s*=(?!=)\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*;\\s*$`
);
const CALLEE_RESTORE_RE = new RegExp(
  `^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*\\*\\s*\\(\\s*${STACK_PTR_TYPE_SRC}\\s*\\)\\s*\\(\\s*${STACK_ADDR_SRC}\\s*\\)\\s*;\\s*$`
);
const STACK_SLOT_REF_RE = new RegExp(
  `\\*\\s*\\(\\s*${ANY_STACK_PTR_TYPE_SRC}\\s*\\)\\s*\\(\\s*${STACK_ADDR_SRC}\\s*\\)`,
  'g'
);

const SP_TOKEN_RE = /\bsp\b/;
const SP_SELF_ADJUST_RE = /^\s*sp\s*(?:=\s*sp\s*[+-]|[+-]=)\s*([^;]+);\s*$/;
const SP_DECL_INIT_RE = /^\s*(?:(?:const|register|static|unsigned|signed|long|short)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+\s*|\s+)sp(?:\s*=(?!=)\s*([^;]+))?\s*;\s*$/;
const TYPE_BLOCK_HEAD_RE = /^\s*(?:typedef|struct|union|enum)\b/;
const BRACELESS_CTRL_RE = /^\s*(?:(?:\}\s*)?else(?:\s+if\s*\(.+\))?|(?:if|while|for|switch)\s*\(.+\)|do)\s*$/;
const RETURN_STMT_RE = /^\s*return(?:\s+[^;]+)?;\s*$/;
const SSA_CALLEE_SAVE_RE = /^\s*(local_[mp][0-9A-Fa-f]+)\s*=(?!=)\s*(local_(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5])))\s*;\s*$/;
const SSA_CALLEE_RESTORE_RE = /^\s*(local_(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5])))\s*=(?!=)\s*(local_[mp][0-9A-Fa-f]+)\s*;\s*$/;
const SIMPLE_LOCAL_DECL_NAME_RE = /^\s*(?!return\b|goto\b|break\b|continue\b|case\b|else\b|typedef\b|delete\b|struct\b|union\b|enum\b)(?:(?:const|register|static|unsigned|signed|long|short)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+\s*|\s+)([A-Za-z_][A-Za-z0-9_]*)\s*;\s*$/;
const LABEL_LINE_RE = /^[A-Za-z_][A-Za-z0-9_]*:$/;
function isCommentOnlyLine(nt) {
  let i = 0;
  const n = nt.length;
  while (i < n) {
    const ch = nt.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 13) { i++; continue; }
    if (ch === 47 /* / */ && i + 1 < n) {
      const next = nt.charCodeAt(i + 1);
      if (next === 47 /* / */) return true;
      if (next === 42 /* * */) {
        const end = nt.indexOf('*/', i + 2);
        if (end < 0) return false;
        i = end + 2;
        continue;
      }
    }
    return false;
  }
  return true;
}
const ADDR_PREFIX_RE = /(?<!&)&(?!&)\s*(?:\(\s*)*$/;
const LEADING_WS_RE = /^(\s*)/;
const X_W_REG_RE = /^[xw](19|2[0-8])$/;
const SIMD_REG_RE = /^[dsvqhb](8|9|1[0-5])$/;
const APPLE_LABEL_LINE_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*:|case\b[^:]*:|default\s*:)\s*$/;
// Zero false-negative pre-filter for refineAppleSwiftDecompile:
// matches any line that could trigger ARC fold, ObjC msgSend rewrite, Swift ABI annotation, or 4-ABI demangle.
const APPLE_SWIFT_OR_MANGLE_HINT_RE = /(?:objc_|swift_|\$[sSe]|_T0|_[ZR][A-Za-z0-9_$]|\?[A-Za-z0-9_@$?]|(?:^|[^A-Za-z0-9_$])Z(?:[NLT1-9]|GV|nw|na|dl|da))/;

const MAX_CACHE_ENTRIES = 256;
const REG_ALIAS_CACHE = new Map();
const REG_WRITE_RE_CACHE = new Map();
const REG_READ_MATCHER_CACHE = new Map();
const SSA_VAR_RE_CACHE = new Map();

function setBoundedCache(cache, key, value) {
  if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
  cache.set(key, value);
}

function getLineText(item) {
  return typeof item === 'string' ? item : String(item?.text ?? '');
}

function setLineText(item, newText) {
  if (typeof item === 'string') return newText;
  if (item.text === newText) return item;
  return { ...item, text: newText };
}

function stripCommentsPreservingStrings(line) {
  const slashIdx = line.indexOf('//');
  const blockIdx = line.indexOf('/*');
  if (slashIdx === -1 && blockIdx === -1) return line;
  let out = '';
  let inQuote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) {
        out += line[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      break;
    }
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Strips single-line comments, multi-line block comments, and string/char literal
 * contents across all lines so brace-depth and identifier scans ignore comments/strings.
 */
function sanitizeLinesForAnalysis(lines) {
  const len = lines.length;
  const sanitized = new Array(len);
  let inBlockComment = false;

  for (let idx = 0; idx < len; idx++) {
    const line = getLineText(lines[idx]);
    if (!inBlockComment) {
      const hasSlash = line.includes('/');
      const hasDq = line.includes('"');
      const hasSq = line.includes("'");
      if (!hasDq && !hasSq) {
        if (!hasSlash) {
          sanitized[idx] = line;
          continue;
        }
        const lineCommentIdx = line.indexOf('//');
        const blockCommentIdx = line.indexOf('/*');
        if (lineCommentIdx === -1 && blockCommentIdx === -1) {
          sanitized[idx] = line;
          continue;
        }
        if (blockCommentIdx === -1) {
          sanitized[idx] = line.slice(0, lineCommentIdx);
          continue;
        }
      }
    }

    let out = '';
    let inQuote = null;
    const lineLen = line.length;
    for (let i = 0; i < lineLen; i++) {
      const ch = line[i];
      if (inBlockComment) {
        if (ch === '*' && line[i + 1] === '/') {
          inBlockComment = false;
          out += ' ';
          i++;
        }
        continue;
      }
      if (inQuote) {
        if (ch === '\\' && i + 1 < lineLen) {
          i++;
        } else if (ch === inQuote) {
          out += ch;
          inQuote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        out += ch;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') {
        break;
      }
      if (ch === '/' && line[i + 1] === '*') {
        inBlockComment = true;
        out += ' ';
        i++;
        continue;
      }
      out += ch;
    }

    sanitized[idx] = out;
  }

  return sanitized;
}

const CAST_QUALIFIER_WORDS = new Set(['const', 'volatile', 'struct', 'union', 'enum', 'unsigned', 'signed', 'long', 'short']);
const CAST_PTR_QUALIFIERS = new Set(['const', 'volatile']);

function isSimpleCastTypeInner(inner) {
  const s = inner.trim();
  const n = s.length;
  if (n === 0) return false;
  let i = 0;
  let seenWord = false;
  let seenNonQual = false;
  let seenStar = false;
  while (i < n) {
    const ch = s.charCodeAt(i);
    if (ch <= 32) { i++; continue; }
    if (ch === 42 /* * */) {
      if (!seenWord) return false;
      seenStar = true;
      i++;
      continue;
    }
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
      const start = i++;
      while (i < n) {
        const c = s.charCodeAt(i);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) i++;
        else break;
      }
      const word = s.slice(start, i);
      if (seenStar) {
        if (!CAST_PTR_QUALIFIERS.has(word)) return false;
      } else {
        if (seenNonQual) return false;
        seenWord = true;
        if (!CAST_QUALIFIER_WORDS.has(word)) seenNonQual = true;
      }
      continue;
    }
    return false;
  }
  return seenWord;
}

function hasIndirectCallInRhs(rhs) {
  if (/\]\s*\(/.test(rhs)) return true;
  for (let i = 0; i < rhs.length; i++) {
    if (rhs[i] !== ')') continue;
    let k = i + 1;
    while (k < rhs.length && (rhs[k] === ' ' || rhs[k] === '\t')) k++;
    if (k >= rhs.length || rhs[k] !== '(') continue;
    let depth = 1;
    let j = i - 1;
    while (j >= 0 && depth > 0) {
      if (rhs[j] === ')') depth++;
      else if (rhs[j] === '(') depth--;
      j--;
    }
    if (depth !== 0) return true;
    const inner = rhs.slice(j + 2, i);
    if (!isSimpleCastTypeInner(inner)) return true;
  }
  return false;
}

function isPureSpillRhs(rhs) {
  if (!rhs || !rhs.trim()) return false;
  if (CALL_IN_RHS_RE.test(rhs)) return false;
  if (hasIndirectCallInRhs(rhs)) return false;
  if (INC_DEC_RE.test(rhs)) return false;
  if (VOLATILE_RE.test(rhs)) return false;
  if (rhs.includes('=')) return false;
  return true;
}

function parseStackOffset(sign, rawNum) {
  if (!rawNum) return 0;
  const parsed = (rawNum.charCodeAt(0) === 48 && (rawNum.charCodeAt(1) === 120 || rawNum.charCodeAt(1) === 88))
    ? parseInt(rawNum, 16)
    : parseInt(rawNum, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  const val = sign === '-' ? -parsed : parsed;
  return val === 0 ? 0 : val;
}

function getRegAliases(reg) {
  let aliases = REG_ALIAS_CACHE.get(reg);
  if (aliases) return aliases;

  if (reg === 'x29' || reg === 'w29' || reg === 'fp') {
    aliases = ['x29', 'w29', 'fp'];
  } else if (reg === 'x30' || reg === 'w30' || reg === 'lr') {
    aliases = ['x30', 'w30', 'lr'];
  } else if (X_W_REG_RE.test(reg)) {
    const num = reg.slice(1);
    aliases = [`x${num}`, `w${num}`];
  } else if (SIMD_REG_RE.test(reg)) {
    const num = reg.slice(1);
    aliases = [`d${num}`, `s${num}`, `v${num}`, `q${num}`, `h${num}`, `b${num}`];
  } else {
    aliases = [reg];
  }

  setBoundedCache(REG_ALIAS_CACHE, reg, aliases);
  return aliases;
}

function lineWritesReg(cleanCode, reg) {
  let writeRe = REG_WRITE_RE_CACHE.get(reg);
  if (!writeRe) {
    const alt = getRegAliases(reg).join('|');
    writeRe = new RegExp(
      `(?:\\b(?:${alt})\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)|(?:\\+\\+|--)\\s*\\b(?:${alt})\\b|\\b(?:${alt})\\b\\s*(?:\\+\\+|--)|(?<!&)&(?!&)[\\s(]*\\b(?:${alt})\\b)`
    );
    setBoundedCache(REG_WRITE_RE_CACHE, reg, writeRe);
  }
  return writeRe.test(cleanCode);
}

function lineReadsReg(cleanCode, reg) {
  let matchers = REG_READ_MATCHER_CACHE.get(reg);
  if (!matchers) {
    const alt = getRegAliases(reg).join('|');
    matchers = {
      tokenRe: new RegExp(`\\b(?:${alt})\\b`),
      plainAssignRe: new RegExp(`^\\s*(?:${alt})\\s*=(?!=)\\s*([\\s\\S]*)$`),
    };
    setBoundedCache(REG_READ_MATCHER_CACHE, reg, matchers);
  }
  const assignMatch = matchers.plainAssignRe.exec(cleanCode);
  if (assignMatch) {
    return matchers.tokenRe.test(assignMatch[1]);
  }
  return matchers.tokenRe.test(cleanCode);
}

function getSsaVarMatchers(varName) {
  let matchers = SSA_VAR_RE_CACHE.get(varName);
  if (!matchers) {
    matchers = {
      tokenRe: new RegExp(`\\b${varName}\\b`),
      addrRe: new RegExp(`(?<!&)&(?!&)[\\s(]*${varName}\\b`),
    };
    setBoundedCache(SSA_VAR_RE_CACHE, varName, matchers);
  }
  return matchers;
}

function isRecognizedSpAdjustmentOrDecl(cleanCode) {
  const selfAdj = SP_SELF_ADJUST_RE.exec(cleanCode);
  if (selfAdj) {
    return !SP_TOKEN_RE.test(selfAdj[1]);
  }
  const declInit = SP_DECL_INIT_RE.exec(cleanCode);
  if (declInit) {
    return !declInit[1] || !SP_TOKEN_RE.test(declInit[1]);
  }
  return false;
}

function isEarlyReturnRestore(sanitizedLines, restoreIdx) {
  let seenReturn = false;
  for (let k = restoreIdx + 1; k < sanitizedLines.length; k++) {
    const trimmed = sanitizedLines[k].trim();
    if (!trimmed) continue;
    if (trimmed === '}') {
      return seenReturn;
    }
    if (seenReturn) {
      return false;
    }
    if (RETURN_STMT_RE.test(trimmed)) {
      seenReturn = true;
      continue;
    }
    const restoreMatch = CALLEE_RESTORE_RE.exec(trimmed);
    if (restoreMatch && CALLEE_SAVED_REGS.has(restoreMatch[1])) {
      continue;
    }
    if (SSA_CALLEE_RESTORE_RE.test(trimmed)) {
      continue;
    }
    return false;
  }
  return seenReturn;
}

/**
 * Returns true for fixed-width primitive/id prelude typedefs such as
 * `typedef unsigned char uint8;`, `typedef long long int64;`, `typedef void * id;`, etc.
 * Does NOT hide `typedef struct ...` (or union/enum/function-pointer) definitions.
 */
export function isTypedefPreludeLine(text) {
  const wasmRes = isTypedefPreludeLineWasm(text);
  if (wasmRes !== null) return wasmRes;
  const raw = String(text ?? '');
  if (!raw.includes('typedef')) return false;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('typedef ')) return false;
  if (TYPEDEF_COMPOUND_RE.test(trimmed) || trimmed.includes('{') || trimmed.includes('(')) {
    return false;
  }
  if (TYPEDEF_VOID_ID_RE.test(trimmed)) {
    return true;
  }
  const match = TYPEDEF_ALIAS_RE.exec(trimmed);
  if (!match) return false;
  const alias = match[2];
  if (!PRELUDE_TYPEDEF_ALIASES.has(alias)) return false;
  const underlying = match[1].replace(MULTI_WS_RE, ' ').trim();
  return PRIMITIVE_TYPEDEF_RHS_RE.test(underlying);
}

/**
 * Conservatively and soundly elides dead local stack spill assignments (`var_XX = <pure>;`)
 * and now-unused local declarations (`<type> var_XX;`).
 *
 * @param {Array<string|{ kind?: string, indent?: number, text: string }>} lines
 * @returns {{ lines: Array, stats: { deadSpillsElided: number, deadDeclsElided: number } }}
 */
function preserveLabelBeforeClosingBrace(lines, usesLineObjects) {
  const len = lines.length;
  let out = null;
  for (let i = 0; i < len; i++) {
    const item = lines[i];
    if (out) out.push(item);
    const raw = getLineText(item);
    if (!raw.includes(':')) continue;
    const cur = raw.trim();
    if (cur.charCodeAt(cur.length - 1) !== 58 /* ':' */ || !LABEL_LINE_RE.test(cur)) continue;
    let nextIdx = i + 1;
    while (nextIdx < len) {
      const nt = getLineText(lines[nextIdx]).trim();
      if (nt === '' || isCommentOnlyLine(nt)) { nextIdx++; continue; }
      break;
    }
    if (nextIdx < len && getLineText(lines[nextIdx]).trim() === '}') {
      if (!out) out = lines.slice(0, i + 1);
      const indent = typeof item?.indent === 'number' ? item.indent + 1 : 1;
      out.push(usesLineObjects ? { kind: 'stmt', indent, text: ';', row: null, addr: null, note: null, _origIdx: -1 } : `${'  '.repeat(indent)};`);
    }
  }
  return out ?? lines;
}

export function elideDeadStackSpills(lines, options = null) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return {
      lines: [],
      stats: { deadSpillsElided: 0, deadDeclsElided: 0 },
    };
  }

  let usesLineObjects = false;
  let hasVarPrefix = false;
  const len = lines.length;
  for (let i = 0; i < len; i++) {
    const item = lines[i];
    if (!usesLineObjects && item !== null && typeof item === 'object') usesLineObjects = true;
    if (!hasVarPrefix && getLineText(item).includes('var_')) hasVarPrefix = true;
    if (usesLineObjects && hasVarPrefix) break;
  }

  const wasmRes = runCleanViewWasm(
    lines,
    HEX_CV_FLAG_ELIDE_DEAD_SPILLS | (usesLineObjects ? HEX_CV_FLAG_USES_LINE_OBJECTS : 0),
    null,
    options,
  );
  if (wasmRes !== null) {
    return {
      lines: wasmRes.lines,
      stats: {
        deadSpillsElided: wasmRes.stats.deadSpillsElided,
        deadDeclsElided: wasmRes.stats.deadDeclsElided,
      },
    };
  }

  if (!hasVarPrefix) {
    return {
      lines: preserveLabelBeforeClosingBrace(lines.slice(), usesLineObjects),
      stats: { deadSpillsElided: 0, deadDeclsElided: 0 },
    };
  }

  const declIndices = new Map();
  const assignEntries = new Map();
  const readOrAddrTaken = new Set();

  const markReads = (code) => {
    if (!code.includes('var_')) return;
    VAR_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = VAR_TOKEN_RE.exec(code)) !== null) {
      readOrAddrTaken.add(m[1]);
    }
  };

  const sanitizedLines = sanitizeLinesForAnalysis(lines);
  let prevLineBracelessCtrl = false;
  let inPreprocCont = false;

  for (let i = 0; i < len; i++) {
    const raw = getLineText(lines[i]);
    const lineContinues = raw.trimEnd().endsWith('\\');
    const clean = sanitizedLines[i];
    const trimmed = clean.trim();
    const isPreproc = inPreprocCont || trimmed.startsWith('#');
    inPreprocCont = isPreproc && lineContinues;
    if (!trimmed) continue;

    if (isPreproc) {
      if (clean.includes('var_')) markReads(clean);
      continue;
    }

    const isAfterBraceless = prevLineBracelessCtrl;
    if (!APPLE_LABEL_LINE_RE.test(trimmed)) {
      prevLineBracelessCtrl = BRACELESS_CTRL_RE.test(trimmed);
    }

    if (!clean.includes('var_')) continue;

    const declMatch = LOCAL_DECL_RE.exec(clean);
    if (declMatch) {
      const varName = declMatch[1];
      if (VAR_NAME_RE.test(varName)) {
        let arr = declIndices.get(varName);
        if (!arr) { arr = []; declIndices.set(varName, arr); }
        arr.push(i);
        continue;
      }
    }

    const assignMatch = SPILL_ASSIGN_RE.exec(clean);
    if (assignMatch) {
      const varName = assignMatch[1];
      const rhs = assignMatch[2];
      if (VAR_NAME_RE.test(varName)) {
        if (isAfterBraceless) {
          readOrAddrTaken.add(varName);
          markReads(rhs);
          continue;
        }
        let arr = assignEntries.get(varName);
        if (!arr) { arr = []; assignEntries.set(varName, arr); }
        arr.push({ index: i, rhs });
        markReads(rhs);
        continue;
      }
    }

    markReads(clean);
  }

  const candidates = new Set();
  for (const k of declIndices.keys()) candidates.add(k);
  for (const k of assignEntries.keys()) candidates.add(k);

  const elideIndices = new Set();
  let deadSpillsElided = 0;
  let deadDeclsElided = 0;

  for (const varName of candidates) {
    if (readOrAddrTaken.has(varName)) continue;

    const assigns = assignEntries.get(varName);
    const decls = declIndices.get(varName);

    if (assigns) {
      let allAssignsPure = true;
      for (let j = 0; j < assigns.length; j++) {
        if (!isPureSpillRhs(assigns[j].rhs)) { allAssignsPure = false; break; }
      }
      if (!allAssignsPure) continue;

      for (let j = 0; j < assigns.length; j++) {
        elideIndices.add(assigns[j].index);
        deadSpillsElided++;
      }
    }
    if (decls) {
      for (let j = 0; j < decls.length; j++) {
        elideIndices.add(decls[j]);
        deadDeclsElided++;
      }
    }
  }

  let filtered;
  if (elideIndices.size === 0) {
    filtered = lines.slice();
  } else {
    filtered = [];
    for (let i = 0; i < len; i++) {
      if (!elideIndices.has(i)) filtered.push(lines[i]);
    }
  }
  const outLines = preserveLabelBeforeClosingBrace(filtered, usesLineObjects);
  return {
    lines: outLines,
    stats: { deadSpillsElided, deadDeclsElided },
  };
}

/**
 * Conservatively folds ARM64 callee-saved register prologue/epilogue stack spill
 * save/restore operations (`*(uint64 *)((uintptr_t)(sp) + 0xHEX) = xN;` and matching restores).
 *
 * Safety invariant:
 * - Only folds `(reg, offset)` when `reg` is callee-saved (`x19..x30`, `fp`, `lr`, `d8..d15`),
 *   never for `a1..a8`, `x0..x18`, `sp`, or `result`.
 * - Bails out completely if `sp` escapes (any occurrence outside constant-offset dereferences
 *   or recognized `sp` self-adjustments/declarations).
 * - Rejects overlapping byte-range stack slots (`[off - 15, off + 7]` for external accesses,
 *   `[off - 7, off + 7]` for other 8-byte slots).
 * - Requires top-level single save (`braceDepth === 1`), no prior write to `reg` or its ARM64
 *   aliases, no intervening `sp` mutation, and sound restore scope with no read after restore.
 *
 * @param {Array<string|{ kind?: string, indent?: number, text: string }>} lines
 * @returns {{ lines: Array, stats: { calleeSavedSpillsFolded: number } }}
 */
export function foldCalleeSavedStackSpills(lines, options = null) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return {
      lines: [],
      stats: { calleeSavedSpillsFolded: 0, deadDeclsElided: 0 },
    };
  }

  const len = lines.length;
  let usesLineObjects = false;
  let hasSp = false;
  let hasLocal = false;
  for (let i = 0; i < len; i++) {
    const item = lines[i];
    if (!usesLineObjects && item !== null && typeof item === 'object') usesLineObjects = true;
    const t = getLineText(item);
    if (!hasSp && t.includes('sp')) hasSp = true;
    if (!hasLocal && t.includes('local_')) hasLocal = true;
    if (usesLineObjects && hasSp && hasLocal) break;
  }

  const wasmRes = runCleanViewWasm(
    lines,
    HEX_CV_FLAG_FOLD_CALLEE_SAVED | (usesLineObjects ? HEX_CV_FLAG_USES_LINE_OBJECTS : 0),
    null,
    options,
  );
  if (wasmRes !== null) {
    return {
      lines: wasmRes.lines,
      stats: {
        calleeSavedSpillsFolded: wasmRes.stats.calleeSavedSpillsFolded,
        deadDeclsElided: wasmRes.stats.deadDeclsElided,
      },
    };
  }

  if (!hasSp && !hasLocal) {
    return {
      lines: lines.slice(),
      stats: { calleeSavedSpillsFolded: 0, deadDeclsElided: 0 },
    };
  }

  const sanitizedLines = sanitizeLinesForAnalysis(lines);

  const lineDepth = new Int32Array(len);
  const lineFuncOpenBrace = new Int32Array(len);
  lineFuncOpenBrace.fill(-1);
  const lineAfterBracelessCtrl = new Uint8Array(len);

  let depth = 0;
  let inTypeBlock = false;
  let currentFuncOpenBraceIdx = -1;
  let prevNonEmptyBracelessCtrl = 0;

  for (let i = 0; i < len; i++) {
    const s = sanitizedLines[i];
    lineDepth[i] = depth;
    lineFuncOpenBrace[i] = currentFuncOpenBraceIdx;
    lineAfterBracelessCtrl[i] = prevNonEmptyBracelessCtrl;

    if (depth === 0 && TYPE_BLOCK_HEAD_RE.test(s)) {
      inTypeBlock = true;
    }

    if (s.includes('{') || s.includes('}')) {
      for (let c = 0; c < s.length; c++) {
        const cc = s.charCodeAt(c);
        if (cc === 123 /* '{' */) {
          if (depth === 0 && !inTypeBlock) {
            currentFuncOpenBraceIdx = i;
          }
          depth++;
        } else if (cc === 125 /* '}' */) {
          if (depth > 0) depth--;
          if (depth === 0) {
            inTypeBlock = false;
            currentFuncOpenBraceIdx = -1;
          }
        }
      }
    }

    if (depth === 0 && inTypeBlock && s.includes(';')) {
      inTypeBlock = false;
    }

    const trimmed = s.trim();
    if (trimmed) {
      prevNonEmptyBracelessCtrl = BRACELESS_CTRL_RE.test(trimmed) ? 1 : 0;
    }
  }

  const funcOpenBraces = [];
  const funcLineIndices = new Map();
  for (let i = 0; i < len; i++) {
    const ob = lineFuncOpenBrace[i];
    if (ob === -1) continue;
    let arr = funcLineIndices.get(ob);
    if (!arr) {
      arr = [];
      funcLineIndices.set(ob, arr);
      funcOpenBraces.push(ob);
    }
    arr.push(i);
  }

  const foldIndices = new Set();
  const elideDeclIndices = new Set();
  const foldedByFunc = new Map();
  const recordFold = (funcOpenBrace, idx) => {
    foldIndices.add(idx);
    let set = foldedByFunc.get(funcOpenBrace);
    if (!set) { set = new Set(); foldedByFunc.set(funcOpenBrace, set); }
    set.add(idx);
  };

  if (hasSp) {
    for (let f = 0; f < funcOpenBraces.length; f++) {
      const funcOpenBrace = funcOpenBraces[f];
      const indices = funcLineIndices.get(funcOpenBrace) || [];
      const funcEndIdx = indices.length > 0 ? indices[indices.length - 1] : funcOpenBrace;
      const slotOps = new Map(); // numeric byte offset -> Array<{ index, kind: 'save'|'restore', reg }>
      const externalAccessOffsets = new Set(); // numeric byte offsets
      const spWriteIndices = [];
      let spEscaped = false;

      const recordSlotOp = (offset, op) => {
        let arr = slotOps.get(offset);
        if (!arr) { arr = []; slotOps.set(offset, arr); }
        arr.push(op);
      };

      for (let idxPos = 0; idxPos < indices.length; idxPos++) {
        const i = indices[idxPos];
        const clean = sanitizedLines[i];
        if (!clean.includes('sp')) continue;
        if (!clean.trim()) continue;

        if (lineWritesReg(clean, 'sp')) {
          spWriteIndices.push(i);
        }

        const saveMatch = CALLEE_SAVE_RE.exec(clean);
        if (saveMatch) {
          const offset = parseStackOffset(saveMatch[1], saveMatch[2]);
          const reg = saveMatch[3];
          if (offset !== null) {
            if (reg === 'sp') {
              spEscaped = true;
            } else if (CALLEE_SAVED_REGS.has(reg)) {
              recordSlotOp(offset, { index: i, kind: 'save', reg });
            } else {
              externalAccessOffsets.add(offset);
            }
            continue;
          }
        }

        const restoreMatch = CALLEE_RESTORE_RE.exec(clean);
        if (restoreMatch) {
          const reg = restoreMatch[1];
          const offset = parseStackOffset(restoreMatch[2], restoreMatch[3]);
          if (offset !== null) {
            if (reg === 'sp') {
              spEscaped = true;
            } else if (CALLEE_SAVED_REGS.has(reg)) {
              recordSlotOp(offset, { index: i, kind: 'restore', reg });
            } else {
              externalAccessOffsets.add(offset);
            }
            continue;
          }
        }

        if (!SP_TOKEN_RE.test(clean)) {
          continue;
        }

        if (isRecognizedSpAdjustmentOrDecl(clean)) {
          continue;
        }

        STACK_SLOT_REF_RE.lastIndex = 0;
        let m;
        let stripped = '';
        let lastPos = 0;
        while ((m = STACK_SLOT_REF_RE.exec(clean)) !== null) {
          const prefix = clean.slice(0, m.index);
          if (ADDR_PREFIX_RE.test(prefix)) {
            spEscaped = true;
          }
          const offset = parseStackOffset(m[1], m[2]);
          if (offset !== null) {
            externalAccessOffsets.add(offset);
          } else {
            spEscaped = true;
          }
          stripped += clean.slice(lastPos, m.index) + ' ';
          lastPos = m.index + m[0].length;
        }
        stripped += clean.slice(lastPos);

        if (SP_TOKEN_RE.test(stripped)) {
          spEscaped = true;
        }
      }

      if (!spEscaped && slotOps.size > 0) {
        const allSlotOffsets = Array.from(slotOps.keys());
        const allExternalOffsets = Array.from(externalAccessOffsets);

        const hasOverlappingAccess = (off) => {
          for (let j = 0; j < allExternalOffsets.length; j++) {
            const extOff = allExternalOffsets[j];
            if (extOff >= off - 15 && extOff <= off + 7) {
              return true;
            }
          }
          for (let j = 0; j < allSlotOffsets.length; j++) {
            const otherOff = allSlotOffsets[j];
            if (otherOff !== off && otherOff >= off - 7 && otherOff <= off + 7) {
              return true;
            }
          }
          return false;
        };

        for (const [offset, ops] of slotOps.entries()) {
          if (hasOverlappingAccess(offset)) continue;

          const reg = ops[0].reg;
          let singleReg = true;
          const saves = [];
          const restores = [];
          for (let j = 0; j < ops.length; j++) {
            const op = ops[j];
            if (op.reg !== reg) { singleReg = false; break; }
            if (op.kind === 'save') saves.push(op);
            else restores.push(op);
          }
          if (!singleReg) continue;
          if (!CALLEE_SAVED_REGS.has(reg)) continue;
          if (saves.length !== 1) continue;

          const saveIdx = saves[0].index;
          if (
            lineDepth[saveIdx] !== 1 ||
            lineFuncOpenBrace[saveIdx] !== funcOpenBrace ||
            lineAfterBracelessCtrl[saveIdx]
          ) {
            continue;
          }

          let writtenBeforeSave = false;
          for (let j = funcOpenBrace + 1; j < saveIdx; j++) {
            if (lineFuncOpenBrace[j] !== funcOpenBrace) continue;
            const sj = sanitizedLines[j].trim();
            if (sj && (APPLE_LABEL_LINE_RE.test(sj) || lineWritesReg(sanitizedLines[j], reg))) {
              writtenBeforeSave = true;
              break;
            }
          }
          if (writtenBeforeSave) continue;

          if (restores.length > 0) {
            const firstRestoreIdx = restores[0].index;
            const lastRestoreIdx = restores[restores.length - 1].index;
            if (saveIdx >= firstRestoreIdx) continue;
            let spMutatedBetween = false;
            for (let j = 0; j < spWriteIndices.length; j++) {
              const spIdx = spWriteIndices[j];
              if (spIdx > saveIdx && spIdx < lastRestoreIdx) { spMutatedBetween = true; break; }
            }
            if (spMutatedBetween) continue;

            let allRestoresSound = true;
            for (let rPos = 0; rPos < restores.length; rPos++) {
              const rIdx = restores[rPos].index;
              const isTopLevel =
                lineDepth[rIdx] === 1 &&
                lineFuncOpenBrace[rIdx] === funcOpenBrace &&
                !lineAfterBracelessCtrl[rIdx];

              const isEarlyReturn =
                !isTopLevel &&
                lineDepth[rIdx] >= 2 &&
                lineFuncOpenBrace[rIdx] === funcOpenBrace &&
                !lineAfterBracelessCtrl[rIdx] &&
                isEarlyReturnRestore(sanitizedLines, rIdx);
              if (!isTopLevel && !isEarlyReturn) {
                allRestoresSound = false;
                break;
              }

              const priorLabels = isTopLevel ? new Set() : null;
              if (priorLabels) {
                for (let j = funcOpenBrace + 1; j < rIdx; j++) {
                  if (lineFuncOpenBrace[j] !== funcOpenBrace) continue;
                  const lt = sanitizedLines[j].trim();
                  const lm = /^([A-Za-z_][A-Za-z0-9_]*)\s*:(?!:)/.exec(lt);
                  if (lm && lm[1] !== 'default') priorLabels.add(lm[1]);
                }
              }
              for (let k = rIdx + 1; k <= funcEndIdx; k++) {
                if (lineFuncOpenBrace[k] !== funcOpenBrace) continue;
                if (lineReadsReg(sanitizedLines[k], reg)) {
                  allRestoresSound = false;
                  break;
                }
                if (priorLabels && priorLabels.size > 0 && sanitizedLines[k].includes('goto')) {
                  const gotoRe = /\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
                  let gm;
                  while ((gm = gotoRe.exec(sanitizedLines[k])) !== null) {
                    if (priorLabels.has(gm[1])) {
                      allRestoresSound = false;
                      break;
                    }
                  }
                  if (!allRestoresSound) break;
                }
              }
              if (!allRestoresSound) break;
            }

            if (!allRestoresSound) continue;

            for (let j = 0; j < ops.length; j++) {
              recordFold(funcOpenBrace, ops[j].index);
            }
          } else if (PROLOGUE_ONLY_CALLEE_SAVED_REGS.has(reg)) {
            let spMutatedAfter = false;
            for (let j = 0; j < spWriteIndices.length; j++) {
              if (spWriteIndices[j] > saveIdx) { spMutatedAfter = true; break; }
            }
            if (spMutatedAfter) continue;
            recordFold(funcOpenBrace, saveIdx);
          }
        }
      }
    }
  }

  // Independent SSA callee-saved spill folding (`local_[mp]<hex> = local_<reg>;`)
  if (hasLocal) {
    const ssaSaveCandidates = [];
    for (let f = 0; f < funcOpenBraces.length; f++) {
      const funcOpenBrace = funcOpenBraces[f];
      for (let i = funcOpenBrace + 1; i < len; i++) {
        if (lineFuncOpenBrace[i] !== funcOpenBrace || lineDepth[i] === 0) break;
        if (lineDepth[i] !== 1 || lineAfterBracelessCtrl[i]) break;
        const clean = sanitizedLines[i];
        const trimmed = clean.trim();
        if (!trimmed) continue;
        if (clean.includes('sp') && (isRecognizedSpAdjustmentOrDecl(clean) || CALLEE_SAVE_RE.test(clean))) continue;

        if (clean.includes('local_')) {
          const ssaSaveMatch = SSA_CALLEE_SAVE_RE.exec(clean);
          if (ssaSaveMatch) {
            ssaSaveCandidates.push({
              saveIdx: i,
              slotVar: ssaSaveMatch[1],
              regVar: ssaSaveMatch[2],
              funcOpenBrace,
            });
            continue;
          }
        }

        const item = lines[i];
        const isDeclObj = usesLineObjects && item !== null && typeof item === 'object' && item.kind === 'decl';
        if (isDeclObj || ANY_LOCAL_DECL_RE.test(clean)) continue;
        break;
      }
    }

    for (let c = 0; c < ssaSaveCandidates.length; c++) {
      const { saveIdx, slotVar, regVar, funcOpenBrace } = ssaSaveCandidates[c];
      const matchedRestores = new Set();
      for (let rIdx = saveIdx + 1; rIdx < len; rIdx++) {
        if (lineFuncOpenBrace[rIdx] !== funcOpenBrace) continue;
        if (lineAfterBracelessCtrl[rIdx]) continue;
        const clean = sanitizedLines[rIdx];
        if (!clean.includes(regVar) || !clean.includes(slotVar)) continue;
        const rm = SSA_CALLEE_RESTORE_RE.exec(clean);
        if (!rm || rm[1] !== regVar || rm[2] !== slotVar) continue;
        const isTopLevel = lineDepth[rIdx] === 1;
        const isEarlyReturn =
          !isTopLevel &&
          lineDepth[rIdx] >= 2 &&
          isEarlyReturnRestore(sanitizedLines, rIdx);
        if (isTopLevel || isEarlyReturn) {
          matchedRestores.add(rIdx);
        }
      }

      const verifySsaVarSound = (varName) => {
        const { tokenRe, addrRe } = getSsaVarMatchers(varName);
        let declIdx = -1;
        let declCount = 0;

        for (let k = 0; k < len; k++) {
          const clean = sanitizedLines[k];
          if (!clean.includes(varName) || !tokenRe.test(clean)) continue;
          if (addrRe.test(clean)) return { ok: false, declIdx: -1 };
          if (k === saveIdx || matchedRestores.has(k)) continue;

          const dm = SIMPLE_LOCAL_DECL_NAME_RE.exec(clean);
          if (
            dm &&
            dm[1] === varName &&
            lineDepth[k] === 1 &&
            lineFuncOpenBrace[k] === funcOpenBrace &&
            !lineAfterBracelessCtrl[k]
          ) {
            declCount++;
            declIdx = k;
            if (declCount > 1) return { ok: false, declIdx: -1 };
            continue;
          }
          return { ok: false, declIdx: -1 };
        }

        return { ok: true, declIdx };
      };

      const slotCheck = verifySsaVarSound(slotVar);
      if (!slotCheck.ok) continue;
      const regCheck = verifySsaVarSound(regVar);
      if (!regCheck.ok) continue;

      recordFold(funcOpenBrace, saveIdx);
      for (const rIdx of matchedRestores) {
        recordFold(funcOpenBrace, rIdx);
      }
      if (slotCheck.declIdx !== -1) {
        elideDeclIndices.add(slotCheck.declIdx);
      }
      if (regCheck.declIdx !== -1) {
        elideDeclIndices.add(regCheck.declIdx);
      }
    }
  }

  const count = foldIndices.size;
  if (count === 0) {
    return {
      lines: lines.slice(),
      stats: { calleeSavedSpillsFolded: 0, deadDeclsElided: 0 },
    };
  }

  const outLines = [];
  const openBraceOutIdxByFunc = new Map();
  for (let i = 0; i < len; i++) {
    if (foldIndices.has(i) || elideDeclIndices.has(i)) continue;
    if (foldedByFunc.has(i)) {
      openBraceOutIdxByFunc.set(i, outLines.length);
    }
    outLines.push(lines[i]);
  }

  // Insert one summary comment per function that had folded spills (reverse order preserves indices)
  const funcEntries = Array.from(foldedByFunc.entries()).sort((a, b) => b[0] - a[0]);
  for (let e = 0; e < funcEntries.length; e++) {
    const [funcOpenBrace, funcFolds] = funcEntries[e];
    const funcCount = funcFolds.size;
    if (funcCount === 0) continue;
    let firstFoldedIdx = Infinity;
    for (const idx of funcFolds) if (idx < firstFoldedIdx) firstFoldedIdx = idx;
    const firstFoldedItem = lines[firstFoldedIdx];
    const summaryText = `/* [Clean View: folded ${funcCount} callee-saved prologue/epilogue spill ops] */`;
    let summaryLine;
    if (usesLineObjects) {
      const indent = typeof firstFoldedItem?.indent === 'number' ? firstFoldedItem.indent : 1;
      summaryLine = {
        kind: 'comment',
        indent,
        text: summaryText,
        row: null,
        addr: null,
        note: null,
        _origIdx: -1,
      };
    } else {
      const leadingWsMatch = LEADING_WS_RE.exec(getLineText(firstFoldedItem));
      const indentStr = leadingWsMatch && leadingWsMatch[1] ? leadingWsMatch[1] : '  ';
      summaryLine = `${indentStr}${summaryText}`;
    }

    const openBraceIdxInOut = openBraceOutIdxByFunc.has(funcOpenBrace)
      ? openBraceOutIdxByFunc.get(funcOpenBrace)
      : -1;
    let insertIdx = 0;
    if (openBraceIdxInOut !== -1) {
      let idx = openBraceIdxInOut + 1;
      while (idx < outLines.length) {
        const item = outLines[idx];
        const text = getLineText(item);
        const trimmed = text.trim();
        const isDeclObj = usesLineObjects && item && typeof item === 'object' && item.kind === 'decl';
        if (trimmed === '' || isDeclObj || ANY_LOCAL_DECL_RE.test(stripCommentsPreservingStrings(text))) {
          idx++;
          continue;
        }
        break;
      }
      insertIdx = idx;
    }

    outLines.splice(insertIdx, 0, summaryLine);
  }

  return {
    lines: preserveLabelBeforeClosingBrace(outLines, usesLineObjects),
    stats: { calleeSavedSpillsFolded: count, deadDeclsElided: elideDeclIndices.size },
  };
}

function createEmptyStats() {
  return {
    typedefsHidden: 0,
    deadSpillsElided: 0,
    deadDeclsElided: 0,
    calleeSavedSpillsFolded: 0,
    objcStubsRewritten: 0,
    objcDirectRewritten: 0,
    arcOpsFolded: 0,
    arcLinesRemoved: 0,
    symbolsDemangled: 0,
    duplicateAsmCollapsed: 0,
  };
}

function stripLineCommentForState(line) {
  const slashIdx = line.indexOf('//');
  if (slashIdx === -1) return line.trim();
  const dq = line.indexOf('"');
  const sq = line.indexOf("'");
  if ((dq === -1 || dq > slashIdx) && (sq === -1 || sq > slashIdx)) {
    return line.slice(0, slashIdx).trim();
  }
  const len = line.length;
  for (let i = 0; i < len; i++) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < len && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') return line.slice(0, i).trim();
  }
  return line.trim();
}

/**
 * Formats an array of decompiler line objects (or strings) using the Clean View pipeline.
 * Preserves line metadata (`indent`, `kind`, `row`, `addr`, `note`, `_origIdx`, etc.).
 */
const SEMANTIC_V2_ASM_RE = /^__asm\("semantic-v2[^"]*"\);$/;

export function formatCleanViewLines(lines, options = {}) {
  const {
    hideTypedefPrelude = true,
    elideDeadSpills = true,
    foldCalleeSavedSpills = true,
    refineAppleSwift = true,
    collapseDuplicateAsm = true,
  } = options;

  const stats = createEmptyStats();
  if (!Array.isArray(lines) || lines.length === 0) {
    return { lines: [], stats };
  }

  let usesLineObjects = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== null && typeof lines[i] === 'object') { usesLineObjects = true; break; }
  }
  let wasmFlags = usesLineObjects ? HEX_CV_FLAG_USES_LINE_OBJECTS : 0;
  if (hideTypedefPrelude) wasmFlags |= HEX_CV_FLAG_HIDE_TYPEDEF_PRELUDE;
  if (elideDeadSpills) wasmFlags |= HEX_CV_FLAG_ELIDE_DEAD_SPILLS;
  if (foldCalleeSavedSpills) wasmFlags |= HEX_CV_FLAG_FOLD_CALLEE_SAVED;
  if (refineAppleSwift) {
    wasmFlags |= HEX_CV_FLAG_REFINE_APPLE_SWIFT |
      HEX_CV_FLAG_APPLE_FOLD_ARC |
      HEX_CV_FLAG_APPLE_REWRITE_OBJC |
      HEX_CV_FLAG_APPLE_DEMANGLE |
      HEX_CV_FLAG_APPLE_ANNOTATE_SWIFT |
      HEX_CV_FLAG_APPLE_LINE_BY_LINE;
  }
  if (collapseDuplicateAsm) wasmFlags |= HEX_CV_FLAG_COLLAPSE_DUP_ASM;
  const wasmRes = runCleanViewWasm(lines, wasmFlags, null, options);
  if (wasmRes !== null) {
    return {
      lines: wasmRes.lines,
      stats: {
        typedefsHidden: wasmRes.stats.typedefsHidden,
        deadSpillsElided: wasmRes.stats.deadSpillsElided,
        deadDeclsElided: wasmRes.stats.deadDeclsElided,
        calleeSavedSpillsFolded: wasmRes.stats.calleeSavedSpillsFolded,
        objcStubsRewritten: wasmRes.stats.objcStubsRewritten,
        objcDirectRewritten: wasmRes.stats.objcDirectRewritten,
        arcOpsFolded: wasmRes.stats.arcOpsFolded,
        arcLinesRemoved: wasmRes.stats.arcLinesRemoved,
        symbolsDemangled: wasmRes.stats.symbolsDemangled,
        duplicateAsmCollapsed: wasmRes.stats.duplicateAsmCollapsed,
      },
    };
  }
  let current = lines.slice();

  const advanceBlockComment = (line, inBlock) => {
    let inBlk = inBlock;
    let inQ = null;
    for (let p = 0; p < line.length; p++) {
      const ch = line[p];
      if (inBlk) {
        if (ch === '*' && line[p + 1] === '/') { inBlk = false; p++; }
        continue;
      }
      if (inQ) {
        if (ch === '\\' && p + 1 < line.length) { p++; continue; }
        if (ch === inQ) inQ = null;
        continue;
      }
      if (ch === '"' || ch === "'") { inQ = ch; continue; }
      if (ch === '/' && line[p + 1] === '/') break;
      if (ch === '/' && line[p + 1] === '*') { inBlk = true; p++; }
    }
    return inBlk;
  };

  // 1. Hide fixed-width / id typedef prelude lines and collapse blank lines left at the top
  if (hideTypedefPrelude) {
    let filtered = null;
    let inBlockCmt = false;
    for (let i = 0; i < current.length; i++) {
      const item = current[i];
      const rawLine = getLineText(item);
      const startedInCmt = inBlockCmt;
      inBlockCmt = advanceBlockComment(rawLine, inBlockCmt);
      if (!startedInCmt && isTypedefPreludeLine(rawLine)) {
        if (!filtered) filtered = current.slice(0, i);
        stats.typedefsHidden++;
        continue;
      }
      if (filtered) filtered.push(item);
    }

    if (stats.typedefsHidden > 0 && filtered) {
      let startIdx = 0;
      while (startIdx < filtered.length && getLineText(filtered[startIdx]).trim() === '') {
        startIdx++;
      }
      // Collapse any consecutive blank lines remaining in the top prelude before the first block `{`
      const collapsed = [];
      let seenBodyBrace = false;
      let prevWasBlank = false;
      for (let i = startIdx; i < filtered.length; i++) {
        const item = filtered[i];
        const trimmed = getLineText(item).trim();
        if (!seenBodyBrace && trimmed.includes('{')) seenBodyBrace = true;
        const isBlank = trimmed === '';
        if (!seenBodyBrace && isBlank && prevWasBlank) {
          continue;
        }
        collapsed.push(item);
        prevWasBlank = isBlank;
      }
      current = collapsed;
    }
  }

  // 2. Conservative dead stack spill & unused local declaration elision
  if (elideDeadSpills) {
    const spillResult = elideDeadStackSpills(current, options);
    current = spillResult.lines;
    stats.deadSpillsElided = spillResult.stats.deadSpillsElided;
    stats.deadDeclsElided = spillResult.stats.deadDeclsElided;
  }

  // 3. Conservative ARM64 callee-saved prologue/epilogue stack spill folding
  if (foldCalleeSavedSpills) {
    const calleeResult = foldCalleeSavedStackSpills(current, options);
    current = calleeResult.lines;
    stats.calleeSavedSpillsFolded = calleeResult.stats.calleeSavedSpillsFolded;
    stats.deadDeclsElided += calleeResult.stats.deadDeclsElided ?? 0;
  }

  // 4. Apple ObjC / Swift / ARC / 4-ABI demangle pass (preserving line metadata)
  if (refineAppleSwift) {
    const curLen = current.length;
    const refined = [];
    let appleState = { inBlockComment: false, prevLineBracelessCtrl: false, prevLineLabel: false };
    for (let i = 0; i < curLen; i++) {
      const item = current[i];
      const text = getLineText(item);
      if (text.trim() === '') {
        refined.push(item);
        continue;
      }
      // Fast path: skip refineAppleSwiftDecompile when line has no block comment and no ObjC/Swift/mangled hint.
      if (!appleState.inBlockComment && !text.includes('/*') && !APPLE_SWIFT_OR_MANGLE_HINT_RE.test(text)) {
        const trimmedCode = stripLineCommentForState(text);
        if (trimmedCode !== '') {
          appleState.prevLineBracelessCtrl = BRACELESS_CTRL_RE.test(trimmedCode);
          appleState.prevLineLabel = trimmedCode.charCodeAt(trimmedCode.length - 1) === 58 /* ':' */
            && APPLE_LABEL_LINE_RE.test(trimmedCode);
        }
        refined.push(item);
        continue;
      }

      const res = refineAppleSwiftDecompile(text, { state: appleState, emitSummary: false, _engine: options._engine ?? null });
      appleState = res.state;
      stats.objcStubsRewritten += res.stats.objcStubsRewritten;
      stats.objcDirectRewritten += res.stats.objcDirectRewritten;
      stats.arcOpsFolded += res.stats.arcOpsFolded;
      stats.arcLinesRemoved += res.stats.arcLinesRemoved;
      stats.symbolsDemangled += res.stats.symbolsDemangled;

      if (res.stats.arcLinesRemoved > 0 && res.code.trim() === '') {
        continue;
      }
      refined.push(setLineText(item, res.code));
    }

    if (stats.arcLinesRemoved > 0) {
      const summaryText = `/* [ARC/Swift: folded ${stats.arcOpsFolded} retain/release ops (${stats.arcLinesRemoved} lines elided)] */`;
      const summaryLine = usesLineObjects
        ? { kind: 'comment', indent: 1, text: summaryText, row: null, addr: null, note: null, _origIdx: -1 }
        : `  ${summaryText}`;
      let lastBrace = -1;
      for (let i = refined.length - 1; i >= 0; i--) {
        if (getLineText(refined[i]).trim() === '}') { lastBrace = i; break; }
      }
      if (lastBrace > 0) {
        refined.splice(lastBrace, 0, summaryLine);
      } else {
        refined.push(summaryLine);
      }
    }
    current = refined;
  }

  // 5. Collapse consecutive identical __asm("semantic-v2 ...") placeholder lines
  if (collapseDuplicateAsm && current.length > 1) {
    const mergeLineSources = (items, mergedObj) => {
      if (typeof mergedObj !== 'object' || !mergedObj) return mergedObj;
      const addrList = [];
      const addrSeen = new Set();
      const rowList = [];
      const rowSeen = new Set();
      const addAddr = (a) => {
        if (a === null || a === undefined || a === '') return;
        const k = String(a);
        if (!addrSeen.has(k)) { addrSeen.add(k); addrList.push(a); }
      };
      const addRow = (r) => {
        if (r === null || r === undefined) return;
        const k = String(r);
        if (!rowSeen.has(k)) { rowSeen.add(k); rowList.push(r); }
      };
      const origIdxs = [];
      const origSeen = new Set();
      const addOrig = (oi) => {
        if (Number.isInteger(oi) && oi >= 0 && !origSeen.has(oi)) { origSeen.add(oi); origIdxs.push(oi); }
      };
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        if (Array.isArray(it._origIdxs)) { for (const oi of it._origIdxs) addOrig(oi); }
        addOrig(it._origIdx);
        if (Array.isArray(it.source?.addresses)) { for (const a of it.source.addresses) addAddr(a); }
        addAddr(it.addr);
        if (Array.isArray(it.source?.rows)) { for (const r of it.source.rows) addRow(r); }
        addRow(it.row);
      }
      if (addrList.length === 0 && rowList.length === 0 && origIdxs.length === 0) return mergedObj;
      const prevSrc = (mergedObj.source && typeof mergedObj.source === 'object') ? mergedObj.source : {};
      const out = { ...mergedObj };
      if (origIdxs.length > 0) out._origIdxs = origIdxs;
      if (addrList.length > 0 || rowList.length > 0) out.source = { ...prevSrc, addresses: addrList, rows: rowList };
      return out;
    };
    const curLen = current.length;
    let deduped = null;
    let inBlockCmt = false;
    let prevBraceless = false;
    let i = 0;
    while (i < curLen) {
      const item = current[i];
      const rawText = getLineText(item);
      const startedInCmt = inBlockCmt;
      inBlockCmt = advanceBlockComment(rawText, inBlockCmt);
      const isAfterBraceless = prevBraceless;
      if (!startedInCmt) {
        const cleanCode = stripLineCommentForState(rawText);
        if (cleanCode !== '' && !APPLE_LABEL_LINE_RE.test(cleanCode)) {
          prevBraceless = BRACELESS_CTRL_RE.test(cleanCode);
        }
      }
      if (!startedInCmt && !inBlockCmt && !isAfterBraceless && rawText.includes('__asm("semantic-v2')) {
        const trimmed = rawText.trim();
        if (SEMANTIC_V2_ASM_RE.test(trimmed)) {
          let j = i + 1;
          while (j < curLen && getLineText(current[j]).trim() === trimmed) {
            j++;
          }
          const count = j - i;
          if (count > 1) {
            if (!deduped) deduped = current.slice(0, i);
            stats.duplicateAsmCollapsed += count - 1;
            const updated = setLineText(item, `${rawText} /* ×${count} */`);
            deduped.push(mergeLineSources(current.slice(i, j), updated));
            i = j;
            continue;
          }
        }
      }
      if (deduped) deduped.push(item);
      i++;
    }
    if (deduped) current = deduped;
  }

  return { lines: current, stats };
}

/**
 * Formats a raw pseudo-C string using the Clean View pipeline.
 */
export function formatCleanViewText(pseudoC, options = {}) {
  const input = String(pseudoC ?? '');
  if (!input) {
    return { code: '', stats: createEmptyStats() };
  }
  const { lines, stats } = formatCleanViewLines(input.split('\n'), options);
  return {
    code: lines.join('\n'),
    stats,
  };
}
