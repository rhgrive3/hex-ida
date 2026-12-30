// @ts-check
/*
 * The map of the code: every function of the open file on one thin band.
 *
 * Bright blocks have a name, dim ones do not, the lit one is on screen and an
 * amber tick is a bookmark. Pressing the band opens the function there. It
 * repeats the function list for the pointer only, like the scroll scrubber,
 * so it is hidden from assistive technology.
 *
 * The cost depends on the width of the band, not on the size of the file: one
 * lookup per device pixel.
 */
import { pick } from '../i18n.js';
import { uiRoot } from '../ui-root.js';
import { h } from './primitives.js';

const REDRAW_DELAY = 250;
const DARK = { named: ['#879afa', '#6278d4'], unnamed: ['#3a486f', '#283456'], gap: '#141927', current: '#5cf2c0', mark: '#f5b942' };
const LIGHT = { named: ['#6f86ee', '#93a5f5'], unnamed: ['#d3dbec', '#e1e7f3'], gap: '#f2f5fb', current: '#0b9d77', mark: '#d98a00' };

/** @param {ArrayLike<bigint>} starts sorted @param {bigint} address */
export function floorIndex(starts, address) {
  let lo = 0;
  let hi = starts.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= address) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

// The setting of the app wins over the system.
function isDark(root) {
  const set = uiRoot()?.dataset?.theme;
  if (set === 'dark' || set === 'light') return set === 'dark';
  return root.ownerDocument?.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true;
}

/**
 * What each pixel column shows. A column that spans several functions shows
 * the one its first byte belongs to; columns before the first start are -1.
 * @param {{ starts: ArrayLike<bigint>, from: bigint, size: bigint, width: number }} options
 * @returns {Int32Array}
 */
export function mapColumns({ starts, from, size, width }) {
  const columns = new Int32Array(Math.max(0, width)).fill(-1);
  if (size <= 0n) return columns;
  const first = floorIndex(starts, from - 1n) + 1;
  for (let x = 0; x < columns.length; x++) {
    const index = floorIndex(starts, from + (size * BigInt(x)) / BigInt(columns.length));
    // A start before this region belongs to another section.
    if (index >= first) columns[x] = index;
  }
  return columns;
}

/**
 * @param {{
 *   starts: () => (ArrayLike<bigint> | null),
 *   region: () => any,
 *   nameAt: (address: bigint) => (string | null),
 *   currentFunction: () => (bigint | null),
 *   bookmarks: () => bigint[],
 *   open: (address: bigint) => void,
 * }} options
 */
