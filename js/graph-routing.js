/* Pure graph layout / orthogonal edge routing. No DOM dependency. */

export const CHAR_W = 7.9;
export const LINE_H = 18;
export const PAD_X = 12;
/*
 * Width of a label in CHAR_W units. REG-UI-DESIGN-GRAPH-TITLE: counting a
 * Japanese character as one unit made 「ループの先頭」 run out of its box; full
 * width characters are about 1.6 units, so count them as 2.
 */
export function textUnits(value) {
  let units = 0;
  for (const ch of String(value ?? '')) units += ch.codePointAt(0) >= 0x2e80 ? 2 : 1;
  return units;
}
export const PAD_Y = 10;
export const MAX_LINES = 14;
export const MAX_CHARS = 46;

const GAP_X = 42;
const GAP_Y = 96;
const GRAPH_PAD = 26;
const PORT_PAD = 14;
const EDGE_STUB = 14;
const CORNER_RADIUS = 7;
const EXTERNAL_PAD = 34;
const EXTERNAL_LANE_GAP = 24;
const LANE_CLEARANCE = 10;

/**
 * The edges that decide the rows, without a cycle.
 * REG-FLOW-ENTRY-TOP (tests/issue-9495-graph-self-loop-routing.test.mjs): sub_100025110 of
 * bainary-test-small has a loop whose increment comes before its header, so
 * the header is reached by falling through and that edge is not tagged 'back'.
 * One such cycle left every later block without a row; they were ranked from
 * zero around the loop, and two blocks of loop bodies stood beside the entry.
 * Cut a cycle where a walk from the entry returns to a block it is still in.
 */
function rankingEdges(nodes, edges, byId) {
  const succ = new Map(nodes.map((n) => [n.id, []]));
  const entry = nodes.find((n) => n.kind === 'entry')?.id;
  // Nothing is above the entry, not even unreachable code that jumps to it.
  const inner = edges.filter((e) => byId.has(e.from) && byId.has(e.to) && e.from !== e.to && e.to !== entry);
  const reached = new Set(inner.filter((e) => e.kind !== 'back').map((e) => e.to));
  const skipped = new Map();
  for (const e of inner) {
    // A backward jump can also be the only way into a block. It then places
    // the block. A call graph has no entry, and keeps its tags as they are.
    if (e.kind === 'back' && (entry === undefined || reached.has(e.to))) {
      if (entry !== undefined) {
        if (!skipped.has(e.from)) skipped.set(e.from, []);
        skipped.get(e.from).push(e.to);
      }
      continue;
    }
    succ.get(e.from).push(e.to);
  }
  // A non-back predecessor in a different (or cyclic) component may not
  // actually connect it to the entry. Keep the already chosen layout edges
  // and admit an omitted tagged edge only when it reaches an otherwise
  // unplaced part of the entry's graph. The rendered edge list is unchanged.
  if (entry !== undefined && skipped.size) {
    const placed = new Set([entry]), queue = [entry];
    let expanded = 0;
    const admit = (to) => { placed.add(to); queue.push(to); };
    const expand = () => {
      while (expanded < queue.length) {
        for (const to of succ.get(queue[expanded++])) if (!placed.has(to)) admit(to);
      }
    };
    expand();
    for (let i = 0; i < queue.length; i++) {
      const from = queue[i];
      for (const to of skipped.get(from) || []) {
        if (placed.has(to)) continue;
        succ.get(from).push(to);
        admit(to);
        expand();
      }
    }
  }
  const open = new Set(), done = new Set();
  for (const root of entry === undefined ? nodes.map((n) => n.id) : [entry, ...nodes.map((n) => n.id)]) {
    if (done.has(root)) continue;
    const path = [[root, 0]];
    open.add(root);
    while (path.length) {
      const top = path[path.length - 1], targets = succ.get(top[0]);
      if (top[1] >= targets.length) { open.delete(top[0]); done.add(top[0]); path.pop(); continue; }
      const to = targets[top[1]];
      if (open.has(to)) { targets.splice(top[1], 1); continue; }
      top[1]++;
      if (!done.has(to)) { open.add(to); path.push([to, 0]); }
    }
  }
  return succ;
}

