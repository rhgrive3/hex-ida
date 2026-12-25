// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';
import { address, lexical, ordered, resolveSites, sortedWords } from './auto-structure-wasm.js';

// Full packets are private, single-use allocations and may be reused.
// REG-AUTO-TREE-PREFIX: 17 object-context views can have an odd number
// of trailing function handles. Return the exact header buffer so its
// Float64 scores remain readable (tests/wasm-auto-tree.test.mjs).
function call(input, op, n = 0, m = 0, flags = 0, length = input.length) {
  return requireAutoBatch('auto_tree.' + op, 'hex_auto_tree', input.byteLength, (run, memory, ptr) => {
    const data = new Uint32Array(memory, ptr, input.length);
    data.set(input);
    if (run(ptr, input.byteLength, op, n, m, flags) !== 0) return null;
    if (length !== input.length) return data.slice(0, length);
    input.set(data);
    return input;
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
      // Trimming never substitutes units. Keep the original JS string
      // when WASM reports the complete span, including lone surrogates.
      let value = '';
      if (mode === 15 && end - first === chunk[i].length) value = chunk[i];
      else for (let k = first; k < end; k += 8192)
        value += String.fromCharCode.apply(null, text.subarray(k, Math.min(end, k + 8192)));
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
  const parts = transform(names.map(name => typeof name === 'string' ? name : ''), 0, '', depth)
    .map(wire => wire ? wire.split('\0') : []);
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
    const roleMasks = matchMasks(Object.values(patterns), transform(texts, 4));
    for (let j = 0; j < texts.length; ++j) input[3 * j + 2] = roleMasks[j];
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
  const keys = Array.from(iterable);
  // A compact VA column needs only 16 bytes per key including scratch.
  // Larger sets retain the stable external merge and its bounded windows.
  if (!keys.length) return keys;
  if (keys.length <= 262144) {
    const values = new BigUint64Array(keys);
    return requireAutoBatch('auto_structure.20', 'hex_auto_structure', values.byteLength * 2, (run, memory, ptr) => {
      const rows = new BigUint64Array(memory, ptr, keys.length);
      rows.set(values);
      if (run(ptr, values.byteLength * 2, 20, keys.length, 0, 0)) return null;
      return Array.from(rows);
    });
  }
  const rows = ordered(keys.map(va => ({ va })));
  const values = new BigUint64Array(rows.buffer, rows.byteOffset, rows.length / 2);
  const out = [];
  for (let i = 0; i < values.length; i += 4) out.push(values[i]);
  return out;
}

// The program index uses up to 262144 nodes. Snapshot the source and
// destination columns a block at a time before borrowing scratch. Carry
// caller ids across block boundaries, working on disjoint target windows.
function csrWaves(ctx, handles) {
  const { graph, addrSet, state, child, assign } = ctx;
  const targets = Array.from(graph.nodes);
  const n = targets.length, m = Math.min(graph.edgeSrc.length, graph.edgeDst.length);
  if (!n || !m) return;
  const winners = new Uint32Array(n);
  const limit = Math.min(m, 98304);
  const packet = new Uint32Array(2 + n + 17 * Math.min(n, 32768) + 2 * limit);
  const labels = packet.subarray(2, 2 + n);
  for (let hop = 0; hop < 2; ++hop) {
    // The folder tree already holds the inverse mapping. Reading its
    // address lists avoids materializing lazy RTTI objects per call site.
    const parents = new Map();
    for (const node of state.allNodes) {
      const key = handles.get(node.kind === 'helpers' ? node.parentId : node.id);
      for (const va of node.functionAddrs) parents.set(va, key);
    }
    for (let i = 0; i < n; ++i)
      labels[i] = parents.get(targets[i]) ?? (addrSet.has(targets[i]) ? 0 : 0xffffffff);
    for (let first = 0; first < n; first += 32768) {
      const count = Math.min(n - first, 32768);
      const header = 2 + n + count * 17;
      packet[0] = first;
      packet[1] = count;
      for (let j = 0; j < m; j += limit) {
        const end = Math.min(j + limit, m);
        packet.set(graph.edgeSrc.subarray(j, end), header);
        packet.set(graph.edgeDst.subarray(j, end), header + end - j);
        const bytes = (header + 2 * (end - j)) * 4;
        requireAutoBatch('auto_tree.20', 'hex_auto_tree', bytes, (run, memory, ptr) => {
          const data = new Uint32Array(memory, ptr, bytes / 4);
          data.set(packet.subarray(0, data.length));
          if (run(ptr, bytes, 20, n, end - j, Number(!j) | (end === m ? 2 : 0))) return null;
          if (end === m) winners.set(data.subarray(2 + n, 2 + n + count), first);
          else packet.set(data.subarray(2 + n, header), 2 + n);
          return true;
        });
      }
    }
    let changed = false;
    for (let i = 0; i < n; ++i) {
      if (!winners[i]) continue;
      const index = child(state, winners[i], 'helpers', true, 'helpers', 'callgraph', 'medium');
      if (index < 0) continue;
      handles.set(state.allNodes[index].id, index);
      if (assign(targets[i], state.allNodes[index].id, 3)) changed = true;
    }
    if (!changed) break;
  }
}

// CSR nodes retain their original ordering. Map adapters instead enumerate
// by address. Finish the entire wave before publishing its assignments.
function propagate(ctx, addrs, handles) {
  const { graph, callers, addrSet, assign, folders, state, child } = ctx;
  const { nodes, allNodes } = state;
  if (!callers && graph.nodes instanceof BigUint64Array && graph.nodes.length <= 262144 &&
      graph.edgeSrc instanceof Uint32Array && graph.edgeDst instanceof Uint32Array)
    return csrWaves(ctx, handles);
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
    if (node.childFolderIds.length > 1) node.childFolderIds = sortedWords(node.childFolderIds);
  });
  const sorted = ordered(sortRows, 4);
  const vas = new BigUint64Array(sorted.buffer, sorted.byteOffset, sorted.length / 2);
  for (let i = 0; i < sorted.length; i += 8) nodes[sorted[i + 2]].functionAddrs.push(vas[i / 2]);
  const out = call(table, 6, nodes.length);
  nodes.forEach((node, i) => { node.functionCount = out[2 * i + 1]; });
}

