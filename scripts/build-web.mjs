#!/usr/bin/env node
/**
 * Phase 9b/9c ESM Web Bundle Builder (`scripts/build-web.mjs`).
 *
 * Bundles `js/app.js` and `js/ux.js` into code-split ESM output under `dist/`
 * (or `--out-dir`), rewrites `index.html` script references to the bundled
 * entrypoints, and writes a deterministic SHA-256 + size breakdown manifest to
 * `<outDir>/web-bundle-manifest.json`.
 *
 * Source files under `js/` and root `index.html` are never mutated so unbundled
 * local development continues to work seamlessly.
 */

import { pinSandboxTemplateSources } from './sandbox-template-source.mjs';
import { replaceBuildOutputs } from './build-output.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
export const DEFAULT_ENTRY_POINTS = Object.freeze(['js/app.js', 'js/ux.js']);
export const DEFAULT_TARGET = Object.freeze(['safari17.4']);
export const MANIFEST_FILENAME = 'web-bundle-manifest.json';

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(relPath) {
  return relPath.split(path.sep).join('/');
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Rewrites `<script type="module" src="./js/app.js">` and `src="./js/ux.js"`
 * in `index.html` to point at the bundled `dist/` entrypoints (`./app.js`, `./ux.js`).
 */
export function rewriteIndexHtml(html, replacements = [
  { from: './js/app.js', to: './app.js' },
  { from: './js/ux.js', to: './ux.js' },
]) {
  if (typeof html !== 'string' || !html.length) {
    throw new Error('index.html content must be a non-empty string');
  }
  let rewritten = html;
  for (const { from, to } of replacements) {
    let matches = 0;
    // #10194 B-R7-002: src may precede type. Read quoted attributes
    // independently so data-src and text inside values cannot qualify.
    // Regression: tests/ci/issue-10194-build-audit.test.mjs.
    rewritten = rewritten.replace(/<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag) => {
      if (tag.startsWith('<!--')) return tag;
      const attrs = [...tag.matchAll(/\s+([^\s=/>]+)\s*=\s*(["'])(.*?)\2/gs)];
      const value = name => attrs.find(a => a[1].toLowerCase() === name);
      const src = value('src');
      if (value('type')?.[3].toLowerCase() !== 'module' || src?.[3] !== from) return tag;
      matches += 1;
      const end = src.index + src[0].length - 1;
      return tag.slice(0, end - from.length) + to + tag.slice(end);
    });
    if (matches !== 1) {
      throw new Error(
        `Expected exactly 1 module script tag for "${from}" in index.html, found ${matches}`,
      );
    }
  }
  return rewritten;
}

function collectFilesRecursive(dir, baseDir = dir) {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, baseDir));
    } else if (entry.isFile()) {
      out.push(toPosixPath(path.relative(baseDir, full)));
    }
  }
  return out;
}

// #10194 B-R7-003: userscript:build and hubs:build also own the default
// dist/. Require their manifests and reject unrelated entries. A custom
// output directory never gets this exception (tests/ci/issue-10194-build-audit.test.mjs).
function isSharedDist(root, dir) {
  if (dir !== path.join(root, 'dist')) return false;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const userscript = entries.some(entry => entry.name === 'runtime-manifest.json');
  const folders = ['til-hub', 'hexsig-hub'];
  const files = [];
  if (userscript) {
    folders.push('assets', '.runtime', 'userscript');
    files.push('index.html', 'runtime-manifest.json');
  }
  if (entries.length !== folders.length + files.length || !entries.every(entry =>
    (entry.isDirectory() && folders.includes(entry.name)) || (entry.isFile() && files.includes(entry.name)))) return false;
  const manifest = relative => {
    const file = path.join(dir, relative);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  return manifest('til-hub/manifest.json')?.schema === 'til-hub-manifest/v1'
    && manifest('hexsig-hub/manifest.json')?.schema === 'hex-hexsig-hub/v1'
    && (!userscript || /^[a-f0-9]{24}$/.test(manifest('runtime-manifest.json')?.buildId));
}

function assertSafeOutDir(rootDir, outDir) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOut = path.resolve(outDir);
  const parsed = path.parse(resolvedOut);
  if (resolvedOut === parsed.root) {
    throw new Error(`Refusing to write web bundle to filesystem root: ${resolvedOut}`);
  }
  if (resolvedOut === resolvedRoot) {
    throw new Error(`Refusing to write web bundle directly into repository root: ${resolvedOut}`);
  }
  if (resolvedOut === path.join(resolvedRoot, 'js')) {
    throw new Error(`Refusing to overwrite source js/ directory: ${resolvedOut}`);
  }
  const existing = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  // #10194 B-R7-003: never clean an arbitrary directory such as scripts/
  // or a symlink to it (tests/ci/issue-10194-build-audit.test.mjs).
  if (existing && (!existing.isDirectory() || (fs.readdirSync(resolvedOut).length &&
      !fs.lstatSync(path.join(resolvedOut, MANIFEST_FILENAME), { throwIfNoEntry: false })?.isFile() &&
      !isSharedDist(resolvedRoot, resolvedOut)))) {
    throw new Error(`Refusing to overwrite non-bundle directory: ${resolvedOut}`);
  }
  return resolvedOut;
}

