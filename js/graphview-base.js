/* Graph rendering and CFG/Call Graph adapters. Routing lives in graph-routing.js. */

import {
  MAX_LINES, MAX_CHARS, textUnits,
  layoutNodes, routeEdges, roundedOrthogonalPath, graphRoutingDiagnostics,
} from './graph-routing.js';
import { mnemonicClass } from './format.js';
import { pick } from './i18n.js';

export { graphRoutingDiagnostics };

const NS = 'http://www.w3.org/2000/svg';
let graphSerial = 0;

function svgEl(tag, attrs) {
  const n = document.createElementNS(NS, tag);
  if (attrs) for (const k of Object.keys(attrs)) n.setAttribute(k, String(attrs[k]));
  return n;
}

/**
 * @param {Array} nodes [{id, title, lines:[string], kind, onTap}]
 * @param {Array} edges [{from, to, kind:'true'|'false'|'jump'|'back'|'call', label}]
 * @param {{ instructions?: boolean, viewKey?: string | null, onNode?: (node: object) => void }} [opts]
 * @returns {HTMLElement} スクロール・拡大縮小できる入れ物
 */
export function renderGraph(nodes, edges, opts) {
  const o = opts || {};
  const byId = new Map();
  for (const node of nodes) byId.set(node.id, node);
  const layout = layoutNodes(nodes, edges, byId);
  const { padX, padY, lineHeight } = layout;
  const routes = routeEdges(edges, layout);

  const wrap = document.createElement('div');
  wrap.className = 'graphwrap';
  const svg = svgEl('svg', {
    class: 'graph',
    width: layout.width, height: layout.height,
    viewBox: '0 0 ' + layout.width + ' ' + layout.height,
  });

  /* 同じページに複数グラフがあっても marker id が衝突しない。 */
  const markerPrefix = 'g' + (++graphSerial) + '-';
  const defs = svgEl('defs');
  for (const [id, cls] of [['ga', 'g-arrow'], ['gt', 'g-arrow true'], ['gf', 'g-arrow false'], ['gb', 'g-arrow back']]) {
    const marker = svgEl('marker', {
      id: markerPrefix + id, viewBox: '0 0 10 10', refX: 8, refY: 5,
      // One size for every head: scaling with the line made the head of a
      // function called four times larger than the box it points at.
      markerWidth: 10, markerHeight: 10, orient: 'auto-start-reverse',
      markerUnits: 'userSpaceOnUse',
    });
    marker.append(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: cls }));
    defs.append(marker);
  }
  svg.append(defs);

  const callGraphView = edges.some(edge => edge.kind === 'call' || edge.kind === 'candidate-call');
  const center = callGraphView ? nodes.find(node => node.kind === 'entry')?.id : null;
  const ranks = callGraphView ? [...new Set(Array.from(layout.pos.values(), box => box.y))].sort((a, b) => a - b) : [];
  const nextRank = new Map(ranks.map((y, i) => [y, ranks[i + 1]]));
  const edgeMeta = new WeakMap();
  const nodeAction = new WeakMap();
  const connections = new Map();
  const linked = new WeakMap();

  /* 線を先に描く。各線には halo と太い透明 hit-area を持たせる。 */
  for (const route of routes) {
    const e = route.edge;
    const cls = 'g-edge ' + (e.kind || 'jump');
    const markerId = e.kind === 'true' ? 'gt' : e.kind === 'false' ? 'gf' : e.kind === 'back' ? 'gb' : 'ga';
    // #10172 N9: immediate calls between adjacent ranks share a single
    // branch line. Leave recursive, candidate and multi-rank routes intact.
    const from = layout.pos.get(e.from), to = layout.pos.get(e.to);
    const direct = callGraphView && e.kind === 'call' && (e.from === center || e.to === center);
    const branch = direct && from && to && to.y > from.y + from.h
      && nextRank.get(from.y) === to.y;
    let d;
    if (branch) {
      const x = from.x + from.w / 2, end = to.x + to.w / 2;
      const y = from.y + from.h, mid = (y + to.y) / 2;
      d = 'M ' + x + ' ' + y + ' V ' + mid + ' H ' + end + ' V ' + to.y;
    } else {
      d = roundedOrthogonalPath(route.points);
    }
    const indirect = center != null && e.from !== center && e.to !== center;
    const group = svgEl('g', { class: indirect ? 'g-edge-group is-indirect' : 'g-edge-group' });

    const haloBase = e.kind === 'back' ? 7 : 5.5;
    const hit = svgEl('path', {
      d, fill: 'none', stroke: 'transparent', 'stroke-width': 14,
      'pointer-events': 'stroke',
    });
    // REG-GRAPH-EDGE-DOM (tests/ui/ui-light-p1-scroll-omnibox-graph.test.mjs):
    // shared branches never display a halo. The hit target would retain it.
    const halo = branch ? null : svgEl('path', {
      d, fill: 'none', stroke: 'var(--surface-2)', 'stroke-width': haloBase,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'pointer-events': 'none',
    });
    const path = svgEl('path', {
      d, class: cls,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      'marker-end': 'url(#' + markerPrefix + markerId + ')',
      'pointer-events': 'none',
    });
    const baseWidth = e.kind === 'back' ? 2.5 : 1.6 + Math.min(1.6, Math.log2(e.count || 1) * .6);
    if (e.count > 1) path.style.strokeWidth = String(baseWidth);
    edgeMeta.set(hit, { path, halo, baseWidth, haloBase });
    for (const id of [e.from, e.to]) {
      if (!connections.has(id)) connections.set(id, []);
      connections.get(id).push(group);
    }

    if (halo) group.append(hit, halo, path);
    else group.append(hit, path);

    if (e.label && route.label) {
      const w = e.label.length * 12 + 10;
      group.append(svgEl('rect', {
        x: route.label.x - w / 2, y: route.label.y - 12,
        width: w, height: 16, rx: 4, class: 'g-labelbg',
      }));
      const mid = svgEl('text', { x: route.label.x, y: route.label.y, class: 'g-label' });
      mid.textContent = e.label;
      group.append(mid);
    }
    svg.append(group);
  }

  /* 箱 */
  for (const n of nodes) {
    const p = layout.pos.get(n.id);
    if (!p) continue;
    const label = [n.title, ...(n.lines || []).slice(0, 2)].filter(Boolean).join(' — ');
    const g = svgEl('g', {
      class: 'g-node' + (n.kind ? ' ' + n.kind : ''), tabindex: 0, 'data-node-id': String(n.id),
      role: n.onTap || o.onNode ? 'button' : 'img', 'aria-label': label || pick('関係図のノード', 'Graph node'),
    });
    linked.set(g, connections.get(n.id) || []);
    if (callGraphView && /^_?(?:sub|loc|fun)_[a-f0-9]+$/i.test(label)) g.setAttribute('data-unnamed', '');
    g.append(svgEl('rect', { x: p.x, y: p.y, width: p.w, height: p.h, rx: 8, class: 'g-box' }));
    if (n.title) {
      const t = svgEl('text', { x: p.x + padX, y: p.y + padY + 12, class: 'g-title' });
      t.textContent = n.title;
      g.append(t);
    }
    const start = p.y + padY + (n.title ? lineHeight + 12 : 12);
    (n.lines || []).slice(0, MAX_LINES).forEach((text, i) => {
      const t = svgEl('text', {
        x: callGraphView ? p.x + p.w / 2 : p.x + padX,
        'text-anchor': callGraphView ? 'middle' : 'start',
        y: start + i * lineHeight, class: 'g-line',
      });
      const s = String(text ?? '');
      // REG-FLOW-CALL (tests/ui/workbench-boundaries.browser.mjs): a
      // Japanese rename can exceed the box before reaching 46 characters.
      // Count the same columns as layout and keep complete code points.
      const clipped = textUnits(s) > MAX_CHARS;
      if (clipped) {
        let prefix = '', remaining = MAX_CHARS - 1;
        for (const ch of s) {
          remaining -= textUnits(ch);
          if (remaining < 0) break;
          prefix += ch;
        }
        t.textContent = prefix + '…';
      } else {
        t.textContent = s;
      }
      if (o.instructions) {
        const tokens = t.textContent.split(/(#[+-]?(?:0x[\da-f]+|\d+)|\b(?:[xwvr]\d+|sp|[xw]zr|lr|0x[\da-f]+)\b)/gi);
        const op = tokens[0].match(/^\S+/)?.[0];
        if (op) {
          t.textContent = '';
          tokens[0] = tokens[0].slice(op.length);
          const mnemonic = svgEl('tspan', { class: mnemonicClass(op) === 'flow' ? 'asm-flow' : 'asm-mn' });
          mnemonic.textContent = op;
          t.append(mnemonic);
          tokens.forEach((token, index) => {
            if (!token) return;
            if (index % 2 === 0) { t.append(token); return; }
            const span = svgEl('tspan', { class: /^(#|0x)/i.test(token) ? 'asm-num' : 'asm-reg' });
            span.textContent = token;
            t.append(span);
          });
        }
      }
      // PR #10210 (tests/graph-routing.mjs): clipped Call Graph names
      // also need their full text, even without instruction formatting.
      if (clipped || (o.instructions && /^bl\s/i.test(s))) {
        const title = svgEl('title');
        title.textContent = s;
        t.append(title);
      }
      g.append(t);
    });
    if ((n.lines || []).length > MAX_LINES) {
      const t = svgEl('text', { x: p.x + padX, y: start + MAX_LINES * lineHeight, class: 'g-line dim' });
      const extra = n.lines.length - MAX_LINES;
      t.textContent = pick('… ほか ' + extra + ' 行', '… ' + extra + ' more line' + (extra === 1 ? '' : 's'));
      g.append(t);
    }
    if (n.onTap || o.onNode) {
      g.style.cursor = 'pointer';
      nodeAction.set(g, () => (n.onTap ? n.onTap() : o.onNode(n)));
    }
    svg.append(g);
  }

  const delegationController = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpts = delegationController ? { signal: delegationController.signal } : undefined;
  const highlight = (event, active) => {
    const node = event.target.closest?.('.g-node');
    if (!node || node.contains(event.relatedTarget)) return;
    svg.classList.toggle('tracing', active);
    for (const edge of linked.get(node) || []) edge.classList.toggle('connected', active);
  };
  const onEmphasize = (event) => {
    highlight(event, true);
    const meta = edgeMeta.get(event.target);
    if (!meta) return;
    meta.path.style.strokeWidth = String(meta.baseWidth + 1.6);
    if (meta.halo) meta.halo.style.strokeWidth = String(meta.haloBase + 2.4);
  };
  const onNormalize = (event) => {
    highlight(event, false);
    const meta = edgeMeta.get(event.target);
    if (!meta) return;
    meta.path.style.strokeWidth = String(meta.baseWidth);
    if (meta.halo) meta.halo.style.strokeWidth = String(meta.haloBase);
  };
  svg.addEventListener('pointerover', onEmphasize, sigOpts);
  svg.addEventListener('pointerout', onNormalize, sigOpts);
  svg.addEventListener('focusin', onEmphasize, sigOpts);
  svg.addEventListener('focusout', onNormalize, sigOpts);
  svg.addEventListener('click', (event) => {
    const node = event.target?.closest?.('.g-node');
    const action = node ? nodeAction.get(node) : null;
    if (action) action();
  }, sigOpts);
  svg.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const node = event.target?.closest?.('.g-node');
    const action = node ? nodeAction.get(node) : null;
    if (action) { event.preventDefault(); action(); }
  }, sigOpts);

  wrap.append(svg);
  /* 最初に見せる場所: CFG は入口、コールグラフはこの関数（here）。 */
  const anchor = nodes.find((n) => /(^|\s)(entry|here)(\s|$)/.test(String(n.kind || ''))) || nodes[0];
  const panZoom = attachPanZoom(wrap, svg, layout, {
    anchor: anchor ? layout.pos.get(anchor.id) || null : null,
    viewKey: o.viewKey != null ? String(o.viewKey) : null,
    showReadEntry: !!o.instructions,
  });
  wrap.dispose = () => {
    delegationController?.abort();
    panZoom.dispose?.();
  };
  return wrap;
}

/* ── 指で動かす・広げる ─────────────────────────────────── */

/*
 * Last zoom/scroll per graph (renderGraph opts.viewKey), so coming back to a
 * function's flow graph (← 戻る after tapping a block) shows it as it was left
 * instead of re-fitting. Small and session-only.
 */
const savedGraphViews = new Map();
const SAVED_GRAPH_VIEWS_MAX = 24;
function saveGraphView(key, view) {
  if (!key) return;
  savedGraphViews.delete(key);
  savedGraphViews.set(key, view);
  if (savedGraphViews.size > SAVED_GRAPH_VIEWS_MAX) savedGraphViews.delete(savedGraphViews.keys().next().value);
}

/*
 * Readable entry view for standalone graphs and the workspace's 100% button.
 */
// REG-UI-FLOW-READ: 75% reduced 12.5px instructions to 9.4px.
export const GRAPH_READABLE_SCALE = 1;
// A Flow that fits at 10px text or more opens whole; a smaller one opens at its entry.
const FLOW_WHOLE_SCALE = 0.8;

function attachPanZoom(wrap, svg, { width, height, pos }, { anchor = null, viewKey = null, showReadEntry = false } = {}) {
  const MIN = 0.2, MAX = 3;
  let scale = 1;
  /* The wrapper's client size, read once when the graph is first shown and
     kept current by a ResizeObserver, so zoom/fit never read layout right
     after writing the svg size. */
  let viewW = 0;
  let viewH = 0;
  let workspace = false;
  let autoFit = false;
  // The view on open, until a zoom, a pan or a button replaces it.
  let opened = false;
  let scrollLeft = 0;
  let scrollTop = 0;
  const readView = () => {
    viewW = wrap.clientWidth || 0;
    viewH = wrap.clientHeight || 0;
    /* A wrapper that sizes to its content (height:auto up to max-height, as
       in the function flow/calls tabs) is only as tall as the graph it holds:
       size the graph against the height it may grow to, not against itself. */
    if (typeof getComputedStyle === 'function') {
      const maxH = parseFloat(getComputedStyle(wrap).maxHeight);
      if (Number.isFinite(maxH)) {
        const frame = Math.max(0, (wrap.offsetHeight || 0) - viewH);
        if (maxH - frame > viewH) viewH = maxH - frame;
      }
    }
    // The function workspace reserves a separate grid row for zoom controls.
    workspace = !!wrap.closest?.('.ui-graph-shell');
    if (workspace) viewH = Math.max(0, viewH - bar.offsetHeight);
    // REG-10194-GRAPH-SHEET: account for the sticky overlay and bottom
    // inset when fitting a call graph, without removing pinch or pan.
    else if (wrap.closest?.('.call-graph-body')) viewH = Math.max(0, viewH - bar.offsetHeight - 10);
  };
  /* A graph that fits vertically lets vertical swipes and wheel scroll the
     page (touch-action: pan-y via .graph-fits-y) instead of trapping them. */
  const isFitsY = () => !!wrap.classList?.contains?.('graph-fits-y');
  const syncFits = () => {
    const fitsY = viewH > 0 && Math.round(height * scale) <= viewH;
    if (fitsY !== isFitsY()) wrap.classList?.toggle?.('graph-fits-y', fitsY);
  };
  const remember = () => {
    drawPosition();
    if (viewKey && !autoFit && !opened) saveGraphView(viewKey, { w: width, h: height, scale, left: scrollLeft, top: scrollTop });
  };
  const setScroll = (left, top) => {
    if (Number.isFinite(left)) { wrap.scrollLeft = left; scrollLeft = Math.max(0, left); }
    if (Number.isFinite(top)) { wrap.scrollTop = top; scrollTop = Math.max(0, top); }
    remember();
  };

  const apply = () => {
    svg.setAttribute('width', Math.max(1, Math.round(width * scale)));
    svg.setAttribute('height', Math.max(1, Math.round(height * scale)));
    if (pctBtn) pctBtn.textContent = scale < 0.01 ? '<1%' : Math.round(scale * 100) + '%';
    // Each zoom operation finishes with setScroll, which records the final view.
    syncFits();
  };

  let rafId = 0;
  let fitRafId = 0;
  let pendingPanX = 0;
  let pendingPanY = 0;
  let pendingZoom = null;

  // REG-UI-GRAPH-AUTOFIT (tests/ui/ui-light-p1-scroll-omnibox-graph.test.mjs):
  // Flow at 320px cropped a 518×1822 graph at 100%. A taller graph can
  // need less than 20%, so zooming out from Fit must never enlarge it.
  const fitScale = (w, h) => Math.min(1, Math.max(1, w - 24) / width, Math.max(1, h - 24) / height);
  const clampZoom = next => Math.max(workspace ? Math.min(MIN, scale, fitScale(viewW, viewH)) : MIN, Math.min(MAX, next));
  const zoomTo = (next, cx, cy) => {
    pendingZoom = null;
    if (!Number.isFinite(next) || clampZoom(next) === scale) return;
    const box = wrap.getBoundingClientRect();
    const safeCx = Number.isFinite(cx) ? cx : null;
    const safeCy = Number.isFinite(cy) ? cy : null;
    const px = (safeCx == null ? box.width / 2 : safeCx - box.left);
    const py = (safeCy == null ? box.height / 2 : safeCy - box.top);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    const gx = (wrap.scrollLeft + px) / scale;
    const gy = (wrap.scrollTop + py) / scale;
    autoFit = false;
    opened = false;
    scale = clampZoom(next);
    apply();
    setScroll(gx * scale - px, gy * scale - py);
  };

  const flushFrame = () => {
    rafId = 0;
    if (pendingZoom) {
      const z = pendingZoom;
      pendingZoom = null;
      zoomTo(z.nextScale, z.cx, z.cy);
    }
    if (pendingPanX || pendingPanY) {
      if (Number.isFinite(pendingPanX)) wrap.scrollLeft += pendingPanX;
      if (Number.isFinite(pendingPanY)) wrap.scrollTop += pendingPanY;
      pendingPanX = 0;
      pendingPanY = 0;
    }
    /* The scroll listener records where a pan ends; nothing is read here. */
  };

  const scheduleFrame = () => {
    if (!rafId) rafId = requestAnimationFrame(flushFrame);
  };

  const queueZoom = (factor, cx, cy) => {
    const base = pendingZoom ? pendingZoom.nextScale : scale;
    pendingZoom = { nextScale: clampZoom(base * factor), cx, cy };
    scheduleFrame();
  };

  const queuePan = (dx, dy) => {
    pendingPanX += dx;
    pendingPanY += dy;
    scheduleFrame();
  };

  const fit = (chosen = false) => {
    opened = false;
    pendingZoom = null;
    pendingPanX = 0;
    pendingPanY = 0;
    if (!viewW || !viewH) readView();
    const w = viewW || 320;
    const h = viewH || 320;
    // Recompute a fitted view when the panel changes size or is reopened.
    // Only explicit zoom/pan positions should be restored as fixed pixels.
    autoFit = workspace;
    if (autoFit && viewKey) {
      if (chosen) saveGraphView(viewKey, { w: width, h: height, fit: true });
      else savedGraphViews.delete(viewKey);
    }
    scale = workspace ? fitScale(w, h) : Math.max(MIN, fitScale(w, h));
    apply();
    setScroll(Math.max(0, (width * scale - w) / 2), 0);
  };
  const showEntry = (onOpen = false) => {
    autoFit = false;
    opened = onOpen;
    const w = viewW || 320;
    const h = viewH || 320;
    scale = GRAPH_READABLE_SCALE;
    apply();
    setScroll(
      // A block wider than the panel starts at its left edge, where its text starts.
      Math.max(0, Math.min(anchor.w * scale > w ? anchor.x * scale - 12 : (anchor.x + anchor.w / 2) * scale - w / 2, width * scale - w)),
      Math.max(0, Math.min(workspace && viewKey && !showReadEntry && anchor.h * scale < h
        ? (anchor.y + anchor.h / 2) * scale - h / 2 : anchor.y * scale - 12, height * scale - h)),
    );
  };
  // REG-UI-FLOW-OPEN-READABLE (tests/ui/ui-light-p1-scroll-omnibox-graph.test.mjs):
  // a Flow of 100 blocks opened below 20%, where no instruction can be read.
  // #10273: large call graphs also need a readable initial view centered on the current function.
  const openView = () => {
    const readable = !anchor || fitScale(viewW || 320, viewH || 320) >= (workspace ? FLOW_WHOLE_SCALE : GRAPH_READABLE_SCALE);
    if (readable || (workspace && !viewKey && !showReadEntry)) fit();
    else showEntry(workspace);
    opened = workspace;
  };
  const initialView = () => {
    pendingZoom = null;
    pendingPanX = 0;
    pendingPanY = 0;
    readView();
    const saved = viewKey ? savedGraphViews.get(viewKey) : null;
    const same = saved && saved.w === width && saved.h === height;
    if (same && saved.fit) { fit(true); return; }
    if (same && Number.isFinite(saved.scale) && saved.scale > 0) {
      scale = Math.min(MAX, saved.scale);
      apply();
      setScroll(saved.left, saved.top);
      return;
    }
    openView();
  };

  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpts = ac ? { signal: ac.signal } : undefined;
  const wheelOpts = ac ? { passive: false, signal: ac.signal } : { passive: false };
  const clickCaptureOpts = ac ? { capture: true, signal: ac.signal } : true;

  const bar = document.createElement('div');
  bar.className = 'graph-tools';
  const mk = (label, title, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tb-btn';
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', fn, sigOpts);
    return b;
  };
  const pctBtn = mk('100%', pick('等倍に戻す', 'Reset zoom to 100%'), () => autoFit && anchor ? showEntry() : zoomTo(1));
  bar.append(
    mk('－', pick('縮小', 'Zoom out'), () => zoomTo(scale - 0.2)),
    pctBtn,
    mk('＋', pick('拡大', 'Zoom in'), () => zoomTo(scale + 0.2)),
    mk(pick('全体', 'Fit'), pick('全体を画面に収める', 'Fit graph to view'), () => fit(true)));
  // A named, one-tap way back to the entry block from anywhere in the graph,
  // rather than requiring users to discover that the percentage is clickable.
  if (anchor && viewKey && !showReadEntry) {
    bar.append(mk(pick('中心へ', 'Center'), pick('現在の関数を等倍で読む', 'Read the current function at 100%'), () => showEntry()));
  }
  if (anchor && viewKey && showReadEntry) {
    bar.append(mk(pick('入口を読む', 'Read entry'), pick('先頭ブロックを等倍で読む', 'Read the entry block at 100%'), () => showEntry()));
  }
  // REG-UI-FLOW-READ: keep the text at legible scale while showing where
  // the viewport sits in a large graph. The overview lives in the tool row,
  // so on a small screen it cannot cover an instruction or intercept a drag.
  // A wide canvas has empty corners: theme.css lifts it there at true scale.
  let drawPosition = () => {};
  if (viewKey && pos.size > 1) {
    const k = Math.min(180 / width, 150 / height);
    const miniW = width * k, miniH = height * k;
    const mini = svgEl('svg', {
      class: 'graph-overview', 'aria-hidden': 'true', viewBox: '0 0 ' + miniW + ' ' + miniH,
      preserveAspectRatio: 'none', style: '--mini-w:' + miniW + 'px;--mini-h:' + miniH + 'px',
    });
    const sx = k, sy = k;
    const blocks = [];
    for (const box of pos.values()) {
      const x = (box.x * sx).toFixed(1), y = (box.y * sy).toFixed(1);
      const w = Math.max(2, box.w * sx).toFixed(1), h = Math.max(1, box.h * sy).toFixed(1);
      blocks.push(`M${x} ${y}h${w}v${h}h-${w}Z`);
    }
    const windowRect = svgEl('rect', { class: 'graph-window' });
    mini.append(svgEl('path', { d: blocks.join('') }), windowRect);
    bar.append(mini);
    // REG-GRAPH-VIEWPORT-DOM (tests/ui/ui-light-p1-scroll-omnibox-graph.test.mjs):
    // a vertical pan changes only y. Zoom may also trigger a matching scroll event.
    let lastW, lastH, lastX, lastY;
    drawPosition = () => {
      const w = Math.min(miniW, viewW * sx / scale), h = Math.min(miniH, viewH * sy / scale);
      const x = Math.min(miniW - w, scrollLeft * sx / scale), y = Math.min(miniH - h, scrollTop * sy / scale);
      if (w !== lastW) windowRect.setAttribute('width', w);
      if (h !== lastH) windowRect.setAttribute('height', h);
      if (x !== lastX) windowRect.setAttribute('x', x);
      if (y !== lastY) windowRect.setAttribute('y', y);
      lastW = w; lastH = h; lastX = x; lastY = y;
    };
    mini.addEventListener('click', event => {
      const box = mini.getBoundingClientRect();
      setScroll((event.clientX - box.left) / box.width * width * scale - viewW / 2,
        (event.clientY - box.top) / box.height * height * scale - viewH / 2);
    }, sigOpts);
  }
  wrap.append(bar);

  const points = new Map();
  let pinch = 0;
  let last = null;
  let suppressClick = false;
  let multiTouchGesture = false;
  wrap.addEventListener('pointerdown', (e) => {
    if (e.target.closest && e.target.closest('.graph-tools')) {
      if (points.size === 0) { suppressClick = false; multiTouchGesture = false; }
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (points.size === 0) { suppressClick = false; multiTouchGesture = false; }
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size === 1) {
      last = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, moved: false, pointerId: e.pointerId };
      wrap.classList.add('dragging');
      /* No pointer capture yet: capturing on pointerdown retargets the tap's
         click to this wrapper, so tapping a block or function node did
         nothing. Capture only once the pointer really drags (below). */
    } else if (points.size === 2) {
      multiTouchGesture = true;
      pinch = spread(points);
    }
  }, sigOpts);
  wrap.addEventListener('pointermove', (e) => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size >= 2) {
      const now = spread(points);
      if (pinch > 0 && now > 0) {
        const c = centre(points);
        queueZoom(now / pinch, c.x, c.y);
      }
      pinch = now;
      e.preventDefault();
      return;
    }
    if (!last) return;
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    if (!last.moved && Math.abs(e.clientX - last.startX) + Math.abs(e.clientY - last.startY) > 3) {
      last.moved = true;
      try { wrap.setPointerCapture(last.pointerId); } catch { /* pointer already released */ }
    }
    queuePan(-dx, -dy);
    last.x = e.clientX;
    last.y = e.clientY;
    e.preventDefault();
  }, sigOpts);
  const release = (e) => {
    if (!points.has(e.pointerId)) return;
    points.delete(e.pointerId);
    try {
      if (wrap.hasPointerCapture?.(e.pointerId)) wrap.releasePointerCapture(e.pointerId);
    } catch { /* pointer already released */ }
    if (points.size < 2) pinch = 0;
    if (points.size === 1) {
      const [[remainingId, pt]] = points.entries();
      last = { x: pt.x, y: pt.y, startX: pt.x, startY: pt.y, moved: true, pointerId: remainingId };
      return;
    }
    if (!points.size) {
      wrap.classList.remove('dragging');
      suppressClick = !!(last && last.moved) || multiTouchGesture;
      last = null;
    }
  };
  wrap.addEventListener('pointerup', release, sigOpts);
  wrap.addEventListener('pointercancel', release, sigOpts);
  // REG-UI-FLOW-SWIPE (tests/ui/design-refresh.browser.mjs): a touch
  // begins with implicit capture on the SVG child. Its loss event bubbles
  // when capture moves to the wrapper, 10px into a 260px drag.
  wrap.addEventListener('lostpointercapture', (event) => {
    if (event.target === wrap) release(event);
  }, sigOpts);
  wrap.addEventListener('click', (e) => {
    if (e.target?.closest?.('.graph-tools')) {
      suppressClick = false;
      return;
    }
    if (suppressClick) {
      suppressClick = false;
      e.stopPropagation();
      e.preventDefault();
    }
  }, clickCaptureOpts);

  wrap.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      if (e.deltaY !== 0) queueZoom(e.deltaY > 0 ? 0.9 : 1.1, e.clientX, e.clientY);
      e.preventDefault();
      return;
    }
    /* Nothing to scroll vertically here: let the page take a vertical wheel. */
    if (isFitsY() && Math.abs(e.deltaY) > Math.abs(e.deltaX)) return;
    queuePan(e.deltaX, e.deltaY);
    e.preventDefault();
  }, wheelOpts);
  wrap.addEventListener('scroll', () => {
    // Placing the opening view scrolls too; only another position is a pan.
    if (opened && (Math.abs(wrap.scrollLeft - scrollLeft) > 2 || Math.abs(wrap.scrollTop - scrollTop) > 2)) {
      opened = false;
      autoFit = false;
    }
    scrollLeft = wrap.scrollLeft;
    scrollTop = wrap.scrollTop;
    remember();
  }, ac ? { passive: true, signal: ac.signal } : { passive: true });

  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (!wrap.isConnected) return;
      const oldW = viewW, oldH = viewH;
      readView();
      if (!viewW) return; // hidden (e.g. its route is hidden): keep the last view
      const resized = oldW !== viewW || oldH !== viewH;
      if (opened && resized) { openView(); return; }
      if (autoFit && resized) { fit(true); return; }
      syncFits();
      drawPosition();
      /* Shown again after being hidden: a hidden scroller forgets its offset. */
      if (!oldW && (scrollLeft || scrollTop)) {
        wrap.scrollLeft = scrollLeft;
        wrap.scrollTop = scrollTop;
      }
    });
    resizeObserver.observe(wrap);
  }

  fitRafId = requestAnimationFrame(() => {
    fitRafId = 0;
    initialView();
  });
  const dispose = () => {
    ac?.abort();
    resizeObserver?.disconnect?.();
    resizeObserver = null;
    points.clear();
    pinch = 0;
    last = null;
    suppressClick = false;
    multiTouchGesture = false;
    wrap.classList.remove('dragging');
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (fitRafId) {
      cancelAnimationFrame(fitRafId);
      fitRafId = 0;
    }
    pendingZoom = null;
    pendingPanX = 0;
    pendingPanY = 0;
  };
  return { apply, fit, zoomTo, dispose };
}