export const autoTree = Object.freeze({ policy, split, common, anchor, place, finish, semantic, unified, preferenceGate, preferenceScores });

// Host references (metadata objects, string values, BigInt addresses) stay
// in the caller's table. A zero handle denotes an absent value.
function dictionary() {
  const values = [null], keys = new Map();
  function id(text) {
    if (typeof text !== 'string' || !text) return 0;
    if (!keys.has(text)) { keys.set(text, values.length); values.push(text); }
    return keys.get(text);
  }
  return { id, values };
}

function selectLabels(groups, mode) {
  const width = 4 + [24, 12, 12, 8, 16][mode], results = [];
  for (let base = 0; base < groups.length;) {
    const names = dictionary();
    let count = 0, units = 0;
    while (count < 2048 && base + count < groups.length && units < 180000) {
      const [excluded, candidates] = groups[base + count++];
      units += excluded.length + candidates.length;
    }
    const header = count * width;
    const ids = [], input = new Uint32Array(header);
    for (let i = 0; i < count; ++i) {
      const [excluded, candidates] = groups[base + i];
      input[i * width] = ids.length;
      input[i * width + 1] = excluded.length;
      input[i * width + 2] = candidates.length;
      for (const text of excluded) ids.push(names.id(text));
      for (const text of candidates) ids.push(names.id(text));
    }
    const block = new Uint32Array(header + ids.length);
    block.set(input);
    block.set(ids, header);
    const out = call(block, 10, count, ids.length, mode, header);
    for (let i = 0; i < count; ++i) {
      const start = i * width + 4;
      results.push(Array.from(out.subarray(start, start + out[start - 1]), h => names.values[h]));
    }
    base += count;
  }
  return results;
}

function metadata(unified, rtti, raw, tags) {
  const keys = new Set(raw.keys()), names = dictionary();
  const tagIds = new Map(Array.from(tags, (name, i) => [name, i + 1]));
  for (const va of unified.keys()) keys.add(va);
  for (const va of rtti.keys()) keys.add(va);
  const addresses = Array.from(keys), records = new Map(), xrefs = new Map();
  for (let base = 0; base < keys.size; base += 8192) {
    const n = Math.min(keys.size - base, 8192), input = new Uint32Array(n * 16), group = [];
    const tagRows = [];
    for (let i = 0; i < n; ++i) {
      const va = addresses[base + i], x = raw.get(va), p = i * 16;
      const refs = [unified.get(va), rtti.get(va), x?.cxxClass];
      group.push(refs);
      input[p] = names.id(refs[0]?.className);
      input[p + 1] = names.id(refs[1]?.primaryOwner);
      input[p + 2] = names.id(refs[2]?.primaryOwner);
      for (let j = 0; j < 3; ++j) {
        input[p + 3 + j] = Number(Number.isInteger(refs[j]?.slotIndex)) |
          (Number(Array.isArray(refs[j]?.sharedOwners)) << 1);
        input[p + 6 + j] = Number(!!refs[j]?.isShared);
      }
      tagRows.push(Array.isArray(x?.tags) ? x.tags : []);
      input[p + 10] = Number(!!x && !!unified._hasCompleteOwnerAndSlot?.(va));
      input[p + 11] = Number(!!refs[2]);
    }
    anyMatch(tagRows, tagIds).forEach((hit, i) => { input[i * 16 + 9] = hit; });
    const out = call(input, 8, n);
    for (let i = 0; i < n; ++i) {
      const va = addresses[base + i], p = i * 16, refs = group[i];
      const record = {
        owner: names.values[out[p + 12]], slot: refs[out[p + 13] - 1]?.slotIndex ?? null,
        shared: !!out[p + 14], write: !!out[p + 9],
        sharedOwners: refs[out[p + 10] - 1]?.sharedOwners ?? [],
      };
      records.set(va, record);
      if (out[p + 15]) xrefs.set(va, record);
    }
  }
  return { records, xrefs };
}

