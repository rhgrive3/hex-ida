#!/usr/bin/env node
/**
 * WO-1 Stage Q: Decompiler C Output Quality Measurement (§4.2).
 *
 * Supports two modes:
 *  1. Golden manifest mode (default CLI / `measureGoldenManifest`):
 *     Measures `tests/fixtures/decomp-golden/manifest.json` using a lightweight C lexer.
 *  2. Corpus mode (`--corpus <corpus.json>` / `measureCorpus`):
 *     Runs the native C++20 decompiler runner (`native-decompile-runner.cpp`) over
 *     every function in the corpus (in bounded chunks with per-chunk timeouts),
 *     prepends `"#include <stdint.h>\n"` to `status === 0` outputs, runs
 *     `clang -fsyntax-only -x c -std=gnu11 -Werror=int-conversion -Werror=return-type -Wno-implicit-function-declaration`,
 *     and reports per-stratum & overall:
 *       - success rate (`status === 0`)
 *       - clang syntax pass rate (rejecting empty / bodyless outputs as `empty_output`)
 *       - undeclared name count & per-success rate
 *       - empty block count & per-success rate
 *       - empty output count
 *       - clang error kind counts
 *     Supports `--compare <baseline.json>` for fail-closed G-RECOMPILE regression gating.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compilerCommand } from '../../ci/compiler-cache.mjs';
import { createLocalQualityCache, executableDigest, bytesDigest, writeCacheBestEffort } from '../../ci/local-quality-cache.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const CLANG_CORPUS_PRELUDE = '#include <stdint.h>\n';
export const CLANG_CORPUS_ARGS = [
  '-fsyntax-only',
  '-x', 'c',
  '-std=gnu11',
  '-Werror=int-conversion',
  '-Werror=return-type',
  '-Wno-implicit-function-declaration',
  '-',
];
const NATIVE_LANGUAGE_FLAGS = ['-std=c++20', '-O2'];
const nativeBuildFlags = root => [...NATIVE_LANGUAGE_FLAGS, `-I${path.join(root, 'cpp/include')}`, `-I${path.join(root, 'cpp/src')}`];

export function qualityToolchainContract({ clangBin, cxx, runClang, clangTimeoutMs, chunkSize, chunkTimeoutMs }) {
  // A report describes the actual compiler commands and the normalized build
  // contract. It is not a proof of immutable headers or a reusable receipt.
  const compileFlags = nativeBuildFlags('<repo>');
  const compiler = command => ({ command, sha256: executableDigest(command) });
  return {
    schema: 'hex-quality-toolchain-v1',
    nativeCompiler: compiler(cxx),
    syntaxCompiler: runClang ? compiler(clangBin) : null,
    nativeCompileFlags: compileFlags,
    nativeLinkFlags: compileFlags,
    nativeBuildMode: process.env.HEX_CI_CCACHE === '1' && process.env.HEX_CI_SPLIT_NATIVE === '1' ? 'split-objects' : 'single-command',
    clangArgs: [...CLANG_CORPUS_ARGS],
    clangPrelude: CLANG_CORPUS_PRELUDE,
    clangTimeoutMs, chunkSize, chunkTimeoutMs,
    platform: process.platform,
    arch: process.arch,
  };
}

export const DEFAULT_NATIVE_CHUNK_SIZE = 250;
export const DEFAULT_NATIVE_CHUNK_TIMEOUT_MS = 120_000;
export const DEFAULT_CLANG_TIMEOUT_MS = 30_000;
export const MAX_TOTAL_BYTES_DROP_RATIO = 0.15;
export const MAX_STRATUM_RATE_DROP = 0.05;
// Increment when metric extraction or comparison semantics change.
// v7: -w removed; non-void return diagnostics must not be suppressed.
export const CORPUS_MEASUREMENT_VERSION = 14; // Combine main v13 metrics and #10016 ABI/clang contract.

export const ABI_MODE_LEGACY_AAPCS64 = 'legacy-aapcs64';
export const ABI_MODE_CORPUS_ACCURATE = 'corpus-accurate';
export const VALID_ABI_MODES = new Set([ABI_MODE_LEGACY_AAPCS64, ABI_MODE_CORPUS_ACCURATE]);

function normalizeAbiName(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`Invalid ABI value: ${String(raw)}`);
  }
  const s = String(raw).trim().toLowerCase();
  if (s === 'aapcs64' || s === '0') return 'aapcs64';
  if (s === 'darwin' || s === 'darwin_arm64' || s === '1') return 'darwin';
  if (s === 'darwin_swift' || s === 'darwin_swift_arm64' || s === 'swift' || s === '2') return 'darwin_swift';
  throw new Error(`Invalid ABI value: ${raw}`);
}

export function validateAbiMode(abiMode) {
  const mode = abiMode ?? ABI_MODE_LEGACY_AAPCS64;
  if (!VALID_ABI_MODES.has(mode)) {
    throw new Error(`Invalid --abi-mode '${mode}': expected one of ${[...VALID_ABI_MODES].join(', ')}`);
  }
  return mode;
}

export function resolveFunctionAbi(fn, abiMode = ABI_MODE_LEGACY_AAPCS64) {
  const mode = validateAbiMode(abiMode);
  if (mode === ABI_MODE_LEGACY_AAPCS64) {
    return 'aapcs64';
  }
  // Only absent metadata may fall back to the source family. Explicit ABI
  // values, including numeric enum values (0, 1, 2), must be validated.
  if (fn?.abi !== undefined) {
    return normalizeAbiName(fn.abi);
  }
  const source = String(fn?.source || '');
  // Frozen v1 corpus bytes predate explicit ABI metadata. This exact golden
  // fixture has HEX_EMIT_FLAG_SWIFT_ABI (16) in the source manifest.
  // Preserve its ABI without changing the pinned v1 corpus hash; explicit
  // metadata on newer corpora still takes precedence above.
  if (source === 'golden' && fn?.id === 'golden:p12_ir_pipeline_04_swift_abi_x20_x22') {
    return 'darwin_swift';
  }
  if (source.startsWith('ios:')) return 'darwin';
  if (source.startsWith('codefuse:')) return 'aapcs64';
  // golden (when no explicit fn.abi attribute is set) and any other source default to AAPCS64
  return 'aapcs64';
}

const C_TYPE_KEYWORDS = new Set([
  'char', 'const', 'double', 'enum', 'float', 'int', 'long', 'restrict', 'short',
  'signed', 'static', 'struct', 'union', 'unsigned', 'void', 'volatile', '_Bool', 'bool',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'intptr_t', 'uintptr_t', 'size_t', 'ssize_t', 'ptrdiff_t', '__int128', '__uint128_t',
  '__int64', '__int32', '__int16', '__int8', 'uint', 'uchar', 'ushort', 'ulong',
  'id', 'SEL', 'Class', 'IMP', 'BOOL', 'NSInteger', 'NSUInteger', 'CGFloat',
]);

const C_TAG_KEYWORDS = new Set(['struct', 'union', 'enum']);
const C_QUALIFIERS = new Set(['const', 'volatile', 'restrict']);
const C_NON_CAST_PREFIXES = new Set(['sizeof', '_Alignof', 'alignof']);

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', '_Bool',
  'bool', 'true', 'false', 'NULL', 'nullptr', '_Alignof', 'alignof',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'intptr_t', 'uintptr_t', 'size_t', 'ssize_t', 'ptrdiff_t', '__int128', '__uint128_t',
  '__int64', '__int32', '__int16', '__int8', 'uint', 'uchar', 'ushort', 'ulong',
  'id', 'SEL', 'Class', 'IMP', 'BOOL', 'NSInteger', 'NSUInteger', 'CGFloat',
]);

export function lexC(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    if (ch <= ' ') { i++; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < n) i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === '\\' && i + 1 < n) i += 2;
        else i++;
      }
      if (i < n) i++;
      tokens.push({ kind: 'lit', text: q });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-zA-Z_.]/.test(source[i])) i++;
      tokens.push({ kind: 'num', text: source.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ kind: 'ident', text: source.slice(start, i) });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === '->' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||' || two === '<<' || two === '>>' || two === '++' || two === '--') {
      tokens.push({ kind: 'punct', text: two });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', text: ch });
    i++;
  }
  return tokens;
}

function consumeTypeSpecifiers(tokens, startIdx, typeKeywords) {
  let j = startIdx;
  let sawType = false;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (tok.kind === 'ident' && C_TAG_KEYWORDS.has(tok.text)) {
      sawType = true;
      j++;
      if (tokens[j]?.kind === 'ident' && !C_KEYWORDS.has(tokens[j].text)) {
        j++;
      }
      continue;
    }
    if (tok.kind === 'ident' && typeKeywords.has(tok.text)) {
      sawType = true;
      j++;
      continue;
    }
    if (sawType && tok.kind === 'punct' && tok.text === '*') {
      j++;
      continue;
    }
    break;
  }
  return { endIdx: j, sawType };
}

// Remove only generated helper bodies, never arbitrary HEX_* type guards.
const compareCodeUnits = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const semanticHash = value => crypto.createHash('sha256').update(value).digest('hex');

function stripGeneratedHelpers(src, evidence = null) {
  const lines = [];
  let helperDepth = 0;
  let helperLines = [];
  for (const line of src.split('\n')) {
    if (helperDepth) {
      if (evidence) helperLines.push(line);
      if (/^\s*#\s*if(?:n?def)?\b/.test(line)) helperDepth++;
      else if (/^\s*#\s*endif\b/.test(line)) helperDepth--;
      if (!helperDepth && evidence) {
        evidence.helperIds.push(semanticHash(helperLines.join('\n')));
        helperLines = [];
      }
      continue;
    }
    if (/^\s*#\s*ifndef\s+(?:HEX_A64_Q_COPY|HEX_A64_FP_TO_INT_VALUE|HEX_A64_FP_MINMAX|HEX_A64_SVC_DECL|HEX_A64_NEON_ARITH|HEX_A64_NEON_UNARY|HEX_A64_NEON_LANE|HEX_A64_NEON_PERM|HEX_A64_NEON_FP_HELPERS|HEX_A64_NEON_EXT|HEX_A64_NEON_WIDEN|HEX_A64_NEON_REDUCE|HEX_A64_NEON_TBL|HEX_A64_NEON_STRUCT_HELPERS|HEX_A64_NEON_TAIL_HELPERS)\s*$/.test(line)) {
      helperDepth = 1;
      if (evidence) helperLines = [line];
      continue;
    }
    if (!/^\s*#/.test(line)) lines.push(line);
  }
  if (evidence) {
    evidence.helperBlocksValid = helperDepth === 0;
    evidence.helperIds.sort(compareCodeUnits);
  } else if (helperDepth !== 0) {
    throw new Error(`Unclosed generated helper guard (#ifndef without matching #endif, depth=${helperDepth})`);
  }
  return lines.join('\n');
}

function metricTokens(src) {
  return lexC(stripGeneratedHelpers(src));
}

function stripBodyComments(body) {
  let out = '';
  let inStr = null;
  const n = body.length;
  for (let i = 0; i < n; i++) {
    const ch = body[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += body[++i];
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && body[i + 1] === '/') {
      while (i < n && body[i] !== '\n') i++;
      if (i < n) out += '\n';
      continue;
    }
    if (ch === '/' && body[i + 1] === '*') {
      i += 2;
      while (i < n && !(body[i] === '*' && body[i + 1] === '/')) {
        if (body[i] === '\n') out += '\n';
        i++;
      }
      if (i < n) i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseControlHeader(t) {
  const m = t.match(/^(?:(?:\}\s*)?else\s+if|\}\s*while|if|while|for|switch)\s*\(/);
  if (!m) return null;
  const keywordMatch = m[0].match(/(if|while|for|switch)\s*\($/);
  const keyword = keywordMatch ? keywordMatch[1] : '';
  const openIdx = m[0].length - 1;
  let depth = 0;
  let inStr = null;
  let closeIdx = -1;
  for (let i = openIdx; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (ch === '\\' && i + 1 < t.length) {
        i++;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) {
    return {
      keyword,
      condition: t.slice(openIdx + 1).trim(),
      rest: '',
      closed: false,
    };
  }
  return {
    keyword,
    condition: t.slice(openIdx + 1, closeIdx).trim(),
    rest: t.slice(closeIdx + 1).trim(),
    closed: true,
  };
}

function unwrapSingleBlock(s) {
  if (!s.startsWith('{') || !s.endsWith('}') || s.length < 2) return s;
  let depth = 0;
  let inStr = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\' && i + 1 < s.length) i++;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0 && i < s.length - 1) return s;
    }
  }
  return depth === 0 ? s.slice(1, -1).trim() : s;
}

function isControlScaffoldLine(t) {
  if (!t) return true;
  if (
    t === '{' || t === '}' || t === ';' || t === 'do {' || t === 'else' || t === 'else {'
    || t === '} else' || t === '} else {' || t === 'break;' || t === 'continue;'
  ) return true;
  if (/^goto\s+[A-Za-z_$][A-Za-z0-9_$]*;$/.test(t)) return true;
  if (/^(?:loc_|L|bb_)[A-Za-z0-9_$]*:$/.test(t)) return true;
  const ctrl = parseControlHeader(t);
  if (ctrl) {
    if (!ctrl.closed) return true;
    if (ctrl.rest === '' || ctrl.rest === '{' || ctrl.rest === ';') return true;
    return isControlScaffoldLine(ctrl.rest);
  }
  if (/^(?:case\s+.*:|default:)$/.test(t)) return true;
  if (/^#/.test(t) || /^extern\s+/.test(t) || /^typedef\s+/.test(t)) return true;
  return false;
}

function findFunctionBodySpan(src) {
  const n = src.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let lastNonWs = '';
  let stmtStart = 0;
  let bodyOpen = -1;
  while (i < n) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) i += 2;
        else i++;
      }
      if (i < n) i++;
      lastNonWs = q;
      continue;
    }
    if (ch === '#' && (i === 0 || src[i - 1] === '\n')) {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && lastNonWs === ')') {
        const header = src.slice(stmtStart, i);
        if (!/\btypedef\b/.test(header)) {
          bodyOpen = i;
          break;
        }
      }
      braceDepth++;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0) stmtStart = i + 1;
    } else if (ch === ';' && braceDepth === 0 && parenDepth === 0) {
      stmtStart = i + 1;
    }
    if (ch > ' ') lastNonWs = ch;
    i++;
  }
  if (bodyOpen < 0) return null;
  let depth = 1;
  let j = bodyOpen + 1;
  while (j < n && depth > 0) {
    const ch = src[j];
    if (ch === '/' && src[j + 1] === '/') {
      while (j < n && src[j] !== '\n') j++;
      continue;
    }
    if (ch === '/' && src[j + 1] === '*') {
      j += 2;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
      if (j < n) j += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      j++;
      while (j < n && src[j] !== q) {
        if (src[j] === '\\' && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n) j++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    j++;
  }
  if (depth !== 0) return null;
  const bodyClose = j - 1;
  return { start: bodyOpen + 1, end: bodyClose };
}

// Extracts deduplicated non-control statement and branch-condition invariants
// from a function body. This checks a necessary condition for block-deduplication
// compaction: no dropped body statements/calls/stores/returns or if/while/for/switch
// branch conditions. It cannot establish full execution-path or ordering equivalence.
// A deliberately narrow control-flow proof for terminal structured branches.
// #10024: preserve ordered condition evaluations and exact terminal actions;
// a 0..9 unsigned equality chain and x < 10 are equivalent, x < 11 is not.
// Unsupported syntax has no proof; changed bodies then fail the byte-drop exception.
function terminalControlProof(raw, src, span, evidence) {
  if (evidence.helperIds.length || !evidence.helperBlocksValid
      || /\/[/*]|\\|[?]/.test(raw)
      || raw.split('\n').some(line => /^\s*#/.test(line) && !/^\s*#\s*include\s*<stdint\.h>\s*$/.test(line))
      || src.slice(span.end + 1).trim()) return null;
  const prefix = src.slice(0, span.start);
  const header = prefix.match(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)+[A-Za-z_][A-Za-z0-9_]*\s*\(([^()]*)\)\s*\{\s*$/);
  if (!header) return null;
  const unsigned = new Set();
  for (const param of header[1].split(',')) {
    const match = param.trim().match(/^uint(?:8|16|32|64)_t\s+([A-Za-z_][A-Za-z0-9_]*)$/);
    if (match) unsigned.add(match[1]);
  }
  const lines = src.slice(span.start, span.end).split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > 512) return null;
  // #10024: a text-identical, lexically closed control prefix can precede
  // a proved terminal-tail rewrite. In the regression with while/for/switch,
  // rejecting the entire function loses a valid tail-sharing proof.
  // Only complete braced top-level control statements are eligible. No
  // declaration can escape their scope and no goto/label may cross the cut.
  // Keep the entire prefix in the digest: changing any loop, switch, action,
  // or condition (even with identical statement sets) invalidates the proof.
  let depth = 0;
  let prefixEnd = 0;
  let nonterminalControl = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (depth === 0) {
      const ctrl = parseControlHeader(line);
      if (!ctrl?.closed || ctrl.rest !== '{' || !/^(?:if|while|for|switch)$/.test(ctrl.keyword)) break;
      nonterminalControl = ctrl.keyword !== 'if';
    }
    // Restrict braces to ordinary block delimiters. Strings, labels,
    // directives, and nonlocal jumps are outside this proof's domain.
    if (/["'#]/.test(line) || /\bgoto\b/.test(line)
        || (line.includes(':') && !/^(?:case\s+[^:]+|default):$/.test(line))) break;
    if (line === '}') depth--;
    else if (line.endsWith('{') && !/[{}]/.test(line.slice(0, -1))) depth++;
    else if (/[{}]/.test(line)) break;
    if (depth === 0 && nonterminalControl) prefixEnd = i + 1;
  }
  const closedPrefix = lines.splice(0, prefixEnd);
  if (/\b(?:__LINE__|__COUNTER__|__FILE__|__BASE_FILE__|__INCLUDE_LEVEL__)\b/.test(raw)) return null;
  // Avoid applying the unsigned range rewrite after an opaque prefix:
  // only the original ordered tests may be shared in that case.
  if (closedPrefix.length) unsigned.clear();
  let cursor = 0;
  // Only a single forward tail label, after an unconditional return, is
  // supported. Its body must terminate without branches or further jumps.
  const labels = lines.map((line, i) => ({ line, i })).filter(x => /^[A-Za-z_]\w*:$/.test(x.line));
  let tailLabel = null;
  let tailLines = [];
  if (labels.length) {
    if (labels.length !== 1 || labels[0].i < 1 || !/^return\b.*;$/.test(lines[labels[0].i - 1])) return null;
    tailLabel = labels[0].line.slice(0, -1);
    tailLines = lines.splice(labels[0].i + 1);
    lines.pop();
    if (!tailLines.length || !/^return\b.*;$/.test(tailLines.at(-1))) return null;
  }
  let tailDigest = null;
  let budget = 4096;
  const fail = () => { throw new Error('unsupported terminal control proof'); };
  const tick = () => { if (--budget < 0) fail(); };
  const leaf = line => {
    if (tailLabel && line === 'goto ' + tailLabel + ';') return { kind: 'tail' };
    // No nested statements, labels, declarations with blocks, or jumps.
    if (!/^[^;{}#:"']+;$/.test(line)
        || /^(?:if|else|while|for|switch|do|goto|break|continue|case|default)\b/.test(line)) fail();
    // Reject declarations and arbitrary expressions: scope changes must not
    // be hidden by the proof, especially when a goto leaves an inner block.
    if (!/^return\b/.test(line) &&
        !/^(?:\*[^;]+\s=(?!=)|[A-Za-z_]\w*\s*\()[^;]+;$/.test(line)) fail();
    return { kind: /^return\b/.test(line) ? 'return' : 'action', line };
  };
  function parseBlock(nested, depth = 0) {
    if (depth > 32) fail();
    const items = [];
    while (cursor < lines.length) {
      tick();
      const line = lines[cursor++];
      if (line === '}') {
        if (!nested) fail();
        return items;
      }
      if (/^if\s*\(/.test(line)) {
        const ctrl = parseControlHeader(line);
        if (!ctrl?.closed || !ctrl.condition) fail();
        const body = ctrl.rest === '{' ? parseBlock(true, depth + 1) : [leaf(ctrl.rest)];
        items.push({ kind: 'if', condition: ctrl.condition, body });
      } else {
        items.push(leaf(line));
      }
    }
    if (nested) fail();
    return items;
  }
  // Parse only side-effect-ordered && / || over simple comparisons, identifiers
  // or direct calls with simple arguments. Do not reinterpret arbitrary C.
  function conditionTree(condition) {
    const tokens = condition.match(/&&|\|\||==|!=|<=|>=|[()<>,]|[A-Za-z_][A-Za-z0-9_]*|(?:0|[1-9][0-9]*)/g) || [];
    if (tokens.join('') !== condition.replace(/\s/g, '')) fail();
    if (tokens.length > 256) fail();
    let at = 0;
    const ident = x => typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x);
    const number = x => typeof x === 'string' && /^(?:0|[1-9][0-9]*)$/.test(x);
    function atom(depth) {
      tick();
      if (depth > 32) fail();
      if (tokens[at] === '(') {
        at++;
        const node = or(depth + 1);
        if (tokens[at++] !== ')') fail();
        return node;
      }
      const name = tokens[at++];
      if (!ident(name)) fail();
      if (tokens[at] === '(') {
        const args = [];
        at++;
        if (tokens[at] !== ')') {
          do {
            if (args.length) at++;
            const arg = tokens[at++];
            if (!ident(arg) && !number(arg)) fail();
            args.push(arg);
          } while (tokens[at] === ',');
        }
        if (tokens[at++] !== ')') fail();
        return ['atom', name + '(' + args.join(',') + ')'];
      }
      if (['==','!=','<','>','<=','>='].includes(tokens[at])) {
        const op = tokens[at++], rhs = tokens[at++];
        if (!number(rhs) && !ident(rhs)) fail();
        if (op === '<' && unsigned.has(name) && number(rhs) && Number(rhs) >= 1 && Number(rhs) <= 64) {
          return ['any', Array.from({length:Number(rhs)}, (_, i) => ['atom', name + '==' + i])];
        }
        return ['atom', name + op + rhs];
      }
      return ['atom', name];
    }
    function and(depth) {
      const nodes = [atom(depth)];
      while (tokens[at] === '&&') { at++; nodes.push(atom(depth)); }
      return nodes.length === 1 ? nodes[0] : ['all', nodes];
    }
    function or(depth) {
      const nodes = [and(depth)];
      while (tokens[at] === '||') { at++; nodes.push(and(depth)); }
      return nodes.length === 1 ? nodes[0] : ['any', nodes];
    }
    const tree = or(0);
    if (at !== tokens.length) fail();
    return tree;
  }
  const digest = parts => semanticHash(JSON.stringify(parts));
  function branch(node, yes, no) {
    tick();
    if (!yes || !no) fail();
    if (node[0] === 'atom') return digest(['test', node[1], yes, no]);
    let next = node[0] === 'all' ? yes : no;
    for (let i = node[1].length - 1; i >= 0; i--) {
      next = node[0] === 'all' ? branch(node[1][i], next, no) : branch(node[1][i], yes, next);
    }
    return next;
  }
  function compile(items, fallback) {
    let next = fallback;
    let terminal = false;
    for (let i = items.length - 1; i >= 0; i--) {
      tick();
      const item = items[i];
      if (item.kind === 'return') {
        if (i !== items.length - 1) fail();
        next = digest(['return', item.line]);
        terminal = true;
      } else if (item.kind === 'tail') {
        if (!tailDigest || i !== items.length - 1) fail();
        next = tailDigest;
        terminal = true;
      } else if (item.kind === 'action') {
        // An action followed by a test or an outer continuation can change
        // a variable's scope/value; this restricted proof cannot model that.
        if (!terminal) fail();
        next = digest(['action', item.line, next]);
      } else {
        next = branch(conditionTree(item.condition), compile(item.body, next), next);
        terminal = false;
      }
    }
    return next;
  }
  try {
    if (tailLabel) {
      // Avoid jumping into declarations or across lexical scopes. The
      // restricted shared tail contains only stores/direct calls and return.
      if (tailLines.slice(0, -1).some(line =>
        !/^(?:\*[^;]+\s=(?!=)|[A-Za-z_]\w*\s*\()[^;]+;$/.test(line))) fail();
      const tail = tailLines.map(leaf);
      if (tail.some((item, i) => item.kind !== (i === tail.length - 1 ? 'return' : 'action'))) fail();
      tailDigest = compile(tail, null);
    }
    const tree = compile(parseBlock(false), null);
    return tree ? digest(['terminal-control-v3', prefix, closedPrefix, tree]) : null;
  } catch {
    return null;
  }
}

export function extractSemanticBodyMetrics(text) {
  const raw = String(text || '');
  const evidence = { helperIds: [], helperBlocksValid: true };
  const src = stripGeneratedHelpers(raw, evidence);
  const span = findFunctionBodySpan(src);
  if (!span) {
    return {
      bodyFound: false,
      ...evidence,
      controlProofId: null,
      statementIds: [],
      conditionIds: [],
      uniqueStatements: 0,
      uniqueConditions: 0,
      uniqueStatementBytes: 0,
      uniqueCalls: 0,
      uniqueMemStores: 0,
      uniqueReturns: 0,
    };
  }
  const body = stripBodyComments(src.slice(span.start, span.end));
  const seen = new Set();
  const seenConditions = new Set();
  let uniqueStatementBytes = 0;
  let uniqueCalls = 0;
  let uniqueMemStores = 0;
  let uniqueReturns = 0;
  for (const rawLine of body.split('\n')) {
    // Preserve internal whitespace (including in C string literals and tokens).
    let cleaned = rawLine.trim();
    while (cleaned) {
      const ctrl = parseControlHeader(cleaned);
      if (ctrl) {
        if (ctrl.condition) {
          seenConditions.add(`${ctrl.keyword}(${ctrl.condition})`);
        }
        if (!ctrl.closed) {
          cleaned = '';
          break;
        }
        cleaned = unwrapSingleBlock(ctrl.rest);
        continue;
      }
      const elseMatch = cleaned.match(/^(?:\}\s*)?else\s+(.*)$/);
      if (elseMatch && elseMatch[1].trim() !== '{') {
        cleaned = unwrapSingleBlock(elseMatch[1].trim());
        continue;
      }
      break;
    }
    if (isControlScaffoldLine(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    uniqueStatementBytes += Buffer.byteLength(cleaned, 'utf8');
    if (/^return(?:\s|;|$)/.test(cleaned)) uniqueReturns++;
    if (/^[^=]*(?:\*|\[|->)[^=]*=(?!=)/.test(cleaned)) uniqueMemStores++;
    if (/(?:\b(?!if\b|while\b|for\b|switch\b|sizeof\b|_Alignof\b|alignof\b|return\b)[A-Za-z_$][A-Za-z0-9_$]*\s*\(|\)\s*\()/.test(cleaned)) {
      uniqueCalls++;
    }
  }
  return {
    bodyFound: true,
    ...evidence,
    controlProofId: terminalControlProof(raw, src, span, evidence),
    statementIds: [...seen].map(semanticHash).sort(compareCodeUnits),
    conditionIds: [...seenConditions].map(semanticHash).sort(compareCodeUnits),
    uniqueStatements: seen.size,
    uniqueConditions: seenConditions.size,
    uniqueStatementBytes,
    uniqueCalls,
    uniqueMemStores,
    uniqueReturns,
  };
}

export function analyzeDecompiledC(text, { runClang = false, clangBin = 'clang' } = {}) {
  const src = String(text || '');
  const tokens = metricTokens(src);
  const typeKeywords = new Set(C_TYPE_KEYWORDS);
  const declared = new Set();
  let gotoCount = 0;
  let emptyBlocks = 0;
  let castCount = 0;

  // Find the actual function definition, not the first aggregate declaration
  // or prototype in its preamble. Recognize generated typedef names.
  let bodyStart = -1;
  let headerStart = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (t.text === '(') parenDepth++;
    else if (t.text === ')') parenDepth--;
    else if (t.text === '{') {
      if (braceDepth === 0 && parenDepth === 0 &&
          tokens[i - 1]?.text === ')' &&
          !tokens.slice(headerStart, i).some(tok => tok.text === 'typedef')) {
        bodyStart = i;
        break;
      }
      braceDepth++;
    } else if (t.text === '}') braceDepth--;
    else if (t.text === ';' && braceDepth === 0 && parenDepth === 0) {
      if (tokens[headerStart]?.text === 'typedef') {
        // Regression PR1-UNDECL-TO: recognize typedefs with trailing GNU attributes
        // such as `typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));`.
        // Without this, `hex_vec128_t` (and union members typed `hex_vec128_t to;`) were
        // falsely reported as undeclared identifiers whenever no other union bitcast
        // declared a member named `to`.
        let nameIdx = i - 1;
        while (nameIdx >= headerStart + 2 && tokens[nameIdx]?.kind === 'punct' && [')', ']'].includes(tokens[nameIdx].text)) {
          if (tokens[nameIdx].text === ']') {
            let depth = 1;
            let k = nameIdx - 1;
            while (k > headerStart && depth > 0) {
              if (tokens[k].kind === 'punct' && tokens[k].text === ']') depth++;
              else if (tokens[k].kind === 'punct' && tokens[k].text === '[') depth--;
              k--;
            }
            if (depth !== 0) break;
            nameIdx = k;
            continue;
          }
          let depth = 0;
          let k = nameIdx;
          while (k > headerStart) {
            if (tokens[k].kind === 'punct' && tokens[k].text === ')') depth++;
            else if (tokens[k].kind === 'punct' && tokens[k].text === '(') {
              depth--;
              if (depth === 0) break;
            }
            k--;
          }
          if (depth === 0 && k > headerStart && tokens[k - 1]?.kind === 'ident' &&
              (tokens[k - 1].text === '__attribute__' || tokens[k - 1].text === '__attribute' || tokens[k - 1].text === '__declspec')) {
            nameIdx = k - 2;
          } else {
            break;
          }
        }
        if (nameIdx > headerStart + 1 && tokens[nameIdx]?.kind === 'ident' && !C_KEYWORDS.has(tokens[nameIdx].text) && !C_TAG_KEYWORDS.has(tokens[nameIdx - 1]?.text)) {
          typeKeywords.add(tokens[nameIdx].text);
        } else if (nameIdx > headerStart && tokens[nameIdx]?.kind === 'punct' && tokens[nameIdx].text === ')') {
          // Handle function-pointer typedefs such as `typedef void (*handler)(int) __attribute__((packed));`.
          // Walk past trailing parameter-list `(...)` groups to the declarator `(* name)` group.
          let k = nameIdx;
          while (k > headerStart && tokens[k]?.kind === 'punct' && tokens[k].text === ')') {
            let depth = 0;
            let openIdx = k;
            while (openIdx > headerStart) {
              if (tokens[openIdx].kind === 'punct' && tokens[openIdx].text === ')') depth++;
              else if (tokens[openIdx].kind === 'punct' && tokens[openIdx].text === '(') {
                depth--;
                if (depth === 0) break;
              }
              openIdx--;
            }
            if (depth !== 0) break;
            // Check if this parenthesized group contains `(* <ident>)` (or `(* const <ident>)`).
            let inner = openIdx + 1;
            let sawStar = false;
            while (inner < k && ((tokens[inner].kind === 'punct' && tokens[inner].text === '*') ||
                                 (tokens[inner].kind === 'ident' && C_QUALIFIERS.has(tokens[inner].text)))) {
              if (tokens[inner].text === '*') sawStar = true;
              inner++;
            }
            if (sawStar && inner === k - 1 && tokens[inner]?.kind === 'ident' && !C_KEYWORDS.has(tokens[inner].text)) {
              typeKeywords.add(tokens[inner].text);
              break;
            }
            k = openIdx - 1;
          }
        }
      } else {
        // File-scope object declaration, e.g. `extern unsigned char unk_1000[];`.
        let j = headerStart;
        while (j < i && tokens[j].kind === 'ident' &&
               (tokens[j].text === 'extern' || tokens[j].text === 'static' || C_QUALIFIERS.has(tokens[j].text))) j++;
        const { endIdx, sawType } = consumeTypeSpecifiers(tokens, j, typeKeywords);
        const name = tokens[endIdx];
        const after = tokens[endIdx + 1];
        if (sawType && endIdx < i && name?.kind === 'ident' && !C_KEYWORDS.has(name.text) &&
            after?.kind === 'punct' && ['[', ';', '=', ','].includes(after.text)) {
          declared.add(name.text);
        }
      }
      headerStart = i + 1;
    }
  }
  parenDepth = 0;
  for (let i = headerStart; i < bodyStart; i++) {
    const t = tokens[i];
    if (t.kind === 'punct' && t.text === '(') parenDepth++;
    else if (t.kind === 'punct' && t.text === ')') parenDepth--;
    if (parenDepth === 1 && t.kind === 'ident' &&
        !C_KEYWORDS.has(t.text) && !typeKeywords.has(t.text)) {
      const next = tokens[i + 1];
      if (next?.kind === 'punct' && [',', ')', '['].includes(next.text)) {
        declared.add(t.text);
      }
    }
  }

  // First pass over body: collect local declarations and labels.
  if (bodyStart >= 0) {
    for (let i = bodyStart + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind === 'punct' && t.text === '{' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.text === '}') {
        emptyBlocks++;
      }
      if (t.kind === 'ident' && t.text === 'goto') gotoCount++;

      // Detect C cast: `( <type-specifier>+ [*]* ) <expr>` (exclude sizeof/alignof & non-type keywords like true/false/NULL)
      if (t.kind === 'punct' && t.text === '(') {
        const prev = tokens[i - 1];
        const isNonCastPrefix = prev?.kind === 'ident' && C_NON_CAST_PREFIXES.has(prev.text);
        if (!isNonCastPrefix && tokens[i + 1]?.kind === 'ident' && typeKeywords.has(tokens[i + 1].text)) {
          const { endIdx, sawType } = consumeTypeSpecifiers(tokens, i + 1, typeKeywords);
          const close = tokens[endIdx];
          const afterClose = tokens[endIdx + 1];
          const followedByExpr = Boolean(afterClose)
            && !(afterClose.kind === 'punct' && (afterClose.text === ';' || afterClose.text === ',' || afterClose.text === ')' || afterClose.text === ']'));
          if (sawType && close?.kind === 'punct' && close.text === ')' && followedByExpr) {
            castCount++;
          }
        }
      }

      // Label: `ident :`
      if (t.kind === 'ident' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.text === ':') {
        declared.add(t.text);
      }

      // Local declaration(s): `<type-specifier>+ [*]* <ident> [;|=|[|,] ... ;`
      if (t.kind === 'ident' && typeKeywords.has(t.text)) {
        const prev = tokens[i - 1];
        const prevIsType = prev?.kind === 'ident' && typeKeywords.has(prev.text);
        if (!prevIsType) {
          const { endIdx } = consumeTypeSpecifiers(tokens, i, typeKeywords);
          if (tokens[endIdx]?.kind === 'ident' && !C_KEYWORDS.has(tokens[endIdx].text)) {
            const after = tokens[endIdx + 1];
            if (after && after.kind === 'punct' && (after.text === ';' || after.text === '=' || after.text === '[' || after.text === ',')) {
              declared.add(tokens[endIdx].text);
              // Collect additional declarators separated by top-level `,` until `;`
              let k = endIdx + 1;
              let depth = 0;
              while (k < tokens.length) {
                const tk = tokens[k];
                if (tk.kind === 'punct') {
                  if (tk.text === '(' || tk.text === '[' || tk.text === '{') {
                    depth++;
                  } else if (tk.text === ')' || tk.text === ']' || tk.text === '}') {
                    if (depth === 0) break;
                    depth--;
                  } else if (depth === 0 && tk.text === ';') {
                    break;
                  } else if (depth === 0 && tk.text === ',') {
                    let m = k + 1;
                    while (m < tokens.length && (
                      (tokens[m].kind === 'punct' && tokens[m].text === '*')
                      || (tokens[m].kind === 'ident' && C_QUALIFIERS.has(tokens[m].text))
                    )) m++;
                    if (tokens[m]?.kind === 'ident' && !C_KEYWORDS.has(tokens[m].text)) {
                      const nextAfter = tokens[m + 1];
                      if (nextAfter && nextAfter.kind === 'punct' && (nextAfter.text === ';' || nextAfter.text === '=' || nextAfter.text === '[' || nextAfter.text === ',')) {
                        declared.add(tokens[m].text);
                        k = m;
                      }
                    }
                  }
                }
                k++;
              }
            }
          }
        }
      }
    }
  }

  // Second pass over body: find undeclared value identifiers.
  const undeclared = new Set();
  if (bodyStart >= 0) {
    for (let i = bodyStart + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== 'ident') continue;
      if (C_KEYWORDS.has(t.text) || typeKeywords.has(t.text) || declared.has(t.text)) continue;
      if (t.text.startsWith('__') || t.text.startsWith('sub_') || t.text.startsWith('loc_')) continue;
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      // Skip function calls `foo(`, struct members `.foo` / `->foo`, labels `goto L1` / `L1:`
      if (next?.kind === 'punct' && (next.text === '(' || next.text === ':')) continue;
      if (prev?.kind === 'punct' && (prev.text === '.' || prev.text === '->')) continue;
      if (prev?.kind === 'ident' && (prev.text === 'goto' || prev.text === 'struct' || prev.text === 'union' || prev.text === 'enum')) continue;
      undeclared.add(t.text);
    }
  }

  let clangSyntaxOk = null;
  let clangError = null;
  if (runClang) {
    if (!src.trim()) {
      clangSyntaxOk = false;
      clangError = 'empty C source';
    } else {
      const prelude = [
        '#include <stdint.h>',
        '#include <stdbool.h>',
        '#include <stddef.h>',
        'typedef unsigned int uint;',
        'typedef unsigned char uchar;',
        'typedef unsigned short ushort;',
        'typedef unsigned long ulong;',
        'typedef long long __int64;',
        'typedef void* id;',
        'typedef void* SEL;',
        'typedef void* Class;',
        src,
      ].join('\n');
      const r = spawnSync(clangBin, ['-x', 'c', '-fsyntax-only', '-std=gnu11', '-Wno-implicit-function-declaration', '-Wno-int-conversion', '-Wno-incompatible-pointer-types', '-'], {
        input: prelude,
        encoding: 'utf8',
      });
      if (r.error) {
        clangSyntaxOk = false;
        clangError = `clang invocation failed: ${r.error.message}`;
      } else {
        clangSyntaxOk = r.status === 0;
        if (!clangSyntaxOk) {
          clangError = (r.stderr || '').split('\n').find((l) => l.includes('error:'))
            || (r.stderr || '').trim()
            || `clang exited with status ${r.status}`;
        }
      }
    }
  }

  const unknownArgCalls = (src.match(/\/\*\s*arguments unknown\s*\*\//g) || []).length;
  const semantic = extractSemanticBodyMetrics(src);
  return {
    bytes: Buffer.byteLength(src, 'utf8'),
    lines: src ? src.split('\n').length : 0,
    gotoCount,
    castCount,
    emptyBlocks,
    unknownArgCalls,
    undeclaredCount: undeclared.size,
    undeclaredNames: [...undeclared].sort(),
    ...semantic,
    clangSyntaxOk,
    clangError,
  };
}

export function measureGoldenManifest({ repoRoot = DEFAULT_ROOT, runClang = false, clangBin = 'clang' } = {}) {
  const manifestPath = path.join(repoRoot, 'tests/fixtures/decomp-golden/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = manifest.functions || manifest.entries || [];
  let totalBytes = 0;
  let totalLines = 0;
  let totalGotos = 0;
  let totalCasts = 0;
  let totalEmptyBlocks = 0;
  let totalUndeclared = 0;
  let clangPass = 0;
  let missingSourceCount = 0;
  const perFunction = [];

  for (const fn of entries) {
    let code = fn.expected_c || fn.c || fn.output || '';
    if (!code && fn.id) {
      const cPath = path.join(repoRoot, 'tests/fixtures/decomp-golden/outputs', `${fn.id}.c`);
      const cPathAlt = path.join(repoRoot, 'tests/fixtures/decomp-golden', `${fn.id}.c`);
      if (fs.existsSync(cPath)) code = fs.readFileSync(cPath, 'utf8');
      else if (fs.existsSync(cPathAlt)) code = fs.readFileSync(cPathAlt, 'utf8');
    }
    if (!code || !String(code).trim()) {
      missingSourceCount++;
      perFunction.push({
        name: fn.name || fn.id,
        missingSource: true,
        bytes: 0,
        lines: 0,
        gotoCount: 0,
        castCount: 0,
        emptyBlocks: 0,
        unknownArgCalls: 0,
        undeclaredCount: 0,
        undeclaredNames: [],
        clangSyntaxOk: runClang ? false : null,
        clangError: runClang ? 'missing decompiled C source' : null,
      });
      continue;
    }
    const m = analyzeDecompiledC(code, { runClang, clangBin });
    totalBytes += m.bytes;
    totalLines += m.lines;
    totalGotos += m.gotoCount;
    totalCasts += m.castCount;
    totalEmptyBlocks += m.emptyBlocks;
    totalUndeclared += m.undeclaredCount;
    if (m.clangSyntaxOk === true) clangPass++;
    perFunction.push({ name: fn.name || fn.id, missingSource: false, ...m });
  }

  return {
    ok: missingSourceCount === 0,
    count: entries.length,
    missingSourceCount,
    totalBytes,
    totalLines,
    totalGotos,
    totalCasts,
    totalEmptyBlocks,
    totalUndeclared,
    clangPass: runClang ? clangPass : null,
    perFunction,
  };
}

// ---------------------------------------------------------------------------
// Corpus & Native Decompiler Quality Measurement (WO-1 Stage Q)
// ---------------------------------------------------------------------------

export function isEmptyDecompiledOutput(text) {
  const src = String(text ?? '');
  if (src.trim().length === 0) return true;
  if (!src.includes('{')) return true;
  return false;
}

export function classifyClangError(stderr) {
  const lines = String(stderr || '').split('\n');
  const errLine = lines.find((l) => /\berror:\s*/.test(l));
  if (!errLine) return 'other_error';
  let msg = errLine.replace(/^.*?\berror:\s*/, '').trim();
  // Strip trailing `; did you mean '...'?` suggestion suffix
  msg = msg.replace(/;\s*did you mean '[^']*'\?$/, '');
  // Normalize quoted identifiers/types/tokens and numeric literals for stable grouping
  msg = msg.replace(/'[^']*'/g, "'...'");
  msg = msg.replace(/\b0x[0-9a-fA-F]+\b/g, '0x...');
  msg = msg.replace(/\b\d+\b/g, 'N');
  return msg || 'other_error';
}