function spread(points) {
  const p = Array.from(points.values());
  if (p.length < 2) return 0;
  return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
}

function centre(points) {
  const p = Array.from(points.values());
  return { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
}

/** 図の下に置く凡例。線の意味を、色だけに頼らせない。 */
export function graphLegend(kind) {
  const wrap = document.createElement('div');
  wrap.className = 'graph-legend';
  const add = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.append(document.createElement('i'));
    s.append(document.createTextNode(text));
    wrap.append(s);
  };
  if (kind === 'call') {
    add('lg-call', pick('呼び出しの向き（上が呼び出し元・下が呼び出し先）', 'Call direction (caller above, callee below)'));
  } else {
    add('lg-true', pick('条件が成り立つとき', 'When condition is true'));
    add('lg-false', pick('成り立たないとき', 'When condition is false'));
    add('lg-back', pick('ここへ戻る（ループ）', 'Loop (back edge)'));
  }
  const tip = document.createElement('span');
  tip.textContent = pick('ドラッグで移動／ピンチ操作で拡大・縮小', 'Drag to pan · pinch to zoom');
  wrap.append(tip);
  return wrap;
}

/* ── モデルから図の材料を作る ──────────────────────────── */

/**
 * 関数 1 つの制御フローグラフ。
 * @param {object} model  Semantic Model
 * @param {{
 *   rowOfAddress?: (address: bigint) => number | null,
 *   isPatched?: ((address: bigint) => boolean) | null,
 *   text?: (instruction: object) => string,
 *   onNode?: (block: object, address: bigint) => void
 * }} [opts]
 */