// The program index is columnar. Encode each node once and feed its edge
// columns directly to the engine. Aliases use the first index of each VA.
function csrOwners(graph, records, names, trimmed) {
  const { nodes, edgeSrc, edgeDst } = graph;
  const n = nodes.length, m = Math.min(edgeSrc.length, edgeDst.length);
  const result = new Map();
  if (!n || !m) return result;
  const aliases = new Map(), columns = new Uint32Array(2 * n);
  for (let i = 0; i < n; ++i) {
    const va = nodes[i];
    if (!aliases.has(va)) aliases.set(va, i);
    columns[i] = aliases.get(va);
    columns[n + i] = names.id(trimmed.get(records.get(va)?.owner));
  }
  const state = new Uint32Array(10 * n), accepted = [];
  // REG-AUTO-CSR-OWNERS: 65536 edges plus both full node columns
  // and 32768 rows would exceed the 4 MiB scratch limit by one word.
  const width = Math.min(n, 32768), block = Math.min(m, 65535);
  for (let base = 0; base < m; base += block) {
    const count = Math.min(block, m - base);
    const size = 1 + 2 * n + width * 10 + 3 * count;
    const src = edgeSrc.subarray(base, base + count), dst = edgeDst.subarray(base, base + count);
    const order = new Uint32Array(count);
    for (let first = 0; first < n; first += width) {
      const span = Math.min(width, n - first), head = 1 + 2 * n, start = head + 10 * span;
      const rows = state.subarray(first * 10, (first + span) * 10);
      requireAutoBatch('auto_tree.21', 'hex_auto_tree', size * 4, (run, memory, ptr) => {
        const data = new Uint32Array(memory, ptr, size);
        data[0] = first;
        data.set(columns, 1);
        data.set(rows, head);
        data.set(src, start);
        data.set(dst, start + count);
        data.set(order, start + 2 * count);
        if (run(ptr, size * 4, 21, n, count, span)) return null;
        rows.set(data.subarray(head, start));
        order.set(data.subarray(start + 2 * count, start + 3 * count));
        return true;
      });
    }
    for (let i = 0; i < count; ++i) if (order[i]) accepted.push(order[i] - 1);
  }
  for (const index of accepted) {
    const p = index * 10, labels = [];
    for (let j = 0; j < state[p + 1]; ++j) labels.push(names.values[state[p + 2 + j]]);
    result.set(nodes[index], labels);
  }
  return result;
}

// Carry the caller cap and collected names across arbitrarily many windows.
// The output map follows the first *accepted* edge, relevant to maxFunctions.
function callerOwners(graph, records) {
  const result = new Map();
  if (!graph) return result;
  const names = dictionary(), state = new Map();
  const raw = Array.from(new Set(Array.from(records.values(), record => record.owner || '')));
  const labels = transform(raw, 15);
  const trimmed = new Map(raw.map((name, i) => [name, labels[i]]));
  if (!(graph instanceof Map) && graph.nodes instanceof BigUint64Array && graph.nodes.length <= 262144 &&
      graph.edgeSrc instanceof Uint32Array && graph.edgeDst instanceof Uint32Array)
    return csrOwners(graph, records, names, trimmed);
  const keys = new Map(), links = [];
  function flush() {
    if (!links.length) return;
    const size = keys.size * 10, input = new Uint32Array(size + links.length);
    for (const [va, slot] of keys) {
      const prior = state.get(va);
      if (prior) input.set(prior, slot * 10);
    }
    input.set(links, size);
    const out = call(input, 11, keys.size, links.length / 2);
    const addrs = Array.from(keys.keys());
    for (let j = size; j < out.length; j += 2)
      if (out[j + 1]) result.set(addrs[out[j]], null);
    for (const [va, slot] of keys) {
      const p = slot * 10, row = out.subarray(p, p + 10);
      state.set(va, row);
      if (row[1]) result.set(va, Array.from(row.subarray(2, 2 + row[1]), h => names.values[h]));
    }
    keys.clear();
    links.length = 0;
  }
  function write(from, to) {
    if (from == null || to == null || from === to) return;
    if (!keys.has(to)) keys.set(to, keys.size);
    links.push(keys.get(to), names.id(trimmed.get(records.get(from)?.owner)));
    if (links.length >= 32768) flush();
  }
  if (graph instanceof Map) {
    for (const [from, rows] of graph) {
      if (!(Array.isArray(rows) || rows instanceof Set)) continue;
      for (const to of new Set(Array.from(rows, va => address(va)))) write(address(from), to);
    }
  } else if (graph.nodes && graph.edgeSrc && graph.edgeDst) {
    for (let i = 0; i < Math.min(graph.edgeSrc.length, graph.edgeDst.length); ++i)
      write(address(graph.nodes[graph.edgeSrc[i]]), address(graph.nodes[graph.edgeDst[i]]));
  }
  flush();
  return result;
}