/**
 * Builds the code-split ESM web bundle, generates `<outDir>/index.html`, and
 * writes `<outDir>/web-bundle-manifest.json`.
 */
export async function buildWebBundle(options = {}) {
  const rootDir = path.resolve(options.rootDir || DEFAULT_ROOT_DIR);
  const targetDir = assertSafeOutDir(rootDir, options.outDir || path.join(rootDir, 'dist'));
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(targetDir), '.tmp-web-bundle-'));
  try {
    if (options.clean === false && fs.existsSync(targetDir)) {
      fs.cpSync(targetDir, stage, { recursive: true, filter(file) {
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Refusing symlink in web bundle: ${file}`);
        return true;
      } });
    }
    const built = await emitWebBundle(rootDir, stage, options);
    assertSafeOutDir(rootDir, targetDir);
    await replaceBuildOutputs([targetDir], () => fs.renameSync(stage, targetDir));
    return { ...built, outDir: targetDir, manifestPath: path.join(targetDir, MANIFEST_FILENAME),
      indexPath: path.join(targetDir, 'index.html') };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function emitWebBundle(rootDir, outDir, options) {
  const entryPoints = Array.isArray(options.entryPoints) && options.entryPoints.length > 0
    ? [...options.entryPoints]
    : [...DEFAULT_ENTRY_POINTS];
  const target = Array.isArray(options.target) && options.target.length > 0
    ? [...options.target]
    : [...DEFAULT_TARGET];
  const minify = Boolean(options.minify);
  const sourcemap = Boolean(options.sourcemap);

  const sourceIndexPath = path.join(rootDir, 'index.html');
  if (!fs.existsSync(sourceIndexPath)) {
    throw new Error(`Missing source index.html at ${sourceIndexPath}`);
  }
  for (const ep of entryPoints) {
    const absEp = path.resolve(rootDir, ep);
    if (!fs.existsSync(absEp)) {
      throw new Error(`Missing entry point: ${ep}`);
    }
  }

  // esbuild loads files through their physical paths. Give it the same
  // identity for the project and staging directory even for --root aliases.
  const buildRoot = fs.realpathSync(rootDir);
  const buildOutDir = fs.realpathSync(outDir);
  const sandboxModule = path.join(buildRoot, 'js', 'sandbox.js');
  const sandboxSource = fs.existsSync(sandboxModule) ? fs.realpathSync(sandboxModule) : sandboxModule;
  let sandboxSourcePinned = false;
  const result = await esbuild.build({
    absWorkingDir: buildRoot,
    entryPoints,
    outdir: buildOutDir,
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target,
    minify,
    sourcemap,
    metafile: true,
    plugins: [{ name: 'hex-sandbox-template-source', setup(api) {
      api.onLoad({ filter: /[\\/]sandbox\.js$/, namespace: 'file' }, async ({ path: file }) => {
        if (file !== sandboxSource) return null;
        try {
          const contents = pinSandboxTemplateSources(await fs.promises.readFile(file, 'utf8'));
          sandboxSourcePinned = true;
          return { contents, loader: 'js', resolveDir: path.dirname(file) };
        } catch (error) {
          throw new Error(`Cannot pin js/sandbox.js for web bundling: ${error.message}`, { cause: error });
        }
      });
    } }],
    write: true,
    logLevel: 'silent',
  });

  if (result.errors && result.errors.length > 0) {
    throw new Error(`esbuild failed with ${result.errors.length} error(s)`);
  }

  if (!sandboxSourcePinned && Object.keys(result.metafile.inputs)
    .some(input => path.resolve(buildRoot, input) === sandboxSource)) {
    throw new Error('Web bundle includes js/sandbox.js without pinned template sources; use the canonical module path.');
  }

  // Rewrite index.html into <outDir>/index.html (source index.html stays untouched).
  const sourceHtml = fs.readFileSync(sourceIndexPath, 'utf8');
  const distHtml = rewriteIndexHtml(sourceHtml, [
    { from: './js/app.js', to: './app.js' },
    { from: './js/ux.js', to: './ux.js' },
  ]);
  const distIndexPath = path.join(outDir, 'index.html');
  fs.writeFileSync(distIndexPath, distHtml, 'utf8');

  // REG-WEB-CSS-PUBLISH (tests/ui/static-product-reliability.test.mjs): the
  // alternate CLI keeps the source stylesheet link. Publish its CSS tree
  // (including relative imports and local fonts) with the staged output, not
  // just a correct-looking href. Reject a missing advertised entry before
  // replacing an existing publication.
  const links = [...distHtml.matchAll(/<!--[\s\S]*?-->|<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)];
  const needsCss = links.some(([tag]) => {
    if (tag.startsWith('<!--')) return false;
    const attrs = [...tag.matchAll(/\s+([^\s=/>]+)\s*=\s*(["'])(.*?)\2/gs)];
    const attr = name => attrs.find(a => a[1].toLowerCase() === name)?.[3];
    return attr('rel')?.toLowerCase() === 'stylesheet' && attr('href') === './css/ux.css';
  });
  if (needsCss) {
    const sourceCss = path.join(buildRoot, 'css');
    const sheet = path.join(sourceCss, 'ux.css');
    if (!fs.existsSync(sheet) || !fs.lstatSync(sheet).isFile()) {
      throw new Error('Missing local stylesheet css/ux.css referenced by index.html');
    }
    fs.cpSync(sourceCss, path.join(outDir, 'css'), { recursive: true, filter(file) {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Refusing symlink in stylesheet tree: ${file}`);
      return true;
    } });
  }

  // Map esbuild metafile output entries by relative POSIX path.
  const entryMetaByRel = new Map();
  if (result.metafile && result.metafile.outputs) {
    for (const [outKey, info] of Object.entries(result.metafile.outputs)) {
      const absOut = path.resolve(buildRoot, outKey);
      const relOut = toPosixPath(path.relative(buildOutDir, absOut));
      if (info && typeof info.entryPoint === 'string') {
        entryMetaByRel.set(relOut, toPosixPath(info.entryPoint));
      }
    }
  }

  const expectedEntries = new Set(entryPoints.map((ep) => `${path.basename(ep, path.extname(ep))}.js`));
  const relFiles = collectFilesRecursive(outDir).filter((rel) => rel !== MANIFEST_FILENAME);
  relFiles.sort(compareAscii);

  const files = [];
  let totalBytes = 0;
  let jsBytes = 0;
  let htmlBytes = 0;
  let entryCount = 0;
  let chunkCount = 0;

  for (const rel of relFiles) {
    const buf = fs.readFileSync(path.join(outDir, rel));
    const bytes = buf.byteLength;
    const sha256 = sha256Buffer(buf);
    let kind = 'asset';
    if (rel === 'index.html') {
      kind = 'html';
      htmlBytes += bytes;
    } else if (rel.endsWith('.js.map')) {
      kind = 'sourcemap';
    } else if (rel.endsWith('.js')) {
      jsBytes += bytes;
      if (expectedEntries.has(rel)) {
        kind = 'entry';
        entryCount += 1;
      } else {
        kind = 'chunk';
        chunkCount += 1;
      }
    }
    totalBytes += bytes;
    const record = { path: rel, kind, bytes, sha256 };
    const metaEntry = entryMetaByRel.get(rel);
    if (metaEntry) {
      record.entryPoint = metaEntry;
    }
    files.push(record);
  }

  const digestInput = files.map((f) => `${f.path}:${f.sha256}:${f.bytes}\n`).join('');
  const bundleSha256 = sha256Buffer(Buffer.from(digestInput, 'utf8'));

  const manifest = {
    schemaVersion: 1,
    format: 'esm',
    splitting: true,
    bundle: true,
    target,
    minify,
    sourcemap,
    entryPoints,
    htmlRewrites: {
      './js/app.js': './app.js',
      './js/ux.js': './ux.js',
    },
    totals: {
      fileCount: files.length,
      entryCount,
      chunkCount,
      jsFileCount: entryCount + chunkCount,
      totalBytes,
      jsBytes,
      htmlBytes,
    },
    bundleSha256,
    files,
  };

  const manifestPath = path.join(outDir, MANIFEST_FILENAME);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    warnings: result.warnings || [],
    manifest,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    outDir: null,
    rootDir: null,
    minify: false,
    sourcemap: false,
    json: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--out-dir requires a directory path');
      }
      opts.outDir = next;
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length);
      if (!opts.outDir) throw new Error('--out-dir= requires a non-empty path');
    } else if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--root requires a directory path');
      }
      opts.rootDir = next;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      opts.rootDir = arg.slice('--root='.length);
      if (!opts.rootDir.trim()) throw new Error('--root= requires a non-empty path');
    } else if (arg === '--minify') {
      opts.minify = true;
    } else if (arg === '--no-minify') {
      opts.minify = false;
    } else if (arg === '--sourcemap') {
      opts.sourcemap = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectCliRun()) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(
        'Usage: node scripts/build-web.mjs [--out-dir <dir>] [--root <dir>] [--minify] [--sourcemap] [--json] [--quiet]',
      );
      process.exit(0);
    }
    const built = await buildWebBundle({
      rootDir: cli.rootDir || DEFAULT_ROOT_DIR,
      outDir: cli.outDir ? path.resolve(cli.outDir) : path.join(cli.rootDir || DEFAULT_ROOT_DIR, 'dist'),
      minify: cli.minify,
      sourcemap: cli.sourcemap,
    });
    if (cli.json) {
      console.log(JSON.stringify(built.manifest, null, 2));
    } else if (!cli.quiet) {
      const { totals, bundleSha256 } = built.manifest;
      console.log(
        `[build-web] Built ${totals.entryCount} entries + ${totals.chunkCount} chunks (${totals.totalBytes} B total, ${totals.jsBytes} B JS) -> ${built.outDir} (sha256=${bundleSha256.slice(0, 16)}...)`,
      );
    }
  } catch (err) {
    console.error(`[build-web] ERROR: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
}
