// @ts-check
/*
 * 行内エディタ（Inline assemble）
 *
 * コードの行の上に、そのまま入力欄を出して命令を書き換える。
 * 別の画面を開かないので、前後の命令を見ながら直せる。
 *
 *   A / ダブルクリック / メニュー「ここで書き換える」 … 開く
 *   入力すると、その場で機械語に組み立てて ✓ / ✗ を出す
 *   Enter … 登録して次の行へ（続けて何行でも直せる）
 *   ↑ / ↓ … 登録せずに上下の行へ
 *   Tab … 命令名の候補を入れる（候補がなければ Enter と同じ）
 *   Shift+Enter … 詳しい編集画面（Patch Studio）で続ける
 *   Esc … やめる
 *
 * ARM64 以外や 16 進表示のときは、詳しい編集画面に切り替える。
 */

import { el, button } from '../ui.js';
import { pick } from '../i18n.js';
import { buildPatchInput, explainPatchLine, looksLikeHexInput } from './patch-studio-model.js';
import { arm64SyntaxHelp } from '../patch-arm64-asm.js';
import { hexOf, patchedInstructionDisplay } from '../patch.js';

/** @type {null | { close: (refocus?: boolean) => void, row: any }} */
let active = null;
let openSeq = 0;

function sameRow(a, b) { return a != null && b != null && String(a) === String(b); }
function nextFrame() { return new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r(undefined)) : setTimeout(r, 16))); }

function supported(app) {
  const arch = String(app?.store?.get?.('architecture') || '').toLowerCase();
  return arch === 'arm64' || arch === 'arm64e';
}

/** 開いているなら閉じる。 */
export function closeInlinePatch(refocus = false) {
  openSeq++;
  if (active) active.close(refocus);
}

export function inlinePatchOpen() { return !!active; }

/**
 * @param {any} app
 * @param {number|bigint} row
 * @param {{ fallback?: (addr: bigint) => any, stage?: (app:any, addr:bigint, text:string) => Promise<any>, openStudio?: (app:any, addr:bigint, seed:string) => any, resolveSymbol?: (name:string) => any }} hooks
 * @returns {Promise<boolean>} true when the inline editor opened
 */
