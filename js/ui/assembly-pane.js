// @ts-check
/*
 * The instructions of one function, beside its pseudo-C.
 *
 * Selecting a line on either side marks the matching lines on the other. The
 * pane is laid out by a container query (css/theme.css) and fills itself only
 * when there is room to show it.
 */
import { h, uiButton, VirtualList } from './primitives.js';
import { rowHeightFor } from './dense-rows.js';
import { resultAddress as toBig, unknownResult } from './unknown-result-display.js';
import { mnemonicClass } from '../format.js';

const TOKEN_RE = /(#?-?0x[0-9a-f]+|#-?\d+(?:\.\d+)?)|\b(?:([xwvqdshb]\d{1,2}|sp|wsp|xzr|wzr|fp|lr|pc))\b/gi;

function hex(address) { return address.toString(16).toUpperCase(); }

/** Operands with registers and numbers marked, in one element. */
function operandsNode(text) {
  const node = h('span', 'asm-ops');
  let last = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    if (match.index > last) node.append(text.slice(last, match.index));
    node.append(h('span', match[1] ? 'asm-num' : 'asm-reg', match[0]));
    last = match.index + match[0].length;
  }
  if (last < text.length) node.append(text.slice(last));
  return node;
}

/**
 * @param {{
 *   text: (ja: string, en: string) => string,
 *   load: () => Promise<any[] | null>,
 *   nameAt: (address: bigint) => (string | null),
 *   isPatched?: (address: bigint) => boolean,
 *   commentAt?: (address: bigint) => string,
 *   onSelect: (address: bigint) => void,
 *   onOpenTarget: (address: bigint) => void,
 *   onOpenCode: (address: bigint | null) => void,
 *   onClose: () => void,
 * }} options
 */