export function checkClangSyntaxC(text, {
  clangBin = 'clang',
  timeoutMs = DEFAULT_CLANG_TIMEOUT_MS,
} = {}) {
  if (isEmptyDecompiledOutput(text)) {
    return { ok: false, errorKind: 'empty_output' };
  }
  const input = `${CLANG_CORPUS_PRELUDE}${String(text)}`;
  const r = spawnSync(clangBin, CLANG_CORPUS_ARGS, {
    input,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: timeoutMs,
  });
  if (r.error) {
    throw new Error(`Failed to execute ${clangBin}: ${r.error.message}`);
  }
  if (r.signal !== null && r.signal !== undefined) {
    throw new Error(`${clangBin} terminated abnormally by signal ${r.signal}`);
  }
  const ok = r.status === 0;
  return {
    ok,
    errorKind: ok ? null : classifyClangError(r.stderr),
  };
}

export function checkClangSyntaxCAsync(text, {
  clangBin = 'clang',
  timeoutMs = DEFAULT_CLANG_TIMEOUT_MS,
} = {}) {
  if (isEmptyDecompiledOutput(text)) {
    return Promise.resolve({ ok: false, errorKind: 'empty_output' });
  }
  const input = `${CLANG_CORPUS_PRELUDE}${String(text)}`;
  return new Promise((resolve, reject) => {
    const child = spawn(clangBin, CLANG_CORPUS_ARGS, {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeoutMs)
      : null;

    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(new Error(`Failed to execute ${clangBin}: ${err.message}`)));
    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(new Error(`${clangBin} timed out after ${timeoutMs}ms`));
        return;
      }
      if (signal !== null && signal !== undefined) {
        finish(new Error(`${clangBin} terminated abnormally by signal ${signal}`));
        return;
      }
      const ok = code === 0;
      finish(null, {
        ok,
        errorKind: ok ? null : classifyClangError(stderr),
      });
    });
    child.stdin.end(input);
  });
}

