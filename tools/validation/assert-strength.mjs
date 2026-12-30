#!/usr/bin/env node
/**
 * WO-2 G-STRENGTH Gate (L5).
 *
 * Counts per-file assertion strength and weakening patterns (skip/todo/if(false)/|| true)
 * across JS and C++ test files and compares against tools/validation/assert-strength-baseline.json.
 *
 * Decreases in assertion count fail unless matched by `MIGRATED-FROM: <file>:<line>`
 * markers on or directly above added assertions in another test file.
 * Increases in skip/weakening patterns always fail.
 */
import { execFileSync } from 'node:child_process';
import { createScanner } from 'typescript/ast/scanner';
import { API } from 'typescript/sync';
import { SyntaxKind as K } from 'typescript/ast';
import { prComparison } from './pr-merge-base.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_REL = 'tools/validation/assert-strength-baseline.json';

const JS_ASSERT_RE = /\b(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|t\.assert(?:\.[A-Za-z_$][\w$]*)?)\s*\(/g;
const CPP_ASSERT_RE = /\b(?:CHECK|REQUIRE|EXPECT_[A-Z0-9_]+|ASSERT_[A-Z0-9_]+)\s*\(/g;
const WEAKEN_RE = /(?:\b(?:test|it|describe|t)\.(?:skip|todo)\s*\(|[{,]\s*(?:skip|todo)\s*:\s*(?:true\b|['"`][^'"`]+['"`])|\bif\s*\(\s*false\s*\)|\|\|\s*true\b)/g;
// REG-STRENGTH-ACTIVE (tests/validation/wo2-gates.test.mjs): toString()
// and invented toX methods are not assertions. Require a supported matcher.
const MATCHERS = new Set((
  'toBe toEqual toStrictEqual toBeDefined toBeUndefined toBeNull toBeTruthy toBeFalsy toBeNaN ' +
  'toBeGreaterThan toBeGreaterThanOrEqual toBeLessThan toBeLessThanOrEqual toBeCloseTo toBeInstanceOf ' +
  'toContain toContainEqual toHaveLength toHaveProperty toMatch toMatchObject toThrow toThrowError ' +
  'toHaveBeenCalled toHaveBeenCalledTimes toHaveBeenCalledWith toHaveBeenLastCalledWith ' +
  'toHaveBeenNthCalledWith toHaveReturned toHaveReturnedTimes toHaveReturnedWith toHaveLastReturnedWith ' +
  'toHaveNthReturnedWith toMatchSnapshot toMatchInlineSnapshot toThrowErrorMatchingSnapshot toThrowErrorMatchingInlineSnapshot'
).split(' '));

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do',
]);
const REGEX_PREV_PUNCT = new Set([
  '', '(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>',
]);

export function stripComments(source, { allowRegex = true, maskLiterals = false, onComment } = {}) {
  const src = String(source || '');
  const n = src.length;
  let out = '';
  let i = 0;
  let prevToken = '';
  function literal(start) {
    const text = src.slice(start, i);
    return maskLiterals ? text.replace(/[^\n]/g, ' ') : text;
  }

  while (i < n) {
    const ch = src[i];

    // Comments first (before regex check so // and /* are always comments)
    if (ch === '/' && src[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      onComment?.(src.slice(start, i), start);
      if (maskLiterals) out += literal(start);
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (!maskLiterals && src[i] === '\n') out += '\n';
        i++;
      }
      if (i < n) i += 2;
      onComment?.(src.slice(start, i), start);
      out += maskLiterals ? literal(start) : ' ';
      continue;
    }

    // String / template literals
    if (ch === '"' || ch === "'" || ch === '`') {
      const start = i;
      const q = ch;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
      out += literal(start);
      prevToken = 'lit';
      continue;
    }

    // JS RegExp literal
    if (allowRegex && ch === '/' && (REGEX_PREV_PUNCT.has(prevToken) || REGEX_PREV_KEYWORDS.has(prevToken))) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        else if (c === '\n') break;
      }
      while (i < n && /[a-z]/i.test(src[i])) i++;
      out += literal(start);
      prevToken = 'regex';
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      const ident = src.slice(start, i);
      out += ident;
      prevToken = ident;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-zA-Z_.]/.test(src[i])) i++;
      out += src.slice(start, i);
      prevToken = 'num';
      continue;
    }

    if (ch <= ' ') {
      out += ch;
      i++;
      continue;
    }

    if (ch === '=' && src[i + 1] === '>') {
      out += '=>';
      prevToken = '=>';
      i += 2;
      continue;
    }

    out += ch;
    prevToken = ch;
    i++;
  }
  return out;
}

