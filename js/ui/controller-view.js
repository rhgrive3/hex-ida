// @ts-check
// Shared by the V6 contextual popovers, interop modal and slice drawer.
export function createControllerEvents(getState) {
  const listeners = new Set();

  function emit() {
    const snap = getState();
    for (const fn of listeners) fn(snap);
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { emit, subscribe };
}

export function createControllerView(controller, options, rendererName, cleanup) {
  const doc = options.document ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error(`${rendererName} requires a document with createElement`);
  }

  const ac = new AbortController();
  function el(tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  let element;
  let dialogFocus;
  let unsubscribe;
  let destroyed = false;
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cleanup?.();
    unsubscribe();
    ac.abort();
    if (dialogFocus) dialogFocus.close();
    else element.remove?.();
  }

  function mount(root, render, focus = null) {
    // UI-CLOSE-DURING-MOUNT (tests/v6-track10-ui-gate-e.test.mjs):
    // appendChild can synchronously close the view. Install teardown first
    // so onClose observes a detached view with no live subscriptions.
    element = root;
    dialogFocus = focus;
    const sync = () => render(controller.getState());
    sync();
    unsubscribe = controller.subscribe(render);
    const { container } = options;
    if (typeof container?.appendChild === 'function' && !root.isConnected && root.parentNode !== container) {
      try {
        container.appendChild(root);
      } catch (error) {
        destroy();
        throw error;
      }
    }
    if (!destroyed) dialogFocus?.open();
    return { element, destroy, sync };
  }

  return { doc, el, signal: ac.signal, mount, destroy };
}

// Dialogs close on a controller transition or a local Escape. The drawer
// owns document-level keyboard handling and focus restoration separately.
export function createDialogView(controller, options, rendererName, cancelPending) {
  const { doc, el, signal, mount, destroy } = createControllerView(controller, options, rendererName, cancelPending);

  let closedNotified = false;
  function notifyClosed() {
    if (closedNotified) return;
    closedNotified = true;
    destroy();
    if (typeof options.onClose === 'function') options.onClose();
  }

  function close() {
    // Cancel drafts before synchronous close subscribers can flush them.
    cancelPending?.();
    controller.close();
    notifyClosed();
  }

  function mountDialog(root, closeBtn, render, focus = null) {
    closeBtn.addEventListener('click', close, { signal });
    root.addEventListener('keydown', (ev) => {
      if (ev?.isComposing || ev?.keyCode === 229) return;
      if (ev?.key === 'Escape' && !ev.defaultPrevented) {
        ev.preventDefault?.();
        close();
      }
    }, { signal });

    let wasOpen = Boolean(controller.getState().open);
    return mount(root, (snap) => {
      render(snap);
      const closed = wasOpen && !snap.open;
      const opened = !wasOpen && snap.open;
      wasOpen = Boolean(snap.open);
      if (closed) notifyClosed();
      else if (opened) focus?.open();
    }, focus);
  }

  return { doc, el, signal, mountDialog, close };
}