export async function openInlinePatch(app, row, hooks = {}) {
  const viewer = app?.viewer;
  if (!viewer || viewer.disposed || row == null || row < 0) return false;
  closeInlinePatch(false);
  const mySeq = ++openSeq;
  const data = viewer.rowData?.(row);
  const addr = data?.address != null ? BigInt(data.address) : null;
  if (addr == null) return false;
  if (viewer.mode !== 'asm' || !supported(app)) {
    hooks.fallback?.(addr);
    return false;
  }
  viewer.select?.(row, false);
  viewer.revealRow?.(row);
  viewer.invalidate?.();
  await nextFrame();
  if (mySeq !== openSeq || app.viewer !== viewer || viewer.disposed || viewer.mode !== 'asm' || !supported(app)) return false;
  await nextFrame();
  if (mySeq !== openSeq || app.viewer !== viewer || viewer.disposed || viewer.mode !== 'asm' || !supported(app)) return false;
  if (active) active.close(false);
  const rowEl = (viewer.pool || []).find((e) => sameRow(e._row, row) && e.style.display !== 'none');
  if (!rowEl || !viewer.rowsEl) { hooks.fallback?.(addr); return false; }

  const display = patchedInstructionDisplay(app.patches, addr);
  const patchHere = app.patches?.byAddress?.(addr) || null;
  const original = data.patched && data.original ? data.original : data;
  const originalText = ((original.mnemonic || '') + (original.operands ? ' ' + original.operands : '')).trim();
  const seed = patchHere?.source
    ? String(patchHere.source).split('\n').map((s) => s.replace(/\/\/.*$/, '').trim()).filter(Boolean).join('; ')
    : display ? (display.mn + (display.ops ? ' ' + display.ops : '')) : originalText;

  const rowH = viewer.rowH || 24;
  const left = Math.max(0, rowEl._m?.offsetLeft ?? 0);
  const top = rowEl._top ?? 0;

  const box = el('div', 'inline-patch');
  box.style.top = top + 'px';
  box.style.left = left + 'px';
  box.style.height = rowH + 'px';
  const input = el('input', 'inline-patch-input mono');
  input.type = 'text';
  input.value = seed;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('autocorrect', 'off');
  input.spellcheck = false;
  input.setAttribute('aria-label', pick(`${'0x' + addr.toString(16)} の命令を書き換える`, `Patch instruction at 0x${addr.toString(16)}`));
  const status = el('span', 'inline-patch-status mono');
  box.append(input, status);

  const hint = el('div', 'inline-patch-hint');
  // PR #10210 (tests/ui/workbench-boundaries.browser.mjs): below the
  // last row the hint extends the scroll range. Focusing the editor can
  // then scroll by a fractional pixel and fire its close-on-scroll handler.
  if (viewer.vp && top - viewer.vp.scrollTop + rowH / 2 > viewer.vp.clientHeight / 2) {
    hint.style.bottom = `calc(100% - ${top - 2}px)`;
  } else {
    hint.style.top = (top + rowH + 2) + 'px';
  }
  hint.style.left = left + 'px';
  viewer.rowsEl.append(box, hint);
  rowEl.classList.add('inline-editing');

  let closed = false;
  let busy = false;
  let completions = [];
  const close = (refocus = false) => {
    if (closed) return;
    closed = true;
    box.remove();
    hint.remove();
    rowEl.classList.remove('inline-editing');
    viewer.vp?.removeEventListener?.('scroll', onScroll);
    if (active && active.close === close) active = null;
    if (refocus) { try { viewer.vp?.focus?.({ preventScroll: true }); } catch { /* best effort */ } }
  };
  // PR #10210 (tests/ui/inline-patch-wheel.browser.mjs): at 150% zoom
  // WebKit can move the editor one pixel while scrollTop stays at 930.
  // Dismiss it before the clipped input can accept invisible edits.
  const onScroll = () => {
    if (viewer.vp.scrollTop !== origin.top || viewer.vp.scrollLeft !== origin.left) return close(false);
    const rect = box.getBoundingClientRect();
    if (rect.top !== origin.rect.top || rect.left !== origin.rect.left) close(false);
  };
  active = { close, row };

  let symbolMap = null;
  const resolveSymbol = typeof hooks?.resolveSymbol === 'function'
    ? hooks.resolveSymbol
    : (name) => {
      if (!symbolMap) {
        symbolMap = new Map();
        const names = app?.symbols?.names || [];
        const addrs = app?.symbols?.addrs || [];
        for (let i = 0; i < names.length; i++) if (!symbolMap.has(names[i])) symbolMap.set(names[i], addrs[i]);
      }
      return symbolMap.has(name) ? symbolMap.get(name) : null;
    };

  /** いまの入力を組み立てて、✓/✗ とヒントを出す。 */
  const render = () => {
    const text = input.value;
    const hex = looksLikeHexInput(text);
    const built = buildPatchInput(hex ? 'hex' : 'asm', text, addr, { resolveSymbol });
    hint.replaceChildren();
    completions = [];
    if (!hex) {
      const help = arm64SyntaxHelp(text.split(';').pop() || '');
      completions = help.completions;
      if (help.completions.length) {
        const chips = el('div', 'inline-patch-chips');
        for (const word of help.completions) {
          const c = button(word, 'chip inline-patch-chip', () => complete(word));
          c.addEventListener('pointerdown', (e) => e.preventDefault());
          chips.append(c);
        }
        hint.append(chips);
      }
      for (const [form, ja, en] of help.forms.slice(0, 3)) {
        const f = el('div', 'inline-patch-form');
        f.append(el('span', 'mono', form), el('span', 'inline-patch-note', pick(ja, en)));
        hint.append(f);
      }
    }
    if (built.ok) {
      status.className = 'inline-patch-status mono ok';
      status.textContent = '✓ ' + hexOf(built.bytes);
      const n = Math.ceil(built.bytes.length / 4);
      (built.lines || []).forEach((line, k) => {
        const why = line ? explainPatchLine(line, addr + BigInt(k * 4)) : '';
        if (why || n > 1) {
          const d = el('div', 'inline-patch-explain');
          d.append(el('span', 'mono', (line || '?') + '  '), el('span', null, why));
          hint.append(d);
        }
      });
      if (n > 1) {
        const lost = [];
        for (let k = 1; k < n; k++) {
          const next = viewer.rowData?.(typeof row === 'bigint' ? row + BigInt(k) : row + k);
          const o = next?.patched && next.original ? next.original : next;
          if (o?.mnemonic) lost.push(((o.mnemonic || '') + ' ' + (o.operands || '')).trim());
        }
        hint.append(el('div', 'inline-patch-warn', pick(
          `次の ${n - 1} 命令も上書きします: ${lost.join(' / ') || '…'}`,
          `Also overwrites the next ${n - 1}: ${lost.join(' / ') || '…'}`,
        )));
      }
    } else {
      status.className = 'inline-patch-status ' + (built.empty ? '' : 'bad');
      status.textContent = built.empty ? '' : '✗';
      if (!built.empty) hint.append(el('div', 'inline-patch-error', built.error));
    }
    hint.append(el('div', 'inline-patch-keys', pick(
      'Enter 登録して次へ · ↑↓ 行を移動 · Tab 候補 · Shift+Enter 詳細画面 · Esc キャンセル',
      'Enter apply & next · ↑↓ move · Tab complete · Shift+Enter full editor · Esc cancel',
    )));
    return built;
  };

  const complete = (word) => {
    const v = input.value;
    const head = v.replace(/[^\s;]*$/, '');
    input.value = head + word + ' ';
    input.focus({ preventScroll: true });
    render();
  };

  const moveTo = (delta) => {
    const step = Math.trunc(Number(delta));
    if (!Number.isSafeInteger(step) || step === 0) return;
    const target = typeof row === 'bigint' ? row + BigInt(step) : row + step;
    // #9993: arrows at the first/last row must retain the unsaved input.
    if (target < 0 || (typeof target === 'number' && !Number.isSafeInteger(target)) || viewer.rowData?.(target)?.address == null) return;
    close(false);
    openInlinePatch(app, target, hooks);
  };

  const apply = async () => {
    if (busy) return;
    const text = input.value.trim();
    if (!text) { close(true); return; }
    // 何も変えずに Enter → 書き換えずに次の行へ（続けて直すときに便利）
    if (text === seed && !data.patched) { moveTo(1); return; }
    if (text === seed && data.patched) { moveTo(Math.max(1, Math.ceil((patchHere?.after?.length || 4) / 4))); return; }
    const built = render();
    if (!built.ok) { input.focus({ preventScroll: true }); return; }
    busy = true;
    try {
      const res = await (hooks.stage ? hooks.stage(app, addr, text) : Promise.resolve({ ok: false, error: 'no stage hook' }));
      if (closed) return;
      if (res?.stale) { close(false); return; }
      if (!res?.ok) {
        status.className = 'inline-patch-status bad';
        status.textContent = '✗';
        hint.prepend(el('div', 'inline-patch-error', res?.error || pick('登録できませんでした。', 'Could not stage the patch.')));
        input.focus({ preventScroll: true });
        return;
      }
      moveTo(Math.max(1, Math.ceil((res.bytes?.length || 4) / 4)));
    } finally {
      busy = false;
    }
  };

  input.addEventListener('input', () => render());
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(true); return; }
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      const text = input.value;
      close(false);
      hooks.openStudio?.(app, addr, text);
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); apply(); return; }
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      if (completions.length) complete(completions[0]);
      else apply();
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); moveTo(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveTo(-1); }
  });
  input.addEventListener('blur', () => {
    setTimeout(() => { if (!closed && typeof document !== 'undefined' && document.activeElement !== input && !busy) close(false); }, 180);
  });
  render();
  input.focus({ preventScroll: true });
  try { input.select(); } catch { /* best effort */ }
  // Snapshot after focus/select so their queued scroll event is harmless
  // (tests/ui/workbench-boundaries.browser.mjs).
  const origin = { top: viewer.vp?.scrollTop, left: viewer.vp?.scrollLeft, rect: box.getBoundingClientRect() };
  viewer.vp?.addEventListener?.('scroll', onScroll, { passive: true });
  return true;
}
