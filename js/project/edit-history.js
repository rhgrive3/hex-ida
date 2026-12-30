// @ts-check
import { typeBeforeEdit } from '../names.js';
export { typeBeforeEdit };

export function captureEditHistory(app) {
  const tx = app.v6?.typeTx, normal = app._undoStack || [];
  const types = typeof app.v6?.undoTypeEdit === 'function' && tx?.canUndo?.() ? tx.undoStack : [];
  const steps = [];
  let i = normal.length, j = types.length, rev = tx?.revision;
  while (i || j) {
    const isType = typeBeforeEdit(normal[i - 1], types[j - 1], rev);
    const entry = isType ? types[--j] : normal[--i];
    if (isType && typeof rev === 'number') rev++;
    steps.push({ entry, isType, seq: entry._seq });
  }
  return steps;
}

// Bulk navigation is conservative: ordinary annotation edits have a readable
// current value; other kinds may have independent state outside this history.
const conflict = () => Object.assign(new Error('edit-conflict'), {code:'HEX_UNDO_CONFLICT'});
const stale = () => Object.assign(new Error('edit-history-changed'), {code:'HEX_HISTORY_CHANGED'});
const unsupported = () => Object.assign(new Error('single-step-required'), {code:'HEX_HISTORY_SINGLE_STEP'});
function annotationStep({entry, isType}, notes) {
  if (isType || !entry || !['name','comment','var'].includes(entry.type)) throw unsupported();
  const field = entry.type === 'name' ? 'nameOf' : entry.type === 'var' ? 'varName' : 'comment';
  if (typeof notes?.[field] !== 'function' || typeof entry.before !== 'string' || typeof entry.after !== 'string' ||
      (entry.type === 'var' && (typeof entry.varKey !== 'string' || !entry.varKey))) throw unsupported();
  let addr;
  try { addr = BigInt(entry.addr); } catch { throw unsupported(); }
  const key = JSON.stringify([entry.type, String(addr), entry.type === 'var' ? entry.varKey : null]);
  const read = () => (entry.type === 'var' ? notes[field](addr,entry.varKey) : notes[field](addr)) ?? '';
  return {entry, key, read, before:entry.before, after:entry.after};
}

// #10268 (a3-type-var-edit-undo.test.mjs): a later import can leave old
// history rows on screen. Preflight the entire selected range before letting
// it change anything. Repeated edits to one label must form an unbroken chain, not just
// match the last value in the live document.
export function undoThrough(app, captured, count, guard) {
  // REG-BULK-HISTORY (tests/a3-type-var-edit-undo.test.mjs): preserve
  // synchronous returns and exceptions for in-memory history. Resume the
  // same rollback logic after each durable variable write settles.
  const range = applyRange(app, captured, count, guard);
  const resume = step => step.done ? step.value : step.value.then(
    ok => resume(range.next(ok)), error => resume(range.throw(error)));
  return resume(range.next());
}

function* applyRange(app, captured, count, guard) {
  guard();
  if (app._historyPending) throw stale();
  const current = captureEditHistory(app);
  if (!Number.isInteger(count) || count < 1 || count > captured.length ||
      current.length !== captured.length || current.some((s,i) => s.entry !== captured[i].entry || s.seq !== captured[i].seq ||
        s.isType !== captured[i].isType)) throw stale();
  const notes = app.notes, undo = app._undoStack, redo = app._redoStack;
  const selected = current.slice(0,count).map(s => annotationStep(s,notes));
  const expected = new Map();
  for (const step of selected) {
    if ((expected.has(step.key) ? expected.get(step.key) : step.read()) !== step.after) throw conflict();
    expected.set(step.key,step.before);
  }
  const checkOwner = () => {
    guard();
    if (app.notes !== notes || app._undoStack !== undo || app._redoStack !== redo) throw stale();
  };
  const oldUndo = undo.slice(), oldRedo = redo.slice();
  let done = 0, committed = 0, active;
  const partial = cause => Object.assign(new Error('edit rollback incomplete'),{code:'HEX_HISTORY_PARTIAL',cause});
  const stacksMatch = n => {
    const suffix=oldRedo.concat(selected.slice(0,n).map(s=>s.entry));
    const start=Math.max(0,suffix.length-app._undoLimit);
    return undo.length === oldUndo.length-n && undo.every((e,i)=>e===oldUndo[i]) &&
      redo.length === suffix.length-start && redo.every((e,i)=>e===suffix[start+i]);
  };
  try {
    for (const step of selected) {
      checkOwner();
      if (undo.at(-1) !== step.entry || app._shouldUseTypeUndo() || step.read() !== step.after) throw conflict();
      active=step;
      const applied = app.undoEdit();
      if (!(applied instanceof Promise ? yield applied : applied)) throw conflict();
      committed++;
      checkOwner();
      if (!stacksMatch(committed) || step.read() !== step.before) throw conflict();
      done++; active=undefined;
    }
    if (!stacksMatch(committed)) throw partial(undefined);
    return done;
  } catch (cause) {
    // A file switch, including a synchronous listener, must never replay the
    // old file's edit or history into the new file.
    checkOwner();
    // A synchronous listener may edit the same document while it is being
    // notified. Do not replace the new history with our captured old stacks.
    if (!stacksMatch(committed)) {
      // A one-step observer can throw after the stacks were already advanced.
      if (active && stacksMatch(done+1)) committed=done+1;
      else throw partial(cause);
    }
    if (active) {
      const value=active.read();
      if (value === active.before) done++;
      else if (value !== active.after) throw partial(cause); // preserve a third-party value
    }
    while (done) {
      const step = selected[--done];
      if (step.read() !== step.before || !stacksMatch(committed)) throw partial(cause);
      const restored = step.entry.type === 'var' && app._restoreUndoEntry
        ? app._restoreUndoEntry(step.entry) : app._applyUndoEntry(step.entry,'redo');
      if (!(restored instanceof Promise ? yield restored : restored)) throw partial(cause);
      checkOwner();
      if (step.read() !== step.after)
        throw partial(cause);
    }
    if (!stacksMatch(committed)) throw partial(cause);
    undo.splice(0,undo.length,...oldUndo);
    redo.splice(0,redo.length,...oldRedo);
    app._notifyUndoStateChanged?.();
    throw cause;
  }
}
