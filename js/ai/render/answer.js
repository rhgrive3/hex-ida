/* Answer prose -> DOM. Text only: no HTML from a model ever reaches innerHTML. */
import { h } from '../../ui/primitives.js';

const ADDRESS_RE = /\b(0x[0-9a-fA-F]{1,16})\b/g;

function appendTextWithAddressLinks(parent, text, onAddressClick) {
  const source = text == null ? '' : String(text);
  if (!source) return;
  if (typeof onAddressClick !== 'function') {
    parent.append(document.createTextNode(source));
    return;
  }
  let last = 0;
  ADDRESS_RE.lastIndex = 0;
  let hit;
  while ((hit = ADDRESS_RE.exec(source))) {
    if (hit.index > last) parent.append(document.createTextNode(source.slice(last, hit.index)));
    const address = hit[1];
    const link = h('a', 'ai-address-link mono', address);
    link.href = '#';
    link.dataset.address = address;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      onAddressClick(address);
    });
    parent.append(link);
    last = hit.index + address.length;
  }
  if (last < source.length) parent.append(document.createTextNode(source.slice(last)));
}

function segments(parent, list, options) {
  const onAddressClick = options?.onAddressClick;
  for (const segment of list) {
    if (segment.t === 'code') {
      const code = h('code', 'ai-inline-code mono');
      appendTextWithAddressLinks(code, segment.v, onAddressClick);
      parent.append(code);
    } else if (segment.t === 'strong') {
      const strong = h('strong');
      appendTextWithAddressLinks(strong, segment.v, onAddressClick);
      parent.append(strong);
    } else {
      appendTextWithAddressLinks(parent, segment.v, onAddressClick);
    }
  }
}

/**
 * @param {Array} blocks output of normalize.parseAnswer
 * @param {{onAddressClick?: (address: string) => void}} [options]
 * @returns {HTMLElement}
 */
export function renderAnswer(blocks, options = {}) {
  const root = h('div', 'ai-answer');
  for (const block of blocks || []) {
    if (block.type === 'heading') {
      root.append(h('h3', 'ai-answer-heading', block.text));
      continue;
    }
    if (block.type === 'code') {
      const pre = h('pre', 'ai-answer-code mono');
      pre.tabIndex = 0;
      pre.textContent = block.text;
      root.append(pre);
      continue;
    }
    if (block.type === 'bullets') {
      const list = h('ul', 'ai-answer-list');
      for (const item of block.items) {
        const li = h('li');
        segments(li, item, options);
        list.append(li);
      }
      root.append(list);
      continue;
    }
    const p = h('p', 'ai-answer-p');
    segments(p, block.segments || [], options);
    root.append(p);
  }
  return root;
}

export default renderAnswer;
