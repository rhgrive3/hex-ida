// @ts-check
/*
 * How a result looks wherever it opens: the page of a finding, the pane beside
 * the list, and the answer of a question.
 *
 * The order is always the same: the conclusion, the instruction it is about,
 * what to do with it, why it is thought to be so, and the rest folded away.
 */
import { h, uiButton } from './primitives.js';
import { icon } from './icons.js';
import { pick } from '../i18n.js';
import { addrHex } from '../format.js';
import { CHUNK_ROWS } from '../scan-planner.js';
import { regionContainingAddress } from '../binary/region-lookup.js';
import { splitEvidence } from './result-evidence.js';
import { guardBookmarkMutation } from './bookmark-admission.js';

const BEFORE = 3;
const AFTER = 2;

/** @typedef {{ address: bigint, mnemonic: string, operands: string }} Line */

/**
 * Where a function stops. A symbol table without sizes gives no end, and its
 * code then reaches at most to the next function that is known.
 */
export function functionEnd(app, start) {
  try {
    const own = app.symbols?.functionAt?.(start);
    const end = own?.end ?? app.program?.functionRange?.(start)?.end;
    if (end != null) return BigInt(end);
    const next = own?.start === start ? app.symbols?.funcs?.[own.index + 1] : null;
    return next == null ? null : BigInt(next);
  } catch { return null; }
}

/** The rows around a place, inside its own function only. */
function wantedRows(app, site) {
  const end = functionEnd(app, site.functionStart);
  const atStart = site.address === site.functionStart;
  const from = atStart ? site.address : site.address - BigInt(BEFORE * 4);
  const count = BEFORE + 1 + AFTER;
  const out = [];
  for (let i = 0; i < count; i++) {
    const address = from + BigInt(i * 4);
    if (address >= site.functionStart && (end == null || address < end)) out.push(address);
  }
  return out;
}

/**
 * Real instructions, or null. Never the code of a neighbouring function, and
 * never an instruction the reader has edited since.
 * @returns {Line[] | null | Promise<Line[] | null>}
 */
export function instructionsAround(app, site) {
  if (!site || app.patches?.byAddress?.(site.address)) return null;
  const viewer = app.viewer;
  if (viewer?.isVariableAsm?.()) return variableRows(viewer, site, functionEnd(app, site.functionStart));
  if (String(app.store?.get?.('architecture') ?? '').toLowerCase() !== 'arm64') return null;
  const region = regionContainingAddress(app.store?.get?.('regions') || [], site.address);
  if (!region?.exec || typeof app.backend?.fetchChunk !== 'function') return null;
  const rows = wantedRows(app, site).map((address) => ({ address, row:Number((address - BigInt(region.vmAddr)) / 4n) }));
  if (!rows.length) return null;
  const read = (entryOf) => {
    const lines = [];
    for (const { address, row } of rows) {
      const entry = entryOf(Math.floor(row / CHUNK_ROWS));
      const mnemonic = entry?.mn?.[row % CHUNK_ROWS];
      const usable = mnemonic && mnemonic !== '???' && !viewer?.patchFor?.(address);
      if (usable) lines.push({ address, mnemonic, operands:entry.ops?.[row % CHUNK_ROWS] || '' });
      else if (address === site.address) return null;
    }
    return lines.length ? lines : null;
  };
  const chunks = [...new Set(rows.map(({ row }) => Math.floor(row / CHUNK_ROWS)))];
  const held = new Map(chunks.map((chunk) => [chunk, app.backend.peek?.(region.id, chunk, true)]));
  if ([...held.values()].every(Boolean)) return read((chunk) => held.get(chunk));
  return Promise.all(chunks.map((chunk) => app.backend.fetchChunk(region.id, chunk, true)))
    .then((entries) => read((chunk) => entries[chunks.indexOf(chunk)]), () => null);
}

// REG-RESULT-NEXT-FUNCTION: after a lone ret came two lines of the next function.
function variableRows(viewer, site, end) {
  if (viewer.mode !== 'asm') return null;
  const row = viewer.rowOfAddress?.(site.address);
  if (!Number.isSafeInteger(row) || row < 0) return null;
  const lines = [];
  for (let i = Math.max(0, row - BEFORE); i <= row + AFTER; i++) {
    const data = viewer.rowData(i);
    const usable = data?.mnemonic && !data.patched && data.mnemonic !== '???' && data.address >= site.functionStart && (end == null || data.address < end);
    if (i === row && (!usable || data.address !== site.address)) return null;
    if (usable) lines.push({ address:data.address, mnemonic:data.mnemonic, operands:data.operands || '' });
  }
  return lines;
}

