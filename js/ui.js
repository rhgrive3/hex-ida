import { ipadMemoryProfile } from './core/budgets/runtime-profile.js';
import { trapDialogFocus, visibleDialogTabStops } from './ui/dialog-focus.js';
/*
 * UI primitives: sheets, menus, dialogs, toasts.
 * Everything is built with createElement + textContent — no innerHTML anywhere,
 * so file names and disassembly text can never be interpreted as markup.
 */

import { recordFallback } from './core/wasm-telemetry.js';
import { t } from './i18n.js';
import { uiRoot } from './ui-root.js';

const overlays = () => document.getElementById('overlays');
const pickUi = (ja, en) => (uiRoot()?.lang || (typeof navigator !== 'undefined' && navigator?.language) || 'ja')
  .toLowerCase().startsWith('ja') ? ja : en;

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

export function button(label, cls, onClick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/* ── Sheet ──────────────────────────────────────────────────────
 *
 * シートは 1 枚ずつではなく、**重なり**として持つ。
 *
 * 以前は新しいシートを開くたびに前のシートを捨てていたので、
 * 「解析ツール → 逆コンパイル」と 2 つ潜ったら、閉じるボタンで一気に
 * 画面まで戻るしかなかった（道具箱には戻れない）。
 *
 * ここでは、閉じたシートをその場では捨てずに一旦「待たせて」おく。
 * 同じ処理の流れの中で次のシートが作られたら、待っていた方を親として
 * つなぎ、戻るボタンでそこへ帰れるようにする。誰も次を開かなければ、
 * そのときに初めて親ごと片付ける（＝「完了」を押したときの動き）。
 *
 * この仕組みのおかげで、呼ぶ側は今までどおり
 *   sheet.close(); showSomething();
 * と書くだけでよく、書き換えなくても戻れるようになる。
 */

let openSheet = null;
let parkedSheet = null;      // 閉じたが、まだ捨てていないシート
let parkTimer = 0;
let sheetSerial = 0;

const MAX_DEPTH = 8;         // 重ねすぎ（＝DOM の持ちすぎ）を防ぐ

export class Sheet {
  /**
   * @param {string} title
   * @param {{ onClose?: (() => void) | null, onPark?: (() => void) | null, anchor?: string, dim?: string, size?: string }} [opts]
   */
  constructor(title, { onClose, onPark, anchor, dim, size } = {}) {
    closeMenu();
    // A row hint has served its purpose when its inspector opens. Keep
    // actionable notifications (for example Undo) alive.
    if (toastEl && !toastEl.classList?.contains?.('has-action')) {
      clearTimeout(toastTimer);
      toastEl.remove();
      toastEl = null;
    }
    this.title = title;
    this.returnFocus = document.activeElement;
    this.forward = null;
    this.backdrop = el('div', 'backdrop' + (dim === 'light' ? ' light' : ''));
    this.root = el('div', 'sheet' +
      (anchor === 'bottom' ? ' bottom' : '') +
      (size === 'full' ? ' full' : size === 'wide' ? ' wide' : size === 'inspector' ? ' sheet-inspector' : ''));
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.tabIndex = -1;

    /* 親を決める。直前のシートがあれば、それが親になる。 */
    this.parent = null;
    if (parkedSheet) {
      this.parent = parkedSheet;
      parkedSheet = null;
      clearTimeout(parkTimer);
    } else if (openSheet) {
      this.parent = openSheet;
      openSheet.park();
    }
    if (this.parent && this.parent.forward) this.parent.destroyForward();
    /* A sheet opened from an inspector stays beside the code as well. */
    if (!size && !anchor && this.parent?.root?.classList?.contains?.('sheet-inspector')) this.root.classList.add('sheet-inspector');
    /* 深くなりすぎたら、いちばん古いものから捨てる。 */
    const maxDepth = ipadMemoryProfile()?.sheetDepth ?? MAX_DEPTH;
    let depth = 0;
    for (let p = this.parent; p; p = p.parent) {
      depth++;
      if (depth >= maxDepth && p.parent) {
        // REG-IPAD-SHEETS (tests/ui/ipad-comfort.test.mjs): the retained
        // breadcrumb callbacks and focus target otherwise pin evicted sheets.
        const discarded = p.parent;
        p.parent = null;
        p.returnFocus = discarded.returnFocus;
        discarded.destroyChain();
        for (let kept = this.parent; kept; kept = kept.parent) kept.updateHistoryChrome();
        break;
      }
    }

    const head = el('div', 'sheet-head');
    const nav = el('div', 'sheet-history-actions');
    this.backBtn = button('←', 'tb-btn sheet-nav-btn back', () => this.back());
    this.backBtn.setAttribute('aria-label', pickUi('戻る', 'Back'));
    this.forwardBtn = button('→', 'tb-btn sheet-nav-btn forward', () => this.goForward());
    this.forwardBtn.setAttribute('aria-label', pickUi('進む', 'Forward'));
    // REG-STARTUP-GRAPH (tests/issue-2622-startup-module-graph.mjs):
    // use the labelled arrows immediately, load the icon catalog on demand.
    void import('./ui/icons.js').then(({ icon }) => {
      if (!this.root.isConnected) return;
      for (const [button, name] of [[this.backBtn, 'back'], [this.forwardBtn, 'forward']]) {
        const arrow = icon(name);
        if (arrow) button.replaceChildren(arrow);
      }
    }).catch(() => recordFallback('ui:sheet-history-icons'));
    nav.append(this.backBtn, this.forwardBtn);
    this.titleEl = el('div', 'sheet-title', title);
    this.titleEl.id = 'sheet-title-' + (++sheetSerial);
    this.root.setAttribute('aria-labelledby', this.titleEl.id);
    head.append(nav, this.titleEl, button(t('btn.done'), 'tb-btn sheet-done', () => this.close()));
    this.trail = el('nav', 'sheet-trail');
    this.trail.setAttribute('aria-label', pickUi('現在位置', 'Current location'));
    this.body = el('div', 'sheet-body');
    this.root.append(head, this.trail, this.body);

    this.onClose = onClose;
    this.onPark = onPark;
    /* 背景を押したときは 1 枚戻る。全部消えるより迷わない。 */
    this.backdrop.addEventListener('click', () => this.back());
    overlays().append(this.backdrop, this.root);
    openSheet = this;
    this.updateHistoryChrome();
    this.armSwipe(head);
    this.root.addEventListener('keydown', (e) => this.trapFocus(e));
    uiRoot()?.classList.add('sheet-open');
    requestAnimationFrame(() => {
      if (!this.root.isConnected || openSheet !== this) return;
      // PR #10239 (audit-track-r2-05-ui-panels and v6-rtti-tree-integration):
      // documentless hosts may lack both an active node and CSS selectors.
      const doc = this.root.ownerDocument;
      if (openMenu || containsNode(this.root, doc?.activeElement)) return;
      const first = !doc || this.body.dataset.focus === 'start' ? null
        : visibleDialogTabStops(this.body, 'input:not([disabled]), textarea:not([disabled])')[0];
      try { (first || this.root).focus({ preventScroll: true }); } catch { recordFallback('ui:catch_L113'); }
    });
  }

  /** 見出しを後から差し替える（中身が決まってから名前が付く画面のため）。 */
  setTitle(text) {
    this.title = text;
    if (this.titleEl) this.titleEl.textContent = text;
    this.updateHistoryChrome();
  }

  /*
   * 現在位置の表示と、そこへの配線。
   *
   * 以前このパンくずは、ただの文字だった。3 枚潜ってから 1 枚目へ帰るには
   * 「戻る」を 3 回押すしかなく、しかもどこまで戻ったのかは戻ってみるまで
   * 分からなかった。ここは道そのものなので、押して飛べるようにする。
   * いま居るところだけは押せない（押しても何も起きないボタンを置かない）。
   */
  updateHistoryChrome() {
    if (!this.backBtn) return;
    this.backBtn.disabled = !this.parent;
    this.forwardBtn.disabled = !this.forward;
    this.trail.replaceChildren();
    const chain = [];
    for (let p = this; p; p = p.parent) chain.unshift(p);
    for (const sheet of chain) {
      if (this.trail.childNodes.length) this.trail.append(el('span', 'sheet-trail-sep', '›'));
      if (sheet === this) {
        const here = el('span', 'sheet-trail-item current', sheet.title);
        here.setAttribute('aria-current', 'page');
        this.trail.append(here);
      } else {
        this.trail.append(button(sheet.title, 'sheet-trail-item sheet-trail-link',
          () => this.backTo(sheet)));
      }
    }
    this.trail.hidden = chain.length < 2;
    this.root.dataset.depth = String(Math.min(chain.length, 4));
  }

  /** パンくずで選んだところまで、一気に戻る。途中の画面は「進む」に残す。 */
  backTo(target) {
    if (!target || target === this) return;
    let p = this.parent;
    while (p && p !== target) p = p.parent;
    if (!p) return;                       // 自分の道の上にいない
    this.park();
    // 通ってきた道を forward としてつなぎ直す（「進む」で戻れるように）
    let child = this;
    for (let q = this.parent; q; q = q.parent) {
      q.forward = child;
      if (q === target) break;
      q.park();
      child = q;
    }
    target.unpark();
  }

  armSwipe(head) {
    let start = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.isPrimary === false) { start = null; return; }
      if (e.pointerType !== 'touch' || e.target.closest('button')) return;
      start = { id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    head.addEventListener('pointerup', (e) => {
      if (!start || start.id !== e.pointerId) return;
      const dx = Math.abs(e.clientX - start.x);
      const dy = e.clientY - start.y;
      start = null;
      if (dy > 72 && dy > dx * 1.5 && openSheet === this) this.back();
    });
    head.addEventListener('pointercancel', () => { start = null; });
  }

  trapFocus(e) {
    if (e.key !== 'Tab' || openSheet !== this) return;
    trapDialogFocus(this.root, document, e);
  }

  /** 表示から外すだけ。中身も onClose も生かしたまま。 */
  park() {
    if (openSheet === this) {
      const active = document.activeElement;
      this.parkedFocus = containsNode(this.root, active) ? active : null;
    }
    this.root.classList.add('parked');
    this.backdrop.classList.add('parked');
    this.root.setAttribute('inert', '');
    this.root.setAttribute('aria-hidden', 'true');
    if (openSheet === this) openSheet = null;
    this.onPark?.();
  }

  /** 親として待たせていたものを、また表に出す。 */
  unpark() {
    this.root.classList.remove('parked');
    this.backdrop.classList.remove('parked');
    this.root.removeAttribute('inert');
    this.root.removeAttribute('aria-hidden');
    openSheet = this;
    this.updateHistoryChrome();
    requestAnimationFrame(() => {
      if (openSheet === this && !containsNode(this.root, this.root.ownerDocument?.activeElement) && !openMenu) {
        const target = this.parkedFocus?.isConnected ? this.parkedFocus : this.root;
        this.parkedFocus = null;
        try { target.focus({ preventScroll: true }); } catch { recordFallback('ui:catch_L222'); }
        // A connected control can have become hidden or disabled while parked.
        if (target !== this.root && openSheet === this && !openMenu &&
            !containsNode(this.root, this.root.ownerDocument?.activeElement)) {
          this.root.focus({ preventScroll: true });
        }
      }
    });
  }

  /** このシートだけを捨てる。 */
  destroy() {
    if (!this.root.isConnected) return;
    this.backdrop.remove();
    this.root.remove();
    if (openSheet === this) openSheet = null;
    if (parkedSheet === this) parkedSheet = null;
    try {
      if (this.onClose) this.onClose();
    } finally {
      if (!openSheet && !parkedSheet && !overlays().querySelector('.sheet')) {
        uiRoot()?.classList.remove('sheet-open');
        if (this.returnFocus && this.returnFocus.isConnected && typeof /** @type {{ focus?: unknown }} */ (this.returnFocus).focus === 'function') {
          try { this.returnFocus.focus({ preventScroll: true }); } catch { recordFallback('ui:catch_L238'); }
        }
      }
    }
  }

  destroyForward() {
    let child = this.forward;
    this.forward = null;
    let firstError = null;
    while (child) {
      const next = child.forward;
      child.forward = null;
      child.parent = null;
      try {
        child.destroy();
      } catch (err) {
        if (!firstError) firstError = err;
      }
      child = next;
    }
    this.updateHistoryChrome();
    if (firstError) throw firstError;
  }

  /** このシートと、その親をすべて捨てる。 */
  destroyChain() {
    let p = this;
    let firstError = null;
    while (p) {
      const parent = p.parent;
      if (parent && parent.forward === p) parent.forward = null;
      p.parent = null;
      try {
        p.destroyForward();
      } catch (err) {
        if (!firstError) firstError = err;
      }
      try {
        p.destroy();
      } catch (err) {
        if (!firstError) firstError = err;
      }
      p = parent;
    }
    if (firstError) throw firstError;
  }

  /** 1 枚戻る。親がいなければ、そのまま閉じる。 */
  back() {
    const parent = this.parent;
    if (!parent) { this.close(); return; }
    this.park();
    parent.forward = this;
    parent.unpark();
  }

  /** 戻った直後の 1 画面へ進む。分岐したら古い進む先は破棄する。 */
  goForward() {
    const child = this.forward;
    if (!child || !child.root.isConnected) return false;
    this.forward = null;
    this.park();
    child.unpark();
    return true;
  }

  /**
   * 閉じる。
   *
   * ただしその場では捨てない。同じ流れの中で次のシートが作られたら
   * 「移動」だったと分かるので、そのときは親として残す。
   * 誰も開かなければ、重なりごと片付ける。
   */
  close() {
    if (!this.root.isConnected) return;
    if (parkedSheet && parkedSheet !== this) {
      const previous = parkedSheet;
      parkedSheet = null;
      previous.destroyChain();
    }
    this.park();
    parkedSheet = this;
    clearTimeout(parkTimer);
    parkTimer = setTimeout(() => {
      if (parkedSheet === this) { parkedSheet = null; this.destroyChain(); }
    }, 0);
  }
}

/** Names what the open sheet shows, so a reload can open it again. */
export function tagOpenSheet(tag) { if (openSheet) openSheet.tag = tag; }
/** The nearest tagged sheet from the visible one upwards, or null. */
export function openSheetTag() {
  for (let sheet = openSheet; sheet; sheet = sheet.parent) if (sheet.tag) return sheet.tag;
  return null;
}

/** Esc・端末の戻る操作。1 枚だけ戻る。 */
export function closeTopSheet() {
  if (openSheet) { openSheet.back(); return true; }
  return false;
}

/** 重なりをまとめて閉じる（ファイルを開き直したときなど）。 */
export function closeAllSheets() {
  clearTimeout(parkTimer);
  const s = openSheet || parkedSheet;
  parkedSheet = null;
  if (s) { s.destroyChain(); return true; }
  return false;
}

/* ── List helpers ───────────────────────────────────────────── */

export function list() { return el('ul', 'list'); }

export function groupRow(label) {
  const li = el('li', 'grp', label);
  return li;
}

export function kvRow(k, v, sub) {
  const li = el('li', sub ? 'kv-row with-note' : 'kv-row');
  li.append(el('span', 'k', k));
  const val = el('span', 'v', v == null ? '—' : String(v));
  li.append(val);
  if (sub) li.append(el('span', 'sub', sub));
  return li;
}

/**
 * @param {string} label
 * @param {{ sub?: string | null, right?: string | null, tag?: string | null, tagClass?: string | null, disabled?: boolean, indent?: boolean, mono?: boolean, shortcut?: string | null, onTap?: ((event: MouseEvent | KeyboardEvent) => void) | null }} [opts]
 */
export function tapRow(label, { sub, right, tag, tagClass, disabled, indent, mono, shortcut, onTap } = {}) {
  const li = el('li', disabled ? 'disabled' : 'tappable');
  const main = el('div');
  main.style.minWidth = '0';
  // 式や命令を並べる行は等幅で。桁がそろわないと、式は式として読めない。
  // Data labels can end in "(A)" or "(1)". Only actions declare a shortcut (#10172).
  main.append(el('span', mono ? 'mono' : null, label));
  if (shortcut && !touchOnly()) main.append(el('kbd', 'menu-key', shortcut));
  if (sub) main.append(el('span', /^0x[0-9a-f]+/i.test(sub) ? 'sub mono' : 'sub', sub));
  li.append(main);
  if (indent) li.classList.add('indent');
  if (tag) li.append(el('span', 'tag' + (tagClass ? ' ' + tagClass : ''), tag));
  if (right) li.append(el('span', 'v', right));
  if (!disabled && onTap) {
    li.setAttribute('role', 'button');
    li.tabIndex = 0;
    li.addEventListener('click', onTap);
    li.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      onTap(e);
    });
  }
  return li;
}

