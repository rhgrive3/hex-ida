// @ts-check
// Ordinary bookmark actions are user edits, not the restore operation itself.
import { pick } from '../i18n.js';
import { toast } from '../ui.js';

/** Recheck at click time, including an action rendered before restoration.
 * @param {{canEditBookmarks?:()=>boolean,bookmarks?:{has?:(address:any)=>boolean}}} app
 * @param {any} address
 * @param {boolean} expectedSaved
 * @returns {'restoring'|'changed'|null}
 */
export function guardBookmarkMutation(app,address,expectedSaved) {
  if(app.canEditBookmarks?.()===false){
    toast(pick('ブックマークの復元中です。完了を待つか、ファイルを開き直してください。',
      'Bookmarks are still being restored. Wait for completion or reopen the file.'));
    return 'restoring';
  }
  // REG-BOOKMARK-ALTERNATE-ACTION: the old Add/Remove label is the user's
  // intent. Don't reverse it if restoration or another edit changed membership.
  if(Boolean(app.bookmarks?.has?.(address))!==expectedSaved){
    toast(pick('ブックマークが変更されました。表示を開き直して、もう一度お試しください。',
      'The bookmark changed. Reopen this view and try again.'));
    return 'changed';
  }
  return null;
}
