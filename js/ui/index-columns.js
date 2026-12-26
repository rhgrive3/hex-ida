// @ts-check
import { h } from './primitives.js';
import { pick } from '../i18n.js';

/** What each index lists, column by column. The widths are in css/native.css. */
const COLUMNS = {
  strings: () => [pick('文字列', 'Text'), pick('アドレス', 'Address'), pick('セクション', 'Section')],
  classes: () => [pick('名前', 'Name'), pick('種類', 'Kind')],
  data: () => [pick('名前', 'Name'), pick('アドレス', 'Address'), pick('セクション', 'Section'), pick('参照元', 'References')],
  external: () => [pick('名前', 'Name'), pick('アドレス', 'Address'), pick('参照元', 'References')],
  sections: () => [pick('名前', 'Name'), pick('アドレス', 'Address'), pick('大きさ', 'Size')],
};

/** Column titles for an index that is always in address order. */
export function indexColumns(scope) {
  const labels = COLUMNS[scope]?.();
  if (!labels) return null;
  const root = h('div', 'nt-columns');
  root.setAttribute('aria-hidden', 'true'); // every row already says what it holds
  for (const label of labels) root.append(h('span', 'nt-column', label));
  return root;
}