export function cfgGraph(model, opts) {
  const o = opts || {};
  const blocks = model.basicBlocks || [];
  const byRow = new Map();
  for (const i of model.instructions) byRow.set(i.row, i);

  let blocksSorted = true;
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i].startRow < blocks[i - 1].startRow || blocks[i].startRow <= blocks[i - 1].endRow) {
      blocksSorted = false;
      break;
    }
  }
  const nodeOfRow = (row) => {
    if (blocksSorted) {
      let lo = 0, hi = blocks.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const b = blocks[mid];
        if (row < b.startRow) hi = mid - 1;
        else if (row > b.endRow) lo = mid + 1;
        else return b.index;
      }
      return -1;
    }
    for (const b of blocks) if (row >= b.startRow && row <= b.endRow) return b.index;
    return -1;
  };

  const nodes = blocks.map((b) => {
    const lines = [];
    let patched = false;
    for (const r of b.rows) {
      const insn = byRow.get(r);
      if (!insn) continue;
      if (o.isPatched?.(insn.address)) patched = true;
      lines.push(o.text ? o.text(insn) : (insn.mnemonic + ' ' + insn.operands).trim());
    }
    const addr = byRow.get(b.startRow) ? byRow.get(b.startRow).address : null;
    return {
      id: b.index,
      title: (addr != null ? '0x' + addr.toString(16).toUpperCase() : '#' + b.index) +
        (b.isLoopHeader ? pick('  ↺ ループの先頭', '  ↺ loop start') : '') +
        (patched ? pick(' · 書き換え済み', ' · Patched') : ''),
      lines,
      kind: b.isLoopHeader ? 'loop' : (b.index === 0 ? 'entry' : ''),
      addr,
      onTap: o.onNode && addr != null ? () => o.onNode(b, addr) : null,
    };
  });

  const edges = [];
  const backEdges = new Set((model.backEdges || []).map((e) => `${e.from}:${e.to}`));
  const blockByIndex = new Map(blocks.map((b) => [b.index, b]));
  const isBackEdge = (fromBlock, toBlock, terminalRow) => {
    if (toBlock == null || toBlock < 0) return false;
    const target = blockByIndex.get(toBlock);
    return !!target && backEdges.has(`${terminalRow}:${target.startRow}`);
  };
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    let last = null;
    for (let ri = b.rows.length - 1; ri >= 0; ri--) {
      const insn = byRow.get(b.rows[ri]);
      if (insn && !insn.data) { last = insn; break; }
    }
    if (!last) continue;
    const base = (last.mnemonic || '').toLowerCase();
    if (last.isReturn || last.isTailCall) continue;
    const targetRow = last.branchTarget != null && o.rowOfAddress ? o.rowOfAddress(last.branchTarget) : null;
    const ti = targetRow != null ? nodeOfRow(targetRow) : -1;
    const next = bi + 1 < blocks.length ? blocks[bi + 1].index : null;

    if (last.isConditional || /^(cbz|cbnz|tbz|tbnz)$/.test(base) || /^b\./.test(base)) {
      if (ti >= 0) edges.push({ from: b.index, to: ti, kind: isBackEdge(b.index, ti, last.row) ? 'back' : 'true', label: pick('成り立つ', 'true') });
      if (next != null) edges.push({ from: b.index, to: next, kind: 'false', label: pick('成り立たない', 'false') });
      continue;
    }
    if (base === 'b') {
      if (ti >= 0) edges.push({ from: b.index, to: ti, kind: isBackEdge(b.index, ti, last.row) ? 'back' : 'jump' });
      continue;
    }
    if (next != null) edges.push({ from: b.index, to: next, kind: 'jump' });
  }
  return { nodes, edges };
}