export function createFileMap({ starts, region, nameAt, currentFunction, bookmarks, open }) {
  const root = h('div', 'ui-file-map');
  root.setAttribute('aria-hidden', 'true');
  let locationTitle = '';
  const updateTitle = () => {
    const description = pick('ファイル内の関数の位置。押すとその位置へ移動します。', 'Function positions in the file. Click to jump.');
    const hint = locationTitle ? locationTitle + '\n' + description : description;
    if (root.title !== hint) root.title = hint;
  };
  const clearLocation = () => { locationTitle = ''; delete root.dataset.location; updateTitle(); };
  updateTitle();
  document.addEventListener('hex:language-changed', updateTitle);
  const canvas = document.createElement('canvas');
  root.append(canvas);
  root.hidden = true;

  /** @type {Int32Array | null} */
  let columns = null;
  /** @type {ArrayLike<bigint> | null} */
  let shownStarts = null;
  let timer = 0;
  let lit = null;
  let destroyed = false;

  const functionAtPointer = (event) => {
    const box = root.getBoundingClientRect();
    if (!columns?.length || !shownStarts || starts() !== shownStarts || !box.width) return null;
    const x = Math.min(columns.length - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * columns.length)));
    return columns[x] >= 0 ? shownStarts[columns[x]] : null;
  };

  function draw() {
    clearTimeout(timer);
    timer = 0;
    // CSS decides where there is room for it; nothing is computed elsewhere.
    if (destroyed || !root.offsetWidth) return;
    const context = canvas.getContext?.('2d');
    const area = region();
    const list = starts();
    if (!context || !area || area.vmAddr == null || !list?.length) {
      columns = null;
      clearLocation();
      if (context) context.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const scale = Math.min(2, globalThis.devicePixelRatio || 1);
    const width = Math.round(root.clientWidth * scale);
    const height = Math.round(root.clientHeight * scale);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const from = BigInt(area.vmAddr);
    const size = BigInt(area.size);
    columns = mapColumns({ starts: list, from, size, width });
    shownStarts = list;
    const current = currentFunction();
    lit = current;
    const css = getComputedStyle(root);
    const own = (key, fallback) => css.getPropertyValue('--map-' + key).trim() || fallback;
    const base = isDark(root) ? DARK : LIGHT;
    const COLORS = {
      named: [own('named', base.named[0]), own('named-2', base.named[1])],
      unnamed: [own('unnamed', base.unnamed[0]), own('unnamed-2', base.unnamed[1])],
      gap: own('gap', base.gap), current: own('current', base.current), mark: own('mark', base.mark),
    };
    context.fillStyle = COLORS.gap;
    context.fillRect(0, 0, width, height);
    let currentX = -1;
    let currentWidth = 0;
    let hasVisibleColumn = false;
    for (let x = 0; x < width;) {
      const index = columns[x];
      let end = x + 1;
      while (end < width && columns[end] === index) end++;
      if (index >= 0) {
        hasVisibleColumn = true;
        const start = list[index];
        const name = nameAt(start);
        context.fillStyle = COLORS[name && !/^(?:sub|loc|func?)_[0-9a-f]+$/i.test(name) ? 'named' : 'unnamed'][index & 1];
        context.fillRect(x, 0, end - x, height);
        if (start === current) { currentX = x; currentWidth = end - x; }
      }
      x = end;
    }
    if (!hasVisibleColumn) clearLocation();
    const xOf = (address) => (address >= from && address < from + size ? Number(((address - from) * BigInt(width)) / size) : -1);
    if (current != null && currentX < 0) currentX = xOf(current);
    if (currentX >= 0) {
      // Too narrow to see in a large file: at least three points wide.
      const shown = Math.max(currentWidth, Math.round(3 * scale));
      context.fillStyle = COLORS.current;
      // In a small file one function can be a third of the band: underline it
      // there instead of flooding the band with the marker colour.
      const top = shown > 40 * scale ? height - Math.round(5 * scale) : 0;
      context.fillRect(Math.min(currentX, width - shown), top, shown, height - top);
      context.fillStyle = base === DARK ? '#fff' : '#14213d';
      context.fillRect(currentX, 0, Math.max(1, Math.round(scale)), height);
    }
    context.fillStyle = COLORS.mark;
    for (const address of bookmarks()) {
      const x = xOf(address);
      if (x >= 0) context.fillRect(x, 0, Math.max(1, Math.round(2 * scale)), Math.ceil(height / 2));
    }
  }

  // Discovery reports many times a second; the band follows at its own pace.
  const invalidate = () => { if (!timer && !destroyed && !root.hidden) timer = setTimeout(draw, REDRAW_DELAY); }; // clock-ok: paces redraws of the band (UI only)

  // The band is painted, not styled, so it repaints when the theme changes.
  const scheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  scheme?.addEventListener?.('change', invalidate);
  const themed = uiRoot();
  const theme = themed && typeof MutationObserver === 'function' ? new MutationObserver(invalidate) : null;
  theme?.observe(themed, { attributes: true, attributeFilter: ['data-theme'] });

  root.addEventListener('pointermove', (event) => {
    const start = functionAtPointer(event);
    locationTitle = start == null ? '' : `${nameAt(start) || ''}\n0x${start.toString(16).toUpperCase()}`.trim();
    updateTitle();
    if (locationTitle) {
      root.dataset.location = locationTitle.replace('\n', '  ');
      root.style.setProperty('--map-x', event.offsetX + 'px');
    } else delete root.dataset.location;
  });
  root.addEventListener('pointerleave', clearLocation);
  root.addEventListener('click', (event) => {
    const start = functionAtPointer(event);
    if (start != null) open(start);
  });
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => draw()) : null;
  observer?.observe(root);

  return {
    root,
    draw,
    invalidate,
    resetFile() {
      if (shownStarts) canvas.getContext?.('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      columns = null;
      shownStarts = null;
      lit = null;
      clearLocation();
      invalidate();
    },
    setVisible(visible) {
      if (root.hidden === !visible) return;
      root.hidden = !visible;
      if (visible) draw();
    },
    markCurrent() { if (!root.hidden && currentFunction() !== lit) invalidate(); },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      observer?.disconnect();
      theme?.disconnect();
      scheme?.removeEventListener?.('change', invalidate);
      document.removeEventListener('hex:language-changed', updateTitle);
      root.remove();
    },
  };
}