export function layoutNodes(nodes, edges, byId) {
  const succ = rankingEdges(nodes, edges, byId);
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  for (const targets of succ.values()) for (const to of targets) indeg.set(to, indeg.get(to) + 1);

  const rank = new Map();
  const work = nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  for (const id of work) rank.set(id, 0);
  for (let head = 0; head < work.length; head++) {
    const id = work[head], nextRank = rank.get(id) + 1;
    for (const s of succ.get(id)) {
      if (!rank.has(s) || rank.get(s) < nextRank) rank.set(s, nextRank);
      indeg.set(s, indeg.get(s) - 1);
      if (indeg.get(s) === 0) work.push(s);
    }
  }
  for (const n of nodes) if (!rank.has(n.id)) rank.set(n.id, 0);
  if (nodes.length) {
    let minRank = Infinity;
    for (const r of rank.values()) if (r < minRank) minRank = r;
    if (Number.isFinite(minRank) && minRank > 0) {
      for (const [id, r] of rank) rank.set(id, r - minRank);
    }
  }

  // REG-UI-FLOW-FRAME (tests/ui/design-refresh.browser.mjs): for a
  // single column with forward edges, a 96px corridor consumed more space
  // than a four-line block. Keep the regular lanes for cycles and fan-out.
  const compact = nodes.length > 0 && new Set(rank.values()).size === nodes.length &&
    edges.length <= nodes.length && edges.every(e => rank.get(e.to) > rank.get(e.from));
  const singleLines = compact && nodes.every(n => !n.title && n.lines?.length === 1);
  const gap = compact ? (singleLines ? 38 : 44) : GAP_Y;
  const margin = compact ? 12 : GRAPH_PAD + 18;
  const padX = compact ? 8 : PAD_X;
  const padY = compact && !singleLines ? 6 : PAD_Y;
  const lineHeight = compact && !singleLines ? 16 : LINE_H;
  const size = new Map();
  for (const n of nodes) {
    const lines = (n.lines || []).slice(0, MAX_LINES + 1);
    // REG-FLOW-CALL (tests/ui/workbench-boundaries.browser.mjs): Chromium
    // rounds the 12.5px mono advance to 8px. A 46-column symbol needs all
    // 368px between the two insets, including in a compact single block.
    const width = Math.max(
      Math.max(n.title ? textUnits(n.title) : 0, 8) * (compact ? 7.65 : CHAR_W),
      ...lines.map(line => Math.min(textUnits(line), MAX_CHARS) * 8));
    size.set(n.id, {
      w: Math.round(width + padX * 2),
      h: padY * 2 + (n.title ? lineHeight : 0) + Math.max(1, lines.length) * lineHeight + 4,
    });
  }

  const rows = new Map();
  for (const n of nodes) {
    const r = rank.get(n.id);
    if (!rows.has(r)) rows.set(r, []);
    rows.get(r).push(n.id);
  }
  const ranksSorted = Array.from(rows.keys()).sort((a, b) => a - b);

  const order = new Map();
  for (const r of ranksSorted) rows.get(r).forEach((id, i) => order.set(id, i));

  const pred = new Map();
  for (const n of nodes) pred.set(n.id, []);
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to) || e.kind === 'back' || e.from === e.to) continue;
    pred.get(e.to).push(e.from);
  }
  for (let pass = 0; pass < 6; pass++) {
    const down = pass % 2 === 0;
    const seq = down ? ranksSorted : ranksSorted.slice().reverse();
    for (const r of seq) {
      const ids = rows.get(r);
      if (ids.length < 2) continue;
      const key = new Map();
      for (const id of ids) {
        const neighbours = down ? pred.get(id) : (succ.get(id) || []);
        let sum = 0, cnt = 0;
        for (let ni = 0; ni < neighbours.length; ni++) {
          const x = neighbours[ni];
          if (rank.get(x) !== r) {
            const o = order.get(x);
            sum += o != null ? o : 0;
            cnt++;
          }
        }
        key.set(id, cnt ? sum / cnt : order.get(id));
      }
      ids.sort((a, b) => key.get(a) - key.get(b) || order.get(a) - order.get(b));
      ids.forEach((id, i) => order.set(id, i));
    }
  }

  const rowWidth = (ids) => ids.reduce((s, id) => s + size.get(id).w, 0) +
    GAP_X * Math.max(0, ids.length - 1);
  let contentWidth = 200;
  for (const r of ranksSorted) contentWidth = Math.max(contentWidth, rowWidth(rows.get(r)));

  const pos = new Map();
  const rowBounds = new Map();
  let y = margin;
  for (const r of ranksSorted) {
    const ids = rows.get(r);
    let x = GRAPH_PAD + (contentWidth - rowWidth(ids)) / 2;
    let tallest = 0;
    for (const id of ids) {
      const s = size.get(id);
      pos.set(id, { x, y, w: s.w, h: s.h, rank: r });
      x += s.w + GAP_X;
      tallest = Math.max(tallest, s.h);
    }
    rowBounds.set(r, { top: y, bottom: y + tallest });
    y += tallest + gap;
  }

  return {
    pos, rank, rows, rowBounds, ranksSorted, compact, padX, padY, lineHeight,
    width: contentWidth + GRAPH_PAD * 2,
    // With no ranks, the row loop never adds GAP_Y. Keep the canvas usable
    // for an empty CFG instead of subtracting that absent trailing gap.
    height: Math.max(GRAPH_PAD * 2, y - gap + margin),
  };
}

