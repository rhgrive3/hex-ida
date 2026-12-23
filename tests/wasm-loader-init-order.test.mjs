import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getHexEngineExports,
  initHexEngineWasmAsync,
  preloadHexEngineWasm,
  getHexEngineStatus,
  getHexEngineWasmModule,
  resetHexEngineForTest,
} from '../js/core/hex-engine-wasm.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const JS_ROOT = path.join(REPO_ROOT, 'js');
const CANONICAL_WASM_LOADER = 'js/core/hex-engine-wasm.js';

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function collectJsFiles(dir) {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Tokenizes JS source while stripping comments, string/template literals, and
 * regex literals, returning identifier/punctuation tokens with 1-based line
 * numbers and exact `{}` brace nesting depth.
 *
 * This lets us distinguish top-level module evaluation (braceDepth === 0) from
 * calls deferred inside functions, methods, or arrow bodies (braceDepth >= 1).
 */
function tokenizeJsForCalls(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let braceDepth = 0;
  const templateBraceStack = [];

  let prevTokenType = 'start';
  let prevTokenValue = '';

  const REGEX_PREV_KEYWORDS = new Set([
    'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
    'yield', 'await', 'else', 'do', 'new',
  ]);

  function canStartRegex() {
    if (prevTokenType === 'start') return true;
    if (prevTokenType === 'ident') return REGEX_PREV_KEYWORDS.has(prevTokenValue);
    if (prevTokenType === 'punct') {
      return !new Set([')', ']', '}', '++', '--']).has(prevTokenValue);
    }
    return false;
  }

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      let val = '';
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        val += source[i];
        i += 1;
      }
      i += 1;
      tokens.push({ type: 'string', value: val, line: startLine, braceDepth });
      prevTokenType = 'string';
      prevTokenValue = val;
      continue;
    }

    if (ch === '`') {
      const startLine = line;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          braceDepth += 1;
          templateBraceStack.push(braceDepth);
          i += 2;
          break;
        }
        if (source[i] === '`') {
          i += 1;
          break;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      tokens.push({ type: 'template', value: '`', line: startLine, braceDepth });
      prevTokenType = 'template';
      prevTokenValue = '`';
      continue;
    }

    if (ch === '/' && canStartRegex()) {
      const startLine = line;
      i += 1;
      let inClass = false;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '[') inClass = true;
        else if (source[i] === ']') inClass = false;
        else if (source[i] === '/' && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) i += 1;
          break;
        }
        if (source[i] === '\n') {
          line += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'regex', value: '/re/', line: startLine, braceDepth });
      prevTokenType = 'regex';
      prevTokenValue = '/re/';
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      const ident = source.slice(start, i);
      tokens.push({ type: 'ident', value: ident, line, braceDepth });
      prevTokenType = 'ident';
      prevTokenValue = ident;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(source[i])) i += 1;
      const num = source.slice(start, i);
      tokens.push({ type: 'number', value: num, line, braceDepth });
      prevTokenType = 'number';
      prevTokenValue = num;
      continue;
    }

    if (ch === '{') {
      tokens.push({ type: 'punct', value: '{', line, braceDepth });
      braceDepth += 1;
      prevTokenType = 'punct';
      prevTokenValue = '{';
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        braceDepth = Math.max(0, braceDepth - 1);
        i += 1;
        while (i < len) {
          if (source[i] === '\\') {
            if (source[i + 1] === '\n') line += 1;
            i += 2;
            continue;
          }
          if (source[i] === '$' && source[i + 1] === '{') {
            braceDepth += 1;
            templateBraceStack.push(braceDepth);
            i += 2;
            break;
          }
          if (source[i] === '`') {
            i += 1;
            break;
          }
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        prevTokenType = 'template';
        prevTokenValue = '`';
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ type: 'punct', value: '}', line, braceDepth });
      prevTokenType = 'punct';
      prevTokenValue = '}';
      i += 1;
      continue;
    }

    if ((ch === '?' && next === '.') || (ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      const sym = ch + next;
      tokens.push({ type: 'punct', value: sym, line, braceDepth });
      prevTokenType = 'punct';
      prevTokenValue = sym;
      i += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line, braceDepth });
    prevTokenType = 'punct';
    prevTokenValue = ch;
    i += 1;
  }

  return tokens;
}

function findCallSites(source, targetIdent) {
  const tokens = tokenizeJsForCalls(source);
  const calls = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || tok.value !== targetIdent) continue;
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.type === 'ident' && prev.value === 'function') continue;

    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    const isDirectCall = next && next.type === 'punct' && next.value === '(';
    const isOptionalCall = next && next.type === 'punct' && next.value === '?.'
      && next2 && next2.type === 'punct' && next2.value === '(';
    if (!isDirectCall && !isOptionalCall) continue;

    calls.push({
      ident: targetIdent,
      line: tok.line,
      braceDepth: tok.braceDepth,
      optional: Boolean(isOptionalCall),
    });
  }
  return calls;
}