/* ── 読み物のための部品（用語集・学習コース・詳細解説） ─────── */

/** 小見出し。 */
export function heading(text) { return el('h4', 'doc-h', text); }

/** 段落。改行はそのまま活かす。 */
export function para(text, cls) {
  const p = el('p', 'doc-p' + (cls ? ' ' + cls : ''));
  p.textContent = text;
  return p;
}

/** 等幅のブロック。命令の例やメモリ図に使う。横にはみ出す場合はスクロール。 */
export function codeBlock(lines) {
  const pre = el('pre', 'doc-code');
  pre.textContent = Array.isArray(lines) ? lines.join('\n') : String(lines);
  return pre;
}

/** 目立たせたい補足。 */
export function noteBox(text) { return el('div', 'doc-note', text); }

/** 箇条書き。 */
export function bullets(items) {
  const ul = el('ul', 'doc-list');
  for (const it of items) ul.append(el('li', null, it));
  return ul;
}

/** 用語へのリンクを横に並べたもの。 */
export function termChips(ids, labelFor, onTap) {
  const wrap = el('div', 'termchips');
  for (const id of ids) {
    const label = labelFor(id);
    if (!label) continue;
    wrap.append(button(label, 'termchip', () => onTap(id)));
  }
  return wrap.childElementCount ? wrap : null;
}

