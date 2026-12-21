// UI lightness package P1: smooth listing scroll, snappy omnibox, usable flow graph.
//
// 1. The address bar's update() runs on every listing scroll frame. It used to
//    re-measure the bar (scrollWidth) right after writing the address and the
//    function label, forcing a synchronous layout per frame; the
//    ResizeObserver on the bar and its children now carries that.
// 2. CodeViewer._paintBase recomputed the 解説 note (instructionNote →
//    brief/explain) for every visible row on every frame; it is now cached
//    per pooled row and recomputed only when an input changes.
// 3. The omnibox cleared its results on every keystroke (blink) and measured
//    the input right after rebuilding the list; results stay up (stale, not
//    keyboard-actionable) until the refresh and the input is measured only
//    when the list opens or the viewport moves.
// 4. Flow/call graphs: the zoom bar sticks to the visible corner (it scrolled
//    away after a pinch/pan), the graph opens at a readable zoom on its entry
//    block instead of an unreadable fit, vertical swipes/wheel pass to the
//    page when the graph fits vertically, and the view is restored when the
//    same graph is shown again (← 戻る).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bindAddrbarOverflow } from '../../js/ui/product-base.js';
import { CodeViewer } from '../../js/viewer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ── 1. address bar ─────────────────────────────────────────────── */

test('P1-1: bindAddrbarOverflow reports whether a ResizeObserver tracks the bar content', () => {
  const bar = () => ({ clientWidth: 300, scrollWidth: 300, scrollLeft: 0, dataset: {}, children: [{}, {}], addEventListener() {}, removeEventListener() {} });
  class RO { observe() {} disconnect() {} }
  assert.equal(bindAddrbarOverflow(bar(), { ResizeObserverImpl: RO, win: null }).tracksContent, true);
  const win = { addEventListener() {}, removeEventListener() {} };
  assert.equal(bindAddrbarOverflow(bar(), { ResizeObserverImpl: null, win }).tracksContent, false);
});

test('P1-1: the per-frame address-bar update() does not re-measure the bar when the observer tracks it', () => {
  const src = readText('js/ui/product-base.js');
  const start = src.indexOf('  const update = () => {', src.indexOf('function installAddressBar('));
  const end = src.indexOf('  const scheduleUpdate = ', start);
  assert.ok(start > 0 && end > start, 'installAddressBar update() not found');
  const body = src.slice(start, end);
  const calls = body.match(/[^\n]*syncAddrbarOverflow\(\)[^\n]*/g) || [];
  assert.ok(calls.length > 0, 'update() keeps a fallback re-measure without a ResizeObserver');
  for (const line of calls) {
    assert.match(line, /if \(!addrbarOverflowTracksContent\) syncAddrbarOverflow\(\)/, `unguarded per-frame layout read: ${line.trim()}`);
  }
  // Unchanged text is not rewritten (textContent always replaces the node and dirties layout).
  assert.match(body, /if \(cur\.textContent !== addrText\) cur\.textContent = addrText;/);
  assert.match(body, /if \(fn\.textContent !== fnText\) fn\.textContent = fnText;/);
});

/* ── 2. viewer 解説 note cache ─────────────────────────────────── */

function makeNoteViewer() {
  const v = Object.create(CodeViewer.prototype);
  Object.assign(v, {
    mode: 'asm', showNotes: true, noteStyle: 'ja', hexJoined: false,
    _frameIsVarAsm: false, _frameArch: 'arm64', _ctx: null, _relocMap: null, _isRelocatableObject: false,
    _regionBranchTargets: new Set(), _cfgBranchTargets: null, _program: null,
    _selLo: -1, _selHi: -1, markedRow: -1,
    symbols: { gen: 1, functionCount: 0, isFunctionStart: () => false, nameAt: () => null },
  });
  v.architectureId = () => 'arm64';
  v.pool = [];
  v.invalidate = () => {};
  v.blockAt = () => null;
  v._setOps = () => {};
  v.rowAddress = (r) => 0x1000n + BigInt(r) * 4n;
  v.noteCalls = 0;
  v._noteFor = function (row, idx, mn, ops, asmEntry) {
    this.noteCalls++;
    return CodeViewer.prototype._noteFor.call(this, row, idx, mn, ops, asmEntry);
  };
  return v;
}
function makeRowEl() {
  const span = () => ({ textContent: '' });
  return {
    style: {}, className: '', _a: span(), _h: span(), _m: span(), _o: span(), _s: span(), _n: span(), _f: span(), _bt: span(),
    _nt: { nodeValue: '' }, _row: -1, _addr: null, _hex: null, _mn: null, _ops: null, _ascii: null, _top: -1, _cls: '', _note: null, _fn: null, _sblk: null, _sblkName: null,
  };
}

test('P1-2: a row repainted with the same instruction does not recompute its note, in any pooled element', () => {
  const v = makeNoteViewer();
  const el = makeRowEl();
  const asmEntry = { mn: ['mov', 'add'], ops: ['x0, #1', 'x0, x0, #2'] };
  const bytes = new Uint8Array([0, 0, 0, 0]);
  const paint = (mn = 'add', ops = 'x0, x0, #2', target = el) => v._paintBase(target, 1, 24, 0x1004n, bytes, mn, ops, { idx: 1, asmEntry });
  paint();
  assert.equal(v.noteCalls, 1);
  const first = el._nt.nodeValue;
  assert.ok(first.length > 0, 'arm64 add gets a 解説 note');
  paint(); paint();
  assert.equal(v.noteCalls, 1, 'same row, same instruction: note is reused on scroll frames');
  assert.equal(el._nt.nodeValue, first);
  // Scrolling shifts rows between pooled elements: another element showing the row reuses it too.
  const other = makeRowEl();
  paint(undefined, undefined, other);
  assert.equal(v.noteCalls, 1, 'the cache follows the row, not the pooled element');
  assert.equal(other._nt.nodeValue, first);

  paint('sub', 'x0, x0, #2');
  assert.equal(v.noteCalls, 2, 'a different instruction recomputes');
  paint();
  assert.equal(v.noteCalls, 3);

  v.setCommentProvider(null); // like setNotes / setBlockOverlay / clearBranchTargets / chunkArrived: resets notes
  paint();
  assert.equal(v.noteCalls, 4, 'the existing note reset drops the cache');

  v.symbols.gen = 2; // rename / new functions
  paint();
  assert.equal(v.noteCalls, 5, 'a new symbol generation recomputes');

  v._regionBranchTargets.add('4096');
  paint();
  assert.equal(v.noteCalls, 6, 'a newly known branch target recomputes');

  v.noteStyle = 'en';
  paint();
  assert.equal(v.noteCalls, 7, 'a note-style change recomputes');
  paint();
  assert.equal(v.noteCalls, 7);

  // A new disassembly of the chunk (new asmEntry) starts fresh.
  v._paintBase(el, 1, 24, 0x1004n, bytes, 'add', 'x0, x0, #2', { idx: 1, asmEntry: { mn: ['mov', 'add'], ops: ['x0, #1', 'x0, x0, #2'] } });
  assert.equal(v.noteCalls, 8);
});
