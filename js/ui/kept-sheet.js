// @ts-check
/*
 * A result sheet that Back brings back.
 *
 * REG-RESULT-BACK (tests/ui/result-list.browser.mjs): a tap on the sixth row of
 * ガチャ in battlecats opened its pseudo-C and threw the sheet away. Back then
 * showed the empty question screen, so comparing two candidates meant asking
 * again (up to 18 s in a large file) and scrolling to the same row. The sheet
 * is taken out of the page instead, and returns with the history entry it was
 * opened on, at the same scroll position. One sheet is kept, not a stack.
 */
import { uiRoot } from '../ui-root.js';

/** @typedef {{ sheet:any, key:any, valid:() => boolean, hidden:{sheet:any, scroll:number}[]|null }} Kept */
/** @type {Kept|null} */
let kept = null;
let listening = false;

const entryKey = () => globalThis.history?.state?.key ?? null;

function takeOut(record) {
  const chain = [];
  for (let s = record.sheet; s; s = s.parent) chain.unshift(s);
  // Read every position first: a node that leaves the page loses it.
  record.hidden = chain.map(sheet => ({ sheet, scroll:sheet.body.scrollTop }));
  record.sheet.park();
  for (const { sheet } of record.hidden) { sheet.backdrop.remove(); sheet.root.remove(); }
  uiRoot()?.classList.remove('sheet-open');
}

function putBack(record) {
  const host = document.getElementById('overlays');
  if (!host || !record.hidden) return;
  const parts = record.hidden;
  record.hidden = null;
  for (const { sheet } of parts) host.append(sheet.backdrop, sheet.root);
  uiRoot()?.classList.add('sheet-open');
  record.sheet.unpark();
  for (const { sheet, scroll } of parts) sheet.body.scrollTop = scroll;
}

/** Drops the kept sheet and lets it stop what it still runs. */
export function dropKeptSheet() {
  const record = kept;
  kept = null;
  for (const { sheet } of record?.hidden ?? []) sheet.onClose?.();
}

function listen() {
  if (listening || typeof window?.addEventListener !== 'function') return;
  listening = true;
  // The screen changes with the sheet still open (Forward after Back): take it
  // out before the workbench closes every sheet on the page.
  document.addEventListener('hex:screen-leaving', () => {
    if (!kept || kept.hidden) return;
    // Done parks a sheet for one task before it is destroyed. With no sheet in
    // front of it, the reader has closed it.
    const open = kept.sheet.root.isConnected && document.querySelector('#overlays .sheet:not(.parked)');
    if (open) takeOut(kept); else kept = null;
  });
  window.addEventListener('popstate', () => {
    if (!kept?.hidden || entryKey() !== kept.key) return;
    if (kept.valid()) putBack(kept); else dropKeptSheet();
  });
  // Another file frees it; in another language its text would be the old one.
  for (const name of ['hex:file-opened', 'hex:language-changed']) {
    document.addEventListener(name, () => { if (kept?.hidden) dropKeptSheet(); });
  }
}

/**
 * Leaves `sheet` for another screen. When `navigate` adds no history entry
 * there is nothing to come back from, and the sheet is closed as before.
 * @param {any} sheet
 * @param {() => void} navigate
 * @param {() => boolean} valid whether the sheet still belongs to the open file
 */
export function leaveSheet(sheet, navigate, valid) {
  const key = entryKey();
  if (key == null || !sheet.root.isConnected) { sheet.close(); navigate(); return; }
  if (kept?.sheet !== sheet) dropKeptSheet();
  const record = { sheet, key, valid, hidden:null };
  takeOut(record);
  kept = record;
  listen();
  navigate();
  if (entryKey() === key && kept === record) dropKeptSheet();
}