/** 見出しつきの区切り（詳細画面の各ブロック）。 */
export function block(title) {
  const d = el('div', 'blk');
  if (title) d.append(el('div', 'blk-title', title));
  return d;
}

/**
 * たたんでおける区切り。「まず日本語、次に処理、最後に ARM64」という順で
 * 見せるために使う。中身は open のときだけ組み立てる（重い一覧を抱えないため）。
 *
 * @param {string} title
 * @param {{ open?: boolean, build?: (el: HTMLElement) => void }} [opts]
 */
export function disclosure(title, { open = false, build } = {}) {
  const d = el('details', 'disc');
  const s = el('summary', 'disc-sum', title);
  d.append(s);
  const body = el('div', 'disc-body');
  d.append(body);
  let built = false;
  const fill = () => {
    if (built || !build) return;
    built = true;
    build(body);
  };
  if (open) { d.open = true; fill(); }
  d.addEventListener('toggle', () => { if (d.open) fill(); });
  d.body = body;
  return d;
}

/** 値をタップでコピーできる大きめの表示。 */
export function bigValue(text, onTap) {
  const d = el('div', 'bigval mono', text);
  if (onTap) { d.classList.add('tappable'); d.addEventListener('click', onTap); }
  return d;
}

/* ── Menu (long-press / ⋯) ──────────────────────────────────── */