export function routeEdges(edges, layout) {
  const valid = [];
  edges.forEach((edge, index) => {
    const a = layout.pos.get(edge.from);
    const b = layout.pos.get(edge.to);
    if (!a || !b) return;
    valid.push({ edge, index, a, b, isBack: edge.kind === 'back' || b.rank <= a.rank });
  });

  const sourcePort = new Map();
  const targetPort = new Map();
  assignVerticalPorts(valid, sourcePort, targetPort);
  const { sourceTrack, targetTrack, sourceJogY, targetJogY } = assignEndpointTracks(valid, sourcePort, targetPort, layout);

  const local = [];
  const external = [];
  for (const item of valid) {
    const rankSpan = item.b.rank - item.a.rank;
    if (!item.isBack && rankSpan === 1) local.push(item);
    else external.push(item);
  }

  const routes = [];
  const corridorGroups = new Map();
  for (const item of local) {
    const key = item.a.rank + '>' + item.b.rank;
    if (!corridorGroups.has(key)) corridorGroups.set(key, []);
    corridorGroups.get(key).push(item);
  }
  for (const group of corridorGroups.values()) {
    group.sort((u, v) => {
      const ux = sourcePort.get(u).x + targetPort.get(u).x;
      const vx = sourcePort.get(v).x + targetPort.get(v).x;
      return ux - vx || u.index - v.index;
    });
    const fromBounds = layout.rowBounds.get(group[0].a.rank);
    const toBounds = layout.rowBounds.get(group[0].b.rank);
    const corridorHeight = toBounds.top - fromBounds.bottom;
    const band = Math.max(EDGE_STUB, corridorHeight * 0.34);
    const low = fromBounds.bottom + band;
    const high = toBounds.top - band;
    group.forEach((item, i) => {
      const laneY = distributeBetween(low, high, i, group.length);
      const sx = sourcePort.get(item).x;
      const tx = targetPort.get(item).x;
      const stx = sourceTrack.get(item);
      const ttx = targetTrack.get(item);
      const sourceY = item.a.y + item.a.h;
      const targetY = item.b.y - 2;
      const points = endpointTrackedPoints(sx, stx, sourceY, sourceJogY.get(item), laneY, ttx, tx, targetJogY.get(item), targetY);
      routes.push({
        edge: item.edge, index: item.index, points,
        label: item.edge.label ? { x: (sx + tx) / 2, y: laneY - 3 } : null,
      });
    });
  }

  const bounds = graphNodeBounds(layout.pos);
  const graphCenter = (bounds.left + bounds.right) / 2;
  const laneSegments = { left: [], right: [] };
  const sideLoad = { left: 0, right: 0 };

  external.sort((u, v) => {
    const us = Math.abs(u.b.rank - u.a.rank);
    const vs = Math.abs(v.b.rank - v.a.rank);
    return vs - us || u.index - v.index;
  });

  for (const item of external) {
    const sx = sourcePort.get(item).x;
    const tx = targetPort.get(item).x;
    const stx = sourceTrack.get(item);
    const ttx = targetTrack.get(item);
    const exitY = sourceJogY.get(item);
    const enterY = targetJogY.get(item);
    const top = Math.min(exitY, enterY);
    const bottom = Math.max(exitY, enterY);

    const avgX = (sx + tx) / 2;
    let side;
    if (avgX < graphCenter - 24) side = 'left';
    else if (avgX > graphCenter + 24) side = 'right';
    else side = sideLoad.left <= sideLoad.right ? 'left' : 'right';

    const lane = allocateLane(laneSegments[side], top, bottom);
    laneSegments[side][lane].push({ top, bottom });
    sideLoad[side] += 1;

    const laneX = side === 'left'
      ? bounds.left - EXTERNAL_PAD - lane * EXTERNAL_LANE_GAP
      : bounds.right + EXTERNAL_PAD + lane * EXTERNAL_LANE_GAP;

    const sourceY = item.a.y + item.a.h;
    const targetY = item.b.y - 2;
    const points = simplifyPoints([
      { x: sx, y: sourceY },
      { x: sx, y: exitY },
      { x: stx, y: exitY },
      { x: laneX, y: exitY },
      { x: laneX, y: enterY },
      { x: ttx, y: enterY },
      { x: tx, y: enterY },
      { x: tx, y: targetY },
    ]);

    const labelY = (top + bottom) / 2;
    routes.push({
      edge: item.edge, index: item.index, points,
      label: item.edge.label ? { x: laneX, y: labelY } : null,
      external: true, side, lane,
    });
  }

  routes.sort((a, b) => a.index - b.index);
  fitRoutesIntoLayout(layout, routes);
  return routes;
}

