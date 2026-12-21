// A context menu opened by long-press on iPad must not be closed at once by
// the visual-viewport scroll/resize that can follow the press. ui.js
// armMenuDismiss() already closes menus on visual-viewport changes, with a 50 ms
// grace and ignoring events inside the menu; ux.js must not add a second,
// permanent visual-viewport listener that closes menus without that grace.
// Device rotation / window resize still closes menus at once (ux.js guard).
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const ux = fs.readFileSync(new URL('../../js/ux.js', import.meta.url), 'utf8');
const ui = fs.readFileSync(new URL('../../js/ui.js', import.meta.url), 'utf8');

test('ux.js does not close menus on every visual-viewport scroll/resize', () => {
  assert.doesNotMatch(ux, /visualViewport\.addEventListener\(\s*['"](?:scroll|resize)['"]/);
});

test('ux.js still closes menus on rotation and window resize', () => {
  const guard = ux.slice(ux.indexOf('function installTransientMenuViewportGuard'), ux.indexOf('installTransientMenuViewportGuard();'));
  assert.match(guard, /window\.addEventListener\('orientationchange', dismiss/);
  assert.match(guard, /window\.addEventListener\('resize', dismiss/);
});

test('ui.js armMenuDismiss covers visual-viewport changes with its grace period', () => {
  const arm = ui.slice(ui.indexOf('function armMenuDismiss'), ui.indexOf('export function menu('));
  assert.match(arm, /window\.visualViewport\.addEventListener\('scroll', move/);
  assert.match(arm, /window\.visualViewport\.addEventListener\('resize', move/);
  assert.match(arm, /Date\.now\(\) - created < 50/);
});