function operandSpan(operands) {
  const root = h('span', 'asm-reg');
  for (const part of String(operands || '').split(/(#?-?0x[0-9a-f]+|#-?\d+)/i)) {
    if (part) root.append(/^#|^-?0x/i.test(part) ? h('span', 'asm-num', part) : part);
  }
  return root;
}

function codeLines(lines, target) {
  const box = h('span', 'ui-finding-excerpt mono');
  for (const line of lines) {
    const row = h('span', 'ui-finding-insn' + (line.address === target ? ' is-target' : ''));
    row.append(h('span', 'asm-addr', addrHex(line.address)), h('span', 'asm-mn', line.mnemonic), operandSpan(line.operands));
    box.append(row);
  }
  return box;
}

/**
 * The place of a result as a piece of its code. The whole plate opens it.
 * With `title`, that line stands above the code instead of name and address,
 * and is all that is left when the code cannot be read.
 * @param {any} app
 * @param {{ address: bigint, functionStart: bigint }} site
 * @param {{ name: string, onOpen: () => void, title?: string }} options
 */
export function codePlate(app, site, { name, onOpen, title = '' }) {
  const plate = h('button', 'rs-code');
  plate.type = 'button';
  plate.setAttribute('aria-label', pick(`${name} をアセンブリで開く`, `Open ${name} in the assembly`));
  plate.addEventListener('click', onOpen);
  const head = h('span', 'rs-code-head');
  if (title) head.append(h('strong', null, title));
  else head.append(h('strong', 'mono', name), h('span', 'mono', addrHex(site.address)));
  head.append(h('span', 'ui-chevron', '›'));
  plate.append(head);
  // The first instruction of a function is where it starts, not the finding.
  const target = site.address === site.functionStart ? null : site.address;
  const found = instructionsAround(app, site);
  if (Array.isArray(found)) plate.append(codeLines(found, target));
  else if (found) {
    // Hold the height of the lines while they are read, so nothing jumps.
    const waiting = h('span', 'ui-finding-excerpt is-waiting');
    waiting.style.setProperty('--lines', String(wantedRows(app, site).length));
    plate.append(waiting);
    void found.then((lines) => {
      // REG-RESULT-PREVIEW-MOUNT: a detached plate can still own its placeholder.
      if (waiting.parentNode !== plate) return;
      if (lines) waiting.replaceWith(codeLines(lines, target)); else waiting.remove();
    });
  }
  return plate;
}

const GROUPS = {
  code:['コードで確かめたこと', 'Checked in the code'],
  clue:['そのほかの手がかり', 'Other clues'],
  against:['合わない点', 'Points against'],
  missing:['まだ分からないこと', 'Not known yet'],
};
const MARKS = { code:'✓', clue:'', against:'!', missing:'?' };

function evidenceLine(item, onOpen) {
  const li = h('li', 'ui-lead rs-reason');
  li.dataset.group = item.group;
  const mark = h('span', 'rs-mark', MARKS[item.group]);
  mark.setAttribute('aria-hidden', 'true');
  const text = h('span', 'rs-reason-text', item.text);
  if (item.inferred) text.append(h('span', 'rs-inferred', pick('推定', 'Inferred')));
  li.append(mark, text);
  if (item.address != null && onOpen) {
    li.append(uiButton(addrHex(item.address), { cls:'rs-address', onClick:() => onOpen(item.address),
      ariaLabel:pick(`${addrHex(item.address)} をアセンブリで開く`, `Open ${addrHex(item.address)} in the assembly`) }));
  }
  return li;
}

function evidenceGroups(items, onOpen, headings = true) {
  const out = [];
  const only = new Set(items.map((item) => item.group)).size === 1;
  for (const group of Object.keys(GROUPS)) {
    const rows = items.filter((item) => item.group === group);
    if (!rows.length) continue;
    const label = group === 'clue' && only ? pick('手がかり', 'Clues') : pick(...GROUPS[group]);
    if (headings) out.push(h('h3', 'rs-label', label));
    const list = h('ul', 'ui-reason-list rs-group');
    if (!headings) list.setAttribute('aria-label', label);
    list.append(...rows.map((item) => evidenceLine(item, onOpen)));
    out.push(list);
  }
  return out;
}

/** Why: a few lines in the groups they belong to, the rest behind one row. */
export function evidenceView(items, onOpen = null) {
  const root = h('section', 'rs-why');
  const { shown, rest } = splitEvidence(items);
  root.append(...evidenceGroups(shown, onOpen));
  if (rest.length) {
    const more = h('details', 'ui-reason-more');
    more.append(h('summary', null, pick(`ほかの手がかり ${rest.length} 件`, `${rest.length} more clues`)), ...evidenceGroups(rest, onOpen, false));
    root.append(more);
  }
  return root;
}

/** Facts a specialist may want, folded. @param {[string, string | null | undefined][]} rows */
export function technicalDetails(rows) {
  const known = rows.filter(([, value]) => value != null && value !== '');
  if (!known.length) return null;
  const root = h('details', 'rs-tech');
  const list = h('dl', 'rs-group');
  for (const [term, value] of known) {
    const row = h('div');
    row.append(h('dt', null, term), h('dd', 'mono', String(value)));
    list.append(row);
  }
  root.append(h('summary', null, pick('技術情報', 'Technical details')), list);
  return root;
}

/**
 * A secondary action: an icon over (phone) or beside its word.
 * @param {string} label @param {string} glyph @param {(event: Event) => void} onClick
 */
export function toolButton(label, glyph, onClick, ariaLabel = '') {
  return uiButton(label, { cls:'ui-secondary-action rs-tool', icon:icon(glyph) ? glyph : null, onClick, ...(ariaLabel ? { ariaLabel } : null) });
}

/** Keep the function of a result: the same bookmark as everywhere else. */
export function saveButton(app, address, name) {
  const saved = () => !!app.bookmarks?.has?.(address);
  let displayedSaved = saved();
  const button = toolButton('', 'bookmark', () => {
    const blocked = guardBookmarkMutation(app, address, displayedSaved);
    if (blocked) { if (blocked === 'changed') sync(); return; }
    app.bookmarks?.toggle?.(address, { name }); sync();
  });
  const label = button.querySelector('span') ?? button;
  const sync = () => {
    displayedSaved = saved();
    label.textContent = displayedSaved ? pick('保存済み', 'Saved') : pick('保存', 'Save');
    button.setAttribute('aria-pressed', String(displayedSaved));
  };
  sync();
  return button;
}