function collectCppSources(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCppSources(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.cpp')) {
      if (entry.name.endsWith('_wasm.cpp')) continue;
      if (entry.name.startsWith('ida_')) continue;
      out.push(full);
    }
  }
  return out;
}

// REG-RUNNER-REJECT-EPIPE: main d1edefd1 failed with `accepted a malformed code
// map: field 3 = "junk"`. The runner rejects a bad --code-map before it reads
// stdin, so the write of the input can end in EPIPE. The exit code and the empty
// output still have to prove the rejection. Regression:
// tests/validation/wo1-q-corpus-and-measure.test.mjs.
export function nativeRunnerRejected({ error, status, stdout }) {
  return (!error || error.code === 'EPIPE') && status === 2 && String(stdout ?? '').trim() === '';
}

// Exercise the actual newly linked executable, not the injected fake runner.
// Historical external worktrees are measured with their original protocol.
function verifyNativeRunnerProtocol(nativeBin) {
  const run = (args, input) => spawnSync(nativeBin, args, {
    input, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    killSignal: 'SIGKILL',
  });
  const row = (idx, words, abi) =>
    [idx, '0x1000', 'protocol_fixture', words, ...(abi === undefined ? [] : [abi])].join('\t') + '\n';
  const good = run(['--default-abi', 'darwin'],
    row(1, 'd65f03c0') + row(2, '0xD65F03C0', 'swift') + row(3, 'd65f03c0', 'aapcs64') + row(4, 'd65f03c0'));
  if (good.error || good.status !== 0) throw Error('Native runner protocol smoke failed: ' + (good.stderr || good.error?.message));
  const records = good.stdout.trim().split('\n').map(JSON.parse);
  const expected = ['darwin', 'darwin_swift', 'aapcs64', 'darwin'];
  if (records.length !== expected.length || records.some((r, i) =>
    r.idx !== i + 1 || r.abi !== expected[i] || r.status !== 0 || !r.text)) {
    throw Error('Native runner ABI protocol smoke produced unexpected records');
  }
  const equalsFlag = run(['--default-abi=swift'], row(5, 'd65f03c0'));
  if (equalsFlag.error || equalsFlag.status !== 0 || JSON.parse(equalsFlag.stdout).abi !== 'darwin_swift') {
    throw Error('Native runner --default-abi= protocol smoke failed');
  }
  const invalid = [
    [[], row(6, 'd65f03c0', 'invalid-abi')],
    [['--default-abi', 'invalid-abi'], row(6, 'd65f03c0')],
    ...['d65f03c0,bad!', 'd65f03c0,', 'd65f03c0,,d65f03c0', '100000000', '0x', '-1', 'd65f03c0 d65f03c0'].map(words => [[], row(7, words)]),
  ];
  for (const [args, input] of invalid) {
    const result = run(args, input);
    if (!nativeRunnerRejected(result)) {
      throw Error('Native runner accepted malformed protocol input: ' + JSON.stringify({args, input}));
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-code-map-'));
  try {
    const image = path.join(dir, 'image'), map = path.join(dir, 'map');
    const le = words => Buffer.from(Uint32Array.from(words).buffer);
    // add x0,x0,#1; ret and add x0,x0,x2; ret. The second ignores X1.
    fs.writeFileSync(image, le([0x91000400, 0xd65f03c0, 0x8b020000, 0xd65f03c0]));
    const withMap = (rows, input) => {
      fs.writeFileSync(map, rows.map(r => r.join('\t') + '\n').join(''));
      return run(['--code-map', map], input);
    };
    // Regression REG-CODE-MAP-FIELDS: `junk` was read as offset 0.
    const fields = ['8', '5000', image, '0', '8'];
    for (const [k, bad] of [[0, 'junk'], [1, '50zz'], [3, 'junk'], [3, ''], [4, '8x'], [4, '99999999999999999999999']]) {
      const result = withMap([fields.with(k, bad)], row(8, 'd65f03c0'));
      if (!nativeRunnerRejected(result)) {
        throw Error(`Native runner accepted a malformed code map: field ${k} = ${JSON.stringify(bad)}`);
      }
    }
    // 64 unmapped direct targets (never executed) precede the two mapped ones,
    // whose code proves that the unknown X1 of the tail call is not read.
    const branch = (op, from, to) => (op | ((to - from) & 0x3ffffff)) >>> 0;
    const words = [branch(0x14000000, 0, 65), ...Array.from({length: 64}, (_, i) => branch(0x94000000, i + 1, 0x2000 + i)),
      0xa9be4ff4, 0xa9017bfd, 0x910043fd, 0xaa0003f3, 0xf9401000, branch(0x94000000, 70, 0x1000),
      0xa9420a60, 0xa9417bfd, 0xa8c24ff4, branch(0x14000000, 74, 0x1002)];
    const input = row(9, words.map(w => w.toString(16)).join(','));
    const status = r => r.error || r.status !== 0 ? null : JSON.parse(r.stdout).status;
    const without = status(run([], input)), mapped = status(withMap([['9', '5000', image, '0', '16']], input));
    if (without === 0 || without === null || mapped !== 0) {
      throw Error(`Native runner lost a mapped callee behind 64 unmapped ones: ${without} -> ${mapped}`);
    }
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  console.log('Native runner protocol smoke: PASS');
}

export function compileNativeRunner({
  repoRoot = DEFAULT_ROOT,
  outBin = path.join(repoRoot, 'tools/decompiler/quality/native-decompile-runner'),
  cxx = 'clang++',
} = {}) {
  const cppSrcDir = path.join(repoRoot, 'cpp/src');
  const runnerSrc = path.join(repoRoot, 'tools/decompiler/quality/native-decompile-runner.cpp');
  const sources = collectCppSources(cppSrcDir).sort();
  fs.mkdirSync(path.dirname(outBin), { recursive: true });
  const tmpBin = `${outBin}.tmp.${process.pid}`;
  const compileFlags = nativeBuildFlags(repoRoot);
  const args = [
    ...compileFlags,
    runnerSrc,
    ...sources,
    '-o',
    tmpBin,
  ];
  const run = (command,argv,env=process.env) => spawnSync(command,argv,{encoding:'utf8',maxBuffer:16*1024*1024,env});
  let r;
  if (process.env.HEX_CI_CCACHE === '1' && process.env.HEX_CI_SPLIT_NATIVE === '1') {
    const objectDir=fs.mkdtempSync(path.join(path.dirname(outBin),'quality-objects-'));
    try{
      const flags=compileFlags;
      const objects=[runnerSrc,...sources].map((source,index)=>{
        const obj=path.join(objectDir,index+'.o');
        const invocation=compilerCommand(cxx,[...flags,'-c',source,'-o',obj]);
        const result=run(invocation.command,invocation.args,invocation.env);
        if(result.error||result.status!==0)throw Error('Native object compile failed: '+(result.stderr||result.error?.message||result.status));
        return obj;
      });
      r=run(cxx,[...flags,...objects,'-o',tmpBin]);
    }finally{fs.rmSync(objectDir,{recursive:true,force:true});}
  }else{
    r=run(cxx,args);
  }
  if (r.error || r.status !== 0) {
    fs.rmSync(tmpBin, { force: true });
    throw new Error(`Native runner compile failed (exit ${r.status}): ${r.stderr || r.error?.message || ''}`);
  }
  try {
    if (path.resolve(repoRoot) === DEFAULT_ROOT) verifyNativeRunnerProtocol(path.resolve(tmpBin));
  } catch (error) {
    fs.rmSync(tmpBin, { force: true });
    throw error;
  }
  fs.renameSync(tmpBin, outBin);
  return outBin;
}

const isNativeInt32 = v => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;
const isNativeRecord = rec => rec !== null && typeof rec === 'object' &&
  Number.isSafeInteger(rec.idx) && isNativeInt32(rec.status) && isNativeInt32(rec.tier) && typeof rec.text === 'string';

export function runNativeCorpus({
  corpus,
  nativeBin,
  chunkSize = DEFAULT_NATIVE_CHUNK_SIZE,
  chunkTimeoutMs = DEFAULT_NATIVE_CHUNK_TIMEOUT_MS,
  abiMode = ABI_MODE_LEGACY_AAPCS64,
  localCache = null,
  spawnNative = spawnSync,
}) {
  const mode = validateAbiMode(abiMode);
  const fns = corpus.functions || [];
  const byIdx = new Map();
  if (fns.length === 0) return byIdx;
  const allIds=fns.map((fn,i)=>fn.idx??i);
  if(!allIds.every(Number.isSafeInteger)||new Set(allIds).size!==allIds.length)throw Error('invalid or duplicate corpus function index');

  const binaryDigest=localCache?executableDigest(nativeBin):null;
  const effectiveChunkSize = Math.max(1, Math.floor(Number(chunkSize) || DEFAULT_NATIVE_CHUNK_SIZE));
  for (let offset = 0, chunkIdx = 0; offset < fns.length; offset += effectiveChunkSize, chunkIdx++) {
    const slice = fns.slice(offset, offset + effectiveChunkSize);
    const startPos = offset;
    const endPos = offset + slice.length - 1;
    const firstFnIdx = slice[0]?.idx ?? startPos;
    const lastFnIdx = slice[slice.length - 1]?.idx ?? endPos;

    const tsvLines = new Array(slice.length);
    const expectedAbiByIdx = mode === ABI_MODE_LEGACY_AAPCS64 ? null : new Map();
    for (let i = 0; i < slice.length; i++) {
      const fn = slice[i];
      const idx = fn.idx ?? (offset + i);
      const base = String(fn.base ?? '0');
      const name = String(fn.name || `sub_${idx}`).replace(/[\t\r\n]/g, '_');
      const hex = Array.isArray(fn.words_hex) ? fn.words_hex.join(',') : String(fn.words_hex || '');
      if (mode === ABI_MODE_LEGACY_AAPCS64) {
        tsvLines[i] = `${idx}\t${base}\t${name}\t${hex}`;
      } else {
        const abi = resolveFunctionAbi(fn, mode);
        expectedAbiByIdx.set(idx, abi);
        tsvLines[i] = `${idx}\t${base}\t${name}\t${hex}\t${abi}`;
      }
    }
    const input = `${tsvLines.join('\n')}\n`;
    const expectedIds=allIds.slice(offset,offset+slice.length);
    const parseRecords=stdout=>{
      const expected=new Set(expectedIds),records=[];
      for(const line of stdout.split('\n')){
        if(!line.trim())continue;
        const rec=JSON.parse(line);
        if(!isNativeRecord(rec)||!expected.delete(rec.idx))throw Error('unexpected, duplicate or malformed native result in chunk '+chunkIdx);
        if (expectedAbiByIdx !== null) {
          const expectedAbi = expectedAbiByIdx.get(rec.idx);
          if (!expectedAbi || typeof rec.abi !== 'string' || rec.abi !== expectedAbi) {
            throw new Error(
              `Native runner ABI protocol mismatch on chunk ${chunkIdx} for idx ${rec.idx}: expected abi '${expectedAbi ?? '(unexpected idx)'}', got '${rec.abi ?? '(missing)'}' (runner may not support 5-column ABI TSV protocol)`,
            );
          }
        }
        records.push(rec);
      }
      if(expected.size)throw Error('missing native results in chunk '+chunkIdx);
      return records;
    };
    // The input (cache key) carries the ABI column in corpus-accurate mode.
    const key=localCache?.key('native-chunk',{binaryDigest,inputDigest:bytesDigest(input),chunkTimeoutMs,expectedIds});
    const cached=key?localCache.read(key,stdout=>{parseRecords(stdout);return true;}):null;
    let records;
    if(cached!==null){
      records=parseRecords(cached);
    }else{
      const r = spawnNative(nativeBin, [], {
        input,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: chunkTimeoutMs,
        killSignal: 'SIGKILL', // A runner that ignores SIGTERM must not outlive the chunk deadline.
      });
      if (r.error || (r.signal !== null && r.signal !== undefined) || r.status !== 0) {
        const detail = r.error?.code === 'ETIMEDOUT'
          ? `timed out after ${chunkTimeoutMs}ms`
          : r.error
            ? `could not start runner (${r.error.code || 'unknown error'}): ${r.error.message}`
            : r.signal
              ? `terminated by signal ${r.signal}`
              : `exit ${r.status}: ${r.stderr || ''}`;
        throw new Error(
          `Native runner failed on chunk ${chunkIdx} (items ${startPos}..${endPos}, idx ${firstFnIdx}..${lastFnIdx}): ${detail}`,
        );
      }
      records=parseRecords(r.stdout);
      if(key)writeCacheBestEffort(localCache,key,r.stdout);
    }
    for(const rec of records)byIdx.set(rec.idx,rec);
  }
  return byIdx;
}

function createAccumulator() {
  return {
    total: 0,
    successCount: 0,
    emptyOutputCount: 0,
    clangCheckedCount: 0,
    clangPassCount: 0,
    undeclaredNames: 0,
    emptyBlocks: 0,
    totalGotos: 0,
    totalCasts: 0,
    totalBytes: 0,
    totalLines: 0,
    totalUniqueStatements: 0,
    totalUniqueConditions: 0,
    totalUniqueStatementBytes: 0,
    totalUniqueCalls: 0,
    totalUniqueMemStores: 0,
    totalUniqueReturns: 0,
    statusCounts: {},
    errorKinds: {},
  };
}

function sortErrorKinds(obj) {
  const entries = Object.entries(obj).sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1));
  return Object.fromEntries(entries);
}

function finalizeAccumulator(acc, runClang) {
  const successRate = acc.total > 0 ? Number((acc.successCount / acc.total).toFixed(6)) : 0;
  const clangPassRate = runClang && acc.clangCheckedCount > 0
    ? Number((acc.clangPassCount / acc.clangCheckedCount).toFixed(6))
    : (runClang ? 0 : null);
  const clangPassRateOfTotal = runClang && acc.total > 0
    ? Number((acc.clangPassCount / acc.total).toFixed(6))
    : (runClang ? 0 : null);
  const undeclaredPerSuccess = acc.successCount > 0
    ? Number((acc.undeclaredNames / acc.successCount).toFixed(6))
    : 0;
  const emptyBlocksPerSuccess = acc.successCount > 0
    ? Number((acc.emptyBlocks / acc.successCount).toFixed(6))
    : 0;
  return {
    total: acc.total,
    successCount: acc.successCount,
    successRate,
    emptyOutputCount: acc.emptyOutputCount,
    clangCheckedCount: runClang ? acc.clangCheckedCount : 0,
    clangPassCount: runClang ? acc.clangPassCount : 0,
    clangPassRate,
    clangPassRateOfTotal,
    undeclaredNames: acc.undeclaredNames,
    undeclaredPerSuccess,
    emptyBlocks: acc.emptyBlocks,
    emptyBlocksPerSuccess,
    totalGotos: acc.totalGotos,
    totalCasts: acc.totalCasts,
    totalBytes: acc.totalBytes,
    totalLines: acc.totalLines,
    totalUniqueStatements: acc.totalUniqueStatements,
    totalUniqueConditions: acc.totalUniqueConditions,
    totalUniqueStatementBytes: acc.totalUniqueStatementBytes,
    totalUniqueCalls: acc.totalUniqueCalls,
    totalUniqueMemStores: acc.totalUniqueMemStores,
    totalUniqueReturns: acc.totalUniqueReturns,
    statusCounts: acc.statusCounts,
    errorKinds: sortErrorKinds(acc.errorKinds),
  };
}

export async function measureCorpus({
  corpus = null,
  corpusPath = null,
  nativeBin = null,
  nativeResults = null,
  repoRoot = DEFAULT_ROOT,
  runClang = true,
  clangBin = 'clang',
  cxx = 'clang++',
  clangTimeoutMs = DEFAULT_CLANG_TIMEOUT_MS,
  chunkSize = DEFAULT_NATIVE_CHUNK_SIZE,
  chunkTimeoutMs = DEFAULT_NATIVE_CHUNK_TIMEOUT_MS,
  concurrency = Math.max(1, Math.min(8, os.cpus().length || 4)),
  commitSha = null,
  abiMode = ABI_MODE_LEGACY_AAPCS64,
  includeFunctionEvidence = false,
  functionOutputPath = null,
} = {}) {
  const resolvedAbiMode = validateAbiMode(abiMode);
  let loadedCorpus = corpus;
  let computedCorpusSha256 = null;
  if (!loadedCorpus) {
    const rawBytes = fs.readFileSync(corpusPath);
    computedCorpusSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
    loadedCorpus = JSON.parse(rawBytes.toString('utf8'));
  } else if (loadedCorpus.corpusSha256) {
    computedCorpusSha256 = loadedCorpus.corpusSha256;
  } else {
    computedCorpusSha256 = crypto.createHash('sha256').update(`${JSON.stringify(loadedCorpus)}\n`).digest('hex');
  }
  const fns = loadedCorpus.functions || [];
  const toolchainContract = process.env.HEX_CI_QUALITY_PROVENANCE === '1'
    ? qualityToolchainContract({clangBin,cxx,runClang,clangTimeoutMs,chunkSize,chunkTimeoutMs}) : null;
  const localCache=process.env.HEX_CI_QUALITY_CACHE_DIR?createLocalQualityCache({
    root:process.env.HEX_CI_QUALITY_CACHE_DIR,scope:process.env.HEX_CI_QUALITY_CACHE_SCOPE,
  }):null;

  let resultsByIdx = nativeResults;
  if (!resultsByIdx) {
    let binPath = nativeBin;
    if (!binPath || !fs.existsSync(binPath)) {
      binPath = compileNativeRunner({
        repoRoot,
        cxx,
        outBin: binPath || path.join(repoRoot, 'tools/decompiler/quality/native-decompile-runner'),
      });
    }
    resultsByIdx = runNativeCorpus({
      corpus: loadedCorpus,
      nativeBin: binPath,
      chunkSize,
      chunkTimeoutMs,
      abiMode: resolvedAbiMode,
      localCache,
    });
  }

  // Precomputed results must satisfy the same provenance contract as
  // live runner output; never relabel legacy AAPCS64 results as accurate.
  if (nativeResults && resolvedAbiMode === ABI_MODE_CORPUS_ACCURATE) {
    const expectedByIdx = new Map(fns.map((fn, i) => [fn.idx ?? i, resolveFunctionAbi(fn, resolvedAbiMode)]));
    for (const [idx, rec] of resultsByIdx) {
      const expected = expectedByIdx.get(idx);
      if (!expected || rec?.abi !== expected || rec.idx !== idx) {
        throw new Error(`Native result ABI protocol mismatch for idx ${idx}: expected abi '${expected ?? '(unexpected idx)'}', got '${rec?.abi ?? '(missing)'}'`);
      }
    }
    for (const idx of expectedByIdx.keys()) {
      if (!resultsByIdx.has(idx)) throw new Error(`Native result ABI protocol mismatch: missing idx ${idx}`);
    }
  }
  // Legacy mode: older runners echo no ABI, but an explicit nonempty echo
  // other than AAPCS64 means the result came from a Darwin/Swift run and must
  // not be counted as legacy-aapcs64 (PR #10016 review thread 4838360729).
  if (resolvedAbiMode === ABI_MODE_LEGACY_AAPCS64) {
    for (const [idx, rec] of resultsByIdx) {
      const echo = rec?.abi;
      if (echo === undefined || echo === null || (typeof echo === 'string' && echo.trim() === '')) continue;
      if (typeof echo !== 'string') {
        throw new Error(`Native result ABI protocol mismatch for idx ${idx}: legacy-aapcs64 mode got non-string abi (${typeof echo})`);
      }
      let normalized;
      try {
        normalized = normalizeAbiName(echo);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Unsupported ABI mode:')) {
          normalized = null;
        } else {
          throw err;
        }
      }
      if (normalized !== 'aapcs64') {
        throw new Error(`Native result ABI protocol mismatch for idx ${idx}: legacy-aapcs64 mode got abi '${String(echo)}'`);
      }
    }
  }

  const overallAcc = createAccumulator();
  const stratumAccs = new Map();
  const clangJobs = [];
  const functionMetrics = {};
  const functionDiagnostics = {};
  const abiCounts = {};
  const functionEvidence = includeFunctionEvidence ? new Map() : null;
  const functionOutputs = functionOutputPath ? Object.create(null) : null;
  if(functionEvidence && resultsByIdx.size!==fns.length)throw Error('incomplete native function evidence');

  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i];
    const idx = fn.idx ?? i;
    const fnAbi = resolveFunctionAbi(fn, resolvedAbiMode);
    abiCounts[fnAbi] = (abiCounts[fnAbi] || 0) + 1;
    const stratum = fn.stratum || 'unknown';
    if (!stratumAccs.has(stratum)) stratumAccs.set(stratum, createAccumulator());
    const sAcc = stratumAccs.get(stratum);

    const rec = resultsByIdx.get(idx) || { idx, status: -1, text: '' };
    if(functionEvidence){
      if(!Number.isSafeInteger(idx)||functionEvidence.has(idx)||!resultsByIdx.has(idx)||rec.idx!==idx||!isNativeRecord(rec))throw Error('invalid native function evidence for '+idx);
      functionEvidence.set(idx,{idx,status:rec.status,tier:rec.tier,textSha256:crypto.createHash('sha256').update(rec.text,'utf8').digest('hex'),clang:null});
    }
    if (functionOutputs && rec.status === 0) functionOutputs[String(idx)] = rec.text;
    const statusKey = String(rec.status);
    const diagnostic = { status: rec.status, tier: rec.tier ?? null, bytes: 0, lines: 0, gotos: 0, casts: 0, uniqueStatements: 0, uniqueConditions: 0, uniqueStatementBytes: 0, uniqueCalls: 0, uniqueMemStores: 0, uniqueReturns: 0, clang: null, sha256: null };
    functionDiagnostics[String(idx)] = diagnostic;
    overallAcc.total++;
    sAcc.total++;
    overallAcc.statusCounts[statusKey] = (overallAcc.statusCounts[statusKey] || 0) + 1;
    sAcc.statusCounts[statusKey] = (sAcc.statusCounts[statusKey] || 0) + 1;

    if (rec.status === 0) {
      overallAcc.successCount++;
      sAcc.successCount++;
      const text = String(rec.text || '');
      if (isEmptyDecompiledOutput(text)) {
        overallAcc.emptyOutputCount++;
        sAcc.emptyOutputCount++;
      }
      const m = analyzeDecompiledC(text, { runClang: false });
      functionMetrics[String(idx)] = [m.undeclaredCount, m.emptyBlocks];
      Object.assign(diagnostic, {
        bytes: m.bytes,
        lines: m.lines,
        gotos: m.gotoCount,
        casts: m.castCount,
        bodyFound: m.bodyFound,
        statementIds: m.statementIds,
        conditionIds: m.conditionIds,
        helperIds: m.helperIds,
        helperBlocksValid: m.helperBlocksValid,
        controlProofId: m.controlProofId,
        uniqueStatements: m.uniqueStatements,
        uniqueConditions: m.uniqueConditions,
        uniqueStatementBytes: m.uniqueStatementBytes,
        uniqueCalls: m.uniqueCalls,
        uniqueMemStores: m.uniqueMemStores,
        uniqueReturns: m.uniqueReturns,
        sha256: crypto.createHash('sha256').update(text).digest('hex'),
      });
      overallAcc.undeclaredNames += m.undeclaredCount;
      overallAcc.emptyBlocks += m.emptyBlocks;
      overallAcc.totalGotos += m.gotoCount;
      overallAcc.totalCasts += m.castCount;
      overallAcc.totalBytes += m.bytes;
      overallAcc.totalLines += m.lines;
      overallAcc.totalUniqueStatements += m.uniqueStatements;
      overallAcc.totalUniqueConditions += m.uniqueConditions;
      overallAcc.totalUniqueStatementBytes += m.uniqueStatementBytes;
      overallAcc.totalUniqueCalls += m.uniqueCalls;
      overallAcc.totalUniqueMemStores += m.uniqueMemStores;
      overallAcc.totalUniqueReturns += m.uniqueReturns;

      sAcc.undeclaredNames += m.undeclaredCount;
      sAcc.emptyBlocks += m.emptyBlocks;
      sAcc.totalGotos += m.gotoCount;
      sAcc.totalCasts += m.castCount;
      sAcc.totalBytes += m.bytes;
      sAcc.totalLines += m.lines;
      sAcc.totalUniqueStatements += m.uniqueStatements;
      sAcc.totalUniqueConditions += m.uniqueConditions;
      sAcc.totalUniqueStatementBytes += m.uniqueStatementBytes;
      sAcc.totalUniqueCalls += m.uniqueCalls;
      sAcc.totalUniqueMemStores += m.uniqueMemStores;
      sAcc.totalUniqueReturns += m.uniqueReturns;

      if (runClang) {
        clangJobs.push({ idx, stratum, text, diagnostic });
      }
    }
  }

  if (runClang && clangJobs.length > 0) {
    // Even the fixed stdint prelude resolves mutable compiler/system headers.
    // Executable identity and environment strings do not bind their bytes.
    // Always run Clang; neither disk nor process-local memo can certify syntax
    // until a complete, immutable dependency closure is established.
    const clangEval = text => checkClangSyntaxCAsync(text, {clangBin, timeoutMs:clangTimeoutMs});
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, clangJobs.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const jobIdx = cursor++;
        if (jobIdx >= clangJobs.length) break;
        const job = clangJobs[jobIdx];
        const res = await clangEval(job.text);
        if(functionEvidence)functionEvidence.get(job.idx).clang={ok:res.ok,errorKind:res.ok?null:(res.errorKind||'other_error')};
        job.diagnostic.clang = res.ok ? 'pass' : (res.errorKind || 'other_error');
        const sAcc = stratumAccs.get(job.stratum);
        overallAcc.clangCheckedCount++;
        sAcc.clangCheckedCount++;
        if (res.ok) {
          overallAcc.clangPassCount++;
          sAcc.clangPassCount++;
        } else {
          const kind = res.errorKind || 'other_error';
          overallAcc.errorKinds[kind] = (overallAcc.errorKinds[kind] || 0) + 1;
          sAcc.errorKinds[kind] = (sAcc.errorKinds[kind] || 0) + 1;
        }
      }
    });
    await Promise.all(workers);
  }

  if(localCache)console.error('[quality local cache] '+JSON.stringify(localCache.stats()));
  const byStratum = {};
  for (const [sid, acc] of stratumAccs.entries()) {
    byStratum[sid] = finalizeAccumulator(acc, runClang);
  }
  const overall = finalizeAccumulator(overallAcc, runClang);
  if (functionOutputs) writeJsonAtomic(functionOutputPath, functionOutputs);

  return {
    schemaVersion: 1,
    measurementVersion: CORPUS_MEASUREMENT_VERSION,
    abiMode: resolvedAbiMode,
    abiCounts,
    ...(resolvedAbiMode === ABI_MODE_CORPUS_ACCURATE ? {
      abiPlanSha256: crypto.createHash('sha256')
        .update(JSON.stringify(fns.map((fn, i) => [fn.idx ?? i, resolveFunctionAbi(fn, resolvedAbiMode)])))
        .digest('hex'),
    } : {}),
    ...(toolchainContract ? {toolchainContract} : {}),
    commitSha,
    corpusVersion: loadedCorpus.version || 'v1',
    corpusSha256: computedCorpusSha256,
    totalFunctions: fns.length,
    clangCommand: runClang ? `${clangBin} ${CLANG_CORPUS_ARGS.join(' ')}` : null,
    overall,
    byStratum,
    functionMetrics,
    functionDiagnostics,
    ...(functionEvidence ? {functionEvidence:[...functionEvidence.values()]} : {}),
    errorKinds: overall.errorKinds,
  };
}