export function analyzeTestFileStrength(relPath, content) {
  const isCpp = relPath.endsWith('.cpp') || relPath.endsWith('.cc') || relPath.endsWith('.hpp');
  const stripped = stripComments(content, { allowRegex: !isCpp });
  const assertMatches = stripped.match(isCpp ? CPP_ASSERT_RE : JS_ASSERT_RE);
  const weakenMatches = stripped.match(WEAKEN_RE);
  return {
    assertions: assertMatches ? assertMatches.length : 0,
    weakenings: weakenMatches ? weakenMatches.length : 0,
  };
}

export function collectStrengthMap(repoRoot = DEFAULT_ROOT) {
  const map = {};
  function walk(relDir) {
    const abs = path.join(repoRoot, relDir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.real-fixtures') continue;
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel);
      } else if (entry.isFile()) {
        if (!scannedTest(rel)) continue;
        const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        map[rel] = analyzeTestFileStrength(rel, content);
      }
    }
  }
  walk('tests');
  walk('cpp/tests');
  const sorted = {};
  for (const k of Object.keys(map).sort(cmp)) sorted[k] = map[k];
  return sorted;
}

// REG-STRENGTH-SNAPSHOT (tests/validation/wo2-gates.test.mjs): replacing a
// committed unrelated line with an unstaged marked call must still fail.
// Read the candidate baseline and tests by blob ID from one committed tree.
function committedCandidate(head) {
  const git = (...args) => execFileSync('git', args, { cwd: DEFAULT_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const entries = [];
  for (const record of git('ls-tree', '-rz', head, '--', BASELINE_REL, 'tests/', 'cpp/tests/').split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(record);
    if (!match) continue;
    const [, id, file] = match;
    if (file === BASELINE_REL || scannedTest(file)) entries.push({ id, file });
  }
  const batch = execFileSync('git', ['cat-file', '--batch'], {
    cwd: DEFAULT_ROOT, input: entries.map(e => e.id + '\n').join(''), maxBuffer: 256 * 1024 * 1024,
  });
  const current = {}, texts = new Map();
  let offset = 0, baseline;
  for (const { id, file } of entries) {
    const end = batch.indexOf(10, offset);
    const [oid, type, size] = batch.toString('ascii', offset, end).split(' ');
    if (end < 0 || oid !== id || type !== 'blob' || !/^\d+$/.test(size)) throw new Error('Missing Git blob for ' + file);
    offset = end + 1 + Number(size);
    if (batch[offset++] !== 10) throw new Error('Incomplete Git blob for ' + file);
    const text = batch.toString('utf8', end + 1, offset - 1);
    if (file === BASELINE_REL) baseline = JSON.parse(text)?.files;
    else {
      current[file] = analyzeTestFileStrength(file, text);
      texts.set(file, text);
    }
  }
  if (!baseline) throw new Error('Missing committed baseline ' + BASELINE_REL);
  return { baseline, current, texts };
}

function scannedTest(file) {
  return /^(?:tests\/.+\.m?js|cpp\/tests\/.+_native\.cpp)$/s.test(file) &&
    !file.split('/').some(dir => ['node_modules', '.git', '.real-fixtures'].includes(dir));
}

// REG-STRENGTH-IDENTITY (tests/validation/wo2-gates.test.mjs): assert.ok((b))
// is still assert.ok(b). Ignore grouping and trivia, preserving the parsed
// argument structure, operators and literal values (including embedded spaces).
function ungroup(node) {
  while (node?.kind === K.ParenthesizedExpression) node = node.expression;
  return node;
}

function structure(node) {
  node = ungroup(node);
  const parts = [node.kind, node.operator];
  // REG-STRENGTH-RETAINED: assert.ok?.(b) retains assert.ok(b).
  node.forEachChild(child => {
    if (child.kind !== K.QuestionDotToken) parts.push(structure(child));
  });
  if (parts.length === 2) parts.push(node.text ?? node.getText());
  return parts;
}

// REG-STRENGTH-METHODS (tests/validation/wo2-gates.test.mjs):
// assert.toString(false) and t.assert.valueOf() cannot replace a real
// check in the same file or earn a migration credit in another file.
const ASSERT_METHODS = new Set((
  'ok fail equal notEqual deepEqual notDeepEqual strictEqual notStrictEqual deepStrictEqual ' +
  'notDeepStrictEqual partialDeepStrictEqual match doesNotMatch throws doesNotThrow rejects doesNotReject ifError'
).split(' '));

function assertionCall(node) {
  const callee = ungroup(node.expression);
  const name = expr => expr.kind === K.Identifier ? expr.text :
    expr.kind === K.PropertyAccessExpression ? name(ungroup(expr.expression)) + '.' + expr.name.text : '';
  const target = name(callee);
  if (target === 'assert' || target === 'assert.strict' || target === 't.assert.snapshot' || target === 't.assert.fileSnapshot') return true;
  const member = /^(?:t\.)?assert\.(\w+)$/.exec(target);
  if (member && ASSERT_METHODS.has(member[1])) return true;
  // REG-STRENGTH-TERMINAL (tests/validation/wo2-gates.test.mjs): expect(a)
  // just constructs a matcher. Count the complete expect(a).not.toBe(b) call.
  if (callee.kind !== K.PropertyAccessExpression || !MATCHERS.has(callee.name.text)) return false;
  let receiver = ungroup(callee.expression);
  while (receiver.kind === K.PropertyAccessExpression && /^(not|resolves|rejects)$/.test(receiver.name.text)) {
    receiver = ungroup(receiver.expression);
  }
  return receiver.kind === K.CallExpression && name(ungroup(receiver.expression)) === 'expect';
}

// REG-STRENGTH-SPLICE (tests/validation/wo2-gates.test.mjs): #if 1 \
// followed by && 0 disables the next CHECK. Splice before lexing, then
// translate comment offsets and assertion spans back to physical Git lines.
function nativeSource(text, onComment) {
  let splices = [];
  let logical = text.replace(/\\\r?\n/g, (match, index) => {
    splices.push({ index, size: match.length });
    return '';
  });
  function physicalOffset(offset) {
    let result = offset;
    for (const splice of splices) {
      if (splice.index > result) break;
      result += splice.size;
    }
    return result;
  }
  // REG-STRENGTH-PHYSICAL (tests/validation/wo2-gates.test.mjs): after
  // "void f() { \" on line 2, CHECK on line 3 belongs only to line 3.
  const physicalLine = offset => text.slice(0, physicalOffset(offset)).split('\n').length;

  // REG-STRENGTH-RAW (tests/validation/wo2-gates.test.mjs): #if 0 and
  // // MIGRATED-FROM inside R"tag(...)tag" are data, even after a quote.
  // Keep all views aligned so a comment before CHECK cannot shift its span.
  const tokens = /\b(?:u8|[uUL])?R"([^\s()\\]{0,16})\(|\/\/|\/\*|["']|\b\d[\w']*/g;
  const rawBreaks = [];
  let code = '', original = '', directives = '', cursor = 0;
  for (let match; (match = tokens.exec(logical));) {
    const [token, delimiter] = match;
    if (/^\d/.test(token)) continue; // C++ digit separators such as 1'000
    const start = match.index;
    const comment = token.startsWith('/');
    let end = tokens.lastIndex;
    if (delimiter !== undefined) {
      // REG-STRENGTH-RAW-SPLICE (tests/validation/wo2-gates.test.mjs):
      // )ta\ followed by g" must not end R"tag(... or expose its #if 0.
      // Find the terminator in physical text and undo phase-2 splicing
      // inside the token before mapping any following comments or calls.
      const from = physicalOffset(end - 1) + 1;
      const close = ')' + delimiter + '"';
      const at = text.indexOf(close, from);
      const to = at < 0 ? text.length : at + close.length;
      let restored = 0;
      splices = splices.filter(({ index, size }) => {
        if (index < from || index >= to) return true;
        restored += size;
        return false;
      });
      const raw = text.slice(from, to);
      if (restored) {
        const oldEnd = end + raw.length - restored;
        logical = logical.slice(0, end) + raw + logical.slice(oldEnd);
      }
      end += raw.length;
    } else if (comment) {
      const close = token === '//' ? '\n' : '*/';
      const at = logical.indexOf(close, end);
      end = at < 0 ? logical.length : at + (token === '//' ? 0 : close.length);
    } else {
      while (end < logical.length && logical[end] !== '\n') {
        const ch = logical[end++];
        if (ch === token) break;
        if (ch === '\\') end++;
      }
    }
    const prefix = logical.slice(cursor, start);
    const value = logical.slice(start, end);
    const mask = value.replace(/[^\r\n]/g, ' ');
    if (comment) onComment?.(value, physicalOffset(start));
    code += prefix + mask;
    original += prefix + (comment ? mask : value);
    // Keep character constants in real #if expressions, but never send
    // part of a multiline raw token to the isolated preprocessor.
    const multilineRaw = delimiter !== undefined && value.includes('\n');
    if (multilineRaw) {
      const first = logical.slice(0, start).split('\n').length - 1;
      const breaks = value.split('\n').length - 1;
      for (let i = 0; i < breaks; i++) rawBreaks.push(first + i);
    }
    directives += prefix + (multilineRaw ? '""' + mask.slice(2) : comment ? mask : value);
    cursor = tokens.lastIndex = end;
  }
  const tail = logical.slice(cursor);
  return { code: code + tail, original: original + tail, directives: directives + tail, rawBreaks, physicalLine };
}

// REG-STRENGTH-EXPANSION / REG-STRENGTH-DISCARD (tests/validation/wo2-gates.test.mjs):
// CHECK(a == b) expanding to (void)(a == b) or just a == b earns no
// credit. Unwrap only whole statements so (x) ? (void)0 : abort() survives.
function noopExpansion(expansion) {
  const tokens = expansion.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w$]+|[!=<>]=|\+\+|--|\S/g) ?? [];
  const pairs = new Map(), stack = [];
  for (const [i, token] of tokens.entries()) {
    if (token === '(' || token === '{') stack.push(i);
    if (token === ')' || token === '}') pairs.set(stack.pop(), i);
  }
  // REG-STRENGTH-VOID-EFFECTS (tests/validation/wo2-gates.test.mjs):
  // ((void)(x), (void)0) does nothing, but (void)(x || (abort(), false))
  // can fail. Inspect every operand and statement, even within void casts.
  function hasEffect(start, end) {
    for (let i = start; i < end; i++) {
      const token = tokens[i];
      if (token === 'do' && tokens[i + 1] === '{') {
        const close = pairs.get(i + 1);
        if (close + 4 < end && /^while\((?:0|false)\)$/.test(tokens.slice(close + 1, close + 5).join(''))) {
          if (hasEffect(i + 2, close)) return true;
          i = close + 4;
          continue;
        }
      }
      if (/^(?:throw|if|switch|for|while|return|goto|break|continue|new|delete|\+\+|--|=)$/.test(token)) return true;
      // REG-STRENGTH-UNEVALUATED (tests/validation/wo2-gates.test.mjs):
      // sizeof(x || (abort(), false)) never calls abort. Skip only the
      // balanced operand so a following verify(x) still earns credit.
      if (/^(?:sizeof|alignof|decltype|noexcept)$/.test(token) && tokens[i + 1] === '(' && pairs.has(i + 1)) {
        i = pairs.get(i + 1);
        continue;
      }
      if (token === '(' && i > start && /^[a-zA-Z_$]/.test(tokens[i - 1]) && tokens[i - 1] !== 'void') return true;
      // Parentheses, blocks and cast operands group expressions. Commas
      // and semicolons just separate them, so any one effect is sufficient.
      const close = pairs.get(i);
      if (close !== undefined) {
        if (hasEffect(i + 1, close)) return true;
        i = close;
      }
    }
    return false;
  }
  return !hasEffect(0, tokens.length);
}