function readRmw(o, intervals) {
  const hits = [], sites = [];
  for (const source of [o.rmw, o.x86Rmw]) {
    for (const hit of (Array.isArray(source) ? source : source?.hits ?? [])) {
      if (!hit || typeof hit !== 'object') continue;
      const entry = { va: address(hit.fnVa ?? hit.addr ?? hit.funcVa), hit };
      hits.push(entry);
      if (entry.va == null) {
        const off = address(hit.loadOff ?? hit.storeOff ?? hit.arithOff);
        if (off != null) sites.push({ off, hit: entry });
      }
    }
  }
  resolveSites(sites, { functions: intervals, textVa: o.textVa }, (va, entry) => { entry.va = va; });
  const result = new Map();
  for (let base = 0; base < hits.length; base += 32768) {
    const ids = new Map(), rows = [];
    for (const { va, hit } of hits.slice(base, base + 32768)) {
      if (va == null) continue;
      if (!ids.has(va)) ids.set(va, ids.size);
      rows.push(ids.get(va), Number(!!hit.clamped));
    }
    if (!rows.length) continue;
    const data = new Uint32Array(ids.size * 2 + rows.length);
    for (const [va, i] of ids) {
      data[i * 2] = result.get(va)?.count;
      data[i * 2 + 1] = Number(result.get(va)?.clamped);
    }
    data.set(rows, ids.size * 2);
    const out = call(data, 12, ids.size, rows.length / 2);
    for (const [va, i] of ids) result.set(va, { count: out[i * 2], clamped: !!out[i * 2 + 1] });
  }
  return result;
}

function matchMasks(patterns, texts) {
  if (texts.length > 65536) {
    const result = new Uint32Array(texts.length);
    for (let i = 0; i < texts.length; i += 65536)
      result.set(matchMasks(patterns, texts.slice(i, i + 65536)), i);
    return result;
  }
  const hits = matches(patterns, texts);
  let result = new Uint32Array(texts.length);
  for (let first = 0; first < hits.length; first += 65536) {
    const count = Math.min(hits.length - first, 65536);
    const data = new Uint32Array(result.length + 2 * count);
    data.set(result);
    for (let i = 0; i < count; ++i) {
      const { index, id } = hits[first + i];
      data[result.length + 2 * i] = index;
      data[result.length + 2 * i + 1] = id;
    }
    result = call(data, 23, result.length, count, 0, result.length);
  }
  return result;
}

function masks(patterns, values, subject = false) {
  const indices = new Map();
  for (const text of values) if (!indices.has(text)) indices.set(text, indices.size);
  const texts = Array.from(indices.keys());
  const result = matchMasks(patterns, subject ? transform(texts, 5) : texts);
  return Uint32Array.from(values, value => result[indices.get(value)]);
}

function subjectMasks(dict, inputs) {
  return masks(dict.subjects.map(x => x.re), inputs, true);
}

function enqueueFolders(nodes, enqueue) {
  const batch = [];
  function flush() {
    const input = new Uint32Array(batch.length * 2);
    for (let i = 0; i < batch.length; ++i) {
      input[2 * i] = SOURCE.indexOf(batch[i]?.source);
      input[2 * i + 1] = ['root', 'Unclassified'].indexOf(batch[i]?.id) + 1;
    }
    const out = call(input, 24, batch.length, 0, 0, batch.length);
    for (let i = 0; i < batch.length; ++i)
      if (out[i] && Array.isArray(batch[i]?.functionAddrs)) enqueue(batch[i].functionAddrs);
    batch.length = 0;
  }
  for (const node of nodes.values()) {
    batch.push(node);
    if (batch.length === 16384) flush();
  }
  if (batch.length) flush();
}

// One offset per distinct text. The variable-length dictionary and the
// function spans share a packet. A full row can reference at most 57
// texts with 13 marker patterns each, plus 12 hints (under 1024 words).
function semanticEvidence(rows, markers, namespaces, saves, empty) {
  const data = [0], keys = new Map(), labels = [], types = dictionary();
  const header = new Uint32Array(32 * rows.length);
  function label(text) {
    if (!text) return 0;
    const prior = keys.get(text);
    if (prior) return prior;
    const id = data.length, group = markers.get(text) ?? empty;
    keys.set(text, id);
    labels[id] = text;
    data.push(group.length, types.id(namespaces.get(text)), Number(saves.has(text)));
    for (const item of group) data.push(types.id(item));
    return id;
  }
  for (let i = 0; i < rows.length; ++i) {
    const { owner, own, api, hints, pool } = rows[i], p = 32 * i;
    header[p + 1] = label(owner);
    header[p + 2] = hints.length;
    header[p + 3] = own.length;
    header[p + 4] = api.length;
    header[p + 5] = pool.length;
    let pos = header[p] = data.length;
    data.length += hints.length + own.length + api.length + pool.length;
    for (const text of hints) data[pos++] = types.id(text);
    for (const text of own) data[pos++] = label(text);
    for (const text of api) data[pos++] = label(text);
    for (const text of pool) data[pos++] = label(text);
  }
  const input = new Uint32Array(header.length + data.length);
  input.set(header);
  input.set(data, header.length);
  const out = call(input, 22, rows.length, data.length, 0, header.length);
  for (let i = 0; i < rows.length; ++i) {
    const p = i * 32, row = rows[i];
    row.save = out[p];
    row.siblings = out[p + 6] ? [] : empty;
    row.types = out[p + 7] ? [] : empty;
    for (let j = 0; j < out[p + 6]; ++j) row.siblings.push(labels[out[p + 8 + j]]);
    for (let j = 0; j < out[p + 7]; ++j) row.types.push(types.values[out[p + 20 + j]]);
  }
}

