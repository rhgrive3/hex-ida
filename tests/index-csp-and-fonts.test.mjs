import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { buildFrameSrcdoc } from '../js/sandbox.js';

const indexHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const uxJs = fs.readFileSync(new URL('../js/ux.js', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
const browserTestMjs = fs.readFileSync(new URL('./ui/browser.mjs', import.meta.url), 'utf8');

function extractCspDirectives(html) {
  const match = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/?>/i);
  assert.ok(match, 'index.html must contain a Content-Security-Policy meta tag');
  const directives = new Map();
  for (const part of match[1].split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    directives.set(name.toLowerCase(), values);
  }
  return directives;
}

test('index.html defines strict CSP matching js/sandbox.js FRAME script SHA-256 without unsafe-inline', () => {
  const directives = extractCspDirectives(indexHtml);

  assert.deepEqual(directives.get('default-src'), ["'self'"]);
  assert.deepEqual(directives.get('object-src'), ["'none'"]);
  assert.deepEqual(directives.get('base-uri'), ["'self'"]);
  assert.deepEqual(directives.get('form-action'), ["'self'"]);
  assert.deepEqual(directives.get('frame-src'), ["'self'"]);

  const scriptSrc = directives.get('script-src') || [];
  assert.ok(scriptSrc.includes("'self'"), "script-src must include 'self'");
  assert.ok(scriptSrc.includes("'wasm-unsafe-eval'"), "script-src must include 'wasm-unsafe-eval'");
  assert.ok(scriptSrc.includes('blob:'), 'script-src must include blob: for sandbox Worker importScripts');
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), "script-src must NOT include 'unsafe-inline'");
  assert.ok(!scriptSrc.includes("'unsafe-eval'"), "script-src must NOT include 'unsafe-eval'");

  const frame = buildFrameSrcdoc();
  const scriptMatch = frame.match(/<script\b[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'buildFrameSrcdoc() must include an inline <script> block');
  const expectedDigest = crypto.createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64');
  const expectedToken = `'sha256-${expectedDigest}'`;
  assert.ok(
    scriptSrc.includes(expectedToken),
    `script-src must include exact SHA-256 hash ${expectedToken} of js/sandbox.js FRAME script`,
  );

  const workerSrc = directives.get('worker-src') || [];
  assert.ok(workerSrc.includes("'self'") && workerSrc.includes('blob:'), 'worker-src must allow self and blob:');

  const styleSrc = directives.get('style-src') || [];
  assert.deepEqual(styleSrc, ["'self'", "'unsafe-inline'"], 'style-src must not allow external style origins');

  const fontSrc = directives.get('font-src') || [];
  assert.deepEqual(fontSrc, ["'self'", 'data:'], 'font-src must not allow external font origins');

  const connectSrc = directives.get('connect-src') || [];
  assert.ok(connectSrc.includes("'self'"), "connect-src must include 'self'");
  assert.ok(connectSrc.includes('blob:'), 'connect-src must include blob:');
  assert.ok(connectSrc.includes('data:'), 'connect-src must include data:');
  assert.ok(connectSrc.includes('https:'), 'connect-src must include https: so external HTTPS plugins can be fetched');
  assert.ok(!connectSrc.includes('http:'), 'connect-src must not allow insecure http:');
  assert.ok(!connectSrc.includes('*'), 'connect-src must not use wildcard *');
  assert.ok(!scriptSrc.includes('https:'), 'script-src must remain strict without https:');
});

test('index.html and js/ux.js contain zero Google Fonts references', () => {
  for (const [label, content] of [['index.html', indexHtml], ['js/ux.js', uxJs]]) {
    assert.ok(!/fonts\.googleapis\.com/i.test(content), `${label} must not reference fonts.googleapis.com`);
    assert.ok(!/fonts\.gstatic\.com/i.test(content), `${label} must not reference fonts.gstatic.com`);
    assert.ok(!/hex-optional-fonts/i.test(content), `${label} must not reference hex-optional-fonts`);
  }
  assert.ok(
    /remoteFontRequests\.length === 0/.test(browserTestMjs),
    'tests/ui/browser.mjs must assert zero remote Google Fonts requests on startup',
  );
});