function computePairedQuality(curFnMetrics, baseFnMetrics) {
  if (!curFnMetrics || !baseFnMetrics || typeof curFnMetrics !== 'object' || typeof baseFnMetrics !== 'object') {
    return null;
  }
  let pairedCount = 0;
  let curUndeclared = 0;
  let baseUndeclared = 0;
  let curEmptyBlocks = 0;
  let baseEmptyBlocks = 0;
  for (const key of Object.keys(baseFnMetrics)) {
    if (!Object.prototype.hasOwnProperty.call(curFnMetrics, key)) continue;
    const c = curFnMetrics[key];
    const b = baseFnMetrics[key];
    if (!Array.isArray(c) || !Array.isArray(b)) continue;
    pairedCount++;
    curUndeclared += Number(c[0]) || 0;
    baseUndeclared += Number(b[0]) || 0;
    curEmptyBlocks += Number(c[1]) || 0;
    baseEmptyBlocks += Number(b[1]) || 0;
  }
  if (pairedCount === 0) return null;
  return {
    pairedCount,
    curUndeclared,
    baseUndeclared,
    curEmptyBlocks,
    baseEmptyBlocks,
  };
}

const SEMANTIC_INVARIANT_KEYS = [
  'uniqueStatements',
  'uniqueConditions',
  'uniqueStatementBytes',
  'uniqueCalls',
  'uniqueMemStores',
  'uniqueReturns',
];

