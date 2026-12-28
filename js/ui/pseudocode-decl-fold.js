// @ts-check
import { h } from './primitives.js';

// #10201, openURL:options: (tests/ui/pseudocode-light-view.test.mjs).
// Only the initial run belongs to the fold. A later declaration can be
// inside a conditional or separated from these locals by executable code.
function localDeclarationRun(lines, signature) {
  if (signature < 0) return null;
  let start = signature + 1;
  if (!lines[signature].text.trimEnd().endsWith('{')) {
    if (lines[start]?.text?.trim() !== '{') return null;
    start++;
  }
  while (lines[start]?.kind === 'blank') start++;
  let end = start;
  while (lines[end]?.kind === 'decl') end++;
  return end - start >= 10 ? { start, end } : null;
}

// One state per open view. Redraws (reading mode, late string names) replace
// the rows, but keep the reader's choice. Never filter the display model.
export function createDeclarationFold(codeId, text) {
  let expanded = false;
  /** @type {{ group: HTMLSpanElement, observer: MutationObserver | null, setExpanded: (open: boolean) => void } | null} */
  let current = null;

  function prepare(lines, signature) {
    current?.observer?.disconnect();
    current = null;
    const run = localDeclarationRun(lines, signature);
    if (!run) return null;

    const count = run.end - run.start;
    const toggle = h('button', 'ui-decl-fold');
    toggle.type = 'button';
    const group = h('span', 'ui-local-decls');
    group.id = codeId + '-locals';
    toggle.setAttribute('aria-controls', group.id);

    // Find in function marks and scrolls its active row synchronously.
    // Hidden rows have no scroll box. Observe only this collapsed group
    // and repeat the scroll when the active match or token lands here.
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(records => {
      if (!group.isConnected) return;
      for (const { target } of records) {
        if (!(target instanceof Element) || !target.matches('.ui-find-active, .tok-hit-current, .selected')) continue;
        setExpanded(true);
        target.scrollIntoView({ block: 'nearest' });
        break;
      }
    });
    function setExpanded(open) {
      expanded = open;
      group.hidden = !open;
      toggle.style.counterIncrement = open ? '' : `hex-line ${count}`;
      toggle.setAttribute('aria-expanded', String(open));
      // Display the accessible name through CSS to keep pre.textContent
      // byte-identical for consumers that read the C directly.
      toggle.setAttribute('aria-label', open
        ? text(`▾ ローカル変数宣言（${count} 行）をたたむ`, `▾ Hide local declarations (${count} lines)`)
        : text(`▸ ローカル変数宣言（${count} 行）を表示`, `▸ Show local declarations (${count} lines)`));
      if (open) observer?.disconnect();
      else observer?.observe(group, { subtree: true, attributeFilter: ['class'] });
    }
    toggle.addEventListener('click', event => {
      event.stopPropagation(); // Keep the current token and its navigation controls.
      setExpanded(!expanded);
    });
    setExpanded(expanded);
    current = { group, observer, setExpanded };
    return (container, index, row) => {
      if (index === run.start) container.append(toggle, group);
      (index >= run.start && index < run.end ? group : container).append(row);
    };
  }

  function reveal(row) {
    if (!expanded && current?.group.contains(row)) current.setExpanded(true);
  }
  return { prepare, reveal };
}
