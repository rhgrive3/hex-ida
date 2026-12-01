import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const toRel = (file) => path.relative(root, file).split(path.sep).join('/');
const isJs = (name) => /\.(?:m?js)$/.test(name);

const CURRENT_GENERIC_FILES = [
  'js/dataflow.js',
  'js/dataflow-ir.js',
  'js/dataflow-ir-compare.js',
  'js/dataflow-semantic.js',
  'js/semantic.js',
  'js/semantic-evidence.js',
  'js/interproc.js',
  'js/slice.js',
  'js/range-domain.js',
];

const FUTURE_GENERIC_DIRS = [
  'js/core/identity',
  'js/core/evidence',
  'js/semantics/effects',
  'js/semantics/ssa',
  'js/semantics/memoryssa',
  'js/analysis/alias',
  'js/analysis/dataflow',
  'js/analysis/types/core',
  'js/analysis/signature',
  'js/analysis/slicing',
  'js/analysis/recovery',
  'js/analysis/deobf',
];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes:true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (isJs(entry.name)) out.push(full);
  }
  return out;
}

const genericEntries = [
  ...CURRENT_GENERIC_FILES.map((file) => path.join(root, file)).filter(fs.existsSync),
  ...FUTURE_GENERIC_DIRS.flatMap((dir) => walk(path.join(root, dir))),
];
const architectureEntries = [
  ...walk(path.join(root, 'js/architecture')),
  ...walk(path.join(root, 'js/targets/architecture')),
];
const genericSet = new Set(genericEntries.map((file) => path.resolve(file)));
for (const dir of FUTURE_GENERIC_DIRS) {
  for (const file of walk(path.join(root, dir))) genericSet.add(path.resolve(file));
}

if (!genericEntries.length) throw new Error('invariant boundary checker found no generic analysis entrypoints');

function isGenericImporter(file) {
  const abs = path.resolve(file);
  if (genericSet.has(abs)) return true;
  const rel = toRel(abs);
  return FUTURE_GENERIC_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

function isArchitectureModule(file) {
  const rel = toRel(path.resolve(file));
  return rel.startsWith('js/architecture/') || rel.startsWith('js/targets/architecture/');
}

function isConcreteTargetDependency(rel) {
  return rel.startsWith('js/architecture/')
    || /^js\/targets\/architecture\/[^/]+\//.test(rel)
    || /^js\/targets\/abi\/[^/]+\//.test(rel)
    || rel.startsWith('js/abi/');
}

function isAbiImplementation(rel) {
  return rel.startsWith('js/targets/abi/') || rel.startsWith('js/abi/');
}

function resolveLocal(importer, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(importer), specifier);
  const candidates = [base, `${base}.js`, `${base}.mjs`, path.join(base, 'index.js'), path.join(base, 'index.mjs')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) || base;
}

const violations = [];
const seenViolations = new Set();

function recordViolation(violation) {
  const key = `${violation.invariant}|${violation.importer}|${violation.target}|${violation.reason}`;
  if (seenViolations.has(key)) return;
  seenViolations.add(key);
  violations.push(violation);
}

function checkEdge(importer, specifier) {
  if (!importer || !specifier) return null;
  const resolved = resolveLocal(importer, specifier);
  if (!resolved) return null;
  const importerRel = toRel(importer);
  const targetRel = toRel(resolved);

  if (isGenericImporter(importer) && isConcreteTargetDependency(targetRel)) {
    recordViolation({
      invariant:'INV-005', importer:importerRel, target:targetRel,
      reason:'generic analysis must not directly depend on a concrete architecture or ABI implementation',
    });
  }
  if (isArchitectureModule(importer) && isAbiImplementation(targetRel)) {
    recordViolation({
      invariant:'INV-005', importer:importerRel, target:targetRel,
      reason:'architecture modules must not import ABI implementation modules',
    });
  }
  return resolved;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'await', 'yield', 'else', 'do', 'instanceof',
]);

function canStartRegex(prev) {
  if (!prev) return true;
  if (prev.type === 'id') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.type === 'punct') return !(')]}'.includes(prev.value));
  return false;
}

function tokenizeJs(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let braceDepth = 0;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      let value = '';
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) {
          value += source[i + 1];
          i += 2;
        } else {
          value += source[i++];
        }
      }
      if (i < n) i++;
      tokens.push({ type: 'str', value });
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          braceDepth++;
          i += 2;
          break;
        } else if (source[i] === '`') {
          i++;
          break;
        } else {
          i++;
        }
      }
      tokens.push({ type: 'tpl', value: '`' });
      continue;
    }
    if (ch === '}' && templateBraceDepths.length && braceDepth - 1 === templateBraceDepths[templateBraceDepths.length - 1]) {
      templateBraceDepths.pop();
      braceDepth--;
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          braceDepth++;
          i += 2;
          break;
        } else if (source[i] === '`') {
          i++;
          break;
        } else {
          i++;
        }
      }
      tokens.push({ type: 'tpl', value: '`' });
      continue;
    }
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
        } else if (c === '[') {
          inClass = true;
          i++;
        } else if (c === ']') {
          inClass = false;
          i++;
        } else if (c === '/' && !inClass) {
          i++;
          while (i < n && /[a-z]/i.test(source[i])) i++;
          break;
        } else if (c === '\n') {
          break;
        } else {
          i++;
        }
      }
      tokens.push({ type: 'regex', value: '/' });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i])) i++;
      tokens.push({ type: 'id', value: source.slice(start, i) });
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_.]/.test(source[i])) i++;
      tokens.push({ type: 'num', value: source.slice(start, i) });
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    tokens.push({ type: 'punct', value: ch });
    i++;
  }

  return tokens;
}

