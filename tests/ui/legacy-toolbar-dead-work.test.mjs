// ux.js removes the legacy toolbar and #nav-history once the product UI boots.
// app.js must then stop rebuilding breadcrumbs (with ownerOf lookups) into the
// detached #nav-history on every navigation visit, and product-base must not
// listen for clicks on CTA ids that no longer exist.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { App } from '../../js/app.js';

test('renderNavigation does not rebuild crumbs into a detached #nav-history', () => {
  const host = {
    dom: {
      navBack: { disabled: 'untouched' },
      navForward: { disabled: 'untouched' },
      navHistory: { isConnected: false },
      navCrumbs: { replaceChildren() { throw new Error('detached crumbs must not be rebuilt'); } },
    },
    ownerOf() { throw new Error('ownerOf must not run for detached crumbs'); },
  };
  App.prototype.renderNavigation.call(host, { canBack: true, canForward: false, current: { addr: 0x1000n } });
  assert.equal(host.dom.navBack.disabled, 'untouched');
});

test('product-base has no document click listener for the non-existent #empty-sample / #empty-open', () => {
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /closest\?\.\('#empty-sample, #empty-open'\)/);
});
