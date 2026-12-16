// Intra-procedural backward & forward value slicing over SSA IR (§13.1 / §8.2).
// INV-005: ZERO imports from js/targets/architecture/, js/targets/abi/, or compat/*.

export const MAX_INTRA_SSA_NODES = 512;

export const SLICE_DIRECTION = Object.freeze({
  BACKWARD: 'backward',
  FORWARD: 'forward',
});

/**
 * Normalize SSA graph from either structured `{ definitions, uses, instructions }`
 * or simple `{ nodes: [{ id, op, dst, srcs, insnVa, blockId, role, fieldOff, accessWidth }] }`.
 */
function buildDefUseMaps(ssa) {
  const defByValue = new Map();
  const usesByValue = new Map();
  const nodeById = new Map();

  const rawNodes = Array.isArray(ssa?.nodes)
    ? ssa.nodes
    : Array.isArray(ssa?.instructions)
      ? ssa.instructions
      : [];

  for (let i = 0; i < rawNodes.length; i++) {
    const n = rawNodes[i];
    if (!n || typeof n !== 'object') continue;
    const id = n.id ?? `n${i}`;
    nodeById.set(id, n);
    if (n.dst !== undefined && n.dst !== null) {
      defByValue.set(String(n.dst), id);
    }
    const srcs = Array.isArray(n.srcs) ? n.srcs : Array.isArray(n.inputs) ? n.inputs : [];
    const seenSrcKeys = new Set();
    for (const s of srcs) {
      if (s === undefined || s === null) continue;
      const key = String(s);
      if (seenSrcKeys.has(key)) continue;
      seenSrcKeys.add(key);
      if (!usesByValue.has(key)) usesByValue.set(key, []);
      usesByValue.get(key).push(id);
    }
  }

  // Also index explicit phi nodes if provided separately
  if (Array.isArray(ssa?.phis)) {
    for (let i = 0; i < ssa.phis.length; i++) {
      const phi = ssa.phis[i];
      if (!phi || typeof phi !== 'object') continue;
      const id = phi.id ?? `phi${i}`;
      const srcs = Array.isArray(phi.incoming)
        ? phi.incoming.map((inc) => (inc && typeof inc === 'object' ? (inc.value ?? inc.valueId) : inc))
        : (phi.srcs || []);
      const norm = { ...phi, id, op: 'phi', srcs };
      nodeById.set(id, norm);
      if (phi.dst !== undefined && phi.dst !== null) {
        defByValue.set(String(phi.dst), id);
      }
      for (const s of srcs) {
        if (s === undefined || s === null) continue;
        const key = String(s);
        if (!usesByValue.has(key)) usesByValue.set(key, []);
        usesByValue.get(key).push(id);
      }
    }
  }

  // Support canonical `{ definitions, uses }` SSA contract schema
  if (Array.isArray(ssa?.definitions)) {
    const usesBySource = new Map();
    if (Array.isArray(ssa?.uses)) {
      for (let i = 0; i < ssa.uses.length; i++) {
        const u = ssa.uses[i];
        if (!u || u.valueId == null) continue;
        const srcEntity = u.sourceEntityId ?? u.useId ?? `use${i}`;
        if (!usesBySource.has(srcEntity)) usesBySource.set(srcEntity, []);
        usesBySource.get(srcEntity).push(String(u.valueId));
      }
    }
    const pushUse = (valKey, consumerId) => {
      let list = usesByValue.get(valKey);
      if (!list) { list = []; usesByValue.set(valKey, list); }
      if (!list.includes(consumerId)) list.push(consumerId);
    };
    const defSourceEntities = new Set();
    for (let i = 0; i < ssa.definitions.length; i++) {
      const def = ssa.definitions[i];
      if (!def) continue;
      const valId = def.valueId ?? def.dst ?? null;
      const id = def.definitionId ?? def.id ?? (valId != null ? String(valId) : `def${i}`);
      let srcs;
      if (def.kind === 'phi' && Array.isArray(def.incoming)) {
        srcs = def.incoming.map((inc) => (inc && typeof inc === 'object' ? (inc.valueId ?? inc.value) : inc)).filter((sv) => sv !== undefined && sv !== null).map(String);
      } else {
        if (def.sourceEntityId != null) defSourceEntities.add(def.sourceEntityId);
        if (def.sourceEntityId != null && usesBySource.has(def.sourceEntityId)) {
          srcs = usesBySource.get(def.sourceEntityId).slice();
        } else {
          srcs = [];
        }
      }
      const norm = { ...def, id, op: def.op ?? def.kind ?? 'definition', dst: valId, srcs, blockId: def.blockId ?? null };
      if (!nodeById.has(id)) nodeById.set(id, norm);
      if (valId !== undefined && valId !== null && !defByValue.has(String(valId))) defByValue.set(String(valId), id);
      for (const sv of srcs) pushUse(String(sv), id);
    }
    if (Array.isArray(ssa?.uses)) {
      for (let i = 0; i < ssa.uses.length; i++) {
        const u = ssa.uses[i];
        if (!u || u.valueId == null) continue;
        const srcEntity = u.sourceEntityId ?? u.useId ?? `use${i}`;
        if (defSourceEntities.has(srcEntity)) continue;
        const valKey = String(u.valueId);
        let consumer = nodeById.get(srcEntity);
        if (!consumer) {
          consumer = { id: srcEntity, op: 'use', dst: null, srcs: [valKey], blockId: u.blockId ?? null };
          nodeById.set(srcEntity, consumer);
        } else {
          const prevSrcs = Array.isArray(consumer.srcs) ? consumer.srcs : Array.isArray(consumer.inputs) ? consumer.inputs : [];
          if (!prevSrcs.includes(valKey)) {
            nodeById.set(srcEntity, { ...consumer, srcs: [...prevSrcs, valKey] });
          }
        }
        pushUse(valKey, srcEntity);
      }
    }
  }

  return { defByValue, usesByValue, nodeById };
}

