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
  assistant: [['path', { d: 'M4 4h16v13H9l-5 4V4Zm4 4 3 3-3 3m5 0h3' }]],
  bookmark: [['path', { d: 'M6 3h12v18l-6-4-6 4z' }]],
  network: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M3 12h18M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18' }]],
  wrap: [['path', { d: 'M3 5h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 17h5' }]],
  'goal-hp': [['path', { d: 'M12 21 4 13C-2 6 7 1 12 7c5-6 14-1 8 6z' }]],
  'goal-attack': [['path', { d: 'm8 13 9-9 4-1-1 4-9 9M5 11l8 8M4 20l5-5m-6 4 2 2' }]],
  'goal-damage': [['path', { d: 'M13 2 4 14h7l-1 8 10-13h-8z' }]],
  'goal-money': [['circle', { cx: 9, cy: 14, r: 6 }], ['path', { d: 'M10 6a6 6 0 1 1 8 9m-9-3v4' }]],
  'goal-battle-money': [['path', { d: 'M4 7h15v13H4a1 1 0 0 1-1-1V6q0-2 2-2h12M21 11h-6v5h6z' }]],
  'goal-item': [['path', { d: 'm12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10M7 5l9 5' }]],
  'goal-level': [['path', { d: 'M12 20V9m-6 6 6-6 6 6M5 4h14' }]],
  'goal-score': [['path', { d: 'M4 20v-8h4v8m2 0V4h4v16m2 0V9h4v11' }]],
  'goal-medal': [['circle', { cx: 12, cy: 9, r: 6 }], ['path', { d: 'm8 14-1 8 5-3 5 3-1-8' }]],
  'goal-ads': [['path', { d: 'M3 9h5l12-5v15L8 14H3zM6 14l2 6h3l-2-5M8 9v5' }]],
  'goal-purchase': [['path', { d: 'M5 7h14l2 14H3zM9 10V6a3 3 0 0 1 6 0v4' }]],
  'goal-cooldown': [['circle', { cx: 12, cy: 14, r: 8 }], ['path', { d: 'M10 2h4M12 6V2m6 6 2-2m-8 8 3-4' }]],
  'goal-speed': [['path', { d: 'M3 18a10 10 0 1 1 18 0zM12 15l5-6M5 13h1m6-7v1m-5 1 1 1' }]],
  investigate: [['circle', { cx: 10.5, cy: 10.5, r: 6 }], ['path', { d: 'M15 15l5 5' }]],
  code: [['path', { d: 'M8.5 7L3.5 12l5 5' }], ['path', { d: 'M15.5 7l5 5-5 5' }], ['path', { d: 'M13.5 4.5l-3 15' }]],
  explorer: [['path', { d: 'M9 6.5h11M9 12h11M9 17.5h11' }], ['circle', { cx: 4.75, cy: 6.5, r: 1.1 }], ['circle', { cx: 4.75, cy: 12, r: 1.1 }], ['circle', { cx: 4.75, cy: 17.5, r: 1.1 }]],
  results: [['path', { d: 'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0' }]],
  copy: [['path', { d: 'M8.5 8.5h11v11h-11z' }], ['path', { d: 'M15.5 8.5v-4h-11v11h4' }]],
  callers: [['path', { d: 'M4 12h11M10.5 7.5L15 12l-4.5 4.5M19.5 5v14' }]],
  close: [['path', { d: 'M6.5 6.5l11 11M17.5 6.5l-11 11' }]],
  open: [['path', { d: 'M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z' }]],
  back: [['path', { d: 'M14.5 6l-6 6 6 6' }]],
  forward: [['path', { d: 'M9.5 6l6 6-6 6' }]],
  undo: [['path', { d: 'M8.5 5.5l-4 4 4 4' }], ['path', { d: 'M5 9.5h9a5 5 0 0 1 0 10h-3.5' }]],
  redo: [['path', { d: 'M15.5 5.5l4 4-4 4' }], ['path', { d: 'M19 9.5h-9a5 5 0 0 0 0 10h3.5' }]],
  more: [['circle', { cx: 6, cy: 12, r: 1 }], ['circle', { cx: 12, cy: 12, r: 1 }], ['circle', { cx: 18, cy: 12, r: 1 }]],
  settings: [['path', { d: 'M4 7.5h9M18.5 7.5H20M4 16.5h1.5M11 16.5h9' }], ['circle', { cx: 15.75, cy: 7.5, r: 2.5 }], ['circle', { cx: 8.25, cy: 16.5, r: 2.5 }]],
  learn: [['path', { d: 'M12 7c-1.7-1.4-4.2-2-8-2v13c3.8 0 6.3.6 8 2 1.7-1.4 4.2-2 8-2V5c-3.8 0-6.3.6-8 2z' }], ['path', { d: 'M12 7v13' }]],
  help: [['circle', { cx: 12, cy: 12, r: 8.5 }], ['path', { d: 'M9.7 9.5a2.4 2.4 0 1 1 3.5 2.1c-.8.4-1.2.9-1.2 1.7' }], ['path', { d: 'M12 16.4v.01' }]],
  advanced: [['path', { d: 'M9.5 4h5M10.5 4v5.5L5.2 17.8A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.3-2.2L13.5 9.5V4' }], ['path', { d: 'M8 14.5h8' }]],
  patch: [['path', { d: 'M4.5 19.5l1-4L16 5l3 3L8.5 18.5z' }], ['path', { d: 'M13.75 7.25l3 3' }]],
  report: [['path', { d: 'M6.5 3.5h7l4 4v13h-11z' }], ['path', { d: 'M9.5 11.5h5M9.5 15h5' }]],
  export: [['path', { d: 'M12 15V4.5M8 8l4-4 4 4' }], ['path', { d: 'M4.5 14.5v5h15v-5' }]],
  import: [['path', { d: 'M12 4.5V15M8 11.5l4 4 4-4' }], ['path', { d: 'M4.5 14.5v5h15v-5' }]],
  exchange: [['path', { d: 'M5 8.5h14l-3.5-3.5M19 15.5H5l3.5 3.5' }]],
  type: [['path', { d: 'M5 7V5h14v2M12 5v14M9.5 19h5' }]],
  tree: [['path', { d: 'M6 4.5v11.5a2 2 0 0 0 2 2h4M6 9.5h6' }], ['path', { d: 'M14.5 7.5h5v4h-5zM14.5 16h5v4h-5z' }]],
  diff: [['path', { d: 'M4.5 4.5h6v15h-6zM13.5 4.5h6v15h-6z' }], ['path', { d: 'M6.25 12h2.5M15.25 12h2.5M16.5 10.75v2.5' }]],
  info: [['circle', { cx: 12, cy: 12, r: 8.5 }], ['path', { d: 'M12 11v5M12 7.9v.01' }]],
  sections: [['path', { d: 'M4.5 5h15v4h-15zM4.5 10h15v4h-15zM4.5 15h15v4h-15z' }]],
  structure: [['path', { d: 'M9 4.5c-2 0-2.5 1-2.5 2.7v2.3c0 1.5-.7 2.5-2 2.5 1.3 0 2 1 2 2.5v2.3c0 1.7.5 2.7 2.5 2.7M15 4.5c2 0 2.5 1 2.5 2.7v2.3c0 1.5.7 2.5 2 2.5-1.3 0-2 1-2 2.5v2.3c0 1.7-.5 2.7-2.5 2.7' }]],
  tools: [['path', { d: 'M21 6.7a6 6 0 0 1-7.6 7.6l-6.3 6.3a2.6 2.6 0 0 1-3.7-3.7l6.3-6.3A6 6 0 0 1 17.3 3l-4 4 3.7 3.7Z' }]],
  reset: [['path', { d: 'M5 5v4.5h4.5' }], ['path', { d: 'M5.3 9.5A7.5 7.5 0 1 1 4.5 13' }]],
  history: [['path', { d: 'M4.5 12a7.5 7.5 0 1 0 2.4-5.5L4.5 8.8' }], ['path', { d: 'M4.5 4.5v4.3h4.3M12 8v4.3l3 1.7' }]],
  sidebar: [['path', { d: 'M5.5 5h13A2.5 2.5 0 0 1 21 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5v-9A2.5 2.5 0 0 1 5.5 5zM9.5 5v14M5.6 8.5h1.3M5.6 11.5h1.3' }]],
  'open-in': [['path', { d: 'M8 16.5 17 7.5M10 7h7.5v7.5' }]],
  'side-pane': [['path', { d: 'M5.5 5h13A2.5 2.5 0 0 1 21 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5v-9A2.5 2.5 0 0 1 5.5 5zM14.5 5v14M17.1 8.5h1.3M17.1 11.5h1.3' }]],
  'row-space': [['path', { d: 'M11 6h9M11 12h9M11 18h9M5.5 6.5v11M3.5 8.5l2-2 2 2M3.5 15.5l2 2 2-2' }]],
  sample: [['path', { d: 'M8 5.5l10.5 6.5L8 18.5z' }]],
  history: [['circle', { cx: 12, cy: 12, r: 8 }], ['path', { d: 'M12 7.5V12l3 2' }]],
  star: [['path', { d: 'M12 4l2.4 5 5.6.8-4 3.9 1 5.5-5-2.7-5 2.7 1-5.5-4-3.9 5.6-.8z' }]],
  columns: [['path', { d: 'M5.5 5h13A2.5 2.5 0 0 1 21 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5v-9A2.5 2.5 0 0 1 5.5 5zM3 9.5h18M10 9.5V19M15.5 9.5V19' }]],
  folder: [['path', { d: 'M3.5 7.5A1.5 1.5 0 0 1 5 6h4.2l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5V17a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 17z' }]],
  trash: [['path', { d: 'M5 7.5h14M9.5 7.5V5h5v2.5M7 7.5l.8 11.5h8.4L17 7.5M10.5 11v5M13.5 11v5' }]],
  grip: [['path', { d: 'M5 9.5h14M5 14.5h14' }]],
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