/**
 * 呼び出しグラフ。中心の関数から、呼ぶ側（上）と呼ばれる側（下）へ広げる。
 * @param {object} program ProgramIndex
 * @param {object} symbols SymbolIndex
 * @param {BigInt} addr 中心の関数
 * @param {{
 *   depth?: number | string, limit?: number,
 *   label?: (addr: bigint) => string,
 *   siteLabel?: (addr: bigint) => string,
 *   rootRange?: {start: bigint, end: bigint} | null,
 *   onNode?: (addr: bigint) => void
 * }} opts
 */
export function callGraph(program, symbols, addr, opts) {
  const o = opts || {};
  const depth = o.depth != null ? Math.max(0, Number(o.depth) || 0) : 1;
  const limit = o.limit ?? 8;
  const label = o.label || ((a) => (symbols && symbols.nameAt(a)) || 'sub_' + a.toString(16).toUpperCase());

  const nodes = [];
  const edges = [];
  const seen = new Map();
  const seenEdges = new Set();
  const idOf = (a) => a.toString();

  /* #5481: a self-recursive function observes the same A->A relation from both
     the caller and callee traversals; the edge set is deduped so one logical
     call edge is published once. */
  const addEdge = (from, to, kind, count = 1) => {
    const key = `${from}\u0000${to}\u0000${kind}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edges.push(count > 1 ? { from, to, kind, count } : { from, to, kind });
  };

  const siteLabel = o.siteLabel || label;
  const add = (a, kind, isSite = false) => {
    const id = idOf(a);
    if (seen.has(id)) return id;
    seen.set(id, true);
    nodes.push({
      id, title: null, lines: [isSite ? siteLabel(a) : label(a)], kind,
      addr: a,
      onTap: o.onNode ? () => o.onNode(a) : null,
    });
    return id;
  };

  add(addr, 'entry');

  let frontier = [addr];
  const expandedCallers = new Set([idOf(addr)]);
  for (let d = 0; d < depth; d++) {
    const next = [];
    for (const a of frontier) {
      const callers = program ? program.callersOf(a, limit) : [];
      for (const c of callers) {
        // When the caller's function start is unknown (for example the last
        // function in a file without size information), keep the call site as
        // the node instead of dropping the caller: the Callers list below the
        // graph shows it, so the graph must not claim there is none. A call
        // site is not a function, so it is not expanded further.
        const known = c.addr != null;
        const start = known ? c.addr : c.site;
        if (start == null) continue;
        const startId = add(start, 'caller', !known);
        addEdge(startId, idOf(a), c.candidate || c.confidence === 'candidate' ? 'candidate-call' : 'call');
        if (known && !expandedCallers.has(startId)) {
          expandedCallers.add(startId);
          next.push(start);
        }
      }
    }
    frontier = next;
  }

  frontier = [addr];
  const expandedCallees = new Set([idOf(addr)]);
  for (let d = 0; d < depth; d++) {
    const next = [];
    for (const a of frontier) {
      // A verified end for this view is local to the root, never its neighbours.
      const range = a === addr && o.rootRange?.start === addr
        ? o.rootRange : program ? program.functionRange(a) : null;
      if (!range) continue;
      const callees = program.calleesOf(range.start, range.end, limit) || [];
      for (const c of callees) {
        const target = c.addr;
        if (target == null) continue;
        const targetId = add(target, 'callee');
        addEdge(idOf(a), targetId, 'call', c.count);
        if (!expandedCallees.has(targetId)) {
          expandedCallees.add(targetId);
          next.push(target);
        }
      }
    }
    frontier = next;
  }
  return { nodes, edges };
}