function hasSemanticDiagnostic(diag) {
  return Boolean(diag)
    && typeof diag === 'object'
    && typeof diag.sha256 === 'string' && /^[0-9a-f]{64}$/.test(diag.sha256)
    && diag.bodyFound === true
    && diag.helperBlocksValid === true
    && Array.isArray(diag.helperIds)
    && diag.helperIds.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))
    && (diag.controlProofId === null || (typeof diag.controlProofId === 'string' && /^[0-9a-f]{64}$/.test(diag.controlProofId)))
    && SEMANTIC_INVARIANT_KEYS.every((k) => Number.isInteger(diag[k]) && diag[k] >= 0)
    && Array.isArray(diag.statementIds)
    && diag.statementIds.length === diag.uniqueStatements
    && diag.statementIds.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))
    && new Set(diag.statementIds).size === diag.statementIds.length
    && Array.isArray(diag.conditionIds)
    && diag.conditionIds.length === diag.uniqueConditions
    && diag.conditionIds.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))
    && new Set(diag.conditionIds).size === diag.conditionIds.length;
}

const REFERENCE_CFG_STRUCTURER_PATH = fileURLToPath(new URL('./reference-cfg-structurer.cpp', import.meta.url));
let cachedReferenceSourceSha256 = null;
export function getReferenceCfgStructurerSha256() {
  if (cachedReferenceSourceSha256 !== null) return cachedReferenceSourceSha256;
  if (!fs.existsSync(REFERENCE_CFG_STRUCTURER_PATH)) return null;
  cachedReferenceSourceSha256 = crypto.createHash('sha256').update(fs.readFileSync(REFERENCE_CFG_STRUCTURER_PATH)).digest('hex');
  return cachedReferenceSourceSha256;
}

