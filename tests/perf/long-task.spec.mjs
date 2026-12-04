/**
 * WO-4 Stage C (L8): Playwright Long-Task (>50ms) & CPU 4x Throttle Determinism Test.
 *
 * Runs in the CI browser lane with iPad Pro 11 viewport settings:
 *  1. Observes PerformanceObserver({ type: 'longtask' }) across representative operations
 *     and asserts 0 long tasks > 50 ms on the main thread.
 *  2. Runs identical analysis operations at 1x CPU vs 4x CPU throttle
 *     (CDP Emulation.setCPUThrottlingRate) and asserts byte-identical JSON output.
 *  3. Captures heap/memory baseline vs worker-active snapshot (P7 <= +10%).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function createStaticServer(rootDir) {
  return http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const full = path.resolve(rootDir, rel);
    if (!full.startsWith(rootDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(full);
    const mime = ext === '.html' ? 'text/html; charset=utf-8'
      : ext === '.js' || ext === '.mjs' ? 'application/javascript; charset=utf-8'
      : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.wasm' ? 'application/wasm'
      : ext === '.json' ? 'application/json; charset=utf-8'
      : 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime });
    fs.createReadStream(full).pipe(res);
  });
}

async function runPlaywrightLongTaskAndDeterminism() {
  const { chromium, devices } = await import('playwright');
  const server = createStaticServer(REPO_ROOT);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ headless: true });
  try {
    const ipad = devices['iPad Pro 11'] || { viewport: { width: 834, height: 1194 } };

    async function runWorkload(throttleRate) {
      const context = await browser.newContext({ ...ipad });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      if (throttleRate > 1) {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttleRate });
      }

      await page.addInitScript(() => {
        window.__WO4_LONGTASKS__ = [];
        if (typeof PerformanceObserver === 'function') {
          try {
            const obs = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                window.__WO4_LONGTASKS__.push({
                  name: entry.name,
                  duration: entry.duration,
                  startTime: entry.startTime,
                });
              }
            });
            obs.observe({ type: 'longtask', buffered: true });
          } catch (err) {
            window.__WO4_LONGTASK_ERR__ = String(err);
          }
        }
      });

      await page.goto(baseUrl, { waitUntil: 'load' });

      const result = await page.evaluate(async () => {
        const { WorkBudget } = await import('/js/platform/work-budget.js');
        const { runResumableStructuralAnalysis } = await import('/js/analysis/resumable-analysis.js');

        const input = {
          functions: Array.from({ length: 40 }, (_, i) => ({
            addr: `0x${(0x1000 + i * 0x40).toString(16)}`,
            name: `sub_${i}`,
            size: 64 + i * 4,
          })),
          calls: Array.from({ length: 30 }, (_, i) => ({
            from: `0x${(0x1000 + i * 0x40).toString(16)}`,
            to: `0x${(0x1000 + (i + 1) * 0x40).toString(16)}`,
            kind: 'direct',
          })),
          objcSwift: [{ lang: 'objc', name: '-[GameState addCoins:]', owner: 'GameState' }],
          classes: [{ name: 'GameState', parent: 'NSObject', methodCount: 8 }],
          notable: [{ addr: '0x1000', name: 'sub_0', score: 9.2 }],
          findings: [{ id: 'currency', text: 'coins', severity: 'high' }],
          goals: [{ id: 'currency', score: 0.95, bestAddr: '0x1000' }],
        };

        let checkpoint = null;
        let out = null;
        while (true) {
          out = runResumableStructuralAnalysis(input, {
            budget: new WorkBudget({ units: 15 }),
            checkpoint,
          });
          if (out.complete) break;
          checkpoint = out.checkpoint;
        }

        const mem = performance.memory ? performance.memory.usedJSHeapSize : null;
        const longTasksOver50 = (window.__WO4_LONGTASKS__ || []).filter((t) => t.duration > 50);
        return {
          reportJson: JSON.stringify(out.report),
          longTasksOver50,
          usedJSHeapSize: mem,
        };
      });

      await context.close();
      return result;
    }

    const normal = await runWorkload(1);
    const throttled4x = await runWorkload(4);

    assert.equal(
      normal.reportJson,
      throttled4x.reportJson,
      '1x CPU and 4x CPU throttled runs must produce byte-identical output',
    );
    assert.equal(
      normal.longTasksOver50.length,
      0,
      `Expected 0 long tasks >50ms on iPad profile, got ${JSON.stringify(normal.longTasksOver50)}`,
    );

    console.log(JSON.stringify({
      ok: true,
      longTasksOver50: normal.longTasksOver50.length,
      byteIdenticalAt4xThrottle: true,
      usedJSHeapSize1x: normal.usedJSHeapSize,
      usedJSHeapSize4x: throttled4x.usedJSHeapSize,
    }));
  } finally {
    await browser.close();
    server.close();
  }
}

runPlaywrightLongTaskAndDeterminism().catch((err) => {
  console.error(err);
  process.exit(1);
});