function extractModuleSpecifiers(source) {
  const tokens = tokenizeJs(source);
  const specifiers = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    if (tok.type !== 'id' || (prev && prev.type === 'punct' && prev.value === '.')) continue;

    if (tok.value === 'import') {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.type === 'str') {
        specifiers.push(next.value);
        continue;
      }
      if (next.type === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        if (arg && arg.type === 'str') specifiers.push(arg.value);
        continue;
      }
      if (next.type === 'punct' && next.value === '.') continue;
      let depth = 0;
      for (let j = i + 1; j < tokens.length; j++) {
        const t = tokens[j];
        if (t.type === 'punct' && t.value === '{') depth++;
        else if (t.type === 'punct' && t.value === '}') depth = Math.max(0, depth - 1);
        else if (depth === 0 && t.type === 'punct' && t.value === ';') break;
        else if (depth === 0 && t.type === 'id' && t.value === 'from' && tokens[j + 1]?.type === 'str') {
          specifiers.push(tokens[j + 1].value);
          i = j + 1;
          break;
        }
      }
    } else if (tok.value === 'export') {
      const next = tokens[i + 1];
      if (!next) continue;
      const isReexportStart = (next.type === 'punct' && (next.value === '*' || next.value === '{'))
        || (next.type === 'id' && next.value === 'type');
      if (!isReexportStart) continue;
      let depth = 0;
      for (let j = i + 1; j < tokens.length; j++) {
        const t = tokens[j];
        if (t.type === 'punct' && t.value === '{') depth++;
        else if (t.type === 'punct' && t.value === '}') depth = Math.max(0, depth - 1);
        else if (depth === 0 && t.type === 'punct' && t.value === ';') break;
        else if (depth === 0 && t.type === 'id' && t.value === 'from' && tokens[j + 1]?.type === 'str') {
          specifiers.push(tokens[j + 1].value);
          i = j + 1;
          break;
        }
      }
    }
  }

  return specifiers;
}

function runStaticGraphCheck(entryPoints) {
  const visited = new Set();
  const queue = entryPoints.map((file) => path.resolve(file));

  while (queue.length) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;

    const source = fs.readFileSync(file, 'utf8');
    for (const specifier of extractModuleSpecifiers(source)) {
      const resolved = checkEdge(file, specifier);
      if (resolved && !visited.has(resolved) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        queue.push(resolved);
      }
    }
  }
  return visited.size;
}

function isEsbuildUnavailableOrStopped(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return code === 'ERR_MODULE_NOT_FOUND'
    || code === 'MODULE_NOT_FOUND'
    || code === 'EPERM'
    || code === 'EACCES'
    || code === 'ENOENT'
    || code === 'EPIPE'
    || /The service was stopped/i.test(msg)
    || /Cannot find package 'esbuild'/i.test(msg)
    || /spawn .*esbuild/i.test(msg);
}

const entryPoints = [...new Set([...genericEntries, ...architectureEntries])];
let checkerEngine = 'esbuild';
let fallbackReason = '';
let esbuildMod = null;

try {
  esbuildMod = await import('esbuild');
} catch (err) {
  if (!isEsbuildUnavailableOrStopped(err)) throw err;
  fallbackReason = err.code || err.message;
}

if (esbuildMod) {
  const boundaryPlugin = {
    name:'hex-invariant-import-boundaries',
    setup(ctx) {
      ctx.onResolve({ filter:/.*/ }, (args) => {
        if (!args.importer) return null;
        checkEdge(args.importer, args.path);
        return null;
      });
    },
  };

  try {
    await esbuildMod.build({
      entryPoints,
      bundle:true,
      write:false,
      outdir:path.join(root, '.invariant-boundary-build'),
      format:'esm',
      platform:'neutral',
      packages:'external',
      logLevel:'silent',
      plugins:[boundaryPlugin],
    });
  } catch (err) {
    if (!isEsbuildUnavailableOrStopped(err)) throw err;
    fallbackReason = err.code || err.message;
    violations.length = 0;
    seenViolations.clear();
  } finally {
    if (typeof esbuildMod.stop === 'function') {
      try {
        await esbuildMod.stop();
      } catch {
        // Ignore cleanup errors if the esbuild service already terminated.
      }
    }
  }
}

let filesChecked = 0;
if (fallbackReason) {
  checkerEngine = `static-esm-fallback (${fallbackReason})`;
  filesChecked = runStaticGraphCheck(entryPoints);
}

if (violations.length) {
  for (const violation of violations) {
    console.error(`${violation.invariant}: ${violation.importer} -> ${violation.target}`);
    console.error(`  ${violation.reason}`);
  }
  process.exit(1);
}

const extra = filesChecked ? `, ${filesChecked} modules traversed` : '';
console.log(`import-boundaries: PASS (${genericEntries.length} generic entrypoints checked, ${architectureEntries.length} architecture entrypoints checked${extra}; engine=${checkerEngine})`);
