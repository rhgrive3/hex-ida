import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { searchWorkerNumbers } from '../../js/core/hex-engine-bridge.js';
import { scanWorkerNumbers } from '../../js/core/worker-number-search.js';
import { numberQuery, numberPattern } from '../../js/ui/numeric-pattern.js';

test('hex prefix case never changes the byte pattern', () => {
  assert.equal(numberPattern('0x1'), numberPattern('0X1'));
  assert.equal(numberPattern('-0x1'), numberPattern('-0X1'));
  assert.equal(numberPattern('-0x1'), 'ff ff ff ff');
});

test('established numeric forms keep working', () => {
  assert.equal(numberPattern('0x1'), '01 00 00 00');
  assert.equal(numberPattern('255'), 'ff 00 00 00');
  assert.equal(numberPattern('-1'), 'ff ff ff ff');
  assert.equal(numberPattern('0xFFFFFFFF'), 'ff ff ff ff');
  assert.equal(numberPattern('0x100000000'), '00 00 00 00 01 00 00 00');
  assert.equal(numberPattern('nope'), null);
  assert.equal(numberPattern(''), null);
  assert.equal(numberPattern('0x'), null);
});

test('both search panels share the single helper instead of drifting', async () => {
  for (const file of ['js/ui/panels/search.js', 'js/ui/panels/navigation.js']) {
    const src = await readFile(new URL(`../../${file}`, import.meta.url), 'utf8');
    assert.match(src, /from ['"]\.\.\/numeric-pattern\.js['"]/, `${file} must import the shared helper`);
    assert.doesNotMatch(src, /function numberPattern\(/, `${file} must not keep a local duplicate`);
  }
});

test('REG-NUMERIC-SEARCH: decimal points and exponents request IEEE-754 bytes', () => {
  assert.equal(numberPattern('250.0'), '00 00 7a 43');
  assert.equal(numberPattern('-1.5'), '00 00 c0 bf');
  assert.equal(numberPattern('2.5e2'), numberPattern('250.0'));
  assert.equal(numberPattern('-0.0'), '00 00 00 80');
  for (const invalid of ['1.5.0', 'NaN', 'Infinity', '1e9999', '1e-9999', '0xff.0']) {
    assert.equal(numberPattern(invalid), null, invalid);
  }
});

const scanOptions = (bytes, text) => ({
  number:numberQuery(text, 'arm64'), region:{size:BigInt(bytes.length), vmAddr:0x100000000n, exec:true},
  cap:1000, read:(off, n) => bytes.subarray(Number(off), Number(off)+n),
  cancelled:() => false, yieldTask:async () => {}, progress:() => {},
});

test('REG-NUMERIC-SEARCH: bounded block overlap, alignment, register identity and executable scope', async () => {
  const boundary = 256 * 1024;
  const bytes = new Uint8Array(boundary + 64);
  const moves = [0xe3,0xcf,0x92,0x52, 0x03,0x13,0xa0,0x72]; // MOVZ W3, #0x967f + MOVK W3, #0x98, lsl #16
  bytes.set(moves, 1);
  bytes.set(moves, 12); bytes[16] = 4; // W4
  bytes.set(moves, 24); bytes[31] = 0xf2; // X3
  bytes.set(moves, boundary - 4);
  bytes.set(moves, boundary + 8);
  new DataView(bytes.buffer).setUint32(boundary + 23, 9999999, true);
  const options = scanOptions(bytes, '9999999');
  const hits = await searchWorkerNumbers(options);
  assert.deepEqual(hits.results.map(hit => hit.byteOff), [boundary - 4, boundary + 8, boundary + 23]);
  assert.equal(hits.results[0].text, 'MOVZ + MOVK');
  assert.deepEqual(hits, await scanWorkerNumbers(() => null, options));
  for (const override of [
    {region:{...options.region, exec:false}},
    {number:numberQuery('9999999', 'x86_64')},
    {dataInCode:() => true},
  ]) {
    const result = await searchWorkerNumbers({...options, ...override});
    assert.deepEqual(result.results.map(r => r.byteOff), [boundary + 23]);
  }
  const capped = await searchWorkerNumbers({...options, cap:1});
  assert.equal(capped.capped, true);
  assert.equal(capped.results.length, 1);
  await assert.rejects(scanWorkerNumbers(() => null, {...options, autoWasm:true}), {code:'AUTO_WASM_REQUIRED'});
  let stopped = false;
  const cancelled = await searchWorkerNumbers({...options, cancelled:() => stopped, yieldTask:() => { stopped = true; }});
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.results.length, 0);
});

test('REG-NUMERIC-SEARCH: IEEE-754 literals, FMOV S/D, and exact 64-bit move sequences', async () => {
  const data = new Uint8Array(64);
  const view = new DataView(data.buffer);
  view.setFloat32(1, -1.5, true);
  view.setFloat64(8, -1.5, true);
  view.setUint32(16, 0x1e3f1000, true);
  view.setUint32(20, 0x1e7f101f, true);
  // MOVN X4, #0x2344 + MOVK X4, #0xfffe, LSL #16
  view.setUint32(24, 0x92846884, true); view.setUint32(28, 0xf2bfffc4, true);
  [0xd29bde00, 0xf2b35780, 0xf2cacf00, 0xf2e24680].forEach((w, i) => view.setUint32(32+i*4, w, true));
  for (const [text, expected] of [['-1.5', [1, 8, 16, 20]], ['-0x12345', [24]], ['0x123456789abcdef0', [32]]]) {
    const options = scanOptions(data, text);
    const result = await searchWorkerNumbers(options);
    assert.deepEqual(result.results.map(r => r.byteOff), expected, text);
    assert.deepEqual(result, await scanWorkerNumbers(() => null, options));
  }
});

test('REG-NUMERIC-DATA-LITERAL: instruction lookalikes cannot hide raw hits or extend preceding moves', async () => {
  // MOVZ W0,#0 ; MOVK W0,#0x5280,LSL #16. The first word is also the
  // literal 0x52800000. The second word is data in all three cases.
  const bytes = new Uint8Array([0,0,128,82, 0,80,170,114]);
  for (const search of [searchWorkerNumbers, opts => scanWorkerNumbers(() => null, opts)]) {
    const opts = scanOptions(bytes, '0x52800000');
    const hit = await search({...opts, dataInCode:() => true});
    assert.deepEqual(hit.results.map(h => [h.byteOff,h.text]), [[0,'00 00 80 52']]);
    for (const split of [
      {dataInCode:(addr, size) => addr + size > opts.region.vmAddr + 4n},
      {region:{...opts.region, dataInCode:[{address:opts.region.vmAddr + 5n, length:1}]}},
    ]) {
      const raw = await search({...opts, ...split});
      assert.deepEqual(raw.results.map(h => [h.byteOff,h.text]), [[0,'00 00 80 52']]);
      const zero = await search({...opts, ...split, number:numberQuery('0', 'arm64')});
      assert.deepEqual(zero.results.map(h => [h.byteOff,h.text]), [[0,'MOVZ']]);
    }
    assert.deepEqual(bytes, new Uint8Array([0,0,128,82, 0,80,170,114]));
  }
});