function isValidSourceCfgAudit(audit, reference, current, baseline, expectedReferenceSourceSha256 = getReferenceCfgStructurerSha256()) {
  if (!audit || typeof audit !== 'object') return false;
  if (!reference || typeof reference !== 'object') return false;
  if (audit.schema !== 'hex-source-cfg-audit-v1') return false;
  if (reference.schema !== 'hex-source-cfg-reference-v1') return false;
  if (typeof audit.head !== 'string' || !audit.head || audit.head !== current?.commitSha) return false;
  if (typeof audit.base !== 'string' || !audit.base || audit.base !== baseline?.commitSha) return false;
  if (typeof audit.referenceCommitSha !== 'string' || !audit.referenceCommitSha ||
      audit.referenceCommitSha !== baseline?.commitSha) return false;
  if (reference.commitSha !== current?.commitSha || reference.referenceCommitSha !== baseline?.commitSha) return false;
  if (typeof audit.corpusSha256 !== 'string' || !audit.corpusSha256 ||
      audit.corpusSha256 !== current?.corpusSha256 || audit.corpusSha256 !== baseline?.corpusSha256 ||
      reference.corpusSha256 !== audit.corpusSha256) return false;
  if (typeof audit.referenceSourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(audit.referenceSourceSha256)) return false;
  if (reference.referenceSourceSha256 !== audit.referenceSourceSha256) return false;
  // Guard (PR #10024 HeyDeer PRRT_kwDOTzQT387DctQ_, regression
  // tests/validation/wo1-q-corpus-and-measure.test.mjs): fail closed when the
  // local reference-cfg-structurer.cpp SHA-256 is unavailable instead of
  // skipping provenance verification.
  if (typeof expectedReferenceSourceSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(expectedReferenceSourceSha256) ||
      audit.referenceSourceSha256 !== expectedReferenceSourceSha256) return false;
  if (!audit.functions || typeof audit.functions !== 'object') return false;
  if (!reference.functions || typeof reference.functions !== 'object') return false;
  return true;
}

// Fail-closed content and control-flow check for totalBytes >= 15% reductions.
// Changed bodies require a matching supported ordered control proof or an
// independently verified pre-structuring CFG bisimulation audit built from
// baseline's exact commit and bound to exact commit, corpus, and per-function
// SHA-256 identities. EVERY baseline status===0 function must additionally
// preserve 100% of its unique statements, unique statement bytes, unique calls,
// unique memory stores, and unique returns.
export function verifyTotalBytesDeduplication(current, baseline, {
  sourceCfgAudit = null,
  sourceCfgReference = null,
  sourceCfgAuditRawSha256 = null,
  expectedReferenceSourceSha256 = getReferenceCfgStructurerSha256(),
} = {}) {
  const curDiags = current?.functionDiagnostics;
  const baseDiags = baseline?.functionDiagnostics;
  const curOverall = current?.overall;
  const baseOverall = baseline?.overall;
  if (!curDiags || !baseDiags || typeof curDiags !== 'object' || typeof baseDiags !== 'object') {
    return { verified: false, reason: 'missing per-function diagnostics' };
  }
  if ((curOverall?.emptyOutputCount ?? 0) > 0) {
    return { verified: false, reason: 'non-zero emptyOutputCount' };
  }
  const baseSuccessIds = Object.keys(baseDiags).filter((id) => baseDiags[id]?.status === 0);
  if (baseSuccessIds.length === 0) {
    return { verified: false, reason: 'no baseline succeeded functions' };
  }
  if (Number.isInteger(baseOverall?.successCount) && baseSuccessIds.length !== baseOverall.successCount) {
    return {
      verified: false,
      reason: `functionDiagnostics succeeded count (${baseSuccessIds.length}) does not match baseline.overall.successCount (${baseOverall.successCount})`,
    };
  }
  const auditValid = isValidSourceCfgAudit(sourceCfgAudit, sourceCfgReference, current, baseline, expectedReferenceSourceSha256);
  let pairedCount = 0;
  let shrinkingFunctions = 0;
  let sourceCfgProvedCount = 0;
  let baseUniqueStmts = 0;
  let curUniqueStmts = 0;
  let baseUniqueConds = 0;
  let curUniqueConds = 0;
  let curCoveredConds = 0;
  let baseUniqueBytes = 0;
  let curUniqueBytes = 0;
  let baseUniqueCalls = 0;
  let curUniqueCalls = 0;
  let baseUniqueMemStores = 0;
  let curUniqueMemStores = 0;
  let baseUniqueReturns = 0;
  let curUniqueReturns = 0;
  const droppedFunctions = [];

  for (const id of baseSuccessIds) {
    const b = baseDiags[id];
    const c = curDiags[id];
    if (!c || c.status !== 0) {
      return { verified: false, reason: `baseline succeeded function ${id} did not succeed in current` };
    }
    if (!hasSemanticDiagnostic(b) || !hasSemanticDiagnostic(c)) {
      return { verified: false, reason: `missing semantic invariants for function ${id}` };
    }
    pairedCount++;
    if (typeof c.bytes === 'number' && typeof b.bytes === 'number' && c.bytes < b.bytes) {
      shrinkingFunctions++;
    }
    baseUniqueStmts += b.uniqueStatements;
    curUniqueStmts += c.uniqueStatements;
    baseUniqueConds += b.uniqueConditions;
    curUniqueConds += c.uniqueConditions;
    const auditEntry = auditValid && Object.hasOwn(sourceCfgAudit.functions, id)
      ? sourceCfgAudit.functions[id]
      : null;
    const refEntry = auditEntry && Object.hasOwn(sourceCfgReference.functions, id)
      ? sourceCfgReference.functions[id]
      : null;
    // PR #10024 / HeyDeer PRRT_kwDOTzQT387DaS22 / Kilo PRRT_kwDOTzQT387DaYHg /
    // HeyDeer PRRT_kwDOTzQT387DctRB: the pre-structuring CFG reference is built
    // from baseline.commitSha (HEAD-independent), every per-function entry must
    // pass clang syntax validation (clang.ok === true), and referenceSha256 is
    // bound to the recomputed SHA-256 of sourceCfgReference.functions[id].text.
    const refTextSha256 = (refEntry && refEntry.status === 0 && refEntry.clang?.ok === true && typeof refEntry.text === 'string')
      ? crypto.createHash('sha256').update(refEntry.text).digest('hex')
      : null;
    const provenBySourceCfg = Boolean(
      auditEntry
      && Array.isArray(auditEntry.current)
      && auditEntry.current[0] === 'proved'
      && typeof auditEntry.currentSha256 === 'string' && auditEntry.currentSha256 === c.sha256
      && typeof auditEntry.baselineSha256 === 'string' && auditEntry.baselineSha256 === b.sha256
      && refTextSha256 !== null
      && refEntry.sha256 === refTextSha256
      && typeof auditEntry.referenceSha256 === 'string' && auditEntry.referenceSha256 === refTextSha256
    );
    if (provenBySourceCfg) sourceCfgProvedCount++;
    const provenControl = (b.controlProofId !== null && b.controlProofId === c.controlProofId) || provenBySourceCfg;
    curCoveredConds += provenControl ? Math.max(b.uniqueConditions, c.uniqueConditions) : c.uniqueConditions;
    baseUniqueBytes += b.uniqueStatementBytes;
    curUniqueBytes += c.uniqueStatementBytes;
    baseUniqueCalls += b.uniqueCalls;
    curUniqueCalls += c.uniqueCalls;
    baseUniqueMemStores += b.uniqueMemStores;
    curUniqueMemStores += c.uniqueMemStores;
    baseUniqueReturns += b.uniqueReturns;
    curUniqueReturns += c.uniqueReturns;

    const deficits = {};
    // Inclusion of statement/condition sets alone cannot preserve else,
    // loop, goto, break, ordering, or multiplicity. A changed body must have
    // an independently matching ordered terminal proof or verified source-CFG
    // bisimulation proof, or fail closed.
    if (b.sha256 !== c.sha256 && !provenControl) {
      deficits.controlFlow = { baseline: b.controlProofId, current: c.controlProofId };
    }
    // Hash the complete guarded helper, including directives and body. No
    // removed/replaced helper may authorize the large-byte-drop exception.
    if (JSON.stringify(b.helperIds) !== JSON.stringify(c.helperIds)) {
      deficits.helperIds = { baseline: b.helperIds, current: c.helperIds };
    }
    const currentStatements = new Set(c.statementIds);
    const missing = b.statementIds.filter(stmt => !currentStatements.has(stmt));
    if (missing.length) deficits.statementIds = { missingCount: missing.length, missingSample: missing.slice(0, 10) };
    const currentConditions = new Set(c.conditionIds);
    const missingConditions = b.conditionIds.filter(cond => !currentConditions.has(cond));
    if (!provenControl && missingConditions.length) {
      deficits.conditionIds = { missingCount: missingConditions.length, missingSample: missingConditions.slice(0, 10) };
    }
    for (const k of SEMANTIC_INVARIANT_KEYS) {
      if (k === 'uniqueConditions' && provenControl) continue;
      if (c[k] < b[k]) deficits[k] = { baseline: b[k], current: c[k], delta: c[k] - b[k] };
    }
    if (Object.keys(deficits).length > 0) {
      droppedFunctions.push({ idx: id, deficits });
    }
  }

  const auditDigest = auditValid && sourceCfgProvedCount > 0
    ? {
        sourceCfgAuditSha256: (typeof sourceCfgAuditRawSha256 === 'string' && /^[0-9a-f]{64}$/.test(sourceCfgAuditRawSha256))
          ? sourceCfgAuditRawSha256
          : crypto.createHash('sha256').update(JSON.stringify(sourceCfgAudit)).digest('hex'),
        referenceSourceSha256: sourceCfgAudit.referenceSourceSha256,
      }
    : {};

  if (droppedFunctions.length > 0) {
    return {
      verified: false,
      reason: `${droppedFunctions.length} function(s) lack verified semantic body/control-flow preservation`,
      pairedCount,
      shrinkingFunctions,
      sourceCfgProvedCount,
      ...auditDigest,
      droppedCount: droppedFunctions.length,
      droppedSample: droppedFunctions.slice(0, 10),
    };
  }
  if (
    curUniqueBytes < baseUniqueBytes
    || curUniqueStmts < baseUniqueStmts
    || curCoveredConds < baseUniqueConds
    || curUniqueCalls < baseUniqueCalls
    || curUniqueMemStores < baseUniqueMemStores
    || curUniqueReturns < baseUniqueReturns
  ) {
    return {
      verified: false,
      reason: 'aggregate unique semantic body metrics decreased',
      pairedCount,
      shrinkingFunctions,
      sourceCfgProvedCount,
      ...auditDigest,
    };
  }
  return {
    verified: true,
    pairedCount,
    shrinkingFunctions,
    sourceCfgProvedCount,
    ...auditDigest,
    uniqueStatementBytesDelta: curUniqueBytes - baseUniqueBytes,
    uniqueStatementsDelta: curUniqueStmts - baseUniqueStmts,
    uniqueConditionsDelta: curUniqueConds - baseUniqueConds,
    uniqueCallsDelta: curUniqueCalls - baseUniqueCalls,
    uniqueMemStoresDelta: curUniqueMemStores - baseUniqueMemStores,
    uniqueReturnsDelta: curUniqueReturns - baseUniqueReturns,
  };
}

