// @ts-check
// Keep the keyboard inside a modal without mistaking fixed controls for hidden
// ones (fixed controls can have no offsetParent).
const tabStops = 'a[href], summary, button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex="0"]';
export function visibleDialogTabStops(root, selector = tabStops) {
  return [...(root.querySelectorAll?.(selector) ?? [])].filter(node => {
    if (node.tabIndex < 0 || node.closest?.('[hidden], [inert]')) return false;
    const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
    if (style?.visibility === 'hidden' || style?.visibility === 'collapse') return false;
    return typeof node.getClientRects === 'function' ? node.getClientRects().length > 0 : node.offsetParent !== null;
  });
}

export function trapDialogFocus(root, doc, event) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;
  const items = visibleDialogTabStops(root);
  const first = items[0], last = items[items.length - 1];
  const active = doc.activeElement;
  let next = null;
  if (!first) next = root;
  else if (active === root || !root.contains(active)) next = event.shiftKey ? last : first;
  else if (event.shiftKey && active === first) next = last;
  else if (!event.shiftKey && active === last) next = first;
  if (next) { event.preventDefault(); next.focus(); }
}

/** @param {{ signal?: AbortSignal, managedFocus?: boolean, restoreFocus?: boolean }} [opts] */
export function bindPopoverDialogFocus(root, doc, opts = {}) {
  const { signal, managedFocus = false, restoreFocus = true } = opts;
  let previous = doc.activeElement;
  let hadFocus = false;
  const isOpen = () => root.isConnected && root.getAttribute('data-open') === 'true';
  const focus = () => {
    if (isOpen()) (visibleDialogTabStops(root)[0] || root).focus?.({ preventScroll: true });
  };
  root.setAttribute('aria-modal', 'true');
  root.tabIndex = -1;
  root.addEventListener('keydown', event => {
    if (isOpen()) trapDialogFocus(root, doc, event);
  }, { signal });
  doc.addEventListener?.('focusin', (event) => {
    if (!isOpen()) return;
    if (root.contains?.(event.target)) hadFocus = true;
    else focus();
  }, { signal });
  return {
    open() {
      if (!managedFocus && isOpen()) {
        if (!root.contains?.(doc.activeElement)) previous = doc.activeElement;
        focus();
      }
    },
    close() {
      // The workbench mounting path already guards callers' explicit focus
      // changes and restores focus once. This owns only direct render mounts.
      const active = doc.activeElement;
      // Making the dialog hidden can cause the browser to blur its focused
      // control before the controller's synchronous close callback runs.
      const wasInside = root.contains?.(active) || (hadFocus && active === doc.body);
      root.remove?.();
      if (!managedFocus && restoreFocus && wasInside && previous?.isConnected !== false) {
        previous?.focus?.({ preventScroll: true });
      }
    },
  };
}
