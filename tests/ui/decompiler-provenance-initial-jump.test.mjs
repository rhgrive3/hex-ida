import test from 'node:test';
import assert from 'node:assert/strict';

import { createDecompilerProvenanceView } from '../../js/ui/decompiler-provenance.js';

function installMockDom() {
  const previous = {
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.children = [];
      this.parentNode = null;
      this.attributes = {};
      this.dataset = {};
      this.events = {};
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.scrolled = [];
      const classes = new Set();
      this.classList = {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, f) => {
          const on = f === undefined ? !classes.has(c) : Boolean(f);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains: (c) => classes.has(c),
      };
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur._isDocRoot) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return (this._text ?? '') + this.children.map((c) => c.textContent).join(''); }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          if (n._isFrag) this.append(...n.children);
          else { n.parentNode = this; this.children.push(n); }
        }
      }
    }
    prepend(...nodes) {
      const flat = [];
      for (const n of nodes) {
        if (n && typeof n === 'object' && n._isFrag) flat.push(...n.children);
        else if (n && typeof n === 'object') { n.parentNode = this; flat.push(n); }
      }
      this.children.unshift(...flat);
    }
    replaceChildren(...nodes) {
      this._text = '';
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    addEventListener(n, fn) { (this.events[n] ??= []).push(fn); }
    removeEventListener() {}
    querySelector(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      const stack = [...this.children];
      while (stack.length) {
        const node = stack.shift();
        if (cls && (node.classList.contains(cls) || node.className.split(/\s+/).includes(cls))) return node;
        if (node.children) stack.push(...node.children);
      }
      return null;
    }
    querySelectorAll(sel) {
      const classes = sel.startsWith('.') ? sel.slice(1).split('.') : null;
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (classes?.every(cls => c.classList.contains(cls) || c.className.split(/\s+/).includes(cls))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    click() {
      for (const fn of this.events.click ?? []) fn({ preventDefault() {} });
    }
    focus() {}
    scrollIntoView(opts) {
      this.scrolled.push({ opts, connected: this.isConnected });
    }
  }
  globalThis.document = {
    createElement: (tag) => new El(tag),
    createDocumentFragment: () => {
      const f = new El('#frag');
      f._isFrag = true;
      return f;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  return {
    El,
    restore() {
      if (previous.document === undefined) delete globalThis.document;
      else globalThis.document = previous.document;
      if (previous.requestAnimationFrame === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = previous.requestAnimationFrame;
    },
  };
}

test('initialAddr past INITIAL_SYNC_LINES resolves exact match instead of earlier visible nearest and scrolls after mount', async () => {
  const dom = installMockDom();
  const controller = new AbortController();
  try {
    const lines = [
      { kind: 'sig', indent: 0, text: 'void sub_1001A5384(void *a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
    ];
    // 260 statements; 0x1001A54D0 sits inside the first 160 lines, 0x1001A5AD4 sits past line 220.
    for (let i = 0; i < 260; i++) {
      const addr = 0x1001A5388n + BigInt(i * 4);
      const isTarget = i === 220;
      const effectiveAddr = isTarget ? 0x1001A5AD4n : (i === 150 ? 0x1001A54D0n : addr);
      lines.push({
        kind: 'stmt',
        indent: 1,
        text: isTarget ? 'sub_1001A5FA4(v1, t1);' : `v1 = ${i};`,
        source: { addresses: [effectiveAddr] },
      });
    }
    lines.push({ kind: 'ctrl', indent: 0, text: '}' });

    const view = createDecompilerProvenanceView(
      { snapshotId: 'snap-1', value: { lines } },
      { signal: controller.signal, initialAddr: 0x1001A5AD4n, isCurrent: () => true },
    );

    // REG-REVEAL-CENTRE: without rows below it the line could only reach the
    // bottom edge of the pane, and the goal banner then pushed it out of sight.
    assert.ok(view.code.querySelectorAll('.ui-pseudocode-line').length >= 223 + 40, 'rows below the line are there before it is scrolled to');

    // Simulate product-base.js mounting provenanceView.root after creation.
    const docRoot = new dom.El('div');
    docRoot._isDocRoot = true;
    docRoot.replaceChildren(view.root);

    await new Promise((r) => setTimeout(r, 30));

    const chip = view.root.querySelector('.ui-toolbar-addr-chip');
    assert.equal(view.selectedAddress(), 0x1001A5AD4n);
    assert.equal(chip?.getAttribute('data-addr')?.toLowerCase(), '0x1001a5ad4');

    const selected = view.code.querySelectorAll('.selected');
    assert.equal(selected.length, 1);
    assert.match(selected[0].textContent, /sub_1001A5FA4\(v1, t1\)/);
    assert.equal(selected[0].scrolled.length, 1);
    assert.equal(selected[0].scrolled[0].connected, true);

    // Ensure async chunk pump was not cancelled by selectSource() and rendered all lines.
    assert.equal(view.code.querySelectorAll('.ui-pseudocode-line').length, lines.length);
  } finally {
    controller.abort();
    dom.restore();
  }
});

test('sourceLineFor nearest fallback picks closest address past INITIAL_SYNC_LINES rather than stopping at first 160 lines', async () => {
  const dom = installMockDom();
  const controller = new AbortController();
  try {
    const lines = [
      { kind: 'sig', indent: 0, text: 'void sub_test(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
    ];
    for (let i = 0; i < 240; i++) {
      const addr = i === 140
        ? 0x1001A54D0n
        : (i === 210 ? 0x1001A5AD0n : (0x1001A5000n + BigInt(i)));
      lines.push({
        kind: 'stmt',
        indent: 1,
        text: `stmt_${i}();`,
        source: { addresses: [addr] },
      });
    }
    lines.push({ kind: 'ctrl', indent: 0, text: '}' });

    const view = createDecompilerProvenanceView(
      { snapshotId: 'snap-2', value: { lines } },
      { signal: controller.signal, initialAddr: 0x1001A5AD4n, isCurrent: () => true },
    );
    const docRoot = new dom.El('div');
    docRoot._isDocRoot = true;
    docRoot.replaceChildren(view.root);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(view.selectedAddress(), 0x1001A5AD0n);
    const selected = view.code.querySelectorAll('.selected');
    assert.equal(selected.length, 1);
    assert.match(selected[0].textContent, /stmt_210\(\)/);
    assert.equal(selected[0].scrolled.length, 1);
  } finally {
    controller.abort();
    dom.restore();
  }
});

test('REG-SOURCE-LINE-OPERANDS: a declaration with a value is a line of its instructions', async () => {
  const at = (kind, text, ...addresses) => ({ kind, indent: 1, text, source: { addresses } });
  const lines = [
    { kind: 'sig', indent: 0, text: 'int apply_damage(int *a1, int a2)', source: { addresses: [0x490n] } },
    { kind: 'ctrl', indent: 0, text: '{' },
    at('decl', 'unsigned int v1;', 0x4c4n),
    at('decl', 'int v2 = a1[8] - a2 * a1[9];', 0x4a8n, 0x4a0n, 0x49cn, 0x4a4n),
    at('stmt', 'a1[8] = v2;', 0x4acn),
    at('ctrl', 'if ( v2 > 0 )', 0x4b4n, 0x4b0n),
    at('stmt', '    v1 = v2;', 0x4b8n),
    at('stmt', 'return v1;', 0x4dcn),
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  for (const [address, expected, shown] of [
    [0x49cn, /int v2 =/, 0x49cn], [0x4a8n, /int v2 =/, 0x4a8n], [0x4acn, /a1\[8\] = v2/, 0x4acn],
    [0x4b0n, /if \( v2/, 0x4b0n], [0x4c4n, /v1 = v2/, 0x4b8n], [0x4e0n, /return v1/, 0x4dcn],
  ]) {
    const dom = installMockDom();
    const controller = new AbortController();
    try {
      const view = createDecompilerProvenanceView({ snapshotId: 'snap-ops', value: { lines } },
        { signal: controller.signal, initialAddr: address, isCurrent: () => true, idaStyle: false });
      const docRoot = new dom.El('div');
      docRoot._isDocRoot = true;
      docRoot.replaceChildren(view.root);
      await new Promise((r) => setTimeout(r, 30));
      const selected = view.code.querySelectorAll('.selected');
      assert.equal(selected.length, 1, address.toString(16));
      assert.match(selected[0].textContent, expected, address.toString(16));
      assert.equal(view.selectedAddress(), shown, address.toString(16));
    } finally {
      controller.abort();
      dom.restore();
    }
  }
});

import { postprocessWasmGeneralC } from '../../js/core/hex-engine-bridge.js';

test('postprocessWasmGeneralC preserves negative exactAdded when header shrinks so body linemap does not shift down', () => {
  const rawLines = [
    '/* arguments unknown */',
    '#include <stdint.h>',
    '#include <stdbool.h>',
    '#include <stddef.h>',
    '#include <string.h>',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    'typedef __UINT64_TYPE__ uint64;',
    ...Array.from({ length: 12 }, (_, i) => `static uint64 __hex_global_${(0x100000000 + i * 8).toString(16)}_buf[1] = {0};`),
    ...Array.from({ length: 12 }, (_, i) => `#define global_${(0x100000000 + i * 8).toString(16)} (__hex_global_${(0x100000000 + i * 8).toString(16)}_buf[0])`),
    'uint64 sub_1001a5384(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    return x0 + global_100000000;',
    '}',
  ].join('\n');

  const post = postprocessWasmGeneralC(rawLines, {
    baseAddr: 0x1001A5384n,
    rawName: 'sub_1001a5384',
    allowHelperInlining: false,
  });

  assert.ok(post.rawSigLine >= 0);
  assert.ok(post.outerSigLine >= 0);
  assert.equal(post.addedLines, post.outerSigLine - post.rawSigLine);
  assert.ok(post.addedLines < 0, `expected negative addedLines when unused globals shrink header, got ${post.addedLines}`);
});

function colorSelectionQuery(mapped, lines = [
  { text: 'Amber', _origIdxs: [0, 1, 0] },
  { kind: 'stmt', text: 'Azure' },
  { kind: 'stmt', text: 'Gold', _origIdxs: [2, 3] },
  { kind: 'stmt', text: 'Coral' },
]) {
  const entities = {}, reverse = {};
  for (const [index, line] of lines.entries()) {
    const kind = line.kind ?? null;
    const entityKey = 'L' + index + ':' + kind;
    const addresses = [11 + index];
    line.source = { addresses };
    entities[entityKey] = { lineIndex: index, entityKey, complete: true, kind, role: 'semantic', recordRefs: [], origins: { addresses } };
    reverse['addr:' + addresses[0]] = [entityKey];
  }
  const value = { lines, text: 'Colors' };
  if (mapped) value.renderProvenance = { version: 1, completeness: 'complete', snapshotId: 'colors', entities, reverse, ledger: [] };
  return { snapshotId: 'page', value };
}

test('merged labels select a group, shrink, switch and clear without stale aria-current', async () => {
  const dom = installMockDom();
  try {
    for (const mapped of [false, true]) {
      const view = createDecompilerProvenanceView(colorSelectionQuery(mapped), {
        cleanView: false, idaStyle: false, lineNotes: false,
        currentSnapshot: () => ({ snapshotId: 'page' }),
      });
      try {
        view.root._isDocRoot = true;
        const rows = view.code.querySelectorAll('.ui-pseudocode-line');
        assert.equal(rows.length, 4);
        const key = async (index, value) => {
          let prevented = false;
          for (const handle of rows[index].events.keydown ?? []) {
            await handle({ key: value, preventDefault() { prevented = true; } });
          }
          assert.ok(prevented);
        };
        const expect = (active, primary, details) => {
          for (const [i, row] of rows.entries()) {
            assert.equal(row.classList.contains('selected'), active.includes(i));
            assert.equal(row.getAttribute('aria-current'), String(active.includes(i)));
          }
          assert.equal(view.selectedAddress(), primary);
          const chip = view.root.querySelector('.ui-toolbar-addr-chip');
          assert.equal(chip ? BigInt(chip.getAttribute('data-addr')) : null, primary);
          const labels = view.root.querySelector('.ui-provenance-details').children;
          assert.deepEqual(labels.map(el => Number(el.textContent)), details);
        };
        assert.equal(view.navigation.available, mapped);
        await key(0, 'Enter');
        expect([0, 1], 11n, [11, 12]);
        assert.equal(view.lookupAddress(11n), true);
        await new Promise(resolve => setImmediate(resolve));
        expect([0], 11n, [11]);
        await key(2, ' ');
        expect([2, 3], 13n, [13, 14]);
        assert.equal(view.lookupAddress('  '), false);
        expect([2, 3], 13n, [13, 14]);
        assert.equal(view.lookupAddress(2n), true);
        await new Promise(resolve => setImmediate(resolve));
        expect([], null, []);
      } finally {
        view.destroy();
      }
    }
  } finally {
    dom.restore();
  }
});

function delayedColorQuery(mapped, count = 164) {
  const lines = Array.from({ length: count }, (_, i) => ({
    kind: 'stmt', text: 'Color' + i,
  }));
  lines[0]._origIdxs = [0, count - 1];
  lines[1]._origIdxs = [1, count - 2];
  return colorSelectionQuery(mapped, lines);
}

test('REG-PSEUDO-PAINT: only changed rows are written after a delayed group arrives', async () => {
  const dom = installMockDom();
  try {
    for (const mapped of [false, true]) {
      const view = createDecompilerProvenanceView(delayedColorQuery(mapped, 400), {
        cleanView: false, idaStyle: false, lineNotes: false, functionComment: 'note',
        currentSnapshot: () => ({ snapshotId: 'page' }),
      });
      try {
        view.root._isDocRoot = true;
        const key = async row => {
          for (const fn of row.events.keydown) await fn({ key: 'Enter', preventDefault() {} });
        };
        // The function comment precedes the first mapped row.
        const initial = view.code.querySelectorAll('.ui-pseudocode-line');
        assert.ok(initial.every(row => row.getAttribute('aria-current') === null));
        await key(initial[1]);
        await new Promise(resolve => setTimeout(resolve, 0));
        const [note, ...rows] = view.code.querySelectorAll('.ui-pseudocode-line');
        assert.equal(rows.length, 400);
        assert.equal(rows[398].getAttribute('aria-current'), null, 'unselected late row stays untouched');
        assert.deepEqual(view.selectedAddresses(), [11n, 410n]);
        let classes = 0, aria = 0, scans = 0;
        const query = view.code.querySelectorAll.bind(view.code);
        view.code.querySelectorAll = sel => { scans++; return query(sel); };
        for (const row of [note, ...rows]) {
          const set = row.setAttribute.bind(row);
          row.setAttribute = (name, value) => {
            if (name === 'aria-current') aria++;
            set(name, value);
          };
          for (const method of ['add', 'remove', 'toggle']) {
            const change = row.classList[method];
            row.classList[method] = (...args) => {
              if (args[0] === 'selected') classes++;
              return change(...args);
            };
          }
        }
        const expect = (writes, ...selected) => {
          assert.deepEqual({ classes, aria, scans }, { classes: writes, aria: writes, scans: 0 });
          classes = aria = 0;
          for (const row of [note, ...rows]) {
            assert.equal(row.classList.contains('selected'), selected.includes(row));
            assert.equal(row.getAttribute('aria-current') === 'true', selected.includes(row));
          }
        };
        await key(rows[0]);
        expect(0, rows[0], rows[399]);
        view.lookupAddress(11n);
        await new Promise(resolve => setImmediate(resolve));
        expect(1, rows[0]);
        assert.equal(rows[399].getAttribute('aria-current'), 'false');
        await key(rows[1]);
        expect(3, rows[1], rows[398]);
        note.closest = sel => sel === '.ui-pseudocode-line' ? note : null;
        for (const fn of view.code.events.click) fn({ target: note });
        expect(3, note);
        assert.deepEqual(view.selectedAddresses(), []);
        await key(rows[2]);
        expect(2, rows[2]);
        assert.equal(note.getAttribute('aria-current'), 'false');
        view.lookupAddress('invalid', { from: 'assembly' });
        expect(1);
      } finally {
        view.destroy();
      }
    }
  } finally { dom.restore(); }
});

test('REG-PSEUDO-PAINT: clear a restored workspace row even if a late group member is selected', async () => {
  const dom = installMockDom();
  try {
    const view = createDecompilerProvenanceView(delayedColorQuery(false), { cleanView: false, idaStyle: false });
    try {
      const rows = () => view.code.querySelectorAll('.ui-pseudocode-line');
      const key = i => rows()[i].events.keydown[0]({ key: 'Enter', preventDefault() {} });
      const selected = () => rows().flatMap((row, i) => {
        const on = row.classList.contains('selected');
        assert.equal(row.getAttribute('aria-current') === 'true', on);
        return on ? [i] : [];
      });
      // product-base.js applyPseudoState restores a single row directly.
      const restore = () => {
        for (const [i, row] of rows().entries()) {
          row.classList.toggle('selected', i === 3);
          row.setAttribute('aria-current', String(i === 3));
        }
      };
      restore();
      key(0);
      assert.deepEqual(selected(), [0]);
      restore();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.deepEqual(selected(), [3, 163]);
      key(2);
      assert.deepEqual(selected(), [2]);
    } finally { view.destroy(); }
  } finally { dom.restore(); }
});

test('delayed rows follow the latest keyboard selection, not the first group shown', async () => {
  const dom = installMockDom();
  try {
    for (const mapped of [false, true]) {
      for (const change of ['keep', 'switch', 'clear']) {
        const view = createDecompilerProvenanceView(delayedColorQuery(mapped), {
          cleanView: false, idaStyle: false, lineNotes: false,
          currentSnapshot: () => ({ snapshotId: 'page' }),
        });
        try {
          view.root._isDocRoot = true;
          const rows = () => view.code.querySelectorAll('.ui-pseudocode-line');
          const indices = predicate => rows().flatMap((row, index) => predicate(row) ? [index] : []);
          const key = async (i, value) => {
            for (const handler of rows()[i].events.keydown ?? []) {
              await handler({ key: value, preventDefault() {} });
            }
          };
          await key(0, 'Enter');
          assert.deepEqual(indices(row => row.classList.contains('selected')), [0]);
          assert.equal(rows().length, 160, 'selecting does not force the unfinished chunk');
          if (change === 'switch') await key(1, ' ');
          if (change === 'clear') view.lookupAddress(2n);
          // The final chunk was queued before this timer.
          await new Promise(resolve => setTimeout(resolve, 0));
          assert.equal(rows().length, 164);
          const expected = change === 'clear' ? [] : change === 'switch' ? [1, 162] : [0, 163];
          assert.deepEqual(indices(row => row.classList.contains('selected')), expected);
          assert.deepEqual(indices(row => row.getAttribute('aria-current') === 'true'), expected);
          assert.equal(view.selectedAddress(), change === 'clear' ? null : change === 'switch' ? 12n : 11n);
        } finally {
          view.destroy();
        }
      }
    }
  } finally {
    dom.restore();
  }
});

// REG-UNMAPPED-INSN: 0x100007728 of sub_10000761C (bainary-test) is a landing
// pad behind the `ret` at 0x100007718. Opening a reference to it selected
// `return 1;`, which has nothing to do with it.
test('an instruction behind a ret is reported as missing, not shown as the return before it', async () => {
  const dom = installMockDom();
  const controller = new AbortController();
  try {
    const lines = [
      { kind: 'sig', indent: 0, text: 'unsigned int sub_10000761c(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'work();', source: { addresses: [0x100007700n] } },
      { kind: 'stmt', indent: 1, text: 'return 1;', source: { addresses: [0x100007718n] } },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const open = (initialAddr, codeBreaks) => {
      const missing = [];
      const view = createDecompilerProvenanceView({ snapshotId: 's', value: { lines, codeBreaks } },
        { signal: controller.signal, initialAddr, isCurrent: () => true, onUnmappedAddress: (a) => missing.push(a) });
      return { view, missing };
    };
    const gone = open(0x100007728n, [0x100007718n]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gone.view.selectedAddress(), null);
    assert.equal(gone.view.code.querySelectorAll('.selected').length, 0);
    assert.deepEqual(gone.missing, [0x100007728n]);
    // Control still reaches these from the line before: the nearest line stands.
    const near = open(0x100007708n, [0x100007718n]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(near.view.selectedAddress(), 0x100007700n);
    const ret = open(0x100007718n, [0x100007718n]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ret.view.selectedAddress(), 0x100007718n);
    assert.deepEqual([...near.missing, ...ret.missing], []);
  } finally {
    controller.abort();
    dom.restore();
  }
});

test('arm64CodeBreaks lists the instructions control does not continue past', async () => {
  const { arm64CodeBreaks } = await import('../../js/decompile.js');
  const ends = [0x14000002, 0xd61f0100, 0xd71f0910, 0xd61f081f, 0xd65f03c0, 0xd65f0bff, 0xd65f0fff, 0xd69f03e0, 0xd4200020, 0x00000000];
  const continues = [0xd503201f, 0x94000002, 0xd63f0100, 0x54000040, 0xb4000040, 0x36000040, 0xd4000001, 0xf9400000];
  assert.deepEqual(arm64CodeBreaks(ends, 0x1000n), ends.map((_, i) => 0x1000n + BigInt(i * 4)));
  assert.deepEqual(arm64CodeBreaks(continues, 0x1000n), []);
});

// #10174: run this file in pr-fast with the exact-head Wasm. The train
// binary used by pr-full predates hex_auto_structure and fails AUTO_WASM_REQUIRED.
test('#10170: authenticated returns break nearest-line navigation for both request modes', async () => {
  const {arm64CodeBreaks} = await import('../../js/decompile.js');
  const words = [0x5500201f, 0x553fffff, 0xd65f0be1, 0xd65f0ffe, 0x5500201e, 0xd65f0bc1];
  const {getWasmCallCount} = await import('../../js/core/wasm-telemetry.js');
  for (const options of [{_engine:'js'}, {autoWasm:true}]) {
    const calls = getWasmCallCount('function_decisions');
    assert.deepEqual(arm64CodeBreaks(words, 0x1000n, options), [0x1000n, 0x1004n, 0x1008n, 0x100cn]);
    assert.equal(getWasmCallCount('function_decisions'), calls + 1);
  }
});

test('REG-RESULT-LOSS localizes uncertain arguments and returns outside copied pseudocode', () => {
  const dom = installMockDom();
  try {
    for (const [text, unknown, args, ret] of [
      [(ja) => ja, '不明', '引数', '戻り値'],
      [(_, en) => en, 'Unknown', 'arguments', 'return'],
    ]) {
      const signature = 'int sub_1000(int a1)';
      const lines = [{ kind:'sig', text:signature }, { text:'{' }, { text:'return a1;' }, { text:'}' }];
      const view = createDecompilerProvenanceView({
        completeness:'partial', value:{ lines, lossReasons:['unknown-call-arguments','ambiguous-return'] },
      }, { text });
      const notice = view.root.querySelector('.ui-partial-note');
      assert.ok(notice?.textContent.includes(unknown));
      assert.ok(notice.textContent.toLowerCase().includes(args));
      assert.ok(notice.textContent.toLowerCase().includes(ret));
      assert.equal(notice.getAttribute('data-certainty'), 'unknown');
      assert.equal(view.code.querySelector('.is-sig').getAttribute('data-certainty'), 'unknown');
      assert.ok(view.getCompilableText().includes(signature));
      assert.ok(!view.getCompilableText().includes(unknown));
      assert.equal(view.code.querySelectorAll('.ui-pseudocode-line').length, lines.length);
      view.destroy();
    }
  } finally { dom.restore(); }
});

test('REG-RESULT-LOSS an invalid lookup clears the selected address and native output is not a fallback', () => {
  const dom = installMockDom();
  try {
    const lines = [
      { kind:'sig', text:'void test(void)' }, { text:'{' },
      { kind:'stmt', text:'return;', source:{ addresses:[12n] } }, { text:'}' },
    ];
    const view = createDecompilerProvenanceView({
      completeness:'complete', value:{ semantic:false, wasmAccelerated:true, lines },
    }, { initialAddr:12n });
    assert.equal(view.root.querySelector('.ui-partial-note'), null);
    assert.equal(view.selectedAddress(), 12n);
    view.addressLookup.input.value = 'invalid';
    view.addressLookup.button.click();
    assert.equal(view.selectedAddress(), null);
    assert.match(view.root.textContent, /Unknown/);
    view.destroy();
  } finally { dom.restore(); }
});
