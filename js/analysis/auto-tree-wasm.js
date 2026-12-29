// @ts-check
import { readAutoFolders } from './virtual-tree.js';
import { runSteps } from '../core/steps.js';
import { recordWasmCall } from '../core/wasm-telemetry.js';
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { encodeLexicon, scanLexiconSteps, selectorMaskBatch } from './auto-rank-text.js';
import { address, CALL_GRAPH_NODE_LIMIT, lexical, ordered, resolveSites, sortedWords, sortedWordGroups, sortedAddressGroups, sortedAddressColumn } from './auto-structure-wasm.js';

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

// One conversion per block of changed text. A TextDecoder would replace
// lone surrogates, which are valid JS namespace and symbol code units.
function readUnits(text, first, used) {
  let value = '';
  for (let k = first; k < first + used; k += 8192)
    value += String.fromCharCode.apply(null, text.subarray(k, Math.min(first + used, k + 8192)));
  return value;
}

function transform(values, mode, dictionary = '', depth = 32) {
  const result = [];
  const limit = Number(depth);
  for (let start = 0; start < values.length;) {
    // Only primitive strings cross the lease. A host getter can itself use
    // the engine, so acquire all inputs before allocating scratch.
    const chunk = [dictionary];
    let stop = start, size = dictionary.length;
    while (stop < values.length && chunk.length <= 8192) {
      const value = values[stop];
      if (typeof value !== 'string') return autoWasmRequired('auto_tree.1', 'hex_auto_tree');
      if (stop > start && size + value.length > 180000) break;
      chunk.push(value);
      size += value.length;
      ++stop;
    }
    const n = chunk.length, bytes = 4 * (4 * n + Math.ceil(3 * size / 2));
    // REG-TREE-RESIDENT: split 160k + 600k units before allocating. A
    // single 700k record still exceeds the native 4 MiB packet limit.
    if (bytes > 4194304) return autoWasmRequired('auto_tree.1', 'hex_auto_tree');
    requireAutoBatch('auto_tree.1', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const header = new Uint32Array(memory, ptr, 2 * n);
      const text = new Uint16Array(memory, ptr + 8 * n, (bytes - 8 * n) / 2);
      let at = 0;
      for (let i = 0; i < n; ++i) {
        const s = chunk[i];
        header[2 * i] = s.length;
        for (let j = 0; j < s.length; ++j) text[at + j] = s.charCodeAt(j);
        at += 3 * s.length + 4;
      }
      if (run(ptr, bytes, 1, n, mode | 0x80000000, limit)) return null;
      const length = header[1];
      if (length > text.length - dictionary.length) return null;
      const packed = readUnits(text, dictionary.length, length);
      for (let i = 1; i < n; ++i) {
        const first = header[2 * i], used = header[2 * i + 1];
        if (used > 2 * chunk[i].length + 4) return null;
        if (first === 0xffffffff) {
          if (used !== chunk[i].length) return null;
          result.push(chunk[i]);
        } else {
          if (first + used > length) return null;
          result.push(packed.slice(first, first + used));
        }
      }
      return true;
    });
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

// REG-TREE-SHARED-PATHS. Keep a single huge group on the existing
// multi-packet prefix path. Only plain strings enter the scratch lease.
function sharedPaths(requests, depth) {
  const names = [], counts = [];
  let base = 0, units = 0;
  function flush() {
    if (!counts.length) return;
    const head = counts.length + names.length, bytes = 4 * (head + units);
    requireAutoBatch('auto_tree.43', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const header = new Uint32Array(memory, ptr, head);
      const text = new Uint16Array(memory, ptr + 4 * head, 2 * units);
      header.set(counts);
      let at = 0;
      for (let i = 0; i < names.length; ++i) {
        const s = names[i];
        header[counts.length + i] = s.length;
        for (let j = 0; j < s.length; ++j) text[at++] = s.charCodeAt(j);
      }
      if (run(ptr, bytes, 43, counts.length, names.length, depth)) return null;
      at = 0;
      for (let i = 0; i < counts.length; ++i) {
        const n = header[i];
        if (n > units - at) return null;
        const parts = n ? readUnits(text, at, n - 1).split('\0') : [];
        parts.push('Shared');
        requests[base++].parts = parts;
        at += n;
      }
      return true;
    });
    counts.length = names.length = units = 0;
  }
  for (const path of requests) {
    const words = path.owners;
    if (words.length > 65536) {
      flush();
      path.parts = [...common(words, depth), 'Shared'];
      ++base;
      continue;
    }
    let size = 0;
    for (const s of words) size += s.length;
    if (size + units > 180000 || names.length + words.length > 65536) flush();
    if (size > 180000) {
      path.parts = [...common(words, depth), 'Shared'];
      ++base;
      continue;
    }
    counts.push(words.length);
    for (const s of words) names.push(s);
    units += size;
  }
  flush();
}

function anchor(raw) {
  return transform([raw], 3)[0];
}

function matches(patterns, texts) {
  return runSteps(matchesSteps(patterns, texts));
}

function* matchesSteps(patterns, texts) {
  const dictionary = encodeLexicon(patterns.map((re, id) => [7, id, re]));
  return yield* scanLexiconSteps(dictionary, texts, 18);
}

// REG-TREE-LAZY-BINDINGS. Probe the already published lazy assignments.
// Class lists can add eager overrides after this snapshot. Neither phase
// needs to fetch and re-convert an RTTI link for a membership query.
function assignedFolders(hierarchy, addrs) {
  const { folders, state } = hierarchy;
  if (!folders._lazySource?._readAuto) return va => folders.has(va);
  if (!hierarchy.lazyKeys) {
    hierarchy.lazyKeys = [];
    for (const node of state.allNodes) for (const va of node.functionAddrs) hierarchy.lazyKeys.push(va);
  }
  const hits = addressJoin(hierarchy.lazyKeys, addrs);
  return (va, i) => hits[i] || folders._superHas(va);
}

