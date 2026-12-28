/** REG-WIDE-POINTER-TEXT, REG-MACHO-STRUCT-STRINGS: tables of pointers are no texts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as engine from '../js/core/scan-worker-bridge.js';
import { isStringCandidate } from '../js/binary/region-lookup.js';

function worker(bridge) {
  const ctx = vm.createContext({
    TextDecoder, TextEncoder, Uint8Array, Uint32Array, Int32Array, BigUint64Array, Blob,
    DataView, ArrayBuffer, console, setTimeout, clearTimeout, postMessage() {}, __HEX_SCAN_BRIDGE__:bridge,
    importScripts(...names) {
      for (const name of names) vm.runInContext(fs.readFileSync(new URL('../js/' + name, import.meta.url), 'utf8'), ctx, { filename:name });
    },
  });
  ctx.self = ctx;
  ctx.importScripts('worker.js');
  return ctx;
}
const workers = [[worker({}), {}], [worker(engine), { autoWasm:true }]];

async function scan(bytes, section = '__const') {
  const results = [];
  for (const [ctx, options] of workers) {
    Object.assign(ctx, { input:bytes, options, section });
    const rows = structuredClone(await vm.runInContext(`(async () => {
      blocks.clear(); file = new Blob([input]); fileSize = BigInt(input.length);
      regions = new Map([['r', { id:'r', vmAddr:0n, fileOffset:0n, size:fileSize, section }]]);
      return scanStrings({ regionId:'r', ...options });
    })()`, ctx));
    results.push(rows.results.map(row => [row.offset, row.text]));
  }
  assert.deepEqual(results[1], results[0], 'the engine and the manual mode agree');
  return results[0].map(row => row[1]);
}
const wide = text => new Uint8Array(Buffer.from(text + '\0', 'utf16le'));

test('text in one script, with borrowed letters, signs and emoji, is kept', async () => {
  for (const text of ['コイン残高', '残高：１２３円 (+5%)', 'レベルα到達', '金币余额', '코인이 부족합니다', 'Недостаточно монет',
    'Không đủ tiền', 'Nu ai suficiente monede: țară', 'رصيد غير كاف', 'เหรียญไม่พอ', 'コイン★', 'Ünlü café'])
    assert.deepEqual(await scan(wide(text)), [text]);
  // The two halves of an emoji also read as UTF-8, so its section decides.
  assert.deepEqual(await scan(wide('コイン🎉★'), '__ustring'), ['コイン🎉★']);
});

test('pointers and distances that happen to be printable are not', async () => {
  const records = [
    [0xc792, 0x9dcd, 0x0100, 0x8000],           // Hangul, Han, Latin
    [0xc8ac, 0x3134, 0x0200, 0x0020],           // the "next" bits of a chained pointer
    [0x00f8, 0xffff, 0xffff, 0xffd8],           // -1
    [0x4400, 0x43fe, 0x0100, 0x9c00, 0xffdc, 0x34ff, 0xd066],
    [0xe310, 0x7e41, 0x0a15, 0x4e00],           // private use
  ];
  for (const units of records) {
    const bytes = new Uint8Array(units.length * 2 + 4);
    units.forEach((unit, i) => { bytes[i * 2] = unit & 255; bytes[i * 2 + 1] = unit >>> 8; });
    assert.deepEqual(await scan(bytes), [], units.map(unit => unit.toString(16)).join(' '));
  }
});

test('Mach-O sections of records are not searched for texts, sections with literals are', () => {
  for (const section of ['__cfstring', '__objc_const', '__constg_swiftt']) assert.equal(isStringCandidate({ section }), false, section);
  for (const section of ['__cstring', '__const', '__ustring', '__objc_methname', '__objc_classname', '__swift5_reflstr', '__oslogstring'])
    assert.ok(isStringCandidate({ section }), section);
});

test('REG-USTRING: Japanese text whose bytes look like ASCII is read as UTF-16 in __ustring', async () => {
  const text = 'コインを獲得しました', other = '通信に失敗しました。もう一度ためしてください', last = '最後の一回', hindi = 'पर्याप्त सिक्के नहीं';
  assert.deepEqual(await scan(wide([text, other, last, hindi].join('\0')), '__ustring'), [text, other, last, hindi]);
});