function assignEndpointTracks(items, sourcePort, targetPort, layout) {
  const sourceTrack = new Map();
  const targetTrack = new Map();
  const sourceJogY = new Map();
  const targetJogY = new Map();
  const corridors = new Map();
  const add = (key, item, endpoint, baseX) => {
    if (!corridors.has(key)) corridors.set(key, []);
    corridors.get(key).push({ item, endpoint, baseX });
  };

  const nextRankMap = new Map();
  const prevRankMap = new Map();
  for (let i = 0; i < layout.ranksSorted.length - 1; i++) {
    nextRankMap.set(layout.ranksSorted[i], layout.ranksSorted[i + 1]);
    prevRankMap.set(layout.ranksSorted[i + 1], layout.ranksSorted[i]);
  }

  for (const item of items) {
    add('gap:' + item.a.rank, item, 'source', sourcePort.get(item).x);
    const prevRank = prevRankMap.get(item.b.rank);
    const targetKey = prevRank != null ? 'gap:' + prevRank : 'top';
    add(targetKey, item, 'target', targetPort.get(item).x);
  }

  for (const [key, records] of corridors) {
    records.sort((a, b) => a.baseX - b.baseX || a.item.index - b.item.index || (a.endpoint < b.endpoint ? -1 : 1));
    const usedSorted = [];
    const sourceRecords = [];
    const targetRecords = [];
    for (const record of records) {
      const x = nearestFreeTrack(record.baseX, usedSorted);
      insertSortedNumber(usedSorted, x);
      if (record.endpoint === 'source') {
        sourceTrack.set(record.item, x);
        sourceRecords.push(record);
      } else {
        targetTrack.set(record.item, x);
        targetRecords.push(record);
      }
    }

    const bounds = corridorBounds(key, layout, nextRankMap);
    const height = Math.max(24, bounds.bottom - bounds.top);
    const sourceLow = bounds.top + 4;
    const sourceHigh = bounds.top + Math.max(8, height * 0.28);
    const targetLow = bounds.bottom - Math.max(8, height * 0.28);
    const targetHigh = bounds.bottom - 4;
    for (let i = 0; i < sourceRecords.length; i++) {
      sourceJogY.set(sourceRecords[i].item, distributeBetween(sourceLow, sourceHigh, i, sourceRecords.length));
    }
    for (let i = 0; i < targetRecords.length; i++) {
      targetJogY.set(targetRecords[i].item, distributeBetween(targetLow, targetHigh, i, targetRecords.length));
    }
  }
  return { sourceTrack, targetTrack, sourceJogY, targetJogY };
}

