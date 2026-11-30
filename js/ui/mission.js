/*
 * Mission guide on the user's own binary. Each step is checked from real
 * state (goal run, function opened, pseudocode read, name/comment saved,
 * report exported). Nothing is persisted here beyond the current session.
 */
const marks = new WeakMap();

function fileKeyOf(info, app = null) {
  if (!info || typeof info !== 'object') return null;
  const name = String(info.name ?? info.fileName ?? '');
  const size = info.size ?? info.byteLength ?? '';
  const arch = String(app?.store?.get?.('architecture') ?? info.arch ?? info.architecture ?? info.cpu ?? '');
  const format = String(info.format ?? '');
  const hash = String(info.sha256 ?? info.hash ?? '');
  const gen = app?.backend?.gen;
  const slice = app?.store?.get?.('sliceIndex');
  return JSON.stringify([
    name,
    size === '' ? '' : String(size),
    arch,
    format,
    hash,
    gen == null ? '' : String(gen),
    slice == null ? '' : String(slice),
  ]);
}

function stateOf(app) {
  if (!app || typeof app !== 'object') {
    return { fileKey: null, openedFunction: null, readPseudo: false, report: false };
  }
  let s = marks.get(app);
  if (!s) { s = { fileKey: null, openedFunction: null, readPseudo: false, report: false }; marks.set(app, s); }
  const key = fileKeyOf(app?.store?.get?.('fileInfo') || null, app);
  if (s.fileKey !== key) Object.assign(s, { fileKey: key, openedFunction: null, readPseudo: false, report: false });
  return s;
}

export function notifyMission() {
  try {
    const ev = typeof CustomEvent === 'function' ? new CustomEvent('hex:mission') : { type: 'hex:mission' };
    globalThis.document?.dispatchEvent?.(ev);
  } catch { /* no DOM */ }
}

export function markMission(app, key, value = true) {
  if (!app) return;
  const s = stateOf(app);
  if (key === 'open-function') { try { s.openedFunction = BigInt(value); } catch { /* ignore */ } }
  else if (key === 'read-pseudo') s.readPseudo = true;
  else if (key === 'report') s.report = true;
  notifyMission();
}

function hasUserNames(app) {
  try { return (app?.notes?.nameEntries?.() || []).length > 0; } catch { return false; }
}
function hasNotes(app) {
  try {
    if ((app?.notes?.comments?.size ?? 0) > 0) return true;
    return (app?.bookmarks?.list?.() || []).some((b) => String(b?.note || '').trim());
  } catch { return false; }
}

/** Target function for the next action: the one the user opened, else the last goal's answer. */
export function missionFunction(app) {
  const s = stateOf(app);
  if (s.openedFunction != null) return s.openedFunction;
  const ctx = app?.lastGoalContext;
  try { return ctx?.targetAddr != null ? BigInt(ctx.targetAddr) : null; } catch { return null; }
}

export function missionSteps(app) {
  const s = stateOf(app);
  return [
    { id: 'goal', ja: '目的を選ぶ', en: 'Pick a goal', done: Boolean(app?.lastGoal || app?.lastGoalContext) },
    { id: 'open', ja: '候補の関数を開く', en: 'Open a candidate function', done: s.openedFunction != null },
    { id: 'pseudo', ja: '疑似Cを読む', en: 'Read the pseudocode', done: s.readPseudo },
    { id: 'name', ja: '名前を付ける', en: 'Give it a name', done: hasUserNames(app) },
    { id: 'note', ja: 'メモを書く', en: 'Write a note', done: hasNotes(app) },
    { id: 'report', ja: 'レポートを書き出す', en: 'Export a report', done: s.report },
  ];
}
