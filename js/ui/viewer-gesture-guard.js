const DEFAULT_MOVE_TOLERANCE = 10;

export function installViewerDragReturnGuard(viewer, { moveTolerance = DEFAULT_MOVE_TOLERANCE } = {}) {
  const viewport = viewer?.vp;
  if (!viewer || !viewport || typeof viewport.addEventListener !== 'function') return false;
  if (viewer.__dragReturnGuardInstalled) return true;
  const tolerance = Number(moveTolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new TypeError('viewer-gesture-move-tolerance-invalid');
  let gesture = null;

  // REG-IPAD-PAN (tests/ui/ipad-comfort.test.mjs): momentum can move a
  // recycled row under a stationary finger. Cancel its long press immediately.
  const cancelTap = () => {
    if (!gesture || gesture.moved) return;
    gesture.moved = true;
    viewer._resetPointerGesture?.({ suppressClick: true });
  };
  const pointerdown = (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.isPrimary === false) { cancelTap(); return; }
    const row = event.target?.closest?.('.row');
    if (!row || row._row == null || row._row < 0) { gesture = null; return; }
    gesture = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, top: viewport.scrollTop, moved: false };
  };
  const exceedsTolerance = (event, start) => (
    viewport.scrollTop !== start.top || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= tolerance
  );
  const pointermove = (event) => {
    if (!gesture || event.pointerId !== gesture.pointerId || gesture.moved) return;
    if (exceedsTolerance(event, gesture)) cancelTap();
  };
  const pointerup = (event) => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const active = gesture;
    const moved = active.moved || exceedsTolerance(event, active);
    gesture = null;
    if (moved) {
      viewer._resetPointerGesture?.({ suppressClick: true });
      event.stopImmediatePropagation();
    }
  };
  const pointercancel = (event) => {
    if (!gesture || event?.pointerId == null || event.pointerId === gesture.pointerId) gesture = null;
  };

  const outsideTarget = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
    ? window
    : (typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null);
  const outsideEnd = (event) => {
    if (!gesture || (event?.pointerId != null && event.pointerId !== gesture.pointerId)) return;
    const moved = gesture.moved;
    gesture = null;
    viewer._resetPointerGesture?.({ suppressClick: moved });
  };

  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const opts = ac ? { capture: true, passive: true, signal: ac.signal } : { capture: true, passive: true };
  const outsideOpts = ac ? { passive: true, signal: ac.signal } : { passive: true };
  const onScroll = () => { if (gesture && gesture.top !== viewport.scrollTop) cancelTap(); };
  viewport.addEventListener('scroll', onScroll, opts);
  viewport.addEventListener('pointerdown', pointerdown, opts);
  viewport.addEventListener('pointermove', pointermove, opts);
  viewport.addEventListener('pointerup', pointerup, opts);
  viewport.addEventListener('pointercancel', pointercancel, opts);
  if (outsideTarget) {
    outsideTarget.addEventListener('pointerup', outsideEnd, outsideOpts);
    outsideTarget.addEventListener('pointercancel', outsideEnd, outsideOpts);
  }
  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    gesture = null;
    ac?.abort();
    viewport.removeEventListener?.('scroll', onScroll, true);
    viewport.removeEventListener?.('pointerdown', pointerdown, true);
    viewport.removeEventListener?.('pointermove', pointermove, true);
    viewport.removeEventListener?.('pointerup', pointerup, true);
    viewport.removeEventListener?.('pointercancel', pointercancel, true);
    outsideTarget?.removeEventListener?.('pointerup', outsideEnd);
    outsideTarget?.removeEventListener?.('pointercancel', outsideEnd);
    delete viewer.__dragReturnGuardInstalled;
    delete viewer.__disposeDragReturnGuard;
  };
  Object.defineProperty(viewer, '__dragReturnGuardInstalled', { value: true, configurable: true });
  Object.defineProperty(viewer, '__disposeDragReturnGuard', { value: cleanup, configurable: true });
  return true;
}
