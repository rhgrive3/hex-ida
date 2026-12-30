// @ts-check
// Both the history picker and one-step Undo must use the same ordering.
export function typeBeforeEdit(edit, type, revision) {
  if (!type) return false;
  if (!edit) return true;
  if (typeof type._seq === 'number' && typeof edit._seq === 'number') return type._seq >= edit._seq;
  if (edit._typeTxRevisionAtRecord != null && typeof revision === 'number') return revision > edit._typeTxRevisionAtRecord;
  return Number(type.committedAt ?? type.startedAt ?? 0) > Number(edit._ts ?? 0);
}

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

// A picker may outlive a file switch/new edit. Never reinterpret an old count
// against a new stack, and stop immediately if the underlying edit conflicts.
export function undoThrough(app, captured, count, guard) {
  guard();
  const current = captureEditHistory(app);
  if (!Number.isInteger(count) || count < 1 || count > captured.length ||
      current.length !== captured.length || current.some((s,i) => s.entry !== captured[i].entry || s.seq !== captured[i].seq))
    throw Object.assign(new Error('edit-history-changed'), {code:'HEX_HISTORY_CHANGED'});
  const oldUndo = app._undoStack.slice(), oldRedo = app._redoStack.slice();
  const selected = captured.slice(0,count);
  // Only retain references to immutable patch records, and only for a jump
  // containing patch edits. A multi-toggle may reject after the first toggle.
  const patches = selected.some(({entry}) => entry.type === 'patch' || entry.type === 'patch-toggle') &&
    app.patches?.items instanceof Map && app.patches?.disabled instanceof Map ?
    [new Map(app.patches.items),new Map(app.patches.disabled)] : null;
  let done = 0;
  try {
    for (const step of selected) {
      guard();
      const stack = step.isType ? app.v6?.typeTx?.undoStack : app._undoStack;
      if (stack?.at(-1) !== step.entry || app._shouldUseTypeUndo() !== step.isType || !app.undoEdit())
        throw Object.assign(new Error('edit-conflict'), {code:'HEX_UNDO_CONFLICT'});
      done++;
    }
    return done;
  } catch (cause) {
    // Do not replay anything into a different document.
    guard();
    while (done) {
      const step = selected[--done];
      if (step.isType) {
        if (app.v6.typeTx.redoStack.at(-1) !== step.entry || !app.v6.redoTypeEdit()?.ok)
          throw Object.assign(new Error('edit rollback incomplete'),{code:'HEX_HISTORY_PARTIAL',cause});
      } else if (!(patches && (step.entry.type === 'patch' || step.entry.type === 'patch-toggle'))) {
        if (!app._applyUndoEntry(step.entry,'redo')) throw Object.assign(new Error('edit rollback incomplete'),{code:'HEX_HISTORY_PARTIAL',cause});
      }
    }
    if (patches) {
      for (const [dest,prior] of [[app.patches.items,patches[0]],[app.patches.disabled,patches[1]]]) {
        dest.clear();for (const [k,v] of prior) dest.set(k,v);
      }
      app.patches.version++;app.store?.set?.({patches:app.patches.size});app.viewer?.invalidate?.();
    }
    app._undoStack.splice(0,app._undoStack.length,...oldUndo);
    app._redoStack.splice(0,app._redoStack.length,...oldRedo);
    app._notifyUndoStateChanged?.();
    throw cause;
  }
}