let openMenu = null;

function viewportRect() {
  const vv = window.visualViewport;
  if (!vv) return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  return { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height };
}

function isNodeLike(target) {
  if (!target || typeof target !== 'object') return false;
  if (typeof Node !== 'undefined') return target instanceof Node;
  return typeof target.nodeType === 'number';
}

function containsNode(container, target) {
  if (!container || typeof container.contains !== 'function' || !isNodeLike(target)) return false;
  return container.contains(target);
}

function armMenuDismiss(entry) {
  const created = Date.now();
  const outside = (e) => {
    if (!openMenu || openMenu !== entry || containsNode(entry.m, e?.target)) return;
    if (Date.now() - created < 50) return;
    // Native context menus consume the first outside tap. Do the same here so
    // removing the transparent backdrop cannot accidentally activate a button
    // underneath it on iOS Safari.
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    closeMenu();
  };
  const key = (e) => {
    if (e.defaultPrevented || e.isComposing || openMenu !== entry) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || !['Tab', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    /** @type {HTMLElement[]} */
    const items = Array.from(entry.m.querySelectorAll('button:not([disabled])'));
    const at = items.findIndex(item => item === document.activeElement);
    if (e.key === 'Tab') {
      // Permit normal Tab within the menu. On leaving, close it first so
      // focus cannot move into the page behind a still-visible menu.
      if (at < 0 || (e.shiftKey ? at === 0 : at === items.length - 1)) closeMenu();
      return;
    }
    if (!items.length) return;
    const end = items.length - 1;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? end
      : e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? end : at - 1);
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  };
  const move = (e) => {
    if (e && containsNode(entry.m, e.target)) return;
    // #10217 (audit-track-r2-05-ui-panels.test.mjs): restoring the
    // function list to 660px during discovery closed the adjacent Wrap
    // menu. Only a scroll ancestor can move an explicitly anchored menu.
    if (e?.type === 'scroll' && e.target?.nodeType === 1 && entry.anchor?.isConnected
        && !e.target.contains(entry.anchor)) return;
    if (Date.now() - created < 50 && (e?.type === 'resize' || e?.type === 'scroll' || e?.type === 'touchmove' || e?.type === 'orientationchange')) return;
    closeMenu();
  };

  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', key, true);
  document.addEventListener('scroll', move, true);
  document.addEventListener('touchmove', move, { passive: true, capture: true });
  window.addEventListener('resize', move, { passive: true });
  window.addEventListener('orientationchange', move, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', move, { passive: true });
    window.visualViewport.addEventListener('scroll', move, { passive: true });
  }

  entry.cleanup = () => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', key, true);
    document.removeEventListener('scroll', move, true);
    document.removeEventListener('touchmove', move, true);
    window.removeEventListener('resize', move);
    window.removeEventListener('orientationchange', move);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', move);
      window.visualViewport.removeEventListener('scroll', move);
    }
  };
}

