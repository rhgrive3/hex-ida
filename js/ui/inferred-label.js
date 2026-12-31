// @ts-check
// REG-INFERRED-HEAD (tests/ui/inferred-names.browser.mjs): the inferred name
// of sub_10044… was a paragraph over the pseudo-C, a row and a disclosure in
// the overview, and absent from the other views. It is one label in the head
// of the function now, the same on each view: the word 推定, the name, and ⓘ
// with the whole name, its grounds and the way to use it. The title stays the
// symbol; a file name or the reader's own name is stronger and hides it.
import { h, noteButton, uiButton } from './primitives.js';
import { workspaceInferredName, inferredGrounds } from './inferred-name.js';
import { pick } from '../i18n.js';

const EVENTS = ['hex:wasm-analysis-updated', 'hex:symbol-renamed', 'hex:notes-attached', 'hex:analysis-propagated'];

/**
 * @param {any} app
 * @param {{ head: HTMLElement }} view the function screen the label belongs to
 * @param {bigint} address
 */
export function mountInferredLabel(app, view, address) {
  let shown = '';
  /** @type {HTMLElement | null} */
  let label = null;
  const sync = () => {
    const inferred = workspaceInferredName(app, address);
    const grounds = inferred ? inferredGrounds(inferred) : [];
    const key = inferred ? JSON.stringify([inferred.name, grounds, pick('ja', 'en')]) : '';
    // An analysis that changed nothing must not close the note being read.
    if (key === shown) return;
    shown = key;
    label?.remove();
    label = null;
    view.head.classList?.toggle?.('has-inferred', !!inferred);
    if (!inferred) return;
    label = noteButton(null, { label:pick(`推定名 ${inferred.name}、根拠を表示`, `Inferred name ${inferred.name}, show why`) });
    label.classList.add('ui-inferred-label');
    const button = label.querySelector('.ui-note-button');
    const note = label.querySelector('.ui-note-popover');
    button?.prepend(h('span', 'ui-inferred-state', pick('推定', 'Inferred')), h('span', 'ui-inferred-text', inferred.name));
    note?.append(
      h('p', 'ui-inferred-whole', inferred.name),
      h('p', null, pick('この関数の内容から付けた仮の名前です。', 'A working name, made from what this function contains.')),
    );
    if (grounds.length) {
      const list = h('ul', 'ui-inferred-grounds');
      list.append(...grounds.map(line => h('li', null, line)));
      note?.append(list);
    }
    note?.append(uiButton(pick('この名前を使う', 'Use this name'), {
      cls:'ui-secondary-action ui-inferred-use',
      onClick:async () => {
        /** @type {any} */ (note).hidePopover?.();
        // The editor opens with the name filled in; nothing is saved before 決定.
        const { showRename } = await import('../tools.js');
        await showRename(app, address, { suggested:inferred.name });
      },
    }));
    view.head.append(label);
  };
  sync();
  for (const event of EVENTS) document.addEventListener(event, sync);
  return { sync, dispose:() => { for (const event of EVENTS) document.removeEventListener(event, sync); } };
}