function extractRelativeStaticImports(source) {
  const specs = [];
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

function resolveRelativeImport(fromRelPath, spec) {
  const fromDir = path.dirname(path.join(REPO_ROOT, fromRelPath));
  const resolved = path.resolve(fromDir, spec);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    return toPosix(path.relative(REPO_ROOT, resolved));
  }
  return null;
}

function auditGetHexEngineExportsCallers() {
  const allJsFiles = collectJsFiles(JS_ROOT);
  const records = [];

  for (const absPath of allJsFiles) {
    const relPath = toPosix(path.relative(REPO_ROOT, absPath));
    const source = fs.readFileSync(absPath, 'utf8');
    if (!source.includes('getHexEngineExports')) continue;

    const isCanonicalDef = relPath === CANONICAL_WASM_LOADER;
    const staticImports = extractRelativeStaticImports(source);
    const hasStaticWasmImport = staticImports.some((s) => s.endsWith('/hex-engine-wasm.js') || s === './hex-engine-wasm.js');
    const hasDynamicWasmImport = /hex-engine-wasm\.js/.test(source) && /\bimport\s*\(/.test(source);

    const directCalls = findCallSites(source, 'getHexEngineExports');
    const safeWrapperCalls = relPath === 'js/core/hex-engine-bridge.js'
      ? findCallSites(source, 'getHexEngineExportsSafe')
      : [];

    const allCalls = [...directCalls, ...safeWrapperCalls];
    const topLevelCalls = allCalls.filter((c) => c.braceDepth === 0);

    const lines = source.split('\n');
    const unguardedCalls = [];
    for (const call of directCalls) {
      const startIdx = Math.max(0, call.line - 3);
      const endIdx = Math.min(lines.length, call.line + 14);
      const snippet = lines.slice(startIdx, endIdx).join('\n');
      const hasNullGuard = /if\s*\(\s*!ex\b/.test(snippet)
        || /if\s*\(\s*!hasRequired/.test(snippet)
        || /if\s*\(\s*!hasDedicatedIo\b/.test(snippet)
        || /\|\|\s*null\b/.test(snippet)
        || /\?\?\s*null\b/.test(snippet)
        || /\btry\s*\{/.test(snippet);
      if (!hasNullGuard) {
        unguardedCalls.push(call);
      }
    }

    records.push({
      relPath,
      isCanonicalDef,
      hasStaticWasmImport,
      hasDynamicWasmImport,
      directCalls,
      safeWrapperCalls,
      topLevelCalls,
      unguardedCalls,
    });
  }

  return records;
}

function buildStaticImportGraph(entryRelPaths) {
  const graph = new Map();
  const visited = new Set();
  const stack = [...entryRelPaths];

  while (stack.length > 0) {
    const cur = stack.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);

    const abs = path.join(REPO_ROOT, cur);
    if (!fs.existsSync(abs)) {
      graph.set(cur, []);
      continue;
    }
    const source = fs.readFileSync(abs, 'utf8');
    const deps = [];
    for (const spec of extractRelativeStaticImports(source)) {
      const target = resolveRelativeImport(cur, spec);
      if (target) {
        deps.push(target);
        if (!visited.has(target)) stack.push(target);
      }
    }
    graph.set(cur, deps);
  }
  return graph;
}

afterEach(() => {
  delete globalThis.__HEX_ENGINE_WASM_BYTES__;
  delete globalThis.__HEX_ENGINE_WASM_MODULE__;
  resetHexEngineForTest();
});

describe('Phase 9b WASM Loader Init-Order Gate', () => {
  const auditRecords = auditGetHexEngineExportsCallers();
  const callerRecords = auditRecords.filter((r) => !r.isCanonicalDef);

  it('audits every loader reference, including nested modules and new callers', () => {
    // Independently enumerate callers so moving a wrapper cannot drop coverage.
    const expected = fs.globSync(['js/**/*.js', 'js/**/*.mjs'], { cwd: REPO_ROOT })
      .map(toPosix)
      .filter(file => /\bgetHexEngineExports\w*\b/.test(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')))
      .sort();
    assert.deepEqual(auditRecords.map(r => r.relPath).sort(), expected);
    assert.ok(expected.includes('js/core/hex-engine-bridge.js'));
    const canonical = auditRecords.find((r) => r.isCanonicalDef);
    assert.ok(canonical, `Canonical loader ${CANONICAL_WASM_LOADER} must be present`);
    assert.equal(callerRecords.length, expected.length - 1, 'One canonical loader, all other files audited');

    for (const rec of callerRecords) {
      assert.ok(
        rec.hasStaticWasmImport || rec.hasDynamicWasmImport,
        `${rec.relPath} references getHexEngineExports without importing hex-engine-wasm.js`,
      );
      assert.ok(
        rec.directCalls.length >= 1,
        `${rec.relPath} must have at least one call site for getHexEngineExports`,
      );
    }
  });

  it('proves zero synchronous top-level getHexEngineExports calls across all caller files', () => {
    const violations = [];
    for (const rec of callerRecords) {
      for (const call of rec.topLevelCalls) {
        violations.push(`${rec.relPath}:${call.line} (${call.ident} at braceDepth=0)`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Top-level synchronous getHexEngineExports calls would fail under Phase 9b async initHexEngine(): ${violations.join(', ')}`,
    );
  });

  it('verifies every getHexEngineExports call site fails closed (null-safe) when WASM is uninitialized', () => {
    const unguarded = [];
    for (const rec of callerRecords) {
      for (const call of rec.unguardedCalls) {
        unguarded.push(`${rec.relPath}:${call.line}`);
      }
    }
    assert.deepEqual(
      unguarded,
      [],
      `Unguarded getHexEngineExports call sites found: ${unguarded.join(', ')}`,
    );
  });

  it('verifies js/words.js dynamic initWasmBridge() defers getHexEngineExports() until call time', () => {
    const wordsSrc = fs.readFileSync(path.join(REPO_ROOT, 'js', 'words.js'), 'utf8');
    const initFnMatch = wordsSrc.match(/function initWasmBridge\(\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(initFnMatch, 'js/words.js must define initWasmBridge()');
    const initFnBody = initFnMatch[0];
    const eagerCalls = findCallSites(initFnBody, 'getHexEngineExports');
    assert.deepEqual(
      eagerCalls,
      [],
      'initWasmBridge() must not invoke getHexEngineExports() eagerly during module load',
    );
  });

  it('verifies bootstrap order and acyclic dependency graph from index.html -> js/app.js & js/ux.js -> hex-engine-wasm.js', () => {
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    // A06-08: source mode starts the embedded loader. A fetch preload downloads it twice.
    assert.doesNotMatch(indexHtml, /<link\b[^>]*\bpreload\b[^>]*hex_engine\.wasm/i);
    const appScriptIdx = indexHtml.indexOf('<script type="module" src="./js/app.js"></script>');
    const uxScriptIdx = indexHtml.indexOf('<script type="module" src="./js/ux.js"></script>');
    assert.ok(appScriptIdx >= 0, 'index.html must start the application module');
    assert.ok(uxScriptIdx > appScriptIdx, 'js/ux.js must load after js/app.js');

    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'js', 'app.js'), 'utf8');
    assert.match(
      appSrc,
      /\b(?:initHexEngineWasmAsync|preloadHexEngineWasm|initHexEngine)\s*\(/,
      'js/app.js must trigger async WASM bootstrap at startup',
    );

    const graph = buildStaticImportGraph(['js/app.js', 'js/ux.js']);
    assert.ok(graph.has(CANONICAL_WASM_LOADER), 'hex-engine-wasm.js must be reachable in app/ux static graph');
    const loaderDeps = graph.get(CANONICAL_WASM_LOADER) || [];
    assert.deepEqual(
      loaderDeps,
      ['js/core/wasm-telemetry.js'],
      'hex-engine-wasm.js must only depend on leaf js/core/wasm-telemetry.js',
    );
    const telemetryDeps = graph.get('js/core/wasm-telemetry.js') || [];
    assert.deepEqual(
      telemetryDeps,
      [],
      'js/core/wasm-telemetry.js must be a zero-dependency leaf (guaranteeing no init cycle)',
    );
  });

  it('verifies runtime init-order contract: uninitialized -> async init -> cached sync exports', async () => {
    resetHexEngineForTest();
    assert.equal(getHexEngineStatus().ready, false, 'status.ready must start false after reset');

    assert.equal(getHexEngineExports({ _engine: 'js' }), null);
    assert.equal(getHexEngineStatus().ready, false);

    const [exA, exB] = await Promise.all([
      initHexEngineWasmAsync(),
      initHexEngineWasmAsync(),
    ]);
    assert.ok(exA, 'initHexEngineWasmAsync() must resolve exports');
    assert.strictEqual(exA, exB, 'concurrent async init calls must share single-flight promise');
    assert.equal(getHexEngineStatus().ready, true);
    assert.strictEqual(getHexEngineExports(), exA, 'sync getHexEngineExports() must return cached singleton');
    assert.ok(getHexEngineWasmModule() instanceof WebAssembly.Module);

    resetHexEngineForTest();
    const preloaded = await preloadHexEngineWasm('./wasm/hex_engine.wasm');
    assert.ok(preloaded, 'preloadHexEngineWasm() must resolve exports');
    assert.strictEqual(getHexEngineExports(), preloaded);
    assert.equal(getHexEngineStatus().ready, true);
  });
});
