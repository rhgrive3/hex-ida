// PR #9993: saved user fields, JSON metadata and download lifecycle only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TypeStore } from '../js/types-legacy.js';
import {
  exportHexDbDeltaBundle as exportSettings,
  importHexDbDeltaBundle as importSettings,
  renderExportInteropModal,
} from '../js/ui/export-interop.js';

function noteStore() {
  return {
    structs: [{ name: 'Prefs', members: [] }],
    save() { this.saved = JSON.stringify(this.structs); return true; },
  };
}

test('368 user-entered type aliases keep the expected field width after reopening', () => {
  const groups = [
    [1, ['int8_t', 'uint8_t', 'char', 'signed char', 'unsigned char', '_Bool']],
    [2, ['int16_t', 'uint16_t', 'short', 'signed short', 'unsigned short']],
    [4, ['int32_t', 'uint32_t', 'int', 'signed int', 'unsigned int']],
    [8, ['int64_t', 'uint64_t', 'long', 'unsigned long', 'long long', 'unsigned long long',
      'size_t', 'ssize_t', 'uintptr_t', 'intptr_t', 'ptrdiff_t', 'short *', 'Unknown']],
  ];
  for (const [width, aliases] of groups) {
    for (const alias of aliases) {
      for (const type of [alias, '  const ' + alias + '  ']) {
        const notes = noteStore();
        new TypeStore(notes).setMember('Prefs', 3, { type, name: 'setting' });
        const restored = new TypeStore({ structs: JSON.parse(notes.saved) });
        assert.equal(restored.get('Prefs').size, 3 + width, type);
        assert.equal(restored.memberAt('Prefs', 3).size, width, type);
        assert.equal(restored.memberAt('Prefs', 3 + width), null, type);
      }
    }
  }
});

test('368 unfamiliar setting type names survive reopening without losing an explicit width', () => {
  for (const type of ['PaletteChoice', '  表示モード  ', 'shorter']) {
    for (const size of [undefined, 3]) {
      const notes = noteStore();
      const store = new TypeStore(notes);
      store.setMember('Prefs', 4, { name: 'theme', type: 'int16' });
      store.setMember('Prefs', 4, size == null ? { type } : { type, size });
      const reopened = noteStore();
      reopened.structs = JSON.parse(notes.saved);
      new TypeStore(reopened).setMember('Prefs', 4, { name: 'palette' });
      const restored = new TypeStore({ structs: JSON.parse(reopened.saved) });
      const expected = size ?? 8;
      const field = restored.memberAt('Prefs', 4);
      assert.equal(field.type, type);
      assert.equal(field.name, 'palette');
      assert.equal(field.size, expected);
      assert.equal(restored.memberAt('Prefs', 3 + expected), field);
      assert.equal(restored.memberAt('Prefs', 4 + expected), null);
      assert.equal(restored.get('Prefs').size, 4 + expected);
    }
  }
});

test('368 explicit width survives a rename; omitted width recomputes and failed saves remain visible', () => {
  const notes = noteStore();
  const store = new TypeStore(notes);
  store.setMember('Prefs', 0, { type: 'int64', size: 3 });
  store.setMember('Prefs', 0, { name: 'renamed' });
  assert.equal(JSON.parse(notes.saved)[0].members[0].size, 3);
  store.setMember('Prefs', 0, { type: 'int32' });
  assert.equal(JSON.parse(notes.saved)[0].size, 4);
  notes.save = () => false;
  assert.throws(() => store.setMember('Prefs', 0, { type: 'int16' }), { name: 'PersistenceError' });
  assert.equal(store.lastPersisted, false);
  assert.equal(notes.dirty, true);
  assert.equal(JSON.parse(notes.saved)[0].size, 4);
});

function reopen(notes) {
  return { ...noteStore(), structs: JSON.parse(notes.saved) };
}

