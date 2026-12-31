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
import { glideTo } from './view-sync.js';

const TOKEN_RE = /(#?-?0x[0-9a-f]+|#-?\d+(?:\.\d+)?)|\b(?:([xwvqdshb]\d{1,2}|sp|wsp|xzr|wzr|fp|lr|pc))\b/gi;

function hex(address) { return address.toString(16).toUpperCase(); }

function targetOf(instruction) {
  return toBig(instruction?.callTarget) ?? toBig(instruction?.branchTarget);
}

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

/** Tall rows for a finger, chosen for the session; each function has its own pane. */
let roomy = false;
/** Beyond this the browser caps the scroll height, and VirtualList maps rows itself. */
const PLAIN_SCROLL_HEIGHT = 900_000;

/**
 * @param {{
 *   text: (ja: string, en: string) => string,
 *   load: () => Promise<any[] | null>,
 *   nameAt: (address: bigint) => (string | null),
 *   isPatched?: (address: bigint) => boolean,
 *   commentAt?: (address: bigint) => string,
 *   seed?: { instructions: any[], scrollTop: number } | null,
 *   onSelect: (address: bigint, at: number | null) => void,
 *   onOpenTarget: (address: bigint) => void,
 *   onOpenCode: (address: bigint | null) => void,
 *   onClose: () => void,
 * }} options
 */
export function createAssemblyPane({ text, load, nameAt, isPatched, commentAt, seed = null, onSelect, onOpenTarget, onOpenCode, onClose }) {
  const root = h('aside', 'ui-asm-pane');
  root.setAttribute('aria-label', text('アセンブリ', 'Assembly'));
  const head = h('div', 'ui-asm-head');
  const openLabel = text('アセンブリ画面で開く', 'Open in the assembly view');
  const closeLabel = text('アセンブリを隠す', 'Hide assembly');
  const openBtn = uiButton('', { cls: 'ui-icon-action', icon: 'open-in', iconOnly: true, ariaLabel: openLabel, onClick: () => onOpenCode(primary) });
  openBtn.title = openLabel;
  // The same mark, in the same place, brings the pane back (.ui-asm-strip).
  const closeBtn = uiButton('', { cls: 'ui-icon-action', icon: 'side-pane', iconOnly: true, ariaLabel: closeLabel, onClick: onClose });
  closeBtn.title = closeLabel;
  // REG-ASM-BASELINE (tests/ui/function-press-sync.browser.mjs): a row is as
  // high as a line of the pseudo-C beside it, also on touch screens, where
  // 44px rows stood beside 24px lines. Tall rows stay one press away.
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const spacing = uiButton('', { cls: 'ui-icon-action', icon: 'row-space', iconOnly: true, ariaLabel: text('行間を広げる', 'Taller rows'), pressed: roomy, onClick: () => {
    roomy = !roomy;
    spacing.setAttribute('aria-pressed', String(roomy));
    if (list) mountList();
  } });
  spacing.title = text('行間を広げる', 'Taller rows');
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
  let rowHeight = 24;
  let inset = 0;
  let instructions = [];
  const seeded = !!seed;
  /** @type {Map<bigint, number>} */
  const indexByAddress = new Map();
  let marked = new Set();
  let primary = null;
  let keyboardAddress = null;
  let keyboardRow = null;
  let started = false;
  let destroyed = false;

  const paint = (row, on) => {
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
    const target = targetOf(instruction);
    if (target == null) {
      const node = operandsNode(operands);
      if (instruction.isCall === true) {
        node.dataset.certainty = 'unknown';
        node.append(text(' （呼び出し先不明）', ' (target: Unknown)'));
      }
      row.append(node);
    } else {
      const name = nameAt(target);
      const local = indexByAddress.has(target);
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
        if (local) { mark([target], { reveal: true }); onSelect(target, null); } else onOpenTarget(target);
      });
      node.append(link);
      row.append(node);
    }
    const comment = commentAt?.(address);
    if (comment) row.lastElementChild.append(h('span', 'asm-cmt', '  ; ' + comment));
    row.title = `0x${hex(address)}  ${mnemonic} ${operands}`.trim();
    if (comment) row.title += '\n' + comment;
    if (isPatched?.(address)) {
      row.classList.add('patched');
      row.title = text('書き換え済み', 'Patched') + ' · ' + row.title;
      row.setAttribute('aria-label', row.title);
    }
    const select = () => { mark([address]); onSelect(address, row.getBoundingClientRect().top); };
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
    paint(row, marked.has(row.dataset.address));
    return row;
  };

  function focusIndex(index) {
    if (!list || index < 0 || index >= instructions.length) return;
    // One row, at once: a held arrow key must not chase a moving list.
    if (instructions.length * rowHeight > PLAIN_SCROLL_HEIGHT) list.scrollToIndex(index, { align: 'nearest' });
    else {
      const view = list.root;
      const top = inset + index * rowHeight;
      if (top < view.scrollTop) view.scrollTop = index ? top : 0;
      else if (top + rowHeight > view.scrollTop + view.clientHeight) view.scrollTop = top + rowHeight - view.clientHeight;
      list.render();
    }
    list.window.querySelector(`[data-virtual-index="${index}"] .ui-asm-row`)?.focus({ preventScroll: true });
  }

  /** Bring a row into view, level with the line at `at`, unless it is on screen already. */
  function reveal(index, at) {
    const view = list.root;
    const height = view.clientHeight;
    if (!height) return;
    const box = view.getBoundingClientRect();
    const offset = at == null ? (height - rowHeight) / 2 : Math.max(0, Math.min(at - box.top, height - rowHeight));
    if (instructions.length * rowHeight > PLAIN_SCROLL_HEIGHT) { list.scrollToIndex(index); return; }
    const top = inset + index * rowHeight;
    if (top >= view.scrollTop && top + rowHeight <= view.scrollTop + height) return;
    glideTo(view, top - offset);
  }

  /** Mark the instructions of the selected line; `reveal` brings the first one into view. */
  function mark(addresses, { reveal: wanted = false, at = null } = {}) {
    // G-03: hexadecimal and BigInt inputs refer to the same rendered address;
    // skip unparseable entries rather than throwing. See tests/ui/accessibility.mjs.
    const previous = marked;
    marked = new Set();
    primary = null;
    let added = false;
    for (const value of addresses) {
      const address = toBig(value);
      if (address == null) continue;
      primary ??= address;
      const key = address.toString();
      marked.add(key);
      if (!previous.has(key)) added = true;
    }
    if (!list) return;
    // REG-ASM-MARK (tests/ui/function-press-sync.browser.mjs): [0,4] → [4,8]
    // changes only 0 and 8. Newly mounted rows already read marked in rowFor.
    if (added || previous.size !== marked.size) {
      for (const item of list.window.children) {
        const row = item.firstElementChild;
        const key = row.dataset.address;
        const on = marked.has(key);
        if (on !== previous.has(key)) paint(row, on);
      }
    }
    // The same addresses can have a new primary, an edited note or a new scroll position.
    updatePrimary(wanted, at);
  }

  function updatePrimary(wanted, at) {
    const index = primary == null ? undefined : indexByAddress.get(primary);
    const note = index === undefined || primary == null ? '' : commentAt?.(primary) || '';
    if (detail.textContent !== note) detail.textContent = note;
    const hidden = !note;
    if (detail.hidden !== hidden) detail.hidden = hidden;
    if (wanted && index !== undefined) reveal(index, at);
  }

  const start = async () => {
    started = true;
    let loaded = null;
    try { loaded = await load(); } catch { loaded = null; }
    if (destroyed) return;
    const next = (loaded || []).filter((instruction) => toBig(instruction?.address) != null);
    if (!next.length && seed) return;
    // REG-ASM-RELEASE (tests/ui/function-press-sync.browser.mjs): after
    // replacement, showSeed must not keep the old instruction array alive.
    seed = null;
    instructions = next;
    if (!instructions.length) {
      const message = h('p', 'ui-hint', unknownResult(text) + ' · ' + text('命令を表示できません', 'Could not show instructions'));
      message.dataset.certainty = 'unknown';
      body.replaceChildren(message);
      return;
    }
    buildIndex();
    mountList();
  };
  const buildIndex = () => {
    indexByAddress.clear();
    for (let at = 0; at < instructions.length; at++) {
      indexByAddress.set(BigInt(instructions[at].address), at);
    }
    const widest = Math.max(
      hex(BigInt(instructions[0].address)).length,
      hex(BigInt(instructions[instructions.length - 1].address)).length,
    );
    root.style.setProperty('--asm-addr', `${widest}ch`);
  };

  function mountList() {
    // #10172: the 1M px spacer cap maps the middle of a 50k-row list
    // to row 24991, not 11322. Anchor on the rendered instruction, excluding
    // overscan, and restore it at the top (workbench-columns.browser.mjs).
    const top = list?.root.getBoundingClientRect().top;
    const anchor = list && [...list.window.children].find(row => row.getBoundingClientRect().bottom > top);
    const first = anchor ? Number(anchor.dataset.virtualIndex) : null;
    const before = { rowHeight, scrollTop: list?.root.scrollTop ?? 0 };
    // REG-ASM-RELEASE (tests/ui/function-press-sync.browser.mjs): replacing
    // a focused seed must not drop keyboard ownership or move the viewport.
    const active = list && root.ownerDocument.activeElement;
    const restoreFocus = active && list.root.contains(active);
    const focusedAddress = restoreFocus && active !== list.root ? keyboardAddress?.toString() : null;
    const focusedTarget = restoreFocus && active.matches('.asm-target')
      ? targetOf(list.items[Number(active.closest('[data-virtual-index]')?.dataset.virtualIndex)])
      : null;
    list?.dispose();
    keyboardRow = null; // Keep the keyboard address, release the detached row.
    const code = root.parentElement?.querySelector('.ui-pseudocode');
    const style = code ? getComputedStyle(code) : null;
    const line = code?.querySelector('.ui-pseudocode-line');
    rowHeight = roomy ? 44 : Math.max(24, parseFloat(line ? getComputedStyle(line).lineHeight : '') || rowHeightFor(-2));
    inset = parseFloat(style?.paddingTop ?? '') || 0;
    list = new VirtualList({ items: instructions, rowHeight, dense: true, overscan: 12, renderRow: rowFor, ariaLabel: text('命令', 'Instructions') });
    list.root.addEventListener('keydown', (event) => {
      if (event.target !== list.root || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      event.preventDefault();
      // The list itself is an entry point even when scrolling unmounted the
      // previously focused row. Start from its current virtual window.
      focusIndex(list.first);
    });
    list.root.style.paddingTop = `${inset}px`;
    list.window.style.marginTop = `${inset}px`;
    body.replaceChildren(list.root);
    updatePrimary(first == null && !seeded, null);
    if (first != null && before.rowHeight === rowHeight) {
      list.root.scrollTop = before.scrollTop;
      list.render();
    } else if (first != null) list.placeRow(first, first ? -inset : 0);
    if (restoreFocus) {
      // PR #10291 (function-press-sync.browser.mjs): two rows at 4 can
      // point to 0 and 8. Restore by destination even if the rows move.
      let focus = null;
      if (focusedAddress != null) {
        for (const item of list.window.children) {
          const row = item.firstElementChild;
          if (row.dataset.address !== focusedAddress) continue;
          focus ??= row;
          if (focusedTarget == null) break;
          if (targetOf(list.items[Number(item.dataset.virtualIndex)]) === focusedTarget) {
            focus = row.querySelector('.asm-target') || row;
            break;
          }
        }
      }
      (focus || list.root).focus({ preventScroll: true });
    }
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (destroyed || started || root.offsetWidth <= 0) return;
    // This observer only gates the first load. Stop before replacing the
    // placeholder so the new list cannot trigger another size notification.
    observer.disconnect();
    void start();
  }) : null;
  observer?.observe(root);
  /** A redrawn screen (a rename, new analysis) shows the rows it had until the new ones are here. */
  const showSeed = () => {
    if (!seed?.instructions?.length || list || root.offsetWidth <= 0) return;
    instructions = seed.instructions;
    buildIndex();
    mountList();
    list.root.scrollTop = seed.scrollTop;
    list.render();
  };

  return {
    root,
    mark,
    showSeed,
    seed: () => (list ? { instructions, scrollTop: list.root.scrollTop } : null),
    destroy() {
      destroyed = true;
      observer?.disconnect();
      list?.dispose();
      list = null;
      keyboardRow = null;
      seed = null;
      instructions = [];
      indexByAddress.clear();
      marked.clear();
    },
  };
}
