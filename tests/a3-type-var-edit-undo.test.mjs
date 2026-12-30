import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { createTypeEditPopoverController, renderTypeEditPopover } from '../js/ui/type-edit-popover.js';
import { App } from '../js/app.js';
import { NoteStore } from '../js/names.js';

function makeFakeElement(tag, ownerDoc) {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    ownerDocument: ownerDoc,
    children: [],
    parentNode: null,
    style: {},
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    type: '',
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === ownerDoc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
    },
    setAttribute(k, v) { attrs.set(String(k), String(v)); },
    getAttribute(k) { return attrs.get(String(k)) ?? null; },
    append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') this.appendChild(n); } },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains?.(node));
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
      opts?.signal?.addEventListener?.('abort', () => {
        const arr = listeners.get(type);
        if (arr) {
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        }
      });
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
    },
    querySelector(sel) {
      const clsMatch = /^\.([A-Za-z0-9_-]+)$/.exec(sel);
      if (clsMatch) {
        const targetCls = clsMatch[1];
        const visit = (node) => {
          if (node !== this && String(node.className || '').split(/\s+/).includes(targetCls)) return node;
          for (const c of node.children || []) {
            const hit = visit(c);
            if (hit) return hit;
          }
          return null;
        };
        return visit(this);
      }
      return null;
    },
    focus() { ownerDoc.activeElement = this; },
  };
  return el;
}

function makeFakeDoc() {
  const doc = {
    body: null,
    activeElement: null,
    listeners: new Map(),
    createElement(tag) { return makeFakeElement(tag, doc); },
    addEventListener(type, fn, opts) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(fn);
      opts?.signal?.addEventListener?.('abort', () => {
        const arr = doc.listeners.get(type);
        if (arr) {
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        }
      });
    },
  };
  doc.body = makeFakeElement('body', doc);
  doc.documentElement = doc.body;
  doc.getElementById = () => doc.body;
  doc.querySelector = () => null;
  doc.dispatchEvent = () => true;
  return doc;
}

test('A3-01: openTypeEditPopover shows inferred signature when notes.types is unregistered and deletes key on Undo', () => {
  const notes = new NoteStore('test-a3-01', [], { storage: null, enableSync: false });
  const cache = new Map([
    ['0x100000490', 'void _apply_damage(int64_t a1, int32_t a2) {\n  return;\n}'],
  ]);
  const app = {
    notes,
    symbols: { nameAt: (va) => (BigInt(va) === 0x100000490n ? '_apply_damage' : null) },
    _pseudocodeCache: cache,
  };
  const wb = new V6Workbench(app);
  wb.openTypeEditPopover({ va: 0x100000490n });
  const st = wb.typeEditController.getState();
  assert.equal(st.draftText, 'void _apply_damage(int64_t a1, int32_t a2)');
  assert.equal(st.target.persistedType, null);

  wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1, int32_t a2)');
  const commitRes = wb.typeEditController.commit();
  assert.equal(commitRes.ok, true);
  assert.equal(commitRes.transaction.beforeType, null);
  assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1, int32_t a2)');

  const undoRes = wb.undoTypeEdit();
  assert.equal(undoRes.ok, true);
  assert.equal(notes.types.has('0x100000490'), false, 'unregistered entry must be deleted on Undo rather than storing dummy string');
  wb.dispose();
});

test('A3-02: renderTypeEditPopover Apply closes the popover on successful commit', () => {
  const doc = makeFakeDoc();
  const ctrl = createTypeEditPopoverController();
  ctrl.openForTarget({
    kind: 'function',
    va: '0x100000490',
    name: '_apply_damage',
    currentType: 'void _apply_damage(int64_t a1)',
    persistedType: null,
  });
  let closedCount = 0;
  const view = renderTypeEditPopover(ctrl, {
    document: doc,
    container: doc.body,
    debounceMs: 0,
    onClose: () => { closedCount += 1; },
  });
  const input = view.element.querySelector('.hex-type-edit-input');
  input.value = 'int32_t _apply_damage(int64_t a1)';
  input.dispatchEvent({ type: 'input', target: input });
  const applyBtn = view.element.querySelector('.hex-btn-apply');
  applyBtn.dispatchEvent({ type: 'click' });
  assert.equal(ctrl.getState().open, false);
  assert.equal(closedCount, 1);
  view.destroy();
});

