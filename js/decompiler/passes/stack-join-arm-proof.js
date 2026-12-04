const DEFAULT_TRAVERSAL_CAP = 256;

function isBlockIndex(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Return the merge-predecessor index uniquely selected by one controller arm.
 *
 * This is proof code: inability to complete the bounded traversal, malformed
 * CFG identities, or multiple reachable merge predecessors all fail closed.
 */
export function uniqueReachableMergePredecessorIndex(
  ir,
  controllerIndex,
  successor,
  mergeBlock,
  predecessors,
  cap = DEFAULT_TRAVERSAL_CAP,
) {
  if (!Array.isArray(ir?.blocks)) return -1;
  if (![controllerIndex, successor, mergeBlock].every(isBlockIndex)) return -1;
  if (!Array.isArray(predecessors) || predecessors.length === 0) return -1;
  if (!Number.isSafeInteger(cap) || cap <= 0 || cap > DEFAULT_TRAVERSAL_CAP) return -1;

  const merge = ir.blocks[mergeBlock];
  if (!merge || merge.index !== mergeBlock) return -1;

  const predecessorIndex = new Map();
  for (let index = 0; index < predecessors.length; index++) {
    const predecessor = predecessors[index];
    if (!isBlockIndex(predecessor) || predecessorIndex.has(predecessor)) return -1;
    const block = ir.blocks[predecessor];
    if (!block || block.index !== predecessor || !Array.isArray(block.succ)
        || !block.succ.includes(mergeBlock)) return -1;
    predecessorIndex.set(predecessor, index);
  }

  if (controllerIndex === mergeBlock) return -1;
  const controller = ir.blocks[controllerIndex];
  if (!controller || controller.index !== controllerIndex || !Array.isArray(controller.succ)
      || controller.succ.length !== 2 || controller.succ[0] === controller.succ[1]
      || controller.succ.some((next) => !isBlockIndex(next))
      || !controller.succ.includes(successor)) return -1;

  // A direct controller -> merge edge contributes the controller block's
  // incoming value. Do not traverse the sibling arm from the controller here.
  if (successor === mergeBlock) return predecessorIndex.get(controllerIndex) ?? -1;

  const queue = [successor];
  const queued = new Set([successor]);
  const seen = new Set();
  let visited = 0;
  let match = -1;

  while (queue.length) {
    const current = queue.shift();
    queued.delete(current);
    if (seen.has(current)) continue;

    // The next unique CFG node would exceed the proof budget. A pending node
    // means the absence of a second predecessor has not been proven.
    if (visited >= cap) return -1;
    visited++;
    seen.add(current);

    // Missing or identity-incoherent CFG structure is unknown, not a dead end.
    const block = ir.blocks[current];
    if (!block || block.index !== current || !Array.isArray(block.succ)) return -1;

    const index = predecessorIndex.get(current);
    const reachesMerge = block.succ.includes(mergeBlock);
    // Every edge into the merge must be represented in the merge predecessor
    // list. Otherwise the incoming-value identity is incomplete/unknown.
    if (reachesMerge && index == null) return -1;
    if (index != null) {
      if (match >= 0 && match !== index) return -1;
      match = index;
    }

    for (const next of block.succ) {
      if (!isBlockIndex(next)) return -1;
      // Never cross the merge. We are proving which incoming edge this arm can
      // reach before the join itself.
      if (next === mergeBlock || seen.has(next) || queued.has(next)) continue;
      queued.add(next);
      queue.push(next);
    }
  }

  return match;
}

export function createPassIndex(ir) {
  const blocks = ir?.blocks || [];
  const blockByIndex = new Map();
  let sortedDisjointRows = true;
  let prevEndRow = -Infinity;
  let hasAnyBlockInsts = false;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block) { sortedDisjointRows = false; continue; }
    if (block.index != null) blockByIndex.set(block.index, block);
    if (!hasAnyBlockInsts && Array.isArray(block.insts) && block.insts.length > 0) hasAnyBlockInsts = true;
    if (sortedDisjointRows) {
      if (typeof block.startRow === 'number' && typeof block.endRow === 'number'
          && block.startRow <= block.endRow && block.startRow > prevEndRow) {
        prevEndRow = block.endRow;
      } else {
        sortedDisjointRows = false;
      }
    }
  }
  const blockInstsDesc = new Map();
  if (hasAnyBlockInsts) {
    for (const block of blocks) {
      if (!block || block.index == null) continue;
      const insts = block.insts;
      if (!insts || !insts.length) { blockInstsDesc.set(block.index, []); continue; }
      blockInstsDesc.set(block.index, [...insts].sort((a, b) => (b.row ?? -1) - (a.row ?? -1) || (b.id ?? -1) - (a.id ?? -1)));
    }
  } else {
    for (const inst of ir?.instructions || []) {
      if (inst?.block == null) continue;
      let list = blockInstsDesc.get(inst.block);
      if (!list) { list = []; blockInstsDesc.set(inst.block, list); }
      list.push(inst);
    }
    for (const list of blockInstsDesc.values()) {
      list.sort((a, b) => (b.row ?? -1) - (a.row ?? -1) || (b.id ?? -1) - (a.id ?? -1));
    }
  }
  const domDepthCache = new Map();
  return { blocks, blockByIndex, sortedDisjointRows, blockInstsDesc, domDepthCache };
}

