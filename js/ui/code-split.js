// @ts-check
/*
 * The pseudo-C, the assembly beside it, the divider between them and the one
 * line below both that answers a press. css/screens/function.css lays it out:
 * the panes take what is left of the window, so nothing is measured here
 * except the width the reader drags.
 */
import { h } from './primitives.js';
import { recordFallback } from '../core/wasm-telemetry.js';

const NARROWEST = 240;
/** Kept for the code when the divider is dragged; css/screens/function.css has the same figure. */
const CODE_KEEPS = 380;
const STEP = 16;
const SLIDE_MS = 220;

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * @param {{
 *   content: HTMLElement,
 *   text: (ja: string, en: string) => string,
 *   width?: number | null,
 *   onWidth?: (px: number | null) => void,
 * }} options
 */
export function createCodeSplit({ content, text, width = null, onWidth }) {
  const bar = h('footer', 'ui-code-status');
  const divider = h('div', 'ui-pane-divider');
  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-label', text('疑似Cとアセンブリの境目', 'Divider between pseudo-C and assembly'));
  divider.title = text('ドラッグで幅を変更（ダブルクリックで元に戻す）', 'Drag to resize (double-click to reset)');
  divider.tabIndex = 0;

  /** @type {HTMLElement | null} */
  let pane = null;
  /** @type {(() => void) | null} */
  let finishClosing = null;
  /** @type {(() => void) | null} */
  let finishDrag = null;
  let chosen = Number.isFinite(width) ? width : null;

  const widest = () => Math.max(NARROWEST, content.clientWidth - CODE_KEEPS);
  const current = () => Math.round(pane?.getBoundingClientRect().width || chosen || 0);
  const describe = () => {
    divider.setAttribute('aria-valuemin', String(NARROWEST));
    divider.setAttribute('aria-valuemax', String(widest()));
    divider.setAttribute('aria-valuenow', String(current()));
  };
  const setWidth = (px) => {
    chosen = px == null ? null : Math.round(Math.max(NARROWEST, Math.min(px, widest())));
    if (chosen == null) content.style.removeProperty('--asm-width');
    else content.style.setProperty('--asm-width', `${chosen}px`);
    describe();
  };
  if (chosen != null) content.style.setProperty('--asm-width', `${chosen}px`);

  divider.addEventListener('focus', describe);
  divider.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !pane || finishDrag) return;
    // REG-UI-SPLIT-CAPTURE: synthetic/inactive pointers cannot acquire capture;
    // a hidden pane has no starting width. Neither should start a drag.
    const width = pane.getBoundingClientRect().width;
    if (!Number.isFinite(width) || width <= 0) return;
    const pointerId = event.pointerId;
    try { divider.setPointerCapture(pointerId); }
    catch {
      // #10283: an inactive pointer must leave the panes idle and report
      // the failed capture (tests/ui/design-refresh.test.mjs).
      recordFallback('ui:code-split:set-pointer-capture-failed', { isWasmTrap: false });
      return;
    }
    event.preventDefault();
    // The divider itself does not move under the finger, only the pane's edge.
    const start = { x: event.clientX, width: Math.round(width) };
    content.classList.add('is-resizing');
    let moved = false;
    const onMove = (move) => {
      if (move.pointerId !== pointerId) return;
      const by = start.x - move.clientX;
      if (!moved && Math.abs(by) < 3) return;
      moved = true;
      setWidth(start.width + by);
    };
    const endTypes = ['pointerup', 'pointercancel', 'lostpointercapture'];
    const finish = () => {
      if (finishDrag !== finish) return;
      finishDrag = null;
      divider.removeEventListener('pointermove', onMove);
      for (const type of endTypes) divider.removeEventListener(type, onEnd);
      content.classList.remove('is-resizing');
      try {
        if (divider.hasPointerCapture(pointerId)) divider.releasePointerCapture(pointerId);
      } catch { recordFallback('ui:code-split:release-pointer-capture-failed', { isWasmTrap: false }); }
      if (moved) onWidth?.(chosen);
    };
    const onEnd = (end) => { if (end.pointerId === pointerId) finish(); };
    finishDrag = finish;
    divider.addEventListener('pointermove', onMove);
    for (const type of endTypes) divider.addEventListener(type, onEnd);
  });
  divider.addEventListener('dblclick', () => { setWidth(null); onWidth?.(null); });
  divider.addEventListener('keydown', (event) => {
    const to = { ArrowLeft: current() + STEP, ArrowRight: current() - STEP, Home: widest(), End: NARROWEST }[event.key];
    if (to == null) return;
    event.preventDefault();
    setWidth(to);
    onWidth?.(chosen);
  });

  return {
    bar,
    divider,
    /** Put the pane in at once; a pane on its way out leaves first. */
    open(next, { animate = false } = {}) {
      finishDrag?.();
      finishClosing?.();
      pane = next;
      if (animate && content.isConnected && !reducedMotion()) {
        content.dataset.asm = 'closed';
        content.append(divider, next);
        content.getBoundingClientRect(); // the closed state is what the slide starts from
      } else content.append(divider, next);
      content.dataset.asm = 'open';
    },
    /** Slide the pane out; `done` takes it out of the document. */
    close(done) {
      finishDrag?.();
      const leaving = pane;
      pane = null;
      finishClosing?.();
      const finish = () => {
        if (finishClosing !== finish) return;
        clearTimeout(timer);
        finishClosing = null;
        leaving?.remove();
        divider.remove();
        done();
      };
      finishClosing = finish;
      content.dataset.asm = 'closed';
      leaving?.setAttribute('inert', '');
      const timer = setTimeout(finish, reducedMotion() || !leaving?.offsetWidth ? 0 : SLIDE_MS + 20); // clock-ok: ends a UI slide
    },
    destroy() { finishDrag?.(); finishClosing?.(); },
  };
}

/**
 * The panes before the code is there, in the measures it will have, so that a
 * function that opens does not flash through an empty page. `state` is the
 * loadingState() with the real step and the seconds it has taken.
 */
export function codeFrame(state, { assembly = true } = {}) {
  const part = (cls) => { const node = h('div', cls); node.setAttribute('aria-hidden', 'true'); return node; };
  const code = h('div', 'ui-code-frame');
  code.append(part('ui-code-frame-bar'), state);
  return [code, ...(assembly ? [part('ui-code-frame-asm')] : []), part('ui-code-frame-status')];
}