function corridorBounds(key, layout, nextRankMap = null) {
  if (key === 'top') {
    const first = layout.rowBounds.get(layout.ranksSorted[0]);
    if (!first) return { top: 2, bottom: 44 };
    return { top: Math.max(2, first.top - 42), bottom: first.top - 2 };
  }
  const rank = Number(key.slice(4));
  const from = layout.rowBounds.get(rank);
  const nextRank = nextRankMap ? (nextRankMap.has(rank) ? nextRankMap.get(rank) : undefined) : layout.ranksSorted.find((r) => r > rank);
  if (from && nextRank != null) {
    const to = layout.rowBounds.get(nextRank);
    return { top: from.bottom, bottom: to.top - 2 };
  }
  const top = from ? from.bottom : layout.height - 44;
  return { top, bottom: Math.min(layout.height - 2, top + 42) };
}

function insertSortedNumber(arr, value) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, value);
}

function isTrackFree(usedSorted, candidate, clearance) {
  const n = usedSorted.length;
  if (!n) return true;
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (usedSorted[mid] < candidate) lo = mid + 1;
    else hi = mid;
  }
  if (lo < n && Math.abs(usedSorted[lo] - candidate) < clearance) return false;
  if (lo > 0 && Math.abs(usedSorted[lo - 1] - candidate) < clearance) return false;
  return true;
}

function nearestFreeTrack(baseX, usedSorted) {
  const spacing = 6;
  const clearance = 3;
  if (isTrackFree(usedSorted, baseX, clearance)) return baseX;
  for (let ring = 1; ring <= 8; ring++) {
    const pos = baseX + ring * spacing;
    if (isTrackFree(usedSorted, pos, clearance)) return pos;
    const neg = baseX - ring * spacing;
    if (isTrackFree(usedSorted, neg, clearance)) return neg;
  }
  return baseX + (usedSorted.length + 1) * spacing;
}

function endpointTrackedPoints(sx, stx, sourceY, sourceJogY, laneY, ttx, tx, targetJogY, targetY) {
  return simplifyPoints([
    { x: sx, y: sourceY },
    { x: sx, y: sourceJogY },
    { x: stx, y: sourceJogY },
    { x: stx, y: laneY },
    { x: ttx, y: laneY },
    { x: ttx, y: targetJogY },
    { x: tx, y: targetJogY },
    { x: tx, y: targetY },
  ]);
}

function assignVerticalPorts(items, sourcePort, targetPort) {
  const outgoing = new Map();
  const incoming = new Map();
  const push = (map, id, item) => {
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(item);
  };
  for (const item of items) {
    push(outgoing, item.edge.from, item);
    push(incoming, item.edge.to, item);
  }

  for (const [id, list] of outgoing) {
    const node = list[0].a;
    list.sort((u, v) => centerX(u.b) - centerX(v.b) || u.index - v.index);
    list.forEach((item, i) => sourcePort.set(item, {
      x: distributedPortX(node, i, list.length), y: node.y + node.h,
    }));
  }
  for (const [id, list] of incoming) {
    const node = list[0].b;
    list.sort((u, v) => centerX(u.a) - centerX(v.a) || u.index - v.index);
    list.forEach((item, i) => targetPort.set(item, {
      x: distributedPortX(node, i, list.length), y: node.y,
    }));
  }
}

function distributedPortX(node, index, count) {
  if (count <= 1) return centerX(node);
  const left = node.x + Math.min(PORT_PAD, node.w * 0.25);
  const right = node.x + node.w - Math.min(PORT_PAD, node.w * 0.25);
  return left + ((index + 1) / (count + 1)) * (right - left);
}

function distributeBetween(low, high, index, count) {
  if (high <= low) return (low + high) / 2;
  return low + ((index + 1) / (count + 1)) * (high - low);
}

