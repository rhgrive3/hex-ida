// @ts-check
// Inset groups of rows: a label on the left, one control on the right. Settings,
// 高度な機能 and 「表示」 of the index are made of these and nothing else.
// The look is in css/screens/library.css.
import { h, uiButton } from './primitives.js';
import { icon } from './icons.js';

let rowGroupCount = 0;

/** @param {string} title @param {any[]} rows @param {{ note?: string, cls?: string }} [options] */
export function rowGroup(title, rows, { note = '', cls = '' } = {}) {
  const root = h('section', ('ui-rows ' + cls).trim());
  if (title) {
    const heading = h('h2', 'ui-rows-title');
    const name = h('span', null, title);
    name.id = `ui-row-group-${++rowGroupCount}`;
    heading.append(name);
    root.append(heading);
    root.setAttribute('aria-labelledby', name.id);
  }
  const list = h('div', 'ui-rows-list');
  list.append(...rows.filter(Boolean));
  root.append(list);
  if (note) root.append(h('p', 'ui-rows-note', note));
  return root;
}

/** The words of a row: its name, and one line only where the name is not enough. */
export function rowWords(label, hint = '') {
  if (!hint) return h('span', 'ui-row-words ui-row-label ui-setting-label', label);
  const words = h('span', 'ui-row-words');
  words.append(h('span', 'ui-row-label ui-setting-label', label), h('span', 'ui-row-hint', hint));
  return words;
}

/** @param {string} label @param {any} control @param {{ hint?: string, cls?: string, tag?: string }} [options] */
export function controlRow(label, control, { hint = '', cls = '', tag = 'div' } = {}) {
  const root = h(tag, ('ui-row ui-setting-row ' + cls).trim());
  root.append(rowWords(label, hint), control);
  return root;
}

/** A row that is one switch. The whole row can be pressed. */
export function switchRow(label, on, onChange, { hint = '', cls = '' } = {}) {
  const root = h('button', ('ui-row ui-switch-row ' + cls).trim());
  root.type = 'button';
  root.setAttribute('role', 'switch');
  root.setAttribute('aria-label', label);
  const set = value => { root.setAttribute('aria-checked', String(value)); };
  set(!!on);
  const mark = h('span', 'ui-switch');
  mark.setAttribute('aria-hidden', 'true');
  root.append(rowWords(label, hint), mark);
  root.addEventListener('click', () => {
    const next = root.getAttribute('aria-checked') !== 'true';
    set(next);
    if (onChange(next) === false) set(!next);
  });
  return root;
}

/** @param {string} label @param {[string, string][]} options @param {string} value @param {(value: string) => void} onChange */
export function selectControl(label, options, value, onChange) {
  const select = h('select', 'ui-row-select');
  select.setAttribute('aria-label', label);
  for (const [id, title] of options) {
    const option = h('option', null, title);
    option.value = id;
    if (id === value) option.selected = true;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

/** A row that opens or does something. */
export function actionRow(label, onClick, { hint = '', value = '', glyph = '', destructive = false, opens = false, cls = '' } = {}) {
  const root = uiButton('', { cls: ['ui-row ui-action-row', destructive && 'is-destructive', cls].filter(Boolean).join(' '), onClick });
  const drawn = glyph ? icon(glyph, { size: 20, cls: 'ui-icon ui-row-glyph' }) : null;
  root.replaceChildren(...[drawn, rowWords(label, hint), value && h('span', 'ui-row-value', value),
    opens && icon('forward', { size: 16, cls: 'ui-icon ui-row-chevron' })].filter(Boolean));
  return root;
}
