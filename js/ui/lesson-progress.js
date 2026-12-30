// @ts-check
import { saveProgress } from '../learn.js';
import { pick } from '../i18n.js';
import { toast } from '../ui.js';

/** Shared by the chapter screen and legacy sheet; never claim an unsaved change. */
export function persistLessonProgress(progress, afterAttempt = null) {
  const saved = saveProgress(progress);
  // A Next action can continue reading even if persistence fails, but a new
  // legacy Sheet removes a plain toast. Notify only after the transition.
  try {
    afterAttempt?.();
  } finally {
    // A destination can fail to render; do not lose the save warning.
    if (!saved) toast(pick('学習の進捗を保存できませんでした。ブラウザの空き容量と保存設定を確認してください。',
      'Learning progress was not saved. Check your browser storage settings and available space.'));
  }
  return saved;
}