function allocateLane(lanes, top, bottom) {
  for (let i = 0; i < lanes.length; i++) {
    const blocked = lanes[i].some((s) => !(bottom + LANE_CLEARANCE < s.top || top - LANE_CLEARANCE > s.bottom));
    if (!blocked) return i;
  }
  lanes.push([]);
  return lanes.length - 1;
}

function graphNodeBounds(pos) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const p of pos.values()) {
    left = Math.min(left, p.x);
    right = Math.max(right, p.x + p.w);
    top = Math.min(top, p.y);
    bottom = Math.max(bottom, p.y + p.h);
  }
  if (!Number.isFinite(left)) return { left: GRAPH_PAD, right: 200, top: GRAPH_PAD, bottom: 200 };
  return { left, right, top, bottom };
}

function fitRoutesIntoLayout(layout, routes) {
  const nodeBounds = graphNodeBounds(layout.pos);
  let minX = nodeBounds.left;
  let maxX = nodeBounds.right;
  for (const r of routes) {
    for (const p of r.points) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); }
    if (r.label) {
      const half = layout.compact ? r.edge.label.length * 6 + 5 : 50;
      minX = Math.min(minX, r.label.x - half);
      maxX = Math.max(maxX, r.label.x + half);
    }
  }

  // Include the complete branch label when centering a narrow flow.
  const shift = layout.compact ? 4 - minX : Math.max(0, GRAPH_PAD - minX);
  if (shift) {
    for (const p of layout.pos.values()) p.x += shift;
    for (const r of routes) {
      for (const p of r.points) p.x += shift;
      if (r.label) r.label.x += shift;
    }
    maxX += shift;
  }
  layout.width = layout.compact ? maxX + 4 : Math.max(layout.width + shift, maxX + GRAPH_PAD);
}

function simplifyPoints(points) {
  const dedup = [];
  for (const p of points) {
    const prev = dedup[dedup.length - 1];
    if (!prev || prev.x !== p.x || prev.y !== p.y) dedup.push(p);
  }
  if (dedup.length < 3) return dedup;
  const out = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const a = out[out.length - 1], b = dedup[i], c = dedup[i + 1];
    const vertical = a.x === b.x && b.x === c.x;
    const horizontal = a.y === b.y && b.y === c.y;
    if (!vertical && !horizontal) out.push(b);
  }
  out.push(dedup[dedup.length - 1]);
  return out;
}

export function roundedOrthogonalPath(points) {
  if (!points || !points.length) return '';
  if (points.length === 1) return 'M ' + points[0].x + ' ' + points[0].y;
  let d = 'M ' + points[0].x + ' ' + points[0].y;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1], cur = points[i], next = points[i + 1];
    const inLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const outLen = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(CORNER_RADIUS, inLen / 2, outLen / 2);
    if (!r || (prev.x !== cur.x && prev.y !== cur.y) || (cur.x !== next.x && cur.y !== next.y)) {
      d += ' L ' + cur.x + ' ' + cur.y;
      continue;
    }
    const before = pointToward(cur, prev, r);
    const after = pointToward(cur, next, r);
    d += ' L ' + before.x + ' ' + before.y + ' Q ' + cur.x + ' ' + cur.y + ' ' + after.x + ' ' + after.y;
  }
  const end = points[points.length - 1];
  return d + ' L ' + end.x + ' ' + end.y;
}

function pointToward(from, to, distance) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: from.x + dx / len * distance, y: from.y + dy / len * distance };
}

function centerX(p) { return p.x + p.w / 2; }

export function graphRoutingDiagnostics(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const layout = layoutNodes(nodes, edges, byId);
  const routes = routeEdges(edges, layout);
  return {
    width: layout.width,
    height: layout.height,
    nodes: new Map(Array.from(layout.pos, ([id, p]) => [id, { ...p }])),
    routes: routes.map((r) => ({
      edge: { ...r.edge },
      points: r.points.map((p) => ({ ...p })),
      label: r.label ? { ...r.label } : null,
      external: !!r.external,
      side: r.side || null,
      lane: r.lane == null ? null : r.lane,
    })),
  };
}