export function createAssemblyPane({ text, load, nameAt, isPatched, commentAt, onSelect, onOpenTarget, onOpenCode, onClose }) {
  const root = h('aside', 'ui-asm-pane');
  root.setAttribute('aria-label', text('アセンブリ', 'Assembly'));
  const head = h('div', 'ui-asm-head');
  const openLabel = text('アセンブリ画面で開く', 'Open in the assembly view');
  const closeLabel = text('アセンブリを隠す', 'Hide assembly');
  const openBtn = uiButton('↗', { cls: 'ui-icon-action', ariaLabel: openLabel, onClick: () => onOpenCode(primary) });
  openBtn.title = openLabel;
  const closeBtn = uiButton('×', { cls: 'ui-icon-action', ariaLabel: closeLabel, onClick: onClose });
  closeBtn.title = closeLabel;
  // Short tablet viewports start at the adjacent code pane's line height.
  // Readers can still choose full-size touch targets.
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  let compact = touch && matchMedia('(max-height: 900px)').matches;
  const spacing = uiButton(text('行間', 'Spacing'), { cls: 'ui-icon-action', onClick: () => {
    compact = !compact;
    spacing.setAttribute('aria-pressed', String(compact));
    if (list) mountList();
  } });
  spacing.setAttribute('aria-label', text('行間を詰める', 'Compact rows'));
  spacing.setAttribute('aria-pressed', String(compact));
  head.append(h('strong', null, text('アセンブリ', 'Assembly')));
  if (touch) head.append(spacing);
  head.append(openBtn, closeBtn);
  const body = h('div', 'ui-asm-body');
  body.append(h('p', 'ui-hint', text('読み込み中…', 'Loading…')));
  // #10273: keep fixed virtual row heights while exposing a selected
  // annotation in full, including on touch devices without hover.
  const detail = h('div', 'ui-asm-comment mono');
  detail.hidden = true;
  detail.setAttribute('aria-live', 'polite');
  root.append(head, body, detail);

  let list = null;
  let instructions = [];
  /** @type {Map<string, number>} */
  let indexByAddress = new Map();
  let marked = new Set();
  let primary = null;
  let keyboardAddress = null;
  let keyboardRow = null;
  let started = false;
  let destroyed = false;

  const paint = (row) => {
    const on = marked.has(row.dataset.address);
    row.classList.toggle('selected', on);
    row.setAttribute('aria-current', on ? 'true' : 'false');
  };
  const rowFor = (instruction, index) => {
    const address = BigInt(instruction.address);
    const row = h('div', 'ui-asm-row mono');
    const mnemonic = String(instruction.mnemonic || '');
    const operands = String(instruction.operands || '');
    row.dataset.address = address.toString();
    // G-02: the target button must remain an independent action, not a
    // focusable descendant of a second button role. See tests/ui/accessibility.mjs.
    row.setAttribute('role', 'group');
    row.tabIndex = keyboardAddress === address || (keyboardAddress === null && index === 0) ? 0 : -1;
    row.addEventListener('focusin', () => {
      if (keyboardRow && keyboardRow !== row) keyboardRow.tabIndex = -1;
      keyboardRow = row;
      keyboardAddress = address;
      row.tabIndex = 0;
    });
    const kind = mnemonicClass(mnemonic);
    row.append(h('span', 'asm-addr', hex(address)), h('span', 'asm-mn' + (kind ? ' ' + kind : ''), mnemonic));
    const target = toBig(instruction.callTarget) ?? toBig(instruction.branchTarget);
    if (target == null) {
      const node = operandsNode(operands);
      if (instruction.isCall === true) {
        node.dataset.certainty = 'unknown';
        node.append(text(' （呼び出し先不明）', ' (target: Unknown)'));
      }
      row.append(node);
    } else {
      const name = nameAt(target);
      const local = indexByAddress.has(target.toString());
      // "x0, #0x4AC": keep what precedes the target, link the target itself.
      const cut = operands.lastIndexOf(',') + 1;
      const node = operandsNode(operands.slice(0, cut));
      if (cut) node.append(' ');
      const link = h('button', 'asm-target', name && !local ? name : hex(target));
      link.type = 'button';
      link.dataset.certainty = 'confirmed';
      link.title = `${name ? name + '\n' : ''}0x${hex(target)}`;
      link.addEventListener('click', (event) => {
        event.stopPropagation();
        if (local) { mark([target], { reveal: true }); onSelect(target); } else onOpenTarget(target);
      });
      node.append(link);
      row.append(node);
    }
    const comment = commentAt?.(address);
    if (comment) row.append(h('span', 'asm-cmt', '; ' + comment));
    row.title = `0x${hex(address)}  ${mnemonic} ${operands}`.trim();
    if (comment) row.title += '\n' + comment;
    if (isPatched?.(address)) {
      row.classList.add('patched');
      row.title = text('書き換え済み', 'Patched') + ' · ' + row.title;
      row.setAttribute('aria-label', row.title);
    }
    const select = () => { mark([address]); onSelect(address); };
    row.addEventListener('click', select);
    row.addEventListener('dblclick', () => onOpenCode(address));
    row.addEventListener('keydown', (event) => {
      if (event.target === row && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        select();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      focusIndex(index + (event.key === 'ArrowDown' ? 1 : -1));
    });
    paint(row);
    return row;
  };

  function focusIndex(index) {
    if (!list || index < 0 || index >= instructions.length) return;
    list.scrollToIndex(index, { align: 'nearest' });
    list.window.querySelector(`[data-virtual-index="${index}"] .ui-asm-row`)?.focus({ preventScroll: true });
  }

  /** Mark the instructions of the selected line; `reveal` brings the first one into view. */
  function mark(addresses, { reveal = false } = {}) {
    // G-03: hexadecimal and BigInt inputs refer to the same rendered address;
    // skip unparseable entries rather than throwing. See tests/ui/accessibility.mjs.
    const parsed = addresses.map(toBig).filter(address => address != null);
    marked = new Set(parsed.map(String));
    primary = parsed[0] ?? null;
    if (!list) return;
    for (const row of list.window.querySelectorAll('.ui-asm-row')) paint(row);
    const index = primary == null ? undefined : indexByAddress.get(primary.toString());
    const note = index === undefined || primary == null ? '' : commentAt?.(primary) || '';
    detail.textContent = note;
    detail.hidden = !note;
    if (reveal && index !== undefined) list.scrollToIndex(index);
  }

  const start = async () => {
    started = true;
    let loaded = null;
    try { loaded = await load(); } catch { loaded = null; }
    if (destroyed) return;
    instructions = (loaded || []).filter((instruction) => toBig(instruction?.address) != null);
    if (!instructions.length) {
      const message = h('p', 'ui-hint', unknownResult(text) + ' · ' + text('命令を表示できません', 'Could not show instructions'));
      message.dataset.certainty = 'unknown';
      body.replaceChildren(message);
      return;
    }
    indexByAddress = new Map(instructions.map((instruction, index) => [BigInt(instruction.address).toString(), index]));
    mountList();
  };

  function mountList() {
    // #10172: the 1M px spacer cap maps the middle of a 50k-row list
    // to row 24991, not 11322. Anchor on the rendered instruction, excluding
    // overscan, and restore it at the top (workbench-columns.browser.mjs).
    const top = list?.root.getBoundingClientRect().top;
    const anchor = list && [...list.window.children].find(row => row.getBoundingClientRect().bottom > top);
    const first = anchor ? Number(anchor.dataset.virtualIndex) : null;
    list?.dispose();
    const code = root.parentElement?.querySelector('.ui-pseudocode');
    const line = code?.querySelector('.ui-pseudocode-line');
    const rowHeight = compact && line ? Math.max(24, parseFloat(getComputedStyle(line).lineHeight) || 24) : rowHeightFor(-2);
    if (compact && code) {
      const inset = code.getBoundingClientRect().top - root.getBoundingClientRect().top;
      if (inset >= 44 && inset <= 120) head.style.minHeight = inset + 'px';
      body.style.paddingTop = getComputedStyle(code).paddingTop;
    } else {
      head.style.removeProperty('min-height');
      body.style.removeProperty('padding-top');
    }
    list = new VirtualList({ items: instructions, rowHeight, dense: true, overscan: 12, renderRow: rowFor, ariaLabel: text('命令', 'Instructions') });
    list.root.addEventListener('keydown', (event) => {
      if (event.target !== list.root || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      event.preventDefault();
      // The list itself is an entry point even when scrolling unmounted the
      // previously focused row. Start from its current virtual window.
      focusIndex(list.first);
    });
    body.replaceChildren(list.root);
    mark([...marked], { reveal: first == null });
    if (first != null) list.placeRow(first);
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (destroyed || started || root.offsetWidth <= 0) return;
    // This observer only gates the first load. Stop before replacing the
    // placeholder so the new list cannot trigger another size notification.
    observer.disconnect();
    void start();
  }) : null;
  observer?.observe(root);

  return {
    root,
    mark,
    destroy() { destroyed = true; observer?.disconnect(); list?.dispose(); list = null; },
  };
}
