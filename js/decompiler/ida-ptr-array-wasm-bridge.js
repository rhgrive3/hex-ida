// WASM bridge for `arm64_ptr_array_pass` (`hex_engine_rewrite_typed_pointers_c`).
// INV-005 compliant: ZERO imports from `js/targets/architecture/`.

import { rewriteTypedPointersWasm } from '../core/hex-engine-bridge.js';

function getLineText(line) {
  if (typeof line === 'string') return line;
  if (line && typeof line === 'object' && typeof line.text === 'string') return line.text;
  return '';
}

/**
 * Applies the in-WASM typed-pointer / array-subscript / safe-cast pass to an
 * array of rendered C lines (strings or `{ text, addr, kind, row, ... }` objects).
 *
 * Non-destructive contract:
 *  - Never mutates `lines` or its element objects.
 *  - Preserves all non-`text` line object properties when line count is unchanged.
 *  - Returns the original `lines` reference unchanged on no-op, WASM unavailability,
 *    error, or line-count mismatch (preventing linemap / provenance corruption).
 *
 * @param {Array<string|object>} lines
 * @param {object} [options]
 * @returns {Array<string|object>}
 */
export function rewriteTypedPointersOnLines(lines, options = {}) {
  if (options?.ptrArrayPass === false) return lines;
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const flatText = lines.map(getLineText).join('\n');
  if (!flatText) return lines;

  // Always run in C11-safe mode (readableMode = false) per Plan Section 1.1 / 3.1.
  const rewritten = rewriteTypedPointersWasm(flatText, false);
  if (typeof rewritten !== 'string' || rewritten === flatText) return lines;

  const nextTexts = rewritten.split('\n');
  if (nextTexts.length !== lines.length) return lines;

  let anyChanged = false;
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    const item = lines[i];
    const nextText = nextTexts[i];
    if (typeof item === 'string') {
      if (item !== nextText) anyChanged = true;
      out[i] = nextText;
    } else if (item && typeof item === 'object') {
      if (item.text === nextText) {
        out[i] = item;
      } else {
        anyChanged = true;
        out[i] = { ...item, text: nextText };
      }
    } else {
      out[i] = item;
    }
  }
  return anyChanged ? out : lines;
}
