// @ts-check
/*
 * The map of the code: every function of the open file on one thin band.
 *
 * It reads like the track of a scroll bar: the blue part is the function on
 * screen, the paler stretches have no names, an amber tick is a bookmark. Pressing the band opens the function there. It
 * repeats the function list for the pointer only, like the scroll scrubber,
 * so it is hidden from assistive technology.
 *
 * At most one lookup per device pixel, even for a very large file.
 */
import { pick } from '../i18n.js';
import { uiRoot } from '../ui-root.js';
import { h } from './primitives.js';

const REDRAW_DELAY = 250;
const DARK = { named: ['#879afa', '#6278d4'], unnamed: ['#3a486f', '#283456'], gap: '#141927', current: '#5cf2c0', mark: '#f5b942' };
const LIGHT = { named: ['#6f86ee', '#93a5f5'], unnamed: ['#d3dbec', '#e1e7f3'], gap: '#f2f5fb', current: '#0b9d77', mark: '#d98a00' };

/** @param {ArrayLike<bigint>} starts sorted @param {bigint} address */
export function floorIndex(starts, address) {
  return floorBetween(starts, address, 0, starts.length - 1);
}

function floorBetween(starts, address, lo, hi) {
  while (lo <= hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (starts[mid] <= address) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi;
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
  const columns = new Int32Array(Math.max(0, width));
  fillColumns(columns, starts, from, size);
  return columns;
}

/** @param {Int32Array} columns @param {ArrayLike<bigint>} starts @param {bigint} from @param {bigint} size */
function fillColumns(columns, starts, from, size) {
  if (!columns.length || size <= 0n) {
    columns.fill(-1);
    return;
  }
  const first = floorIndex(starts, from - 1n) + 1;
  const width = BigInt(columns.length);
  // REG-MAP-RANGES (tests/ui/file-map.test.mjs): sampled bytes never decrease,
  // so the middle column bounds both halves. A floor before the region (e.g.
  // 0x10 for a region at 0x100) must stay a gap even across a whole run.
  function fill(left, right, low, high) {
    if (low === high) {
      columns.fill(low < first ? -1 : low, left, right);
      return;
    }
    const x = left + ((right - left) >>> 1);
    const index = floorBetween(starts, from + size * BigInt(x) / width, low + 1, high);
    columns[x] = index < first ? -1 : index;
    if (left < x) fill(left, x, low, index);
    if (x + 1 < right) fill(x + 1, right, index, high);
  }
  fill(0, columns.length, first - 1, starts.length - 1);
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
  const clearLocation = () => {
    if (!locationTitle) return;
    locationTitle = '';
    delete root.dataset.location;
    updateTitle();
  };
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
  let painted = false;
  let destroyed = false;

  // REG-MAP-RELEASE (tests/ui/file-map.test.mjs): a hidden map or missing
  // region must neither retain the previous file's starts nor accept its hits.
  // Keep the scalar address until reset so scrolling in the same function
  // does not keep scheduling layout reads while CSS hides the map.
  function releaseMap() {
    columns = null;
    shownStarts = null;
    clearLocation();
  }

  function clearMap() {
    releaseMap();
    // A hidden track can still have pixels, but resetting an unopened file
    // should never create a canvas context just to clear it.
    if (painted) {
      canvas.getContext?.('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      painted = false;
    }
  }

  const functionAtPointer = (event) => {
    if (!columns?.length || !shownStarts || starts() !== shownStarts) return null;
    const box = canvas.getBoundingClientRect(); // the root has a margin for the finger
    if (!box.width) return null;
    const x = Math.min(columns.length - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * columns.length)));
    return columns[x] >= 0 ? shownStarts[columns[x]] : null;
  };

  function draw() {
    clearTimeout(timer);
    timer = 0;
    // CSS decides where there is room for it; nothing is computed elsewhere.
    if (destroyed || root.hidden) return;
    if (!root.offsetWidth) {
      releaseMap();
      // REG-MAP-RELEASE: the first draw can already be CSS-hidden.
      lit = currentFunction();
      return;
    }
    const area = region();
    const list = starts();
    if (!area || area.vmAddr == null || !list?.length) {
      clearMap();
      return;
    }
    const context = canvas.getContext?.('2d');
    if (!context) return releaseMap();
    const scale = Math.min(2, globalThis.devicePixelRatio || 1);
    const width = Math.round(canvas.clientWidth * scale);
    const height = Math.round(canvas.clientHeight * scale);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const from = BigInt(area.vmAddr);
    const size = BigInt(area.size);
    // REG-MAP-REDRAW (tests/ui/file-map.test.mjs): starts can change in
    // place (50 -> 60), so reuse only the storage and overwrite every pixel.
    if (columns?.length !== width) columns = new Int32Array(width);
    fillColumns(columns, list, from, size);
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
    painted = true;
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
    if (!hasVisibleColumn) {
      shownStarts = null;
      clearLocation();
    }
    const xOf = (address) => (address >= from && address < from + size ? Number(((address - from) * BigInt(width)) / size) : -1);
    if (current != null && currentX < 0) currentX = xOf(current);
    if (currentX >= 0) {
      // Too narrow to see in a large file: at least eight points wide.
      const shown = Math.max(currentWidth, Math.round(8 * scale));
      context.fillStyle = COLORS.current;
      context.fillRect(Math.min(currentX, width - shown), 0, shown, height);
    }
    context.fillStyle = COLORS.mark;
    for (const address of bookmarks()) {
      const x = xOf(address);
      if (x >= 0) context.fillRect(x, 0, Math.max(1, Math.round(2 * scale)), height);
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
    if (start == null) return clearLocation();
    const position = event.offsetX + 'px';
    // REG-MAP-POINTER (tests/ui/file-map.test.mjs): moving over one function
    // can change only the position, and a rename can change only the text.
    const title = `${nameAt(start) || ''}\n0x${start.toString(16).toUpperCase()}`.trim();
    if (title !== locationTitle) {
      locationTitle = title;
      updateTitle();
      root.dataset.location = locationTitle.replace('\n', '  ');
    }
    if (root.style.getPropertyValue('--map-x') !== position) root.style.setProperty('--map-x', position);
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
      lit = null;
      clearMap();
      invalidate();
    },
    setVisible(visible) {
      if (root.hidden === !visible) return;
      root.hidden = !visible;
      if (visible) draw();
      else {
        clearTimeout(timer);
        timer = 0;
        releaseMap();
      }
    },
    markCurrent() { if (!root.hidden && currentFunction() !== lit) invalidate(); },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      releaseMap();
      observer?.disconnect();
      theme?.disconnect();
      scheme?.removeEventListener?.('change', invalidate);
      document.removeEventListener('hex:language-changed', updateTitle);
      root.remove();
    },
  };
}