test('index.html includes #integrity-banner and css/app.css defines loading lock, banner, and save error styles', () => {
  assert.match(
    indexHtml,
    /<div\s+class="integrity-banner"\s+id="integrity-banner"\s+role="alert"\s+hidden><\/div>/,
    'index.html must include hidden #integrity-banner with role="alert"',
  );

  assert.match(appCss, /body\.is-file-loading\s+\.loading[\s\S]*?position:\s*fixed;/);
  assert.match(appCss, /body\.is-file-loading\s+\.loading[\s\S]*?inset:\s*0;/);
  assert.match(appCss, /body\.is-file-loading\s+\.loading[\s\S]*?z-index:\s*2000;/);
  assert.match(appCss, /body\.is-file-loading\s+\.loading[\s\S]*?pointer-events:\s*all;/);
  assert.match(appCss, /body\.is-file-loading\s+#overlays\s*\{[^}]*pointer-events:\s*none;/);
  assert.match(appCss, /\.integrity-banner\s*\{/);
  assert.match(appCss, /\.integrity-banner\[hidden\]\s*\{[^}]*display:\s*none;/);
  assert.match(appCss, /\.status-save-error\s*\{/);

  // #loading must live outside .viewwrap (direct child of <body>, sibling of #overlays)
  // so .ui-screen-route > .viewwrap { display: none !important } never hides the loading lock.
  // The accessibility fix makes the workbench the main landmark.
  const viewwrapStart = indexHtml.indexOf('<main class="viewwrap">');
  const viewwrapEnd = indexHtml.indexOf('</main>', viewwrapStart + 1);
  const overlaysIdx = indexHtml.indexOf('<div id="overlays"></div>');
  const loadingIdx = indexHtml.indexOf('<div class="loading" id="loading" hidden>');
  assert.ok(viewwrapStart >= 0 && viewwrapEnd > viewwrapStart && overlaysIdx > viewwrapEnd,
    'index.html must close the .viewwrap main landmark before #overlays');
  assert.ok(loadingIdx > overlaysIdx, '#loading must be placed outside .viewwrap as a sibling of #overlays under <body>');
});

test('scripts/build-userscript.mjs emits bundled CSS asset and links it in dist/index.html <head>', () => {
  const buildSrc = fs.readFileSync(new URL('../scripts/build-userscript.mjs', import.meta.url), 'utf8');
  assert.match(buildSrc, /const cssName = `style\.\$\{sha256\(css\)\.slice\(0, 12\)\}\.css`;/);
  assert.match(buildSrc, /writeFile\(resolve\(dist, 'assets', cssName\), css\);/);
  assert.match(buildSrc, /standaloneIndex\(htmlSource, `\/assets\/\$\{loaderName\}`, `\/assets\/\$\{cssName\}`\)/);
  assert.match(buildSrc, /<link rel="stylesheet" href="\$\{cssPath\}">/);
});

async function assertBundledFrameMatches(bytes, html) {
  const { buildFrameSrcdoc: buildReleaseFrame } = await import('data:text/javascript;base64,' + bytes.toString('base64'));
  const csp = extractCspDirectives(html).get('script-src');
  for (const [nonce, origin] of [['', ''], ['', 'https://example.test'], ['dGVzdG5vbmNl', 'https://example.test']]) {
    const released = buildReleaseFrame(nonce, origin);
    // Includes workerProgram and its referenced declarations inside srcdoc.
    assert.equal(released, buildFrameSrcdoc(nonce, origin));
    const [, script] = released.match(/<script\b[^>]*>([\s\S]*?)<\/script>/);
    const digest = crypto.createHash('sha256').update(script, 'utf8').digest('base64');
    assert.ok(csp.includes(`'sha256-${digest}'`), 'the committed strict CSP permits these exact bytes');
  }
}

test('minified release runtime preserves the CSP-pinned iframe and worker bootstrap bytes', async () => {
  const { bundle } = await import('../scripts/build-userscript.mjs');
  const bytes = await bundle('js/sandbox.js', {
    graph: 'standard', format: 'esm', rewriteImportMeta: true, stripInlineHexEngineWasm: true,
  });
  await assertBundledFrameMatches(bytes, indexHtml);
});

test('both web build modes preserve the CSP-pinned iframe and worker bootstrap bytes', async () => {
  const { buildWebBundle } = await import('../scripts/build-web.mjs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmp = fs.mkdtempSync(join(tmpdir(), 'hex-script-web-csp-'));
  try {
    const crlfRoot = join(tmp, 'crlf');
    fs.mkdirSync(join(crlfRoot, 'js'), { recursive: true });
    fs.writeFileSync(join(crlfRoot, 'index.html'), indexHtml);
    // REG-WEB-CSS-PUBLISH: the copied index advertises a local stylesheet.
    // Keep this CRLF-only fixture complete under the real build contract; the
    // missing stylesheet rejection is tested separately in static-product-reliability.
    fs.cpSync(new URL('../css/', import.meta.url), join(crlfRoot, 'css'), { recursive: true });
    const sandbox = fs.readFileSync(new URL('../js/sandbox.js', import.meta.url), 'utf8');
    fs.writeFileSync(join(crlfRoot, 'js/sandbox.js'), sandbox.replace(/\r?\n/g, '\r\n'));
    for (const minify of [false, true]) {
      const options = { entryPoints: ['js/sandbox.js'], minify };
      const { outDir, indexPath, manifest } = await buildWebBundle({
        ...options, outDir: join(tmp, String(minify)),
      });
      const expected = fs.readFileSync(join(outDir, 'sandbox.js'));
      await assertBundledFrameMatches(expected, fs.readFileSync(indexPath, 'utf8'));

      const fromCrlf = await buildWebBundle({ ...options, rootDir: crlfRoot, outDir: join(tmp, `crlf-${minify}`) });
      assert.deepEqual(fromCrlf.manifest, manifest);
      assert.deepEqual(fs.readFileSync(join(fromCrlf.outDir, 'sandbox.js')), expected);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