function* roles(ctx, addrs, patterns, generic, read) {
  const { stringsMap, apisMap, assign } = ctx;
  const names = Object.keys(patterns), assigned = assignedFolders(ctx.hierarchy ?? ctx, addrs);
  for (let base = 0; base < addrs.length; base += 4096) {
    const targets = [], strings = [], texts = [], ids = [];
    const end = Math.min(base + 4096, addrs.length);
    for (let i = base; i < end; ++i) {
      const va = addrs[i];
      if (assigned(va, i)) continue;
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
    const labels = Array.from(handles.keys()), paths = [];
    targets.forEach((va, i) => {
      const p = 3 * texts.length + i * 9;
      const mod = labels[result[p]], role = names[result[p + 8] - 1];
      if (mod) paths.push({ va, parts: ['Modules', mod], kind: 2, route: 6 });
      if (role) paths.push({ va, parts: ['Roles', role], kind: 4, route: 4, confidence: 'medium', alternative: !!mod });
    });
    planPaths(ctx.hierarchy, paths);
    for (const path of paths) if (path.id) assign(path.va, path.id, 2);
    yield;
  }
}

// One lease may now service several native windows. Preserve per-operation
// telemetry, counting only successful engine calls after releasing scratch.
function csrBatch(op, words, work) {
  const domain = 'auto_tree.' + op;
  const calls = requireAutoBatch(domain, 'hex_auto_tree', 4 * words, (run, memory, ptr) => {
    let count = 0;
    const data = new Uint32Array(memory, ptr, words);
    const step = (n, m, flags) => {
      if (run(ptr, 4 * words, op, n, m, flags)) return false;
      ++count;
      return true;
    };
    return work(data, step) ? count : null;
  });
  for (let i = 1; i < calls; ++i) recordWasmCall(domain);
}

// Construct plain views before leasing. A provider can subclass its
// columns and override subarray or its species constructor.
function edgeBlocks(src, dst, first, stop, block) {
  const blocks = [];
  for (let base = first; base < stop; base += block) {
    const count = Math.min(stop - base, block);
    blocks.push({
      src: new Uint32Array(src.buffer, src.byteOffset + base * 4, count),
      dst: new Uint32Array(dst.buffer, dst.byteOffset + base * 4, count),
    });
  }
  return blocks;
}

function helpers(ctx, handles, rows) {
  const paths = [], byParent = new Map();
  for (const [, parent] of rows) {
    if (byParent.has(parent)) continue;
    const path = { parent, parts: ['helpers'], kind: 3, route: 5, confidence: 'medium' };
    paths.push(path);
    byParent.set(parent, path);
  }
  planPaths(ctx.hierarchy, paths);
  for (const path of paths) if (path.id) handles.set(path.id, path.index);
  let changed = false;
  for (const row of rows) {
    const [va, parent] = row;
    const path = byParent.get(parent);
    if (path.id && ctx.assign(va, path.id, 3)) {
      changed = true;
      row[2] = path.index;
    }
  }
  return changed;
}

// REG-TREE-HELPER-DELTA. Publish only successful claims. Aliases at
// different CSR indices must see the same first accepted folder. A child
// already named "helpers" can be a real class, so use the native vote.
function refreshHelpers(ctx, handles, labels, next) {
  const keys = [], payload = [], votes = new Map();
  for (const [va, , id] of next) {
    if (!id) continue;
    if (!votes.has(id)) votes.set(id, votes.size);
    keys.push(va);
    payload.push(votes.get(id));
  }
  const ids = Array.from(votes.keys());
  for (let base = 0; base < ids.length; base += 32768) {
    const count = Math.min(ids.length - base, 32768), input = new Uint32Array(3 * count);
    for (let i = 0; i < count; ++i) {
      const id = ids[base + i], node = ctx.state.allNodes[id];
      input[3 * i] = handles.get(node.parentId);
      input[3 * i + 1] = KIND.indexOf(node.kind) & 255;
      input[3 * i + 2] = id;
    }
    call(input, 29, count, 0, 3);
    for (let i = 0; i < count; ++i) ids[base + i] = input[3 * i + 2];
  }
  for (let i = 0; i < payload.length; ++i) payload[i] = ids[payload[i]];
  const added = addressJoin(keys, ctx.targets, payload);
  for (let i = 0; i < labels.length; ++i) if (added[i]) labels[i] = added[i];
}

function scopeLabels(labels, members) {
  for (let base = 0; base < labels.length; base += 262144) {
    const page = labels.subarray(base, base + 262144), data = new Uint32Array(page.length * 2);
    data.set(page);
    data.set(members.subarray(base, base + page.length), page.length);
    page.set(call(data, 40, page.length, 0, 0, page.length));
  }
}

// REG-AUTO-CSR-WAVE: keep the 17-word state of each target in scratch
// across edge blocks. Only the final winners leave the lease.
function csrWaves(ctx, handles) {
  const { graph } = ctx;
  const targets = ctx.targets;
  const src = graph.edgeSrc, dst = graph.edgeDst;
  const n = targets.length, m = Math.min(src.length, dst.length);
  if (!n || !m) return;
  const winners = new Uint32Array(n), members = ctx.members;
  // REG-CSR-INCOMING (tests/wasm-auto-links.test.mjs). A dense graph
  // spanning more than two windows benefits from indexing incoming
  // edges once per hop. Very large graphs keep the bounded block path.
  const indexed = n > 65536 && m > n && 2 * (n + m) <= 2097152;
  const limit = indexed ? m : Math.min(m, 98304);
  const blocks = edgeBlocks(src, dst, 0, m, limit);
  const labels = folderIndex(ctx, handles, targets, true);
  scopeLabels(labels, members);
  for (let hop = 0; hop < 2; ++hop) {
    if (indexed) {
      csrBatch(47, 2 * (n + m), (data, step) => {
        data.set(labels);
        data.set(blocks[0].src, 2 * n);
        data.set(blocks[0].dst, 2 * n + m);
        if (!step(n, m, 0)) return false;
        winners.set(data.subarray(n, 2 * n));
        return true;
      });
    } else {
      // REG-LARGE-GAME-GRAPH: labels of every node share the 4 MiB packet.
      const width = Math.min(n, 32768, Math.floor((1048576 - 2 - n - 2 * limit) / 17));
      const words = 2 + n + 17 * width + 2 * limit;
      csrBatch(20, words, (data, step) => {
        data.set(labels, 2);
        for (let first = 0; first < n; first += width) {
          const count = Math.min(n - first, width);
          const header = 2 + n + count * 17;
          data[0] = first;
          data[1] = count;
          for (let j = 0; j < blocks.length; ++j) {
            const block = blocks[j];
            data.set(block.src, header);
            data.set(block.dst, header + block.src.length);
            if (!step(n, block.src.length, Number(!j) | (j + 1 === blocks.length ? 2 : 0))) return false;
          }
          winners.set(data.subarray(2 + n, 2 + n + count), first);
        }
        return true;
      });
    }
    const next = [];
    for (let i = 0; i < n; ++i) if (winners[i]) next.push([targets[i], winners[i]]);
    if (!helpers(ctx, handles, next)) break;
    if (!hop) refreshHelpers(ctx, handles, labels, next);
  }
}

// CSR nodes retain their original ordering. Map adapters instead enumerate
// by address. Finish the entire wave before publishing its assignments.
function propagate(ctx, addrs, handles) {
  const { graph, callers } = ctx;
  if (ctx.targets) return csrWaves(ctx, handles);
  const targets = callers ? addrs : Array.from(graph.nodes, x => address(x));
  const ids = new Map(), incoming = new Map();
  const id = va => {
    if (!ids.has(va)) ids.set(va, ids.size);
    return ids.get(va);
  };
  if (!callers) {
    const { edgeSrc, edgeDst } = graph;
    for (let i = 0, n = Math.min(edgeSrc.length, edgeDst.length); i < n; ++i) {
      const dst = edgeDst[i], src = edgeSrc[i];
      if (targets[src] == null || targets[dst] == null) continue;
      if (!incoming.has(dst)) incoming.set(dst, []);
      incoming.get(dst).push(src);
    }
  }
  const probes = callers ? targets : targets.map(va => va ?? 0n);
  const members = callers ? null : addressJoin(addrs, probes);
  for (let hop = 0; hop < 2; ++hop) {
    const labels = folderIndex(ctx, handles, probes, true);
    const source = callers ? new Map(Array.from(targets, (va, i) => [va, labels[i]])) : labels;
    if (members) scopeLabels(labels, members);
    const next = [];
    for (let base = 0; base < targets.length; base += 4096) {
      const keys = [], rows = [], edges = [];
      for (let i = base; i < Math.min(targets.length, base + 4096); ++i) {
        const va = targets[i];
        const list = callers ? callers.get(va) : incoming.get(i);
        if (!list || va == null) continue;
        keys.push(va);
        rows.push(edges.length / 2, list.length, callers ? id(va) : i, labels[i]);
        for (const src of list) {
          if (source instanceof Map) edges.push(id(src), source.get(src) ?? 0);
          else edges.push(src, source[src] === 0xffffffff ? 0 : source[src]);
        }
      }
      if (!keys.length) continue;
      const table = new Uint32Array(rows.length + edges.length);
      table.set(rows);
      table.set(edges, rows.length);
      const result = call(table, 3, keys.length, edges.length / 2, 1, rows.length);
      keys.forEach((va, i) => { if (result[4 * i + 3]) next.push([va, result[4 * i + 3]]); });
    }
    if (!helpers(ctx, handles, next)) break;
  }
}

const KIND = ['', 'class', 'namespace', 'helpers', 'role', 'unclassified', 'root'];
const SOURCE = ['', 'cxx-rtti', 'objc', 'swift', 'api-role', 'callgraph', 'source-path', 'unclassified'];

// REG-TREE-FOLDER-COLUMNS. Snapshot host fields before scratch. Send one
// descriptor per folder, no per-member payloads. Keep the generated votes,
// hash table and original target column resident through locality.
function folderIndex(ctx, handles, targets, vote = false, fill = false) {
  const nodes = ctx.state.allNodes, count = nodes.length;
  const descriptors = new Uint32Array(3 * count), keys = [];
  for (let base = 0; base < count; base += 32768) {
    const end = Math.min(count, base + 32768);
    for (let i = base; i < end; ++i) {
      const node = nodes[i];
      descriptors[3 * i] = handles.get(node.parentId);
      descriptors[3 * i + 1] = (KIND.indexOf(node.kind) & 255) | ((SOURCE.indexOf(node.source) & 255) << 8) |
        (Number(ctx.generic.has(node.id)) << 16) | (Number(node.label === 'Shared') << 17);
    }
    for (let i = base; i < end; ++i) {
      const first = keys.length;
      for (const va of nodes[i].functionAddrs) keys.push(va);
      descriptors[3 * i + 2] = keys.length - first;
    }
  }
  const n = keys.length, m = targets.length, probes = 4 + 2 * n, results = probes + 2 * m;
  const table = results + m + (m & 1), span = table - probes + 2 * count;
  const words = table + descriptors.length + n + addressSlots(n);
  if (!n || words > 2097152 || descriptors.length + n > 1048576 || (fill && span > 1048576))
    return pagedFolders(ctx, descriptors, keys, targets, vote, fill);
  const source = addressColumn(keys), queries = addressColumn(targets);
  const labels = requireAutoBatch('auto_tree.25', 'hex_auto_tree', 4 * words, (run, memory, ptr) => {
    const data = new Uint32Array(memory, ptr, words);
    const vas = new BigUint64Array(memory, ptr + 16, n + m);
    vas.set(source);
    vas.set(queries, n);
    data.set([count, 0, 0, 0xffffffff]);
    data.set(descriptors, table);
    if (run(ptr + 4 * table, 4 * (descriptors.length + n), 29, count, n, vote ? 2 : 1) ||
        run(ptr, 4 * words, 25, n, m, 38)) return null;
    if (fill) for (const op of [30, 31])
      if (run(ptr + 4 * probes, 4 * span, op, m, count, 0xffffffff)) return null;
    return data.slice(results, results + m);
  });
  recordWasmCall('auto_tree.29');
  if (fill) {
    recordWasmCall('auto_tree.30');
    recordWasmCall('auto_tree.31');
    for (let i = 0; i < m; ++i) {
      const reason = labels[i] >>> 30;
      if (!reason) continue;
      const id = labels[i] & 0x3fffffff;
      labels[i] = ctx.assign(targets[i], nodes[id].id, 3, reason) ? id : 0;
    }
  }
  return labels;
}

// Larger trees stream the same descriptors and resolve ancestry from
// descending parent pages. Never split a very large folder into JS votes.
function pagedFolders(ctx, descriptors, keys, addrs, vote, fill) {
  const { state, assign } = ctx, count = descriptors.length / 3;
  const payload = new Uint32Array(keys.length), table = new Uint32Array(2 * count);
  let offset = 0;
  for (let base = 0; base < count; base += 32768) {
    const page = descriptors.slice(3 * base, 3 * (base + 32768));
    for (let j = 0; j < page.length; j += 3) page[j + 2] = base + j / 3;
    call(page, 29, page.length / 3, 0, 3);
    for (let j = 0; j < page.length; j += 3) {
      const id = base + j / 3, end = offset + descriptors[3 * id + 2];
      payload.fill(vote ? page[j + 2] : id, offset, end);
      offset = end;
      table[2 * id] = page[j];
      table[2 * id + 1] = page[j + 1];
    }
  }
  const labels = addressJoin(keys, addrs, payload);
  if (!fill) return labels;
  // REG-TREE-STREAM. Keep the ancestor page and all anchor rows in the
  // lease. Do not publish assignments until every window has read its
  // original labels. Only target/reason pairs leave scratch.
  if (!addrs.length) return labels;
  const width = 65536 - 130, span = Math.min(addrs.length, width + 130);
  const header = 8 * span, page = Math.min(table.length, 524288);
  const targets = new Uint32Array(labels.length), reasons = new Uint8Array(labels.length);
  const bytes = 4 * (header + page);
  const calls = requireAutoBatch('auto_tree.30', 'hex_auto_tree', bytes, (run, memory, ptr) => {
    const rows = new Uint32Array(memory, ptr, header + page);
    const va = new BigUint64Array(memory, ptr, header / 2);
    let anchors = 0, joins = 0;
    if (table.length === page) rows.set(table, header);
    for (let base = 0; base < addrs.length; base += width) {
      const first = Math.max(0, base - 65), stop = Math.min(addrs.length, base + width + 65);
      const n = stop - first, start = header - 8 * n;
      const address = ptr + start * 4;
      for (let i = first; i < stop; ++i) {
        const p = start + 8 * (i - first);
        va[p / 2] = addrs[i];
        rows[p + 2] = labels[i];
        rows[p + 3] = table[2 * labels[i] + 1];
        rows[p + 6] = rows[p + 7] = 0;
      }
      if (run(address, n * 32, 30, n, 0, 0)) return null;
      ++anchors;
      for (let end = table.length; end > 0;) {
        const offset = Math.max(0, end - page);
        if (page !== table.length) rows.set(table.subarray(offset, end), header);
        if (run(address, (8 * n + end - offset) * 4, 31, n, (end - offset) / 2, offset / 2)) return null;
        ++joins;
        end = offset;
      }
      for (let i = base; i < Math.min(stop, base + width); ++i) {
        const p = start + 8 * (i - first);
        targets[i] = rows[p + 6];
        reasons[i] = rows[p + 7];
      }
    }
    return { anchors, joins };
  });
  for (let i = 1; i < calls.anchors; ++i) recordWasmCall('auto_tree.30');
  for (let i = 0; i < calls.joins; ++i) recordWasmCall('auto_tree.31');
  for (let i = 0; i < targets.length; ++i)
    if (targets[i] && assign(addrs[i], state.allNodes[targets[i]].id, 3, reasons[i])) labels[i] = targets[i];
  return labels;
}

function clusters(ctx, addrs, assigned) {
  const paths = [], names = [];
  for (const cluster of ctx.clusters) {
    const hub = address(cluster?.hubVa);
    if (hub == null) continue;
    const anchor = Array.isArray(cluster.anchors) ? cluster.anchors[0] : null;
    names.push('hub_0x' + hub.toString(16) + '\0' + String(anchor || ''));
    paths.push({ cluster, hub, kind: 2, route: 5, confidence: 'medium', parts: [] });
  }
  const labels = transform(names, 19);
  paths.forEach((path, i) => { path.parts = ['Subsystems', labels[i]]; });
  planPaths(ctx.hierarchy, paths);
  const keys = [], claims = [];
  for (const path of paths) {
    if (!path.id) continue;
    function add(raw) {
      const va = address(raw);
      if (va != null) { keys.push(va); claims.push(path); }
    }
    const { cluster } = path;
    add(path.hub);
    if (Array.isArray(cluster.subClusters)) for (const sub of cluster.subClusters)
      if (Array.isArray(sub?.memberVas)) for (const va of sub.memberVas) add(va);
    if (Array.isArray(cluster.members)) for (const item of cluster.members) add(item?.va ?? item);
  }
  if (!keys.length) return;
  const proposals = addressJoin(keys, addrs), winners = new Uint32Array(keys.length);
  for (let base = 0; base < addrs.length; base += 262144) {
    const n = Math.min(262144, addrs.length - base), rows = new Uint32Array(2 * n);
    rows.set(assigned.subarray(base, base + n));
    rows.set(proposals.subarray(base, base + n), n);
    const out = call(rows, 38, n, keys.length, 0, n);
    for (let i = 0; i < n; ++i) if (out[i]) winners[out[i] - 1] = base + i + 1;
  }
  for (let i = 0; i < winners.length; ++i) {
    if (winners[i] && ctx.assign(keys[i], claims[i].id, 3)) assigned[winners[i] - 1] = claims[i].index;
  }
}

function tierCounts(state, events, counts = new Uint32Array(6)) {
  const rows = events ?? state.allNodes;
  for (let first = 0; first < rows.length; first += 65536) {
    const n = Math.min(65536, rows.length - first), packet = new Uint32Array(6 + n);
    packet.set(counts);
    for (let i = 0; i < n; ++i)
      packet[i + 6] = events ? events[first + i] : rows[first + i].functionAddrs.length;
    counts = call(packet, 39, n, Number(!!events), 0, 6);
  }
  return counts;
}

function place(ctx) {
  return runSteps(placeSteps(ctx));
}

function* placeSteps(ctx) {
  const keys = [];
  const csr = ctx.hasCallgraphEdges && !ctx.callers && ctx.graph?.nodes instanceof BigUint64Array &&
    ctx.graph.nodes.length <= CALL_GRAPH_NODE_LIMIT && ctx.graph.edgeSrc instanceof Uint32Array && ctx.graph.edgeDst instanceof Uint32Array;
  ctx.targets = csr ? ctx.graph.nodes : null;
  ctx.members = addressJoin(ctx.addrSet, ctx.targets, null, keys);
  const addrs = sortedAddressColumn(addressColumn(keys));
  const counts = ctx.events && tierCounts(ctx.state, null);
  yield;
  if (ctx.stringsMap.size || ctx.apisMap.size)
    yield* roles(ctx, addrs, ctx.patterns, ctx.directories, ctx.read);
  const handles = new Map(ctx.state.allNodes.map((node, i) => [node.id, i]));
  if (ctx.hasCallgraphEdges) propagate(ctx, addrs, handles);
  yield;
  const assigned = folderIndex(ctx, handles, addrs, false, !!counts?.[0]);
  if (ctx.clusters?.length) clusters(ctx, addrs, assigned);
  if (counts) ctx.counts.set(tierCounts(ctx.state, ctx.events, counts));
  const unclassified = [];
  for (let i = 0; i < addrs.length; ++i) if (!assigned[i]) unclassified.push(addrs[i]);
  return unclassified;
}

function finish(nodes, parents, unclassified) {
  const ids = new Map(), table = new Uint32Array(2 * nodes.length);
  const membersToSort = [], parentsToSort = [];
  nodes.forEach((node, i) => {
    ids.set(node, i);
    table[2 * i] = ids.get(parents[i]) ?? 0;
    table[2 * i + 1] = node.functionAddrs.length;
    if (node !== unclassified && node.functionAddrs.length > 1) membersToSort.push(node);
    if (node.childFolderIds.length > 1) parentsToSort.push(node);
  });
  const sortedIds = sortedWordGroups(parentsToSort.map(node => node.childFolderIds));
  for (let i = 0; i < sortedIds.length; ++i) parentsToSort[i].childFolderIds = sortedIds[i];
  const sorted = sortedAddressGroups(membersToSort.map(node => node.functionAddrs));
  for (let i = 0; i < sorted.length; ++i) membersToSort[i].functionAddrs = sorted[i];
  const out = call(table, 6, nodes.length);
  nodes.forEach((node, i) => { node.functionCount = out[2 * i + 1]; });
}

export const autoTree = Object.freeze({ policy, treeSummary, bindClasses, folder, intervals, evidenceLists, bindFolders, split, common, anchor, place, placeSteps, finish, semanticSteps, unified, preferenceGate, preferenceScores });

// Host references (metadata objects, string values, BigInt addresses) stay
// in the caller's table. A zero handle denotes an absent value.
function dictionary() {
  const values = [null], keys = new Map();
  function id(text) {
    if (typeof text !== 'string' || !text) return 0;
    const known = keys.get(text);
    if (known) return known;
    const next = values.length;
    keys.set(text, next);
    values.push(text);
    return next;
  }
  return { id, values };
}

function evidenceLists(map, api = false, hints = false) {
  const out = new Map(), groups = [], labels = [];
  function flush() {
    if (!groups.length) return;
    // Normalize each spelling once. Retain row spans directly, including
    // the accepted prefix when a list straddles the 65536-label window.
    const ids = new Map(), names = dictionary();
    for (const text of labels) if (!ids.has(text)) ids.set(text, ids.size);
    const handles = transform(Array.from(ids.keys()), 15).map(names.id);
    const width = hints ? 16 : 20, head = groups.length * width;
    const input = new Uint32Array(head + labels.length);
    let start = 0;
    for (let i = 0; i < groups.length; ++i) {
      input[i * width] = start;
      input[i * width + 2] = groups[i].end - start;
      start = groups[i].end;
    }
    for (let i = 0; i < labels.length; ++i) input[head + i] = handles[ids.get(labels[i])];
    const data = call(input, 10, groups.length, labels.length, hints ? 1 : 4, head);
    for (let i = 0; i < groups.length; ++i) {
      const first = i * width + 4, n = data[first - 1];
      if (n || !hints) out.set(groups[i].va, Array.from(data.subarray(first, first + n), id => names.values[id]));
    }
    groups.length = labels.length = 0;
  }
  for (const [va, raw] of map) {
    const items = Array.isArray(raw) || raw instanceof Set ? raw : [raw];
    for (const item of items) {
      const s = typeof item === 'string' ? item : api
        ? (typeof item?.name === 'string' ? item.name : typeof item?.api === 'string' ? item.api : item?.symbol)
        : (typeof item?.text === 'string' ? item.text : typeof item?.value === 'string' ? item.value : item?.str);
      if (typeof s === 'string') labels.push(s);
      if (labels.length === 65536) {
        groups.push({ va, end: labels.length });
        flush();
        labels.push(...(out.get(va) ?? []));
      }
    }
    groups.push({ va, end: labels.length });
    if (groups.length === 2048) flush();
  }
  flush();
  return out;
}

// REG-TREE-SYMBOL-CURSOR. Keep the raw arrays for strict identity
// (10 and 10n are ordered alike but never the same SymbolIndex key).
function arraySymbolNames(funcs, addrs, names, renames, limit, visit) {
  const m = Math.min(funcs.length, limit), total = Math.min(addrs.length, names.length);
  // REG-TREE-STRING-CURSOR. A typed page has one additional word per
  // address. Keep it within 4 MiB even at the 200000-function limit.
  const header = 4 + m + (m & 1);
  const n = Math.min(total, 200000, Math.floor((1048576 - header) / 3) - m);
  const end = header + 2 * (m + n);
  const input = new Uint32Array(end + m + n);
  const rows = new BigUint64Array(input.buffer, header * 4, m + n);
  const overrides = renames.size ? new Array(m) : [];
  const spellings = dictionary();
  let types;
  function pack(dst, values, base) {
    if (values instanceof BigUint64Array) { dst.set(values.subarray(0, dst.length)); return; }
    for (let i = 0; i < dst.length; ++i) {
      const raw = values[i], va = address(raw);
      if (va == null) autoWasmRequired('auto_tree.25', 'hex_auto_tree');
      dst[i] = va;
      if (typeof raw !== 'bigint') {
        types ??= new Uint32Array(m + total);
        types[base + i] = 1 + spellings.id(raw);
      }
    }
  }
  const keys = total === n ? rows.subarray(m)
    : addrs instanceof BigUint64Array ? addrs : new BigUint64Array(total);
  if (keys !== addrs) pack(keys, addrs, m);
  pack(rows.subarray(0, m), funcs, 0);
  if (spellings.values.length > 1) {
    const ranks = new Uint32Array(spellings.values.length + 1);
    let rank = 2;
    for (const text of sortedWords(spellings.values.slice(1))) ranks[1 + spellings.id(text)] = rank++;
    for (let i = 0; i < types.length; ++i) if (types[i] >= 2) types[i] = ranks[types[i]];
  }
  if (types) input.set(types.subarray(0, m), end);
  if (renames.size) for (let i = 0; i < m; ++i) {
    overrides[i] = renames.get(String(funcs[i]));
    input[4 + i] = Number(!!overrides[i]);
  }
  input[1] = total;
  while (input[3] < m) {
    const cursor = input[2], processed = input[3];
    const start = input[0] = Math.min(total - n, Math.max(0, cursor - (n >>> 1)));
    if (total > n) rows.set(keys.subarray(start, start + n), m);
    if (types) input.set(types.subarray(m + start, m + start + n), end + m);
    input.set(call(types ? input : input.subarray(0, end), 25, n, m, types ? 36 : 35, header));
    if (cursor === input[2] && processed === input[3]) autoWasmRequired('auto_tree.25', 'hex_auto_tree');
  }
  for (let i = 0; i < m; ++i) {
    const va = funcs[i], j = input[4 + i] - 1;
    const name = overrides[i] || (j >= 0 && va === addrs[j] && names[j]);
    if (name) visit(va, name);
  }
}

function symbolNames(funcs, addrs, names, renames, limit, visit) {
  if (!(funcs instanceof BigUint64Array && addrs instanceof BigUint64Array))
    return arraySymbolNames(funcs, addrs, names, renames, limit, visit);
  const keys = addrs.subarray(0, names.length), rows = funcs.subarray(0, limit);
  // REG-TREE-DENSE-SYMBOLS. Probe all function pages before recycling
  // the native table. A single short query retains the streaming path.
  let hits;
  if (rows.length > 65535) hits = addressJoin(keys, rows);
  else {
    const index = addressStream();
    index.add(keys, null);
    hits = index.lookup(rows);
  }
  for (let i = 0; i < rows.length; ++i) {
    const va = rows[i], j = hits[i] - 1;
    const name = (renames.size && renames.get(String(va))) || (j >= 0 && names[j]);
    if (name) visit(va, name);
  }
}

// Snapshot host columns before scratch. Indexed copies avoid materializing
// an iterator of boxed BigInts for the common array case.
function addressColumn(values) {
  if (values instanceof BigUint64Array || values instanceof BigInt64Array) return new BigUint64Array(values);
  const column = new BigUint64Array(values.length);
  for (let i = 0; i < column.length; ++i) column[i] = values[i];
  return column;
}

// REG-TREE-QUEUE-METADATA. Compress private single-use columns only
// after checking both upper halves. A mixed column stays lossless.
function lowAddresses(column, probes = null) {
  const keys = new Uint32Array(column.buffer), high = keys[1];
  const extra = probes && new Uint32Array(probes.buffer, 0, 2 * probes.length);
  for (let i = 1; i < keys.length; i += 2) if (keys[i] !== high) return null;
  if (extra) for (let i = 1; i < extra.length; i += 2) if (extra[i] !== high) return null;
  function compact(words) {
    for (let i = 0; i < words.length / 2; ++i) words[i] = words[i * 2];
    return words.subarray(0, words.length / 2);
  }
  return { high, keys: compact(keys), probes: extra && compact(extra) };
}

function addressSlots(n) {
  return 2 ** Math.ceil(Math.log2(Math.max(16, n * 8 / 7)));
}

// REG-TREE-SNAPSHOT-JOIN. The native table holds ordinals into one VA
// column. The other column is either canonical ordinals, user payloads,
// or the accepted indices partitioned into eager and lazy lists.
function addressJoin(keys, probes = null, payload = null, output = null, queue = null) {
  const prefix = queue?.prefix, prior = queue?.prior ?? 0;
  const n = keys.length + (prefix ? prior : 0), m = probes?.length ?? 0, limit = queue?.limit ?? 0xffffffff;
  if (!n) return new Uint32Array(m);
  const slots = addressSlots(Math.min(n, limit)), head = queue ? 12 : 4;
  // REG-TREE-QUEUE-METADATA. Only the first page can supply all
  // metadata ordinals. If they would displace a queue page, keep
  // that page intact and use the same host references as the stream.
  const extra = prior ? null : queue?.records.probes((2097152 - head - 3 * n - slots) / 2);
  const width = extra ? extra.length : m;
  const handles = head + 2 * (n + width), words = handles + n + slots;
  if (words > 2097152 || (output && payload)) {
    const index = addressStream(), canonical = probes || output ? null : new Uint32Array(n);
    index.add(keys, output, payload, canonical);
    return probes ? index.lookup(probes) : canonical;
  }
  const source = addressColumn(keys), targets = probes && addressColumn(probes);
  const values = payload && new Uint32Array(payload);
  const first = queue?.first ?? 0, end = queue?.end ?? 0;
  const low = extra && lowAddresses(source, extra);
  const mode = extra ? 41 : queue ? 40 : output ? 34 : values ? 33 : 32;
  const result = requireAutoBatch('auto_tree.25', 'hex_auto_tree', words * 4, (run, memory, ptr) => {
    const data = new Uint32Array(memory, ptr, words);
    data.set([prior, first, end, limit]);
    if (queue) {
      data.fill(0, 4, head);
      if (!prior && queue.counts) data.set(queue.counts, 4);
      if (prefix) {
        data[10] = 1;
        data[11] = queue.high;
        data.set(prefix, head);
      }
    }
    if (low) {
      data[10] = 2;
      data[11] = low.high;
      data.set(low.keys, head);
      data.set(low.probes, head + n);
    } else {
      const addresses = new BigUint64Array(memory, ptr + 4 * head, n + width);
      addresses.set(source, prefix ? prior : 0);
      if (extra) addresses.set(extra, n);
      if (targets) addresses.set(targets, n);
    }
    if (values) data.set(values, handles);
    if (run(ptr, words * 4, 25, n, width, mode)) return null;
    const split = handles + n - (end - first);
    if (data[0] > split - handles || data[1] > end - first) return null;
    if (extra) queue.metadata = {
      ids: data.slice(head, head + data[0]), complete: queue.cache && data[4] === 1,
    };
    // REG-TREE-QUEUE-PREFIX. An all-duplicate function page leaves
    // the previous immutable column unchanged. Do not copy it back.
    if (queue && (data[0] || data[1])) {
      const size = prior + data[0] + data[1];
      if (size > n || size > limit || size > slots) return null;
      queue.high = data[3];
      queue.prefix = data[2] && queue.cache && size < limit ? data.slice(handles + n, handles + n + size) : null;
    }
    return {
      eager: output && data.slice(handles, handles + data[0]),
      lazy: queue && data.slice(split, split + data[1]),
      hits: probes ? data.slice(head + 2 * n, handles - m) : !output && data.slice(handles, handles + n),
    };
  });
  const offset = prefix ? prior : 0;
  if (output) for (const i of result.eager) output.push(keys[(i & 0xfffff) - offset]);
  if (queue) for (const i of result.lazy) queue.lazy.push(keys[i - offset]);
  return queue ? result.eager : result.hits;
}

// The host retains opaque table snapshots between leases. Each row has a
// u64 VA, a proposed nonzero payload, and a canonical payload. WASM clears
// the proposal on duplicates and on exhaustion of the shared budget.
function addressStream(limit = 0xffffffff) {
  const tables = [];
  let size = 0, widest = 0;
  function batch(values, first, n, payload, lookup, canonical, output) {
    // Snapshot caller data before borrowing scratch. Transfer the compact
    // query once, leaving its in-place results live across all table pages.
    const end = 4 + 4 * n;
    const keys = new BigUint64Array(n);
    const proposals = payload && new Uint32Array(n);
    for (let i = 0; i < n; ++i) {
      keys[i] = values[first + i];
      if (proposals) proposals[i] = payload[first + i];
    }
    const slots = lookup ? 0 : Math.min(262144, 2 ** Math.ceil(Math.log2(Math.max(16, 4 * n))));
    const words = end + Math.max(3 * slots, widest);
    return requireAutoBatch('auto_tree.25', 'hex_auto_tree', 4 * words, (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, words);
      data[1] = size;
      data[2] = limit;
      new BigUint64Array(memory, ptr + 16, n).set(keys);
      if (proposals) data.set(proposals, 4 + 2 * n);
      data.fill(0, 4 + 3 * n, end);
      for (let j = 0; ; ++j) {
        if (j === tables.length) {
          if (lookup) break;
          widest = Math.max(widest, 3 * slots);
          tables.push({ used: 0, data: new Uint32Array(3 * slots) });
        }
        const table = tables[j], frozen = lookup || j + 1 < tables.length;
        data[0] = table.used;
        if (table.used) data.set(table.data, end);
        else data.fill(0, end, end + table.data.length);
        const length = end + table.data.length;
        data[3] = first;
        if (run(ptr, 4 * length, 25, n, table.data.length / 3, frozen ? 3 : proposals ? 2 : 6)) return null;
        // REG-TREE-PAGES (tests/wasm-auto-tree.test.mjs) verifies one lease
        // per query across pages. Read-only lookups never require a copy
        // back. An insertion always increments the occupied slot count.
        if (frozen) continue;
        if (table.used !== data[0]) {
          table.used = data[0];
          table.data.set(data.subarray(end, length));
        }
        size = data[1];
        if (!data[3]) break;
      }
      if (canonical) canonical.set(data.subarray(4 + 3 * n, end), first);
      return output ? data.slice(4 + 2 * n, 4 + 3 * n) : true;
    });
  }
  function add(values, output, payload = null, canonical = null) {
    for (let first = 0; first < values.length && size < limit; first += 65535) {
      const n = Math.min(65535, values.length - first);
      const accepted = batch(values, first, n, payload, false, canonical, output);
      if (output) for (let i = 0; i < n; ++i)
        if (accepted[i]) output.push(values[first + i]);
    }
  }
  function lookup(values) {
    const result = new Uint32Array(values.length);
    if (!tables.length) return result;
    for (let first = 0; first < values.length; first += 65535) {
      batch(values, first, Math.min(65535, values.length - first), null, true, result, null);
    }
    return result;
  }
  return { add, lookup, get size() { return size; } };
}

