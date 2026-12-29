/* Playwright UX & performance probe harness for hex-ida (Lane L0). */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { buildInitScript, attachPageCollectors } from './bainary-ux-probe/instrumentation.mjs';
import { forbidEngineFallbacks, summarizeFallbacks } from './bainary-ux-probe/fallback-guard.mjs';
import {
  runLoadIo,
  runFunctionsSearch,
  runStringsScan,
  runXrefsStress,
} from './bainary-ux-probe/scenarios-io.mjs';
import {
  runOmniboxMatrix,
  runPinpoint,
  runEvidence,
  runCounts,
  runDecompileSample,
} from './bainary-ux-probe/scenarios-ux.mjs';
import { renderProbeSummaryMarkdown } from './bainary-ux-probe/summary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

export const ALL_SCENARIOS = [
  'load-io',
  'functions-search',
  'strings-scan',
  'xrefs-stress',
  'omnibox-matrix',
  'pinpoint',
  'evidence',
  'counts',
  'decompile-sample',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function parseArgs(argv) {
  const opts = {
    binary: '',
    scenario: 'all',
    out: '',
    seed: 1,
    durationMs: 12000,
    timeoutMs: 600000,
    noJsFallback: false,
  };
  for (const arg of argv) {
    if (arg === '--no-js-fallback') opts.noJsFallback = true;
    else if (arg.startsWith('--binary=')) opts.binary = arg.slice('--binary='.length);
    else if (arg.startsWith('--scenario=')) opts.scenario = arg.slice('--scenario='.length);
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg.startsWith('--seed=')) opts.seed = Number(arg.slice('--seed='.length)) || 1;
    else if (arg.startsWith('--duration-ms=')) opts.durationMs = Math.max(100, Number(arg.slice('--duration-ms='.length)) || 12000);
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Math.max(1000, Number(arg.slice('--timeout-ms='.length)) || 600000);
  }
  return opts;
}

export function startStaticServer(rootDir = ROOT, transform = null) {
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    const rel = decodeURIComponent(rawPath).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(rootDir, rel);
    if (!file.startsWith(rootDir + path.sep) && file !== path.join(rootDir, 'index.html')) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    const changed = transform?.(rel, file);
    if (changed != null) res.end(changed);
    else fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

export function resolveChromiumExecutable() {
  const envPath = process.env.CHROMIUM_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  if (fs.existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  return undefined;
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  return require('playwright');
}

function readGitSha() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function writeReport(outDir, report) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'probe.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'probe-summary.md'), renderProbeSummaryMarkdown(report), 'utf8');
}

export async function runProbe(opts) {
  if (!opts.binary) throw new Error('--binary=<path> is required');
  if (!opts.out) throw new Error('--out=<dir> is required');
  const binaryPath = path.resolve(opts.binary);
  if (!fs.existsSync(binaryPath)) throw new Error(`Binary not found: ${binaryPath}`);
  const outDir = path.resolve(opts.out);

  const requested = opts.scenario === 'all' || !opts.scenario
    ? ALL_SCENARIOS.slice()
    : opts.scenario.split(',').map((s) => s.trim()).filter(Boolean);

  for (const name of requested) {
    if (!ALL_SCENARIOS.includes(name)) {
      throw new Error(`Unknown scenario: ${name}. Valid: ${ALL_SCENARIOS.join(', ')}`);
    }
  }

  const stat = fs.statSync(binaryPath);
  const report = {
    meta: {
      timestamp: new Date().toISOString(),
      gitSha: readGitSha(),
      binary: binaryPath,
      binarySizeBytes: stat.size,
      seed: opts.seed,
      durationMs: opts.durationMs,
      timeoutMs: opts.timeoutMs,
      noJsFallback: Boolean(opts.noJsFallback),
      scenarios: requested,
    },
    scenarios: {},
  };

  const server = await startStaticServer(ROOT, forbidEngineFallbacks(Boolean(opts.noJsFallback)));
  const address = server.address();
  const baseUrl = `http://hex.test:${address.port}/index.html`;

  const { chromium } = loadPlaywright();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP hex.test 127.0.0.1'],
  });

  let cachedTopPinpointAddr = null;

  try {
    for (const scenarioName of requested) {
      let context = null;
      let page = null;
      let collector = null;
      try {
        context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        page = await context.newPage();
        await page.addInitScript(buildInitScript());
        collector = await attachPageCollectors(page);

        const runTask = async () => {
          const ctx = {
            page,
            baseUrl,
            binaryPath,
            seed: opts.seed,
            durationMs: opts.durationMs,
            timeoutMs: opts.timeoutMs,
            collector,
            topCandidateAddr: cachedTopPinpointAddr,
          };
          switch (scenarioName) {
            case 'load-io': return runLoadIo(ctx);
            case 'functions-search': return runFunctionsSearch(ctx);
            case 'strings-scan': return runStringsScan(ctx);
            case 'xrefs-stress': return runXrefsStress(ctx);
            case 'omnibox-matrix': return runOmniboxMatrix(ctx);
            case 'pinpoint': {
              const res = await runPinpoint(ctx);
              const firstWithTop = (res.goals || []).find((g) => g.top10?.[0]?.address);
              if (firstWithTop) cachedTopPinpointAddr = firstWithTop.top10[0].address;
              return res;
            }
            case 'evidence': return runEvidence(ctx);
            case 'counts': return runCounts(ctx);
            case 'decompile-sample': return runDecompileSample(ctx);
            default: throw new Error(`Unhandled scenario: ${scenarioName}`);
          }
        };

        let timerId = null;
        const result = await Promise.race([
          runTask(),
          new Promise((_, reject) => {
            timerId = setTimeout(() => reject(new Error(`Scenario ${scenarioName} timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs);
          }),
        ]);
        if (timerId) clearTimeout(timerId);
        report.scenarios[scenarioName] = result;
        result.engineFallbacks = summarizeFallbacks(await collector.getFallbacks());
        result.browserPeakBytes = collector.getBrowserPeakBytes();
        if (opts.noJsFallback && (result.engineFallbacks.engineTotal > 0 || result.fallbackCount > 0)) {
          result.error = `JavaScript fallback in forbidden mode: ${JSON.stringify(result.engineFallbacks.engine)}, shown by the JavaScript renderer: ${result.fallbackCount ?? 0}`;
        }
      } catch (err) {
        report.scenarios[scenarioName] = {
          error: String(err?.stack || err?.message || err),
        };
      } finally {
        await collector?.dispose().catch(() => {});
        await context?.close().catch(() => {});
        writeReport(outDir, report);
      }
    }
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  writeReport(outDir, report);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  runProbe(opts)
    .then((report) => {
      const failed = Object.entries(report.scenarios).filter(([, v]) => v && v.error);
      console.log(`Probe complete: ${Object.keys(report.scenarios).length} scenarios (${failed.length} errors). Output: ${path.resolve(opts.out)}`);
      if (failed.length) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err?.stack || err);
      process.exit(1);
    });
}
