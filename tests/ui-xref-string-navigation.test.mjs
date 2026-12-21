import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openAddressInPseudocode, openDataOrXrefTarget } from '../js/ui/product-base.js';

function makeApp({ refs = [], fnAt = null, exec = true } = {}) {
  const calls = { navigated: [], goToString: [] };
  const router = {
    navigate(path) {
      calls.navigated.push(path);
      return true;
    },
  };
  const app = {
    store: {
      get(key) {
        if (key === 'regions') {
          return [
            { id: 'text', vmAddr: 0x1000n, size: 0x1000n, exec: true },
            { id: 'cstring', vmAddr: 0x4000n, size: 0x1000n, exec: false },
          ];
        }
        if (key === 'fileInfo') return { name: 'sample.bin' };
        return null;
      },
    },
    symbols: {
      functionAt(addr) {
        if (fnAt) return fnAt(BigInt(addr));
        const a = BigInt(addr);
        if (exec && a >= 0x1000n && a < 0x1200n) return { start: 0x1000n, end: 0x1200n };
        return null;
      },
      functionStartAt(addr) {
        const fn = this.functionAt(addr);
        return fn ? fn.start : null;
      },
      nameAt() { return 'target_fn'; },
    },
    analysisQueries: {
      async snapshot() { return { id: 'snap-1' }; },
      async xrefs(_snap, _target, _page) {
        return {
          value: refs,
          page: { offset: 0, limit: 2, returned: refs.length, total: refs.length, next: null },
          completeness: 'complete',
        };
      },
    },
    goToStringAddress(region, addr) {
      calls.goToString.push({ region, addr });
    },
  };
  return { app, router, calls };
}

test('openAddressInPseudocode opens containing function pseudocode at interior site address', () => {
  const { app, router, calls } = makeApp();
  const ok = openAddressInPseudocode(app, router, 0x1048n);
  assert.equal(ok, true);
  assert.deepEqual(calls.navigated, [`/function/${0x1000n.toString()}/pseudocode?addr=${0x1048n.toString()}`]);
});

test('openAddressInPseudocode omits ?addr query when already at function start', () => {
  const { app, router, calls } = makeApp();
  const ok = openAddressInPseudocode(app, router, 0x1000n);
  assert.equal(ok, true);
  assert.deepEqual(calls.navigated, [`/function/${0x1000n.toString()}/pseudocode`]);
});

test('openAddressInPseudocode falls back to /code/<addr> for non-executable data addresses', () => {
  const { app, router, calls } = makeApp();
  const ok = openAddressInPseudocode(app, router, 0x4010n);
  assert.equal(ok, true);
  assert.deepEqual(calls.navigated, [`/code/${0x4010n.toString()}`]);
});

test('openDataOrXrefTarget jumps directly to referencing function pseudocode when exactly 1 xref exists', async () => {
  const { app, router, calls } = makeApp({
    refs: [{ kind: 'reference', site: 0x1064n, target: 0x4010n, caller: 0x1000n }],
  });
  const ok = await openDataOrXrefTarget(app, router, 0x4010n, { label: '"hello"' });
  assert.equal(ok, true);
  assert.deepEqual(calls.navigated, [`/function/${0x1000n.toString()}/pseudocode?addr=${0x1064n.toString()}`]);
  assert.equal(calls.goToString.length, 0);
});

test('openDataOrXrefTarget falls back to data address when 0 xrefs exist', async () => {
  const { app, router, calls } = makeApp({ refs: [] });
  const region = { id: 'cstring', vmAddr: 0x4000n, size: 0x1000n, exec: false };
  const ok = await openDataOrXrefTarget(app, router, 0x4010n, { region, label: '"orphan"' });
  assert.equal(ok, true);
  assert.equal(calls.goToString.length, 1);
  assert.deepEqual(calls.navigated, [`/code/${0x4010n.toString()}`]);
});

test('Explorer strings/data/external, address bar, pseudocode toolbars, function menus, and showXrefs are completely wired', () => {
  const productBase = fs.readFileSync('js/ui/product-base.js', 'utf8');
  const productHardened = fs.readFileSync('js/ui/product-hardened.js', 'utf8');
  const navigation = fs.readFileSync('js/ui/panels/navigation.js', 'utf8');

  // Product hardened strings row clicks through openDataOrXrefTarget
  assert.match(productHardened, /openDataOrXrefTarget\(app,\s*router,\s*bigAddr/);
  // A function's Xrefs live on its 呼び出し tab (callers first); the overview's
  // tab bar reaches it through the shared tab paths.
  assert.match(productHardened, /tabs\(FUNCTION_TABS, 'overview', \(next\) => router\.navigate\(functionTabPath\(address, next\)(?:, \{ replace: next !== 'assembly' \})?\)/);

  // Product base Explorer external/strings/data all wire through openDataOrXrefTarget
  assert.match(productBase, /scope === 'external'[\s\S]*?makeAddrRowAction\(item\.addr,\s*item\.name\)[\s\S]*?openDataOrXrefTarget\(app,\s*router,\s*item\.addr/);
  assert.match(productBase, /scope === 'strings'[\s\S]*?openDataOrXrefTarget\(app,\s*router,\s*item\.addr/);
  assert.match(productBase, /scope === 'data'[\s\S]*?openDataOrXrefTarget\(app,\s*router,\s*item\.addr/);

  // Address bar exposes visible addr-xrefs button and cleans it up on destroy
  assert.match(productBase, /cls:\s*'addr-xrefs'/);
  assert.match(productBase, /addrXrefs\.hidden = curAddr == null;/);
  assert.match(productBase, /addrXrefs\.remove\(\);/);

  // Pseudocode toolbars expose Xrefs, which open the function's 呼び出し tab
  assert.match(productBase, /extraToolbarActions = \[copyBtn,\s*findBtn,\s*xrefsBtn\]/);
  assert.match(productBase, /const functionXrefsButton = \(\) => \{[\s\S]{0,200}functionTabPath\(addr, 'calls'\)/);

  // goToAddressAndShowCode honors preferPseudocode
  assert.match(productBase, /if \(options\?\.preferPseudocode\)/);

  // showXrefs jumps with preferPseudocode:true, uses row.caller fallback, and exposes openTargetBtn
  assert.match(navigation, /preferPseudocode:true,\s*functionStart:callerStart/);
  assert.match(navigation, /row\?\.caller != null/);
  assert.match(navigation, /openTargetBtn/);
});