/* Keyboard hints such as "(Space)" or "(Shift+N)" mean nothing on a touch
   screen without a keyboard, so menus drop them there. */
/* REG-WORDING-KEY-HINT: Japanese labels may write the hint in full-width
   parentheses, "（Shift+N）". */
const KEY_HINT_RE = /\s*[(（](?:(?:Shift|Ctrl|Alt|Cmd|Option|⌘|⇧|⌥)\+)*(?:[A-Za-z0-9;:\/?.,\[\]]|Space|Enter|Esc|Tab|Del|Delete|Backspace)[)）]\s*$/;
export function stripKeyHint(label) {
  return typeof label === 'string' ? label.replace(KEY_HINT_RE, '') : label;
}
function touchOnly() {
  try { return typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none)')?.matches; } catch { return false; }
}

export function menu(items, x, y, anchor = null, { wrapLabels = false } = {}) {
  closeMenu();
  const noKeys = touchOnly();
  const returnFocus = anchor?.isConnected && anchor.focus ? anchor : document.activeElement;
  const backdrop = el('div', 'backdrop');
  backdrop.style.background = 'transparent';
  const m = el('div', wrapLabels ? 'menu menu-wrap-labels' : 'menu');
  m.setAttribute('role', 'menu');
  for (const it of items) {
    if (it === '-') { m.append(el('hr')); continue; }
    /* 見出し（押せない）。長押しで出したとき、どの行のメニューかを示す。 */
    if (it && it.header != null) {
      const head = el('div', 'menu-header' + (it.section ? ' is-section' : ''));
      head.setAttribute('role', 'presentation');
      head.append(el('span', 'menu-header-title', it.header));
      if (it.sub) head.append(el('span', 'menu-header-sub', it.sub));
      m.append(head);
      continue;
    }
    // Section names and history entries are data, even when they end in "(A)".
    const label = it.literalLabel ? it.label : stripKeyHint(it.label);
    const b = button(label, null, () => { closeMenu(); it.action(); });
    if (!noKeys && label !== it.label) {
      b.append(el('kbd', 'menu-key', it.label.slice(label.length).trim().replace(/^[(（](.*)[)）]$/, '$1')));
    }
    /* 表示の切り替え（オン/オフ）は、見た目の ✓ だけでなく支援技術にも状態を伝える。 */
    if (typeof it.checked === 'boolean') {
      b.setAttribute('role', 'menuitemcheckbox');
      b.setAttribute('aria-checked', String(it.checked));
      const mark = el('span', 'menu-check', it.checked ? '✓' : '');
      mark.setAttribute('aria-hidden', 'true');
      b.prepend(mark);
    } else {
      b.setAttribute('role', 'menuitem');
      // REG-STARTUP-GRAPH: the caller draws the icon. Importing icons.js here
      // put it into the startup graph (200 modules, the limit is under 200:
      // tests/issue-2622-startup-module-graph.mjs).
      if (it.icon) b.prepend(it.icon);
    }
    /* まだ押せないものは、消さずに「今は押せない」と見せる（項目が動くと迷うため）。 */
    if (it.disabled) { b.disabled = true; b.classList.add('is-disabled'); }
    m.append(b);
  }
  overlays().append(backdrop, m);

  const vv = viewportRect();
  const pad = 8;
  m.style.maxHeight = Math.max(0, vv.height - 2 * pad) + 'px';
  m.style.maxWidth = Math.max(0, vv.width - 2 * pad) + 'px';
  const r = m.getBoundingClientRect();
  const maxLeft = vv.left + vv.width - r.width - pad;
  const maxTop = vv.top + vv.height - r.height - pad;
  const safeX = Number.isFinite(x) ? x : (vv.left + vv.width / 2);
  const safeY = Number.isFinite(y) ? y : (vv.top + vv.height / 2);
  let left = Math.min(Math.max(vv.left + pad, safeX - r.width / 2), Math.max(vv.left + pad, maxLeft));
  let top = safeY + 8;
  if (top > maxTop) top = Math.max(vv.top + pad, safeY - r.height - 8);
  top = Math.min(Math.max(vv.top + pad, top), Math.max(vv.top + pad, maxTop));
  m.style.left = Math.round(left) + 'px';
  m.style.top = Math.round(top) + 'px';

  const entry = { m, backdrop, cleanup: null, returnFocus, anchor };
  openMenu = entry;
  // Keep the backdrop click as a simple fallback, but capture pointerdown at
  // document level too. Safari can occasionally retarget a tap during a
  // long-press/callout transition, which used to leave this menu stuck open.
  backdrop.addEventListener('click', () => closeMenu());
  armMenuDismiss(entry);
  requestAnimationFrame(() => {
    // REG-SHELL-INTERACTIONS (tests/ui/design-refresh.browser.mjs): End can
    // focus the last item before this frame. Preserve that keyboard choice.
    if (openMenu !== entry || !m.isConnected || containsNode(m, document.activeElement)) return;
    const first = m.querySelector('button:not([disabled])');
    if (first) first.focus({ preventScroll: true });
  });
  // The owner can dismiss only this menu, even if another opener later
  // replaces it. Existing callers can ignore the returned close handle.
  return () => openMenu === entry && closeMenu();
}

