// @ts-check
import { uiRoot } from '../ui-root.js';

/** The width and pointer for which css/controls.css sets an index row on one line. */
const ONE_LINE_ROWS = '(min-width: 900px) and (hover: hover) and (pointer: fine)';

/** Height of a row with a name and an address: beside each other or stacked. */
export function indexRowHeight() {
  const root = uiRoot();
  const own = root && typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(root).getPropertyValue('--index-row-h')) : NaN;
  if (Number.isFinite(own)) return own;
  return typeof matchMedia === 'function' && matchMedia(ONE_LINE_ROWS).matches ? 44 : 64;
}

/**
 * Height of one row in a dense list: the reader's text size with a mouse, a
 * full touch target with a finger.
 */
export function rowHeightFor(extra = 0) {
  const root = uiRoot();
  const own = root && typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(root).getPropertyValue('--list-row-h')) : NaN;
  if (Number.isFinite(own)) return own;
  if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) return 44;
  const line = root && typeof getComputedStyle === 'function'
    ? parseFloat(getComputedStyle(root).getPropertyValue('--line-h')) : NaN;
  return (Number.isFinite(line) ? line : 26) + extra;
}

// REG-INDEX-INPUT-DENSITY (tests/ui/index-view.test.mjs): for setPosterImage
// reading the root style after replacing 40 rows by a spinner forced a
// synchronous style pass. A longer query may span a resize or density change.
/** @param {Pick<Window, 'requestAnimationFrame' | 'document'> | null} view */
export function indexHeightBeforeSearch(view, measure = indexRowHeight) {
  if (!view?.requestAnimationFrame || view.document?.hidden) return measure;
  let height = measure();
  view.requestAnimationFrame(() => { height = 0; });
  return () => height || measure();
}
