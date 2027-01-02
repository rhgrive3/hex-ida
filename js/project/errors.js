import {
  MAX_COMMENT_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PROJECT_BYTES,
  MAX_TYPE_LENGTH,
  MAX_VAR_KEY_LENGTH,
} from './limits.js';

const MAX_PROJECT_MIB = Math.round(MAX_PROJECT_BYTES / (1024 * 1024));

const MESSAGES = {
  DELTA_FALLBACK_CONFLICT: {
    ja: '別の保存済みセッションが優先されるため、現在の編集の保存を確認できませんでした。作業を失わないよう、プロジェクトファイルに書き出してから保存済みセッションを確認してください。',
    en: 'Another saved session takes precedence, so the current edits could not be confirmed as saved. Export your project before reopening the saved session.',
  },
  DELTA_FALLBACK_UNVERIFIED: {
    ja: '別の保存先の状態を確認できなかったため、現在の編集の保存を保証できません。作業を失わないよう、プロジェクトファイルに書き出してください。',
    en: 'Could not confirm all saved copies of the session. Export your project to protect your current edits.',
  },
  HEX_PROJECT_TOO_LARGE: {
    ja: `プロジェクトデータが上限（${MAX_PROJECT_MIB} MiB）を超えています。不要なデータを減らしてから保存・読み込みしてください。`,
    en: `Project data exceeds the ${MAX_PROJECT_MIB} MiB safety limit. Reduce the data size and try again.`,
  },
  TOO_LARGE: {
    ja: `保存データが上限（${MAX_PROJECT_MIB} MiB）を超えています。現在の作業を失わないよう、プロジェクトファイル（.hexproj）に書き出してバックアップしてください。`,
    en: `Saved data exceeds the ${MAX_PROJECT_MIB} MiB limit. Export your project file to back up your work.`,
  },
  HEX_PROJECT_BINARY_MISMATCH: {
    ja: 'このプロジェクトファイルは現在開いているバイナリ（またはスライス）とは異なるファイル用です。元のバイナリを開いてから読み込んでください。',
    en: 'This project file belongs to a different binary or architecture slice. Open the matching binary before importing.',
  },
  HEX_PROJECT_INVALID_PATCH: {
    ja: 'プロジェクトファイル内に不正または重複したパッチが含まれているため、読み込みを中止しました。',
    en: 'Import aborted because the project file contains invalid or overlapping patch entries.',
  },
  HEX_PROJECT_PATCH_OUT_OF_RANGE: {
    ja: 'パッチの適用先がバイナリのファイルサイズを超えているため、読み込みを中止しました。',
    en: 'Import aborted because a patch extends beyond the binary file size.',
  },
  HEX_PROJECT_NAME_TOO_LONG: {
    ja: `名前が長すぎます（上限は ${MAX_NAME_LENGTH} 文字です）。`,
    en: `A name entry is too long (maximum ${MAX_NAME_LENGTH} characters).`,
  },
  HEX_PROJECT_COMMENT_TOO_LONG: {
    ja: `メモが長すぎます（上限は ${MAX_COMMENT_LENGTH} 文字です）。`,
    en: `A comment entry is too long (maximum ${MAX_COMMENT_LENGTH} characters).`,
  },
  HEX_PROJECT_TYPE_TOO_LONG: {
    ja: `型の記述が長すぎます（上限は ${MAX_TYPE_LENGTH} 文字、キーは ${MAX_VAR_KEY_LENGTH} 文字までです）。`,
    en: `A type entry is too long (maximum ${MAX_TYPE_LENGTH} characters; key maximum ${MAX_VAR_KEY_LENGTH} characters).`,
  },
  HEX_PROJECT_VAR_TOO_LONG: {
    ja: `変数名が長すぎます（上限は ${MAX_NAME_LENGTH} 文字、キーは ${MAX_VAR_KEY_LENGTH} 文字までです）。`,
    en: `A variable name entry is too long (maximum ${MAX_NAME_LENGTH} characters; key maximum ${MAX_VAR_KEY_LENGTH} characters).`,
  },
  HEX_PROJECT_INVALID_UTF8: {
    ja: 'プロジェクトファイルの文字コード（UTF-8）が不正なため読み込めませんでした。ファイルが破損していないか確認してください。',
    en: 'The project file contains invalid UTF-8 bytes and could not be read.',
  },
  HEX_PROJECT_FUTURE_VERSION: {
    ja: 'このプロジェクトファイルは新しいバージョンの Hex で作成されているため読み込めません。アプリを更新してから再度お試しください。',
    en: 'This project file was created with a newer version of Hex. Update the app and try again.',
  },
  HEX_PROJECT_TOO_DEEP: {
    ja: 'プロジェクトファイルの構造が深すぎるため、安全のため読み込みを中止しました。',
    en: 'The project file is nested too deeply and was rejected for safety.',
  },
  HEX_PROJECT_BIGINT_ENCODING_INVALID: {
    ja: 'プロジェクトファイル内の数値・アドレス表現が不正なため読み込めませんでした。ファイルを書き出し直してください。',
    en: 'The project file contains a malformed address or integer encoding.',
  },
  HEX_PROJECT_BIGINT_ENCODING_UNSUPPORTED: {
    ja: 'プロジェクトファイル内に非対応の数値表現が含まれているため読み込めませんでした。ファイルを書き出し直してください。',
    en: 'The project file contains an unsupported integer encoding.',
  },
  HEX_PROJECT_BIGINT_ENCODING_COLLISION: {
    ja: 'プロジェクトファイル内の予約キー形式が不正なため読み込めませんでした。ファイルを書き出し直してください。',
    en: 'The project file contains a conflicting reserved key encoding.',
  },
  HEX_PROJECT_INVALID: {
    ja: 'プロジェクトファイルの形式が不正なため読み込めませんでした。正しい .hexproj ファイルか確認してください。',
    en: 'The project file format is invalid and could not be loaded.',
  },
  HEX_PROJECT_INVALID_SECTION: {
    ja: 'プロジェクトファイルの一部の項目の形式が不正です。正しい .hexproj ファイルを書き出し直してください。',
    en: 'A section of the project file is malformed. Export a valid .hexproj file and try again.',
  },
  'resource-limit': {
    ja: 'プロジェクトファイルのデータ量が安全上限を超えているため読み込めませんでした。不要なデータを削除して再試行してください。',
    en: 'The project file exceeds safety resource limits and could not be loaded.',
  },
  QUOTA_EXCEEDED: {
    ja: 'ブラウザの保存容量が上限に達しました。現在の作業はメモリ上に保持されているため、プロジェクトファイル（.hexproj）に書き出して保存してください。',
    en: 'Browser storage quota is full. Your current work is still in memory—export a .hexproj file to save it safely.',
  },
  QuotaExceededError: {
    ja: 'ブラウザの保存容量が上限に達しました。現在の作業はメモリ上に保持されているため、プロジェクトファイル（.hexproj）に書き出して保存してください。',
    en: 'Browser storage quota is full. Your current work is still in memory—export a .hexproj file to save it safely.',
  },
  HEX_RESET_NEW_EDITS_SAVED: {
    ja: 'リセットの処理中に編集が追加されたため、中止しました。現在の差分は保存済みです。リセットするにはもう一度確認してください。',
    en: 'Reset was cancelled because you made new edits while it was pending. The current delta was saved. Confirm again if you still want to reset.',
  },
  HEX_RESET_NEW_EDITS_UNSAVED: {
    ja: 'リセットの処理中に編集が追加されたため、中止しました。現在の編集は画面に残っていますが、最新の差分の保存は確認できていません。ファイルを切り替えたり再読込したりする前に、作業を書き出してください。',
    en: 'Reset was cancelled because you made new edits while it was pending. Your edits are still open, but the latest delta is not confirmed saved. Export your work before switching files or reloading.',
  },
  HEX_RESET_SOURCE_SAVE_ATTEMPT_FAILED: {
    ja: '切り替え前のファイルへの最後の自動保存が失敗しました。それより前に保存した差分が残っているかは未確認です。中止したリセットは新しいファイルには書き込んでいません。',
    en: 'The latest autosave request for the previous file did not succeed. An earlier saved copy may still be available. The cancelled reset did not write to the newly opened file.',
  },
  HEX_RESET_PERSISTENCE: {
    ja: 'リセット内容をすべての保存先に書き込めませんでした。再読込後に以前の編集が戻る可能性があります。',
    en: 'The reset could not be saved to all stores. Earlier edits may return after reloading.',
  },
  STORAGE_ERROR: {
    ja: 'ブラウザへの自動保存に失敗しました。ストレージ設定を確認するか、プロジェクトファイル（.hexproj）に書き出してください。',
    en: 'Failed to save to browser storage. Check storage permissions or export a .hexproj file.',
  },
  IDB_ERROR: {
    ja: 'ブラウザのデータベース（IndexedDB）への保存に失敗しました。プライベートブラウジングやストレージ容量不足が原因の可能性があります。現在の作業は画面上に保持されているため、プロジェクトファイル（.hexproj）に書き出してバックアップしてください。',
    en: 'Failed to save to browser IndexedDB. Export a .hexproj file to back up your work.',
  },
  'delta-preview-changed': {
    ja: '確認中に作業内容が変わったため、読み込みを中止しました。もう一度内容を確認してください。',
    en: 'Your work changed during confirmation. Review the changes and try again.',
  },
  'delta-confirmation-required': {
    ja: '変更点の置き換えには確認が必要です。',
    en: 'Confirm replacement before importing changes.',
  },
  DELTA_RESTORE_BLOCKED: {
    ja: '復元できない保存データを保護するため、このファイルの差分の自動保存を停止しました。新しい変更は差分ファイルに書き出してください。',
    en: 'Delta autosave is paused for this file to protect saved data that could not be restored. Export your new changes to a delta file.',
  },
  DELTA_JSON_TOO_LARGE: {
    ja: '変更点がファイルの容量上限を超えました。プロジェクト（.hexproj）を書き出してください。',
    en: 'The changes exceed the delta file size limit. Export a project (.hexproj) instead.',
  },
  ENTRY_TOO_LARGE: {
    ja: '変更点が自動保存の容量上限を超えました。プロジェクト（.hexproj）を書き出してください。',
    en: 'The changes exceed the autosave size limit. Export a project (.hexproj) instead.',
  },
  DELTA_ANNOTATION_TOO_LONG: {
    ja: '名前・メモ・型のいずれかが文字数上限を超えています。変更点を保存できません。',
    en: 'A name, note or type exceeds the length limit. Changes could not be saved.',
  },
  'delta-json-annotation-too-long': {
    ja: '変更点に文字数上限を超えた名前・メモ・型があるため、読み込みを中止しました。',
    en: 'Import cancelled because a name, note or type exceeds the length limit.',
  },
  'delta-json-invalid-patch': {
    ja: '変更点に不正な書き換えが含まれているため、読み込みを中止しました。',
    en: 'Import cancelled because the changes include an invalid patch.',
  },
  LEGACY_MIGRATION_RECOVERY: {
    ja: '以前の保存領域に別のメモが残っています。現在のプロジェクトの書き出しには含まれません。「保存した名前とメモ」で旧メモを別にコピーして確認してください。',
    en: 'A separate legacy copy is preserved but is not included in the current project export. Open Saved names & notes to copy and inspect the preserved legacy memos separately.',
  },
  LEGACY_MIGRATION_RECOVERY_READ: {
    ja: '旧メモの回復状態を読み取れませんでした。「保存した名前とメモ」で読み取りを再試行してください。',
    en: 'The legacy memo recovery reminder could not be checked. Retry reading it in Saved names & notes.',
  },
  LEGACY_MIGRATION_RECOVERY_VOLATILE: {
    ja: '以前の保存領域のメモは保全されていますが、この回復通知を保存できませんでした。再読み込み前に「保存した名前とメモ」で旧メモを別にコピーしてください。',
    en: 'A separate legacy copy is preserved, but this recovery reminder could not be saved. Before reloading, open Saved names & notes and copy the preserved legacy memos separately.',
  },
  ORDINARY_MEMO_JOURNAL_CONFLICT: {
    ja: '現在のメモと別の保存記録が一致しません。「保存した名前とメモ」で回復用コピーを確認してください。現在の書き出しには別の記録は含まれません。',
    en: 'A separate memo recovery record differs from current browser storage. Open Saved names & notes to inspect and copy it; the ordinary project export does not include that separate record.',
  },
  ORDINARY_MEMO_JOURNAL_PENDING: {
    ja: '確定を確認できていないメモの回復用記録があります。「保存した名前とメモ」で別に確認・コピーしてください。',
    en: 'A memo recovery record has not been confirmed. Open Saved names & notes to inspect and copy it separately.',
  },
  ORDINARY_MEMO_JOURNAL_READ: {
    ja: 'メモの回復用記録を完全に読み取れません。上書きを避け、「保存した名前とメモ」で読み取りを再試行してください。',
    en: 'Memo recovery records could not be read completely. Avoid overwriting them and retry reading in Saved names & notes.',
  },
  ORDINARY_MEMO_JOURNAL_CAPACITY: {
    ja: 'メモの回復用記録を保存できません。入力を保持し、「保存した名前とメモ」で回復用コピーを確認したうえで再試行してください。',
    en: 'Could not preserve the memo recovery record. Keep your draft, inspect separate recovery copies in Saved names & notes, then retry.',
  },
  DELTA_SCAN_INCOMPLETE: {
    ja: '保存領域の一部の読み込みが完了できなかったため、安全のため上書きを停止しました。プロジェクトを書き出してバックアップしてください。',
    en: 'Could not read all saved delta entries; overwriting was paused for safety. Export your project as a backup.',
  },
  INVALID_SNAPSHOT: {
    ja: '保存されたスナップショットデータが破損しているため復元できませんでした。バックアップファイル（.hexproj）があればそちらから読み込んでください。',
    en: 'The stored snapshot data is corrupted and could not be restored.',
  },
  SNAPSHOT_READ_ERROR: {
    ja: '保存されたデータの読み込みに失敗しました。ページを再読み込みするか、バックアップファイル（.hexproj）から復元してください。',
    en: 'Failed to read stored project snapshot data.',
  },
  HEX_PROJECT_EDIT_CHANGED: {
    ja: '読み込み中に編集または別の読み込みが行われたため、上書きしませんでした。もう一度お試しください。',
    en: 'Project edits changed during import. Nothing was replaced. Try again.',
  },
  HEX_PROJECT_BACKUP_INCOMPLETE: {
    ja: '復元が完了していないため、完全なバックアップを作成できません。前のバックアップを保持し、ファイルを開き直して再試行してください。',
    en: 'Project restoration is incomplete. Keep the previous backup and reopen the file before creating a new backup.',
  },
  PROJECT_RESTORE_INCOMPLETE: {
    ja: 'プロジェクトの読み込みが完了していません。以前のバックアップを保持しました。ファイルを開き直してください。',
    en: 'Project restoration is incomplete. The previous backup was kept. Reopen the file to retry.',
  },
  HEX_WORKSPACE_STALE: {
    ja: '別のファイルまたはスライスへ切り替わったため、処理を取り消しました。もう一度お試しください。',
    en: 'The operation was cancelled because the active file or slice changed. Please try again.',
  },
  'open-file-first': {
    ja: 'ファイルが開かれていません。先にバイナリを開いてください。',
    en: 'No file is open. Open a binary file first.',
  },
  'project-unbound': {
    ja: 'ファイルが開かれていないため、プロジェクト操作を実行できません。先にバイナリを開いてください。',
    en: 'No binary file is currently open for this project operation.',
  },
  'notes-unavailable': {
    ja: 'メモ・名前の保存領域が初期化されていないため、操作を完了できませんでした。ページを再読み込みして再試行してください。',
    en: 'The note store is not ready yet, so the operation could not be completed.',
  },
};