export function closeMenu() {
  if (!openMenu) return false;
  const entry = openMenu;
  openMenu = null;
  if (entry.cleanup) entry.cleanup();
  entry.m.remove();
  entry.backdrop.remove();
  if (entry.returnFocus && entry.returnFocus.isConnected && typeof entry.returnFocus.focus === 'function') {
    try { entry.returnFocus.focus({ preventScroll: true }); } catch { recordFallback('ui:catch_L575'); }
  }
  return true;
}

/* ── Dialog ─────────────────────────────────────────────────── */

const openDialogs = [];
const dialogOpeners = new WeakMap();
let dialogSerial = 0;

/**
 * @param {string} title
 * @param {string} message
 * @param {{ confirmLabel?: string, cancelLabel?: string, focusCancel?: boolean, onConfirm?: (() => void) | null, onCancel?: (() => void) | null, signal?: AbortSignal }} [opts]
 */
export function alertDialog(title, message, { confirmLabel = t('btn.ok'), cancelLabel = t('btn.cancel'), focusCancel = false, onConfirm, onCancel, signal } = {}) {
  if (signal?.aborted) return;
  const dialogKey = JSON.stringify([title, message, confirmLabel, onConfirm ? cancelLabel : null, !!onCancel]);
  const existing = openDialogs.find((node) => node.isConnected !== false && node._dialogKey === dialogKey);
  if (existing) {
    // Coalesce identical prompts, not decisions. One click must not approve
    // two independent operations, nor leave a duplicate caller waiting.
    onCancel?.();
    return existing;
  }
  closeMenu();
  const backdrop = el('div', 'backdrop');
  const d = el('div', 'dialog');
  dialogOpeners.set(d, document.activeElement);
  d._dialogKey = dialogKey;
  d.setAttribute('role', 'alertdialog');
  d.setAttribute('aria-modal', 'true');
  d.tabIndex = -1;
  const serial = ++dialogSerial;
  const heading = el('h3', null, title);
  const description = el('p', null, message);
  heading.id = 'alert-dialog-title-' + serial;
  description.id = 'alert-dialog-description-' + serial;
  d.setAttribute('aria-labelledby', heading.id);
  d.setAttribute('aria-describedby', description.id);
  d.append(heading, description);
  const actions = el('div', 'actions');
  let closed = false;
  const cleanup = () => {
    if (closed) return false;
    closed = true;
    signal?.removeEventListener('abort', cleanup);
    const idx = openDialogs.indexOf(d);
    const returnFocus = dialogOpeners.get(d);
    // A newer confirmation can outlive this alert. Transfer its path
    // back to the original opener before detaching the focused subtree.
    for (const next of openDialogs.slice(idx + 1)) {
      const opener = dialogOpeners.get(next);
      if (opener && d.contains(opener)) dialogOpeners.set(next, returnFocus);
    }
    dialogOpeners.delete(d);
    if (idx >= 0) openDialogs.splice(idx, 1);
    document.removeEventListener('keydown', key, true);
    backdrop.remove(); d.remove();
    const remaining = openDialogs.at(-1);
    const target = returnFocus?.isConnected && (!remaining || remaining.contains(returnFocus)) ? returnFocus : remaining;
    if (idx === openDialogs.length && typeof target?.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch { recordFallback('ui:catch_L603'); }
    }
    return true;
  };
  const cancel = () => {
    if (!cleanup()) return;
    if (onCancel) onCancel();
  };
  const confirm = () => {
    if (!cleanup()) return;
    if (onConfirm) onConfirm();
  };
  const key = (e) => {
    if (openDialogs[openDialogs.length - 1] !== d) return;
    // REG-ORDINARY-CONFIRM-REPEAT (ordinary-quality-regressions.browser.mjs):
    // holding Enter on an action (e.g. Delete layout) may move focus to the
    // confirmation while the same key is still repeating. A repeat must
    // never be an independent approval of a newly opened confirmation.
    if (onConfirm && e.key === 'Enter' && e.repeat) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Escape') {
      if (e.defaultPrevented || openMenu || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
      return;
    }
    if (e.key === 'Tab') {
      const focusable = [...d.querySelectorAll(
        'a[href], summary, button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex="0"]')]
        .filter((n) => n.offsetParent !== null);
      if (!focusable.length) { e.preventDefault(); d.focus(); return; }
      const first = focusable[0], last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (active === d || !d.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }
  };
  const cancelButton = onConfirm ? button(cancelLabel, null, cancel) : null;
  if (cancelButton) actions.append(cancelButton);
  const ok = button(confirmLabel, null, confirm);
  actions.append(ok);
  d.append(actions);
  openDialogs.push(d);
  overlays().append(backdrop, d);
  // REG-OPEN-FEEDBACK (project-settings-import.browser.mjs): an expired
  // notice releases its backdrop and key handler without answering a dialog.
  signal?.addEventListener('abort', cleanup, { once: true });
  backdrop.addEventListener('click', cancel);
  document.addEventListener('keydown', key, true);
  requestAnimationFrame(() => { if (!closed) (focusCancel && cancelButton ? cancelButton : ok).focus({ preventScroll: true }); });
  return d;
}

/* ── Measured progress ──────────────────────────────────────── */

/**
 * REG-PROGRESS-MEASURED (tests/ui/progress-measured.test.mjs): the bar on the
 * opening card slid from side to side while nothing was known, and a step with
 * no number stood at 5%. A bar may only show done / total of work that was
 * really counted. Anything else is null, and null draws no bar.
 * @param {{done?: unknown, total?: unknown} | null | undefined} sample
 * @returns {number | null}
 */
export function measuredFraction(sample) {
  if (sample?.done == null || sample?.total == null) return null;
  const done = Number(sample.done), total = Number(sample.total);
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0 || done < 0) return null;
  return Math.min(1, done / total);
}

