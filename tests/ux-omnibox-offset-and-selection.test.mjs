import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyOmnibox, intentLabel } from '../js/ai/interaction/omnibox.js';
import { buildOmniboxCandidatesSync, dispatchOmniboxItem } from '../js/ui/omnibox-dispatch.js';

test('omnibox classifies file offsets (fo:/file:) and invalid hex/offset inputs', () => {
  assert.equal(classifyOmnibox('fo:0x440').kind, 'file-offset');
  assert.equal(classifyOmnibox('fo:0x440').value, '0x440');
  assert.equal(classifyOmnibox('file:0x100').kind, 'file-offset');
  assert.equal(classifyOmnibox('fo:128').kind, 'file-offset');

  assert.equal(classifyOmnibox('0xZZZZ').kind, 'invalid-address');
  assert.equal(classifyOmnibox('fo:0xZZZZ').kind, 'invalid-address');
  assert.equal(classifyOmnibox('fo:').kind, 'invalid-address');

  assert.ok(intentLabel('file-offset', true));
  assert.ok(intentLabel('invalid-address', false));
});

test('omnibox-dispatch resolves fo:0x440 via image.offsetToAddress and region fallback, and notifies on invalid/out-of-range/unmapped', () => {
  const navigated = [];
  const toasts = [];
  const jumped = [];
  const router = { navigate: (p) => navigated.push(p) };
  const app = {
    store: {
      get: (k) => {
        if (k === 'fileInfo') return { size: 0x2000 };
        if (k === 'regions') return [{ id: 'text', fileOffset: 0x400n, vmAddr: 0x100000400n, size: 0x400n }];
        return null;
      },
    },
    image: {
      offsetToAddress: (off) => (off >= 0x400n && off < 0x800n ? 0x100000000n + off : null),
    },
    goToAddress: (addr) => { jumped.push(addr); return true; },
  };
  const ctx = { app, router, ja: () => false, toast: (m) => toasts.push(m) };

  // 1. Valid mapped file offset fo:0x440 -> VA 0x100000440
  const foRes = buildOmniboxCandidatesSync(app, 'fo:0x440', { ja: () => false });
  assert.equal(foRes.syncHandled, true);
  assert.equal(foRes.items[0].kind, 'file-offset');
  assert.equal(foRes.items[0].addr, 0x100000440n);
  dispatchOmniboxItem(foRes.items[0], ctx);
  assert.equal(jumped.at(-1), 0x100000440n);
  assert.equal(navigated.at(-1), '/code/4294968384');

  // 2. Fallback via regions when image.offsetToAddress is absent
  const appNoImage = { ...app, image: null };
  const foFallback = buildOmniboxCandidatesSync(appNoImage, 'file:0x450', { ja: () => false });
  assert.equal(foFallback.items[0].kind, 'file-offset');
  assert.equal(foFallback.items[0].addr, 0x100000450n);

  // 3. Out-of-range file offset
  const oobRes = buildOmniboxCandidatesSync(app, 'fo:0x99999', { ja: () => false });
  assert.equal(oobRes.items[0].kind, 'address-error');
  dispatchOmniboxItem(oobRes.items[0], ctx);
  assert.match(toasts.at(-1), /out of range/i);

  // 4. Unmapped file offset
  const unmappedRes = buildOmniboxCandidatesSync(app, 'fo:0x10', { ja: () => false });
  assert.equal(unmappedRes.items[0].kind, 'address-error');
  dispatchOmniboxItem(unmappedRes.items[0], ctx);
  assert.match(toasts.at(-1), /No virtual address/i);

  // 5. Invalid hex input 0xZZZZ
  const badHexRes = buildOmniboxCandidatesSync(app, '0xZZZZ', { ja: () => false });
  assert.equal(badHexRes.syncHandled, true);
  assert.equal(badHexRes.items[0].kind, 'address-error');
  dispatchOmniboxItem(badHexRes.items[0], ctx);
  assert.match(toasts.at(-1), /Invalid address/i);
  assert.equal(navigated.length, 1, 'invalid input must not navigate to Explorer search');
});

test('viewer handles shiftKey in pointerup and click to extend multi-row selection', () => {
  const viewerSrc = fs.readFileSync('js/viewer.js', 'utf8');
  assert.match(viewerSrc, /const activate = \(row, shiftKey = false\) => \{\s*if \(shiftKey \|\| this\.rangeMode\) this\.extendTo\(row\);/);
  assert.match(viewerSrc, /if \(shift\) \{\s*lastShiftPointerUp = Date\.now\(\);\s*activate\(row, true\);/);
  assert.match(viewerSrc, /if \(e\.shiftKey\) \{\s*if \(Date\.now\(\) - lastShiftPointerUp >= 80\)/);
});


test('#9993: navigation refuses invalid saved/recent addresses without jumping', () => {
  const paths = [], opened = [];
  const ctx = { router:{navigate:p => paths.push(p)}, openAddressTarget:(_a,_r,addr) => opened.push(addr) };
  for (const addr of [-1n, -1, '-1', '0b100', '0o10', '+12', '', 2 ** 53, false]) {
    assert.equal(dispatchOmniboxItem({kind:'recent',addr},ctx),false);
    assert.equal(dispatchOmniboxItem({kind:'saved',addr},ctx),false);
  }
  assert.deepEqual(paths,[]);
  assert.deepEqual(opened,[]);
  for (const addr of [0n, '0X10', '9007199254740993', 42]) {
    assert.equal(dispatchOmniboxItem({kind:'recent',addr},ctx),true);
    assert.equal(dispatchOmniboxItem({kind:'saved',addr},ctx),true);
  }
  assert.deepEqual(paths,['/code/0','/code/16','/code/9007199254740993','/code/42']);
  assert.deepEqual(opened,[0n,16n,9007199254740993n,42n]);
});