function classPools(strings, records) {
  const result = new Map(), labels = dictionary();
  let owners = dictionary();
  const pairs = [];
  function flush() {
    if (!pairs.length) return;
    const groups = owners.values.length - 1, head = 25 * groups;
    const input = new Uint32Array(head + pairs.length);
    for (let i = 0; i < groups; ++i) {
      const prior = result.get(owners.values[i + 1]) ?? [];
      input[25 * i] = prior.length;
      for (let j = 0; j < prior.length; ++j) input[25 * i + 1 + j] = labels.id(prior[j]);
    }
    input.set(pairs, head);
    const out = call(input, 27, groups, pairs.length / 2, 0, head);
    for (let i = 0; i < groups; ++i) {
      const offset = i * 25;
      result.set(owners.values[i + 1],
        Array.from(out.subarray(offset + 1, offset + 1 + out[offset]), id => labels.values[id]));
    }
    owners = dictionary();
    pairs.length = 0;
  }
  for (const [va, list] of strings) {
    const owner = records.get(va)?.owner;
    for (const text of list) {
      pairs.push(owners.id(owner), labels.id(text));
      if (pairs.length === 65536) flush();
    }
  }
  flush();
  return result;
}

// REG-TREE-QUEUE-SNAPSHOT (tests/wasm-auto-tree.test.mjs). Hold the
// priority-ordered inputs, not one copy of every hash table per source.
// A unique count is only needed for the folder fallback and when a batch
// could fill the budget. REG-TREE-QUEUE-COLUMNS: a fourth 65535-row
// function page can still fit with the entire prior queue. Spilling on
// join count copied every hash table even for a tail of duplicates.
function queueIndex(all, lazy, limit, counts, records) {
  const pending = [];
  let stream = null, firstLazy = 0, endLazy = 0, members;
  if (counts.reduce((n, size) => n + size, 0) > Math.min(limit, 458752)) counts = null;
  const packet = { limit, lazy, counts, records, prior: 0, first: 0, end: 0, prefix: null, cache: true };
  // Up to 458752 keys fit at 7/8 occupancy in one 8 MiB snapshot.
  function flush(final = false) {
    if (!pending.length) return;
    const prior = all.length + lazy.length;
    if (prior + pending.length > 458752) {
      stream = addressStream(limit);
      stream.add(all);
      stream.add(lazy);
      stream.add(pending.slice(0, firstLazy), all);
      stream.add(pending.slice(firstLazy, endLazy), lazy);
      stream.add(pending.slice(endLazy), all);
    } else {
      packet.prior = prior;
      packet.first = prior + firstLazy;
      packet.end = prior + endLazy;
      if (final) packet.cache = false;
      const rows = addressJoin(prior && !packet.prefix ? all.concat(lazy, pending) : pending, null, null, all, packet);
      if (!prior && counts) members = rows;
    }
    firstLazy = endLazy = pending.length = 0;
  }
  function add(rows, group) {
    if (!rows.length || all.length + lazy.length >= limit) return;
    if (stream) { stream.add(rows, group); return; }
    if (group === lazy) {
      firstLazy = pending.length;
      endLazy = firstLazy + rows.length;
    }
    for (const va of rows) {
      // A mixed host map may contain a key with observable conversion.
      // Re-read such keys on the next page, just as the full layout does.
      if (typeof va !== 'bigint') packet.cache = false;
      pending.push(va);
    }
    if (all.length + lazy.length + pending.length >= Math.min(limit, 458752)) flush();
  }
  return {
    add, flush, get metadata() { return packet.metadata; },
    get members() { return members; }, get size() { return all.length + lazy.length; },
  };
}

