// @ts-check
import { EXPR_KIND } from '../expr/kinds.js';

export function symbolIdentityKey(sym) {
  if (!sym || sym.kind !== EXPR_KIND.FRESH_SYMBOL) return null;
  const meta = sym.meta && typeof sym.meta === 'object' ? sym.meta : {};
  const sortKind = sym.sort?.kind ?? '';
  const sortWidth = sym.sort?.width ?? '';
  if (meta.source === 'argument') {
    return `arg|${String(meta.reg ?? '')}|${String(meta.argIndex ?? '')}|${String(sym.name ?? '')}|${sortKind}|${sortWidth}`;
  }
  return `sym|${String(sym.name ?? '')}|${sortKind}|${sortWidth}`;
}
