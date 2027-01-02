import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { showPatchEditor, showNotes, showComment, showRename } from '../js/tools-base.js';
import { NoteStore, MAX_COMMENT_LENGTH, MAX_NAME_LENGTH } from '../js/names.js';
import { closeAllSheets, Sheet, closeTopSheet } from '../js/ui.js';
import { PatchSet } from '../js/patch.js';
import { BookmarkStore } from '../js/cache/delta-session.js';

function installMiniDom() {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    CustomEvent: globalThis.CustomEvent,
  };

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { for (const x of xs) if (x) this.set.add(x); }
    remove(...xs) { for (const x of xs) this.set.delete(x); }
    contains(x) { return this.set.has(x); }
    toggle(x, force) {
      const next = force === undefined ? !this.set.has(x) : !!force;
      if (next) this.set.add(x); else this.set.delete(x);
      return next;
    }
  }

  class MiniEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this._className = '';
      this.classList = new ClassList();
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this._text = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.tabIndex = 0;
      this._listeners = new Map();
    }
    get className() { return [...this.classList.set].join(' '); }
    set className(v) {
      this.classList = new ClassList();
      for (const part of String(v || '').split(/\s+/).filter(Boolean)) this.classList.add(part);
    }
    get childNodes() { return this.children; }
    get childElementCount() { return this.children.length; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = v == null ? '' : String(v);
      this.children.length = 0;
    }
    setAttribute(k, v) { this.attributes.set(String(k), String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    removeAttribute(k) { this.attributes.delete(String(k)); }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.children.push(n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children.length = 0;
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(type, fn) {
      let arr = this._listeners.get(type);
      if (!arr) { arr = []; this._listeners.set(type, arr); }
      arr.push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this._listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    click() {
      for (const fn of [...(this._listeners.get('click') || [])]) {
        fn({ type: 'click', target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} });
      }
    }
    focus() {}
    select() {}
    closest() { return null; }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const matches = (el) => {
        if (sel === '.sheet') return el.classList.contains('sheet');
        if (sel === 'button') return el.tagName === 'BUTTON';
        if (sel === 'textarea') return el.tagName === 'TEXTAREA';
        if (sel === 'input') return el.tagName === 'INPUT';
        return false;
      };
      const walk = (node) => {
        for (const c of node.children) {
          if (matches(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const root = new MiniEl('html');
  root.lang = 'ja';
  const body = new MiniEl('body');
  const overlays = new MiniEl('div');
  overlays.id = 'overlays';
  body.append(overlays);
  root.append(body);

  const doc = {
    documentElement: root,
    body,
    activeElement: null,
    createElement: (tag) => new MiniEl(tag),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };

  globalThis.document = doc;
  globalThis.window = { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => 0;
  if (typeof globalThis.CustomEvent !== 'function') {
    globalThis.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  }

  return {
    overlays,
    restore() {
      closeAllSheets();
      // Test documents have independent lifetimes; detach any remaining
      // toasts so the next document cannot reuse an old live node.
      for (const child of [...overlays.children]) child.remove();
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.requestAnimationFrame = prev.requestAnimationFrame;
      globalThis.CustomEvent = prev.CustomEvent;
    },
  };
}

let env = null;
afterEach(() => {
  if (env) {
    env.restore();
    env = null;
  }
});

describe('fe-sweep-r3-track-04: tools-base regressions', () => {
  it('REG-DISPLAY-RENAME: duplicate names require confirmation before saving', () => {
    env = installMiniDom();
    const notes = new NoteStore('duplicates', [], { memoryOnly: true });
    notes.setName(0x2000n, 'ダメージ計算');
    const app = { notes, symbols: { nameAt: () => null, rename() {} }, viewer: {setSymbols() {}} };
    showRename(app, 0x1000n);
    const sheet = env.overlays.querySelector('.sheet');
    sheet.querySelector('input').value = 'ダメージ計算';
    sheet.querySelectorAll('button').find(b => b.textContent === '決定').click();
    assert.equal(notes.nameOf(0x1000n), null);
    assert.match(env.overlays.textContent, /0x0*2000/);
    env.overlays.querySelectorAll('button').find(b => b.textContent === '同じ名前を使う').click();
    assert.equal(notes.nameOf(0x1000n), 'ダメージ計算');
    notes.dispose();
  });

  it('REG-EPHEMERAL-NOTES: a tab-only comment closes the editor and records undo', async () => {
    env = installMiniDom();
    const undo = [];
    const notes = new NoteStore('ephemeral', [], { memoryOnly: true });
    const app = { notes, recordUndo: (entry) => undo.push(entry) };
    showComment(app, 0x1000n);
    const sheet = env.overlays.querySelector('.sheet');
    assert.match(sheet.textContent, /このタブのみ/);
    sheet.querySelector('textarea').value = '一時メモ';
    sheet.querySelectorAll('button').find((b) => b.textContent === '保存').click();
    assert.deepEqual(undo, [{ type: 'comment', addr: 0x1000n, before: '', after: '一時メモ' }]);
    assert.equal(notes.comment(0x1000n), '一時メモ');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(env.overlays.querySelector('.sheet'), null);
    showNotes(app);
    const summary = env.overlays.querySelector('.sheet').textContent;
    assert.match(summary, /このタブのみ/);
    assert.doesNotMatch(summary, /このブラウザ内（ローカル）に保存|保存を再試行/);
    notes.dispose();
  });

  it('R3-T4-01: showPatchEditor normalizes string/number addr to BigInt without BigInt-mix TypeError or malformed addrHex', async () => {
    env = installMiniDom();
    const region = { id: 0, vmAddr: 0x100004000n, size: 0x100n, fileOffset: 0x4000n, exec: true };
    const app = {
      backend: { gen: 1 },
      store: {
        get(k) {
          if (k === 'architecture') return 'ARM64';
          if (k === 'sliceIndex') return 0;
          if (k === 'file') return { size: 0x10000 };
          return null;
        },
        set() {},
      },
      codeRegion: () => region,
      executableRegionFor: () => region,
      patches: new PatchSet(),
      symbols: {
        functionAt: () => ({ start: 0x100004000n, end: 0x100004040n }),
      },
    };

    // Hex string address must render cleanly without throwing TypeError
    await assert.doesNotReject(() =>
      showPatchEditor(app, '0x100004000', { mnemonic: 'ret', operands: '', address: 0x100004000n }),
    );
    const sheetTextStr = env.overlays.querySelector('.sheet').textContent;
    assert.ok(sheetTextStr.includes('0x100004000'), 'expected normalized hex address');
    assert.equal(sheetTextStr.includes('0x0X'), false, 'must not emit malformed 0x0X prefix');
    assert.ok(sheetTextStr.includes('よく使う書き換え'), 'expected suggestions section to render');

    closeAllSheets();

    // Numeric address must also render cleanly
    await assert.doesNotReject(() =>
      showPatchEditor(app, 0x100004000, { mnemonic: 'nop', operands: '', address: 0x100004000n }),
    );
    const sheetTextNum = env.overlays.querySelector('.sheet').textContent;
    assert.ok(sheetTextNum.includes('0x100004000'));
    assert.ok(sheetTextNum.includes('よく使う書き換え'));

    closeAllSheets();

    // Invalid address must show a clean note instead of throwing
    await assert.doesNotReject(() => showPatchEditor(app, 'not-an-addr'));
    const sheetTextBad = env.overlays.querySelector('.sheet').textContent;
    assert.ok(sheetTextBad.includes('アドレスが不正です'));
  });

  it('R3-T4-02: importing notes in showNotes closes only the child sheet and keeps the parent Notes sheet open', async () => {
    env = installMiniDom();
    const names = new Map();
    const comments = new Map();
    const app = {
      notes: {
        dirty: false,
        lastMutationSaved: true,
        comments,
        nameEntries: () => [...names.entries()].map(([k, name]) => ({ addr: BigInt(k), name })),
        commentCount: () => comments.size,
        fromJSON: (raw) => {
          const parsed = JSON.parse(raw);
          for (const [k, v] of Object.entries(parsed.names || {})) names.set(k, v);
          return Object.keys(parsed.names || {}).length;
        },
        subscribe: () => () => {},
      },
      symbols: { rename() {}, renameMany() {} },
      viewer: { setSymbols() {} },
      updateChrome() {},
    };

    showNotes(app);
    const notesSheet = env.overlays.querySelector('.sheet');
    assert.ok(notesSheet, 'parent Notes sheet should be mounted');

    const importBtn = notesSheet.querySelectorAll('button').find((b) => b.textContent === '読み込む');
    assert.ok(importBtn, 'expected Import button');
    importBtn.click();

    const sheetsAfterOpen = env.overlays.querySelectorAll('.sheet');
    assert.equal(sheetsAfterOpen.length, 2, 'child Import sheet should be stacked over parent');
    const childSheet = sheetsAfterOpen[1];
    const ta = childSheet.querySelector('textarea');
    ta.value = JSON.stringify({ names: { '4096': 'imported_fn' } });

    const submitBtn = childSheet.querySelectorAll('button').find((b) => b.textContent === '取り込む');
    assert.ok(submitBtn, 'expected Submit button on child Import sheet');
    submitBtn.click();

    // Wait past setTimeout(0) used by Sheet.prototype.close()
    await new Promise((resolve) => setTimeout(resolve, 20));

    const remainingSheets = env.overlays.querySelectorAll('.sheet');
    assert.equal(remainingSheets.length, 1, 'parent Notes sheet must remain open after import');
    assert.equal(remainingSheets[0], notesSheet, 'remaining sheet must be the parent Notes sheet');
    assert.equal(notesSheet.classList.contains('parked'), false, 'parent Notes sheet must be unparked and visible');
    assert.ok(notesSheet.textContent.includes('imported_fn'), 'parent Notes sheet must show imported entry');
  });
});

it('preserves a stored alias when an invalid edit is submitted and permits Unicode labels', () => {
  env = installMiniDom();
  const notes = new NoteStore('rename-draft', [], { memoryOnly: true });
  notes.setName(0x1000n, '元の名');
  const bookmarks = new BookmarkStore(), undo = [];
  bookmarks.toggle(0x2000n, {name:'Pinned', createdAt:10});
  const before = bookmarks.list();
  const app = {notes, bookmarks, recordUndo:step => undo.push(step), symbols:{ nameAt:()=> '元の名', rename(){} }, viewer:{setSymbols(){}}};
  showRename(app, 0x1000n);
  const sheet = env.overlays.querySelector('.sheet'), input = sheet.querySelector('input');
  const save = sheet.querySelectorAll('button').find(b => b.textContent === '決定');
  for (const bad of ['  ', 'a'.repeat(257), 'Left\u202Eright', 'x\u0001y']) {
    input.value = bad; save.click();
    assert.equal(notes.nameOf(0x1000n), '元の名');
    assert.equal(input.getAttribute('aria-invalid'), 'true');
  }
  input.value = '表示_更新'; save.click();
  assert.equal(notes.nameOf(0x1000n), '表示_更新');
  assert.deepEqual(bookmarks.list(), before);
  assert.equal(bookmarks.has(0x1000n), false);
  assert.deepEqual(undo, [{type:'name', addr:0x1000n, before:'元の名', after:'表示_更新'}]);
  notes.dispose();
});

for (const stale of [false, true]) {
  for (const action of ['メモを保存', '付けた名前を消す']) {
    it(`rename auxiliary action ${action} ${stale ? 'rejects stale scope' : 'saves in the active scope'}`, () => {
      env = installMiniDom();
      const addr = 0x1000n, undo = [];
      const old = new NoteStore('first', [], { memoryOnly: true });
      const next = new NoteStore('second', [], { memoryOnly: true });
      try {
        old.setName(addr, 'first'); old.setComment(addr, 'first note');
        next.setName(addr, 'second'); next.setComment(addr, 'second note');
        const app = { notes:old, backend:{gen:1}, symbols:{nameAt:()=>null,rename(){}},
          viewer:{setSymbols(){}}, recordUndo(step){ undo.push(step); } };
        showRename(app, addr);
        const sheet = env.overlays.querySelector('.sheet');
        sheet.querySelector('textarea').value = 'edited note';
        if (stale) { app.notes = next; app.backend.gen++; }
        sheet.querySelectorAll('button').find(b=>b.textContent === action).click();
        assert.equal(next.nameOf(addr), 'second');
        assert.equal(next.comment(addr), 'second note');
        assert.equal(old.nameOf(addr), !stale && action === '付けた名前を消す' ? null : 'first');
        assert.equal(old.comment(addr), !stale && action === 'メモを保存' ? 'edited note' : 'first note');
        assert.equal(undo.length, stale ? 0 : 1);
      } finally { old.dispose(); next.dispose(); }
    });
  }
}

for (const change of ['none','slice','epoch','store']) {
  for (const action of ['保存','削除','Ctrl+Enter']) {
    it(`standalone comment ${action}: ${change}`, () => {
      env = installMiniDom();
      const addr=0x1234n, undo=[];
      const a=new NoteStore('owner-a',[],{memoryOnly:true}), b=new NoteStore('owner-b',[],{memoryOnly:true});
      try {
        a.setComment(addr,'A'); b.setComment(addr,'B');
        let slice=0;
        const app={notes:a,backend:{gen:5},store:{get:k=>k==='sliceIndex'?slice:undefined},recordUndo:x=>undo.push(x)};
        showComment(app,addr);
        const sheet=env.overlays.querySelector('.sheet'), memo=sheet.querySelector('textarea');
        memo.value='changed';
        if(change==='slice')slice++;
        if(change==='epoch')app.backend.gen++;
        if(change==='store')app.notes=b;
        if(action==='Ctrl+Enter') {
          const keys=memo._listeners.get('keydown')||[];
          assert.ok(keys.length);
          for(const fn of keys) fn({key:'Enter',ctrlKey:true,preventDefault(){}});
        } else sheet.querySelectorAll('button').find(x=>x.textContent===action).click();
        assert.equal(a.comment(addr),change==='none'?(action==='削除'?null:'changed'):'A');
        assert.equal(b.comment(addr),'B');
        assert.equal(undo.length,change==='none'?1:0);
      } finally { a.dispose(); b.dispose(); }
    });
  }
}

for (const scenario of ['back-saved','active-saved','back-forward-saved','back-failed','dismissed-saved','stale-saved','stale-receipt','back-stale-saved','back-stale-receipt']) {
  it('rename receipt sheet ownership '+scenario, async () => {
    env=installMiniDom();
    const addr=0x1000n, notes=new NoteStore('async-rename',[],{memoryOnly:true}), undo=[];
    let finish, calls=0;
    const app={notes,backend:{gen:1},symbols:{nameAt:()=>null,rename(){}},viewer:{setSymbols(){}},recordUndo:x=>undo.push(x),
      workspace:{confirmEditSave(){calls++;return new Promise(r=>{finish=r;});}}};
    try {
      const parent=new Sheet('Parent control');
      showRename(app,addr);
      const child=env.overlays.querySelectorAll('.sheet').find(x=>x!==parent.root);
      child.querySelector('input').value='saved label';
      child.querySelectorAll('button').find(x=>x.textContent==='決定').click();
      assert.equal(calls,1);assert.equal(notes.nameOf(addr),'saved label');assert.equal(undo.length,1);
      let unrelated=null;
      if(scenario.startsWith('back')){
        assert.equal(closeTopSheet(),true);
        assert.equal(parent.root.classList.contains('parked'),false);
        assert.equal(child.classList.contains('parked'),true);
        if(scenario==='back-forward-saved')assert.equal(parent.goForward(),true);
      }
      if(scenario==='dismissed-saved'){closeAllSheets();unrelated=new Sheet('Unrelated');}
      const sourceChanged=scenario.endsWith('stale-saved');
      const staleReceipt=scenario.endsWith('stale-receipt');
      if(sourceChanged){app.backend.gen++;}
      finish(scenario==='back-failed'?'failed':staleReceipt?'stale':'saved');
      await new Promise(r=>setTimeout(r,20));
      assert.equal(notes.nameOf(addr),'saved label');assert.equal(undo.length,1);
      if(['back-saved','back-failed','back-stale-saved','back-stale-receipt'].includes(scenario)){
        assert.equal(parent.root.isConnected,true,'visible parent must survive child receipt');
        assert.equal(parent.root.classList.contains('parked'),false);
        assert.equal(child.classList.contains('parked'),true);
        if(sourceChanged||staleReceipt){
          // A delayed receipt must not make a parked editor actionable.
          child.querySelector('input').value='not applied while parked';
          child.querySelectorAll('button').find(x=>x.textContent==='決定').click();
          assert.equal(calls,1);assert.equal(notes.nameOf(addr),'saved label');assert.equal(undo.length,1);
        }
        assert.equal(parent.goForward(),true,'forward should still reopen the retained live child');
        assert.equal(child.classList.contains('parked'),false);
        assert.equal(child.querySelector('input').disabled,false);
        assert.match(child.textContent,scenario==='back-failed'?/保存できていません/:sourceChanged||staleReceipt?/この画面では保存結果を確認できません/:/保存しました/);
      } else if(scenario==='dismissed-saved'){
        assert.equal(unrelated.root.isConnected,true);assert.equal(unrelated.root.classList.contains('parked'),false);
      } else if(sourceChanged||staleReceipt){
        assert.equal(child.isConnected,true);assert.equal(child.querySelector('input').disabled,false);
        assert.match(child.textContent,/この画面では保存結果を確認できません/);
      } else {
        assert.equal(parent.root.isConnected,false);assert.equal(child.isConnected,false);
      }
      if(sourceChanged||staleReceipt){
        assert.doesNotMatch(child.textContent,/保存中…/);
        assert.equal(calls,1,'an unconfirmed receipt must not initiate another save');
      }
      if(sourceChanged){
        child.querySelector('input').value='not applied to newer context';
        child.querySelectorAll('button').find(x=>x.textContent==='決定').click();
        assert.equal(calls,1);assert.equal(notes.nameOf(addr),'saved label');assert.equal(undo.length,1);
      }
    } finally {notes.dispose();}
  });
}

it('rename receipt sheet ownership duplicate alert after screen leave', () => {
  env=installMiniDom();
  const notes=new NoteStore('duplicate-route',[],{memoryOnly:true}),addr=0x1000n;
  const undo=[],calls=[];
  const app={notes,backend:{gen:1},symbols:{nameAt:()=>null,rename(...a){calls.push(a);}},viewer:{setSymbols(){}},recordUndo:x=>undo.push(x)};
  try{
    notes.setName(0x2000n,'duplicate label');notes.setName(addr,'original label');
    showRename(app,addr);
    const sheet=env.overlays.querySelector('.sheet');
    sheet.querySelector('input').value='duplicate label';
    sheet.querySelectorAll('button').find(x=>x.textContent==='決定').click();
    const getConfirm=()=>env.overlays.querySelectorAll('button').find(x=>x.textContent==='同じ名前を使う');
    assert.ok(getConfirm());
    closeAllSheets(); // Product route transition calls this even if note store + generation are unchanged.
    const survived=getConfirm();
    assert.equal(sheet.isConnected,false);
    // If an old alert remains clickable, expose its real callback's erroneous mutation.
    survived?.click();
    assert.equal(notes.nameOf(addr),'original label');
    assert.equal(notes.nameOf(0x2000n),'duplicate label');
    assert.equal(calls.length,0);assert.equal(undo.length,0);assert.equal(survived,undefined);
  } finally {notes.dispose();}
});

// The persisted comment and its history row must use the same cap and trim order.
// Use the ordinary note UI callbacks rather than manufacturing history rows.
for (const mode of ['standalone', 'rename-note', 'rename-apply']) {
  it('long note history matches persisted text: ' + mode, async () => {
    const { App } = await import('../js/app.js');
    const { captureEditHistory, undoThrough } = await import('../js/project/edit-history.js');
    env = installMiniDom();
    const addr = 1n;
    const notes = new NoteStore('canonical-comment', [], { memoryOnly: true });
    const app = Object.assign(Object.create(App.prototype), {
      notes, _undoStack: [], _redoStack: [], _undoLimit: 20, _editHistorySeq: 0,
      backend: { gen: 1 }, symbols: { nameAt: () => null, rename() {} },
      viewer: { setSymbols() {}, invalidate() {} }, updateChrome() {}, syncSymbolsStore() {},
    });
    const prefix = ' ' + 'あ'.repeat(MAX_COMMENT_LENGTH - 3) + '  ';
    const expected = prefix.trim();
    assert.equal(prefix.length, MAX_COMMENT_LENGTH);
    function save(input, action = mode) {
      if (action === 'standalone') showComment(app, addr);
      else showRename(app, addr);
      const sheet = env.overlays.querySelector('.sheet');
      sheet.querySelector('textarea').value = input;
      if (action === 'rename-apply') sheet.querySelector('input').value = 'ordinary label';
      sheet.querySelectorAll('button').find(b => b.textContent === ({
        standalone: '保存', 'rename-note': 'メモを保存', 'rename-apply': '決定',
      })[action]).click();
      closeAllSheets();
    }
    try {
      notes.setComment(addr, 'original note');
      // REG-ORDINARY-COMMENT-LIMIT: the standalone editor now rejects an
      // overlength draft instead of silently discarding the submitted tail.
      // Check rejection before mutation/history and correct the same editor.
      if (mode === 'standalone') {
        showComment(app, addr);
        const sheet = env.overlays.querySelector('.sheet');
        const memo = sheet.querySelector('textarea');
        const submit = sheet.querySelectorAll('button').find(b => b.textContent === '保存');
        memo.value = prefix + 'truncated tail';
        submit.click();
        assert.equal(notes.comment(addr), 'original note');
        assert.equal(app._undoStack.length, 0);
        assert.equal(memo.value, prefix + 'truncated tail');
        assert.equal(memo.getAttribute('aria-invalid'), 'true');
        assert.equal(sheet.isConnected, true);
        memo.value = prefix;
        submit.click();
        assert.equal(memo.getAttribute('aria-invalid'), null);
        closeAllSheets();
      } else {
        save(prefix + 'truncated tail');
      }
      assert.equal(notes.comment(addr), expected);
      assert.equal(app._undoStack.find(e => e.type === 'comment')?.after, expected);
      const count = app._undoStack.length;
      // A rejected standalone overlength draft, or a different tail
      // discarded by the existing alternate editor, cannot add history.
      save(prefix + 'other discarded tail');
      assert.equal(app._undoStack.length, count);
      assert.equal(notes.comment(addr), expected);
      if (mode === 'standalone') {
        save(prefix);
        assert.equal(app._undoStack.length, count, 'repeating valid text cannot add history either');
      }
      save('latest note', 'standalone');
      const history = captureEditHistory(app);
      // Independently changed text is still a conflict, never silently undone.
      notes.setComment(addr, 'external note');
      assert.throws(() => undoThrough(app, history, history.length, () => {}), { code:'HEX_UNDO_CONFLICT' });
      assert.equal(notes.comment(addr), 'external note');
      assert.equal(app._undoStack.length, history.length);
      notes.setComment(addr, 'latest note');
      assert.equal(undoThrough(app, history, history.length, () => {}), history.length);
      assert.equal(notes.comment(addr), 'original note');
      assert.equal(app._undoStack.length, 0);
      assert.ok(app.redoEdit());
      assert.equal(notes.comment(addr), expected);
    } finally { notes.dispose(); }
  });
}

it('ordinary label history records the accepted name and rejects overlong labels', async () => {
  const { App } = await import('../js/app.js');
  const { captureEditHistory, undoThrough } = await import('../js/project/edit-history.js');
  env = installMiniDom();
  const addr = 1n, notes = new NoteStore('canonical-name', [], { memoryOnly: true });
  const app = Object.assign(Object.create(App.prototype), {
    notes, _undoStack: [], _redoStack: [], _undoLimit: 20, _editHistorySeq: 0,
    backend: { gen: 1 }, symbols: { nameAt: () => null, rename() {} },
    viewer: { setSymbols() {}, invalidate() {} }, updateChrome() {}, syncSymbolsStore() {},
  });
  try {
    notes.setName(addr, 'original label');
    showRename(app, addr);
    const sheet = env.overlays.querySelector('.sheet');
    const input = sheet.querySelector('input');
    const save = sheet.querySelectorAll('button').find(b => b.textContent === '決定');
    const label = 'あ'.repeat(MAX_NAME_LENGTH);
    input.value = label + 'x';
    save.click();
    assert.equal(notes.nameOf(addr), 'original label');
    assert.equal(app._undoStack.length, 0);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    input.value = ' ' + label + ' ';
    save.click();
    assert.equal(notes.nameOf(addr), label);
    assert.equal(app._undoStack.length, 1);
    assert.equal(app._undoStack[0].after, label);
    const history = captureEditHistory(app);
    assert.equal(undoThrough(app, history, 1, () => {}), 1);
    assert.equal(notes.nameOf(addr), 'original label');
    assert.ok(app.redoEdit());
    assert.equal(notes.nameOf(addr), label);
  } finally { notes.dispose(); }
});

it('manual retry waits for the pending notes recovery and its receipt', async () => {
  env = installMiniDom();
  const recovered = Promise.withResolvers(), confirmed = Promise.withResolvers();
  let reads = 0, saves = 0, receipts = 0;
  const notes = {
    dirty:true,needsMirrorSeedRecovery:true,comments:new Map(),nameEntries:()=>[],commentCount:()=>0,
    save() { saves++; return true; },
    confirmPrimarySave() { receipts++; return confirmed.promise; },
  };
  const app = {notes,async _resumePendingDelta(owner) {
    assert.equal(owner,notes);
    reads++;
    await recovered.promise;
    notes.needsMirrorSeedRecovery = false;
    notes.dirty = false;
  }};
  showNotes(app);
  const retry = env.overlays.querySelectorAll('button').find(b=>b.textContent==='保存を再試行');
  retry.click();
  assert.equal(saves,0);
  assert.equal(reads,1);
  assert.equal(receipts,0);
  recovered.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(receipts,1);
  assert.doesNotMatch(env.overlays.textContent,/保存しました/);
  confirmed.resolve(true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(saves,0);
  assert.match(env.overlays.textContent,/保存しました/);
});

// #10290: under load the test's 20ms timer can expire before the receipt
// microtasks even register Sheet.close()'s zero-delay cleanup. Wait for the
// receipt first, then queue behind the cleanup on the same timer queue.
async function finishCommentReceipt() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 0));
}

// Direct comment actions use the same confirmed workspace receipt as the
// ordinary rename action. A queued edit is visible, not durable yet.
for (const mode of ['standalone', 'rename-note', 'delete']) {
  for (const scenario of ['saved', 'failed-retry', 'parked-saved', 'dismissed-saved', 'stale-saved', 'remote-saved', 'receipt-stale']) {
    it('REG-COMMENT-SAVE-RECEIPT ' + mode + ' ' + scenario, async () => {
      env = installMiniDom();
      const addr = 1n, notes = new NoteStore('memo-receipt', [], { memoryOnly: true });
      const undo = [], receipts = [];
      const app = {
        notes, backend: { gen: 1 }, symbols: { nameAt: () => null, rename() {} },
        viewer: { setSymbols() {} }, recordUndo: entry => undo.push(entry),
        workspace: { confirmEditSave: () => new Promise(resolve => receipts.push(resolve)) },
      };
      try {
        notes.setComment(addr, 'original');
        const parent = new Sheet('Parent');
        if (mode === 'rename-note') showRename(app, addr); else showComment(app, addr);
        const child = env.overlays.querySelectorAll('.sheet').find(el => el !== parent.root);
        const memo = child.querySelector('textarea');
        const action = child.querySelectorAll('button').find(b => b.textContent === (mode === 'rename-note' ? 'メモを保存' : mode === 'delete' ? '削除' : '保存'));
        memo.value = 'edited';
        action.click();
        const expected = mode === 'delete' ? null : 'edited';
        assert.equal(notes.comment(addr), expected);
        assert.equal(undo.length, 1);
        assert.equal(receipts.length, 1, 'await a durable receipt, not an accepted mutation');
        assert.equal(child.isConnected, true);
        assert.equal(memo.disabled, true);
        assert.match(child.textContent, /保存中…/);
        action.click();
        assert.equal(receipts.length, 1, 'duplicate clicks do not enqueue another write');
        let unrelated;
        if (scenario === 'parked-saved') assert.equal(closeTopSheet(), true);
        if (scenario === 'dismissed-saved') { closeAllSheets(); unrelated = new Sheet('Other'); }
        if (scenario === 'stale-saved') app.backend.gen++;
        if (scenario === 'remote-saved') notes.setComment(addr, 'other edit');
        receipts[0](scenario === 'failed-retry' ? 'failed' : scenario === 'receipt-stale' ? 'stale' : 'saved');
        // Sheet.close() completes its existing transition on a timer.
        await finishCommentReceipt();
        if (scenario === 'parked-saved') {
          assert.equal(parent.root.isConnected, true);
          assert.equal(parent.root.classList.contains('parked'), false);
          assert.equal(parent.goForward(), true);
          assert.equal(memo.disabled, false);
          assert.match(child.textContent, /保存しました/);
        } else if (scenario === 'dismissed-saved') {
          assert.equal(unrelated.root.isConnected, true);
          assert.equal(unrelated.root.classList.contains('parked'), false);
        } else if (['stale-saved', 'remote-saved', 'receipt-stale'].includes(scenario)) {
          assert.equal(child.isConnected, true);
          assert.match(child.textContent, /この画面では保存結果を確認できません/);
          if (scenario === 'remote-saved') {
            // An unconfirmed receipt alone does not authorize replacing a newer edit.
            action.click();
            assert.match(child.textContent, /他の編集/);
            assert.equal(notes.comment(addr), 'other edit');
            assert.equal(receipts.length, 1);
            assert.equal(undo.length, 1);
            action.click(); // explicitly retry after the conflict warning
            assert.equal(receipts.length, 2);
            assert.equal(notes.comment(addr), expected);
            assert.equal(undo.length, 2);
            assert.deepEqual(undo[1], { type: 'comment', addr, before: 'other edit', after: expected || '' });
            receipts[1]('saved');
            await finishCommentReceipt();
            assert.equal(child.isConnected, mode === 'rename-note');
          }
        } else if (scenario === 'failed-retry') {
          assert.equal(child.isConnected, true);
          assert.equal(memo.disabled, false);
          assert.match(child.textContent, /保存できていません/);
          action.click();
          assert.equal(receipts.length, 2);
          assert.equal(undo.length, 1, 'retry does not create a duplicate history entry');
          receipts[1]('saved');
          await finishCommentReceipt();
          assert.equal(child.isConnected, mode === 'rename-note');
        } else {
          assert.equal(child.isConnected, mode === 'rename-note');
          if (mode === 'rename-note') assert.match(child.textContent, /保存しました/);
        }
      } finally { notes.dispose(); }
    });
  }
}

// The primary can reject a local draft without replacing its live text. An
// explicit retry later commits over the peer's canonical text. No undo entry
// is earned until that retry is confirmed (including a mirror-only failure).
for (const mode of ['standalone','rename-note','delete']) {
  for (const failure of ['primary','mirror','mirror-change','mirror-reopen']) {
    it('REG-COMMENT-CANONICAL-RETRY ' + mode + ' ' + failure, async () => {
      env=installMiniDom();
      const addr=1n, notes=new NoteStore('canonical-peer-retry',[],{memoryOnly:true});
      let canonical='original';
      notes.confirmedComment=()=>canonical;
      const undo=[], receipts=[], primaryReceipts=[];
      notes.confirmPrimarySave=()=>new Promise(resolve=>primaryReceipts.push(resolve));
      const app={notes,backend:{gen:1},symbols:{nameAt:()=>null,rename(){}},viewer:{setSymbols(){}},
        recordUndo:e=>undo.push(e),workspace:{confirmEditSave:()=>new Promise(resolve=>receipts.push(resolve))}};
      try {
        notes.setComment(addr,'original');
        if(mode==='rename-note')showRename(app,addr);else showComment(app,addr);
        const child=env.overlays.querySelector('.sheet'), memo=child.querySelector('textarea');
        const action=child.querySelectorAll('button').find(b=>b.textContent===(mode==='rename-note'?'メモを保存':mode==='delete'?'削除':'保存'));
        memo.value='my draft';
        const after=mode==='delete'?'':'my draft';
        action.click();
        assert.equal(undo.length,1);
        canonical='peer committed';
        notes.lastSaveError={code:'NOTES_COMMENT_CONFLICT'};
        receipts[0]('failed');
        await Promise.resolve();await Promise.resolve();
        assert.equal(notes.comment(addr)||'',after,'conflict preserves the local draft');
        assert.match(child.textContent,/確定済みのメモを上書き/,'explicit retry warns before replacing peer text');
        // Retry after observing the conflict, but fail one more time.
        action.click();
        assert.equal(undo.length,1,'no peer overwrite history for an unconfirmed write');
        const primaryCommitted=failure.startsWith('mirror');
        if(primaryCommitted)canonical=after;
        else notes.lastSaveError={code:'NOTES_COMMENT_CONFLICT'};
        assert.equal(primaryReceipts.length,1,'capture exactly this retry primary receipt');
        primaryReceipts[0](primaryCommitted);
        receipts[1]('failed');
        await finishCommentReceipt();
        assert.equal(undo.length,primaryCommitted?2:1,'primary commit earns history even when mirror fails');
        assert.match(child.textContent,/保存できていません/,'mirror failure must not claim whole-workspace success');
        let currentChild=child;
        const changed=failure==='mirror-change'||failure==='mirror-reopen';
        if(failure==='mirror-reopen'){
          closeAllSheets();
          if(mode==='rename-note')showRename(app,addr);else showComment(app,addr);
          currentChild=env.overlays.querySelector('.sheet');
        }
        const finalText=changed?'another explicit edit':after;
        if(changed){
          currentChild.querySelector('textarea').value=finalText;
          currentChild.querySelectorAll('button').find(b=>b.textContent===(mode==='rename-note'?'メモを保存':'保存')).click();
          assert.equal(undo.length,3,'peer overwrite survives changed edit or reopened sheet');
        }else{
          action.click();
          assert.equal(undo.length,primaryCommitted?2:1,'no duplicate history on retry');
        }
        canonical=finalText;
        if(failure==='primary') primaryReceipts[1](true);
        receipts[2]('saved');
        await finishCommentReceipt();
        assert.deepEqual(undo,[{type:'comment',addr,before:'original',after},{type:'comment',addr,before:'peer committed',after},
          ...(changed?[{type:'comment',addr,before:after,after:finalText}]:[])]);
        assert.equal(currentChild.isConnected,mode==='rename-note');
      }finally{notes.dispose();}
    });
  }
}

// Ordinary comment history may be accepted in memory before the primary
// IndexedDB transaction completes. Undo/Redo must move only upon receipt.
for (const direction of ['undo','redo']) {
  for (const scenario of ['committed','pending-signature','queued-comment','already-applied','quota','peer-conflict','scope-switch','known-stale','cancel-draft','retry-after-quota']) {
    it('REG-COMMENT-UNDO-RECEIPT ' + direction + ' ' + scenario, async () => {
      const { App } = await import('../js/app.js');
      env=installMiniDom();
      const addr=1n, expected=direction==='undo'?'edited':'original', target=direction==='undo'?'original':'edited';
      let durable=scenario==='cancel-draft'?target:expected, revision=1, writes=0, finish;
      const idb={
        loadStore:async()=>({found:true,entries:{names:new Map(),comments:new Map([['1',durable]]),vars:new Map(),types:new Map()},
          tombstones:new Map(),meta:{revision,generation:'memo',structs:[]},commentRevisions:new Map([['1',revision]])}),
        putDelta(_id,_kind,_key,value){
          writes++;
          if(_key==='2')return Promise.resolve({revision:++revision,commentFenceRevision:0});
          return new Promise((resolve,reject)=>{finish=ok=>{
            if(ok==='quota')reject(Object.assign(new Error('quota'),{name:'QuotaExceededError'}));
            else if(ok==='peer'){durable='peer text';revision++;resolve({revision,commentFenceRevision:0,commentConflict:true});}
            else{durable=value;revision++;resolve({revision,commentFenceRevision:0});}
          };});
        },
        flush(){},
      };
      const notes=new NoteStore('memo-history-receipt',[],{idb,storage:null,enableSync:false});
      const entry={type:'comment',addr,before:'original',after:'edited'};
      const app=Object.assign(Object.create(App.prototype),{
        notes, backend:{gen:1}, _undoStack:direction==='undo'?[entry]:[], _redoStack:direction==='redo'?[entry]:[],
        _undoLimit:20,_editHistorySeq:0,_notifyUndoStateChanged(){},viewer:{invalidate(){}},updateChrome(){},
      });
      const from=direction==='undo'?app._undoStack:app._redoStack, to=direction==='undo'?app._redoStack:app._undoStack;
      let other;
      try {
        await notes.hydrateFromIdb();
        assert.equal(notes.confirmedComment(addr),scenario==='cancel-draft'?target:expected);
        if(scenario==='cancel-draft'){
          notes.setComment(addr,expected,{save:false});
          assert.equal(notes.comment(addr),expected);
          assert.equal(notes.confirmedComment(addr),target);
        }
        if(scenario==='pending-signature'){
          notes.types.set('0x10','int sig(void)');
          notes.markTypeEdited('0x10');
        }
        if(scenario==='already-applied'){
          durable=target;revision++;await notes.hydrateFromIdb();
          assert.equal(await app[direction+'Edit'](),true);
          assert.equal(writes,0,'a committed replay must not write its target twice');
          assert.deepEqual(from,[]);assert.deepEqual(to,[entry]);
          return;
        }
        if(scenario==='known-stale'){
          durable='known peer';revision++;await notes.hydrateFromIdb();
          assert.equal(app[direction+'Edit'](),false);
          assert.equal(writes,0);
          assert.deepEqual(from,[entry]);assert.deepEqual(to,[]);
          assert.equal(notes.comment(addr),'known peer');
          return;
        }
        const receipt=app[direction+'Edit']();
        assert.ok(receipt instanceof Promise,'queued acceptance is not primary success');
        await Promise.resolve();await Promise.resolve();
        assert.equal(writes,1);
        assert.deepEqual(from,[entry]);assert.deepEqual(to,[]);
        assert.equal(durable,scenario==='cancel-draft'?target:expected);
        if(scenario==='scope-switch'){
          app.clearUndoHistory();
          other=new NoteStore('replacement',[],{memoryOnly:true});
          other.setComment(addr,'replacement memo');app.notes=other;app.backend.gen++;
        }
        if(scenario==='queued-comment')notes.setComment(2n,'unrelated edit');
        finish(scenario==='quota'||scenario==='retry-after-quota'?'quota':scenario==='peer-conflict'?'peer':'committed');
        const ok=await receipt;
        if(scenario==='scope-switch'){
          assert.equal(ok,false);
          assert.equal(other.comment(addr),'replacement memo');
          assert.deepEqual(app._undoStack,[]);assert.deepEqual(app._redoStack,[]);
        }else if(scenario==='committed'||scenario==='cancel-draft'||scenario==='pending-signature'||scenario==='queued-comment'){
          if(scenario==='pending-signature'){
            assert.equal(notes.dirty,true);
            assert.equal(await notes.confirmPrimarySave(),false,'the unrelated signature still needs its own save');
          }
          assert.equal(ok,true);assert.equal(durable,target);
          assert.deepEqual(from,[]);assert.deepEqual(to,[entry]);
        }else{
          assert.equal(ok,false);assert.deepEqual(from,[entry]);assert.deepEqual(to,[]);
          assert.equal(durable,scenario==='peer-conflict'?'peer text':expected);
          assert.match(env.overlays.textContent,/履歴は移動していません/);
          if(scenario==='retry-after-quota'){
            assert.equal(notes.comment(addr),target,'failed replay draft retained');
            assert.equal(notes.confirmedComment(addr),expected,'primary remains the exact predecessor');
            const retried=app[direction+'Edit']();
            await Promise.resolve();await Promise.resolve();
            assert.equal(writes,2);
            finish('committed');
            assert.equal(await retried,true);
            assert.equal(durable,target);
            assert.deepEqual(from,[]);assert.deepEqual(to,[entry]);
          }
        }
      }finally{notes.dispose();other?.dispose();}
    });
  }
}

// REG-COMMENT-SCOPED-RECEIPT (#10285): a second key may invalidate
// workspace confirmation without invalidating the first edit's history.
it('confirmed peer overwrite earns history despite another queued comment',async()=>{
  env=installMiniDom();
  let revision=1;
  const idb={
    loadStore:async()=>({found:true,entries:{comments:new Map([['1','peer']])},
      meta:{revision,structs:[]},commentRevisions:new Map([['1',revision]])}),
    putDelta:async()=>({revision:++revision,commentFenceRevision:0}),
  };
  const notes=new NoteStore('queued-peer-retry',[],{idb,storage:null,enableSync:false});
  const undo=[];
  const app={notes,backend:{gen:1},recordUndo:entry=>undo.push(entry),
    workspace:{confirmEditSave:async()=> 'failed'}};
  try{
    await notes.hydrateFromIdb();
    notes.setComment(1n,'draft',{save:false});
    notes.lastSaveError={code:'NOTES_COMMENT_CONFLICT'};
    showComment(app,1n);
    const child=env.overlays.querySelector('.sheet');
    child.querySelectorAll('button').find(b=>b.textContent==='保存').click();
    assert.equal(undo.length,0);
    notes.setComment(2n,'independent');
    await notes.flush();
    assert.equal(notes.confirmedComment(1n),'draft');
    assert.deepEqual(undo,[{type:'comment',addr:1n,before:'peer',after:'draft'}]);
    assert.match(child.textContent,/保存できていません/);
  }finally{notes.dispose();}
});

for (const mode of ['standalone','delete','rename-note','rename-both']) {
  it('does not overwrite another edit that arrived while the memo sheet was open: '+mode, () => {
    env=installMiniDom();
    const addr=7n,notes=new NoteStore('draft-race',[],{memoryOnly:true});
    const history=[],app={notes,backend:{gen:1},symbols:{nameAt:()=>null,rename(){}},viewer:{setSymbols(){}},recordUndo:r=>history.push(r)};
    try {
      notes.setComment(addr,'first');
      if(mode.startsWith('rename-'))showRename(app,addr);else showComment(app,addr);
      const sheet=env.overlays.querySelector('.sheet'),memo=sheet.querySelector('textarea');
      memo.value='my pending edit';
      if(mode==='rename-both')sheet.querySelector('input').value='my_name';
      notes.setComment(addr,'other saved edit');
      const label=({'standalone':'保存','delete':'削除','rename-note':'メモを保存','rename-both':'決定'})[mode];
      const button=sheet.querySelectorAll('button').find(b=>b.textContent===label);
      button.click();
      assert.equal(notes.comment(addr),'other saved edit');
      assert.equal(memo.value,'my pending edit');
      assert.equal(notes.nameOf(addr)||'','');
      assert.equal(history.length,0);
      assert.match(sheet.textContent,/他の編集/);
      button.click();
      assert.equal(notes.comment(addr)||'',mode==='delete'?'':'my pending edit');
      assert.equal(history.find(e=>e.type==='comment')?.before,'other saved edit');
    } finally { notes.dispose(); }
  });
}

for (const mode of ['standalone', 'rename-note']) {
  it('retrying a rejected local save does not mistake the live draft for a peer edit: ' + mode, () => {
    env = installMiniDom();
    const addr = 7n, notes = new NoteStore('failed-local', [], {storage:null,enableSync:false});
    const app = {notes, backend:{gen:1}, symbols:{nameAt:()=>null, rename(){}}, viewer:{setSymbols(){}}};
    try {
      if (mode === 'rename-note') showRename(app, addr); else showComment(app, addr);
      const sheet = env.overlays.querySelector('.sheet'), memo = sheet.querySelector('textarea');
      const button = sheet.querySelectorAll('button').find(b=>b.textContent === (mode==='rename-note'?'メモを保存':'保存'));
      for (const draft of ['draft one','draft two']) {
        memo.value = draft;
        button.click();
        assert.equal(notes.comment(addr),draft);
        assert.ok(notes.lastSaveError);
        assert.doesNotMatch(sheet.textContent,/他の編集/);
      }
    } finally { notes.dispose(); }
  });
}
