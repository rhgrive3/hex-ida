import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm' };
let failures = 0;

function check(name, ok, detail = '') {
  const pass = !!ok;
  console.log(`${pass ? 'ok  ' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!pass) failures++;
}

async function loadPlaywright() {
  const unwrap = (m) => m?.chromium ? m : m?.default?.chromium ? m.default : null;
  try { const got = unwrap(await import('playwright')); if (got) return got; } catch { /* fall through */ }
  const cache = path.join(process.env.HOME || '', '.npm', '_npx');
  if (!fs.existsSync(cache)) return null;
  for (const dir of fs.readdirSync(cache)) {
    const candidate = path.join(cache, dir, 'node_modules', 'playwright', 'index.js');
    if (!fs.existsSync(candidate)) continue;
    try { const got = unwrap(await import(pathToFileURL(candidate).href)); if (got) return got; } catch { /* continue */ }
  }
  return null;
}

function serve() {
  const server = http.createServer((req, res) => {
    if (req.url === '/audit-a11y-components') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><link rel="stylesheet" href="/css/ux.css"></head><body><div id="overlays"></div></body></html>');
      return;
    }
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(ROOT, rel);
    if ((!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function audit(page, label) {
  const result = await page.evaluate(() => {
    const visible = (node) => {
      const style = getComputedStyle(node);
      const r = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const accessibleName = (node) => {
      const aria = (node.getAttribute('aria-label') || '').trim();
      if (aria) return aria;
      const refs = (node.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
      if (refs.length) {
        const value = refs.map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
        if (value) return value;
      }
      if (node.id) {
        const explicit = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
        if (explicit?.textContent.trim()) return explicit.textContent.trim();
      }
      const parentLabel = node.closest('label');
      if (parentLabel?.textContent.trim()) return parentLabel.textContent.trim();
      if (/^(BUTTON|A)$/.test(node.tagName) || node.getAttribute('role') === 'button' || node.getAttribute('role') === 'tab' || node.getAttribute('role') === 'menuitem') {
        const text = node.textContent.trim();
        if (text) return text;
      }
      /* Placeholder is accepted as a compatibility hint for legacy search fields;
         canonical global controls use aria-label. This still rejects blank controls. */
      return (node.getAttribute('title') || node.getAttribute('placeholder') || '').trim();
    };

    const ids = [...document.querySelectorAll('[id]')].map((n) => n.id).filter(Boolean);
    const duplicates = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

    const interactive = [...document.querySelectorAll('button, a[href], input, textarea, select, [role="button"], [role="tab"], [role="menuitem"]')]
      .filter(visible).filter((n) => !n.disabled && n.getAttribute('aria-hidden') !== 'true');
    const unnamed = interactive.filter((n) => !accessibleName(n)).map((n) => `${n.tagName.toLowerCase()}#${n.id}.${n.className}`);

    const refAttrs = ['aria-labelledby', 'aria-describedby', 'aria-controls'];
    const invalidRefs = [];
    for (const node of document.querySelectorAll('[aria-labelledby], [aria-describedby], [aria-controls]')) {
      for (const attr of refAttrs) {
        const value = node.getAttribute(attr);
        if (!value) continue;
        for (const id of value.trim().split(/\s+/)) if (id && !document.getElementById(id)) invalidRefs.push(`${attr}=${id}`);
      }
    }

    const hiddenFocusable = [...document.querySelectorAll('[aria-hidden="true"] button, [aria-hidden="true"] input, [aria-hidden="true"] textarea, [aria-hidden="true"] select, [aria-hidden="true"] a[href], [aria-hidden="true"] [tabindex]')]
      .filter((n) => !n.closest('[inert]') && visible(n) && n.tabIndex >= 0)
      .map((n) => `${n.tagName.toLowerCase()}#${n.id}.${n.className}`);

    const invalidAria = [...document.querySelectorAll('[role="tab"]')]
      .filter((n) => !['true', 'false'].includes(n.getAttribute('aria-selected') || ''))
      .map((n) => n.textContent.trim());
    const unlinkedTabs = [...document.querySelectorAll('.ui-tabs [role="tab"]')].filter((tab) => {
      const panel = document.getElementById(tab.getAttribute('aria-controls'));
      const group = tab.closest('[role="tablist"]');
      // A tab that opens another screen (data-route) controls no panel here.
      if (tab.dataset.route) return !group?.getAttribute('aria-label') || !tab.id || tab.hasAttribute('aria-controls');
      return !group?.getAttribute('aria-label') || !tab.id || panel?.getAttribute('role') !== 'tabpanel'
        || (tab.getAttribute('aria-selected') === 'true' && panel.getAttribute('aria-labelledby') !== tab.id);
    }).map((tab) => tab.textContent.trim());
    const invalidRadioGroups = [...document.querySelectorAll('[role="radiogroup"]')].filter((group) =>
      !group.getAttribute('aria-label') || group.querySelectorAll('[role="radio"][aria-checked="true"]').length !== 1
      || group.querySelectorAll('[role="radio"][tabindex="0"]').length !== 1).map((group) => group.getAttribute('aria-label'));

    return { duplicates, unnamed, invalidRefs, hiddenFocusable, invalidAria, unlinkedTabs, invalidRadioGroups };
  });
  check(`${label}: no duplicate IDs`, result.duplicates.length === 0, result.duplicates.join(', '));
  check(`${label}: visible interactive controls have names/labels`, result.unnamed.length === 0, result.unnamed.slice(0, 5).join(' | '));
  check(`${label}: ARIA references resolve`, result.invalidRefs.length === 0, result.invalidRefs.slice(0, 5).join(' | '));
  check(`${label}: no focusable controls inside non-inert aria-hidden regions`, result.hiddenFocusable.length === 0, result.hiddenFocusable.slice(0, 5).join(' | '));
  check(`${label}: tabs have valid aria-selected`, result.invalidAria.length === 0, result.invalidAria.join(', '));
  check(`${label}: canonical tabs name their panel and selected panel names its tab`, result.unlinkedTabs.length === 0, result.unlinkedTabs.join(', '));
  check(`${label}: settings radio groups are labelled with one selected, tabbable option`, result.invalidRadioGroups.length === 0, result.invalidRadioGroups.join(', '));
}