export function blockForRow(ir, row, passIndex = null) {
  const blocks = passIndex?.blocks || ir?.blocks;
  if (!blocks || !blocks.length) return null;
  if (passIndex?.sortedDisjointRows && typeof row === 'number') {
    let lo = 0, hi = blocks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const b = blocks[mid];
      if (row < b.startRow) hi = mid - 1;
      else if (row > b.endRow) lo = mid + 1;
      else return b.index ?? null;
    }
    return null;
  }
  return blocks.find((b) => row >= b.startRow && row <= b.endRow)?.index ?? null;
}

export function targetBlock(ir, term, opts, passIndex = null) {
  const address = term?.extra?.target;
  if (address == null) return null;
  const row = opts?.rowOfAddress?.(address);
  if (row == null) return null;
  return blockForRow(ir, row, passIndex);
}

export function dominates(ir, candidate, node) {
  if (candidate == null || node == null) return false;
  const view = ir.dominators?.[node];
  if (view?.has) return view.has(candidate);
  let cur = node, guard = (ir.blocks?.length || 0) + 2;
  while (cur != null && cur >= 0 && guard-- > 0) {
    if (cur === candidate) return true;
    cur = ir.idom?.[cur] ?? ir.blocks?.[cur]?.idom ?? -1;
  }
  return false;
}

export function domDepth(ir, block, passIndex = null) {
  if (passIndex?.domDepthCache.has(block)) return passIndex.domDepthCache.get(block);
  let depth = 0, cur = block, guard = (ir.blocks?.length || 0) + 2;
  while (cur != null && cur >= 0 && guard-- > 0) { depth++; cur = ir.idom?.[cur] ?? ir.blocks?.[cur]?.idom ?? -1; }
  if (passIndex) passIndex.domDepthCache.set(block, depth);
  return depth;
}

export function replayEngineRecords(engine, records, truncated) {
  if (!engine || !records) return;
  for (let i = 0; i < records.length; i++) {
    if (engine.records.length < engine.maximum) engine.records.push(records[i]);
    else engine.truncated = true;
  }
  if (truncated) engine.truncated = true;
}

export function instructionsBefore(ir, blockIndex, beforeRow, passIndex = null) {
  if (passIndex?.blockInstsDesc) {
    const list = passIndex.blockInstsDesc.get(blockIndex) || [];
    if (beforeRow == null) return list;
    const out = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i]?.row == null || list[i].row < beforeRow) out.push(list[i]);
    }
    return out;
  }
  return (ir.instructions || [])
    .filter((inst) => inst.block === blockIndex && (beforeRow == null || inst?.row == null || inst.row < beforeRow))
    .sort((a, b) => (b.row ?? -1) - (a.row ?? -1) || (b.id ?? -1) - (a.id ?? -1));
}

