// @ts-check
/* Small, display-only reductions of repeated text in the pseudo-C view.
   The rows' text content, Copy and Find keep the full C. */

/**
 * Index of the closing brace when the function body holds no text, or -1.
 * REG-RET-ONLY-BODY (tests/ui/pseudocode-quiet.test.mjs): the caller says why
 * the body is empty only if the engine confirmed the single `ret`.
 * @param {any[]} lines @param {number} signature
 */
export function emptyBodyEnd(lines, signature) {
  const at = (/** @type {number} */ i) => {
    const line = lines[i];
    return (typeof line === 'string' ? line : String(line?.text ?? '')).trim();
  };
  if (signature < 0) return -1;
  let i = signature + 1;
  if (!at(signature).endsWith('{') && at(i++) !== '{') return -1;
  while (i < lines.length && !at(i)) i++;
  return at(i) === '}' ? i : -1;
}

/* REG-REPEATED-LOSS-NOTE (tests/ui/pseudocode-quiet.test.mjs): supertux2
   0x1002adbb4 repeats the 34-character `unresolved X8 indirect result` note on
   call after call, a row of its own at 390px. Every call that has a gap must
   keep a mark. State it in full once, then as `X8?` on the same spot. */
const LOSS_NOTES = new Map([
  ['/* unresolved X8 indirect result */', '/* X8? */'],
  ['/* unresolved SIMD argument */', '/* SIMD? */'],
  ['/* unresolved stack arguments */', '/* stack? */'],
]);

/** @param {HTMLElement} span @param {string} note @param {Set<string>} seen */
export function repeatedLossNote(span, note, seen) {
  const short = LOSS_NOTES.get(note);
  if (!short) return;
  if (seen.has(note)) {
    span.classList.add('tok-note-again');
    span.setAttribute('data-short', short);
    span.setAttribute('aria-label', note);
    span.title = note;
  }
  seen.add(note);
}

// REG-PSEUDO-GROUPS (tests/ui/pseudocode-quiet.test.mjs): in recursion_factorial,
// "return 1;" ran straight into the next computation. Separate the two paths
// without inserting source rows, splitting an else or doubling an existing gap.
// The same paint cursor crosses chunk boundaries and resets on every redraw.
/**
 * @param {HTMLElement} row
 * @param {string} content
 * @param {{ inBlockComment: boolean, previous?: string }} state
 */
export function markPseudocodeLayout(row, content, state) {
  const text = content.trim();
  const previous = state.previous;
  state.previous = '';
  if (!text || state.inBlockComment || text.startsWith('#')) return 0;

  const indent = /^ +/.exec(content)?.[0].length ?? 0;
  if (indent) row.style?.setProperty?.('--pseudo-indent', indent + 'ch');
  if (indent >= 8) row.classList.add('is-nested');
  if (text.startsWith('//') || text.startsWith('/*')) return indent;

  const entry = /^(?:if|for|while|switch|do|case|default)\b/.test(text);
  const attached = /^(?:[{}]|else\b|while\b.*;\s*$)/.test(text);
  if (!attached && (previous === 'end' || (entry && previous === 'statement'))) {
    row.classList.add('is-group-start');
  }
  if (text === '}' || /^(?:return|break|continue|goto)\b/.test(text)) state.previous = 'end';
  else if (text.endsWith(';')) state.previous = 'statement';
  return indent;
}
