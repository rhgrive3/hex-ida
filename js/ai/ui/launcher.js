/*
 * The launcher.
 *
 * One 48px target, bottom-right, above the safe area and clear of the bottom
 * navigation. It is the assistant's entire footprint while closed: no banner,
 * no permanent sidebar, no hero. State is carried by shape and text as well as
 * colour — a ring while working, a dot when there is something unread — and it
 * never flashes or animates on error, because an analyst reading assembly
 * should not be interrupted by a widget.
 */
import { h } from '../../ui/primitives.js';
import { pick } from '../../i18n.js';

const MARK = 'M7 18H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-6 4z';

export function createLauncher({ onToggle }) {
  const root = h('button', 'ai-launcher');
  root.type = 'button';
  root.id = 'ai-launcher';
  root.setAttribute('aria-expanded', 'false');
  root.setAttribute('aria-label', pick('AI アシスタントを開く', 'Open AI assistant'));
  root.title = pick('AI アシスタント', 'AI assistant');

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ai-launcher-mark');
  const hex = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  hex.setAttribute('d', MARK);
  hex.setAttribute('fill', 'none');
  hex.setAttribute('stroke', 'currentColor');
  hex.setAttribute('stroke-width', '1.6');
  hex.setAttribute('stroke-linejoin', 'round');
  const spark = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  spark.setAttribute('d', 'M7 8l3 3-3 3m6 0h4');
  spark.setAttribute('fill', 'none');
  spark.setAttribute('stroke', 'currentColor');
  spark.setAttribute('stroke-width', '1.6');
  spark.setAttribute('stroke-linecap', 'round');
  svg.append(hex, spark);

  const badge = h('span', 'ai-launcher-badge');
  badge.setAttribute('aria-hidden', 'true');
  root.append(svg, badge);
  root.addEventListener('click', onToggle);

  let isOpen = false;
  const syncLabels = (open = isOpen) => {
    root.title = pick('AI アシスタント', 'AI assistant');
    root.setAttribute('aria-label', open
      ? pick('AI アシスタントを閉じる', 'Close AI assistant')
      : pick('AI アシスタントを開く', 'Open AI assistant'));
  };

  return {
    root,
    setOpen(open) {
      isOpen = !!open;
      root.setAttribute('aria-expanded', String(isOpen));
      syncLabels(isOpen);
      root.classList.toggle('open', isOpen);
    },
    refreshLanguage(open = isOpen) {
      syncLabels(!!open);
    },
    /** @param {'idle'|'running'|'attention'} state */
    setState(state) {
      root.dataset.state = state;
      if (state === 'running') root.setAttribute('aria-busy', 'true');
      else root.removeAttribute('aria-busy');
    },
    setUnread(count) {
      root.dataset.unread = count > 0 ? String(count) : '';
      badge.textContent = count > 0 ? String(Math.min(9, count)) : '';
    },
    destroy() { root.remove(); },
  };
}

export default createLauncher;