// Compare exact function identities: aggregate gains must never hide lost successes.
export function compareFunctionEvidence(current, baseline, required = false) {
  const regressions = [], changes = [];
  if (!required && current.functionEvidence === undefined && baseline.functionEvidence === undefined) {
    return { regressions, changes };
  }
  function read(report, side) {
    const rows = report.functionEvidence;
    const counts = report.overall;
    const map = new Map(), statuses = new Map();
    let checked = 0, passed = 0, success = 0;
    const invalid = reason => {
      regressions.push({metric: 'functionEvidence', side, reason});
      return null;
    };
    if (!Array.isArray(rows) || !Number.isSafeInteger(report.totalFunctions) ||
        report.totalFunctions <= 0 || rows.length !== report.totalFunctions ||
        counts?.total !== rows.length) return invalid('missing or incomplete function evidence');
    for (const row of rows) {
      if (!row || !Number.isSafeInteger(row.idx) || row.idx < 0 || map.has(row.idx) ||
          !Number.isInteger(row.status) || !Number.isInteger(row.tier) ||
          typeof row.textSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.textSha256)) {
        return invalid('malformed or duplicate function evidence');
      }
      if (row.clang !== null && (row.status !== 0 || typeof row.clang?.ok !== 'boolean' ||
          (row.clang.ok ? row.clang.errorKind !== null : typeof row.clang.errorKind !== 'string' || !row.clang.errorKind))) {
        return invalid('invalid Clang evidence at ' + row.idx);
      }
      map.set(row.idx, row);
      statuses.set(String(row.status), (statuses.get(String(row.status)) || 0) + 1);
      if (row.status === 0) success++;
      if (row.clang !== null) { checked++; if (row.clang.ok) passed++; }
    }
    if (counts.successCount !== success || counts.clangCheckedCount !== checked ||
        counts.clangPassCount !== passed || (checked !== 0 && checked !== success) ||
        !counts.statusCounts || Object.keys(counts.statusCounts).some(k => (statuses.get(k) || 0) !== counts.statusCounts[k]) ||
        [...statuses].some(([k, n]) => counts.statusCounts[k] !== n)) {
      return invalid('function evidence does not reconcile with aggregate counts');
    }
    if (report.clangCommand && checked !== success) return invalid('missing Clang checks');
    if (report.functionMetrics && (Object.keys(report.functionMetrics).length !== success ||
        [...map.values()].some(row => Object.hasOwn(report.functionMetrics, String(row.idx)) !== (row.status === 0)))) {
      return invalid('function evidence does not reconcile with successful function IDs');
    }
    return map;
  }
  const before = read(baseline, 'baseline'), after = read(current, 'current');
  if (!before || !after) return { regressions, changes };
  if (before.size !== after.size || [...before.keys()].some(idx => !after.has(idx))) {
    regressions.push({metric: 'functionEvidence', reason: 'different function ID sets'});
    return { regressions, changes };
  }
  if (Boolean(baseline.clangCommand) !== Boolean(current.clangCommand)) {
    regressions.push({metric: 'functionEvidence', reason: 'different Clang measurement modes'});
  }
  for (const idx of [...before.keys()].sort((a,b) => a-b)) {
    const b = before.get(idx), c = after.get(idx);
    const textChanged = b.textSha256 !== c.textSha256;
    const clangChanged = b.clang?.ok !== c.clang?.ok || b.clang?.errorKind !== c.clang?.errorKind;
    if (b.status !== c.status || b.tier !== c.tier || textChanged || clangChanged) {
      changes.push({idx, baseline: b, current: c, textChanged});
    }
    if (b.status === 0 && c.status !== 0) {
      regressions.push({metric: 'functionStatus', idx, baseline: b.status, current: c.status});
    }
    if (b.clang?.ok === true && c.clang?.ok !== true) {
      regressions.push({metric: 'functionClang', idx, baseline: b.clang, current: c.clang});
    }
  }
  return { regressions, changes };
}

export function compareCorpusReports(current, baseline, {
  requireFunctionEvidence = false,
  sourceCfgAudit = null,
  sourceCfgReference = null,
  sourceCfgAuditRawSha256 = null,
} = {}) {
  const cur = current?.overall;
  const base = baseline?.overall;
  if (!cur || !base) {
    throw new Error('Invalid report structure: missing overall metrics');
  }
  const eps = 1e-9;
  const regressions = [];

  if (current?.measurementVersion !== baseline?.measurementVersion) {
    regressions.push({
      metric: 'measurementVersion',
      baseline: baseline?.measurementVersion ?? null,
      current: current?.measurementVersion ?? null,
      reason: 'different metric extraction contracts; remeasure the baseline',
    });
  }

  const curAbiMode = current?.abiMode ?? ABI_MODE_LEGACY_AAPCS64;
  const baseAbiMode = baseline?.abiMode ?? ABI_MODE_LEGACY_AAPCS64;
  if (curAbiMode !== baseAbiMode) {
    regressions.push({
      metric: 'abiMode',
      baseline: baseAbiMode,
      current: curAbiMode,
      reason: 'different ABI measurement modes; remeasure the baseline with matching --abi-mode',
    });
  }

  // The same pinned corpus can have different effective ABI mappings.
  // Do not compare an older corpus-accurate report without the mapping
  // identity, or a report measured against a different assignment.
  if (curAbiMode === ABI_MODE_CORPUS_ACCURATE && baseAbiMode === ABI_MODE_CORPUS_ACCURATE &&
      (!current?.abiPlanSha256 || current.abiPlanSha256 !== baseline?.abiPlanSha256)) {
    regressions.push({
      metric: 'abiPlanSha256',
      baseline: baseline?.abiPlanSha256 ?? null,
      current: current?.abiPlanSha256 ?? null,
      reason: 'different or missing effective ABI assignment; remeasure both sides',
    });
  }

  // Production comparisons require a matching, explicitly recorded compiler
  // contract. Legacy/offline callers with neither contract retain their API.
  if (process.env.HEX_CI_QUALITY_PROVENANCE === '1' || current?.toolchainContract || baseline?.toolchainContract) {
    if (!current?.toolchainContract || !baseline?.toolchainContract ||
        current.toolchainContract.schema !== 'hex-quality-toolchain-v1' ||
        JSON.stringify(current.toolchainContract) !== JSON.stringify(baseline.toolchainContract)) {
      regressions.push({
        metric: 'toolchainContract',
        baseline: baseline?.toolchainContract ?? null,
        current: current?.toolchainContract ?? null,
        reason: 'missing or different compiler/build contract; remeasure both sides',
      });
    }
  }

  // 1. Corpus SHA-256 identity check
  const curSha = current?.corpusSha256 ?? null;
  const baseSha = baseline?.corpusSha256 ?? null;
  if (curSha !== baseSha) {
    regressions.push({
      metric: 'corpusSha256',
      baseline: baseSha,
      current: curSha,
      reason: 'corpus SHA-256 mismatch',
    });
  }

  // 2. Empty / bodyless decompiler output gate (must be strictly 0)
  const curEmptyOutput = cur.emptyOutputCount ?? 0;
  const baseEmptyOutput = base.emptyOutputCount ?? 0;
  if (curEmptyOutput > 0) {
    regressions.push({
      metric: 'emptyOutputCount',
      baseline: baseEmptyOutput,
      current: curEmptyOutput,
      delta: curEmptyOutput - baseEmptyOutput,
    });
  }

  // 3. Total output bytes drop guard (>= 15% drop fails closed unless changed
  //    bodies have matching ordered control proofs and all semantic invariants).
  let totalBytesDelta = null;
  let totalBytesDeduplication = null;
  if (typeof cur.totalBytes === 'number' && typeof base.totalBytes === 'number') {
    totalBytesDelta = cur.totalBytes - base.totalBytes;
    if (base.totalBytes > 0) {
      const dropRatio = (base.totalBytes - cur.totalBytes) / base.totalBytes;
      if (dropRatio >= MAX_TOTAL_BYTES_DROP_RATIO - eps) {
        totalBytesDeduplication = verifyTotalBytesDeduplication(current, baseline, { sourceCfgAudit, sourceCfgReference, sourceCfgAuditRawSha256 });
        if (!totalBytesDeduplication.verified) {
          regressions.push({
            metric: 'totalBytes',
            baseline: base.totalBytes,
            current: cur.totalBytes,
            delta: totalBytesDelta,
            dropRatio: Number(dropRatio.toFixed(6)),
            semanticVerification: totalBytesDeduplication,
          });
        }
      }
    }
  }

  // 4. Overall successRate & clangPassRate
  if (cur.successRate + eps < base.successRate) {
    regressions.push({
      metric: 'successRate',
      baseline: base.successRate,
      current: cur.successRate,
      delta: Number((cur.successRate - base.successRate).toFixed(6)),
    });
  }
  // The WO1 gate requires a non-decreasing Clang pass rate. On an identical
  // corpus also reject a lower absolute pass count; neither can mask the other.
  const countsComparable = Number.isInteger(cur.clangPassCount) && Number.isInteger(base.clangPassCount)
    && Number.isInteger(cur.total) && cur.total === base.total
    && cur.clangPassRate !== null && base.clangPassRate !== null;
  if (countsComparable) {
    if (cur.clangPassCount < base.clangPassCount) {
      regressions.push({
        metric: 'clangPassCount',
        baseline: base.clangPassCount,
        current: cur.clangPassCount,
        delta: cur.clangPassCount - base.clangPassCount,
      });
    }
  }
  if (cur.clangPassRate !== null && base.clangPassRate !== null && cur.clangPassRate + eps < base.clangPassRate) {
    regressions.push({
      metric: 'clangPassRate',
      baseline: base.clangPassRate,
      current: cur.clangPassRate,
      delta: Number((cur.clangPassRate - base.clangPassRate).toFixed(6)),
    });
  }

  // 5. undeclaredNames & emptyBlocks: prefer paired common-success comparison,
  //    then per-success rate comparison (to prevent false positives when coverage improves),
  //    falling back to absolute counts when successCount is absent or zero.
  const paired = computePairedQuality(current?.functionMetrics, baseline?.functionMetrics);
  let qualityMode = 'absolute';
  if (paired) {
    qualityMode = 'paired';
    if (paired.curUndeclared > paired.baseUndeclared) {
      regressions.push({
        metric: 'undeclaredNames',
        mode: 'paired',
        pairedCount: paired.pairedCount,
        baseline: paired.baseUndeclared,
        current: paired.curUndeclared,
        delta: paired.curUndeclared - paired.baseUndeclared,
      });
    }
    if (paired.curEmptyBlocks > paired.baseEmptyBlocks) {
      regressions.push({
        metric: 'emptyBlocks',
        mode: 'paired',
        pairedCount: paired.pairedCount,
        baseline: paired.baseEmptyBlocks,
        current: paired.curEmptyBlocks,
        delta: paired.curEmptyBlocks - paired.baseEmptyBlocks,
      });
    }
  } else if (
    typeof cur.successCount === 'number'
    && typeof base.successCount === 'number'
    && cur.successCount > 0
    && base.successCount > 0
  ) {
    qualityMode = 'rate';
    const curUndeclaredRate = cur.undeclaredNames / cur.successCount;
    const baseUndeclaredRate = base.undeclaredNames / base.successCount;
    if (curUndeclaredRate > baseUndeclaredRate + eps) {
      regressions.push({
        metric: 'undeclaredNames',
        mode: 'rate',
        baseline: base.undeclaredNames,
        current: cur.undeclaredNames,
        baselineRate: Number(baseUndeclaredRate.toFixed(6)),
        currentRate: Number(curUndeclaredRate.toFixed(6)),
        delta: Number((curUndeclaredRate - baseUndeclaredRate).toFixed(6)),
      });
    }
    const curEmptyRate = cur.emptyBlocks / cur.successCount;
    const baseEmptyRate = base.emptyBlocks / base.successCount;
    if (curEmptyRate > baseEmptyRate + eps) {
      regressions.push({
        metric: 'emptyBlocks',
        mode: 'rate',
        baseline: base.emptyBlocks,
        current: cur.emptyBlocks,
        baselineRate: Number(baseEmptyRate.toFixed(6)),
        currentRate: Number(curEmptyRate.toFixed(6)),
        delta: Number((curEmptyRate - baseEmptyRate).toFixed(6)),
      });
    }
  } else {
    if (cur.undeclaredNames > base.undeclaredNames) {
      regressions.push({
        metric: 'undeclaredNames',
        mode: 'absolute',
        baseline: base.undeclaredNames,
        current: cur.undeclaredNames,
        delta: cur.undeclaredNames - base.undeclaredNames,
      });
    }
    if (cur.emptyBlocks > base.emptyBlocks) {
      regressions.push({
        metric: 'emptyBlocks',
        mode: 'absolute',
        baseline: base.emptyBlocks,
        current: cur.emptyBlocks,
        delta: cur.emptyBlocks - base.emptyBlocks,
      });
    }
  }

  // 6. Per-stratum severe regression guard
  if (current?.byStratum && baseline?.byStratum) {
    for (const [stratumId, bStratum] of Object.entries(baseline.byStratum)) {
      const cStratum = current.byStratum[stratumId];
      if (!cStratum) {
        regressions.push({
          metric: `byStratum.${stratumId}`,
          baseline: bStratum.total ?? null,
          current: null,
          reason: 'missing stratum',
        });
        continue;
      }
      if ((bStratum.total ?? 0) === 0) continue;
      if (
        typeof cStratum.successRate === 'number'
        && typeof bStratum.successRate === 'number'
        && cStratum.successRate + MAX_STRATUM_RATE_DROP + eps < bStratum.successRate
      ) {
        regressions.push({
          metric: `byStratum.${stratumId}.successRate`,
          baseline: bStratum.successRate,
          current: cStratum.successRate,
          delta: Number((cStratum.successRate - bStratum.successRate).toFixed(6)),
        });
      }
      if (
        cStratum.clangPassRate !== null
        && bStratum.clangPassRate !== null
        && typeof cStratum.clangPassRate === 'number'
        && typeof bStratum.clangPassRate === 'number'
        && cStratum.clangPassRate + MAX_STRATUM_RATE_DROP + eps < bStratum.clangPassRate
      ) {
        regressions.push({
          metric: `byStratum.${stratumId}.clangPassRate`,
          baseline: bStratum.clangPassRate,
          current: cStratum.clangPassRate,
          delta: Number((cStratum.clangPassRate - bStratum.clangPassRate).toFixed(6)),
        });
      }
    }
  }

  const functionComparison = compareFunctionEvidence(current, baseline, requireFunctionEvidence);
  regressions.push(...functionComparison.regressions);
  return {
    ok: regressions.length === 0,
    qualityMode,
    ...(totalBytesDeduplication ? { totalBytesDeduplication } : {}),
    functionChanges: functionComparison.changes,
    regressions,
    deltas: {
      successRate: Number((cur.successRate - base.successRate).toFixed(6)),
      clangPassRate: (cur.clangPassRate !== null && base.clangPassRate !== null)
        ? Number((cur.clangPassRate - base.clangPassRate).toFixed(6))
        : null,
      undeclaredNames: cur.undeclaredNames - base.undeclaredNames,
      emptyBlocks: cur.emptyBlocks - base.emptyBlocks,
      emptyOutputCount: curEmptyOutput - baseEmptyOutput,
      totalBytes: totalBytesDelta,
    },
  };
}

