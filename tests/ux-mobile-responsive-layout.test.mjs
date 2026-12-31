import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const appCss = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
const mobileCss = fs.readFileSync(new URL('../css/mobile.css', import.meta.url), 'utf8');
const aiPanelCss = fs.readFileSync(new URL('../css/ai/panel.css', import.meta.url), 'utf8');
const aiLauncherCss = fs.readFileSync(new URL('../css/ai/launcher.css', import.meta.url), 'utf8');

test('A1-b [1]: landscape phone short-height nav rail prevents overlap and reserves .addrbar margin-right', () => {
  assert.match(mobileCss, /\.product-ui-ready\s+\.ui-code-route\s+\.addrbar\s*\{\s*margin-right:\s*calc\(66px\s*\+\s*var\(--ui-safe-right\)\);\s*\}/);
  assert.match(mobileCss, /@media\s*\(max-width:\s*899px\)\s*and\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*320px\)/);
  assert.match(mobileCss, /\.product-ui-ready\s+\.ui-nav-item\s*\{[^}]*min-height:\s*0;/);
});

test('A1-b [2]: .addrbar scrolls horizontally and .addr-fn keeps readable minimum width', () => {
  assert.match(appCss, /\.addrbar\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*overflow-x:\s*auto;/);
  assert.match(appCss, /\.addrbar\s+\.addr-fn\s*\{[^}]*min-width:\s*6ch;/);
  assert.match(mobileCss, /\.product-ui-ready\s+\.ui-code-route\s+\.addrbar\s+\.addr-fn\s*\{[^}]*min-width:\s*8ch;/);
});

test('A1-b [3]: --hex-w accommodates 5+ byte x86_64 instructions and .c-hex clips safely', () => {
  const hexW = appCss.match(/--hex-w:\s*(\d+)ch;/);
  assert.ok(hexW && Number(hexW[1]) >= 16, `--hex-w must be >= 16ch (got ${hexW?.[0]})`);
  assert.match(appCss, /\.rows\s*>\s*\.row\s+\.c-hex\s*\{[^}]*overflow:\s*hidden;\s*text-overflow:\s*ellipsis;/);
});

test('A1-b [4]: coarse pointer and mobile touch targets meet 44px (--ui-touch) without specificity loss', () => {
  assert.match(mobileCss, /\.product-ui-ready\s+\.addrbar\s+\.addr-search,/);
  assert.match(mobileCss, /\.segmented\s+\.seg,/);
  assert.match(mobileCss, /#btn-explain,/);
  assert.match(mobileCss, /\.integrity-banner-close,/);
  assert.match(mobileCss, /\.graph-tools\s+\.tb-btn,/);
  assert.match(mobileCss, /\.sheet-done,/);
  assert.match(aiPanelCss, /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.ai-panel\s+\.ai-seg[\s\S]*?min-height:\s*var\(--ui-touch,\s*44px\);/);
  assert.match(aiPanelCss, /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.ai-panel\s+\.ai-icon-button[\s\S]*?min-width:\s*var\(--ui-touch,\s*44px\);/);
});

test('A1-b [5]: floating .ai-launcher clears statusbar and reduces right-edge overlap', () => {
  assert.match(aiLauncherCss, /--ai-launcher-offset,\s*30px/);
  assert.match(aiLauncherCss, /width:\s*44px;\s*\n\s*height:\s*44px;/);
  assert.match(aiLauncherCss, /--ai-launcher-offset:\s*28px;/);
});

test('A1-b [6]: short-height landscape (max-height: 320px) collapses secondary bars to preserve #viewport height', () => {
  assert.match(mobileCss, /@media\s*\(max-width:\s*899px\)\s*and\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*320px\)[\s\S]*?\.product-ui-ready\s+\.titlebar,\s*\s*\.product-ui-ready\s+\.ui-code-route\s+\.colhead,\s*\.product-ui-ready\s+\.ui-code-route\s+\.statusbar\s*\{\s*display:\s*none;/);
  // REG-PHONE-HEX-SWITCH: hiding the toolbar here left no way to the bytes. It
  // stands in the title row now and takes no height of the listing: measured in
  // tests/ui/phone-mode-switch.browser.mjs.
  assert.doesNotMatch(mobileCss, /\.ui-code-route\s*>\s*\.toolbar\s*\{\s*display:\s*none/);
  const codeCss = fs.readFileSync(new URL('../css/screens/code.css', import.meta.url), 'utf8');
  assert.match(codeCss, /\.product-ui-ready \.app\.ui-code-route > \.toolbar\.toolbar \{ grid-row: 1; align-self: start;/);
});
