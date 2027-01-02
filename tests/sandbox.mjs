/* Focused browser test for the untrusted-code boundary (no binary scan needed). */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pw = await loadPlaywright();
if (!pw) {
  const msg = 'Playwright unavailable; sandbox browser test skipped';
  if (process.env.CI) { console.error(msg + ' (CI requires this test)'); process.exit(1); }
  console.log(msg); process.exit(0);
}
const server = await new Promise((resolve) => {
  const s = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.join(root, rel);
    if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
    fs.createReadStream(file).pipe(res);
  });
  s.listen(0, '127.0.0.1', () => resolve(s));
});
const browser = await pw.chromium.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
  // REG-STRINGS-QUERY: an unfiltered answer would exceed the 16 MiB limit.
  await page.evaluate(async () => {
    const { createApi } = await import('/js/script.js');
    const { runInSandbox } = await import('/js/sandbox.js');
    const rows = [{text:'GoldCoin'}, ...Array.from({length:22000}, () => ({text:'x'.repeat(860)}))];
    const { api } = createApi({stringIndex:rows}, () => {});
    const source = `const rows = await hex.strings('coin');
      print(rows.length, rows[0].text, rows.scanned, rows.reason);`;
    const lines = [];
    const run = src => runInSandbox({source:src,api,out:(...a) => lines.push(a),timeout:15000});
    rows.push({text:'LateCoin'});
    const language = document.documentElement.lang;
    document.documentElement.lang = 'ja';
    try {
      // REG-WEBKIT-SCRIPT: Safari omits BigInt from the conversion error.
      for (const message of ['JSON.stringify cannot serialize BigInt.', 'Not an integer', 'Load failed']) {
        const r = await run('throw new Error(' + JSON.stringify(message) + ')');
        if (!/[ぁ-ん]/u.test(r.error) || (message !== 'Load failed' && !r.error.includes('BigInt'))) throw new Error(JSON.stringify(r));
      }
      for (const expr of ['1n + 1', 'BigInt("bad")', 'BigInt(1.25)', 'JSON.stringify(1n)']) {
        const r = await run(expr);
        if (!/BigInt.*[ぁ-ん]/u.test(r.error)) throw new Error(JSON.stringify(r));
      }
    } finally { document.documentElement.lang = language; }
    const late = await run(source);
    if (!late.ok || JSON.stringify(lines.pop()) !== '[2,"GoldCoin",22002,null]') throw new Error('REG-LATE-STRING');
    // REG-STRING-RPC-PARITY: scripts must reach the same late match in both APIs.
    const alias = await run(source.replace('hex.strings', 'hex.findStrings'));
    if (!alias.ok || JSON.stringify(lines.pop()) !== '[2,"GoldCoin",22002,null]') throw new Error('REG-STRING-RPC-PARITY');
    const filtered = await run(source.replace("'coin'", "'coin', {maxScanned:10000}"));
    if (!filtered.ok || JSON.stringify(lines) !== '[[1,"GoldCoin",10000,"scan-budget-exhausted"]]') {
      throw new Error(JSON.stringify({filtered,lines}));
    }
    rows.length = 1;
    rows.push({text:'coin' + 'x'.repeat(8 * 1024 * 1024)});
    const capped = await run(source);
    if (!capped.ok || JSON.stringify(lines[1]) !== '[1,"GoldCoin",2,"output-budget-exhausted"]') {
      throw new Error(JSON.stringify({capped,lines}));
    }
    // PR #10307: both calls cross a yield and initially see the same budget.
    rows.length = 0;
    for (let i = 0; i < 260; i++) rows.push({text:'coin' + 'y'.repeat(16500)});
    // Hold both replies until both scans have finished so timing cannot
    // serialize the test on slow workers.
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    let done = 0;
    const search = api.findStrings;
    api.findStrings = async (...args) => {
      const page = await search(...args);
      if (++done === 2) release();
      await ready;
      return page;
    };
    const concurrent = await run(`const pages = await Promise.all([hex.strings('coin', 300), hex.findStrings('coin', 300)]);
      const full = pages.find(page => page.complete), partial = pages.find(page => !page.complete);
      print(full?.length, partial?.length > 0 && partial.length < 260, partial?.reason);`);
    if (!concurrent.ok || JSON.stringify(lines[2]) !== '[260,true,"output-budget-exhausted"]') {
      throw new Error(JSON.stringify({concurrent,lines}));
    }
  });
  const result = await page.evaluate(async () => {
    const { runInSandbox } = await import('/js/sandbox.js');
    const lines = [];
    window.__sandboxLeak = 0;
    const value = await runInSandbox({
      source: `let network = false; try { await fetch('data:text/plain,leak'); network = true; } catch {}
print('sandbox', typeof app, typeof parent, typeof window, typeof document, typeof fetch, network, await hex.ping(41));`,
      api: { ping: (n) => n + 1 }, out: (...args) => lines.push(args), timeout: 5000,
    });
    const pluginSource = `try { parent.__sandboxLeak = 2; } catch {}
hex.plugin({ name: 'safe-plugin', async run(hex, print) { print('plugin', await hex.ping(1), typeof app); } });`;
    const discovered = await runInSandbox({ source: pluginSource, mode: 'discover', api: {}, out: () => {}, timeout: 5000 });
    const pluginLines = [];
    const plugin = await runInSandbox({ source: pluginSource, mode: 'plugin', index: 0,
      api: { ping: (n) => n + 1 }, out: (...args) => pluginLines.push(args), timeout: 5000 });

    const emuLines = [];
    const emulator = await runInSandbox({
      source: `const e = await hex.emulator(0x1000n, [3n]);
print('emu', await e.get('x0'), typeof e.step, e.id);
await e.destroy();`,
      api: {
        emulatorCreate: () => ({ id: 'emu-test' }),
        emulatorGetRegister: (_id, reg) => reg === 'x0' ? 3n : 0n,
        emulatorDestroy: () => true,
      },
      out: (...args) => emuLines.push(args), timeout: 5000,
    });

    const begin = performance.now();
    const runaway = await runInSandbox({ source: 'while (true) {}', api: {}, out: () => {}, timeout: 150 });
    const runawayMs = performance.now() - begin;
    const normalLines=[];
    const normalOutput=await runInSandbox({source:"for(let i=0;i<8;i++) print('ok',i)",api:{},out:(...args)=>normalLines.push(args),timeout:5000});
    const giantOutput=await runInSandbox({source:'print(new Uint8Array(300000))',api:{},out:()=>{},timeout:5000});
    const floodOutput=await runInSandbox({source:"for(let i=0;i<500;i++) print('x')",api:{},out:()=>{},timeout:5000});
    const directOutput=await runInSandbox({source:'postMessage(new Uint8Array(300000)); await new Promise(r=>setTimeout(r,1000))',api:{},out:()=>{},timeout:5000});
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortOutput = await runInSandbox({ source: 'while(true){}', api: {}, out: () => {}, signal: abortCtrl.signal, timeout: 5000 });
    // #8668/#8694 in the real browser realm: a 1-byte view over an 8 MiB backing
    // store must cost the backing store on both ingress and public egress.
    const HUGE = 'const backing = new ArrayBuffer(8 * 1024 * 1024);';
    window.__hostRpcArgs = 0;
    const rpcAmplify = await runInSandbox({
      source: `${HUGE}
print('before');
try { await hex.ping(new Uint8Array(backing, 0, 1)); print('accepted'); } catch {}
try { await hex.ping(new DataView(backing, 0, 1)); print('accepted'); } catch {}
try { await hex.ping(backing); print('accepted'); } catch {}`,
      api: { ping: (value) => { window.__hostRpcArgs += (value && value.buffer ? value.buffer.byteLength : value && value.byteLength) || 0; return 1; } },
      out: () => {}, timeout: 8000,
    });
    const printedAmplify = await runInSandbox({
      source: `${HUGE}print(new Uint8Array(backing, 0, 1));`,
      api: {}, out: () => {}, timeout: 8000,
    });
    const binaryLines = [];
    const binaryRpc = await runInSandbox({
      source: 'const backing = new ArrayBuffer(4096); print("echo", await hex.ping(new Uint8Array(backing, 0, 1)));',
      api: { ping: (value) => value.buffer.byteLength },
      out: (...args) => binaryLines.push(args.join(' ')), timeout: 8000,
    });
    return { value, lines, leak: window.__sandboxLeak, discovered, plugin, pluginLines,
      emulator, emuLines, runaway, runawayMs, normalOutput, normalLines, giantOutput, floodOutput, directOutput, abortOutput,
      rpcAmplify, hostRpcArgs: window.__hostRpcArgs, printedAmplify, binaryLines, binaryRpc };
  });
  const line = result.lines[0] || [];
  const unexpected = errors.filter((e) => !/connect-src 'none'|Refused to connect|violates.*Content Security Policy/i.test(e));
  const pluginLine = result.pluginLines[0] || [];
  const emuLine = result.emuLines[0] || [];
  if (!result.value.ok || !result.discovered.ok || result.discovered.value[0]?.name !== 'safe-plugin' ||
      !result.plugin.ok || pluginLine.join(' ') !== 'plugin 2 undefined' || result.leak !== 0 ||
      line.join(' ') !== 'sandbox undefined undefined undefined undefined undefined false 42' ||
      !result.emulator.ok || emuLine.join(' ') !== 'emu 3 function emu-test' ||
      !result.runaway.error || !/実行時間が上限/.test(result.runaway.error) || result.runawayMs > 2000 ||
      !result.abortOutput.aborted ||
      !result.normalOutput.ok || result.normalLines.length !== 8 ||
      !/安全上限/.test(result.giantOutput.error || '') || !/安全上限/.test(result.floodOutput.error || '') || !/安全上限/.test(result.directOutput.error || '') ||
      !/RPC引数/.test(result.rpcAmplify.error || '') || result.hostRpcArgs !== 0 ||
      !/安全上限/.test(result.printedAmplify.error || '') ||
      !result.binaryRpc.ok || result.binaryLines.join('|') !== 'echo 4096' ||

      unexpected.length) {
    console.error(JSON.stringify({ result, errors, unexpected }, (_key, value) => (typeof value === 'bigint' ? String(value) : value), 2));
    process.exitCode = 1;
  } else console.log('sandbox browser test: ok');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

async function loadPlaywright() {
  const unwrap = (m) => m && (m.chromium ? m : m.default && m.default.chromium ? m.default : null);
  try { const p = unwrap(await import('playwright')); if (p) return p; } catch { /* cache fallback */ }
  const cache = path.join(process.env.HOME || '', '.npm', '_npx');
  if (!fs.existsSync(cache)) return null;
  for (const dir of fs.readdirSync(cache)) {
    const file = path.join(cache, dir, 'node_modules', 'playwright', 'index.js');
    if (!fs.existsSync(file)) continue;
    try { const p = unwrap(await import(pathToFileURL(file).href)); if (p) return p; } catch { /* next */ }
  }
  return null;
}
