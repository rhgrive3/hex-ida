#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PARTITIONS = Object.freeze(JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/accuracy-partitions.json'), 'utf8')));
const GLOBAL_EXCLUDED_PREFIXES = ['js/ai/', 'js/ui/', 'js/managed/', 'js/userscript/'];
const PINPOINT_ONLY_FILES = new Set(['js/pinpoint.js', 'js/pinpoint/candidates.js', 'js/pinpoint/evidence-build.js', 'js/pinpoint/rank-core.js', 'js/pinpoint/verify-adapter.js', 'js/pinpoint/location-function.js', 'js/pinpoint/evidence-table.v2.json']);
const PSEUDOC_ONLY_PREFIXES = ['js/decompiler/'];
const COMMON_FILES = [
  'package.json', 'tests/accuracy.mjs', 'tests/accuracy-base.mjs', 'tests/accuracy-short-selector.mjs',
  'tests/harness.mjs', 'tests/fixtures/real-binaries.json', 'tests/oracle.py',
  'tests/oracle-cfg-normalize.py', 'tests/oracle-requirements.txt', 'tests/accuracy-partitions.json',
  'scripts/accuracy-partition-cache-key.mjs',
  'wasm/hex_engine.wasm', 'js/core/hex-engine-wasm.js',
];
const PSEUDOC_FILES = [
  'tests/accuracy-pseudoc-parallel.mjs', 'tests/accuracy-pseudoc-worker.mjs',
  'tests/accuracy-pseudoc-eval.mjs', 'tests/accuracy-pseudoc-shard-oracle.mjs',
  'tests/accuracy-pseudoc-shard-merge.mjs',
];
// Files loaded at run time that a js/** walk cannot see: the classic-script
// engine bundle pulled in by js/worker-legacy.js importScripts('../capstone.js')
// together with its wasm, and the dependency lockfile.
const RUNTIME_FILES = ['capstone.js', 'capstone.wasm', 'package-lock.json'];
// Entry modules every partition executes (scorer, harness, worker boot).
const COMMON_ENTRIES = ['tests/accuracy.mjs', 'tests/accuracy-base.mjs', 'tests/harness.mjs', 'tests/accuracy-short-selector.mjs', 'js/worker.js'];
const SCORER = 'tests/accuracy-base.mjs';
const PINPOINT_ENTRIES = ['tests/accuracy-pinpoint-shard-worker.mjs'];
const PSEUDOC_ENTRIES = ['tests/accuracy-pseudoc-parallel.mjs', 'tests/accuracy-pseudoc-worker.mjs', 'tests/accuracy-pseudoc-eval.mjs', 'tests/accuracy-pseudoc-shard-oracle.mjs'];
const IMPORT_PATTERNS = [
  /\bimport\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g,
  /\bexport\s+[^'"]*?\sfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  /new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,

];
const slash = (value) => value.split(path.sep).join('/');

function readText(root, relative) {
  try {
    return fs.readFileSync(path.join(root, relative), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'EISDIR') return null;
    throw new Error(`accuracy cache key: cannot read dependency ${relative}`, { cause: error });
  }
}

// Conservative static dependency closure: relative ES imports/re-exports,
// literal dynamic imports, `new URL(lit, import.meta.url)`, literal require(),
// and classic importScripts(lit, ...) (resolved against the importing file,
// as the worker and tests/harness.mjs do). Bare specifiers (node:*, npm)
// are covered by package-lock.json and the Node version in the contract.
export function staticDependencyClosure(root, entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const relative = slash(path.normalize(queue.pop()));
    if (seen.has(relative) || relative.startsWith('..')) continue;
    let source = readText(root, relative);
    if (source === null) continue;
    seen.add(relative);
    // The scorer's feature blocks are attributed per partition by
    // featureEntryModules(); only its preamble is common to every partition.
    if (relative === SCORER) {
      const firstFeature = source.search(/^feature\('/m);
      if (firstFeature >= 0) source = source.slice(0, firstFeature);
    }
    if (!/\.(?:m?js|cjs)$/.test(relative)) continue;
    const dir = path.posix.dirname(relative);
    const specifiers = [];
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      for (let match; (match = pattern.exec(source));) specifiers.push(match[1]);
    }
    // CommonJS resolves extensionless files and directory/package entries.
    const requireFrom = createRequire(path.resolve(root, relative));
    for (const match of source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const specifier = match[1];
      if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;
      try {
        const resolved = requireFrom.resolve(specifier);
        if (!pathIsWithin(path.resolve(root), resolved)) {
          throw new Error('accuracy cache key: require dependency escapes repository: ' + specifier);
        }
        queue.push(slash(path.relative(root, resolved)));
      } catch (error) {
        if (error?.code !== 'MODULE_NOT_FOUND') throw error;
      }
    }
    for (const call of source.matchAll(/\bimportScripts\(([^)]*)\)/g)) {
      for (const literal of call[1].matchAll(/['"]([^'"]+)['"]/g)) specifiers.push(literal[1]);
    }
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;
      queue.push(path.posix.join(dir, specifier));
    }
  }
  return seen;
}