// REG-STRENGTH-ACTIVE (tests/validation/wo2-gates.test.mjs): CHECK(a)
// inside #if 0 cannot repay a deletion. Preprocess local definitions and
// isolated probes without any includes. Only externally supplied names
// get a synthetic replacement.
function activeNativeCalls({ code, directives: directiveText, rawBreaks }, candidates) {
  if (!candidates.length) return new Set();
  const external = new Set(candidates.map(c => c.name));
  const byLine = new Map();
  for (const [i, { logicalStart, name, body }] of candidates.entries()) {
    const probe = '#ifdef ' + name + '\nHEX_BEGIN_' + i + ' ' + body.replace(/[\r\n]/g, ' ') + ' HEX_END_' + i + '\n#endif\n';
    byLine.set(logicalStart, (byLine.get(logicalStart) ?? '') + probe);
  }
  // REG-STRENGTH-SPLICE: a CRLF after the continued predicate must
  // terminate the directive without leaving a CR that masks its #if.
  const lines = directiveText.split(/\r?\n/);
  // REG-STRENGTH-RAW-DEFINE (tests/validation/wo2-gates.test.mjs): in
  // #define CHECK(x) ((void)R"(a\nb)", verify(x)) the raw token cannot
  // end the directive. Fold from the right to retain all suffixes, leaving
  // blank lines so later probes stay at their original line numbers.
  for (let j = rawBreaks.length - 1; j >= 0; j--) {
    const i = rawBreaks[j];
    lines[i] += lines[i + 1];
    lines[i + 1] = '';
  }
  const directives = code.split(/\r?\n/).map((line, i) => {
    const directive = /^\s*#\s*(\w+)\b(.*)$/.exec(line);
    if (!directive) return byLine.get(i + 1) ?? '';
    const [, kind, rest] = directive;
    if (kind === 'define') external.delete(rest.trimStart().match(/^\w+/)?.[0]);
    return /^(if|ifdef|ifndef|elif|else|endif|define|undef)$/.test(kind) ? lines[i] : '';
  });
  const wrappers = [...external].map(name => '#define ' + name + '(...) HEX_EXTERNAL_ASSERT()');
  const input = [...wrappers, ...directives, ''].join('\n');
  const expanded = execFileSync('c++', ['-E', '-P', '-nostdinc', '-x', 'c++', '-'], {
    input, encoding: 'utf8', stdio: 'pipe',
  });
  const active = new Set();
  for (const [, index, body] of expanded.matchAll(/\bHEX_BEGIN_(\d+)\b([\s\S]*?)\bHEX_END_\1\b/g)) {
    if (!noopExpansion(body)) active.add(Number(index));
  }
  return active;
}

