// @ts-check
/* Shared line icons for product chrome.
 *
 * The primary navigation used to print Unicode glyphs (⌕ ⌘ ☷ ✓) as its icons.
 * Their size, weight and baseline differ per font and per platform, so the four
 * destinations never lined up and read as placeholders. These are drawn on one
 * 24px grid with one stroke width, inherit `currentColor`, and are hidden from
 * assistive technology: the visible label is the accessible name. */

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICONS = Object.freeze({
  investigate: [['circle', { cx: 10.5, cy: 10.5, r: 6 }], ['path', { d: 'M15 15l5 5' }]],
  code: [['path', { d: 'M8.5 7L3.5 12l5 5' }], ['path', { d: 'M15.5 7l5 5-5 5' }], ['path', { d: 'M13.5 4.5l-3 15' }]],
  explorer: [['path', { d: 'M9 6.5h11M9 12h11M9 17.5h11' }], ['circle', { cx: 4.75, cy: 6.5, r: 1.1 }], ['circle', { cx: 4.75, cy: 12, r: 1.1 }], ['circle', { cx: 4.75, cy: 17.5, r: 1.1 }]],
  results: [['path', { d: 'M12 3.5l7 2.75v5.25c0 4.25-2.9 7.6-7 9-4.1-1.4-7-4.75-7-9V6.25z' }], ['path', { d: 'M8.75 12.25l2.25 2.25 4.25-4.5' }]],
  close: [['path', { d: 'M6.5 6.5l11 11M17.5 6.5l-11 11' }]],
});

export function hasIcon(name) {
  return Object.prototype.hasOwnProperty.call(ICONS, name);
}

export function icon(name, { size = 20, cls = 'ui-icon' } = {}) {
  const parts = ICONS[name];
  if (!parts || typeof document === 'undefined' || typeof document.createElementNS !== 'function') return null;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (cls) svg.setAttribute('class', cls);
  for (const [tag, attrs] of parts) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    svg.append(node);
  }
  return svg;
}
