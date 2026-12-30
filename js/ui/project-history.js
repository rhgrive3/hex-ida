// @ts-check
import { Sheet, el, button, alertDialog } from '../ui.js';
import { serializeVersionProject, packVersion, listVersions, saveVersion, readVersion, deleteVersion } from '../project/named-versions.js';
import { captureEditHistory, undoThrough } from '../project/edit-history.js';

export function openProjectHistory(app, t) {
  const title = t('保存世代と編集履歴', 'Snapshots & edit history');
  const s = new Sheet(title), body = s.body, ws = app.workspace;
  const status = el('p', 'muted'); status.setAttribute('role', 'status');
  let ctx, db, busy = false;
  try { ctx = ws.historyBinding(); } catch {
    body.append(el('p', 'muted', t('ファイルの読み込み後にもう一度開いてください。','Reopen after the file finishes loading.')));
    return s;
  }
  const guard = () => {
    ctx.guard();
    if (!s.root.isConnected) throw Object.assign(new Error('closed'), {code:'HEX_WORKSPACE_STALE'});
  };
  const problem = error => {
    if (error.code === 'HEX_WORKSPACE_STALE' || error.code === 'HEX_HISTORY_CHANGED')
      return t('ファイルまたは履歴が変わりました。この画面を開き直してください。','The file or history changed. Reopen this panel.');
    if (error.code === 'HEX_UNDO_CONFLICT') return t('競合したため、編集履歴は変更していません。','An edit conflicted. The history jump was rolled back.');
    if (error.code === 'HEX_HISTORY_PARTIAL') return t('復旧できない編集があります。現在の状態を確認してください。','Could not fully recover the previous edits. Inspect the current state.');
    if (error.code === 'HEX_VERSION_FULL') return t('保存上限です。不要な世代を削除して再試行してください。','Snapshot limit reached. Delete an older snapshot and try again.');
    if (error.code === 'HEX_PROJECT_TOO_LARGE') return t('プロジェクトが16 MiBを超えています。','The project exceeds 16 MiB.');
    if (error.name === 'QuotaExceededError' || error.code === 'QUOTA_EXCEEDED') return t('ブラウザの空き容量が不足しています。','The browser has insufficient free storage.');
    return t('操作に失敗しました：','Operation failed: ') + (error.message || String(error));
  };
  const run = async fn => {
    if (busy) return;
    busy = true; body.setAttribute('aria-busy','true');
    try { guard(); await fn(); }
    catch (e) { status.textContent = problem(e); }
    finally { busy = false; body.removeAttribute('aria-busy'); }
  };

  body.append(el('h3', '', t('名前付き保存世代', 'Named snapshots')),
    el('p','muted',t('このブラウザ・同じファイル専用。表示設定は変更せず、元ファイルと解析キャッシュは複製しません。32世代／重複を除く64 MiBまで。','Local to this browser and file. Keeps current display settings; does not copy the file or analysis caches. Up to 32 snapshots / 64 MiB of unique data.')));
  const name = el('input','mono');
  name.maxLength = 80; name.placeholder = t('例：型を編集する前','e.g. Before editing types');
  name.setAttribute('aria-label', t('保存世代の名前', 'Snapshot name'));
  const list = el('div','ui-list');
  const drawVersions = rows => {
    list.replaceChildren();
    if (!rows.length) list.append(el('p','muted',t('保存世代はまだありません。','No snapshots yet.')));
    for (const row of rows) {
      const line = el('div','field');
      line.append(el('strong','',row.name), el('small','muted',new Date(row.at).toLocaleString()),
        button(t('復元','Restore'),'chip',() => alertDialog(t('この世代に戻しますか？','Restore this snapshot?'),
          t('現在の編集内容を置き換え、Undo履歴をクリアします。','This replaces current edits and clears the undo history.'),
          {onConfirm:() => run(async () => {
            const raw = await readVersion(db,ctx.owner,row.id,guard); guard();
            await app.importProjectFile(raw); guard(); drawEdits();
            const saved = await ws.flushAutosave(); guard();
            status.textContent = saved ? t('復元して保存しました。','Restored and saved.') : t('タブ内に復元しましたが、自動保存を確認できません。','Restored in this tab; autosave was not confirmed.');
          })})),
        button(t('削除','Delete'),'chip',() => alertDialog(t('保存世代を削除しますか？','Delete snapshot?'),row.name,
          {onConfirm:() => run(async () => { const rows = await deleteVersion(db,ctx.owner,row.id,guard); guard(); drawVersions(rows); status.textContent=t('削除しました。','Deleted.'); })})));
      list.append(line);
    }
  };
  const save = button(t('現在の状態を保存','Save current state'),'chip strong', () => run(async () => {
    const label = name.value.trim();
    if (!label) { status.textContent = t('保存世代の名前を入力してください。','Enter a snapshot name.'); name.focus(); return; }
    const packed = await packVersion(serializeVersionProject(ws.snapshot()));
    guard(); const rows = await saveVersion(db,ctx.owner,label,packed,guard);
    guard(); name.value=''; drawVersions(rows); status.textContent=t('保存しました。','Saved.');
  }));
  save.disabled=true;
  body.append(name,save,list,el('h3','',t('このセッションの編集履歴','Session edit history')));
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
    const apply=button(t('選択した時点に戻す','Undo to selected point'),'chip',()=>run(async()=>{
      const count=Number(picker.value), done=undoThrough(app,entries,count,guard);
      drawEdits(); status.textContent=done===count?t(`${done}件を元に戻しました。`,`Undid ${done} edits.`):t(`競合で停止：${done}/${count}件を元に戻しました。`,`Conflict: undid ${done} of ${count} edits.`);
    }));
    edits.append(picker,apply);
  };
  drawEdits(); body.append(edits,status);
  if (!ws.idb?.open || app._isEphemeralMode?.() || !globalThis.crypto?.subtle || !globalThis.crypto?.randomUUID) {
    list.append(el('p','muted',t('このモードでは保存世代を利用できません。','Snapshots are unavailable in this mode.')));
  } else void run(async () => { db=await ws.idb.open(); guard(); const rows=await listVersions(db,ctx.owner,guard); guard(); drawVersions(rows); save.disabled=false; });
  return s;
}