function normalizeLang(lang) {
  return String(lang || 'ja').toLowerCase().startsWith('en') ? 'en' : 'ja';
}

function resolveErrorCode(error) {
  if (error == null) return null;
  if (typeof error === 'string') {
    const trimmed = error.trim();
    if (Object.prototype.hasOwnProperty.call(MESSAGES, trimmed)) return trimmed;
    if (/quotaexceeded/i.test(trimmed)) return 'QUOTA_EXCEEDED';
    return null;
  }
  if (typeof error === 'object') {
    const candidates = [error.code, error.name, error.reason, error.message, error.cause?.code, error.cause?.name];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (Object.prototype.hasOwnProperty.call(MESSAGES, trimmed)) return trimmed;
      if (/quotaexceeded/i.test(trimmed)) return 'QUOTA_EXCEEDED';
    }
  }
  return null;
}

export function formatProjectError(error, lang = 'ja') {
  const locale = normalizeLang(lang);
  const code = resolveErrorCode(error);
  if (code && MESSAGES[code]) {
    return MESSAGES[code][locale];
  }
  return locale === 'en'
    ? 'Could not complete the project operation. Check the file format or storage availability and try again.'
    : 'プロジェクトの保存または読み込みを完了できませんでした。ファイルの形式やブラウザの保存容量を確認して再度お試しください。';
}
