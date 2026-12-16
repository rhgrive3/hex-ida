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

const SVG_NS = 'http://www.w3.org/2000/svg';
const MARK = 'M12 3.2 19.4 7.4v9.2L12 20.8 4.6 16.6V7.4z';
const SPARK = 'M12 8.6v6.8M9.1 10.3l5.8 3.4M14.9 10.3l-5.8 3.4';

/** A stroked, unfilled icon path in the current text colour. */
function strokePath(d, attributes) {
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  for (const [name, value] of Object.entries(attributes)) path.setAttribute(name, value);
  return path;
}

export function createLauncher({ onToggle }) {
  const root = h('button', 'ai-launcher');
  root.type = 'button';
  root.id = 'ai-launcher';
  root.setAttribute('aria-expanded', 'false');
  root.setAttribute('aria-controls', 'ai-panel');
  root.setAttribute('aria-label', pick('AI アシスタントを開く', 'Open AI assistant'));
  root.title = pick('AI アシスタント', 'AI assistant');

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ai-launcher-mark');
  svg.append(
    strokePath(MARK, { 'stroke-linejoin': 'round' }),
    strokePath(SPARK, { 'stroke-linecap': 'round' }),
  );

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
