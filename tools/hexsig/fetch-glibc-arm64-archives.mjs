#!/usr/bin/env node
// Fetch and SHA-256 verify official Debian/Ubuntu arm64 `libc6-dev` .deb packages
// listed in `tools/hexsig/glibc-sources.json`, and extract static archives (`libc.a`,
// `libm.a`, `libpthread.a`) into `.cache/glibc-arm64/` for offline/reproducible builds.
//
// Usage:
//   node tools/hexsig/fetch-glibc-arm64-archives.mjs [--out-dir <dir>] [--only <id1,id2>]

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_SOURCES = path.join(__dirname, 'glibc-sources.json');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.cache/glibc-arm64');
const USER_AGENT = 'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function downloadFile(url, destPath, redirects = 0) {
  if (redirects > 5) {
    return Promise.reject(new Error(`Too many redirects for ${url}`));
  }
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': USER_AGENT },
      timeout: 30000,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadFile(nextUrl, destPath, redirects + 1).then(resolve, reject);
        return;
      }
      if (code !== 200) {
        res.resume();
        reject(new Error(`HTTP ${code} while fetching ${url}`));
        return;
      }
      const tmpPath = `${destPath}.part`;
      const out = fs.createWriteStream(tmpPath);
      res.pipe(out);
      out.on('finish', () => {
        out.close((err) => {
          if (err) { reject(err); return; }
          fs.renameSync(tmpPath, destPath);
          resolve();
        });
      });
      out.on('error', (err) => {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        reject(err);
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout fetching ${url}`));
    });
    req.on('error', reject);
  });
}

function findArchives(rootDir) {
  const found = [];
  const candidates = [
    'usr/lib/aarch64-linux-gnu',
    'usr/aarch64-linux-gnu/lib',
  ];
  for (const rel of candidates) {
    const dir = path.join(rootDir, rel);
    if (!fs.existsSync(dir)) continue;
    for (const libName of ['libc.a', 'libm.a', 'libpthread.a']) {
      const p = path.join(dir, libName);
      if (fs.existsSync(p) && fs.statSync(p).size > 8) {
        found.push({ lib: libName.replace(/\.a$/, ''), path: p });
      }
    }
  }
  return found;
}

function parseArgs(argv) {
  let outDir = DEFAULT_OUT_DIR;
  let sourcesPath = DEFAULT_SOURCES;
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out-dir' && argv[i + 1]) outDir = path.resolve(argv[++i]);
    else if (argv[i] === '--sources' && argv[i + 1]) sourcesPath = path.resolve(argv[++i]);
    else if (argv[i] === '--only' && argv[i + 1]) only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
  }
  return { outDir, sourcesPath, only };
}

async function main() {
  const { outDir, sourcesPath, only } = parseArgs(process.argv.slice(2));
  const spec = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));
  const sources = (spec.sources || []).filter((s) => !only || only.has(s.id));
  if (sources.length === 0) {
    throw new Error('No matching glibc sources to fetch.');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const debsDir = path.join(outDir, 'debs');
  const rootDir = path.join(outDir, 'extracted');
  fs.mkdirSync(debsDir, { recursive: true });
  fs.mkdirSync(rootDir, { recursive: true });

  const index = [];
  for (const src of sources) {
    const debName = path.basename(new URL(src.url).pathname);
    const debPath = path.join(debsDir, debName);
    const extractDir = path.join(rootDir, src.id);

    let needDownload = true;
    if (fs.existsSync(debPath)) {
      const actual = sha256File(debPath);
      if (actual === src.sha256.toLowerCase()) {
        needDownload = false;
      } else {
        console.warn(`[fetch-glibc] cached ${debName} SHA-256 mismatch, re-downloading`);
        fs.unlinkSync(debPath);
      }
    }

    if (needDownload) {
      console.log(`[fetch-glibc] downloading ${src.id} (${src.packageVersion}) from ${src.url}`);
      await downloadFile(src.url, debPath);
      const actual = sha256File(debPath);
      if (actual !== src.sha256.toLowerCase()) {
        fs.unlinkSync(debPath);
        throw new Error(`SHA-256 mismatch for ${src.id}: expected ${src.sha256}, got ${actual}`);
      }
    }

    const existingArchives = findArchives(extractDir);
    if (existingArchives.length === 0) {
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('dpkg-deb', ['-x', debPath, extractDir], { stdio: 'pipe' });
    }

    const archives = findArchives(extractDir);
    if (archives.length === 0) {
      throw new Error(`No static archives (libc.a/libm.a) found after extracting ${debName}`);
    }
    console.log(`[fetch-glibc] ready ${src.id} (glibc ${src.glibcVersion}): ${archives.map((a) => `${a.lib}.a`).join(', ')}`);
    index.push({
      id: src.id,
      distro: src.distro,
      glibcVersion: src.glibcVersion,
      packageVersion: src.packageVersion,
      archives,
    });
  }

  const indexPath = path.join(outDir, 'archives-index.json');
  fs.writeFileSync(indexPath, JSON.stringify({ schema: 'hex-glibc-archives-index/v1', entries: index }, null, 2) + '\n', 'utf8');
  console.log(`[fetch-glibc] wrote ${indexPath} (${index.length} distros/versions)`);
}

await main();