async function contrastAudit(page, theme) {
  const ratios = await page.evaluate((mode) => {
    document.documentElement.dataset.theme = mode;
    const root = getComputedStyle(document.documentElement);
    const parse = (value) => {
      const v = value.trim();
      if (v.startsWith('#')) {
        const hex = v.slice(1);
        const x = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex.slice(0, 6);
        return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16));
      }
      const m = v.match(/[\d.]+/g);
      return m ? m.slice(0, 3).map(Number) : null;
    };
    const lum = (rgb) => {
      const linear = rgb.map((c) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const ratio = (a, b) => {
      const l1 = lum(parse(a)), l2 = lum(parse(b));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const get = (name) => root.getPropertyValue(name);
    return {
      text: ratio(get('--ui-text'), get('--ui-bg')),
      muted: ratio(get('--ui-text-muted'), get('--ui-surface')),
      confirmed: ratio(get('--ui-confirmed'), get('--ui-surface')),
      contradicted: ratio(get('--ui-contradicted'), get('--ui-surface')),
    };
  }, theme);
  check(`${theme}: canonical text contrast >= 4.5`, Object.values(ratios).every((v) => Number.isFinite(v) && v >= 4.5), JSON.stringify(ratios));
}

async function focusTrapAudit(page) {
  await page.evaluate(async () => {
    const { Sheet } = await import('/js/ui.js');
    const sheet = new Sheet('Focus audit');
    sheet.root.style.transform = 'none'; // Fixed descendants use the viewport as their containing block.
    const a = document.createElement('button'); a.type = 'button'; a.textContent = 'First body action';
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Last fixed body action';
    b.style.position = 'fixed';
    sheet.body.append(a, b);
    const focusable = [...sheet.root.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex="0"]')]
      .filter((node) => node.offsetParent !== null);
    window.__a11ySheet = sheet;
    window.__a11yFirst = focusable[0];
    window.__a11yLast = b;
  });
  /*
   * A new Sheet moves focus itself on the next frame. Take focus after that
   * has happened, or the audit measures the sheet's own focus call instead of
   * the wrap it means to test.
   */
  await page.waitForFunction(() => document.activeElement === window.__a11ySheet.root);
  await page.evaluate(() => window.__a11yFirst?.focus());
  await page.keyboard.press('Shift+Tab');
  check('Sheet focus trap wraps backward', await page.evaluate(() => document.activeElement === window.__a11yLast));
  await page.keyboard.press('Tab');
  check('Sheet focus trap wraps forward', await page.evaluate(() => document.activeElement === window.__a11yFirst));
  await page.evaluate(() => {
    window.__a11ySheet?.destroyChain();
    delete window.__a11ySheet; delete window.__a11yFirst; delete window.__a11yLast;
  });
}

async function auditCodeComponents(page, origin) {
  await page.goto(origin + '/audit-a11y-components');
  const checks = await page.evaluate(async () => {
    const { VirtualList } = await import('/js/ui/primitives.js');
    const { createAssemblyPane } = await import('/js/ui/assembly-pane.js');
    const createList = () => new VirtualList({
      items: [1, 2], renderRow(item) { const row = document.createElement('p'); row.textContent = String(item); return row; },
    });
    const [first, second] = [createList(), createList()];
    document.body.append(first.root, second.root);
    const ids = [...document.querySelectorAll('.ui-virtual-row')].map(node => node.id);
    const unique = ids.length === 4 && new Set(ids).size === ids.length;
    for (const list of [first, second]) { list.dispose(); list.root.remove(); }

    const servedIndex = await (await fetch('/index.html')).text();
    const mainLandmark = !!new DOMParser().parseFromString(servedIndex, 'text/html').querySelector('main.viewwrap');
    const viewport = document.createElement('div');
    viewport.className = 'viewport';
    viewport.tabIndex = 0;
    document.body.append(viewport);
    viewport.focus();
    const focusRing = getComputedStyle(viewport).outlineStyle !== 'none';
    viewport.remove();

    const pane = createAssemblyPane({
      text: (_ja, en) => en,
      load: async () => [
        { address: 0x1000n, mnemonic: 'b', operands: '0x1004', branchTarget: 0x1004n },
        { address: 0x1004n, mnemonic: 'ret' },
      ],
      commentAt: addr => addr === 0x1000n ? 'long note '.repeat(100) : '',
      nameAt: () => null, onSelect() {}, onOpenCode() {}, onOpenTarget() {}, onClose() {},
    });
    pane.root.style.display = 'block';
    pane.root.style.width = '300px';
    document.body.append(pane.root);
    window.__auditAssembly = pane;
    return { unique, mainLandmark, focusRing };
  });
  check('Virtual list row IDs are unique across two simultaneous lists', checks.unique);
  check('Legacy viewport belongs to the main landmark', checks.mainLandmark);
  check('Legacy viewport shows a keyboard focus ring', checks.focusRing);
  await page.locator('.ui-asm-row').first().waitFor();
  const assembly = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.ui-asm-row')];
    let markHandled = true;
    try { window.__auditAssembly.mark(['invalid-address', '0x1000']); } catch { markHandled = false; }
    const jump = rows[0].querySelector('button.asm-target');
    jump.focus();
    jump.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    return {
      focusMoved: document.activeElement === rows[1],
      separateRole: jump.tagName === 'BUTTON' && !jump.parentElement.closest('[role="button"]'),
      parsed: markHandled && rows[0].classList.contains('selected'),
      fullNote: document.querySelector('.ui-asm-comment')?.textContent === 'long note '.repeat(100),
    };
  });
  check('Assembly nested jump preserves separate native button semantics', assembly.separateRole);
  check('Assembly Down from jump moves focus to next instruction', assembly.focusMoved);
  check('Assembly accepts hexadecimal marking and skips malformed addresses', assembly.parsed);
  check('Selected assembly comment remains readable in full', assembly.fullNote);

  await page.evaluate(async () => {
    const { createFunctionSidebar } = await import('/js/ui/function-sidebar.js');
    document.documentElement.classList.add('product-ui-ready');
    const sidebar = createFunctionSidebar({
      app: { prefs: {} }, text: (_ja, en) => en, labelOf: (item) => item.name,
      currentFunction: () => null, open() {}, isBusy: () => false,
      mount(root) { root.style.cssText = 'position:fixed;display:flex;flex-direction:column;width:240px;height:250px'; document.body.append(root); },
      query: async () => Array.from({ length: 140 }, (_, i) => ({ addr: BigInt(0x1000 + i * 4), name: 'function-' + i })),
    });
    window.__auditSidebar = sidebar;
    sidebar.setVisible(true);
  });
  await page.locator('.ui-function-list-row').first().waitFor();
  // G-04: both production callers use index 0 in the same document.
  const realCallersUnique = await page.evaluate(() => {
    const zeroRow = '[data-virtual-index="0"]';
    const assemblyZero = window.__auditAssembly.root.querySelector(zeroRow);
    const sidebarZero = window.__auditSidebar.root.querySelector(zeroRow);
    return !!assemblyZero?.id && !!sidebarZero?.id && assemblyZero.id !== sidebarZero.id
      && document.getElementById(assemblyZero.id) === assemblyZero
      && document.getElementById(sidebarZero.id) === sidebarZero;
  });
  check('Assembly and Functions can both own VirtualList index zero', realCallersUnique);
  await page.evaluate(() => { window.__auditAssembly.destroy(); window.__auditAssembly.root.remove(); delete window.__auditAssembly; });
  await page.evaluate(() => {
    const scroller = window.__auditSidebar.root.querySelector('.ui-virtual-list');
    scroller.style.height = '120px';
    scroller.scrollTop = 1500;
    scroller.dispatchEvent(new Event('scroll'));
  });
  await page.waitForFunction(() => document.querySelector('.ui-function-list-row')?.textContent !== 'function-0', null, { timeout: 5000 });
  const sidebarFocus = await page.evaluate(() => {
    const { root } = window.__auditSidebar;
    const input = root.querySelector('input');
    const scroller = root.querySelector('.ui-virtual-list');
    const viewport = scroller.getBoundingClientRect();
    const visible = [...root.querySelectorAll('.ui-function-list-row')]
      .find((row) => row.getBoundingClientRect().bottom > viewport.top);
    const hasOverscan = visible && visible !== root.querySelector('.ui-function-list-row');
    const top = scroller.scrollTop;
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const passed = hasOverscan && document.activeElement === visible && top === scroller.scrollTop;
    window.__auditSidebar.destroy();
    delete window.__auditSidebar;
    document.documentElement.classList.remove('product-ui-ready');
    return passed;
  });
  check('Function filter Down focuses its first visible row without scrolling to overscan', sidebarFocus);

  await page.evaluate(async () => {
    const { createManualRecoveryPopoverController, renderManualRecoveryPopover } = await import('/js/ui/manual-recovery-popover.js');
    const { createTypeEditPopoverController, renderTypeEditPopover } = await import('/js/ui/type-edit-popover.js');
    const opener = document.createElement('button');
    opener.id = 'audit-popover-opener';
    opener.textContent = 'Open audit dialog';
    document.body.append(opener);
    opener.focus();
    const recovery = createManualRecoveryPopoverController({ arch: 'arm64' });
    recovery.open('segment');
    const view = renderManualRecoveryPopover(recovery, { document, container: document.body });
    const activeAtOpen = view.element.contains(document.activeElement);
    const first = view.element.querySelector('[data-tab="segment"]');
    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const next = view.element.querySelector('[data-tab="chunk"]');
    const panel = document.getElementById(next.getAttribute('aria-controls'));
    const recoveryModal = view.element.getAttribute('aria-modal') === 'true';
    const recoveryTabs = view.element.querySelector('[role="tablist"]')?.contains(next)
      && next.getAttribute('role') === 'tab' && next.getAttribute('aria-selected') === 'true'
      && next.tabIndex === 0 && first.tabIndex === -1 && document.activeElement === next
      && panel?.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === next.id;
    view.element.querySelector('.hex-popover-close').click();
    const recoveryRestored = document.activeElement === opener;
    opener.focus();
    const type = createTypeEditPopoverController();
    type.openForTarget({ kind: 'local', va: '0x1000', name: 'value', varKey: 'a', currentType: 'int64_t' });
    const editor = renderTypeEditPopover(type, { document, container: document.body });
    const typeModal = editor.element.getAttribute('aria-modal') === 'true' && editor.element.contains(document.activeElement);
    editor.element.querySelector('.hex-popover-close').click();
    const typeRestored = document.activeElement === opener;
    opener.remove();
    window.__auditPopovers = { activeAtOpen, recoveryModal, recoveryTabs, recoveryRestored, typeModal, typeRestored };
  });
  const popovers = await page.evaluate(() => { const value = window.__auditPopovers; delete window.__auditPopovers; return value; });
  check('Manual recovery opens modally and moves focus inside', popovers.recoveryModal && popovers.activeAtOpen);
  check('Manual recovery arrow key changes the single selected tab and controls its panel', popovers.recoveryTabs);
  check('Manual recovery closing restores its opener', popovers.recoveryRestored);
  check('Type editor opens modally and returns focus to its opener', popovers.typeModal && popovers.typeRestored);
  await focusTrapAudit(page);
}