/**
 * One bar. It moves only when show() is called with a larger measured value of
 * the same phase; CSS eases it to that value and never beyond. No timers here.
 * @param {HTMLElement | null | undefined} track
 */
export function measuredBar(track) {
  let phase = null;
  let value = null;
  return {
    get value() { return value; },
    show(nextPhase, sample = null) {
      if (nextPhase !== phase) {
        phase = nextPhase;
        value = null;
        // A new element starts at zero instead of easing back from the old phase.
        const old = track?.firstElementChild;
        if (old) old.replaceWith(old.cloneNode(false));
      }
      const measured = measuredFraction(sample);
      if (measured != null) value = Math.max(value ?? 0, measured);
      if (!track) return value;
      if (track.dataset) track.dataset.measured = String(value != null);
      const fill = /** @type {HTMLElement | null} */ (track.firstElementChild);
      if (fill?.style) fill.style.transform = value == null ? '' : `scaleX(${value})`;
      if (value == null) track.removeAttribute?.('aria-valuenow');
      else track.setAttribute?.('aria-valuenow', String(Math.floor(value * 100)));
      return value;
    },
  };
}

/* ── Toast ──────────────────────────────────────────────────── */

let toastEl = null, leavingToast = null, toastTimer = 0;

/** Fade the message out where the browser can animate; it is gone either way. */
function leave(node) {
  node.classList?.add?.('is-leaving');
  const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const fade = !still && node.isConnected !== false ? node.animate?.({ opacity: [1, 0] }, { duration: 160, easing: 'ease-out' }) : null;
  if (fade) fade.onfinish = fade.oncancel = () => node.remove();
  else node.remove();
}