function semantic(o, env) {
  const { unified, rtti, folders, nodes, locality, strings, apis, hints, intervals, dict, view } = env;
  const { maxFunctions } = policy(o);
  const { records, xrefs } = metadata(unified, rtti, env.xrefs, dict.tags);
  const rmw = readRmw(o, intervals);
  const callers = callerOwners(o.callgraph, records);
  const rawPool = new Map();
  for (const [va, list] of strings) {
    const owner = records.get(va)?.owner;
    if (!owner || !list.length) continue;
    if (!rawPool.has(owner)) rawPool.set(owner, []);
    const pool = rawPool.get(owner);
    for (const text of list) pool.push(text);
    // REG-AUTO-POOL: append subsequent windows to the selected prefix.
    // For stable first-unique selection, dropped keys can never re-enter.
    if (pool.length >= 8192) rawPool.set(owner, selectLabels([[[], pool]], 0)[0]);
  }
  const pools = new Map();
  const selected = selectLabels(Array.from(rawPool.values(), list => [[], list]), 0);
  Array.from(rawPool.keys()).forEach((key, i) => pools.set(key, selected[i]));

  const order = new Set();
  function enqueue(keys) {
    for (const va of keys) {
      if (order.size >= maxFunctions) break;
      if (va != null) order.add(va);
    }
  }
  for (const input of [rmw, strings, apis, hints, xrefs, callers]) enqueue(input.keys());
  if (nodes) enqueueFolders(nodes, enqueue);
  enqueue(unified.keys());
  enqueue(rtti.keys());
  if (locality) enqueue(locality.keys());
  const unclassified = nodes?.get('Unclassified')?.functionAddrs;
  const lazy = [];
  if (Array.isArray(unclassified)) {
    for (const va of sortedVas(new Set(unclassified))) {
      if (order.size >= maxFunctions) break;
      if (!order.has(va)) { order.add(va); lazy.push(va); }
    }
  }
  if (order.size < folders.size) enqueue(folders.keys());
  let functionListFallback = false;
  function list(rows) {
    if (!rows?.length) return;
    for (const entry of rows) {
      if (order.size >= maxFunctions) break;
      const va = address(entry?.start ?? entry?.va ?? entry?.addr ?? entry?.address ?? entry);
      if (va != null) order.add(va);
    }
  }
  if (env.hasRmwInput) list(intervals);
  else if (o.functions) {
    if (Array.isArray(o.functions) || ArrayBuffer.isView(o.functions)) list(o.functions);
    else {
      list(o.functions.symbols?.funcs);
      list(o.functions.funcs);
      if (Array.isArray(o.functions.functions)) list(o.functions.functions);
      else if (typeof o.functions.functionList === 'function') {
        try { list(o.functions.functionList(null, maxFunctions)); }
        catch (error) {
          if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
          functionListFallback = true;
        }
      }
    }
  }
  for (const va of lazy) order.delete(va);
  const all = Array.from(order);
  const owners = new Set(), labels = new Set(), paths = new Set(), apiNames = new Set();
  const folderNodes = [];
  for (const va of all) {
    const node = nodes?.get(folders.get(va));
    folderNodes.push(node);
    const owner = records.get(va)?.owner, path = node?.fullPath;
    if (owner) { owners.add(owner); labels.add(owner); }
    if (path) paths.add(path);
    for (const s of strings.get(va) || []) labels.add(s);
    for (const s of apis.get(va) || []) { labels.add(s); apiNames.add(s); }
  }
  for (const owner of owners) for (const s of pools.get(owner) ?? []) labels.add(s);
  const ownerNames = Array.from(owners);
  const segments = transform(ownerNames, 6, Array.from(dict.generic).join('|'));
  const ownerMask = subjectMasks(dict, segments);
  const subjects = new Map(ownerNames.map((name, i) => [name, { raw: segments[i], mask: ownerMask[i] }]));
  const pathNames = Array.from(paths);
  const roleNames = transform(pathNames, 7, Array.from(dict.folderSubjects.keys()).join('|'));
  const roles = new Map(pathNames.map((path, i) => [path, dict.folderSubjects.get(roleNames[i])]));
  const saves = new Map(), apiTexts = Array.from(apiNames);
  for (const hit of matches([dict.purposes[2]], apiTexts)) saves.set(apiTexts[hit.index], hit.index + 1);
  const labelsList = Array.from(labels), markers = new Map(), namespaces = new Map();
  for (const hit of matches(dict.crypto.map(x => x.re), labelsList)) {
    const text = labelsList[hit.index];
    if (!markers.has(text)) markers.set(text, []);
    markers.get(text).push(dict.crypto[hit.id].label ?? hit.term);
    if (hit.id === 0) namespaces.set(text, hit.term);
  }

  const byFunction = new view.Map(view.empty, view.low);
  const totals = new Uint32Array(4);
  totals[0] = lazy.length;
  const medium = new Map();
  const empty = view.empty.ownStrings;
  for (let base = 0; base < all.length; base += 1024) {
    const n = Math.min(all.length - base, 1024), rows = [];
    for (let i = 0; i < n; ++i) {
      const va = all[base + i], rec = records.get(va), owner = rec?.owner;
      rows.push({ va, rec, owner, node: folderNodes[base + i], own: strings.get(va) ?? empty,
        api: apis.get(va) ?? empty, hints: hints.get(va) ?? empty, pool: pools.get(owner) ?? empty,
        mutation: rmw.get(va), callers: callers.get(va) ?? empty, subject: subjects.get(owner) });
    }
    semanticEvidence(rows, markers, namespaces, saves, empty);
    const text = rows.map(x => x.own.join(' ') + ' ' + x.api.join(' '));
    const purposes = masks(dict.purposes, text.concat(rows.map(row => row.siblings.join(' '))));
    const subjectsMask = subjectMasks(dict, text);
    const input = new Uint32Array(4 + n * 24);
    input.set(totals);
    for (let i = 0; i < n; ++i) {
      const { va, rec, own, api, owner, node, types, siblings, mutation, callers, subject, save } = rows[i];
      const local = locality ? locality.has(va) :
        ['va-locality-class', 'va-locality-ns'].includes(o.virtualTree?.getFunctionSource?.(va));
      const p = 4 + i * 24;
      input[p] = Number(!!owner);
      input[p + 1] = SOURCE.indexOf(node?.source || '');
      input[p + 2] = KIND.indexOf(node?.kind);
      input[p + 3] = Number(local);
      input[p + 4] = own.length;
      input[p + 5] = api.length;
      input[p + 6] = types.length;
      input[p + 7] = Number(rec?.write);
      input[p + 8] = mutation?.count ?? 0;
      input[p + 9] = Number(mutation?.clamped);
      input[p + 10] = Number(xrefs.has(va)) | (Number(!!callers.length) << 1);
      input[p + 11] = siblings.length;
      input[p + 12] = purposes[n + i];
      input[p + 13] = purposes[i];
      input[p + 14] = subject?.mask ?? subjectsMask[i];
      input[p + 15] = Number(!!roles.get(node?.fullPath));
      input[p + 20] = save;
      input[p + 23] = Number(rec?.shared);
    }
    const out = call(input, 9, n);
    totals.set(out.subarray(0, 4));
    for (let i = 0; i < n; ++i) {
      const p = 4 + i * 24;
      const { va, rec, own, api, owner, node, types, siblings, mutation, callers: callerOwners } = rows[i];
      const path = node?.fullPath ?? null, confidence = ['low', 'medium', 'high'][out[p + 16]];
      const write = !!out[p + 20], mode = out[p + 10];
      const details = mode ? view.empty : { ownStrings: own, apiCalls: api, siblingStrings: siblings,
        cryptoTypes: types, writesGlobalSingleton: write, callerOwners };
      let naming = mode === 2 && medium.get(owner);
      if (!naming) {
        const actions = [dict.actions[out[p + 17]], dict.actions[out[p + 18]]].filter(Boolean);
        let subject = dict.subjects[out[p + 21] - 1] ?? dict.data;
        if (out[p + 19] === 2) subject = roles.get(path);
        else if (out[p + 19] === 1 && !out[p + 21]) {
          const raw = rows[i].subject?.raw;
          if (raw) subject = { ja: raw, en: view.identifier(raw) };
        }
        naming = view.format(subject, actions, confidence, owner, path, own, siblings,
          api, types, write, mutation, callerOwners, rec?.shared, rec?.sharedOwners ?? empty);
        if (mode === 2) medium.set(owner, naming);
      }
      const slot = out[p + 22] ? null : rec?.slot ?? null;
      byFunction._superSet(va, new view.Card(va, owner ?? null, path, slot, details, naming));
    }
  }
  if (lazy.length) byFunction._unclassifiedAddrs = lazy;
  return { byFunction, stats: {
    totalScored: byFunction.size, highCount: totals[2], mediumCount: totals[1], lowCount: totals[0],
    elapsedMs: Math.round((view.now() - env.started) * 100) / 100,
    ...(functionListFallback ? { functionListFallback: true } : {}),
  } };
}

