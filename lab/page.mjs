import { execFileSync } from 'node:child_process';
/* Scratch: does the comparison page fit a phone and a pane? */
import fs from 'node:fs'; import { chromium } from 'playwright';
const html = fs.readFileSync('lab/page/index.html', 'utf8'); fs.mkdirSync('/tmp/look/page', { recursive: true });
const size = Object.fromEntries([...html.matchAll(/src="(img\/[^"]+)" width="(\d+)" height="(\d+)"/g)].map(m => [m[1], [m[2], m[3]]]));
const b = await chromium.launch({ args: ['--no-sandbox'] });
for (const [name, w, h, scheme] of [['n360', 360, 760, 'light'], ['n412d', 412, 892, 'dark'], ['n720', 720, 900, 'light'], ['n1280', 1280, 900, 'light']]) {
  const p = await (await b.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: w < 500 ? 1.5 : 1 })).newPage();
  p.on('pageerror', e => console.log('PAGEERROR ' + e.message));
  await p.route('http://x/**', r => { const k = decodeURIComponent(new URL(r.request().url()).pathname.slice(1)); if (!k) return r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }); const s = size[k] || [1440, 900]; return r.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${s[0]}" height="${s[1]}"><rect width="100%" height="100%" fill="#8ab"/><text x="20" y="80" font-size="48">${k.slice(4, 30)}</text></svg>` }); });
  await p.goto('http://x/'); await p.evaluate(() => document.querySelectorAll('img').forEach(i => i.loading = 'eager')); await p.waitForTimeout(800);
  console.log('PAGE', name, await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth, document.documentElement.scrollHeight]));
  await p.locator('#use4').check(); await p.locator('#p02 [data-m=new]').click(); console.log('PICK', await p.locator('#picked').innerText(), await p.locator('#p02 .im:visible').count());
  await p.screenshot({ path: `/tmp/look/page/${name}_top.jpg`, type: 'jpeg', quality: 80 });
  await p.locator('#p03').scrollIntoViewIfNeeded(); await p.evaluate(() => document.querySelector('#p02').scrollIntoView()); await p.screenshot({ path: `/tmp/look/page/${name}_p2.jpg`, type: 'jpeg', quality: 80 });
  await p.evaluate(() => document.querySelector('#p05').scrollIntoView()); await p.screenshot({ path: `/tmp/look/page/${name}_p5.jpg`, type: 'jpeg', quality: 80 });
  await p.evaluate(() => document.querySelector('#p08').scrollIntoView()); await p.screenshot({ path: `/tmp/look/page/${name}_p8.jpg`, type: 'jpeg', quality: 80 });
  await p.locator('#p08 .im.new').click(); await p.waitForTimeout(300); await p.locator('dialog [data-v=now]').click(); await p.screenshot({ path: `/tmp/look/page/${name}_view.jpg`, type: 'jpeg', quality: 80 });
  await p.locator('dialog .close').click(); console.log('DIALOG', await p.locator('dialog').isVisible());
}
await b.close();
const tar = execFileSync('tar', ['cf', '-', '-C', '/tmp', 'look'], { maxBuffer: 1 << 28 }).toString('base64');
for (let i = 0; i < tar.length; i += 7600) console.log("B64 " + tar.slice(i, i + 7600));