export function isStackLocationLike(locOrKey) {
  if (!locOrKey) return false;
  if (typeof locOrKey === 'string') {
    return locOrKey.startsWith('stack:') || /^\[[^,\]]+,\s*#?-?\d+\]:s\d+$/.test(locOrKey);
  }
  if (locOrKey.kind === 'stack') return true;
  if (locOrKey.kind != null) return false;
  return typeof locOrKey.key === 'string' && isStackLocationLike(locOrKey.key);
}

export function stackScopesCompatible(sa, sb) {
  return sa === sb;
}

export function parseStackByteRange(locOrKey, fallbackSize = null) {
  if (!locOrKey) return null;
  const isObj = typeof locOrKey === 'object';
  const key = isObj ? String(locOrKey.key || '') : String(locOrKey);
  if (isObj && locOrKey.kind != null && locOrKey.kind !== 'stack') return null;

  let base = null;
  let scope = null;
  let offset = null;
  let size = null;
  let named = null;

  if (key) {
    let m = /^stack:([^:]+):c(-?\d+):s(\d+)$/.exec(key);
    if (m) {
      base = m[1]; scope = 'c'; offset = BigInt(m[2]); size = Number(m[3]);
    } else if ((m = /^stack:([^:]+):e(\d+):(-?\d+):s(\d+)$/.exec(key))) {
      base = m[1]; scope = `e${m[2]}`; offset = BigInt(m[3]); size = Number(m[4]);
    } else if ((m = /^stack:([^:+-]+)([+-]\d+):s(\d+)$/.exec(key))) {
      base = m[1]; scope = isObj && locOrKey.frameEpoch != null ? `e${locOrKey.frameEpoch}` : null; offset = BigInt(m[2]); size = Number(m[3]);
    } else if ((m = /^stack:([^:]+):(-?\d+):s(\d+)$/.exec(key))) {
      base = m[1]; scope = isObj && locOrKey.frameEpoch != null ? `e${locOrKey.frameEpoch}` : null; offset = BigInt(m[2]); size = Number(m[3]);
    } else if ((m = /^stack:(-?\d+):s(\d+)$/.exec(key))) {
      base = isObj && locOrKey.baseReg != null ? String(locOrKey.baseReg) : '$frame';
      scope = isObj && locOrKey.frameEpoch != null ? `e${locOrKey.frameEpoch}` : null;
      offset = BigInt(m[1]);
      size = Number(m[2]);
    } else if ((m = /^stack:(-?\d+)$/.exec(key))) {
      base = isObj && locOrKey.baseReg != null ? String(locOrKey.baseReg) : '$frame';
      scope = isObj && locOrKey.frameEpoch != null ? `e${locOrKey.frameEpoch}` : null;
      offset = BigInt(m[1]);
    } else if ((m = /^stack:([^:]+):s(\d+)$/.exec(key))) {
      named = m[1];
      size = Number(m[2]);
    } else if ((m = /^\[([^,\]]+),\s*#?(-?\d+)\]:s(\d+)$/.exec(key))) {
      base = m[1].trim(); scope = isObj && locOrKey.frameEpoch != null ? `e${locOrKey.frameEpoch}` : null; offset = BigInt(m[2]); size = Number(m[3]);
    }
  }

  const resolvedSize = Number.isSafeInteger(size) && size > 0
    ? size
    : (isObj && Number.isSafeInteger(Number(locOrKey.size)) && Number(locOrKey.size) > 0
      ? Number(locOrKey.size)
      : (Number.isSafeInteger(Number(fallbackSize)) && Number(fallbackSize) > 0 ? Number(fallbackSize) : null));

  if (named != null) {
    if (resolvedSize == null) return null;
    const namedBase = isObj && locOrKey.baseReg != null ? String(locOrKey.baseReg) : '$frame';
    const namedScope = isObj && locOrKey.frameEpoch != null ? `e${locOrKey.frameEpoch}` : null;
    return { kind: 'named', base: namedBase, scope: namedScope, name: named, size: resolvedSize };
  }

  if (isObj && (base == null || offset == null)) {
    if (locOrKey.baseReg != null && locOrKey.disp != null) {
      try {
        base = String(locOrKey.baseReg);
        offset = BigInt(locOrKey.disp);
        if (scope == null && locOrKey.frameEpoch != null) scope = `e${locOrKey.frameEpoch}`;
      } catch {
        return null;
      }
    }
  }

  if (base == null || offset == null || resolvedSize == null) return null;
  return { kind: 'range', base, scope, offset, size: resolvedSize };
}

export function controllerForMerge(ir, mergeBlock, predecessors, opts, passIndex = null, hooks = {}) {
  const { terminal, branchArms, armIndex } = hooks;
  const blockByIndex = passIndex?.blockByIndex;
  const getBlock = (idx) => blockByIndex ? blockByIndex.get(idx) : ir.blocks?.find((b) => b.index === idx);
  const hasIdom = (ir.idom?.[mergeBlock] != null) || (getBlock(mergeBlock)?.idom != null);
  const domView = ir.dominators?.[mergeBlock];
  if (hasIdom) {
    let cur = ir.idom?.[mergeBlock] ?? getBlock(mergeBlock)?.idom ?? -1;
    let guard = (ir.blocks?.length || 0) + 2;
    const seen = new Set([mergeBlock]);
    while (cur != null && cur >= 0 && guard-- > 0 && !seen.has(cur)) {
      seen.add(cur);
      const block = getBlock(cur);
      if (block && (!domView?.has || domView.has(block.index))) {
        const term = terminal(block);
        if (term?.op === 'cbr' && (block.succ || []).length >= 2) {
          const arms = branchArms(ir, block, term, opts, passIndex);
          if (arms.exact) {
            const yesIndex = armIndex(ir, block, arms.yes, mergeBlock, predecessors);
            const noIndex = armIndex(ir, block, arms.no, mergeBlock, predecessors);
            if (yesIndex >= 0 && noIndex >= 0 && yesIndex !== noIndex) {
              return { term, yesIndex, noIndex, depth: domDepth(ir, block.index, passIndex) };
            }
          }
        }
      }
      cur = ir.idom?.[cur] ?? block?.idom ?? -1;
    }
    return null;
  }
  const candidates = [];
  const iterBlocks = (domView && typeof domView[Symbol.iterator] === 'function' && blockByIndex
    ? [...domView].map((idx) => blockByIndex.get(idx)).filter(Boolean)
    : (ir.blocks || [])).filter((block) => block && block.index !== mergeBlock);
  for (const block of iterBlocks) {
    if (!dominates(ir, block.index, mergeBlock)) continue;
    const term = terminal(block);
    if (term?.op !== 'cbr' || (block.succ || []).length < 2) continue;
    const arms = branchArms(ir, block, term, opts, passIndex);
    if (!arms.exact) continue;
    const yesIndex = armIndex(ir, block, arms.yes, mergeBlock, predecessors);
    const noIndex = armIndex(ir, block, arms.no, mergeBlock, predecessors);
    if (yesIndex < 0 || noIndex < 0 || yesIndex === noIndex) continue;
    candidates.push({ term, yesIndex, noIndex, depth: domDepth(ir, block.index, passIndex) });
  }
  candidates.sort((a, b) => b.depth - a.depth);
  if (!candidates.length) return null;
  if (candidates.length > 1 && candidates[0].depth === candidates[1].depth) return null;
  return candidates[0];
}