/** One message at a time. A new one replaces the words of the one on screen. */
export function toast(text, { action = null, duration = null } = {}) {
  if (toastEl && toastEl.isConnected === false) toastEl = null;
  // REG-ONE-TOAST (tests/ui/project-settings-import.browser.mjs): "notice 19" was
  // still fading when 「初期化できませんでした」 came, and both were read out.
  leavingToast?.remove?.();
  leavingToast = null;
  if (!toastEl) {
    toastEl = el('div', 'toast');
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    overlays().append(toastEl);
  }
  toastEl.textContent = text;
  if (action) toastEl.classList?.add?.('has-action');
  else toastEl.classList?.remove?.('has-action');
  /* 「元に戻す」のような 1 つだけの操作。押したら消える。 */
  if (action && typeof action.onClick === 'function') {
    const b = button(action.label, 'toast-action', () => {
      if (toastEl) { toastEl.remove(); toastEl = null; }
      clearTimeout(toastTimer);
      action.onClick();
    });
    toastEl.append(b);
  }
  clearTimeout(toastTimer);
  // Time to read it: 1.9 s covers a few words, a full sentence needs longer.
  const reading = Math.min(5000, Math.max(1900, 900 + String(text ?? '').length * 70));
  toastTimer = setTimeout(() => { if (toastEl) { leave(toastEl); leavingToast = toastEl; toastEl = null; } }, duration ?? (action ? 5000 : reading));
}

/** Appearance changes may still be useful in the current tab when browser storage is full. */
export function reportAppearanceSave(saved) {
  if (saved === false) toast(pickUi(
    'この設定は現在のタブにのみ適用しました。ブラウザに保存できていません。',
    'Applied in this tab only. This setting could not be saved for your next visit.',
  ), {duration: 5500});
}

/** Keep technical exceptions in the console and return copy suitable for UI. */
export function userError(err, fallback) {
  console.error('[hex] operation failed', err);
  const message = String(err && err.message ? err.message : err || '');
  if (/out of memory|allocation/i.test(message)) {
    return pickUi('メモリが足りません。大きな一覧を閉じて、もう一度お試しください。',
      'Not enough memory. Close large views and try again.');
  }
  if (/network|failed to fetch|offline/i.test(message)) {
    return pickUi('通信できませんでした。接続を確認して、もう一度お試しください。',
      'Could not connect. Check the network and try again.');
  }
  if (/permission|notallowed/i.test(message)) {
    return pickUi('この操作はブラウザに許可されませんでした。ブラウザのサイト設定・権限を確認して再試行してください。',
      'The browser did not allow this operation. Check its permissions.');
  }
  return fallback || pickUi('この結果を表示できませんでした。別の表示から確認できます。',
    'This result could not be shown. You can use another view.');
}

/* ── Clipboard ──────────────────────────────────────────────── */

async function modernCopy(text) {
  if (!navigator.clipboard || !navigator.clipboard.writeText || !window.isSecureContext) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function copyText(text, label) {
  const s = String(text);
  const ok = await modernCopy(s) || legacyCopy(s);
  toast(ok ? t('toast.copied', { what: label || '' }) : t('err.copyFailed'));
  return ok;
}

function legacyCopy(text) {
  let ta = null;
  const active = document.activeElement;
  const selection = window.getSelection ? window.getSelection() : null;
  const ranges = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) ranges.push(selection.getRangeAt(i).cloneRange());
  }
  const scrollX = window.scrollX || 0;
  const scrollY = window.scrollY || 0;

  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('aria-hidden', 'true');
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('spellcheck', 'false');
    // iOS Safari is less reliable when the selection lives in a readonly or
    // display:none/fully transparent control. Keep a 1px editable control in
    // the rendered tree, far outside the viewport, for the duration of copy.
    Object.assign(ta.style, {
      position: 'fixed',
      left: '-9999px',
      top: '0',
      width: '1px',
      height: '1px',
      padding: '0',
      border: '0',
      opacity: '0.01',
      fontSize: '16px',
      pointerEvents: 'none',
    });
    document.body.appendChild(ta);
    try { ta.focus({ preventScroll: true }); } catch { ta.focus(); }
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    return !!document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (ta) ta.remove();
    if (selection) {
      try {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      } catch { recordFallback('ui:catch_L766'); }
    }
    if (active && active !== document.body && typeof /** @type {{ focus?: unknown }} */ (active).focus === 'function') {
      try { active.focus({ preventScroll: true }); } catch { recordFallback('ui:catch_L769'); }
    }
    if (typeof window.scrollTo === 'function') {
      try { window.scrollTo(scrollX, scrollY); } catch { recordFallback('ui:catch_L772'); }
    }
  }
}

/**
 * Copy text that is still being assembled.
 *
 * Gathering a range means awaiting the worker, and by the time it answers the
 * tap that started the copy no longer counts as a user gesture — Safari would
 * reject a plain writeText(). Handing ClipboardItem the *promise* keeps the
 * gesture alive, so the write is authorised up front and settles when the text
 * is ready. Engines without that path fall back to waiting and writing.
 */
export async function copyTextLazy(textPromise, label) {
  const settled = Promise.resolve(textPromise);
  settled.catch(() => {});          // the handler below reports it
  if (navigator.clipboard && navigator.clipboard.write &&
      window.isSecureContext && typeof window.ClipboardItem === 'function') {
    try {
      const blob = settled.then((text) => new Blob([String(text)], { type: 'text/plain' }));
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      toast(t('toast.copied', { what: label || '' }));
      return true;
    } catch {
      /* Older WebKit builds reject a promised ClipboardItem; fall through. */
    }
  }
  let text;
  try {
    text = await settled;
  } catch (err) {
    toast(userError(err, t('err.copyFailed')));
    return false;
  }
  return copyText(text, label);
}
