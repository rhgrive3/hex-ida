/*
 * REG-UI-DESIGN: contracts of the visual layer that do not need a browser —
 * stylesheet order, browser chrome colour, readable contrast, graph titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import * as routing from '../../js/graph-routing.js';

const read = (p) => fs.readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

function palettes() {
  const css = read('css/tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const parse = (block) => Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), vars: parse(m[2]) })).filter((b) => b.vars['--ui-bg']);
  const light = blocks[0].vars;
  return { light, darks: blocks.slice(1).filter((b) => luminance(b.vars['--ui-bg']) < 0.2).map((b) => ({ ...light, ...b.vars })) };
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('REG-UI-DESIGN-STACK: the visual layer loads after components and before the phone rules', () => {
  const css = read('css/ux.css');
  const at = (name) => css.indexOf(`./${name}`);
  assert.ok(at('theme.css') > at('components.css') && at('theme.css') > at('ai/message.css'));
  assert.ok(at('theme.css') < at('mobile.css'));
});

test('REG-UI-DESIGN-CHROME: the browser bar has the colour of the frame below it', () => {
  const html = read('index.html');
  // The file row right under it is the same ink in both themes.
  const ink = read('css/tokens.css').match(/--hex-ink:\s*(#[0-9a-f]{6})/i)?.[1].toLowerCase();
  assert.match(read('css/theme.css'), /\.titlebar \{ background: var\(--hex-ink\);/);
  const meta = [...html.matchAll(/<meta name="theme-color"[^>]*>/g)].map((m) => m[0]);
  const color = (scheme) => meta.find((m) => m.includes(scheme))?.match(/content="(#[0-9a-f]{6})"/i)?.[1].toLowerCase();
  assert.ok(ink);
  assert.equal(color('light'), ink);
  assert.equal(color('dark'), ink);
});

test('REG-UI-DESIGN-CONTRAST: body and secondary text stay readable on every surface (WCAG AA)', () => {
  const { light, darks } = palettes();
  for (const [name, p] of [['light', light], ...darks.map((d, i) => [`dark${i}`, d])]) {
    for (const ink of ['--ui-text', '--ui-text-muted']) {
      for (const surface of ['--ui-bg', '--ui-surface', '--ui-surface-2']) {
        assert.ok(p[ink] && p[surface], `${name} defines ${ink} and ${surface}`);
        const ratio = contrast(p[ink], p[surface]);
        assert.ok(ratio >= 4.5, `${name} ${ink} on ${surface}: ${ratio.toFixed(2)}`);
      }
    }
  }
});

test('REG-UI-DESIGN-CONTRAST: text on the ink frame stays readable (WCAG AA)', () => {
  const css = read('css/tokens.css');
  const token = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
  for (const ink of ['hex-ink-text', 'hex-ink-muted', 'hex-signal']) {
    for (const surface of ['hex-ink', 'hex-ink-2', 'hex-ink-3']) {
      const ratio = contrast(token(ink), token(surface));
      assert.ok(ratio >= 4.5, `${ink} on ${surface}: ${ratio.toFixed(2)}`);
    }
  }
});

test('REG-UI-DESIGN-CONTRAST: a solid control is readable in both themes and on ink', () => {
  const css = read('css/tokens.css');
  const pairs = [...css.matchAll(/--hex-solid:\s*(#[0-9a-f]{6});\s*--hex-solid-text:\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]);
  assert.equal(pairs.length, 3, 'light, dark by preference, dark by choice');
  assert.deepEqual(pairs[1], pairs[2]);
  const token = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
  for (const [fill, ink] of [...pairs, [token('hex-signal'), token('hex-ink')]]) assert.ok(contrast(ink, fill) >= 4.5, `${ink} on ${fill}`);
});

test('REG-UI-DESIGN-GRAPH-TITLE: Japanese graph titles are measured at their real width', () => {
  // 「ループの先頭」 is drawn two columns per character; counting it as one per
  // character cut the title off at the edge of its block.
  assert.equal(routing.textUnits?.('ループの先頭'), 12);
  assert.equal(routing.textUnits?.('0x100000458'), 11);
});
