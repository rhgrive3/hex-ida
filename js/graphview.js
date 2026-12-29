/* Canonical CFG presentation seam.
 * Pan and zoom stay in graphview-base.js. Large tablet graphs are paged
 * before layout. The CFG adapter uses the presentation-only Semantic-v2 model when it
 * carries the canonical CFG. Edge truth comes from that CFG, never mnemonic
 * re-inference. */
import { uiRoot } from './ui-root.js';
import { ipadMemoryProfile } from './core/budgets/runtime-profile.js';
import { cfgGraph as legacyCfgGraph, renderGraph as renderSvg } from './graphview-base.js';
import { pick } from './i18n.js';

export * from './graphview-base.js';

// Flow renders before its host is attached. Resolve the selection against
// the shell that owns this root, including embedded workbenches.
const flowSelections = new WeakMap();
let pagedGraphId = 0;
export function bindFlowSelection(root, select, signal) {
  flowSelections.set(root, select);
  signal.addEventListener('abort', () => {
    if (flowSelections.get(root) === select) flowSelections.delete(root);
  }, { once: true });
}

export function graphPageForNode(pages, selectedId) {
  if (selectedId == null) return 0;
  return Math.max(0, pages.findIndex(page => page.nodes.some(node => node.id === selectedId)));
}

// REG-IPAD-GRAPH (tests/ui/ipad-comfort.test.mjs): slicing just the nodes
// would silently lose a jump from block 64 to 65. Pack whole edges with both
// endpoints, repeating boundary nodes as needed. Include isolated nodes too.
export function graphPages(nodes, edges, { graphNodes, graphEdges }) {
  const remaining = new Set(nodes.map(node => node.id));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const pages = [];
  let ids = new Set();
  let links = [];
  const flush = () => {
    if (ids.size) pages.push({ nodes: Array.from(ids, id => byId.get(id)), edges: links });
    ids = new Set();
    links = [];
  };
  for (const edge of edges) {
    const { from, to } = edge;
    if (!byId.has(from) || !byId.has(to)) continue;
    const extra = Number(!ids.has(from)) + Number(to !== from && !ids.has(to));
    if (ids.size + extra > graphNodes || links.length >= graphEdges) flush();
    ids.add(from);
    ids.add(to);
    remaining.delete(from);
    remaining.delete(to);
    links.push(edge);
  }
  for (const id of remaining) {
    if (ids.size >= graphNodes) flush();
    ids.add(id);
  }
  flush();
  return pages;
}

export function renderGraph(nodes, edges, opts) {
  const profile = ipadMemoryProfile();
  if (!profile || (nodes.length <= profile.graphNodes && edges.length <= profile.graphEdges)) {
    return renderSvg(nodes, edges, opts);
  }
  const pages = graphPages(nodes, edges, profile);
  const host = document.createElement('div');
  host.className = 'graph-pages';
  const bar = document.createElement('div');
  bar.className = 'graph-page-controls';
  const label = document.createElement('span');
  label.setAttribute('aria-live', 'polite');
  const previous = document.createElement('button');
  const next = document.createElement('button');
  previous.type = next.type = 'button';
  previous.textContent = pick('前へ', 'Previous');
  next.textContent = pick('次へ', 'Next');
  bar.append(previous, label, next);
  host.append(bar);
  const selectedId = flowSelections.get(uiRoot())?.(opts?.viewKey, nodes);
  // #10239: the disposable SVG must reattach to its own viewport on
  // pageshow, even for callers without a persistent graph identity.
  const viewGroup = opts?.viewKey == null ? ['temporary', ++pagedGraphId] : ['graph', opts.viewKey];
  let index = graphPageForNode(pages, selectedId);
  let current = null;
  const release = () => {
    current?.dispose();
    current?.remove();
    current = null;
  };
  const show = page => {
    release();
    index = page;
    const part = pages[index];
    // Only the current page owns SVG or layout state. Page coordinates
    // must never overwrite the saved view of a complete graph.
    current = renderSvg(part.nodes, part.edges, { ...opts, viewKey: JSON.stringify(['flow-page', ...viewGroup, index]) });
    host.append(current);
    // REG-IPAD-FLOW: the SVG is disposable. Keep the block identity across
    // manual page turns and the pagehide/pageshow cycle.
    if (selectedId != null) {
      const target = [...current.querySelectorAll('.g-node')].find(node =>
        node.getAttribute('data-node-id') === String(selectedId));
      target?.classList.add('g-sync');
      target?.setAttribute('aria-current', 'true');
    }
    previous.disabled = index === 0;
    next.disabled = index + 1 === pages.length;
    label.textContent = pick('図の一部', 'Partial graph') + ' ' + (index + 1) + ' / ' + pages.length;
  };
  previous.onclick = () => show(index - 1);
  next.onclick = () => show(index + 1);
  if (!document.hidden && pages.length) show(index);
  return Object.assign(host, {
    releaseGraph: release,
    restoreGraph() { if (!current && pages.length) show(index); },
    dispose() {
      release();
      pages.length = 0;
      previous.onclick = next.onclick = null;
    },
  });
}

function bigint(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const big = BigInt(trimmed);
      return big >= 0n ? big : null;
    } catch { return null; }
  }
  return null;
}

function originAddress(origin) {
  if (!origin || typeof origin !== 'object') return null;
  const candidates = [
    origin.address,
    origin.virtualAddress,
    origin.vmAddress,
    origin.virtualRange?.start,
    origin.addressRange?.start,
    origin.addresses?.[0],
  ];
  for (const candidate of candidates) {
    const value = bigint(candidate);
    if (value != null) return value;
  }
  return null;
}

