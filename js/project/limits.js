/**
 * Shared project & annotation safety limits.
 * Leaf module with zero internal dependencies so both NoteStore and
 * project validation can import these constants without cycles.
 */

export const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
export const MAX_NAME_LENGTH = 256;
export const MAX_COMMENT_LENGTH = 2000;
export const MAX_TYPE_LENGTH = 128;
export const MAX_VAR_KEY_LENGTH = 256;
export const MAX_PATCH_ENTRIES = 100_000;

// Membership is stored only on the bookmark. Old records without folder remain
// unfiled, and deleting a folder never deletes its bookmarks (REG-BOOKMARK-FOLDER).
export const MAX_FOLDER_UNITS = 64;
export function folderName(raw) {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(raw)) return null;
  const name = raw.trim().normalize('NFC');
  // Invisible-only names and lone UTF-16 surrogates render as empty or
  // indistinguishable labels. Preserve ordinary names and valid emoji ZWJ.
  if (name && (/^[\p{White_Space}\p{Default_Ignorable_Code_Point}]*$/u.test(name) || /[\ud800-\udfff]/u.test(name))) return null;
  return name.length <= MAX_FOLDER_UNITS ? name : null;
}
export function folderFields(raw) {
  const folder = folderName(raw);
  return folder ? { folder } : {};
}
