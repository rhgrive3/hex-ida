// @ts-check
import { uiRoot } from '../ui-root.js';

/**
 * Height of one row in a dense list: the reader's text size with a mouse, a
 * full touch target with a finger.
 */
export function rowHeightFor(extra = 0) {
  if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) return 44;
  const root = uiRoot();
  const line = root && typeof getComputedStyle === 'function'
    ? parseFloat(getComputedStyle(root).getPropertyValue('--line-h')) : NaN;
  return (Number.isFinite(line) ? line : 26) + extra;
}