// Diagnostic only: never changes the fail-closed quality thresholds or verdict.
export function compareFunctionDiagnostics(current, baseline) {
  const cur = current.functionDiagnostics;
  const base = baseline.functionDiagnostics;
  if (!cur || !base) return null;
  const ids = new Set([...Object.keys(cur), ...Object.keys(base)]);
  const changed = [];
  for (const idx of ids) {
    const before = base[idx] ?? null;
    const after = cur[idx] ?? null;
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changed.push({ idx, before, after, byteDelta: (after?.bytes ?? 0) - (before?.bytes ?? 0) });
  }
  return changed.sort((a, b) => a.byteDelta - b.byteDelta || Number(a.idx) - Number(b.idx));
}

export function summarizeFunctionDeltasForLog(deltas, limit = 20) {
  if (!Array.isArray(deltas)) return [];
  return deltas.slice(0, limit).map(({ idx, byteDelta }) => ({ idx, byteDelta }));
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function requireCliValue(flag, value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('-')) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  return value;
}

export function parseCliArgs(argv) {
  const opts = {
    runClang: false,
    clangBin: 'clang',
    clangBinExplicit: false,
    abiMode: ABI_MODE_LEGACY_AAPCS64,
    corpusPath: null,
    nativeBin: null,
    outPath: null,
    recomparePath: null,
    sourceCfgAuditPath: null,
    sourceCfgReferencePath: null,
    compareSpecified: false,
    comparePath: null,
    noClang: false,
    concurrency: undefined,
    chunkSize: undefined,
    chunkTimeoutMs: undefined,
    commitSha: null,
    includeFunctionEvidence: false,
    functionOutputPath: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--clang') {
      opts.runClang = true;
      if (i + 1 < argv.length && argv[i + 1] && !argv[i + 1].startsWith('-')) {
        opts.clangBin = argv[++i];
        opts.clangBinExplicit = true;
      }
    } else if (a.startsWith('--clang=')) {
      opts.runClang = true;
      opts.clangBin = requireCliValue('--clang', a.slice('--clang='.length));
      opts.clangBinExplicit = true;
    } else if (a === '--clang-bin') {
      opts.runClang = true;
      opts.clangBin = requireCliValue('--clang-bin', argv[++i]);
      opts.clangBinExplicit = true;
    } else if (a.startsWith('--clang-bin=')) {
      opts.runClang = true;
      opts.clangBin = requireCliValue('--clang-bin', a.slice('--clang-bin='.length));
      opts.clangBinExplicit = true;
    } else if (a === '--abi-mode') {
      opts.abiMode = validateAbiMode(requireCliValue('--abi-mode', argv[++i]));
    } else if (a.startsWith('--abi-mode=')) {
      opts.abiMode = validateAbiMode(requireCliValue('--abi-mode', a.slice('--abi-mode='.length)));
    } else if (a === '--function-evidence') opts.includeFunctionEvidence = true;
    else if (a === '--function-output') {
      opts.includeFunctionEvidence = true;
      opts.functionOutputPath = path.resolve(argv[++i]);
    }
    else if (a === '--no-clang') opts.noClang = true;
    else if (a === '--corpus') opts.corpusPath = path.resolve(argv[++i]);
    else if (a === '--native-bin') opts.nativeBin = path.resolve(argv[++i]);
    else if (a === '--out') opts.outPath = path.resolve(argv[++i]);
    else if (a === '--recompare') opts.recomparePath = path.resolve(argv[++i]);
    else if (a === '--source-cfg-audit') opts.sourceCfgAuditPath = path.resolve(argv[++i]);
    else if (a === '--source-cfg-reference') opts.sourceCfgReferencePath = path.resolve(argv[++i]);
    else if (a === '--compare') {
      opts.compareSpecified = true;
      const next = argv[++i];
      opts.comparePath = next ? path.resolve(next) : null;
    } else if (a === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (a === '--chunk-size') opts.chunkSize = Number(argv[++i]);
    else if (a === '--chunk-timeout-ms') opts.chunkTimeoutMs = Number(argv[++i]);
    else if (a === '--sha') opts.commitSha = argv[++i];
  }
  return opts;
}

// CC is the generic C compiler used by builds, not the syntax oracle.
export function selectQualityClang(env = process.env, explicit = undefined) {
  const clang = explicit ?? (env.HEX_QUALITY_CLANG || 'clang');
  const probe = spawnSync(clang, ['--version'], {encoding:'utf8',timeout:10000});
  if (probe.error || probe.status !== 0 || !/\bclang version\s+\d+/i.test(probe.stdout || '')) {
    throw new Error('G-RECOMPILE requires a Clang syntax oracle: ' + clang);
  }
  return clang;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.recomparePath) {
    if (!opts.compareSpecified || !opts.comparePath || !fs.existsSync(opts.comparePath)) {
      console.error(`G-RECOMPILE fail-closed: baseline file not found for --compare: ${opts.comparePath || '(missing path)'}`);
      process.exit(1);
    }
    if (!fs.existsSync(opts.recomparePath)) {
      console.error(`G-RECOMPILE fail-closed: report file not found for --recompare: ${opts.recomparePath}`);
      process.exit(1);
    }
    const report = JSON.parse(fs.readFileSync(opts.recomparePath, 'utf8'));
    const baseline = JSON.parse(fs.readFileSync(opts.comparePath, 'utf8'));
    let sourceCfgAudit = null;
    let sourceCfgReference = null;
    let sourceCfgAuditRawSha256 = null;
    if (opts.sourceCfgAuditPath) {
      if (!fs.existsSync(opts.sourceCfgAuditPath)) {
        console.error(`G-RECOMPILE fail-closed: source-cfg audit not found: ${opts.sourceCfgAuditPath}`);
        process.exit(1);
      }
      const auditBuf = fs.readFileSync(opts.sourceCfgAuditPath);
      sourceCfgAuditRawSha256 = crypto.createHash('sha256').update(auditBuf).digest('hex');
      sourceCfgAudit = JSON.parse(auditBuf.toString('utf8'));
    }
    if (opts.sourceCfgReferencePath) {
      if (!fs.existsSync(opts.sourceCfgReferencePath)) {
        console.error(`G-RECOMPILE fail-closed: source-cfg reference not found: ${opts.sourceCfgReferencePath}`);
        process.exit(1);
      }
      sourceCfgReference = JSON.parse(fs.readFileSync(opts.sourceCfgReferencePath, 'utf8'));
    }
    const cmp = compareCorpusReports(report, baseline, {
      requireFunctionEvidence: opts.includeFunctionEvidence,
      sourceCfgAudit,
      sourceCfgReference,
      sourceCfgAuditRawSha256,
    });
    report.comparison = cmp;
    if (opts.outPath) {
      writeJsonAtomic(opts.outPath, report);
    }
    const { functionDiagnostics: _details, functionDeltas: _deltas, ...summary } = report;
    console.log(JSON.stringify(summary, null, 2));
    if (!cmp.ok) {
      console.error('G-RECOMPILE regression detected:', JSON.stringify(cmp.regressions));
      process.exit(1);
    }
  } else if (opts.corpusPath) {
    if (opts.compareSpecified) {
      if (!opts.comparePath || !fs.existsSync(opts.comparePath)) {
        console.error(`G-RECOMPILE fail-closed: baseline file not found for --compare: ${opts.comparePath || '(missing path)'}`);
        process.exit(1);
      }
    }
    const report = await measureCorpus({
      corpusPath: opts.corpusPath,
      nativeBin: opts.nativeBin,
      runClang: !opts.noClang,
      // An explicit --clang <bin> / --clang-bin wins; otherwise the
      // syntax oracle is selected and probed as on main.
      clangBin: opts.noClang ? 'clang' :
        selectQualityClang(process.env, opts.clangBinExplicit ? opts.clangBin : undefined),
      cxx: process.env.CXX || 'clang++',
      abiMode: opts.abiMode,
      concurrency: opts.concurrency,
      chunkSize: opts.chunkSize,
      chunkTimeoutMs: opts.chunkTimeoutMs,
      commitSha: opts.commitSha,
      includeFunctionEvidence: opts.includeFunctionEvidence,
      functionOutputPath: opts.functionOutputPath,
    });
    if (opts.outPath) {
      writeJsonAtomic(opts.outPath, report);
    }
    if (opts.compareSpecified) {
      const baseline = JSON.parse(fs.readFileSync(opts.comparePath, 'utf8'));
      let sourceCfgAudit = null;
      let sourceCfgReference = null;
      let sourceCfgAuditRawSha256 = null;
      if (opts.sourceCfgAuditPath) {
        const auditBuf = fs.readFileSync(opts.sourceCfgAuditPath);
        sourceCfgAuditRawSha256 = crypto.createHash('sha256').update(auditBuf).digest('hex');
        sourceCfgAudit = JSON.parse(auditBuf.toString('utf8'));
      }
      if (opts.sourceCfgReferencePath) {
        if (!fs.existsSync(opts.sourceCfgReferencePath)) {
          console.error(`G-RECOMPILE fail-closed: source-cfg reference not found: ${opts.sourceCfgReferencePath}`);
          process.exit(1);
        }
        sourceCfgReference = JSON.parse(fs.readFileSync(opts.sourceCfgReferencePath, 'utf8'));
      }
      const cmp = compareCorpusReports(report, baseline, {
        requireFunctionEvidence: opts.includeFunctionEvidence,
        sourceCfgAudit,
        sourceCfgReference,
        sourceCfgAuditRawSha256,
      });
      report.comparison = cmp;
      report.functionDeltas = compareFunctionDiagnostics(report, baseline);
      console.log('Per-function byte deltas (diagnostic only):',
        JSON.stringify(summarizeFunctionDeltasForLog(report.functionDeltas, 20)));
      if (opts.outPath) {
        writeJsonAtomic(opts.outPath, report);
      }
      const { functionDiagnostics: _details, functionDeltas: _deltas, ...summary } = report;
      console.log(JSON.stringify(summary, null, 2));
      if (!cmp.ok) {
        console.error('G-RECOMPILE regression detected:', JSON.stringify(cmp.regressions));
        process.exit(1);
      }
    } else {
      const { functionDiagnostics: _details, functionDeltas: _deltas, ...summary } = report;
      console.log(JSON.stringify(summary, null, 2));
    }
  } else {
    const res = measureGoldenManifest({ runClang: opts.runClang, clangBin: opts.clangBin });
    console.log(JSON.stringify({
      ok: res.ok,
      count: res.count,
      missingSourceCount: res.missingSourceCount,
      totalBytes: res.totalBytes,
      totalLines: res.totalLines,
      totalGotos: res.totalGotos,
      totalCasts: res.totalCasts,
      totalEmptyBlocks: res.totalEmptyBlocks,
      totalUndeclared: res.totalUndeclared,
      clangPass: res.clangPass,
    }, null, 2));
    if (!res.ok) {
      console.error(`[measure] FAIL: ${res.missingSourceCount}/${res.count} golden manifest entries are missing decompiled C source files.`);
      process.exit(1);
    }
  }
}
