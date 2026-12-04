import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const shellCss = fs.readFileSync(new URL('../css/shell.css', import.meta.url), 'utf8');
const componentsCss = fs.readFileSync(new URL('../css/components.css', import.meta.url), 'utf8');
const productBaseJs = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
const uxJs = fs.readFileSync(new URL('../js/ux.js', import.meta.url), 'utf8');

test('css/shell.css assigns route display responsibilities and prevents quickstart host from collapsing #viewport', () => {
  assert.match(
    shellCss,
    /\.product-ui-ready\s+\.app\s*\{[^}]*height:\s*var\(--ui-visual-height\);[^}]*min-height:\s*0;/,
    '.product-ui-ready .app must track --ui-visual-height with min-height: 0',
  );
  assert.match(
    shellCss,
    /\.product-ui-ready\s+\.ui-code-route\s*>\s*\.ui-route-host,\s*\.product-ui-ready\s+\.ui-code-route\s*>\s*\.ui-quickstart-host\s*\{\s*display:\s*none\s*!important;\s*\}/,
    'Code route must keep both .ui-route-host and .ui-quickstart-host out of layout',
  );
  assert.match(
    shellCss,
    /\.product-ui-ready\s+\.ui-code-route\s*>\s*\.viewwrap\s*\{\s*flex:\s*1\s+1\s+auto;\s*min-height:\s*0;\s*\}/,
    'Code route .viewwrap must flex-grow with min-height: 0',
  );
  assert.match(
    shellCss,
    /\.product-ui-ready\s+\.ui-code-route\s*>\s*\.viewwrap\s*>\s*\.viewport\s*\{\s*min-height:\s*0;\s*\}/,
    'Code route .viewport must preserve min-height: 0',
  );
});

test('css/components.css keeps .ui-quickstart-host shrinkable and hidden-safe', () => {
  assert.match(
    componentsCss,
    /\.product-ui-ready\s+\.ui-quickstart-host\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*min-height:\s*0;[^}]*overflow:\s*auto;/,
    '.ui-quickstart-host must be shrinkable and scrollable if ever mounted',
  );
  assert.ok(
    componentsCss.includes('.product-ui-ready .ui-quickstart-host[hidden] { display: none; }'),
    '.ui-quickstart-host[hidden] must remain display: none',
  );
});

test('css/shell.css and js/ux.js prevent pre-boot legacy toolbar flash and interaction race', () => {
  assert.match(
    shellCss,
    /html:not\(\.product-ui-ready\)\s+\.app\s*>\s*\.toolbar[\s\S]*?pointer-events:\s*none;\s*animation:\s*hex-boot-reveal\s+0s\s+linear\s+10s\s+forwards;/,
    'pre-boot legacy controls must disable pointer-events and use a 10s fallback delay',
  );
  assert.match(
    shellCss,
    /@keyframes\s+hex-boot-reveal\s*\{\s*to\s*\{\s*visibility:\s*visible;\s*pointer-events:\s*auto;\s*\}\s*\}/,
    'hex-boot-reveal fallback must restore pointer-events when revealed',
  );
  assert.match(
    shellCss,
    /\.app:has\(#empty:not\(\[hidden\]\)\)\s*>\s*\.toolbar,/,
    'empty state must hide legacy toolbar even before product-ui-ready',
  );

  const bootFnMatch = uxJs.match(/function boot\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(bootFnMatch, 'js/ux.js must define boot()');
  const retireIdx = bootFnMatch[0].indexOf('retireLegacyActionDom();');
  const installIdx = bootFnMatch[0].indexOf('installProductUI(');
  assert.ok(retireIdx >= 0 && retireIdx < installIdx, 'retireLegacyActionDom() must run before installProductUI()');
  assert.match(
    uxJs,
    /const scheduleBoot\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(window\.__app\)\s*\{\s*boot\(\);\s*\}\s*else\s*\{\s*requestAnimationFrame\(boot\);\s*\}\s*\};/,
    'js/ux.js must boot immediately when window.__app is already initialized',
  );
});

test('js/ui/product-base.js syncLandingCard keeps .ui-quickstart-host hidden and cleared', () => {
  const syncMatch = productBaseJs.match(/const syncLandingCard\s*=\s*\(\)\s*=>\s*\{[\s\S]*?\n\s*\};/);
  assert.ok(syncMatch, 'syncLandingCard must exist in product-base.js');
  assert.match(syncMatch[0], /landingHost\.hidden\s*=\s*true;/);
  assert.match(syncMatch[0], /clearLandingHost\(\);/);
  assert.doesNotMatch(syncMatch[0], /landingHost\.hidden\s*=\s*false/);
});
