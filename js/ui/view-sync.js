/*
 * One selected instruction address per open function, shared by the
 * assembly, pseudocode and flow views.
 */
const state = new WeakMap();

function toBig(value) {
  // #9993: negative and non-address strings must not select graph instructions.
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

export function setSyncAddress(app, functionAddr, addr) {
  const fn = toBig(functionAddr);
  const at = toBig(addr);
  if (!app || fn == null || at == null || at < 0n) return;
  state.set(app, {
    gen: app.backend?.gen,
    slice: app.store?.get?.('sliceIndex'),
    fn,
    addr: at,
  });
}

export function syncAddressFor(app, functionAddr) {
  const fn = toBig(functionAddr);
  const entry = app ? state.get(app) : null;
  if (!entry || fn == null || entry.fn !== fn) return null;
  if (entry.gen !== app.backend?.gen || entry.slice !== app.store?.get?.('sliceIndex')) return null;
  return entry.addr;
}

/** Index of the node whose block contains `addr` (largest start <= addr), or -1. */
export function nodeIndexForAddress(nodes, addr) {
  const at = toBig(addr);
  if (at == null || !Array.isArray(nodes)) return -1;
  let best = -1;
  let bestStart = null;
  nodes.forEach((node, index) => {
    const start = toBig(node?.addr);
    if (start == null || start > at) return;
    const end = toBig(node?.end);
    if (end != null && at >= end) return;
    if (bestStart == null || start > bestStart) { best = index; bestStart = start; }
  });
  return best;
}

/** Mark the graph node that holds `addr` and bring it into view. */
export function highlightGraphNode(graphRoot, nodes, addr) {
  if (!graphRoot?.querySelectorAll) return null;
  for (const g of graphRoot.querySelectorAll('.g-node.g-sync')) {
    g.classList.remove('g-sync');
    g.removeAttribute?.('aria-current');
  }
  const index = nodeIndexForAddress(nodes, addr);
  if (index < 0) return null;
  const id = String(nodes[index].id);
  const target = [...graphRoot.querySelectorAll('.g-node')].find((g) => g.getAttribute('data-node-id') === id) || null;
  if (target) {
    target.classList.add('g-sync');
    target.setAttribute('aria-current', 'true');
    try { target.scrollIntoView?.({ block: 'center', inline: 'center' }); } catch { /* optional */ }
  }
  return target;
}

/**
 * Scroll one pane to `top`. A short way glides, so that the reader sees where
 * the line went; a long way, or reduced motion, is shown at once.
 */
export function glideTo(scroller, top) {
  const to = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
  const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (still || typeof scroller.scrollTo !== 'function' || Math.abs(to - scroller.scrollTop) > scroller.clientHeight * 1.5) scroller.scrollTop = to;
  else scroller.scrollTo({ top: to, behavior: 'smooth' });
}
