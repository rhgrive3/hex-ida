// @ts-check
import { isMangled, shortName } from '../rtti.js';

// PR #10172, REG-UI-10172-NAME. Keep the actual symbol for lookup, editing
// and export. Offset labels (e.g. __Z3foov+0x40) need their suffix intact.
/** @param {string | null | undefined} name */
export function prettyName(name) {
  if (!name || !isMangled(name)) return name;
  const offset = name.match(/\+0x[0-9a-f]+$/i)?.[0] || '';
  const symbol = offset ? name.slice(0, -offset.length) : name;
  return (shortName(symbol) || symbol) + offset;
}