function semanticQueue(o, env, rmw, xrefs, callers, addresses, maxFunctions, records) {
  const { strings, apis, hints, nodes, folders, locality, intervals } = env;
  const all = [], lazy = [], index = queueIndex(all, lazy, maxFunctions,
    [strings.size, apis.size, hints.size, rmw.size, xrefs.length, callers.size], records);
  const inputs = [null, strings.keys(), apis.keys(), hints.keys(), rmw.keys(), xrefs, callers.keys()];
  let functionListFallback = false;
  function take(rows, list = false) {
    const batch = [];
    if (!rows) return;
    for (const entry of rows) {
      if (index.size >= maxFunctions) break;
      const va = list ? address(entry?.start ?? entry?.va ?? entry?.addr ?? entry?.address ?? entry) : entry;
      if (va != null) batch.push(va);
      if (batch.length === 65535) { index.add(batch, all); batch.length = 0; }
    }
    index.add(batch, all);
  }
  // Folder queues can contain thousands of small lists. Stream them into
  // one batch instead of leasing scratch once for every node.
  function* folderKeys() {
    const lists = [];
    enqueueFolders(nodes, list => lists.push(list));
    for (const list of lists) yield* list;
  }
  const plan = () => call(Uint32Array.of(index.size, folders.size, maxFunctions, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0), 26);
  for (const source of plan().subarray(3)) {
    if (source <= 6) take(inputs[source]);
    else if (source === 7 && nodes) take(folderKeys());
    else if (source === 8) take(addresses);
    else if (source === 9) take(env.rtti.keys());
    else if (source === 10) take(locality?.keys());
    else if (source === 11) {
      const rows = nodes?.get('Unclassified')?.functionAddrs;
      // REG-TREE-LAZY-ADDRESS-COLUMN. Read by index even if a provider
      // overrides the array iterator. The shared sorter keeps u64 columns
      // beyond the first lease instead of building an object per key.
      if (Array.isArray(rows)) index.add(sortedAddressColumn(addressColumn(rows)), lazy);
    } else if (source === 12) {
      index.flush();
      if (plan()[0]) take(folders.keys());
    } else if (source === 13) {
      if (env.hasRmwInput) take(intervals, true);
      else if (o.functions) {
        if (Array.isArray(o.functions) || ArrayBuffer.isView(o.functions)) take(o.functions, true);
        else {
          take(o.functions.symbols?.funcs, true);
          take(o.functions.funcs, true);
          if (Array.isArray(o.functions.functions)) take(o.functions.functions, true);
          else if (typeof o.functions.functionList === 'function') {
            try { take(o.functions.functionList(null, maxFunctions), true); }
            catch (error) {
              if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
              functionListFallback = true;
            }
          }
        }
      }
    }
  }
  index.flush(true);
  return { all, lazy, members: index.members, joined: index.metadata, functionListFallback };
}

// REG-TREE-QUEUE-METADATA. Keep the callback records as parallel
// arrays. A custom folder reader still receives a Map with first-key
// order and last-value wins. Ordinary maps keep live get() semantics.
function methodSnapshot(unified, rtti, raw) {
  const addresses = [];
  let backing = unified, refs = [], keys = [], collecting = true, unifiedKeys;
  if (unified._forEachAuto) {
    backing = null;
    unified._forEachAuto((va, language, className, _, isShared, slotIndex, sharedOwners) => {
      const ref = sharedOwners === undefined ? unified.get(va) : { language, className, isShared, slotIndex, sharedOwners };
      // REG-TREE-LIVE-METHODS (tests/wasm-auto-tree.test.mjs). A
      // retained visitor can replace slot 2 with 7 from rtti.get().
      // Keep later reads live without appending to the initial queue.
      if (!collecting && !backing) {
        const initial = snapshot();
        unifiedKeys ??= Array.from(initial.keys());
      }
      // REG-TREE-QUEUE-METADATA. A callback can repeat one address
      // indefinitely. Beyond one native page keep only distinct keys.
      if (backing || keys.length === 458752) snapshot().set(va, ref);
      else {
        keys.push(va);
        refs.push(ref);
      }
    }, references);
  }
  function snapshot(materialize = true) {
    if (!backing && materialize) {
      backing = new Map();
      for (let i = 0; i < keys.length; ++i) backing.set(keys[i], refs[i]);
      // Drop the callback columns without truncating an aliased key list.
      keys = [];
      refs = [];
    }
    return backing;
  }
  collecting = false;
  if (backing) unifiedKeys = Array.from(backing.keys());
  const rawKeys = Array.from(raw.keys()), rttiKeys = Array.from(rtti.keys());
  unifiedKeys ??= keys;
  const source = rawKeys.concat(unifiedKeys, rttiKeys);
  const begin = rawKeys.length, end = begin + unifiedKeys.length;
  const n = source.length, words = 4 + 3 * n + addressSlots(n);
  if (!backing && keys.length && words <= 2097152 &&
      source.every(va => typeof va === 'bigint' && va >= 0n && va <= 0xffffffffffffffffn)) {
    const column = addressColumn(source), low = lowAddresses(column), projected = [];
    requireAutoBatch('auto_tree.25', 'hex_auto_tree', 4 * words, (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, words);
      data.set([low?.high ?? 0, begin, end, low ? 0 : 0xffffffff]);
      if (low) data.set(low.keys, 4);
      else new BigUint64Array(memory, ptr + 16, n).set(column);
      if (run(ptr, words * 4, 25, n, 0, 42) || data[0] > n || data[1] > keys.length) return null;
      for (let i = 0; i < data[0]; ++i) {
        const id = data[4 + i], index = data[4 + 2 * n + i];
        if (id > keys.length || index >= n) return null;
        addresses.push(source[index]);
        projected.push(id ? refs[id - 1] : undefined);
      }
      if (data[1] !== keys.length) {
        unifiedKeys = [];
        for (let i = 0; i < data[1]; ++i) unifiedKeys.push(keys[data[4 + n + i]]);
      }
      return true;
    });
    return { addresses, unifiedKeys, projected, snapshot };
  }
  if (!backing) unifiedKeys = Array.from(snapshot().keys());
  const original = unifiedKeys.length === end - begin ? source : rawKeys.concat(unifiedKeys, rttiKeys);
  addressJoin(original, null, null, addresses);
  return { addresses, unifiedKeys, projected: null, snapshot };
}