// REG-STRENGTH-RETAINED (tests/validation/wo2-gates.test.mjs):
// CHECK((b)) and CHECK(b) consume the same prior call. Strip only parentheses
// wrapping a whole argument, leaving operator grouping and literals intact.
function nativeIdentity(name, body) {
  const tokens = body.slice(body.indexOf('(') + 1, -1).match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w$]+|\S/g) ?? [];
  const args = [];
  let depth = 0, start = 0;
  const pairs = new Map(), stack = [];
  for (let i = 0; i <= tokens.length; i++) {
    const token = tokens[i];
    if (token === '(') { stack.push(i); depth++; }
    if (token === ')') { pairs.set(stack.pop(), i); depth--; }
    if (i === tokens.length || (token === ',' && depth === 0)) {
      let end = i;
      while (pairs.get(start) === end - 1) { start++; end--; }
      args.push(tokens.slice(start, end));
      start = i + 1;
    }
  }
  return JSON.stringify([name, args]);
}

// REG-STRENGTH-CALL / REG-STRENGTH-PATH (tests/validation/wo2-gates.test.mjs):
// function assert() {} earns no credit. assert.ok\n(a) is one two-line call.
function assertionSpans(api, file, text, onComment) {
  const calls = [];
  if (!text) return calls;
  if (file.endsWith('.cpp')) {
    // REG-STRENGTH-TERMINAL: void CHECK(int); is a declaration. Require
    // a standalone macro statement inside a block, with balanced arguments.
    const native = nativeSource(text, onComment);
    const { code: masked, original, directives, physicalLine } = native;
    // REG-STRENGTH-RAW (tests/validation/wo2-gates.test.mjs): preserve the
    // historical statement scan for single-line expressions. A candidate
    // such as CHECK(b) inside R"tag(" ; CHECK(b); ")tag" must also be
    // present outside literals in the independent C++ token mask.
    const code = stripComments(directives, { allowRegex: false, maskLiterals: true });
    const blocks = [];
    let cursor = 0;
    for (const match of code.matchAll(CPP_ASSERT_RE)) {
      if (masked[match.index] !== code[match.index]) continue;
      for (; cursor < match.index; cursor++) {
        if (code[cursor] === '{') {
          const head = code.slice(0, cursor).trimEnd();
          blocks.push(blocks.at(-1) || /\)(?:\s*(?:const|noexcept|override|final))*$/.test(head));
        } else if (code[cursor] === '}') blocks.pop();
      }
      // REG-STRENGTH-ACTIVE: if (true) CHECK(a); is an executable
      // statement even without its own braces. Ignore directive lines.
      const prefix = code.slice(0, match.index).replace(/^[ \t]*#.*$/gm, '');
      if (!blocks.at(-1) || !/(?:[;{}]|\b(?:if|while|for)\s*\([^;{}]*\)|\belse)\s*$/.test(prefix)) continue;
      let end = match.index + match[0].length, depth = 1;
      while (depth && end < code.length) {
        if (code[end] === '(') depth++;
        if (code[end++] === ')') depth--;
      }
      if (depth || masked[end - 1] !== ')' || !/^\s*;/.test(code.slice(end))) continue;
      const logicalStart = code.slice(0, match.index).split('\n').length;
      const body = original.slice(match.index, end);
      const name = match[0].split('(')[0].trim();
      calls.push({
        name, body, logicalStart, start: physicalLine(match.index),
        end: physicalLine(end - 1), key: nativeIdentity(name, body),
      });
    }
    const active = activeNativeCalls(native, calls);
    return calls.filter((_, i) => active.has(i));
  }
  const lease = api.createSourceFile(file, text);
  try {
    const source = lease.sourceFile;
    const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
    const literals = new Map();
    function visit(node) {
      if (node.kind === K.CallExpression && assertionCall(node)) {
        calls.push({
          start: line(node.getStart()), end: line(node.end - 1),
          key: JSON.stringify(structure(node)),
        });
      }
      if (node.kind === K.RegularExpressionLiteral || node.kind === K.TemplateMiddle || node.kind === K.TemplateTail) {
        literals.set(node.getStart(), node.end);
      }
      node.forEachChild(visit);
    }
    visit(source);
    // REG-STRENGTH-INTERSECT (tests/validation/wo2-gates.test.mjs): a
    // marker inside a template interpolation is real trivia. Skip regex and
    // template continuations using the parser's boundaries, including nested ones.
    if (onComment && text.includes('MIGRATED-FROM:')) {
      const scan = createScanner(false, undefined, text);
      for (let token = scan.scan(); token !== K.EndOfFile; token = scan.scan()) {
        const start = scan.getTokenStart();
        if (literals.has(start)) scan.resetTokenState(literals.get(start));
        else if (token === K.SingleLineCommentTrivia || token === K.MultiLineCommentTrivia) {
          onComment(scan.getTokenText(), start);
        }
      }
    }
  } finally {
    lease.dispose();
  }
  return calls;
}