async function main() {
  const pw = await loadPlaywright();
  if (!pw) {
    const message = 'Playwright is not installed; accessibility regression was not executed.';
    if (process.env.CI) { console.error(message); return 1; }
    console.log(message); return 0;
  }
  const server = await serve();
  const baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = await pw.chromium.launch({
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...(process.env.HEX_A11Y_CHROMIUM ? { executablePath: process.env.HEX_A11Y_CHROMIUM } : {}),
  });
  try {
    if (!process.env.HEX_A11Y_COMPONENTS_ONLY) for (const [label, viewport] of [['phone', { width: 393, height: 852 }], ['desktop', { width: 1440, height: 900 }]]) {
      const context = await browser.newContext({ viewport, locale: 'ja-JP', hasTouch: label === 'phone', isMobile: label === 'phone' });
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: 'load', timeout: 60000 });
      await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 10000 });
      await audit(page, `${label}/start`);
      await page.locator('#btn-guide').click();
      await page.locator('#overlays .sheet:not(.parked) .guide').waitFor({ state: 'visible' });
      await audit(page, `${label}/guide`);
      await page.evaluate(async () => (await import('/js/ui.js')).closeAllSheets());
      await page.evaluate(() => window.__hexUi.router.navigate('/investigate'));
      await audit(page, `${label}/investigate`);
      await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
      await page.waitForTimeout(80);
      await audit(page, `${label}/explorer`);
      await page.evaluate(() => window.__hexUi.router.navigate('/settings'));
      await audit(page, `${label}/settings`);
      if (label === 'phone') {
        await contrastAudit(page, 'light');
        await contrastAudit(page, 'dark');
        await focusTrapAudit(page);
      }
      await context.close();
    }
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: 'en-US' });
    try { await auditCodeComponents(await context.newPage(), new URL(baseUrl).origin); }
    finally { await context.close(); }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  if (failures) return 1;
  console.log('Accessibility browser regression passed');
  return 0;
}

process.exitCode = await main();