function unified() {
  const languages = ['', 'symbol', 'swift', 'objc', 'cpp'];
  const policy = call(new Uint32Array(8), 15);
  const queue = [];
  function parts(text, delim) {
    const result = transform([text], delim === '.' ? 9 : 8)[0];
    return result ? result.split('\0') : [];
  }
  function words(raw) {
    const values = Array.isArray(raw) ? Array.from(raw, word => typeof word === 'string' ? word : '') : [];
    return sortedWords(transform(values, 15), true);
  }
  function flush() {
    if (!queue.length) return;
    const keys = new Map(), groups = [], rows = [];
    function write(map, entry, accept) {
      if (!keys.has(map)) keys.set(map, new Map());
      const handles = keys.get(map);
      const va = entry.va;
      if (!handles.has(va)) {
        handles.set(va, groups.length);
        groups.push({ map, va, value: map.get(va) });
      }
      rows.push({ key: handles.get(va), entry, accept });
    }
    for (const entry of queue) {
      if (!entry.rec.methodsByAddr) entry.rec.methodsByAddr = new Map();
      write(entry.rec.methodsByAddr, entry, true);
      write(entry.map, entry, entry.primary);
    }
    const data = new Uint32Array(rows.length * 10 + groups.length * 4);
    const numbers = new Float64Array(data.buffer);
    groups.forEach(({ value }, i) => {
      const pos = rows.length * 10 + i * 4;
      data[pos] = value ? languages.indexOf(value.language) : 0;
      data[pos + 1] = Number(value?.methodName != null);
      data[pos + 2] = Number(value?.slotIndex != null);
      data[pos + 3] = Number(value?.isShared);
    });
    rows.forEach(({ key, entry, accept }, i) => {
      const p = i * 10;
      numbers[i * 5] = typeof entry.slot === 'number' ? entry.slot : NaN;
      data[p + 2] = key;
      data[p + 3] = languages.indexOf(entry.rec.language);
      data[p + 4] = Number(!!entry.name);
      data[p + 5] = Number(entry.shared);
      data[p + 6] = entry.owners.length;
      data[p + 7] = Number(accept);
    });
    const out = call(data, 13, rows.length, groups.length);
    rows.forEach(({ key, entry }, i) => {
      const mask = out[i * 10 + 8];
      if (!(mask & 23)) return;
      const slot = groups[key], previous = slot.value, cls = entry.rec;
      const owners = previous?.sharedOwners ?? [];
      const value = {
        fnVa: entry.va, classId: mask & 1 ? cls.id : previous.classId,
        className: mask & 1 ? cls.className : previous.className,
        language: mask & 1 ? cls.language : previous.language,
        methodName: mask & 2 ? entry.name : previous?.methodName ?? null,
        slotIndex: mask & 4 ? entry.slot : previous?.slotIndex ?? null,
        isShared: mask & 16 ? !!(mask & 8) : previous.isShared,
        sharedOwners: mask & 32 ? sortedWords([...owners, ...entry.owners], true) : owners,
      };
      slot.value = value;
      slot.map.set(entry.va, value);
    });
    queue.length = 0;
  }
  function register(map, rec, va, name, slot, shared, owners, primary) {
    queue.push({ map, rec, va, name, slot, shared, owners, primary });
    if (queue.length === 4096) flush();
  }
  function backing(links, getClass) {
    const pending = [], incomplete = new Set();
    let total = 0;
    function drain() {
      if (!pending.length) return;
      const input = new Uint32Array(2 + pending.length * 8);
      input[0] = total;
      const slots = new Float64Array(input.buffer);
      const names = transform(pending.map(row => row.name), 15);
      pending.forEach((entry, i) => {
        const { slot, shared, owners, vtable } = entry;
        const rec = entry.rec = names[i] ? getClass(names[i]) : null;
        slots[1 + i * 4] = typeof slot === 'number' ? slot : NaN;
        const pos = 2 + 8 * i;
        input[pos + 2] = Number(!!rec);
        input[pos + 3] = Number(shared);
        input[pos + 4] = owners?.length ? words(owners).length : 0;
        input[pos + 5] = Number(vtable);
        input[pos + 6] = Number(!!rec?._lazyCxxClsList);
      });
      const out = call(input, 14, pending.length);
      total = out[0];
      pending.forEach(({ va, rec, slot, shared, owners }, i) => {
        const flags = out[9 + i * 8];
        if (flags & 1) incomplete.add(va);
        if (flags & 2) {
          if (!rec._lazyExtraCxx) rec._lazyExtraCxx = [];
          rec._lazyExtraCxx.push({ fnVa: va, slotIndex: slot, isShared: shared, sharedOwners: owners });
        }
      });
      pending.length = 0;
    }
    links._forEachPrimaryDetailed((va, name, _, slot, shared, owners, vtable) => {
      pending.push({ va, name: typeof name === 'string' ? name : '', slot, shared, owners, vtable });
      if (pending.length === 8192) drain();
    });
    drain();
    return { total, incomplete: incomplete.size ? incomplete : null };
  }
  function symbols(entries, visit) {
    const text = transform(entries.map(row => row.name), 10);
    text.forEach((value, i) => {
      if (!value) return;
      const [cls, method] = value.slice(1).split('\0');
      visit(entries[i].va, value[0] === 'o' ? 'objc' : 'symbol', cls, method);
    });
  }
  function stats(classes, partial) {
    const data = new Uint32Array(classes.length + 8);
    data[1] = partial.length;
    classes.forEach((cls, i) => { data[i + 8] = languages.indexOf(cls.language); });
    const out = call(data, 15, classes.length);
    return { completeness: out[0] ? 'complete' : 'partial', swiftClasses: out[2], objcClasses: out[3], cppClasses: out[4] };
  }
  function sortedMethods(map) {
    return sortedVas(map.keys()).map(va => map.get(va));
  }
  return { parts, words, sortedWords, sortedMethods, register, flush, backing, symbols, stats, symbolLimit: policy[5] };
}