function changedLines(patch) {
  const removed = new Set(), added = new Set();
  for (const h of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(h[2] ?? 1); i++) removed.add(Number(h[1]) + i);
    for (let i = 0; i < Number(h[4] ?? 1); i++) added.add(Number(h[3]) + i);
  }
  return { removed, added };
}

// REG-STRENGTH-CALL (tests/validation/wo2-gates.test.mjs): annotating
// assert.ok(b) while adding unrelated assert.ok(c) must not spend b.
// Cancel surviving calls, including moved/reformatted ones, as a multiset.
function unmatched(calls, other, changed) {
  const counts = new Map();
  for (const { key } of other) counts.set(key, (counts.get(key) ?? 0) + 1);
  const candidates = [];
  for (const call of calls) {
    // REG-STRENGTH-INTERSECT: adding only (a) after an unchanged
    // assert.ok line creates a call. A changed tail counts as evidence.
    let line = call.start;
    while (line <= call.end && !changed.has(line)) line++;
    if (line <= call.end) candidates.push(call);
    else counts.set(call.key, (counts.get(call.key) ?? 0) - 1);
  }
  return candidates.filter(({ key }) => {
    if (!(counts.get(key) > 0)) return true;
    counts.set(key, counts.get(key) - 1);
    return false;
  });
}