/**
 * Compute an intra-procedural backward or forward SSA value slice with hard node budget.
 * @param {any} ssa SSA graph to slice.
 * @param {any} seedValue Seed value (or node) id.
 * @param {{blockNonEscapingStack?: boolean, direction?: string, maxNodes?: number}} [opts] Slice options.
 */
export function computeIntraSsaSlice(ssa, seedValue, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const direction = safeOpts.direction === SLICE_DIRECTION.FORWARD
    ? SLICE_DIRECTION.FORWARD
    : SLICE_DIRECTION.BACKWARD;
  // PR9993-B4-439 / B7-441 / B8-442: coerce like the historical
  // `Math.min(MAX, opts.maxNodes)` did, so a numeric-string budget such as
  // `maxNodes: '2'` stays a 2-node budget instead of silently widening to
  // MAX_INTRA_SSA_NODES; null/undefined/NaN/non-numeric keep the hard default.
  // Regression: tests/semantic-v2/pr9993-j2-value-slice-budget.test.mjs.
  const rawMaxNodes = safeOpts.maxNodes == null ? MAX_INTRA_SSA_NODES : Number(safeOpts.maxNodes);
  const maxNodes = Number.isFinite(rawMaxNodes)
    ? Math.max(1, Math.min(MAX_INTRA_SSA_NODES, Math.trunc(rawMaxNodes)))
    : MAX_INTRA_SSA_NODES;

  const { defByValue, usesByValue, nodeById } = buildDefUseMaps(ssa);
  const visitedValues = new Set();
  const visitedNodeIds = new Set();
  const sliceNodes = [];
  const edges = [];
  const seenForwardEdges = new Set();
  const boundaryInputs = new Set();
  const boundaryOutputs = new Set();
  let truncated = false;
  const maxPostTruncateSteps = Math.max(maxNodes * 4, 64);
  let postTruncateSteps = 0;

  const seedKey = String(seedValue);
  const queue = [seedKey];
  visitedValues.add(seedKey);

  while (queue.length > 0) {
    if (truncated && ++postTruncateSteps > maxPostTruncateSteps) break;
    const valKey = queue.shift();

    if (direction === SLICE_DIRECTION.BACKWARD) {
      const defNodeId = defByValue.get(valKey);
      if (defNodeId == null) {
        boundaryInputs.add(valKey);
        continue;
      }
      const node = nodeById.get(defNodeId);
      if (!node) continue;

      if (!visitedNodeIds.has(defNodeId)) {
        if (visitedNodeIds.size >= maxNodes) {
          truncated = true;
          continue;
        }
        visitedNodeIds.add(defNodeId);
        sliceNodes.push({
          id: defNodeId,
          op: node.op ?? 'unknown',
          dst: node.dst ?? null,
          srcs: node.srcs ?? node.inputs ?? [],
          insnVa: node.insnVa ?? null,
          blockId: node.blockId ?? null,
          role: node.role ?? 0,
          fieldOff: node.fieldOff ?? 0,
          accessWidth: node.accessWidth ?? 0,
        });
      }

      // Over-taint cutoff: non-address-taken stack slot or opaque barrier stops backward propagation
      if (node.nonAddressTakenStackSlot === true && safeOpts.blockNonEscapingStack !== false) {
        continue;
      }

      const srcs = Array.isArray(node.srcs) ? node.srcs : Array.isArray(node.inputs) ? node.inputs : [];
      for (const s of srcs) {
        if (s === undefined || s === null) continue;
        const srcKey = String(s);
        edges.push({
          from: srcKey,
          to: valKey,
          nodeId: defNodeId,
          insnVa: node.insnVa ?? null,
          role: node.role ?? 0,
          fieldOff: node.fieldOff ?? 0,
          accessWidth: node.accessWidth ?? 0,
        });
        if (!visitedValues.has(srcKey)) {
          visitedValues.add(srcKey);
          queue.push(srcKey);
        }
      }
    } else {
      // FORWARD slice
      const consumerIds = usesByValue.get(valKey) || [];
      if (consumerIds.length === 0) {
        boundaryOutputs.add(valKey);
        continue;
      }
      for (const cid of consumerIds) {
        if (truncated && ++postTruncateSteps > maxPostTruncateSteps) break;
        const node = nodeById.get(cid);
        if (!node) continue;

        if (!visitedNodeIds.has(cid)) {
          if (visitedNodeIds.size >= maxNodes) {
            truncated = true;
            continue;
          }
          visitedNodeIds.add(cid);
          sliceNodes.push({
            id: cid,
            op: node.op ?? 'unknown',
            dst: node.dst ?? null,
            srcs: node.srcs ?? node.inputs ?? [],
            insnVa: node.insnVa ?? null,
            blockId: node.blockId ?? null,
            role: node.role ?? 0,
            fieldOff: node.fieldOff ?? 0,
            accessWidth: node.accessWidth ?? 0,
          });
        }

        const dstKey = node.dst !== undefined && node.dst !== null ? String(node.dst) : null;
        const edgeKey = `${valKey}\0${dstKey ?? cid}\0${cid}`;
        if (!seenForwardEdges.has(edgeKey)) {
          seenForwardEdges.add(edgeKey);
          edges.push({
            from: valKey,
            to: dstKey ?? cid,
            nodeId: cid,
            insnVa: node.insnVa ?? null,
            role: node.role ?? 0,
            fieldOff: node.fieldOff ?? 0,
            accessWidth: node.accessWidth ?? 0,
          });
        }

        if (dstKey !== null && !visitedValues.has(dstKey)) {
          visitedValues.add(dstKey);
          queue.push(dstKey);
        }
        if (node.op === 'ret' || node.op === 'call_arg') {
          boundaryOutputs.add(dstKey ?? valKey);
        }
      }
    }
  }

  return {
    direction,
    seedValue: seedKey,
    nodes: sliceNodes,
    edges,
    visitedValues: [...visitedValues],
    boundaryInputs: [...boundaryInputs],
    boundaryOutputs: [...boundaryOutputs],
    truncated,
  };
}