test('A3-03: unified chronological Undo/Redo orders type edits, renames, and local var renames via _seq', () => {
  const prevDoc = globalThis.document;
  globalThis.document = makeFakeDoc();
  try {
  const notes = new NoteStore('test-a3-03', [], { storage: null, enableSync: false });
  const app = Object.assign(Object.create(App.prototype), {
    notes,
    symbols: { rename() {} },
    _undoStack: [],
    _redoStack: [],
    _undoLimit: 20,
    _applyingUndo: false,
    _editHistorySeq: 0,
    syncSymbolsStore() {},
    updateChrome() {},
  });
  const wb = new V6Workbench(app);
  app.v6 = wb;

  // 1. Type edit (Y)
  wb.openTypeEditPopover({ va: 0x100000490n, name: '_apply_damage' });
  wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1)');
  assert.equal(wb.typeEditController.commit().ok, true);
  const seqType = wb.typeTx.undoStack[0]._seq;

  // 2. Function rename (N)
  notes.setName(0x100000490n, 'hero_apply_damage');
  app.recordUndo({ type: 'name', addr: 0x100000490n, before: '', after: 'hero_apply_damage' });
  const seqName = app._undoStack[0]._seq;

  // 3. Local variable rename (var)
  notes.setVarName(0x100000490n, 'a1', 'target_entity');
  app.recordUndo({ type: 'var', addr: 0x100000490n, varKey: 'a1', before: '', after: 'target_entity' });
  const seqVar = app._undoStack[1]._seq;

  assert.ok(seqType < seqName && seqName < seqVar, 'monotonic _seq must preserve chronological order');
  assert.equal(notes.varName(0x100000490n, 'a1'), 'target_entity');

  // Undo 1: var rename
  assert.equal(app.undoEdit(), true);
  assert.equal(notes.varName(0x100000490n, 'a1'), null);
  // Undo 2: function rename
  assert.equal(app.undoEdit(), true);
  assert.equal(notes.nameOf(0x100000490n), null);
  // Undo 3: type edit
  assert.equal(wb.undoTypeEdit().ok, true);
  assert.equal(notes.types.has('0x100000490'), false);

  // Redo 1: type edit (smallest _seq first)
  assert.equal(wb.redoTypeEdit().ok, true);
  assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1)');
  // Redo 2: function rename
  assert.equal(app.redoEdit(), true);
  assert.equal(notes.nameOf(0x100000490n), 'hero_apply_damage');
  // Redo 3: var rename
  assert.equal(app.redoEdit(), true);
  assert.equal(notes.varName(0x100000490n, 'a1'), 'target_entity');

  wb.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('A3-04: local/param variable type edit uses funcAddr:varKey in notes.types and deletes on Undo', () => {
  const notes = new NoteStore('test-a3-04', [], { storage: null, enableSync: false });
  const events = [];
  const wb = new V6Workbench(
    { notes, _pseudocodeCache: new Map() },
    { dispatchEvent: (name, detail) => events.push({ name, detail: detail ?? name?.detail }) },
  );
  const funcDec = 0x100000490n.toString();
  const notesKey = `${funcDec}:a1`;
  wb.openTypeEditPopover({
    va: 0x100000490n,
    kind: 'param',
    varKey: 'a1',
    name: 'target_entity',
    notesKey,
  });
  wb.typeEditController.setDraft('struct Entity *');
  assert.equal(wb.typeEditController.commit().ok, true);
  assert.equal(notes.typeOf(0x100000490n, 'a1'), 'struct Entity *');
  assert.equal(events.at(-1)?.detail?.addr, '0x100000490');

  assert.equal(wb.undoTypeEdit().ok, true);
  assert.equal(notes.typeOf(0x100000490n, 'a1'), null);
  wb.dispose();
});

test('A3-05: product-base.js wires touch undo/redo buttons with 44px touch target CSS', () => {
  const pb = fs.readFileSync('js/ui/product-base.js', 'utf8');
  const css = fs.readFileSync('css/shell.css', 'utf8');
  assert.match(pb, /ui-chrome-undo/);
  assert.match(pb, /ui-chrome-redo/);
  assert.match(css, /\.ui-chrome-undo/);
  assert.match(css, /\.ui-chrome-redo/);
  assert.match(css, /min-height:\s*var\(--ui-touch\)/);
});

test('A3-06: QA P0 repro — type edit -> global Undo -> var edit -> reopen type popover -> internal Redo is disabled & cannot resurrect stale type', () => {
  const prevDoc = globalThis.document;
  globalThis.document = makeFakeDoc();
  try {
    const notes = new NoteStore('test-a3-06', [], { storage: null, enableSync: false });
    const app = Object.assign(Object.create(App.prototype), {
      notes,
      symbols: { rename() {} },
      _undoStack: [],
      _redoStack: [],
      _undoLimit: 20,
      _applyingUndo: false,
      _applyingTypeTx: false,
      _editHistorySeq: 0,
      syncSymbolsStore() {},
      updateChrome() {},
    });
    const wb = new V6Workbench(app);
    app.v6 = wb;

    // 1. Type edit (with pin)
    wb.openTypeEditPopover({ va: 0x100000490n, name: '_apply_damage' });
    wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1)');
    wb.typeEditController.togglePinned(true);
    assert.equal(wb.typeEditController.commit().ok, true);
    assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1)');
    assert.equal(wb.pinnedMasks['0x100000490'], 1);

    // 2. Global Undo via app.undoEdit()
    assert.equal(app.undoEdit(), true);
    assert.equal(notes.types.has('0x100000490'), false);
    assert.equal(wb.pinnedMasks['0x100000490'], undefined);
    assert.equal(app.canRedoEdit(), true);

    // 3. New variable edit via recordUndo -> must atomically discard ALL redo
    notes.setVarName(0x100000490n, 'a1', 'target_hp');
    app.recordUndo({ type: 'var', addr: 0x100000490n, varKey: 'a1', before: '', after: 'target_hp' });
    assert.equal(app.canRedoEdit(), false);

    // 4. Reopen type popover and attempt internal Redo
    wb.openTypeEditPopover({ va: 0x100000490n, name: '_apply_damage' });
    assert.equal(wb.typeEditController.getState().canRedo, false, 'popover canRedo must be false after branching edit');
    const redoRes = wb.typeEditController.redo();
    assert.equal(redoRes.ok, false);
    assert.equal(notes.types.has('0x100000490'), false, 'notes.types must remain unregistered');
    assert.equal(wb.pinnedMasks['0x100000490'], undefined, 'pinnedMasks must remain unset');
    assert.equal(notes.varName(0x100000490n, 'a1'), 'target_hp', 'var rename must remain intact');

    wb.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('A3-07: mixed type / var / comment / patch / name edits undo & redo in exact chronological order via app.undoEdit/redoEdit', () => {
  const prevDoc = globalThis.document;
  globalThis.document = makeFakeDoc();
  try {
    const notes = new NoteStore('test-a3-07', [], { storage: null, enableSync: false });
    const patchMap = new Map();
    const patches = {
      add(off, before, after, meta) { patchMap.set(off.toString(), { before, after, meta }); },
      remove(off) { patchMap.delete(off.toString()); },
      get size() { return patchMap.size; },
    };
    const app = Object.assign(Object.create(App.prototype), {
      notes,
      patches,
      store: { set() {} },
      symbols: { rename() {} },
      _undoStack: [],
      _redoStack: [],
      _undoLimit: 20,
      _applyingUndo: false,
      _applyingTypeTx: false,
      _editHistorySeq: 0,
      syncSymbolsStore() {},
      updateChrome() {},
    });
    const wb = new V6Workbench(app);
    app.v6 = wb;

    // 1. Type edit
    wb.openTypeEditPopover({ va: 0x100000490n, name: '_apply_damage' });
    wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1)');
    wb.typeEditController.commit();
    // 2. Var rename
    notes.setVarName(0x100000490n, 'a1', 'dmg');
    app.recordUndo({ type: 'var', addr: 0x100000490n, varKey: 'a1', before: '', after: 'dmg' });
    // 3. Comment
    notes.setComment(0x100000490n, 'damage calc');
    app.recordUndo({ type: 'comment', addr: 0x100000490n, before: '', after: 'damage calc' });
    // 4. Patch
    const b0 = new Uint8Array([0x1f, 0x20, 0x03, 0xd5]);
    const b1 = new Uint8Array([0x00, 0x00, 0x80, 0xd2]);
    patches.add(0x490n, b0, b1, { addr: 0x100000490n });
    app.recordUndo({ type: 'patch', offset: 0x490n, before: b0, after: b1, meta: { addr: 0x100000490n } });

    // Undo in reverse order: patch -> comment -> var -> type
    assert.equal(app.undoEdit(), true);
    assert.equal(patchMap.size, 0);
    assert.equal(notes.comment(0x100000490n), 'damage calc');

    assert.equal(app.undoEdit(), true);
    assert.equal(notes.comment(0x100000490n), null);
    assert.equal(notes.varName(0x100000490n, 'a1'), 'dmg');

    assert.equal(app.undoEdit(), true);
    assert.equal(notes.varName(0x100000490n, 'a1'), null);
    assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1)');

    assert.equal(app.undoEdit(), true);
    assert.equal(notes.types.has('0x100000490'), false);
    assert.equal(app.canUndoEdit(), false);

    // Redo in forward order: type -> var -> comment -> patch
    assert.equal(app.redoEdit(), true);
    assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1)');
    assert.equal(app.redoEdit(), true);
    assert.equal(notes.varName(0x100000490n, 'a1'), 'dmg');
    assert.equal(app.redoEdit(), true);
    assert.equal(notes.comment(0x100000490n), 'damage calc');
    assert.equal(app.redoEdit(), true);
    assert.equal(patchMap.size, 1);
    assert.equal(app.canRedoEdit(), false);

    wb.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('A3-08: clearUndoHistory on binary/slice switch clears both stacks; invalid type commit does not pollute history', () => {
  const notes = new NoteStore('test-a3-08', [], { storage: null, enableSync: false });
  const app = Object.assign(Object.create(App.prototype), {
    notes,
    _undoStack: [],
    _redoStack: [],
    _undoLimit: 20,
    _applyingUndo: false,
    _applyingTypeTx: false,
    _editHistorySeq: 0,
    updateChrome() {},
  });
  const wb = new V6Workbench(app);
  app.v6 = wb;

  wb.openTypeEditPopover({ va: 0x100000490n, name: '_apply_damage' });
  wb.typeEditController.setDraft('<<<invalid>>>;');
  const badRes = wb.typeEditController.commit();
  assert.equal(badRes.ok, false);
  assert.equal(app.canUndoEdit(), false);
  assert.equal(notes.types.size, 0);

  wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1)');
  assert.equal(wb.typeEditController.commit().ok, true);
  assert.equal(app.canUndoEdit(), true);

  app.clearUndoHistory();
  assert.equal(app.canUndoEdit(), false);
  assert.equal(app.canRedoEdit(), false);
  assert.equal(wb.typeTx.canUndo(), false);
  assert.equal(wb.typeTx.canRedo(), false);
  wb.dispose();
});

test('history picker restores selected unnamed edit, refuses stale selection, and compensates a middle conflict', async () => {
  const {captureEditHistory, undoThrough} = await import('../js/project/edit-history.js');
  const app=Object.assign(Object.create(App.prototype),{_undoStack:[],_redoStack:[],_undoLimit:20,_editHistorySeq:0,_notifyUndoStateChanged(){}});
  const state=new Map();
  app.notes={comment:addr=>state.get(Number(addr))};
  app._applyUndoEntry=(entry,dir)=>{ if (entry.blocked && dir==='undo')return false; state.set(entry.addr,dir==='undo'?entry.before:entry.after);return true; };
  for (let i=1;i<=3;i++) {app.recordUndo({type:'comment',addr:i,before:'',after:'updated'});state.set(i,'updated');}
  const first=captureEditHistory(app), guard=()=>{};
  assert.equal(undoThrough(app,first,2,guard),2);
  assert.deepEqual([...state.values()],['updated','','']);
  assert.throws(()=>undoThrough(app,first,1,guard),{code:'HEX_HISTORY_CHANGED'});
  assert.ok(app.redoEdit());assert.ok(app.redoEdit());
  const conflict=captureEditHistory(app);conflict[1].entry.blocked=true;
  assert.throws(()=>undoThrough(app,conflict,3,guard),{code:'HEX_UNDO_CONFLICT'});
  assert.deepEqual([...state.values()],['updated','updated','updated']);
  assert.equal(app._undoStack.length,3);assert.equal(app._redoStack.length,0);
  assert.throws(()=>undoThrough(app,conflict,2,()=>{throw new Error('file changed');}),/file changed/);
});

test('bulk history preflights the whole annotation chain and refuses stale or unsupported ranges without mutation', async () => {
  const { captureEditHistory, undoThrough } = await import('../js/project/edit-history.js');
  let value='current', calls=0;
  const app=Object.assign(Object.create(App.prototype),{
    _undoStack:[],_redoStack:[],_undoLimit:20,_editHistorySeq:0,_notifyUndoStateChanged(){},
    notes:{comment:()=>value},
    _applyUndoEntry(entry,dir){ calls++; value=dir==='undo'?entry.before:entry.after;return true; },
  });
  const add=(before,after)=>app.recordUndo({type:'comment',addr:1n,before,after});
  app._undoStack.push({type:'unsupported-metadata',_seq:0});
  add('','middle');add('middle','current');
  const captured=captureEditHistory(app), guard=()=>{};
  assert.throws(()=>undoThrough(app,captured,3,guard),{code:'HEX_HISTORY_SINGLE_STEP'});
  assert.equal(calls,0);assert.equal(app._undoStack.length,3);
  value='changed separately';
  assert.throws(()=>undoThrough(app,captured,2,guard),{code:'HEX_UNDO_CONFLICT'});
  assert.equal(calls,0);assert.equal(value,'changed separately');
  value='current';
  assert.equal(undoThrough(app,captured,2,guard),2);assert.equal(value,'');assert.equal(calls,2);
  assert.equal(app._undoStack.length,1);
});

test('bulk history does not compensate a stale document into a replacement workspace', async () => {
  const { captureEditHistory, undoThrough } = await import('../js/project/edit-history.js');
  let value='new', writes=0;
  const replacementNotes={comment:()=> 'other document'},replacementUndo=[],replacementRedo=[];
  const app=Object.assign(Object.create(App.prototype),{
    _undoStack:[],_redoStack:[],_undoLimit:20,_editHistorySeq:0,_notifyUndoStateChanged(){},
    notes:{comment:()=>value},
    _applyUndoEntry(entry,dir){writes++;value=entry.before;return true},
  });
  app.recordUndo({type:'comment',addr:4n,before:'old',after:'new'});
  app._notifyUndoStateChanged=()=>{app.notes=replacementNotes;app._undoStack=replacementUndo;app._redoStack=replacementRedo;};
  assert.throws(()=>undoThrough(app,captureEditHistory(app),1,()=>{}),{code:'HEX_HISTORY_CHANGED'});
  assert.equal(writes,1);assert.deepEqual(replacementUndo,[]);assert.deepEqual(replacementRedo,[]);
  assert.equal(app.notes.comment(),'other document');
});

test('bulk history never overwrites a replacement row inserted by a synchronous observer', async () => {
  const { captureEditHistory, undoThrough } = await import('../js/project/edit-history.js');
  const values=new Map([[1n,'one'],[2n,'two']]);
  const app=Object.assign(Object.create(App.prototype),{
    _undoStack:[],_redoStack:[],_undoLimit:20,_editHistorySeq:0,_notifyUndoStateChanged(){},
    notes:{comment:addr=>values.get(addr)},
    _applyUndoEntry(entry,dir){values.set(entry.addr,dir==='undo'?entry.before:entry.after);return true;},
  });
  for(const [addr,after] of values) app.recordUndo({type:'comment',addr,before:'',after});
  const late={type:'comment',addr:3n,before:'',after:'late'};
  app._notifyUndoStateChanged=()=>{app._undoStack.push(late);values.set(3n,'late');};
  assert.throws(()=>undoThrough(app,captureEditHistory(app),2,()=>{}),{code:'HEX_HISTORY_PARTIAL'});
  assert.equal(app._undoStack.at(-1),late);assert.equal(values.get(3n),'late');
});

test('bulk annotation undo handles exceptions before and after stack commit without overwriting a competing value', async () => {
  const { captureEditHistory, undoThrough } = await import('../js/project/edit-history.js');
  for(const outcome of ['write then throw','notify then throw','competing value']){
    let value='B', error=new Error('interrupted');
    const app=Object.assign(Object.create(App.prototype),{
      _undoStack:[],_redoStack:[],_undoLimit:20,_editHistorySeq:0,_notifyUndoStateChanged(){},
      notes:{comment:()=>value},
      _applyUndoEntry(entry,dir){
        if(dir==='redo'){value=entry.after;return true;}
        value=outcome==='competing value'?'independent':entry.before;
        if(outcome==='write then throw')throw error;
        return true;
      },
    });
    app.recordUndo({type:'comment',addr:1n,before:'A',after:'B'});
    if(outcome==='notify then throw') app._notifyUndoStateChanged=()=>{throw error};
    const run=()=>undoThrough(app,captureEditHistory(app),1,()=>{});
    if(outcome==='competing value'){
      assert.throws(run,{code:'HEX_HISTORY_PARTIAL'});assert.equal(value,'independent');
    }else{
      assert.throws(run,e=>e===error);assert.equal(value,'B');assert.equal(app._undoStack.length,1);assert.equal(app._redoStack.length,0);
    }
  }
});
