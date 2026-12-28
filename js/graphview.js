/* Canonical CFG presentation seam.
 * Rendering/pan-zoom/call-graph behavior stays byte-for-byte in graphview-base.js.
 * Only the CFG adapter is overridden when a presentation-only Semantic-v2 model
 * carries the canonical CFG. Edge truth comes from that CFG, never mnemonic
 * re-inference. */
import { cfgGraph as legacyCfgGraph } from './graphview-base.js';
import { pick } from './i18n.js';

export * from './graphview-base.js';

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