function* metadata(unified, rtti, raw, tags) {
  const tagIds = new Map(Array.from(tags, (name, i) => [name, i + 1]));
  const { addresses, unifiedKeys, projected, snapshot } = methodSnapshot(unified, rtti, raw);
  yield;
  const rows = [], xrefs = [];
  // REG-TREE-QUEUE-METADATA. The dense CSR path consumes the rows
  // directly. Build a host index only for random access (host graph,
  // sibling pools, streamed queue or a mixed-key provider).
  let index, mixed = false, missingRefs = 0;
  const records = {
    rows,
    probes(capacity) {
      // Even a single string pool may need owners outside the queue
      // budget. Reuse its index instead of allocating a second column.
      if (index || mixed || !rows.length || rows.length > capacity) return null;
      const keys = new BigUint64Array(rows.length);
      for (let i = 0; i < rows.length; ++i) keys[i] = rows[i].va;
      return keys;
    },
    get(va) {
      if (!index) {
        index = new Map();
        for (const row of rows) index.set(row.va, row);
      }
      return index.get(va);
    },
  };
  // REG-TREE-META-SPARSE. Capture a reused link's slot and three-name
  // preview before the next lookup. Send only field bits and tag handles.
  const names = [], slots = [], lists = [], slotOwners = [];
  function fields(p, ref, name) {
    if (!ref) return 0;
    names[p] = name;
    slots[p] = ref.slotIndex;
    // REG-RTTI-SLOT-NAME (tests/wasm-auto-tree.test.mjs). Preserve the
    // display owner of the native slot handle separately from the card owner.
    const shared = ref.isShared;
    slotOwners[p] = shared === false ? name : null;
    const owners = ref.sharedOwners;
    lists[p] = Array.isArray(owners) && owners.length ? Array.prototype.slice.call(owners, 0, 3) : null;
    return Number(typeof name === 'string' && !!name) | (Number(Number.isInteger(slots[p])) << 1) |
      (Number(Array.isArray(owners)) << 2) | (Number(!!shared) << 3);
  }
  for (let base = 0; base < addresses.length;) {
    const limit = Math.min(addresses.length - base, 8192);
    const ids = [], header = new Uint32Array(2 * limit);
    let n = 0;
    for (; n < limit; ++n) {
      const va = addresses[base + n], x = raw.get(va), tags = x?.tags;
      const count = Array.isArray(tags) ? tags.length : 0;
      if (2 * (n + 1) + ids.length + count > 1048576) {
        if (!n) return autoWasmRequired('auto_tree.42', 'hex_auto_tree');
        break;
      }
      const ref = projected?.[base + n], live = snapshot(false);
      const u = live ? live.get(va) : ref, r = rtti.get(va), c = x?.cxxClass;
      if (ref !== undefined) ++missingRefs;
      const p = 4 * n;
      header[2 * n] = fields(p + 1, u, u?.className) | (fields(p + 2, r, r?.primaryOwner) << 4) |
        (fields(p + 3, c, c?.primaryOwner) << 8) |
        (Number(!!x && !!unified._hasCompleteOwnerAndSlot?.(va)) << 12) | (Number(!!c) << 13);
      header[2 * n + 1] = count;
      for (let i = 0; i < count; ++i) ids.push(tagIds.get(tags[i]) ?? 0);
    }
    requireAutoBatch('auto_tree.42', 'hex_auto_tree', 4 * (2 * n + ids.length), (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, 2 * n + ids.length);
      data.set(header.subarray(0, 2 * n));
      data.set(ids, 2 * n);
      if (run(ptr, data.byteLength, 42, n, ids.length, 1) || data[0] > n) return null;
      // All provider values were snapshotted above. Project the private
      // handles before releasing scratch, without copying an output page.
      for (let j=1;j<=data[0];++j) {
        const hit=data[j], i=hit&8191, va=addresses[base+i], p=4*i;
        if (i>=n) return null;
        if (typeof va !== 'bigint') mixed = true;
        const ref = projected?.[base + i];
        if (ref !== undefined) --missingRefs;
        rows.push({ va, ref,
          owner: names[p + ((hit >>> 24) & 3)], slot: slots[p + ((hit >>> 26) & 3)],
          slotOwner: slotOwners[p + ((hit >>> 26) & 3)],
          flags: hit & 0xff0000, sharedOwners: lists[p + (hit >>> 28)],
        });
        if (hit & (1 << 20)) xrefs.push(va);
      }
      return true;
    });
    base += n;
    yield;
  }
  // REG-TREE-REF-COVERAGE (tests/wasm-auto-tree.test.mjs). Dropping
  // unrelated xrefs leaves the method projection complete. Only a
  // dropped method needs the original references for folder lookup.
  return { records, xrefs, unifiedKeys, projected: !!projected, missingRefs, snapshot };
}

// The program index is columnar. Encode each node once and feed its edge
// columns directly to the engine. Aliases use the first index of each VA.
function csrOwners(graph, records, names, trimmed) {
  const { nodes, edgeSrc, edgeDst } = graph;
  const n = nodes.length, m = Math.min(edgeSrc.length, edgeDst.length);
  const result = new Map();
  if (!n || !m) return result;
  // REG-TREE-OWNER-COLUMNS. Join sparse owner handles to canonical
  // nodes in the same lease as the incoming edges. Keep typed identity:
  // a string key or 2^64 in a mixed host Map cannot name CSR node 0n.
  const required = 4 + 3 * (n + records.rows.length) + addressSlots(n);
  const words = 3 * (n + m);
  if (n > 65536 && m > n && Math.max(words, required) <= 2097152) {
    const keys = addressColumn(nodes), ids = new Uint32Array(records.rows.length);
    const addresses = new BigUint64Array(records.rows.length);
    let size = 0;
    for (const record of records.rows) {
      const va = record.va;
      const id = trimmed.get(record.owner);
      if (!id || typeof va !== 'bigint' || address(va) === null) continue;
      addresses[size] = va;
      ids[size++] = id;
    }
    const [block] = edgeBlocks(edgeSrc, edgeDst, 0, m, m);
    const snapshot = required - 3 * (records.rows.length - size), bytes = 4 * Math.max(snapshot, words);
    const packed = requireAutoBatch('auto_tree.48', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, bytes / 4);
      data.set([0, 0, 0, 0xffffffff]);
      const vas = new BigUint64Array(memory, ptr + 16, n + size);
      vas.set(keys);
      vas.set(addresses.subarray(0, size), n);
      data.set(ids.subarray(0, size), snapshot - size);
      if (run(ptr, 4 * snapshot, 25, n, size, 39)) return null;
      data.set(block.src, 3 * n + m);
      data.set(block.dst, 3 * n + 2 * m);
      if (run(ptr, 4 * words, 48, n, m, 0) || data[0] < 2 * n || data[0] > 3 * n + m) return null;
      return data.slice(2 * n, data[0]);
    });
    recordWasmCall('auto_tree.25');
    for (let i = 0; i < packed.length;) {
      const header = packed[i++], count = header & 15, labels = [];
      for (let j = 0; j < count; ++j) labels.push(names.values[packed[i++]]);
      result.set(nodes[header >>> 4], labels);
    }
    return result;
  }
  const columns = new Uint32Array(2 * n);
  // The insert result already carries the first occurrence, including
  // aliases resolved by earlier pages (REG-AUTO-CSR-OWNERS).
  const canonical = addressJoin(nodes);
  for (let i = 0; i < n; ++i) {
    const va = nodes[i];
    columns[i] = canonical[i] - 1;
    columns[n + i] = trimmed.get(records.get(va)?.owner) ?? 0;
  }
  // REG-AUTO-CSR-OWNERS: 65535 edges, both full node columns and 32768
  // owner rows fit in 4 MiB. Keep the target window resident across blocks.
  // Each edge can be accepted in only one window. Collect its order by
  // block and position so the original first-accepted order survives.
  // REG-LARGE-GAME-GRAPH: narrow the target window for larger graphs.
  const block = Math.min(m, 65535);
  const width = Math.min(n, 32768, Math.floor((1048576 - 1 - 2 * n - 3 * block) / 10));
  const state = new Uint32Array(10 * n), head = 1 + 2 * n, accepted = [];
  // Cap the host order column below 4 MiB even on external graphs. At
  // most one edge per target survives, so accepted is bounded by n.
  for (let group = 0; group < m; group += 16 * block) {
    const stop = Math.min(m, group + 16 * block);
    const order = new Uint32Array(stop - group);
    const blocks = edgeBlocks(edgeSrc, edgeDst, group, stop, block);
    csrBatch(21, head + width * 10 + 3 * block, (data, step) => {
      data.set(columns, 1);
      for (let first = 0; first < n; first += width) {
        const span = Math.min(width, n - first), start = head + 10 * span;
        data[0] = first;
        if (!group) data.fill(0, head, start);
        else data.set(state.subarray(first * 10, (first + span) * 10), head);
        for (let j = 0; j < blocks.length; ++j) {
          const { src, dst } = blocks[j], count = src.length;
          data.set(src, start);
          data.set(dst, start + count);
          const offset = start + 2 * count;
          if (!step(n, count, span | 0x80000000)) return false;
          const used = data[offset];
          for (let i = 0; i < used; ++i)
            order[j * block + data[start + i]] = data[start + count + i];
        }
        state.set(data.subarray(head, start), first * 10);
      }
      return true;
    });
    for (const id of order) if (id) accepted.push(id - 1);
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
  const owners = dictionary();
  for (const record of records.rows) owners.id(record.owner);
  const raw = owners.values.slice(1);
  const labels = transform(raw, 15);
  const trimmed = new Map(raw.map((name, i) => [name, names.id(labels[i])]));
  if (!(graph instanceof Map) && graph.nodes instanceof BigUint64Array && graph.nodes.length <= CALL_GRAPH_NODE_LIMIT &&
      graph.edgeSrc instanceof Uint32Array && graph.edgeDst instanceof Uint32Array)
    return csrOwners(graph, records, names, trimmed);
  // REG-TREE-CALLER-RUNS. Intern both endpoints in a page-local
  // dictionary. Run IDs distinguish Map entries that normalize to the
  // same VA. Continued groups carry opaque state, never edge lists.
  const keys = new Map(), links = [];
  function slot(va) {
    if (!keys.has(va)) keys.set(va, keys.size);
    return keys.get(va);
  }
  function flush(final = false) {
    if (!links.length) return;
    const head = 11 * keys.size, bytes = 4 * (head + links.length), vas = Array.from(keys.keys());
    requireAutoBatch('auto_tree.51', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, bytes / 4);
      data.fill(0, 0, head);
      if (state.size) for (let i = 0; i < vas.length; ++i) {
        const prior = state.get(vas[i]);
        if (prior) data.set(prior, 11 * i);
      }
      data.set(links, head);
      if (run(ptr, bytes, 51, vas.length, links.length / 4, 0) || data[head] > links.length / 4) return null;
      if (!final) for (let i = 0; i < vas.length; ++i)
        if (data[11 * i]) state.set(vas[i], data.slice(11 * i, 11 * i + 11));
      for (let i = head + 1; i <= head + 2 * data[head]; i += 2) {
        const va = vas[data[i]];
        if (va == null || !names.values[data[i + 1]]) return null;
        if (!result.has(va)) result.set(va, []);
        result.get(va).push(names.values[data[i + 1]]);
      }
      return true;
    });
    keys.clear();
    links.length = 0;
  }
  const owner = va => trimmed.get(records.get(va)?.owner) ?? 0;
  function write(from, to, run = 0, name = owner(from)) {
    if (from == null || to == null) return;
    if (links.length === 4 * 32768) flush();
    links.push(slot(from), slot(to), run, name);
  }
  if (graph instanceof Map) {
    let run = 0;
    for (const [from, rows] of graph) {
      if (!(Array.isArray(rows) || rows instanceof Set)) continue;
      const source = address(from), name = owner(source);
      ++run;
      for (const to of rows) write(source, address(to), run, name);
    }
  } else if (graph.nodes && graph.edgeSrc && graph.edgeDst) {
    for (let i = 0; i < Math.min(graph.edgeSrc.length, graph.edgeDst.length); ++i)
      write(address(graph.nodes[graph.edgeSrc[i]]), address(graph.nodes[graph.edgeDst[i]]));
  }
  flush(true);
  return result;
}

function intervals(items) {
  const sorted = ordered(items), ranges = [];
  const state = new Uint32Array(6);
  for (let base = 0; base < items.length; base += 32768) {
    const n = Math.min(32768, items.length - base), data = new Uint32Array(10 + n * 6 + Math.ceil(n/16));
    data.set(state);
    const values = new BigUint64Array(data.buffer, 24, 3*n+2);
    for (let i = 0; i < n; ++i) {
      const row = items[sorted[8 * (base + i) + 4]];
      // REG-TREE-EXCLUSIVE. End and length can reach 2^64. Keep
      // their high bits separate from the zero (unspecified) sentinel.
      const top = 1n << 64n, end = row.end ?? 0n, size = row.size ?? 0n;
      if (row.va<0n || row.va>=top || end<0n || end>top || size<0n || size>top)
        autoWasmRequired('auto_tree.32','hex_auto_tree');
      values[3 * i] = row.va;
      values[3 * i + 1] = end === top ? 0n : end;
      values[3 * i + 2] = size === top ? 0n : size;
      const flags = Number(end === top) | (Number(size === top) << 1);
      data[10 + 6 * n + (i >>> 4)] |= flags << (2 * (i & 15));
    }
    call(data, 32, n, 1, Number(base + n === items.length));
    state.set(data.subarray(0, 6));
    for (let i = 0; i < state[1]; ++i) ranges.push({ start: values[2 * i], end: values[2 * i + 1] });
  }
  Object.defineProperty(ranges, Symbol.for('hex.normalizedFunctions'), { value: true });
  return ranges;
}