function preferenceGate(policy, local, goal) {
  const rows = Array.isArray(local?.candidates) ? local.candidates : [];
  const input = new Uint32Array(8 + Math.min(rows.length, 401));
  input[0] = ['legacy', 'object-context-v4'].indexOf(policy) + 1;
  input[1] = ['confirmed', 'likely'].indexOf(local?.verdict) + 1;
  input[2] = Number(!!goal?.expects?.store);
  input[3] = ['increase', 'decrease', 'set'].indexOf(goal?.query?.action) + 1;
  for (let i = 8; i < input.length; ++i) {
    const candidate = rows[i - 8];
    input[i] = Number(candidate?.source === 'cxx') + 2 * Number(candidate?.anonymous === true)
      + 4 * Number(!!candidate?.askedByName);
  }
  const result = call(input, 16, input.length - 8);
  return { eligible: !!result[4], store: !!result[5] };
}

function demangle(name) {
  const bytes = new TextEncoder().encode(name);
  return requireAutoBatch('auto_tree.cxx', 'hex_demangle_symbol', bytes.length + 16388, (fn, memory, ptr) => {
    const start = ptr + 4, dest = start + bytes.length;
    new Uint8Array(memory, start, bytes.length).set(bytes);
    const status = fn(start, bytes.length, dest, 16384, ptr);
    // Unrecognized or over-limit names retain their literal binary spelling.
    if (status !== 0) return name;
    const size = new Uint32Array(memory, ptr, 1)[0];
    return size < 16384 ? new TextDecoder().decode(new Uint8Array(memory, dest, size)) : null;
  });
}

