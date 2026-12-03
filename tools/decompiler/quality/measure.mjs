#!/usr/bin/env node
/**
 * WO-1 Stage Q: Decompiler C Output Quality Measurement (§4.2).
 *
 * Uses a lightweight C lexer (not naive regex) to measure:
 *  - bytes, lines, gotoCount, castCount, unknownArgCalls
 *  - emptyBlocks (`{ }` with no statements)
 *  - undeclaredNames (identifiers used as expressions without prior decl/param/call/member/label)
 *  - clangSyntaxOk (via `clang -fsyntax-only -std=gnu11` when enabled)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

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

function consumeTypeSpecifiers(tokens, startIdx) {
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
    if (tok.kind === 'ident' && C_TYPE_KEYWORDS.has(tok.text)) {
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

export function analyzeDecompiledC(text, { runClang = false } = {}) {
  const src = String(text || '');
  const tokens = lexC(src);
  const declared = new Set();
  let gotoCount = 0;
  let emptyBlocks = 0;
  let castCount = 0;

  // Locate opening `{` of function body and collect parameter names before it.
  let bodyStart = -1;
  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'punct' && t.text === '(') parenDepth++;
    else if (t.kind === 'punct' && t.text === ')') parenDepth--;
    else if (t.kind === 'punct' && t.text === '{' && parenDepth === 0) {
      bodyStart = i;
      break;
    }
    if (parenDepth === 1 && t.kind === 'ident' && !C_KEYWORDS.has(t.text)) {
      const next = tokens[i + 1];
      if (next && next.kind === 'punct' && (next.text === ',' || next.text === ')' || next.text === '[')) {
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
        if (!isNonCastPrefix && tokens[i + 1]?.kind === 'ident' && C_TYPE_KEYWORDS.has(tokens[i + 1].text)) {
          const { endIdx, sawType } = consumeTypeSpecifiers(tokens, i + 1);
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
      if (t.kind === 'ident' && C_TYPE_KEYWORDS.has(t.text)) {
        const prev = tokens[i - 1];
        const prevIsType = prev?.kind === 'ident' && C_TYPE_KEYWORDS.has(prev.text);
        if (!prevIsType) {
          const { endIdx } = consumeTypeSpecifiers(tokens, i);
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
      if (C_KEYWORDS.has(t.text) || declared.has(t.text)) continue;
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
      const r = spawnSync('clang', ['-x', 'c', '-fsyntax-only', '-std=gnu11', '-Wno-implicit-function-declaration', '-Wno-int-conversion', '-Wno-incompatible-pointer-types', '-'], {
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
  return {
    bytes: Buffer.byteLength(src, 'utf8'),
    lines: src ? src.split('\n').length : 0,
    gotoCount,
    castCount,
    emptyBlocks,
    unknownArgCalls,
    undeclaredCount: undeclared.size,
    undeclaredNames: [...undeclared].sort(),
    clangSyntaxOk,
    clangError,
  };
}

export function measureGoldenManifest({ repoRoot = DEFAULT_ROOT, runClang = false } = {}) {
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
    const m = analyzeDecompiledC(code, { runClang });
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

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const runClang = process.argv.includes('--clang');
  const res = measureGoldenManifest({ runClang });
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