function readRmw(o, intervals) {
  const hits = [], addresses = [], sites = [];
  for (const source of [o.rmw, o.x86Rmw]) {
    for (const hit of (Array.isArray(source) ? source : source?.hits ?? [])) {
      // REG-NAME-UNIT-STEP: the scanner marks fields that only count by one.
      if (!hit || typeof hit !== 'object' || (hit.flags & 16)) continue;
      const va = address(hit.fnVa ?? hit.addr ?? hit.funcVa);
      if (va == null) {
        const off = address(hit.loadOff ?? hit.storeOff ?? hit.arithOff);
        if (off == null) continue;
        sites.push({ off, hit: hits.length });
      }
      hits.push(hit);
      addresses.push(va);
    }
  }
  resolveSites(sites, { functions: intervals, textVa: o.textVa }, (va, i) => { addresses[i] = va; });
  const result = new Map();
  for (let base = 0; base < hits.length; base += 131072) {
    // REG-TREE-RMW. Snapshot clamped getters before borrowing scratch.
    // Later pages include prior totals. WASM chooses the first row per VA.
    const size = Math.min(131072, hits.length - base);
    const keys = new BigUint64Array(size), clamp = new Uint8Array(size);
    const counts = result.size ? new Uint32Array(size) : null;
    let n = 0;
    for (let i = base; i < base + size; ++i) {
      const va = addresses[i];
      if (va == null) continue;
      keys[n] = va;
      clamp[n] = Number(!!hits[i].clamped);
      if (counts) {
        const previous = result.get(va);
        counts[n] = previous?.count ?? 0;
        clamp[n] |= Number(!!previous?.clamped) << 1;
      }
      ++n;
    }
    if (!n) continue;
    const slots = 2 ** Math.ceil(Math.log2(Math.max(16, 2 * n)));
    const end = 4 + 3 * n + slots, flags = end + (counts ? n : 0);
    const bytes = 4 * (flags + Math.ceil(n / 4));
    requireAutoBatch('auto_tree.50', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, bytes / 4);
      new BigUint64Array(memory, ptr + 16, n).set(keys.subarray(0, n));
      if (counts) data.set(counts.subarray(0, n), end);
      new Uint8Array(memory, ptr + 4 * flags, n).set(clamp.subarray(0, n));
      if (run(ptr, bytes, 50, n, slots, Number(!!counts)) || data[0] > n) return null;
      for (let i=4;i<4+2*data[0];i+=2) {
        const index=data[i]&0x7fffffff;
        if (index>=n) return null;
        result.set(keys[index], { count: data[i+1], clamped: !!(data[i]>>>31) });
      }
      return true;
    });
  }
  return result;
}

function matchMasks(patterns, texts) {
  const dictionary = encodeLexicon(patterns.map((re, id) => [7, id, re]));
  return selectorMaskBatch(dictionary, texts, true);
}

// REG-TREE-OWNER-SUBJECT. The names here are private interned strings.
// Only literal misses need a JS string, all hits use dictionary handles.
function* ownerSubjects(dict, names) {
  const rules = encodeLexicon([[0, 0, Array.from(dict.generic).join('|')],
    ...dict.subjects.map(({ re }, i) => [1, i, re])]);
  const classes = [null], bytes = 4194304;
  for (let base = 1; base < names.length;) {
    let n = 0, units = rules.length;
    while (base + n < names.length && n < 8192 && units < 180000) units += names[base + n++].length;
    requireAutoBatch('auto_tree.23', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const header = new Uint32Array(memory, ptr, 3 * n);
      const text = new Uint16Array(memory, ptr + 12 * n, (bytes - 12 * n) / 2);
      text.set(rules);
      let pos = rules.length;
      for (let i = 0; i < n; ++i) {
        const name = names[base + i];
        if (name.length > 65535) return null;
        header[3 * i] = name.length;
        for (let j = 0; j < name.length; ++j) text[pos++] = name.charCodeAt(j);
      }
      if (run(ptr, bytes, 23, n, rules.length, units)) return null;
      pos = 0;
      for (let i = 0; i < n; ++i) {
        const mask = header[3 * i], raw = header[3 * i + 1], id = header[3 * i + 2];
        if (raw > 65535 || id > 40 || pos + raw + id > text.length) return null;
        const subject = raw ? { ja: readUnits(text, pos, raw), en: readUnits(text, pos + raw, id) || 'Target' } : null;
        classes.push({ name: names[base + i], mask, subject });
        pos += raw + id;
      }
      return true;
    });
    base += n;
    yield;
  }
  return classes;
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

// REG-TREE-CARDS. Snapshot each distinct label once per packet. Keep
// sub-batches within the matcher work limit even if every row references
// the same pool. Only the selected siblings count on a single large row.
function semanticCards(rows, header, totals, markers, purposes, empty, rules) {
  for (let base = 0; base < rows.length;) {
    const data = [rules.length], keys = new Map(), owners = new Map(), labels = [], types = dictionary();
    let end = base, units = rules.length, expanded = units;
    function label(text, owner = null) {
      const table = owner ? owners : keys;
      const prior = table.get(text);
      if (prior) return prior;
      // REG-TREE-OWNER-POOL. Send one subject and pool per distinct
      // owner. Reserve the whole span before interning its labels.
      if (owner) data.push(owner.mask, owner.pool.length);
      const id = data.length, group = markers.get(text) ?? empty;
      table.set(text, id);
      data.push(group.length, group[0]?.id ?? 0, purposes.get(text) ?? 0);
      for (const item of group) data.push(types.id(item.type));
      if (owner) {
        let at = data.length;
        data.length += owner.pool.length;
        for (const name of owner.pool) data[at++] = label(name);
      } else {
        labels[id] = text;
        data.push(units);
        units += 1 + text.length;
      }
      return id;
    }
    // Reserve room for native scratch in the 4 MiB lease. The marker
    // table can exceed 1 MiB by one row (at most 57 labels and 12 hints).
    while (end < rows.length && data.length < 262144) {
      const { owner, own, api, hints } = rows[end];
      let size = owner?.units ?? 0;
      for (const text of own) size += 1 + text.length;
      for (const text of api) size += 1 + text.length;
      if (end > base && expanded + size > 240000) break;
      expanded += size;
      // REG-TREE-CARD-SPANS. Keep an owner handle inline for rows
      // without direct evidence. Only a nonempty list needs an offset.
      const p = 2 * end++, id = owner ? label(owner.name, owner) : 0;
      const count = hints.length + own.length + api.length;
      if (!count) { header[p] = id; continue; }
      data.push(id, hints.length | (own.length << 8) | (api.length << 16));
      header[p + 1] |= 1 << 24;
      let pos = header[p] = data.length;
      data.length += count;
      for (const text of hints) data[pos++] = types.id(text);
      for (const text of own) data[pos++] = label(text);
      for (const text of api) data[pos++] = label(text);
    }
    if (!keys.size) data[0] = units = 0;
    const n = end - base, head = 4 + 2 * n + data.length, bytes = 4194304;
    requireAutoBatch('auto_tree.41', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      if (4 * head + 2 * units > bytes) return null;
      const words = new Uint32Array(memory, ptr, bytes / 4);
      words.set(totals);
      words.set(header.subarray(2 * base, 2 * end), 4);
      words.set(data, 4 + 2 * n);
      const text = new Uint16Array(memory, ptr + 4 * head, units);
      if (units) text.set(rules);
      let pos = rules.length;
      for (const name of keys.keys()) {
        if (name.length > 65535) return null;
        text[pos++] = name.length;
        for (let i = 0; i < name.length; ++i) text[pos++] = name.charCodeAt(i);
      }
      // REG-TREE-CARD-WIRE. One decision word followed by at most
      // twelve sibling and twelve type handles per function.
      if (run(ptr, bytes, 41, n, data.length, units | 0xe0000000)) return null;
      if (words[3] < 4 + n || words[3] > 4 + 25 * n) return null;
      totals.set(words.subarray(0, 3));
      let read = 4;
      for (; base < end; ++base) {
        const row = rows[base], decision = words[read++];
        const siblings = (decision >>> 22) & 15, count = decision >>> 26;
        row.decision = decision;
        row.siblings = siblings ? [] : empty;
        row.types = count ? [] : empty;
        for (let j = 0; j < siblings; ++j) row.siblings.push(labels[words[read++]]);
        for (let j = 0; j < count; ++j) row.types.push(types.values[words[read++]]);
      }
      return read === words[3] ? true : null;
    });
  }
}

// REG-OVERVIEW-PACE. Every step ends with scratch released and the queue
// position in locals, so another view can use the engine in between.
function* semanticSteps(o, env) {
  const { unified, rtti, folders, nodes, locality, strings, apis, hints, intervals, dict, view } = env;
  const { maxFunctions } = policy(o);
  const { records, xrefs, unifiedKeys, projected, missingRefs, snapshot } = yield* metadata(unified, rtti, env.xrefs, dict.tags);
  yield;
  const rmw = readRmw(o, intervals);
  yield;
  const callers = callerOwners(o.callgraph, records);
  yield;
  const pools = classPools(strings, records);
  yield;
  const { all, lazy, members, joined, functionListFallback } =
    semanticQueue(o, env, rmw, xrefs, callers, unifiedKeys, maxFunctions, records);
  yield;
  // REG-TREE-QUEUE-COLUMNS: the native mask covers the complete
  // private evidence prefix or is absent. An eager tail added after
  // that prefix cannot carry evidence. External providers remain live.
  function evidence(map, i, bit) {
    if (!members || (i < members.length && (members[i] & (1 << bit)))) return map.get(all[i]);
  }
  const owners = dictionary(), roles = new Map(), labels = new Set(), apiNames = new Set();
  const empty = view.empty.ownStrings;
  const read = folders._readAuto;
  // REG-TREE-QUEUE-METADATA. A custom reader can reorder the keys.
  // Preserve its four original arguments and use live keyed lookups.
  const indexed = joined && (read == null || read === readAutoFolders);
  function recordAt(i, va) {
    if (!indexed || (!joined.complete && i >= joined.ids.length)) return records.get(va);
    const id = joined.ids[i];
    if (!id) return;
    // REG-TREE-QUEUE-METADATA (tests/wasm-auto-tree.test.mjs).
    // A host key of 2^64 must not supply metadata for 0n.
    const row = records.rows[id - 1];
    return row.va === va ? row : undefined;
  }
  const lookup = projected && read === readAutoFolders ? (i, va) => {
    const live = snapshot(false);
    if (live) return live.get(va);
    return recordAt(i, va)?.ref ?? (missingRefs ? snapshot().get(va) : undefined);
  } : null;
  let folderIds;
  if (lookup) folderIds = read.call(folders, all, references, unified, null, lookup);
  else if (read != null) folderIds = Reflect.apply(read, folders, [all, references, unified, snapshot()]);
  yield;
  // Keep references and handles to avoid a second join per field.
  const folderNodes = new Array(all.length), metadataRows = new Array(all.length);
  const ownStrings = new Array(all.length), calls = new Array(all.length);
  const ownerIds = new Uint32Array(all.length);
  for (let i = 0; i < all.length; ++i) {
    const va = all[i], rec = recordAt(i, va);
    const node = nodes?.get(folderIds ? folderIds[i] : folders.get(va));
    folderNodes[i] = node;
    metadataRows[i] = rec;
    if (rec?.owner) ownerIds[i] = owners.id(rec.owner);
    const path = node?.fullPath;
    if (typeof path === 'string' && path) roles.set(path, null);
    const own = ownStrings[i] = evidence(strings, i, 20) ?? empty;
    const api = calls[i] = evidence(apis, i, 21) ?? empty;
    for (const s of own) labels.add(s);
    for (const s of api) apiNames.add(s);
  }
  yield;
  const classes = yield* ownerSubjects(dict, owners.values);
  for (let i = 1; i < classes.length; ++i) {
    const owner = classes[i];
    labels.add(owner.name);
    owner.pool = pools.get(owner.name) ?? empty;
    owner.units = 0;
    for (const s of owner.pool) { labels.add(s); owner.units += 1 + s.length; }
  }
  const pathNames = Array.from(roles.keys());
  const roleNames = transform(pathNames, 7, Array.from(dict.folderSubjects.keys()).join('|'));
  for (let i = 0; i < pathNames.length; ++i) roles.set(pathNames[i], dict.folderSubjects.get(roleNames[i]));
  // REG-NAME-CONFIDENCE. Which actions each call shows by itself; the engine
  // combines them with the function's texts and grades the name.
  const purposes = new Map(), apiTexts = Array.from(apiNames);
  for (const text of apiTexts) labels.add(text);
  for (const hit of yield* matchesSteps(dict.purposes, apiTexts))
    purposes.set(apiTexts[hit.index], purposes.get(apiTexts[hit.index]) | (1 << hit.id));
  const labelsList = Array.from(labels), markers = new Map();
  for (const hit of yield* matchesSteps(dict.crypto.map(x => x.re), labelsList)) {
    const text = labelsList[hit.index];
    if (!markers.has(text)) markers.set(text, []);
    markers.get(text).push({ id: hit.id, type: dict.crypto[hit.id].label ?? hit.term });
  }

  const byFunction = new view.Map(view.empty, view.low);
  const totals = new Uint32Array(4);
  totals[0] = lazy.length;
  const rules = encodeLexicon([
    ...dict.purposes.map((re, i) => [0, i, re]),
    ...dict.subjects.map(({ re }, i) => [1, i, re]),
  ]);
  const rows = [], input = new Uint32Array(2 * Math.min(all.length, 1024));
  for (let base = 0; base < all.length; base += 1024) {
    const n = Math.min(all.length - base, 1024);
    if (rows.length > n) rows.length = n;
    // Collect host callbacks before borrowing scratch, including locality
    // lookups which may reenter the engine. The engine decides confidence,
    // actions and which of these references appear in the final card.
    for (let i = 0; i < n; ++i) {
      const index = base + i, va = all[index], rec = metadataRows[index];
      const node = folderNodes[index], ownerId = ownerIds[index];
      const mutation = evidence(rmw, index, 23), callerOwners = evidence(callers, index, 25) ?? empty;
      const local = locality ? locality.has(va) :
        ['va-locality-class', 'va-locality-ns'].includes(o.virtualTree?.getFunctionSource?.(va));
      const row = rows[i] ??= {};
      row.owner = classes[ownerId];
      row.own = ownStrings[index];
      row.api = calls[index];
      row.hints = evidence(hints, index, 22) ?? empty;
      row.mutation = mutation;
      row.callers = callerOwners;
      input[2 * i + 1] = rec?.flags | (SOURCE.indexOf(node?.source || '') & 255) |
        ((KIND.indexOf(node?.kind) & 15) << 8) | ((env.sizes.get(va) ?? 0) << 12) | (Number(local) << 16) | (Number(!!mutation?.count) << 18) |
        (Number(mutation?.clamped) << 19) | (Number(!!callerOwners.length) << 21) |
        (Number(!!roles.get(node?.fullPath)) << 22);
    }
    semanticCards(rows, input, totals, markers, purposes, empty, rules);
    for (let i = 0; i < n; ++i) {
      const index = base + i, va = all[index], rec = metadataRows[index];
      const node = folderNodes[index], ownerId = ownerIds[index];
      const { decision, own, api, types, siblings, mutation, callers: callerOwners } = rows[i];
      const owner = rec?.owner ?? null;
      const path = node?.fullPath ?? null, confidence = ['low', 'medium', 'high'][(decision >>> 2) & 3];
      const write = !!(decision & (1 << 14)), mode = decision & 3;
      const details = mode ? view.empty : { ownStrings: own, apiCalls: api, siblingStrings: siblings,
        cryptoTypes: types, writesGlobalSingleton: write, callerOwners };
      let naming = mode === 2 && classes[ownerId].naming;
      if (!naming) {
        const actions = [dict.actions[(decision >>> 4) & 15], dict.actions[(decision >>> 8) & 15]].filter(Boolean);
        const id = (decision >>> 15) & 63;
        const subject = id === 33 ? roles.get(path) : id === 34 ? classes[ownerId].subject ?? dict.data
          : dict.subjects[id - 1] ?? dict.data;
        naming = view.format(subject, actions, confidence, owner, path, own, siblings,
          api, types, write, mutation, callerOwners, !!(rec?.flags & (1 << 23)), rec?.sharedOwners ?? empty);
        if (mode === 2) classes[ownerId].naming = naming;
      }
      const slot = decision & (1 << 21) ? null : rec?.slot ?? null;
      byFunction._superSet(va, new view.Card(va, owner, path, slot, details, naming, rec?.slotOwner, env.bodies));
    }
    yield;
  }
  if (lazy.length) byFunction._unclassifiedAddrs = lazy;
  return { byFunction, stats: {
    totalScored: byFunction.size, highCount: totals[2], mediumCount: totals[1], lowCount: totals[0],
    elapsedMs: Math.round((view.now() - env.started) * 100) / 100,
    ...(functionListFallback ? { functionListFallback: true } : {}),
  } };
}