function queryTerms(query, labels, mode) {
  const [asked, ...terms] = transform([String(query ?? ''), ...labels], mode);
  const keys = dictionary();
  for (const word of asked.split('\0')) keys.id(word);
  const result = new Map();
  const codes = new Map(keys.values.map((term, i) => [term, i]));
  labels.forEach((text, i) => result.set(text, terms[i].split('\0').map(w => codes.get(w) ?? 0)));
  return result;
}

function anyMatch(groups, keys) {
  return tokenHits(groups.map(group => [[], group.map(key => keys.get(key) ?? 0)]), 1);
}

function tokenHits(rows, membership = 0) {
  const result = [];
  for (let base = 0; base < rows.length;) {
    let n = 0;
    const ids = [], table = [];
    while (base + n < rows.length && n < 4096 && ids.length < 240000) {
      const [exclude, terms] = rows[base + n++];
      table.push(ids.length, exclude.length, terms.length, 0);
      for (const id of exclude) ids.push(id);
      for (const id of terms) ids.push(id);
    }
    const input = new Uint32Array(table.length + ids.length);
    input.set(table);
    input.set(ids, table.length);
    const out = call(input, 17, n, ids.length, membership, table.length);
    for (let i = 0; i < n; ++i) result.push(out[i * 4 + 3]);
    base += n;
  }
  return result;
}

function preferenceScores(query, views, objectMode, store, mutator) {
  const classes = views.map(view => view.className || ''), owners = transform(classes, 14);
  const names = new Set(), contexts = [];
  for (const view of views) {
    for (const ctx of (view.functionContexts ?? []).slice(0, 64)) {
      names.add(ctx.name || '');
      contexts.push(ctx);
    }
  }
  const symbols = Array.from(names);
  const mangled = transform(symbols, 16);
  const methods = transform(symbols.map((name, i) => mangled[i] ? demangle(name) : name), 13);
  const methodBySymbol = new Map(symbols.map((symbol, i) => [symbol, methods[i]]));
  const mutators = new Set(matches([mutator], methods).map(hit => methods[hit.index]));
  const plain = queryTerms(query, [...classes, ...methods], 11);
  const objects = queryTerms(query, owners, 12);
  const rows = [], functions = new Map(), labels = dictionary();
  const table = new Uint32Array(4 + views.length * 10 + contexts.length * 6);
  table[0] = Number(objectMode);
  table[1] = Number(store);
  const header = 4 + views.length * 10;
  let cursor = 0;
  views.forEach((view, i) => {
    const p = 4 + 10 * i, group = (view.functionContexts ?? []).slice(0, 64);
    table[p + 3] = Number(!!view.conflict);
    table[p + 4] = cursor;
    table[p + 5] = group.length;
    table[p + 6] = labels.id(owners[i]);
    table[p + 7] = labels.id('~' + owners[i]);
    rows.push([[], objects.get(owners[i]), p + 1], [[], plain.get(classes[i]), p + 2]);
    for (const ctx of group) {
      const pos = header + cursor++ * 6;
      const method = methodBySymbol.get(ctx.name || '');
      const key = classes[i] + '@' + (ctx.address || ctx.name || '');
      if (!functions.has(key)) functions.set(key, functions.size);
      table[pos] = functions.get(key);
      table[pos + 1] = labels.id(method);
      rows.push([plain.get(classes[i]), plain.get(method), pos + 2]);
      const roles = ctx.accessRoles ?? [];
      table[pos + 3] = Number(roles.includes('return-input')) | (Number(roles.includes('computed-return-input')) << 1)
        | (Number(roles.includes('store-value')) << 2) | (Number(roles.includes('write')) << 3)
        | (Number(!!ctx.writtenArgumentRegisters?.length) << 4) | (Number(mutators.has(method)) << 5);
      table[pos + 4] = Number(ctx.returnedMemberCount === 1);
      table[pos + 5] = Number(ctx.returnExpressionIncomplete === true);
    }
  });
  tokenHits(rows).forEach((hits, i) => { table[rows[i][2]] = hits; });
  const input = new Uint32Array(table.length + functions.size);
  input.set(table);
  const out = call(input, 18, views.length, contexts.length, functions.size, header);
  const values = new Float64Array(out.buffer);
  const scores = views.map((_, i) => {
    const p = 4 + 10 * i, index = out[p];
    return Object.freeze({ key: views[index].key, index, score: values[p / 2 + 4],
      ...(objectMode ? { objectMatches: out[p + 1] } : {}) });
  });
  return { selected: !!out[2], decisive: !!out[3], scores };
}