// REG-STRENGTH-PATH (tests/validation/wo2-gates.test.mjs): Git quotes
// tests/日本語.test.mjs in patch headers. Only --name-status -z supplies
// raw names. --no-renames represents a move as deletion plus addition.
export function collectMigratedCreditsFromDiff(diffText, readScannedTest, losses = []) {
  const fields = diffText.split('\0');
  const changes = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1];
    if (scannedTest(file)) changes.set(file, fields[i]);
  }
  const credits = new Map(), cache = new Map();
  const paths = [...changes.keys()].sort((a, b) => b.length - a.length);
  let api;
  function evidence(file) {
    if (cache.has(file)) return cache.get(file);
    const status = changes.get(file);
    if (!status) return;
    const { before, after, patch } = readScannedTest(file, status);
    const { removed, added } = changedLines(patch);
    api ??= new API();
    const oldCalls = assertionSpans(api, file, before);
    const markers = [];
    const newCalls = assertionSpans(api, file, after, (comment, offset) => {
      if (comment.includes('\n') || !comment.includes('MIGRATED-FROM:')) return;
      const prefix = after.slice(0, offset);
      const line = prefix.split('\n').length;
      if (!added.has(line)) return;
      const inline = !!prefix.slice(prefix.lastIndexOf('\n') + 1).trim();
      // REG-STRENGTH-LONGEST / REG-STRENGTH-TOKEN (tests/validation/wo2-gates.test.mjs):
      // tests/a:1 strange.test.mjs:1 names one known path. Resolve it before
      // parsing the line number and reject partial tokens such as :1.5.
      for (const marker of comment.matchAll(/\bMIGRATED-FROM:\s*(?:\.\/)?/g)) {
        const ref = comment.slice(marker.index + marker[0].length);
        const source = paths.find(path => ref.startsWith(path + ':'));
        if (!source) continue;
        const number = /^:([1-9]\d*)(?=\s|$|\*\/)/.exec(ref.slice(source.length));
        if (number) markers.push({ source, from: Number(number[1]), line, inline });
      }
    });
    const data = {
      markers, beforeCount: oldCalls.length, afterCount: newCalls.length, remaining: newCalls.length - oldCalls.length,
      lost: unmatched(oldCalls, newCalls, removed),
      gained: unmatched(newCalls, oldCalls, added),
    };
    cache.set(file, data);
    return data;
  }
  try {
    for (const [file, status] of changes) {
      if (status === 'D') continue;
      const after = readScannedTest(file, status).after;
      if (!after?.includes('MIGRATED-FROM:')) continue;
      const dest = evidence(file);
      for (const { source, from, line, inline } of dest.markers) {
        // REG-STRENGTH-DEST / REG-STRENGTH-SOURCE / REG-STRENGTH-UNIQUE
        // (tests/validation/wo2-gates.test.mjs): a marker naming :999,
        // a retained call or a second claim on :1 cannot repay a drop.
        // Consume both spans together, only after both have been verified.
        if (source === file || dest.remaining <= 0) continue;
        const lost = evidence(source)?.lost;
        // REG-STRENGTH-SAMELINE: two deleted calls on :1 are two
        // distinct spans. Splice only the matched one from the shared pool.
        const old = lost?.findIndex(call => call.start === from);
        if (old == null || old < 0) continue;
        const next = dest.gained.findIndex(call => inline
          ? call.start <= line && line <= call.end : call.start === line + 1);
        if (next < 0) continue;
        lost.splice(old, 1);
        dest.gained.splice(next, 1);
        dest.remaining--;
        credits.set(source, (credits.get(source) ?? 0) + 1);
      }
    }
    // REG-STRENGTH-ELIGIBLE (tests/validation/wo2-gates.test.mjs):
    // replacing assert.ok(a) with a string or expect(a).toBe(true) with
    // bare expect(a) preserves the regex count. Enforce the parsed merge-base
    // count in addition to both historical baselines, even without markers.
    for (const [file, status] of changes) {
      if (status === 'A') continue;
      const { beforeCount, afterCount } = evidence(file);
      const credit = credits.get(file) ?? 0;
      if (afterCount + credit < beforeCount) {
        losses.push(`${file}: eligible assertions dropped ${beforeCount} -> ${afterCount} (MIGRATED-FROM credits: ${credit})`);
      }
    }
  } finally {
    api?.close();
  }
  return credits;
}