// Per-feature dynamic imports declared inside `feature('<name>', ...)` blocks
// of the scorer, so a partition depends on exactly the modules its features
// load (plus everything common).
export function featureEntryModules(root = ROOT) {
  const source = readText(root, SCORER);
  // A tree without the scorer cannot run any partition; it keeps the plain
  // js/** selection. The real repository is pinned by
  // tests/issue-3123-cross-binary-partitions.mjs (every feature declared).
  if (source === null) return new Map();
  const starts = [...source.matchAll(/^\s*feature\s*\(\s*(['"])([^'"]+)\1/gm)].map((match) => ({ name: match[2], index: match.index }));
  const modules = new Map();
  starts.forEach(({ name, index }, i) => {
    const block = source.slice(index, i + 1 < starts.length ? starts[i + 1].index : source.length);
    const entries = [...block.matchAll(/\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g)]
      .map((match) => path.posix.join('tests', match[1]));
    modules.set(name, [...(modules.get(name) ?? []), ...entries]);
  });
  return modules;
}

function partitionClosure(root, partition) {
  const features = PARTITIONS[partition];
  const byFeature = featureEntryModules(root);
  const entries = [...COMMON_ENTRIES];
  for (const feature of features) {
    if (byFeature.size > 0 && !byFeature.has(feature)) {
      throw new Error(`accuracy cache key: feature ${feature} is not declared in ${SCORER}`);
    }
    entries.push(...(byFeature.get(feature) ?? []));
  }
  if (partition.startsWith('pinpoint')) entries.push(...PINPOINT_ENTRIES);
  if (partition.startsWith('pseudoc-')) entries.push(...PSEUDOC_ENTRIES);
  return staticDependencyClosure(root, entries);
}
const pathIsWithin = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

function walk(dir, root, out, visitedDirs = new Set(), allowedRealRoot = null) {
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
    if (allowedRealRoot && !pathIsWithin(allowedRealRoot, realDir)) return;
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
    throw new Error(`accuracy cache key: cannot establish directory identity: ${dir}`, { cause: error });
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const absolute = path.join(dir, entry.name);

    if (entry.isSymbolicLink()) {
      out.push(slash(path.relative(root, absolute)));
      try {
        const stat = fs.statSync(absolute);
        if (stat.isDirectory()) {
          const realTarget = fs.realpathSync(absolute);
          if (!allowedRealRoot || pathIsWithin(allowedRealRoot, realTarget)) {
            walk(absolute, root, out, visitedDirs, allowedRealRoot);
          }
        }
      } catch (error) {
        // Broken symlink targets are an explicitly represented state. Other
        // filesystem failures mean traversal became incomplete and must fail closed.
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new Error(`accuracy cache key: cannot establish symlink target identity: ${absolute}`, { cause: error });
        }
      }
      continue;
    }

    if (entry.isDirectory()) {
      walk(absolute, root, out, visitedDirs, allowedRealRoot);
    } else if (entry.isFile()) {
      out.push(slash(path.relative(root, absolute)));
    }
  }
}

export function partitionFiles(root = ROOT, partition) {
  if (!Object.hasOwn(PARTITIONS, partition)) throw new Error(`unknown accuracy partition: ${partition}`);
  const files=[];
  const jsRoot = path.join(root, 'js');
  const allowedRealRoot = fs.realpathSync(root);
  let jsEntry;
  try {
    jsEntry = fs.lstatSync(jsRoot);
  } catch (error) {
    throw new Error(`accuracy cache key: required js root is unavailable: ${jsRoot}`, { cause: error });
  }
  if (jsEntry.isSymbolicLink() || !jsEntry.isDirectory()) {
    throw new Error(`accuracy cache key: required js root must be a real directory: ${jsRoot}`);
  }
  const realJsRoot = fs.realpathSync(jsRoot);
  if (!pathIsWithin(allowedRealRoot, realJsRoot)) {
    throw new Error(`accuracy cache key: required js root escapes repository: ${jsRoot}`);
  }
  walk(jsRoot, root, files, new Set(), allowedRealRoot);
  const semanticFamily = partition.startsWith('pseudoc-') ? 'pseudoc' : (partition.startsWith('pinpoint') ? 'pinpoint' : partition);
  // Exclusions are a precision optimisation only: a file the partition can
  // load (static closure) is never excluded, otherwise a cached result could
  // survive a change to code it actually executed.
  const closure = partitionClosure(root, partition);
  const selected=files.filter((relative)=>{
    if (closure.has(relative)) return true;
    if (GLOBAL_EXCLUDED_PREFIXES.some((prefix)=>relative.startsWith(prefix))) return false;
    if ((semanticFamily === 'core' || semanticFamily === 'pseudoc') && PINPOINT_ONLY_FILES.has(relative)) return false;
    if (semanticFamily === 'pinpoint' && PSEUDOC_ONLY_PREFIXES.some((prefix)=>relative.startsWith(prefix))) return false;
    return true;
  });
  // The walk deduplicates symlinked directories; a loaded alias can be absent
  // from its output. Union every closure member, not only paths outside js/.
  for (const relative of [...COMMON_FILES, ...RUNTIME_FILES, ...closure, ...(partition.startsWith('pseudoc-') ? PSEUDOC_FILES : [])]) {
    const fullPath = path.join(root, relative);
    let entry;
    try {
      entry = fs.lstatSync(fullPath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      throw error;
    }
    const realTarget = fs.realpathSync(fullPath);
    if (!pathIsWithin(allowedRealRoot, realTarget)) {
      throw new Error(`accuracy cache key: selected input escapes repository: ${relative}`);
    }
    if (entry.isSymbolicLink()) {
      if (!pathIsWithin(allowedRealRoot, realTarget)) {
        throw new Error(`accuracy cache key: selected input escapes repository: ${relative}`);
      }
      if (!fs.statSync(fullPath).isFile()) {
        throw new Error(`accuracy cache key: selected input is not a file: ${relative}`);
      }
    } else if (!entry.isFile()) {
      throw new Error(`accuracy cache key: selected input is not a file: ${relative}`);
    }
    selected.push(relative);
  }
  return [...new Set(selected)].sort();
}


function sameFileIdentity(left, right) {
  return left && right
    && left.dev != null && left.ino != null
    && right.dev != null && right.ino != null
    && String(left.dev) === String(right.dev)
    && String(left.ino) === String(right.ino);
}

function sameFileMutationState(left, right) {
  if (!sameFileIdentity(left, right) || String(left?.size) !== String(right?.size)) return false;
  const sameTime = (nsKey, msKey) => {
    if (left?.[nsKey] != null && right?.[nsKey] != null) return String(left[nsKey]) === String(right[nsKey]);
    if (left?.[msKey] != null && right?.[msKey] != null) return Number(left[msKey]) === Number(right[msKey]);
    return true;
  };
  return sameTime('mtimeNs', 'mtimeMs') && sameTime('ctimeNs', 'ctimeMs');
}

function fstatStable(fsImpl, fd) {
  try { return fsImpl.fstatSync(fd, { bigint: true }); }
  catch { return fsImpl.fstatSync(fd); }
}

function readBoundRegularFile(fullPath, expected, allowedRealRoot, fsImpl) {
  const realPath = fsImpl.realpathSync(fullPath);
  if (!pathIsWithin(allowedRealRoot, realPath)) {
    throw new Error(`accuracy cache key: selected input escapes repository while hashing: ${fullPath}`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(realPath, flags);
  try {
    const opened = fstatStable(fsImpl, fd);
    if (!opened.isFile() || !sameFileIdentity(opened, expected) || String(opened.size) !== String(expected.size)) {
      throw new Error(`accuracy cache key: selected input identity changed before hashing: ${fullPath}`);
    }
    const bytes = fsImpl.readFileSync(fd);
    const finalOpened = fstatStable(fsImpl, fd);
    if (!sameFileMutationState(opened, finalOpened)) {
      throw new Error(`accuracy cache key: selected input changed during hashing: ${fullPath}`);
    }
    return bytes;
  } finally {
    fsImpl.closeSync(fd);
  }
}

export function partitionDigest(root = ROOT, partition, {
  fsImpl = fs,
  partitionFilesImpl = partitionFiles,
} = {}) {
  if (!Object.hasOwn(PARTITIONS, partition)) throw new Error(`unknown accuracy partition: ${partition}`);
  const rootIdentityBefore = fsImpl.realpathSync(root);
  const selectedFiles = partitionFilesImpl(root, partition);
  const allowedRealRoot = fsImpl.realpathSync(root);
  if (allowedRealRoot !== rootIdentityBefore) {
    throw new Error('accuracy cache key: repository identity changed before hashing');
  }
  const hash=crypto.createHash('sha256');
  const pseudoc=partition.startsWith('pseudoc-');
  const contract=pseudoc
    ? `kind=pseudoc;features=pseudoc;heap=2600;workers=2;shard=${partition.slice('pseudoc-'.length)}/4`
    : `kind=nonpseudoc;features=${PARTITIONS[partition].join(',')};heap=4096`;
  // The executing Node runtime is part of the result identity.
  hash.update(`accuracy-result-v9\0${partition}\0${contract}\0node=${process.version}\0platform=${process.platform}\0arch=${process.arch}\0`);
  for (const relative of selectedFiles) {
    const fullPath = path.join(root, relative);
    hash.update(relative);
    hash.update('\0');

    // Once traversal selected an input, hashing must either account for its
    // identity/bytes or fail closed. Do not turn EACCES/EIO/races into an
    // apparently valid digest with an empty payload.
    // #10194: match fstatStable precision even above 2^53 (tests/ci/issue-10194-build-audit.test.mjs).
    const lstat = fsImpl.lstatSync(fullPath, { bigint: true });
    if (lstat.isSymbolicLink()) {
      const linkText = fsImpl.readlinkSync(fullPath);
      const afterReadlink = fsImpl.lstatSync(fullPath, { bigint: true });
      if (!afterReadlink.isSymbolicLink() || !sameFileIdentity(lstat, afterReadlink)) {
        throw new Error(`accuracy cache key: selected symlink identity changed before hashing: ${relative}`);
      }
      hash.update('symlink:');
      hash.update(linkText);
      hash.update('\0');
      let realTarget;
      try {
        realTarget = fsImpl.realpathSync(fullPath);
      } catch (error) {
        // A target that is already broken at the byte-consumption boundary is
        // an intentional, represented symlink state (#9199).
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          hash.update('\0');
          continue;
        }
        throw error;
      }
      const targetStat = fsImpl.statSync(fullPath, { bigint: true });
      if (targetStat.isFile()) {
        if (!pathIsWithin(allowedRealRoot, realTarget)) {
          throw new Error(`accuracy cache key: selected input escapes repository while hashing: ${relative}`);
        }
        hash.update(readBoundRegularFile(realTarget, targetStat, allowedRealRoot, fsImpl));
      }
      const finalLink = fsImpl.lstatSync(fullPath, { bigint: true });
      const finalRealTarget = fsImpl.realpathSync(fullPath);
      if (!finalLink.isSymbolicLink()
          || !sameFileIdentity(lstat, finalLink)
          || finalRealTarget !== realTarget) {
        throw new Error(`accuracy cache key: selected symlink identity changed during hashing: ${relative}`);
      }
    } else if (lstat.isFile()) {
      hash.update(readBoundRegularFile(fullPath, lstat, allowedRealRoot, fsImpl));
      const finalEntry = fsImpl.lstatSync(fullPath, { bigint: true });
      if (!finalEntry.isFile() || finalEntry.isSymbolicLink() || !sameFileIdentity(lstat, finalEntry)) {
        throw new Error(`accuracy cache key: selected input identity changed during hashing: ${relative}`);
      }
      if (!sameFileMutationState(lstat, finalEntry)) {
        throw new Error(`accuracy cache key: selected input changed during hashing: ${relative}`);
      }
    } else {
      throw new Error(`selected accuracy input is not a file or symlink: ${relative}`);
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: accuracy-partition-cache-key.mjs <partition>');
    process.exit(1);
  }
  process.stdout.write(partitionDigest(ROOT, process.argv[2]) + '\n');
}