test('legacy field-only preferences keep both names in sync across two save/reopen edits', () => {
  const notes = noteStore();
  const row = { offset: 1, name: 'theme', type: 'int16', size: 2, label: '青' };
  notes.structs = [{ name: 'Prefs', fields: [row] }];
  const first = new TypeStore(notes);
  assert.equal(first.memberAt('Prefs', 1).name, 'theme');
  first.setMember('Prefs', 1, { name: 'palette' });
  const next = reopen(notes);
  const second = new TypeStore(next);
  second.setMember('Prefs', 1, { name: 'favorite' });
  const [saved] = reopen(next).structs;
  assert.deepEqual(saved.members, [{ offset: 1, name: 'favorite', type: 'int16', size: 2, label: '青' }]);
  assert.deepEqual(saved.fields, saved.members);
  assert.equal(saved.size, 3);
});

test('legacy preference inserts and removals do not resurrect deleted fields after reload', () => {
  const notes = noteStore();
  notes.structs = [{ name: 'Prefs', fields: [{ offset: 4, name: 'end', type: 'int16', size: 2 }] }];
  const store = new TypeStore(notes);
  store.removeMember('Prefs', 4);
  const empty = reopen(notes);
  assert.deepEqual(empty.structs[0].fields, []);
  assert.deepEqual(empty.structs[0].members, []);
  assert.equal(empty.structs[0].size, 0);
  const next = new TypeStore(empty);
  next.setMember('Prefs', 2, { name: 'one', type: 'int16' });
  const [saved] = reopen(empty).structs;
  assert.deepEqual(saved.fields, saved.members);
  assert.deepEqual(saved.fields.map(f => f.name), ['one']);
});

test('a canonical-only edit creates no legacy copy; mixed records keep unrelated user metadata', () => {
  const canonical = noteStore();
  new TypeStore(canonical).setMember('Prefs', 0, { name: 'color', type: 'int32' });
  const mixed = reopen(canonical);
  const record = mixed.structs[0];
  assert.equal(Object.hasOwn(record, 'fields'), false);
  record.fields = [{ ...record.members[0], name: 'old', label: '温度' },
    { offset: 7, name: 'own', type: 'int8', size: 1 }];
  const editor = new TypeStore(mixed);
  editor.setMember('Prefs', 0, { name: 'new' });
  const [saved] = reopen(mixed).structs;
  assert.deepEqual(saved.fields[0], { ...saved.members[0], label: '温度' });
  assert.deepEqual(saved.fields[1], { offset: 7, name: 'own', type: 'int8', size: 1 });
});

test('376 empty options and absent timestamps are not epoch; metadata can be serialized', t => {
  t.mock.method(Date, 'now', () => 1234);
  assert.equal(exportSettings(null, null).bundle.updatedAt, 1234);
  for (const updatedAt of [null, '']) {
    const { json } = exportSettings({ updatedAt, arch: 9007199254740993n });
    const saved = JSON.parse(json);
    assert.equal(saved.updatedAt, 1234);
    assert.equal(saved.fingerprint.architecture, '9007199254740993');
  }
});

test('376 repeated user preferences are cloned independently; cycles end at the back edge', () => {
  const shared = { mode: 'compact' };
  const resume = { first: shared, second: shared };
  resume.loop = resume;
  const { bundle, json } = exportSettings({ resume });
  assert.notStrictEqual(bundle.resume.first, bundle.resume.second);
  assert.notStrictEqual(bundle.resume.first, shared);
  assert.notStrictEqual(bundle.resume.second, shared);
  assert.deepEqual(JSON.parse(json).resume, { first: shared, second: shared, loop: null });
});