function treeSummary(first, second, third, fourth, nodes, truncated, partial) {
  const out = call(Uint32Array.of(first, second, third, fourth, nodes, Number(truncated), Number(partial),
    0, 0, 0, 0, 0), 36);
  return { source: SOURCE[out[7]], confidence: ['low', 'medium', 'high'][out[8]],
    functions: out[9], folders: out[10], completeness: out[11] ? 'partial' : 'complete' };
}

// REG-TREE-ID-WINDOW. Only collisions need extra probes of the public
// ID Map. Pass the occupancy bitmap, never the path text or the Map.
function collisionId(nodes, path) {
  const bits = new Uint32Array(1);
  for (let first = 1; ; first += 8) {
    bits[0] = 0;
    for (let i = 0; i < 8; ++i) bits[0] |= Number(nodes.has(path + '#' + (first + i))) << i;
    const suffix = call(bits, 49, first)[0];
    if (suffix) return path + '#' + suffix;
  }
}

// The child Maps store previously published handles. Native planning
// handles aliases within a packet and allocates all new nodes in order.
function planPaths({ state, append }, paths) {
  const { childMaps, firstSeg, firstIdx, allNodes } = state;
  for (let base = 0; base < paths.length;) {
    let count = 0, end = base;
    while (end < paths.length && count + paths[end].parts.length <= 65536)
      count += paths[end++].parts.length;
    if (end === base) {
      // REG-TREE-CHAIN. A single path may span several leases. Mark
      // intermediate chunks as prefixes, even if the cap lands on the
      // last segment in this chunk.
      const path = paths[base++];
      for (let first = 0; first < path.parts.length; first += 65536) {
        const chunk = { ...path, cache: null, parent: path.index ?? path.parent,
          parts: path.parts.slice(first, first + 65536), more: first + 65536 < path.parts.length };
        planPaths({ state, append }, [chunk]);
        path.index = chunk.index;
        path.id = chunk.id;
        if (chunk.capped) break;
      }
      path.cache?.set(path.name, path.id);
      continue;
    }
    if (!count) { base = end; continue; }
    const names = new Map([['root', 1], ['Unclassified', 2]]);
    const slots = 2 ** Math.ceil(Math.log2(count * 2));
    const input = new Uint32Array(4 + 4 * count);
    input[0] = allNodes.length;
    input[1] = state.maxNodes;
    let at = 4;
    for (let j = base; j < end; ++j) {
      const { parts, kind = 1, alternative, more } = paths[j];
      let parent = paths[j].parent ?? 0;
      input[at + 3] = parent;
      for (let i = 0; i < parts.length; ++i) {
        const part = kind === 5 ? '__reserved:Unclassified' : parts[i];
        if (!names.has(part)) names.set(part, names.size + 1);
        if (parent !== undefined) {
          const map = childMaps[parent];
          parent = map ? map.get(part) : firstSeg[parent] === part ? firstIdx[parent] : undefined;
        }
        input[at] = names.get(part);
        input[at + 1] = parent;
        input[at + 2] = Number(!i) | (Number(!more && i + 1 === parts.length) << 1)
          | (kind << 2) | (Number(!!alternative) << 5);
        at += 4;
      }
    }
    const bytes = input.byteLength + slots * 4;
    requireAutoBatch('auto_tree.35', 'hex_auto_tree', bytes, (run, memory, ptr) => {
      const data = new Uint32Array(memory, ptr, input.length);
      data.set(input);
      if (run(ptr, bytes, 35, count, slots, 1)) return null;
      input.set(data);
      return true;
    });
    if (input[2]) state.truncated = true;
    at = 4;
    for (let j = base; j < end; ++j) {
      const { route, cache, name, parts, confidence = 'high' } = paths[j];
      let index = 0;
      for (const part of parts) {
        index = input[at + 1];
        const action = input[at + 2] & 7;
        if (action === 6) allNodes[index].kind = 'class';
        else if (action) append(state, input[at + 3], part, KIND[action], SOURCE[route], confidence,
          action === 5 ? '__reserved:Unclassified' : part, collisionId, input[at + 2] & 8);
        at += 4;
      }
      paths[j].index = index;
      paths[j].id = index ? allNodes[index].id : undefined;
      paths[j].capped = input[3];
      cache?.set(name, paths[j].id);
    }
    base = end;
  }
}

function folder(hierarchy, parts, kind, route, confidence) {
  const request = { parts, kind, route, confidence };
  planPaths(hierarchy, [request]);
  return request.id;
}

// Read method arrays only when the native plan requests them. Lazy class
// records expose a count without materializing their methods.
function bindClasses(classes, source, indexed, hierarchy, publish, language = null) {
  if (!Array.isArray(classes) || !classes.length) return;
  const skip = call(new Uint32Array(1), 37, 0, indexed, source)[0];
  function enumerate(ingest) {
    for (let start = 0; start < classes.length; start += 8192) {
      const batch = [], flags = new Uint32Array(1 + Math.min(8192, classes.length - start));
      for (let i = start; i < Math.min(classes.length, start + 8192); ++i) {
        const cls = classes[i];
        if (!cls || typeof cls !== 'object') continue;
        let methods, extra, count;
        if (skip && typeof cls._methodCount === 'number') count = cls._methodCount;
        else if (skip && typeof cls.methodCount === 'number') count = cls.methodCount;
        else {
          methods = Array.isArray(cls.methods) ? cls.methods : [];
          extra = source === 2 && !language && Array.isArray(cls.classMethods) ? cls.classMethods : [];
          count = methods.length + extra.length;
        }
        batch.push({ cls, methods, extra });
        flags[batch.length] = Number(count !== 0);
      }
      call(flags, 37, batch.length, indexed, source);
      for (let i = 0; i < batch.length; ++i) {
        const mode = flags[i + 1];
        if (!mode) continue;
        const { cls, methods, extra } = batch[i];
        const lang = language ?? cls.language;
        const name = language && source === 2 ? cls.name : source === 2 ? cls.className ?? cls.name : cls.className;
        if (mode === 1) { ingest(null, lang, name); continue; }
        for (const list of [methods, extra]) for (const m of list) {
          const raw = (source === 2 && language !== 'swift' ? m?.imp : null) ?? m?.fnVa ?? m?.addr ?? m?.va;
          const va = address(raw);
          if (va != null) ingest(va, lang, name, !source && m?.isShared, !source && m?.sharedOwners);
        }
      }
    }
  }
  bindFolders(null, hierarchy, publish, false, enumerate, source === 2 && !language);
}

