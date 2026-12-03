import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildSampleBinary } from '../../../js/sample.js';
import { createMcpServer } from '../../../scripts/hex-ida-mcp.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.wasm': 'application/wasm', '.json': 'application/json' };

async function serveSource() {
  const server = createServer(async (request, response) => {
    try {
      const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).slice(1);
      const file = path.resolve(root, name || 'index.html');
      if (!path.relative(root, file).startsWith('..') && (await stat(file)).isFile()) {
        response.setHeader('Content-Type', mime[path.extname(file)] ?? 'application/octet-stream');
        createReadStream(file).pipe(response);
        return;
      }
    } catch {
      // Missing paths are expected for optional browser assets.
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

// Remove layout whitespace outside string/character literals. Preserve the
// actual C tokens, types, identifiers, operators and literal contents.
function tokens(code) {
  assert.equal(typeof code, 'string');
  return code.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\p{ID_Continue}]+|>>=|<<=|\+\+|--|->|<<|>>|&&|\|\||[<>=!+*/%&|^\-]=|[^\s]/gu) ?? [];
}

test('same Mach-O function has the same raw C through UI, Script and MCP', { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hex-acceptance-surfaces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'sample.macho');
  await writeFile(binary, buildSampleBinary());

  const server = await serveSource();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const executablePath = process.env.HEX_ACCEPTANCE_CHROMIUM;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => Boolean(window.__hexUi));
  await page.setInputFiles('#file-input', binary);
  const mcp = createMcpServer({ rootDir: dir });
  t.after(() => mcp.close());
  const opened = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'open_binary', arguments: { path: binary } } });
  assert.ok(opened.result && !opened.result.isError, JSON.stringify(opened));
  for (const [index, functionName] of ['_apply_damage', '_greet', '_main'].entries()) {
    await t.test(functionName, async () => {
      const rpcId = index + 2;
      const addressHandle = await page.waitForFunction((name) => {
        const app = window.__app;
        if (!app.store.get('symbolsReady')) return false;
        return app.symbols.functionList(app.codeRegion(), 100)
          .find((fn) => fn.name === name)?.addr?.toString() ?? false;
      }, functionName);
      const address = await addressHandle.jsonValue();
      await addressHandle.dispose();
      await page.evaluate((addr) => window.__hexUi.router.navigate('/function/' + addr + '/pseudocode'), address);
      await page.locator('.ui-pseudocode-line.is-sig').filter({ hasText: functionName.slice(1) }).waitFor();
      await page.getByRole('button', { name: 'Display options and go to line' }).click();
      const cleanView = page.getByRole('button', { name: 'Clean View' });
      if (await cleanView.getAttribute('aria-pressed') === 'true') await cleanView.click();
      const uiCode = await page.locator('.ui-pseudocode-line:not(.is-fn-comment)').evaluateAll((lines) =>
        lines.map((line) => {
          const copy = line.cloneNode(true);
          copy.querySelector('.ui-line-note')?.remove();
          return copy.textContent.trimEnd();
        }).join('\n'));

      const web = await page.evaluate(async (addr) => {
        const { createApi } = await import('/js/script.js');
        const app = window.__app;
        const snapshot = await app.analysisQueries.snapshot();
        const result = await app.analysisQueries.decompile(snapshot, BigInt(addr));
        return { script: await createApi(app, () => {}).api.decompile(BigInt(addr)), completeness: result.completeness };
      }, address);

      const reply = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: rpcId, method: 'tools/call',
        params: { name: 'decompile_function', arguments: { path: binary, address: '0x' + BigInt(address).toString(16), style: 'raw' } } });
      assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply));
      const result = JSON.parse(reply.result.content[0].text);
      assert.equal(result.truncated, false);
      assert.equal(result.address, '0x' + BigInt(address).toString(16));
      assert.equal(result.completeness, web.completeness, 'UI query and MCP completeness must agree');
      const uiTokens = tokens(uiCode);
      assert.ok(uiTokens.includes('return'), 'the raw UI must show the function body');
      assert.deepEqual({ script: tokens(web.script), mcp: tokens(result.code) }, { script: uiTokens, mcp: uiTokens });
    });
  }
});