for (const failure of ['create', 'click', null]) {
  test('376 JSON download cleans its link and releases its URL once: ' + (failure || 'success'), t => {
    let button, delayed;
    const events = [];
    t.mock.method(URL, 'createObjectURL', () => 'blob:settings');
    t.mock.method(URL, 'revokeObjectURL', url => events.push(url));
    t.mock.method(globalThis, 'setTimeout', callback => { delayed = callback; });
    const document = {
      body: { appendChild() { events.push('append'); } },
      createElement(tag) {
        if (tag === 'a' && failure === 'create') throw new Error('create');
        return {
          setAttribute(key, value) { if (key === 'data-role' && value === 'export-download') button = this; },
          addEventListener(event, handler) { if (event === 'click') this.click = handler; },
          appendChild() {},
          click() { events.push('click'); if (failure === 'click') throw new Error('click'); },
          remove() { if (tag === 'a') events.push('remove'); },
        };
      },
    };
    const modal = renderExportInteropModal({
      getState: () => ({ format: 'hexdb-delta-v2', previewText: '{}', open: true }),
      subscribe: () => () => {},
    }, { document });
    try {
      if (failure) {
        assert.throws(() => button.click(), { message: failure });
        assert.equal(delayed, undefined);
      } else {
        button.click();
        assert.deepEqual(events, ['append', 'click', 'remove']);
        delayed();
      }
      assert.deepEqual(events, failure === 'create' ? ['blob:settings'] : ['append', 'click', 'remove', 'blob:settings']);
    } finally {
      modal.destroy();
    }
  });
}

test('377 only finite numbers and nonblank numeric strings are saved as timestamps', t => {
  t.mock.method(Date, 'now', () => 1234);
  for (const raw of [false, true, '   ', [], [42], { valueOf: () => 42 }, Symbol('time'), NaN, Infinity, 'abc']) {
    assert.equal(exportSettings({ updatedAt: raw }).bundle.updatedAt, 1234, String(raw));
    assert.equal(exportSettings({ updatedAt: 20 }, { updatedAt: raw }).bundle.updatedAt, 1234, String(raw));
  }
  for (const raw of [0, '0', 42, ' 42 ']) {
    assert.equal(exportSettings({ updatedAt: raw }).bundle.updatedAt, Number(raw));
    assert.equal(exportSettings({ updatedAt: 20 }, { updatedAt: raw }).bundle.updatedAt, Number(raw));
  }
});

test('377 resume is a settings record, not an array, in both JSON directions', () => {
  const { bundle } = exportSettings({ resume: ['left'] });
  assert.deepEqual(bundle.resume, {});
  const reopened = importSettings(JSON.stringify({ ...bundle, resume: ['right'] }));
  assert.equal(reopened.ok, true);
  assert.deepEqual(reopened.state.resume, {});
});

test('378 reopening preserves annotations and resume settings without sharing mutable state', () => {
  const prefs = { arch: 'custom', updatedAt: 42, resume: { history: ['blue'] }, projectAnnotations: [{ label: 'favorite' }] };
  const { bundle } = exportSettings(prefs);
  const { state, ok } = importSettings(bundle);
  assert.equal(ok, true);
  assert.equal(state.fingerprint.architecture, prefs.arch);
  assert.equal(state.updatedAt, 42);
  assert.deepEqual(state.projectAnnotations, prefs.projectAnnotations);
  assert.deepEqual(state.resume, prefs.resume);
  state.projectAnnotations[0].label = 'other';
  state.resume.history.push('green');
  assert.equal(bundle.delta.projectAnnotations[0].label, 'favorite');
  assert.deepEqual(bundle.resume.history, ['blue']);
  assert.deepEqual(prefs.resume.history, ['blue']);
});

test('379 timestamp strings and aliases are retained on import; missing dates stay unknown', () => {
  const { bundle } = exportSettings({ arch: 'custom' });
  for (const updatedAt of ['2025-01-01T00:00:00Z', '0042', 0, 123, null, undefined, false]) {
    const result = importSettings(JSON.stringify({ ...bundle, updatedAt }));
    assert.equal(result.ok, true);
    assert.equal(result.state.arch, 'custom');
    assert.equal(result.state.architecture, 'custom');
    assert.equal(result.state.updatedAt, (updatedAt == null || updatedAt === false) ? null : updatedAt);
  }
});