// Bind the language and class cache before exposing the lazy Map. Its
// resolver only projects the route already chosen for this spelling.
function bindFolders(source, hierarchy, publish, rttiOnly = false, enumerate = null, apple = false) {
  const caches = new Map(), queue = [], pending = new Set();
  function flush() {
    if (!queue.length) return;
    const langs = dictionary(), names = dictionary();
    for (const row of queue) { langs.id(row.lang); names.id(row.name); }
    const languages = transform(langs.values.slice(1), 18);
    const clean = transform(names.values.slice(1), 15);
    const input = new Uint32Array(4 * queue.length);
    const { maxDepth, preSplit } = hierarchy;
    const assigned = pending.size && assignedFolders(hierarchy, queue.map(row => row.va ?? 0n));
    queue.forEach(({ va, name, lang, shared }, i) => {
      input[4 * i] = Number(languages[langs.id(lang) - 1]);
      input[4 * i + 1] = Number(!!clean[names.id(name) - 1]);
      input[4 * i + 2] = Number(!!shared) | (Number(va != null && !!assigned && !!assigned(va, i)) << 1)
        | (Number(apple) << 2) | (Number(!!enumerate) << 3);
      const pre = preSplit.get(name);
      input[4 * i + 3] = pre ? pre.namespacePath.length + 1 : 0;
    });
    const result = call(input, 28, queue.length, maxDepth);
    const paths = [], cpp = [], swift = [];
    queue.forEach((row, i) => {
      const { name, lang } = row;
      row.note = result[4 * i];
      row.sharedRoute = result[4 * i + 1];
      const route = row.route = result[4 * i + 3];
      if (!caches.has(lang)) caches.set(lang, new Map());
      const cache = row.cache = caches.get(lang);
      if (!route || route === 4 || cache.has(name)) return;
      cache.set(name, undefined);
      const request = row.path = { name, cache, route, parts: [] };
      if (route === 2) request.parts = ['ObjC', clean[names.id(name) - 1]];
      else if (route === 3) swift.push(request);
      else if (preSplit.has(name)) {
        const cls = preSplit.get(name);
        const parts = [...cls.namespacePath, cls.shortClassName];
        const merge = result[4 * i + 2];
        if (merge) parts.splice(merge - 1, parts.length, parts.slice(merge - 1).join('::'));
        request.parts = parts.filter(Boolean);
      } else cpp.push(request);
    });
    for (const batch of [cpp, swift]) {
      const split = transform(batch.map(x => x.name), Number(batch === swift), '', maxDepth);
      for (let i = 0; i < split.length; ++i) batch[i].parts = split[i].split('\0').filter(Boolean);
    }
    // REG-TREE-SHARED-PATHS. Anonymous methods always request their
    // shared path in encounter order. A named shared method must wait for
    // its primary result (e.g. a failed path at maxNodes) before consulting
    // the provider, so only an unresolved primary needs a publication barrier.
    const shared = [];
    let first = 0, sharedCount = 0;
    for (let i = 0; i < queue.length; ++i) {
      const row = queue[i];
      if (row.path) paths.push(row.path);
      if (row.route === 4 && row.va != null && row.note) {
        const owners = row.owners === undefined ? source?.get(row.va)?.sharedOwners : row.owners;
        if (Array.isArray(owners) && owners.length) {
          // REG-TREE-SHARED-PATHS. A provider can reuse [A::X, A::Y]
          // for B on its next get(). Snapshot before observing that row.
          const names = new Array(owners.length);
          for (let j = 0; j < names.length; ++j) {
            const value = owners[j];
            names[j] = typeof value === 'string' ? value : '';
          }
          sharedCount += names.length;
          row.fallback = { owners: names, kind: 2, route: 1, confidence: 'medium' };
          shared.push(row.fallback);
          paths.push(row.fallback);
        }
      }
      const unresolved = row.sharedRoute && row.route !== 4 && !row.cache.get(row.name);
      if (!unresolved && i + 1 < queue.length && sharedCount < 65536) continue;
      sharedPaths(shared, maxDepth - 1);
      planPaths(hierarchy, paths);
      sharedCount = shared.length = paths.length = 0;
      for (; first <= i; ++first) {
        const { va, cache, name, route, sharedRoute, owners, note, fallback } = queue[first];
        if (va == null || !note) continue;
        if (fallback) {
          publish(va, fallback.id, true);
          queue[first].fallback = null;
          continue;
        }
        const id = route && route !== 4 ? cache.get(name) : undefined;
        if (!id && sharedRoute && route !== 4) {
          const names = owners === undefined ? source?.get(va)?.sharedOwners : owners;
          if (Array.isArray(names) && names.length) {
            const parts = common(names, maxDepth - 1);
            parts.push('Shared');
            publish(va, folder(hierarchy, parts, 2, 1, 'medium'), true);
            continue;
          }
        }
        publish(va, id, false);
      }
    }
    queue.length = 0;
    pending.clear();
  }
  function ingest(va, lang, name, shared, owners) {
    // Repeated class-list VAs must see the previous publication. This
    // only splits the host batch. The native route checks occupancy.
    if (enumerate && va != null) {
      if (pending.has(va)) flush();
      pending.add(va);
    }
    queue.push({ va, lang, name, shared, owners });
    if (queue.length === 8192) flush();
  }
  if (enumerate) enumerate(ingest);
  else if (rttiOnly && typeof source._forEachPrimary === 'function')
    source._forEachPrimary((va, name, shared, owners) => ingest(va, 'cpp', name, shared, owners));
  else if (!rttiOnly && source._forEachAuto)
    source._forEachAuto((va, lang, name, _, shared, slot, owners) => ingest(va, lang, name, shared, owners), references);
  else if (!rttiOnly && typeof source._forEachUnified === 'function')
    source._forEachUnified((va, lang, name, _, shared) => ingest(va, lang, name, shared, undefined));
  else for (const [va, ref] of source) {
    if (!ref || typeof ref !== 'object') continue;
    ingest(va, rttiOnly ? 'cpp' : ref.language, rttiOnly ? ref.primaryOwner : ref.className, ref.isShared, ref.sharedOwners);
  }
  flush();
  return cacheResolver(caches, rttiOnly);
}

function cacheResolver(caches, rttiOnly) {
  return rttiOnly ? ref => caches.get('cpp')?.get(ref?.primaryOwner) :
    ref => caches.get(ref?.language)?.get(ref?.className);
}

// The same bounded normalizer serves callback-backed and ordinary RTTI
// links. Keep the lazy Map live, including overrides and deletions.
// Use a single sorted spelling dictionary for independently ordered
// lists. An unusually large list uses the same external native merge as
// the single-list API, with no limit on the total number of owners.
function ownerGroups(rows) {
  const result = [], lists = [], keys = [];
  function flush() {
    if (!lists.length) return;
    const clean = transform(keys, 15), names = sortedWords(clean, true);
    const rank = new Map(names.map((label, i) => [label, i + 1]));
    const input = new Uint32Array(lists.length + keys.length);
    for (let i = 0; i < lists.length; ++i) input[i] = lists[i].length;
    for (let i = 0; i < clean.length; ++i) input[lists.length + i] = rank.get(clean[i]);
    call(input, 34, lists.length, keys.length);
    let pos = lists.length;
    for (let i = 0; i < lists.length; ++i) {
      const { index, length } = lists[i];
      for (let j = 0; j < input[i]; ++j) result[index].push(names[input[pos + j] - 1]);
      pos += length;
    }
    keys.length = lists.length = 0;
  }
  for (const row of rows) {
    const list = row?.sharedOwners;
    if (!Array.isArray(list) || !list.length) { result.push([]); continue; }
    if (list.length > 65536) { result.push(normalizedWords(list)); continue; }
    if (keys.length + list.length > 65536) flush();
    lists.push({ index: result.length, length: list.length });
    result.push([]);
    for (const s of list) keys.push(typeof s === 'string' ? s : '');
  }
  flush();
  return result;
}

// REG-TREE-BACKING-COLUMNS. Both passes consume the same slot and
// owner facts. Keep the raw double for native validity checks.
function linkColumns(rows, total = 0, getClass = null) {
  // Callback flags used to occupy entire u32 words. Preserve coercion
  // even for non-Boolean inputs such as a vtable value of 2.
  const flag = value => Number(!!(Number(value) >>> 0));
  const n = rows.length, names = dictionary(), ids = rows.map(row => names.id(row?.primaryOwner));
  const labels = transform(names.values.slice(1), 15), clean = ids.map(id => labels[id - 1] || '');
  const owners = ownerGroups(rows), data = new Uint32Array(2 + 3 * n);
  const slots = new Float64Array(data.buffer, 8, n);
  data[0] = total;
  for (let i = 0; i < n; ++i) {
    const row = rows[i];
    if (getClass) row.rec = clean[i] ? getClass(clean[i]) : null;
    slots[i] = typeof row?.slotIndex === 'number' ? row.slotIndex : NaN;
    const mask = getClass
      ? Number(!!row.rec) | (flag(row.isShared) << 1) |
        (flag(row.vtable) << 2) | (Number(!!row.rec?._lazyCxxClsList) << 3)
      : Number(!!clean[i]) | (Number(!!row?.isShared) << 1);
    data[2 + 2 * n + i] = mask | (Math.min(0x0fffffff, owners[i].length) << 4);
  }
  return { clean, owners, out: call(data, 14, n, 0, 2, n + 1) };
}

function references(rows) {
  const { clean, owners, out } = linkColumns(rows);
  return rows.map((row, i) => {
    const flags = out[1 + i];
    if (!(flags & 4)) return undefined;
    return { language: 'cpp', className: clean[i] || null, sharedOwners: owners[i], isShared: !!(flags & 16),
      slotIndex: flags & 8 ? row.slotIndex : null };
  });
}

function normalizedWords(raw) {
  const values = Array.isArray(raw) ? Array.from(raw, word => typeof word === 'string' ? word : '') : [];
  return sortedWords(transform(values, 15), true);
}

const languages = ['', 'symbol', 'swift', 'objc', 'cpp'];

// Use a private queue per lazy getter. A provider can read another class
// during a lookup, including before this class has flushed its first page.
function bindings() {
  const queue = [], raw = [];
  function flush() {
    if (!queue.length) return;
    const keys = new Map(), groups = [];
    function group(map, va) {
      if (!keys.has(map)) keys.set(map, new Map());
      const handles = keys.get(map);
      if (!handles.has(va)) {
        handles.set(va, groups.length);
        groups.push({ map, value: map._readAuto ? undefined : map.get(va) });
      }
      return handles.get(va);
    }
    for (const entry of queue) {
      entry.key = group(entry.rec.methodsByAddr ??= new Map(), entry.va);
      entry.global = entry.map ? group(entry.map, entry.va) : 0xffffffff;
    }
    // Only lazy maps need normalization. One read per distinct VA,
    // before borrowing scratch, preserves first binding across windows.
    for (const [map, handles] of keys) if (map._readAuto) {
      const refs = map._readAuto(Array.from(handles.keys()), references);
      let i = 0;
      for (const key of handles.values()) groups[key].value = refs[i++];
    }
    const data = new Uint32Array(queue.length * 10 + groups.length * 4);
    const numbers = new Float64Array(data.buffer);
    groups.forEach(({ value }, i) => {
      const pos = queue.length * 10 + i * 4;
      data[pos] = value ? languages.indexOf(value.language) : 0;
      data[pos + 1] = Number(value?.methodName != null);
      data[pos + 2] = Number(value?.slotIndex != null);
      data[pos + 3] = Number(value?.isShared);
    });
    if (raw.length) {
      ownerGroups(raw).forEach((owners, i) => { raw[i].owners = owners; });
      raw.length = 0;
    }
    queue.forEach((entry, i) => {
      const p = i * 10;
      numbers[i * 5] = typeof entry.slot === 'number' ? entry.slot : NaN;
      data[p + 2] = entry.key;
      data[p + 3] = languages.indexOf(entry.rec.language);
      data[p + 4] = Number(!!entry.name);
      data[p + 5] = Number(!!entry.shared);
      data[p + 6] = entry.owners.length;
      data[p + 7] = Number(entry.primary);
      data[p + 9] = entry.global;
    });
    const out = call(data, 13, queue.length, groups.length, 2, queue.length);
    function publish(key, entry, mask) {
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
        sharedOwners: mask & 32
          ? (owners.length ? sortedWords([...owners, ...entry.owners], true) : entry.owners.slice())
          : owners,
      };
      slot.value = value;
      if (slot.map._store) slot.map._store(entry.va, value, previous && !Map.prototype.has.call(slot.map, entry.va));
      else slot.map.set(entry.va, value);
    }
    queue.forEach((entry, i) => {
      publish(entry.key, entry, out[i] & 255);
      publish(entry.global, entry, out[i] >>> 8);
    });
    queue.length = 0;
  }
  function register(map, rec, va, name, slot, shared, owners, primary, normalized) {
    const entry = { map, rec, va, name, slot, shared, owners: normalized ? owners : [], primary };
    if (!normalized && Array.isArray(owners) && owners.length) {
      entry.sharedOwners = owners.slice();
      raw.push(entry);
    }
    queue.push(entry);
    if (queue.length === 4096) flush();
  }
  function sortedMethods(map) {
    return sortedAddressGroups([map.keys()])[0].map(va => map.get(va));
  }
  return { register, flush, sortedMethods };
}

function unified() {
  const policy = call(new Uint32Array(8), 15);
  function parts(text, delim) {
    const result = transform([text], delim === '.' ? 9 : 8)[0];
    return result ? result.split('\0') : [];
  }
  const words = normalizedWords;
  function backing(links, getClass) {
    const pending = [], incomplete = new Set();
    let total = 0;
    function drain() {
      if (!pending.length) return;
      const { out } = linkColumns(pending, total, getClass);
      total = out[0];
      pending.forEach(({ va, rec, slotIndex, isShared, sharedOwners }, i) => {
        const flags = out[1 + i];
        if (flags & 1) incomplete.add(va);
        if (flags & 2) {
          if (!rec._lazyExtraCxx) rec._lazyExtraCxx = [];
          rec._lazyExtraCxx.push({ fnVa: va, slotIndex, isShared, sharedOwners });
        }
      });
      pending.length = 0;
    }
    links._forEachPrimaryDetailed((va, primaryOwner, _, slotIndex, isShared, sharedOwners, vtable) => {
      pending.push({ va, primaryOwner, slotIndex, isShared, sharedOwners, vtable });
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
  function sortedClasses(ids, classes) {
    const bases = [], methods = [];
    for (const id of ids) {
      const rec = classes.get(id);
      if (rec.baseSet?.size > 1) bases.push(rec.baseSet);
      if (!rec._lazyCxxClsList && !rec._lazyExtraCxx && rec._methodsArr === null && rec.methodsByAddr?.size)
        methods.push(rec.methodsByAddr.keys());
    }
    return { bases: sortedWordGroups(bases), methods: sortedAddressGroups(methods) };
  }
  function classLabels(classes) {
    const distinct = new Set();
    for (const cls of classes) {
      distinct.add(cls?.className);
      distinct.add(cls?.shortClassName ?? cls?.shortName);
      if (Array.isArray(cls?.namespacePath)) for (const seg of cls.namespacePath) distinct.add(seg);
    }
    const raw = Array.from(distinct);
    const names = transform(raw.map(s => typeof s === 'string' ? s : ''), 15);
    const cache = new Map();
    names.forEach((name, i) => { cache.set(raw[i], name || null); if (name) cache.set(name, name); });
    return cache;
  }
  return { parts, words, references, classLabels, symbolNames, sortedWords, sortedClasses, bindings, ...bindings(), backing, symbols, stats, symbolLimit: policy[5] };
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