function instructionAddress(inst) {
  return bigint(inst?.address) ?? originAddress(inst?.origin) ?? originAddress(inst?.extra?.origin);
}

export function cfgInstructionText(inst, nameAt) {
  const mnemonic = String(inst?.mnemonic ?? '').trim();
  // REG-FLOW-CALL (tests/graph-routing.mjs and tests/ui/workbench-boundaries.browser.mjs):
  // bl #0x100000440 must follow the assembly symbol/rename. Resolve only
  // decoded direct calls, never infer an address from operand text.
  if (nameAt && /^bl$/i.test(mnemonic)) {
    const target = bigint(inst.callTarget);
    const name = target == null ? null : nameAt(target);
    if (name) return mnemonic + ' ' + name;
  }
  const operands = String(inst?.operands ?? '').trim();
  if (mnemonic) return `${mnemonic}${operands ? ` ${operands}` : ''}`;
  const op = String(inst?.op ?? inst?.kind ?? 'semantic').trim();
  const sub = String(inst?.sub ?? '').trim();
  return sub ? `${op}.${sub}` : op;
}

function edgeStyle(kind) {
  switch (kind) {
    case 'conditional-true': return { kind:'true', label:pick('成り立つ', 'true') };
    case 'conditional-false': return { kind:'false', label:pick('成り立たない', 'false') };
    case 'exception': return { kind:'jump', label:pick('例外', 'exception') };
    case 'indirect-candidate': return { kind:'jump', label:pick('間接候補', 'indirect') };
    case 'unknown': return { kind:'jump', label:pick('未確定', 'unknown') };
    case 'call': return { kind:'call', label:pick('呼び出し', 'call') };
    case 'tail-call': return { kind:'call', label:pick('末尾呼び出し', 'tail call') };
    default: return { kind:'jump', label:null };
  }
}

function canonicalCfgGraph(model, cfg, opts = {}) {
  const legacyBlocks = model?.blocks || [];
  const bySemanticId = new Map(legacyBlocks.map((block) => [String(block.semanticBlockId), block]));
  const byCfgId = new Map((cfg.blocks || []).map((block) => [String(block.id), block]));
  const blockIndex = new Map((cfg.blocks || []).map((block, index) => [String(block.id), index]));
  const provenBackEdges = new Set((model?.backEdges || []).map((edge) => `${edge.from}:${edge.to}`));

  const nodes = (cfg.blocks || []).map((block, index) => {
    const compat = bySemanticId.get(String(block.id)) ?? legacyBlocks[index] ?? null;
    const insts = compat?.insts || [];
    const addr = instructionAddress(insts[0])
      ?? originAddress(compat?.origin)
      ?? (String(block.id) === String(cfg.entryBlockId) ? bigint(model?.startAddress) : null);
    const lines = insts.slice(0, 24).map(inst => cfgInstructionText(inst, opts.nameAt)).filter(Boolean);
    if (!lines.length && Array.isArray(compat?.semanticNodeIds)) {
      lines.push(`${compat.semanticNodeIds.length} semantic node${compat.semanticNodeIds.length === 1 ? '' : 's'}`);
    }
    const isLoopHeader = compat?.isLoopHeader === true;
    const patched = opts.isPatched && (opts.isPatched(addr) || insts.some(i => opts.isPatched(instructionAddress(i))));
    return {
      id: String(block.id),
      title: (addr != null ? `0x${addr.toString(16).toUpperCase()}` : String(block.id))
        + (isLoopHeader ? pick('  ↺ ループの先頭', '  ↺ loop start') : '')
        + (patched ? pick(' · 書き換え済み', ' · Patched') : ''),
      lines,
      kind: isLoopHeader ? 'loop' : (String(block.id) === String(cfg.entryBlockId) ? 'entry' : ''),
      addr,
      onTap: opts.onNode && addr != null ? () => opts.onNode(compat ?? block, addr) : null,
    };
  });

  const edges = [];
  for (const source of cfg.blocks || []) {
    const sourceId = String(source.id);
    const sourceCompat = bySemanticId.get(sourceId) ?? legacyBlocks[blockIndex.get(sourceId)] ?? null;
    for (const successor of source.successors || []) {
      const targetId = String(successor.to);
      if (!byCfgId.has(targetId)) continue;
      const targetCompat = bySemanticId.get(targetId) ?? legacyBlocks[blockIndex.get(targetId)] ?? null;
      const style = edgeStyle(successor.kind);
      const back = sourceCompat?.endRow != null && targetCompat?.startRow != null
        && provenBackEdges.has(`${sourceCompat.endRow}:${targetCompat.startRow}`);
      edges.push({
        from:sourceId,
        to:targetId,
        kind:back ? 'back' : style.kind,
        label:back ? null : style.label,
      });
    }
  }
  return { nodes, edges };
}

export function cfgGraph(model, opts) {
  const cfg = model?.__canonicalCfg ?? null;
  if (!cfg || !Array.isArray(cfg.blocks)) {
    if (!opts?.nameAt || opts.text) return legacyCfgGraph(model, opts);
    return legacyCfgGraph(model, { ...opts, text: inst => cfgInstructionText(inst, opts.nameAt) });
  }
  return canonicalCfgGraph(model, cfg, opts || {});
}
