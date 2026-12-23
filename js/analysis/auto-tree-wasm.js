// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';
import { address, lexical, ordered, resolveSites } from './auto-structure-wasm.js';

function call(input, op, n = 0, m = 0, flags = 0, length = input.length) {
  return requireAutoBatch('auto_tree.' + op, 'hex_auto_tree', input.byteLength, (run, memory, ptr) => {
    const data = new Uint32Array(memory, ptr, input.length);
    data.set(input);
    if (run(ptr, input.byteLength, op, n, m, flags) !== 0) return null;
    return data.slice(0, length);
  });
}

function policy(o) {
  const header = new Uint32Array(12);
  new Float64Array(header.buffer).set([o.maxNodes, o.maxDepth, o.maxFunctions]
    .map(x => typeof x === 'number' ? x : NaN));
  const out = call(header, 7);
  return { maxNodes: out[6], maxDepth: out[7], maxFunctions: out[8] };
}

function transform(values, mode, dictionary = '', depth = 32) {
  const result = [];
  for (let start = 0; start < values.length;) {
    let stop = start, size = dictionary.length;
    while (stop < values.length && stop - start < 8192 && size < 180000) size += values[stop++].length;
    const chunk = [dictionary, ...values.slice(start, stop)];
    const n = chunk.length;
    const input = new Uint32Array(4 * n + Math.ceil(3 * size / 2));
    const data = new Uint16Array(input.buffer, 8 * n);
    let at = 0;
    for (let i = 0; i < n; ++i) {
      const s = chunk[i];
      input[2 * i] = s.length;
      for (let j = 0; j < s.length; ++j) data[at + j] = s.charCodeAt(j);
      at += 3 * s.length + 4;
    }
    const out = call(input, 1, n, mode, depth);
    const text = new Uint16Array(out.buffer, 8 * n);
    at = 3 * dictionary.length + 4;
    for (let i = 1; i < n; ++i) {
      const first = at + chunk[i].length, end = first + out[2 * i + 1];
      let value = '';
      for (let k = first; k < end; k += 8192)
        value += String.fromCharCode(...text.subarray(k, Math.min(end, k + 8192)));
      result.push(value);
      at += 3 * chunk[i].length + 4;
    }
    start = stop;
  }
  return result;
}

function split(name, depth, swift = false) {
  if (typeof name !== 'string') return [];
  const wire = transform([name], Number(swift), '', depth)[0];
  return wire ? wire.split('\0') : [];
}

function common(names, depth) {
  const parts = names.map(name => split(name, depth));
  const ids = new Map();
  const data = [0];
  for (const group of parts) {
    data.push(group.length);
    for (const part of group) {
      if (!ids.has(part)) ids.set(part, ids.size);
      data.push(ids.get(part));
    }
  }
  const out = call(Uint32Array.from(data), 5, parts.length);
  return parts[0]?.slice(0, out[0]) ?? [];
}

function anchor(raw) {
  return transform([raw], 3)[0];
}

function matches(patterns, texts) {
  const dictionary = encodeLexicon(patterns.map((re, id) => [7, id, re]));
  return scanLexicon(dictionary, texts, 18);
}

function roles(ctx, addrs, patterns, generic, read) {
  const { stringsMap, apisMap, folders, path, assign } = ctx;
  const names = Object.keys(patterns);
  for (let base = 0; base < addrs.length; base += 4096) {
    const targets = [], strings = [], texts = [], ids = [];
    const end = Math.min(base + 4096, addrs.length);
    for (let i = base; i < end; ++i) {
      const va = addrs[i];
      if (folders.has(va)) continue;
      const labels = read(stringsMap.get(va)), apis = read(apisMap.get(va));
      if (!labels.length && !apis.length) continue;
      for (const text of labels) { texts.push(text); strings.push(text); ids.push(targets.length); }
      for (const text of apis) { texts.push(text); strings.push(''); ids.push(targets.length); }
      targets.push(va);
    }
    if (!targets.length) continue;
    const input = new Uint32Array(3 * texts.length + targets.length * 9);
    const modules = transform(strings, 2, Array.from(generic).join('|'));
    const handles = new Map([['', 0]]);
    for (let j = 0; j < texts.length; ++j) {
      const mod = modules[j];
      if (!handles.has(mod)) handles.set(mod, handles.size);
      input[3 * j] = ids[j];
      input[3 * j + 1] = handles.get(mod);
    }
    for (const hit of matches(Object.values(patterns), transform(texts, 4)))
      input[3 * hit.index + 2] |= 1 << hit.id;
    const result = call(input, 2, texts.length, targets.length);
    const labels = Array.from(handles.keys());
    targets.forEach((va, i) => {
      const p = 3 * texts.length + i * 9;
      const mod = labels[result[p]], role = names[result[p + 8] - 1];
      if (mod && assign(va, path(['Modules', mod], 'namespace', 'source-path', 'high'), 2)) return;
      if (role) assign(va, path(['Roles', role], 'role', 'api-role', 'medium'), 2);
    });
  }
}

function sortedVas(iterable) {
  const rows = ordered(Array.from(iterable, va => ({ va })));
  const values = new BigUint64Array(rows.buffer, rows.byteOffset, rows.length / 2);
  const out = [];
  for (let i = 0; i < values.length; i += 4) out.push(values[i]);
  return out;
}

