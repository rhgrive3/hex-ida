/* REG-CODE-REGION-STUBS: defendguin has 55 functions and 78 imports. __stubs held
 * the most named entries, so it was "the code" of the program, and the analysis
 * dropped the label "score" next to a field that __text changes. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';

const region = (id, section, vmAddr, size) => ({ id, section, vmAddr, size, fileOffset:vmAddr, exec:true });
function codeRegion(regions, counts) {
  return Object.assign(Object.create(App.prototype), {
    store:{ get:key => key === 'regions' ? regions : null },
    symbols:{ funcs:[1], functionCountIn:r => counts[r.id] ?? 0 },
  }).codeRegion()?.id;
}

test('REG-CODE-REGION-STUBS: jump pads are not the code of a program, however many it has', () => {
  const text = region('text', '__text', 0xcc0n, 0xa1d0n), stubs = region('stubs', '__stubs', 0xae90n, 0x3a8n), objc = region('objc', '__objc_stubs', 0xb240n, 0x2e0n);
  assert.equal(codeRegion([text, stubs, objc], { text:55, stubs:78, objc:23 }), 'text');
  for (const name of ['.plt', '.plt.got', '.iplt', '__auth_stubs', '__stub_helper']) {
    assert.equal(codeRegion([region('text', '.text', 0x1000n, 0x4000n), region('pad', name, 0x8000n, 0x400n)], { text:9, pad:80 }), 'text', name);
  }
  // Another section with code still wins by its functions, and a file of stubs keeps them.
  assert.equal(codeRegion([text, region('game', '__game', 0x20000n, 0x100n)], { text:5, game:40 }), 'game');
  assert.equal(codeRegion([stubs, objc], { stubs:78, objc:23 }), 'stubs');
});
