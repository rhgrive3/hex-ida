// REG-OVERVIEW-WALL: the overview of a function in a file without symbols listed
// 48 rows of sub_… and the same address again, and none of the texts it uses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { stringsUsedIn } from '../../js/ui/product-hardened.js';

const range = { start:0x1000n, end:0x1100n };
const appWith = (refs, stringIndex) => ({ stringIndex, program:{
  refsFrom:(start, end) => refs.filter(r => r.site >= start && r.site < end),
} });

test('the texts of a function come from its own references, once each, in code order', () => {
  const refs = [
    { site:0x1010n, target:0x9010n }, { site:0x1020n, target:0x9000n }, { site:0x1030n, target:0x9010n },
    { site:0x1040n, target:0x8000n }, { site:0x1050n, target:0x9020n }, { site:0x2000n, target:0x9030n },
  ];
  const strings = [{ addr:0x9000n, text:'coin' }, { addr:0x9010n, text:'exp' }, { addr:0x9020n, text:'coin' }, { addr:0x9030n, text:'elsewhere' }];
  assert.deepEqual(stringsUsedIn(appWith(refs, strings), range).map(s => [s.site, s.text]), [[0x1010n, 'exp'], [0x1020n, 'coin']]);
  assert.deepEqual(stringsUsedIn(appWith(refs, null), range), [], 'no string index yet');
  assert.deepEqual(stringsUsedIn(appWith([], strings), range), []);
});

// REG-OVERVIEW-STRINGS-OPEN-END: ProgramIndex.functionRange() answers end:null
// for a function whose size no symbol gives, which is every sub_… of a stripped
// file. The card was empty for all of them.
test('a function without a known end still lists its own texts, and only those', async () => {
  const { ProgramIndex } = await import('../../js/program.js');
  const starts = [0x1000n, 0x1100n];
  const owner = addr => starts.findLast(s => s <= addr) ?? null;
  const program = Object.create(ProgramIndex.prototype);
  Object.assign(program, {
    symbols:{ functionCount:2, functionAt:addr => ({ start:owner(addr), end:null }) },
    region:{ vmAddr:0x1000n, size:0x1000n }, _regionFor:() => null, functionStartOf:owner,
    refFrom:[0x0ff0n, 0x1010n, 0x1020n, 0x1110n], refTo:[0x9000n, 0x9010n, 0x9020n, 0x9030n], refKind:[0, 0, 0, 0],
  });
  const strings = ['before', 'exp', 'level', 'next'].map((text, i) => ({ addr:0x9000n + BigInt(i) * 16n, text }));
  const range = program.functionRange(0x1000n);
  assert.equal(range.end, null);
  assert.deepEqual(stringsUsedIn({ program, stringIndex:strings }, range).map(s => s.text), ['exp', 'level']);
});

// REG-CODE-EVEN-LINES: on touch screens every [role="button"] is 44px high, so
// pressable lines of pseudo-C were 44px between 24px neighbours.
test('pressable lines of pseudo-C keep the height of the other lines on touch screens', () => {
  const css = fs.readFileSync(new URL('../../css/ux.css', import.meta.url), 'utf8');
  const [selector, body] = /([^{}]*\.ui-pseudocode-line\[role="button"\][^{]*)\{([^}]*)\}/.exec(css).slice(1);
  assert.match(body, /min-height: max\(24px, 1\.55em\) !important/);
  assert.match(body, /min-width: 24px !important/);
  // (0,5,1) of the 44px rule: this one needs six classes or attributes.
  assert.ok(selector.replace(/\/\*[\s\S]*?\*\//g, '').match(/\.[a-z-]+|\[[^\]]+\]/g).length >= 6);
  assert.ok(css.indexOf(body) > css.indexOf('min-height: 44px !important'));
});

// REG-OVERVIEW-BLANK: sub_100004A54 of bainary-test has no text and no recorded
// call; its overview was an empty page. A phone listed 4 of 12 texts for good.
test('an overview without relations says so, and the remaining texts can be opened', () => {
  const source = fs.readFileSync(new URL('../../js/ui/product-hardened.js', import.meta.url), 'utf8');
  assert.match(source, /if \(!strings\.length && !callers\.length && !callees\.length\) section\(' ui-related-none'[\s\S]{0,600}functionTabPath\(address, 'pseudocode'\)/);
  assert.match(source, /const rows = strings\.slice\(most\)\.map\(stringRow\);\s*more\.replaceWith\(\.\.\.rows\);/);
});