// CSR nodes retain their original ordering. Map adapters instead enumerate
// by address. Finish the entire wave before publishing its assignments.
function propagate(ctx, addrs, handles) {
  const { graph, callers, addrSet, assign, folders, state, child } = ctx;
  const { nodes, allNodes } = state;
  const targets = callers ? addrs : graph.nodes;
  const sourceIds = new Map(), incoming = new Map();
  if (!callers) {
    const { edgeSrc, edgeDst } = graph;
    for (let i = 0, n = Math.min(edgeSrc.length, edgeDst.length); i < n; ++i) {
      const dst = edgeDst[i], src = edgeSrc[i];
      if (src === dst || targets[src] == null || targets[dst] == null) continue;
      if (!incoming.has(dst)) incoming.set(dst, []);
      incoming.get(dst).push(src);
    }
  }
  for (let hop = 0; hop < 2; ++hop) {
    const next = [];
    for (let base = 0; base < targets.length; base += 4096) {
      const keys = [], rows = [], edges = [];
      for (let i = base; i < Math.min(targets.length, base + 4096); ++i) {
        const va = address(targets[i]);
        const list = callers ? callers.get(va) : incoming.get(i);
        if (!list || va == null) continue;
        keys.push(va);
        rows.push(edges.length / 2, list.length ?? list.size, Number(!addrSet.has(va) || folders.has(va)), 0);
        for (const src of list) {
          const from = callers ? src : address(targets[src]);
          if (callers && !sourceIds.has(from)) sourceIds.set(from, sourceIds.size);
          const id = folders.get(from), node = nodes.get(id);
          edges.push(callers ? sourceIds.get(from) : src, handles.get(node?.kind === 'helpers' ? node.parentId : id) || 0);
        }
      }
      if (!keys.length) continue;
      const table = new Uint32Array(rows.length + edges.length);
      table.set(rows);
      table.set(edges, rows.length);
      const result = call(table, 3, keys.length, edges.length / 2, 0, rows.length);
      keys.forEach((va, i) => { if (result[4 * i + 3]) next.push([va, result[4 * i + 3]]); });
    }
    if (!next.length) break;
    for (const [va, parent] of next) {
      const index = child(state, parent, 'helpers', true, 'helpers', 'callgraph', 'medium');
      if (index < 0) continue;
      handles.set(allNodes[index].id, index);
      assign(va, allNodes[index].id, 3);
    }
  }
}

const KIND = ['', 'class', 'namespace', 'helpers', 'role', 'unclassified', 'root'];
const SOURCE = ['', 'cxx-rtti', 'objc', 'swift', 'api-role', 'callgraph', 'source-path', 'unclassified'];

function locality(ctx, addrs, handles) {
  const { folders, state, generic, assign } = ctx;
  // Retain enough addresses on both sides to resolve a gap straddling a
  // window. Publish assignments from the central window only.
  for (let base = 0; base < addrs.length; base += 4096) {
    const first = Math.max(0, base - 65), stop = Math.min(addrs.length, base + 4096 + 65);
    const n = stop - first, rows = new Uint32Array(6 * n), path = [];
    const va = new BigUint64Array(rows.buffer);
    for (let i = 0; i < n; ++i) {
      const key = addrs[first + i];
      va[3 * i] = key;
      rows[6 * i + 2] = path.length / 5;
      let node = ctx.vaLocalityByAddr.has(key) ? null : state.nodes.get(folders.get(key));
      while (node?.parentId) {
        path.push(handles.get(node.id), KIND.indexOf(node.kind), SOURCE.indexOf(node.source),
          Number(generic.has(node.id)), Number(node.label === 'Shared'));
        node = state.nodes.get(node.parentId);
      }
      rows[6 * i + 3] = path.length / 5 - rows[6 * i + 2];
    }
    const input = new Uint32Array(rows.length + path.length);
    input.set(rows);
    input.set(path, rows.length);
    const out = call(input, 4, n, path.length / 5, 0, rows.length);
    for (let i = base; i < Math.min(stop, base + 4096); ++i) {
      const p = 6 * (i - first), target = out[p + 4];
      if (target) assign(addrs[i], state.allNodes[target].id, 3, out[p + 5]);
    }
  }
}

function place(ctx) {
  const addrs = sortedVas(ctx.addrSet);
  if (ctx.stringsMap.size || ctx.apisMap.size)
    roles(ctx, addrs, ctx.patterns, ctx.directories, ctx.read);
  const handles = new Map(ctx.state.allNodes.map((node, i) => [node.id, i]));
  if (ctx.hasCallgraphEdges) propagate(ctx, addrs, handles);
  if (ctx.tier1Count) locality(ctx, addrs, handles);
  ctx.coCitations();
  return addrs;
}

function finish(nodes, parents, unclassified) {
  const ids = new Map(), table = new Uint32Array(2 * nodes.length);
  const sortRows = [];
  nodes.forEach((node, i) => {
    ids.set(node, i);
    table[2 * i] = ids.get(parents[i]) ?? 0;
    table[2 * i + 1] = node.functionAddrs.length;
    if (node !== unclassified && node.functionAddrs.length > 1) {
      for (const va of node.functionAddrs) sortRows.push({ va, group: i });
      node.functionAddrs.length = 0;
    }
    if (node.childFolderIds.length > 1) node.childFolderIds = lexical(node.childFolderIds);
  });
  const sorted = ordered(sortRows, 4);
  const vas = new BigUint64Array(sorted.buffer, sorted.byteOffset, sorted.length / 2);
  for (let i = 0; i < sorted.length; i += 8) nodes[sorted[i + 2]].functionAddrs.push(vas[i / 2]);
  const out = call(table, 6, nodes.length);
  nodes.forEach((node, i) => { node.functionCount = out[2 * i + 1]; });
}

export const autoTree = Object.freeze({ policy, split, common, anchor, place, finish });