export function checkAssertStrength({
  repoRoot = DEFAULT_ROOT,
  baseline = null,
  current = null,
  migratedCredits = new Map(),
} = {}) {
  const cur = current || collectStrengthMap(repoRoot);
  let base = baseline;
  if (!base) {
    const bp = path.join(repoRoot, BASELINE_REL);
    if (!fs.existsSync(bp)) {
      return { ok: false, regressions: [`Missing baseline ${BASELINE_REL}`], weakenRegressions: [] };
    }
    base = JSON.parse(fs.readFileSync(bp, 'utf8'))?.files;
  }
  if (!base || typeof base !== 'object' || Array.isArray(base) || !Object.keys(base).length) {
    return { ok: false, regressions: [`Invalid files in ${BASELINE_REL}`], weakenRegressions: [] };
  }

  const regressions = [];
  const weakenRegressions = [];

  for (const [file, prev] of Object.entries(base)) {
    const next = cur[file];
    // REG-STRENGTH-COUNT (tests/validation/wo2-gates.test.mjs): an absent
    // files map or assertions: "oops" must not disable drop detection.
    const { assertions: prevAsserts, weakenings: prevWeaken } = prev ?? {};
    if (!Number.isSafeInteger(prevAsserts) || prevAsserts < 0 ||
        !Number.isSafeInteger(prevWeaken) || prevWeaken < 0) {
      regressions.push(`Invalid assertion or weakening count for ${file}`);
      continue;
    }
    const credit = migratedCredits.get(file) || 0;

    if (!next) {
      if (prevAsserts > credit) {
        regressions.push(`${file}: deleted with ${prevAsserts} assertions (MIGRATED-FROM credits: ${credit})`);
      }
      continue;
    }

    if (next.assertions + credit < prevAsserts) {
      regressions.push(`${file}: assertions dropped ${prevAsserts} -> ${next.assertions} (MIGRATED-FROM credits: ${credit})`);
    }
    if (next.weakenings > prevWeaken) {
      weakenRegressions.push(`${file}: weakening/skip patterns increased ${prevWeaken} -> ${next.weakenings}`);
    }
  }

  for (const [file, next] of Object.entries(cur)) {
    if (base[file]) continue;
    if (next.weakenings > 0) {
      weakenRegressions.push(`${file}: new test file introduces ${next.weakenings} weakening/skip pattern(s)`);
    }
  }

  return {
    ok: regressions.length === 0 && weakenRegressions.length === 0,
    fileCount: Object.keys(cur).length,
    regressions,
    weakenRegressions,
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const update = process.argv.includes('--update-baseline');
  const baseIdx = process.argv.indexOf('--base');
  // REG-STRENGTH-PR (tests/validation/wo2-gates.test.mjs): --base "" on
  // a PR must not let removing a baseline row bypass the original floor.
  const rawBase = baseIdx >= 0 ? process.argv[baseIdx + 1]?.trim() : '';
  const target = process.env.GITHUB_BASE_REF?.trim();
  const fallback = target && !target.startsWith('origin/') && !/^[0-9a-f]{40}$/.test(target)
    ? 'origin/' + target : target;
  const baseRef = rawBase && !rawBase.startsWith('--') ? rawBase : fallback;
  if (!baseRef && process.env.GITHUB_EVENT_NAME === 'pull_request') {
    console.error('[G-STRENGTH] FAIL: pull_request requires a non-empty --base ref or GITHUB_BASE_REF');
    process.exit(1);
  }

  if (update) {
    const files = collectStrengthMap(DEFAULT_ROOT);
    const totalAssertions = Object.values(files).reduce((s, v) => s + v.assertions, 0);
    const totalWeakenings = Object.values(files).reduce((s, v) => s + v.weakenings, 0);
    fs.writeFileSync(
      path.join(DEFAULT_ROOT, BASELINE_REL),
      `${JSON.stringify({ schemaVersion: 1, totalAssertions, totalWeakenings, files }, null, 2)}\n`,
    );
    console.log(`[G-STRENGTH] Updated ${BASELINE_REL}: files=${Object.keys(files).length}, assertions=${totalAssertions}, weakenings=${totalWeakenings}`);
    process.exit(0);
  }

  const losses = [];
  let credits = new Map();
  let original;
  let comparison, candidate;
  if (baseRef) {
    // REG-STRENGTH-BASE (tests/validation/wo2-gates.test.mjs): deleting
    // tests/a.test.mjs's row and its sole assertion must still fail unless
    // the diff credits a migration. Check both baselines against one scan.
    try {
      comparison = prComparison(DEFAULT_ROOT, baseRef);
      original = comparison.originalJson(BASELINE_REL)?.files;
      if (!original) throw new Error(`Invalid merge-base files in ${BASELINE_REL}`);
      candidate = committedCandidate(comparison.head);
    } catch (error) {
      // REG-STRENGTH-DIFF: an unresolved all-zero SHA provides no evidence.
      console.error(`[G-STRENGTH] FAIL: git diff failed or invalid merge-base evidence: ${error.message}`);
      process.exit(1);
    }
  }

  const current = candidate?.current ?? collectStrengthMap(DEFAULT_ROOT);
  if (comparison) {
    const diff = comparison.diff(['--name-status', '-z', '--no-renames'], ['tests/', 'cpp/tests/']);
    credits = collectMigratedCreditsFromDiff(diff, (file, status) => ({
      get before() { return status === 'A' ? '' : comparison.originalText(file); },
      get after() { return candidate.texts.get(file) ?? ''; },
      get patch() {
        return comparison.diff(['-U0', '--inter-hunk-context=0', '--no-renames', '--no-color'], [':(literal)' + file]);
      },
    }), losses);
  }
  const check = baseline => checkAssertStrength({ baseline, current, migratedCredits: credits });
  const results = [check(candidate?.baseline)];
  if (original) results.push(check(original));
  if (!losses.length && results.every(result => result.ok)) {
    console.log(`[G-STRENGTH] PASS: ${results[0].fileCount} test files verified (0 assertion drops, 0 skip increases)`);
  } else {
    console.error('[G-STRENGTH] FAIL:');
    const failures = results.flatMap(result => [...result.regressions, ...result.weakenRegressions]);
    for (const failure of new Set([...failures, ...losses])) console.error(`  - ${failure}`);
    process.exit(1);
  }
}
