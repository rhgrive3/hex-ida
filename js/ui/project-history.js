// @ts-check
import { Sheet, el, button, alertDialog, toast } from '../ui.js';
import { serializeVersionProject, packVersion, listVersions, saveVersion, readVersion, deleteVersion } from '../project/named-versions.js';
import { captureEditHistory, undoThrough } from '../project/edit-history.js';

export function openProjectHistory(app, t) {
  const title = t('保存世代と編集履歴', 'Snapshots & edit history');
  let revision = 0, confirmation = null;
  const invalidate = () => {
    revision++;
    // No action controls exist when historyBinding fails; only an actual
    // confirmation needs its controls unlocked when leaving the panel.
    if (confirmation) {
      const controller = confirmation;
      confirmation = null;
      controller.abort();
      if (s.root.isConnected) syncActions();
    }
  };
  const s = new Sheet(title, { onPark: invalidate, onClose: invalidate }), body = s.body, ws = app.workspace;
  const status = el('p', 'muted'); status.setAttribute('role', 'status');
  // REG-SNAPSHOT-VISIBLE-FEEDBACK: a 32-row list must not hide the Save
  // result. Keep the live region beside the save action, visible on scroll.
  status.style.position='sticky';
  status.style.top='0';
  status.style.zIndex='1';
  status.style.background='var(--nt-sheet, var(--nt-pane, var(--bg)))';
  let ctx, busy = false, ready = false;
  try { ctx = ws.historyBinding(); } catch {
    body.append(el('p', 'muted', t('ファイルの読み込み後にもう一度開いてください。','Reopen after the file finishes loading.')));
    return s;
  }
  const guardAt = expected => () => {
    ctx.guard();
    if (!s.root.isConnected || (expected != null &&
        (revision !== expected || s.root.classList.contains('parked')))) throw Object.assign(new Error('closed'), {code:'HEX_WORKSPACE_STALE'});
  };
  const openDb = async guard => {
    // REG-NAMED-DB-REOPEN: a live sheet must not retain an invalid raw
    // connection after the backend has reacquired a handle.
    const db=await ws.idb.open();
    guard();
    return db;
  };
  const problem = error => {
    if (error.code === 'HEX_WORKSPACE_STALE' || error.code === 'HEX_HISTORY_CHANGED' || error.code === 'HEX_PROJECT_EDIT_CHANGED')
      return t('ファイルまたは履歴が変わりました。この画面を開き直してください。','The file or history changed. Reopen this panel.');
    if (error.code === 'HEX_HISTORY_SINGLE_STEP') return t('この範囲には一括で戻せない編集があります。通常のUndoを使ってください。','This range includes edits that cannot be undone together. Use single-step Undo.');
    if (error.code === 'HEX_UNDO_CONFLICT') return t('競合したため、編集履歴は変更していません。','An edit conflicted. The history jump was rolled back.');
    if (error.code === 'HEX_HISTORY_PARTIAL') return t('復旧できない編集があります。現在の状態を確認してください。','Could not fully recover the previous edits. Inspect the current state.');
    if (error.code === 'HEX_SNAPSHOT_PINNED') return t('型を固定している間は保存世代を保存・復元できません。現在の編集は変更していません。','Cannot save or restore a snapshot while a type is pinned. Your current edits have not changed.');
    // REG-SNAPSHOT-RECOVERY-FEEDBACK: readVersion rejects before import on
    // missing or damaged storage. Explain recovery without suggesting deletion.
    if (error.code === 'HEX_VERSION_MISSING')
      return t('この保存世代は見つかりません。画面を開き直して一覧を更新してください。','This snapshot is no longer available. Reopen this panel to refresh the list.');
    if (error.code === 'HEX_VERSION_INCOMPLETE')
      return t('保存世代のデータが不完全または破損しているため、復元できませんでした。現在の編集は変更していません。別の保存世代または .hexproj のバックアップを使ってください。','This snapshot is incomplete or damaged and could not be restored. Your current edits have not changed. Use another snapshot or a .hexproj backup.');
    if (error.code === 'HEX_VERSION_REPAIR_MARK_FAILED')
      return t('保存世代のデータの破損を確認しましたが、保存領域にその情報を記録できませんでした。現在の編集は変更していません。ブラウザの保存領域を確認して再試行するか、別の保存世代または .hexproj のバックアップを使ってください。','The snapshot is damaged, but browser storage could not record the damage. Your current edits have not changed. Check browser storage and retry, or use another snapshot or a .hexproj backup.');
    if (error.code === 'HEX_PROJECT_BACKUP_INCOMPLETE') return t('復元が完了していません。以前のバックアップを保持し、ファイルを開き直してください。','Project restoration is incomplete. Keep the previous backup and reopen the file.');
    if (error.code === 'HEX_VERSION_FULL') return t('保存上限です。不要な世代を削除して再試行してください。','Snapshot limit reached. Delete an older snapshot and try again.');
    if (error.code === 'HEX_PROJECT_TOO_LARGE') return t('プロジェクトが16 MiBを超えています。','The project exceeds 16 MiB.');
    if (error.name === 'QuotaExceededError' || error.code === 'QUOTA_EXCEEDED') return t('ブラウザの空き容量が不足しています。','The browser has insufficient free storage.');
    return t('操作に失敗しました：','Operation failed: ') + (error.message || String(error));
  };
  // Named snapshots use the portable project schema, which does not store
  // type pinning. Never clear undo history or replace an actively pinned edit.
  const assertSnapshotScope = () => {
    const pins = app.v6?.pinnedMasks;
    if (pins) for (const key in pins) {
      if (Object.hasOwn(pins,key) && pins[key]) throw Object.assign(new Error('type-pins'), {code:'HEX_SNAPSHOT_PINNED'});
    }
  };
  const syncActions = () => {
    for (const control of body.querySelectorAll('button')) control.disabled = busy || !!confirmation;
    save.disabled = busy || !!confirmation || !ready;
  };
  const run = async (fn, expected = revision, onError = /** @type {((error: any) => void) | null} */ (null)) => {
    if (busy) {
      status.textContent = t('処理中です。完了してから再試行してください。','Operation in progress. Try again when it finishes.');
      return;
    }
    const guard = guardAt(expected);
    busy = true; body.setAttribute('aria-busy','true'); syncActions();
    try { guard(); await fn(guard); }
    catch (e) { status.textContent = problem(e); onError?.(e); }
    finally { busy = false; body.removeAttribute('aria-busy'); syncActions(); }
  };
  const confirm = (title, message, fn) => {
    if (busy || confirmation) return;
    const expected = revision;
    const controller = new AbortController();
    confirmation = controller;
    const opener = document.activeElement;
    alertDialog(title, message, {
      signal:controller.signal,
      onCancel:() => {
        confirmation = null; syncActions();
        if (s.root.contains(opener) && opener instanceof HTMLElement) opener.focus({preventScroll:true});
      },
      onConfirm:() => { confirmation = null; void run(fn, expected); },
    });
    syncActions();
  };

  body.append(el('h3', '', t('名前付き保存世代', 'Named snapshots')),
    el('p','muted',t('このブラウザ・同じファイル専用。表示設定は変更せず、元ファイルと解析キャッシュは複製しません。32世代／重複を除く64 MiBまで。','Local to this browser and file. Keeps current display settings; does not copy the file or analysis caches. Up to 32 snapshots / 64 MiB of unique data.')));
  body.append(el('p','muted',t('名前やメモなどのプロジェクト編集を保存します。型の固定状態は含まれません。','Snapshots include project edits such as names and notes, but not type pinning.')));
  const name = el('input','mono');
  let nameRevision = 0;
  name.addEventListener('input', () => { nameRevision++; });
  name.maxLength = 80; name.placeholder = t('例：名前を変更する前','e.g. Before renaming');
  name.setAttribute('aria-label', t('保存世代の名前', 'Snapshot name'));
  const list = el('div','ui-list');
  const drawVersions = rows => {
    list.replaceChildren();
    if (!rows.length) list.append(el('p','muted',t('保存世代はまだありません。','No snapshots yet.')));
    for (const row of rows) {
      const line = el('div','field');
      line.append(el('strong','',row.name), el('small','muted',new Date(row.at).toLocaleString()),
        button(t('復元','Restore'),'chip',() => confirm(t('この世代に戻しますか？','Restore this snapshot?'),
          row.name + '\n' + t('保存対象の編集を置き換え、Undo履歴をクリアします。型の固定状態は復元されません。','This replaces saved project edits and clears undo history. Type pinning is not restored.'),
          async guard => {
            const unedited=ws.captureImportEditGuard?.();
            const beforeApply = () => { guard(); unedited?.(); assertSnapshotScope(); };
            beforeApply();
            const db=await openDb(guard);
            const raw = await readVersion(db,ctx.owner,row.id,guard); beforeApply();
            const project=await app.importProjectFile(raw, {beforeApply});
            // Once the import commits, finish its persistence even if the sheet
            // is no longer visible. Never certify it with a previous receipt.
            ctx.guard();
            const saved=ws.confirmImportedProjectSave
              ? await ws.confirmImportedProjectSave(project)
              : await ws.flushAutosave();
            ctx.guard(); drawEdits();
            status.textContent = saved ? t('復元して保存しました。','Restored and saved.') : t('タブ内に復元しましたが、自動保存を確認できません。','Restored in this tab; autosave was not confirmed.');
          })),
        button(t('削除','Delete'),'chip',() => confirm(t('保存世代を削除しますか？','Delete snapshot?'),row.name,
          async guard => { const db=await openDb(guard); const rows = await deleteVersion(db,ctx.owner,row.id,guard); ctx.guard(); drawVersions(rows); status.textContent=t('削除しました。','Deleted.'); })));
      list.append(line);
    }
  };
  const save = button(t('現在の状態を保存','Save current state'),'chip strong', () => run(async guard => {
    const submittedRevision = nameRevision, submittedName = name.value;
    const label = submittedName.trim();
    if (!label) { status.textContent = t('保存世代の名前を入力してください。','Enter a snapshot name.'); name.focus(); return; }
    assertSnapshotScope();ws.assertCompleteBackup?.();
    const packed = await packVersion(serializeVersionProject(ws.snapshot()));
    guard();const db=await openDb(guard); const rows = await saveVersion(db,ctx.owner,label,packed,guard);
    ctx.guard();
    // REG-SNAPSHOT-NAME-DRAFT: an edit during saving belongs to the next snapshot.
    if (nameRevision === submittedRevision && name.value === submittedName) name.value = '';
    drawVersions(rows); status.textContent=t('保存しました。','Saved.');
  }));
  save.disabled=true;
  body.append(name,save,status,list,el('h3','',t('このセッションの編集履歴','Session edit history')));
  const edits = el('div','field');
  const labels = {name:t('名前','Name'),comment:t('メモ','Comment'),patch:t('パッチ','Patch'),'patch-toggle':t('パッチ切替','Patch toggle'),var:t('変数','Variable')};
  const drawEdits = () => {
    edits.replaceChildren(); const entries=captureEditHistory(app);
    if (!entries.length) { edits.append(el('p','muted',t('戻せる編集はありません。','No undoable edits.'))); return; }
    const picker=el('select'); picker.setAttribute('aria-label',t('戻す時点','Undo destination'));
    entries.forEach(({entry,isType},i) => {
      const kind=isType?t('型編集','Type edit'):labels[entry.type]||t('編集','Edit');
      const target=entry.addr!=null ? ' @'+String(entry.addr) : '';
      const option=el('option','',t(`${i+1}件前：${kind}${target}の前`,`${i+1} back: before ${kind}${target}`));
      option.value=String(i+1);picker.append(option);
    });
    const apply=button(t('選択した時点に戻す','Undo to selected point'),'chip',()=>run(async guard=>{
      guard();
      // REG-BULK-HISTORY-VISIBILITY: once requested, closing this sheet is
      // not a cancellation of a durable multi-step history operation.
      // Only the actual workspace owner changing may stop it.
      const count=Number(picker.value), done=await undoThrough(app,entries,count,ctx.guard);
      ctx.guard();
      const message=done===count?t(`${done}件を元に戻しました。`,`Undid ${done} edits.`):t(`競合で停止：${done}/${count}件を元に戻しました。`,`Conflict: undid ${done} of ${count} edits.`);
      if(s.root.isConnected&&!s.root.classList.contains('parked')) {drawEdits();status.textContent=message;}
      else toast(message);
    },revision,error=>{
      if(!s.root.isConnected||s.root.classList.contains('parked'))toast(problem(error));
    }));
    edits.append(picker,apply);
  };
  drawEdits(); body.append(edits);
  // REG-SNAPSHOT-LOAD-RETRY: a transient opening/listing failure must not
  // strand a name typed while loading. Retry in the same sheet, with the
  // current visibility epoch and the normal operation lock.
  const retry = button(t('保存世代の再読み込み','Retry loading snapshots'),'chip',() => loadSnapshots());
  const loadSnapshots = (expected = revision) => run(async guard => {
    const db=await openDb(guard);
    const rows = await listVersions(db,ctx.owner,guard); guard();
    drawVersions(rows); ready = true;
    retry.remove(); status.textContent = '';
  }, expected, error => {
    if (error?.code === 'HEX_WORKSPACE_STALE') retry.remove();
    else list.append(retry);
  });
  if (!ws.idb?.open || app._isEphemeralMode?.() || !globalThis.crypto?.subtle || !globalThis.crypto?.randomUUID) {
    list.append(el('p','muted',t('このモードでは保存世代を利用できません。','Snapshots are unavailable in this mode.')));
  } else void loadSnapshots(null);
  return s;
}
