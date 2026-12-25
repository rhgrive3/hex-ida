// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { engineLabelAt, featureIdAt, featureLabelOf } from '../features.js';

// Each call owns a copy of the result. No accessor, SymbolIndex or
// ProgramIndex query can run while the engine's scratch buffer is live.
export function summaryBatch(op, data, count = 0, base = 0, mode = 0, out = data.length) {
  return requireAutoBatch('auto.summary.' + op, 'hex_auto_summary', data.byteLength, (run, memory, ptr) => {
    const block = new Uint32Array(memory, ptr, data.length);
    block.set(data);
    if (run(ptr, data.byteLength, op, count, base, mode) !== 0) return null;
    return block.slice(0, out);
  });
}

// Marshal addresses without Number coercion or silently wrapping untrusted
// strings through BigUint64Array. Accept the same wire types as SymbolIndex.
export function summaryAddress(value) {
  if (typeof value === 'bigint') return value < 0n ? null : value;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return /^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(s) ? BigInt(s) : null;
}

// Preserve provider-defined BigInt keys outside the VA range. When one
// occurs, the entire page uses opaque wire IDs to avoid numeric aliases.
export function addressRows(rows, last = false) {
  const n = rows.length;
  if (!n) return new Uint32Array();
  const data = new Uint32Array(5*n);
  const keys = new BigUint64Array(n);
  let extended = false;
  for (let i=0;i<n;++i) {
    const key=rows[i];
    if (typeof key!=='bigint') continue;
    data[i]=1;
    keys[i]=key;
    if (keys[i]!==key) extended=true;
  }
  if (extended) {
    const ids=new Map();
    for (let i=0;i<n;++i) if (data[i]) {
      if (!ids.has(rows[i])) ids.set(rows[i],ids.size);
      keys[i]=BigInt(ids.get(rows[i]));
    }
  }
  data.set(new Uint32Array(keys.buffer),n);
  return summaryBatch(20,data,n,+last,0,n);
}

const FEATURES = 10838, STATE = 2040, ROW = 8, PROBE = 14;
const SIGNALS = [
  ['endpoint', 'high'], ['anticheat', 'high'], ['crypto', 'normal'], ['ads', 'normal'],
  ['purchase', 'high'], ['debuglog', 'low'], ['path', 'low'],
];

// Row payload is UTF-16 with explicit lengths, including embedded NULs.
// Mode 0 retains the engine and ranked features across batches, mode 1
// supplies string-map lookups, mode 2 additionally emits class name hints.
export function scanSummaryText(source, mode, consume) {
  const header = mode ? 0 : FEATURES;
  let state = new Uint32Array(header);
  for (let first = 0; first < source.length;) {
    const rows = [];
    let units = 0;
    while (rows.length < 8192 && first + rows.length < source.length) {
      const s = source[first + rows.length];
      const text = typeof s?.text === 'string' ? s.text : '';
      if (rows.length && (header + ROW * (rows.length + 1)) * 4 + (units + text.length) * 2 > 1048576) break;
      rows.push(text);
      units += text.length;
    }
    const end = header + ROW * rows.length;
    const input = new Uint32Array(end + Math.ceil(units / 2));
    input.set(state);
    const chars = new Uint16Array(input.buffer, end * 4);
    let p = 0;
    for (let i = 0; i < rows.length; ++i) {
      const text = rows[i], pos = header + i * ROW;
      const size = source[first + i]?.byteLength;
      input[pos] = p;
      input[pos + 1] = text.length;
      input[pos + 2] = size == null ? 0xffffffff
        : Number.isInteger(size) && size > 0 && size < 0xffffffff ? size : 0;
      for (let k = 0; k < text.length; ++k) chars[p++] = text.charCodeAt(k);
    }
    const output = summaryBatch(1, input, rows.length, first, mode, end);
    state = output.subarray(0, header);
    for (let i = 0; i < rows.length; ++i) consume(first + i, output, header + i * ROW);
    first += rows.length;
  }
  return state;
}

function readFeatures(source, state) {
  const engine = state[0] ? {
    ...engineLabelAt(state[0] - 1),
    sample: source[state[1]].text,
    addr: source[state[1]].addr,
  } : null;
  const features = [];
  const scores = new Float64Array(state.buffer, 3638 * 4);
  for (const f of state.subarray(2, 20)) {
    const n = state[20 + f];
    if (!n) continue;
    const id = featureIdAt(f), items = [];
    for (let j = 0; j < n; ++j) {
      const k = f * 200 + j, row = source[state[38 + k]];
      items.push({ addr: row.addr, text: row.text, score: scores[k] });
    }
    features.push({ id, label: featureLabelOf(id), items });
  }
  return { features, engine };
}

function xrefs(program, symbols, addr, span) {
  if (!program || addr == null || !span) return { users: [], xrefsComplete: false };
  const found = program.functionsReferencing(addr, BigInt(span), 8);
  return {
    users: found.map(u => ({ addr: u.addr, site: u.site, name: u.addr != null && symbols ? symbols.nameAt(u.addr) : null })),
    xrefsComplete: found.complete !== false,
  };
}

// Encode strict (addr,site) identity as a lossless pair of local handles.
// The engine chooses which probes, addresses and references to retain.
function findingStream(source, program, symbols) {
  const texts = new Map(), handles = new Map(), users = [], external = new Map();
  let state = new Uint32Array(STATE);
  state[2039] = 127;
  const block = new Uint32Array(STATE + 256 * PROBE);
  let count = 0;
  function userHandle(user) {
    let sites = handles.get(user.addr);
    if (!sites) handles.set(user.addr, sites = new Map());
    if (!sites.has(user.site)) sites.set(user.site, users.push(user) - 1);
    return sites.get(user.site);
  }
  function flush() {
    if (!count) return;
    state[2037] = state[2038] = 0;
    block.set(state);
    let work = block.subarray(0, STATE + count * PROBE);
    while (true) {
      work = summaryBatch(2, work, count);
      const cursor = work[2037], pending = work[2038];
      if (!pending) break;
      for (let i = cursor - pending; i < cursor; ++i) {
        const p = STATE + i * PROBE, row = source[work[p + 2]];
        const { users, xrefsComplete } = xrefs(program, symbols, summaryAddress(row.addr), work[p + 1]);
        if (!texts.has(row.text)) texts.set(row.text, texts.size);
        work[p + 3] = texts.get(row.text);
        work[p + 4] = users.length;
        if (users.length > 8) external.set(work[p + 2] * 7 + work[p], users);
        work[p + 5] = Number(xrefsComplete);
        for (let k = 0; k < users.length && k < 8; ++k) work[p + 6 + k] = userHandle(users[k]);
      }
    }
    state = work.subarray(0, STATE);
    count = 0;
  }
  return {
    accept(index, rows, p) {
      if (!program) return;
      const mask = rows[p + 4] & state[2039];
      for (let bit = 0; bit < 7; ++bit) {
        if (!(mask & (1 << bit))) continue;
        const q = STATE + count * PROBE;
        block[q] = bit;
        block[q + 1] = rows[p + 5];
        block[q + 2] = index;
        if (++count === 256) flush();
      }
    },
    finish() {
      flush();
      const input = new Uint32Array(STATE + 1 + 13 * 50);
      input.set(state);
      const out = summaryBatch(3, input);
      const results = [];
      for (let i = 0; i < out[STATE]; ++i) {
        const p = STATE + 1 + i * 13;
        const [id, level] = SIGNALS[out[p]], s = source[out[p + 1]];
        const n = out[p + 3], actionable = !!n;
        results.push({
          id, level, text: s.text, addr: summaryAddress(s.addr) ?? s.addr, actionable,
          status: actionable ? 'referenced' : 'unreferenced', xrefsComplete: !!out[p + 4],
          users: n > 8 ? external.get(out[p + 1] * 7 + out[p])
            : Array.from(out.subarray(p + 5, p + 5 + n), j => users[j]),
        });
      }
      return results;
    },
  };
}

function attachCrypto(results, program, symbols, constants, highEntropy) {
  let state = new Uint32Array(38);
  state[0] = constants.length;
  const lengths = new Float64Array(state.buffer, 24);
  for (let i = 0; i < lengths.length && i < constants.length; ++i) lengths[i] = Number(constants[i].length);
  for (let first = 0; first < highEntropy.length || !first; first += 16384) {
    const count = Math.min(16384, highEntropy.length - first);
    const input = new Uint32Array(38 + count * 4), f64 = new Float64Array(input.buffer);
    input.set(state);
    for (let i = 0; i < count; ++i) {
      const w = highEntropy[first + i], p = 38 + i * 4;
      f64[p / 2] = Number(w?.entropy || 0);
      input[p + 2] = Number(w?.kind === 'encrypted-or-packed');
      input[p + 3] = first + i;
    }
    state = summaryBatch(4, input, count, 0, 0, 38);
  }
  const spans = new Float64Array(state.buffer, 24);
  for (let i = 0; i < state[0]; ++i) {
    const hit = constants[i], addr = summaryAddress(hit.address);
    const refs = xrefs(program, symbols, addr, spans[i]);
    const actionable = !!refs.users.length;
    results.push({
      id: 'crypto', level: 'high',
      text: hit.name + ' (' + hit.id + ')' + (hit.section ? ' [' + hit.section + ']' : ''),
      addr: addr ?? hit.address, actionable, status: actionable ? 'referenced' : 'unreferenced', ...refs,
    });
  }
  if (state[2]) {
    const top = highEntropy[state[1]], n = state[2];
    results.push({
      id: 'crypto', level: 'medium',
      text: 'High-entropy region (' + Number(top.entropy || 0).toFixed(2) + ' bits/byte, ' + n +
        ' window' + (n > 1 ? 's' : '') + ')' + (top.section ? ' [' + top.section + ']' : ''),
      addr: summaryAddress(top.address) ?? top.address,
      actionable: false, status: 'unreferenced', xrefsComplete: true, users: [],
    });
  }
  if (!results.length) return results;
  const order = new Uint32Array(results.length * 3);
  results.forEach((r, i) => {
    order[i * 2] = Number(r.actionable);
    order[i * 2 + 1] = ['high', 'normal', 'medium', 'low'].indexOf(r.level);
  });
  return Array.from(summaryBatch(5, order, results.length).subarray(2 * results.length), i => results[i]);
}

export function autoStringSummary(strings, program, symbols, o = {}) {
  const source = Array.isArray(strings) ? strings : Array.from(strings || []);
  const stream = findingStream(source, program, symbols);
  const features = scanSummaryText(source, 0, stream.accept);
  const constants = Array.isArray(o.cryptoConstants) ? o.cryptoConstants
    : Array.isArray(o.cryptoScan?.constants) ? o.cryptoScan.constants : [];
  const highEntropy = Array.isArray(o.highEntropyWindows) ? o.highEntropyWindows
    : Array.isArray(o.cryptoScan?.highEntropy) ? o.cryptoScan.highEntropy : [];
  return {
    ...readFeatures(source, features),
    findings: attachCrypto(stream.finish(), program, symbols, constants, highEntropy),
    crypto: { constants, highEntropy },
  };
}

function readRegion(words, region) {
  const addresses = new BigUint64Array(words.buffer);
  addresses[0] = BigInt(region.vmAddr);
  addresses[1] = BigInt(region.size);
}

function functionRows(program, symbols, region) {
  if (!program || !symbols?.functionCount || !symbols.funcs?.length) return { list: [], sampled: false };
  if (!region) {
    const list = symbols.functionList?.(region, 20000) || [];
    const input = new Uint32Array(8);
    input[5] = Number.isSafeInteger(symbols.functionCount) ? symbols.functionCount : list.length;
    input[6] = list.length;
    return { list, sampled: !!summaryBatch(6, input, 0, 0, 2)[7] };
  }
  const funcs = symbols.funcs;
  const state = new Uint32Array(20008);
  readRegion(state, region);
  for (let i = 0; i < funcs.length; i += 65536) {
    const n = Math.min(65536, funcs.length - i);
    const input = new Uint32Array(8 + n * 2);
    input.set(state.subarray(0, 8));
    const values = new BigUint64Array(input.buffer, 32);
    if (funcs instanceof BigUint64Array) values.set(funcs.subarray(i, i + n));
    else for (let k = 0; k < n; ++k) values[k] = BigInt(funcs[i + k]);
    state.set(summaryBatch(6, input, n, i, 0, 8));
  }
  const sample = summaryBatch(6, state, 0, 0, 1);
  const count = sample[6];
  let names = symbols.addrs?.length && Array.isArray(symbols.names) ? new Uint32Array(count) : null;
  if (names && count) {
    const starts = new BigUint64Array(count);
    for (let i = 0; i < count; ++i) starts[i] = BigInt(funcs[sample[8+i]]);
    for (let first = 0; first < symbols.addrs.length; first += 65536) {
      const n = Math.min(65536,symbols.addrs.length-first);
      const source = symbols.addrs;
      const typed = source instanceof BigUint64Array;
      const input = new Uint32Array(3*count + (typed ? 2 : 3)*n);
      const addresses = new BigUint64Array(input.buffer,0,count+n);
      addresses.set(starts);
      if (typed) addresses.set(source.subarray(first,first+n),count);
      else for (let i = 0; i < n; ++i) {
        const addr = source[first+i];
        // Do not alias a Number or a wrapped oversized custom symbol
        // with a canonical BigInt function start (REG-SUMMARY-NAMES).
        if (typeof addr === 'bigint' && addr >= 0n && addr <= 0xffffffffffffffffn)
          addresses[count+i] = addr;
        else input[3*count+2*n+i] = 1;
      }
      input.set(names,2*(count+n));
      names = summaryBatch(19,input,n,first,count,count);
    }
  }
  const list = Array.from(sample.subarray(8, 8+count), (index,i) => {
    const addr = funcs[index];
    const rename = symbols.renames instanceof Map && symbols.renames.size && symbols.renames.get(String(addr));
    const name = rename || (names ? symbols.names[names[i]-1] : symbols.nameAt?.(addr)) || null;
    const end = typeof symbols._functionEnd === 'function' ? symbols._functionEnd(index) : symbols.functionAt?.(addr)?.end ?? null;
    return { addr, end, name, index };
  });
  return { list, sampled: !!sample[7] };
}

const TOP = 728;
function structuralFacts(list, program, symbols, region) {
  const fast = region != null && program?.symbols === symbols && !!program && typeof program._regionFor === 'function';
  const facts = [];
  let indices;
  for (let first = 0; first < list.length; first += 8192) {
    const chunk = list.slice(first, first + 8192);
    const input = new Uint32Array(chunk.length * 14);
    const values = new BigUint64Array(input.buffer);
    const raw = chunk.map((f, i) => {
      const r = fast && f.end !== undefined
        ? { start: f.addr, end: f.end, region: program._regionFor(f.addr) || program.region }
        : program.functionRange(f.addr);
      if (!r) return null;
      const p = 7 * i;
      values[p] = BigInt(r.start);
      if (r.end != null) {
        input[14 * i + 12] = 1 | (r.end === 1n << 64n ? 8 : 0);
        values[p + 1] = BigInt(r.end);
      } else {
        let idx = f.index;
        if (idx == null || symbols.funcs[idx] !== r.start) {
          if (!indices) {
            indices = new Map();
            for (let j = symbols.funcs.length - 1; j >= 0; --j) indices.set(symbols.funcs[j], j);
          }
          idx = indices.get(r.start);
        }
        if (idx == null) return null;
        input[14 * i + 12] = 2;
        values[p + 2] = symbols._containmentBound?.(idx) ?? 0n;
        values[p + 3] = symbols.funcs[idx + 1] ?? 0n;
        const area = r.region || region;
        if (area?.vmAddr != null && area.size != null) {
          input[14 * i + 12] |= 4;
          values[p + 4] = BigInt(area.vmAddr);
          values[p + 5] = BigInt(area.size);
        }
      }
      return r;
    });
    const ranges = summaryBatch(7, input, chunk.length);
    const ends = new BigUint64Array(ranges.buffer);
    for (let i = 0; i < chunk.length; ++i) {
      if (!ranges[14 * i + 13]) continue;
      const r = raw[i], f = chunk[i];
      const range = r.end == null ? { ...r, end: ends[i * 7 + 1] || 1n << 64n } : r;
      const stats = program.statsOf(range.start, range.end);
      const called = stats.total ? program.callCountOf(f.addr) : 0;
      facts.push({ addr: f.addr, name: f.name, range, stats, called });
    }
  }
  return facts;
}

function recognitionBatch(state, records) {
  for (let first = 0; first < records.length; first += 32768) {
    const n = Math.min(records.length - first, 32768);
    const input = new Uint32Array(TOP + n * 5);
    input.set(state);
    const addresses = new BigUint64Array(input.buffer, TOP * 4, n);
    const scores = new Float64Array(input.buffer, TOP * 4 + 8 * n, n);
    for (let i = 0; i < n; ++i) {
      const item = records[first + i], addr = summaryAddress(item?.address);
      if (addr == null || addr > 0xffffffffffffffffn) continue;
      addresses[i] = addr;
      scores[i] = typeof item.score === 'number' ? item.score : NaN;
      input[TOP + 4 * n + i] = item.classification === 'APPLICATION' ? 3 : 1;
    }
    state = summaryBatch(18, input, n, first, 0, TOP);
  }
  return state;
}

function topBatch(state, facts) {
  for (let first = 0; first < facts.length; first += 8192) {
    const n = Math.min(facts.length - first, 8192);
    const input = new Uint32Array(TOP + n * 12);
    input.set(state);
    const addresses = new BigUint64Array(input.buffer);
    for (let i = 0; i < n; ++i) {
      const item = facts[first + i], p = TOP + 12 * i;
      const addr = summaryAddress(item.addr);
      if (addr == null || addr > 0xffffffffffffffffn) continue;
      addresses[p / 2] = addr;
      input[p + 4] = first + i;
      input[p + 5] = item.name ? 4 : 0;
      input[p + 6] = item.stats.total;
      input[p + 7] = item.called;
      input[p + 8] = item.stats.numeric;
      input[p + 9] = item.stats.load;
      input[p + 10] = item.stats.store;
      input[p + 11] = item.stats.cmp;
    }
    state = summaryBatch(8, input, n, 0, 0, TOP);
  }
  return state;
}

export function autoNotable(program, symbols, region, recognition) {
  const { list, sampled } = functionRows(program, symbols, region);
  const records = Array.isArray(recognition?.records) ? recognition.records : [];
  const facts = structuralFacts(list, program, symbols, region);
  let state = new Uint32Array(TOP);
  if (typeof region?.vmAddr === 'bigint' && typeof region.size === 'bigint') {
    readRegion(state, region);
    state[7] = 1;
  }
  state[7] |= (sampled ? 2 : 0) | (recognition ? 4 : 0) |
    (recognition?.complete === true ? 8 : recognition?.complete === false ? 16 : 0);
  state = recognitionBatch(state, records);
  state = topBatch(state, facts);
  if (!records.length && !facts.length) state = summaryBatch(8, state);
  const scores = new Float64Array(state.buffer), addresses = new BigUint64Array(state.buffer);
  const out = [];
  for (let i = 0; i < state[6]; ++i) {
    const p = 440 + i * 12;
    const addr = addresses[p / 2], score = scores[p / 2 + 1], idx = state[p + 4];
    if (state[p + 5]) {
      const item = records[idx];
      const detail = { classification: item.classification, confidence: item.confidence, knowledge: !!item.knowledge };
      out.push({ addr, name: item.name || null, score, reasons: [{ code: 'recognition', points: score, detail }], recognition: item });
    } else {
      const { name, range, stats, called } = facts[idx];
      const details = [
        ['called', { n: called }], ['numeric', { mul: stats.mul, div: stats.div, fmul: stats.fmul }],
        ['readwrite', { load: stats.load, store: stats.store }], ['named', { name }],
        ['compare', { n: stats.cmp }], ['huge', { n: stats.total }],
      ];
      const reasons = [];
      details.forEach(([code, detail], j) => {
        const points = state[p + 6 + j] | 0;
        if (points) reasons.push({ code, points, detail });
      });
      out.push({ addr, name, score, reasons, stats, called, range, sampleComplete: !sampled });
    }
  }
  Object.defineProperties(out, {
    complete: { value: !!(state[7] & 32) },
    sampled: { value: !!(state[7] & 64) },
  });
  return out;
}

// Snapshot addresses before invoking the index. The output map carries
// per-function append positions across independently grouped pages.
export function autoStringsByFunction(program,strings) {
  if (!program || !strings?.length || typeof program.functionsReferencing!=='function') return null;
  const map=new Map();
  for (let base=0;base<strings.length && base<100000;base+=4096) {
    const block=strings.slice(base,base+4096);
    const input=new Uint32Array(1+3*block.length);
    const addresses=block.map(s=>summaryAddress(s?.addr));
    for (const [i,s] of block.entries()) {
      input[1+i*2]=+(addresses[i]!=null);
      input[2+i*2]=typeof s?.text==='string'?s.text.length:0;
    }
    const queries=summaryBatch(14,input,block.length,base);
    const hits=[];
    for (let k=1;k<=queries[0];++k) {
      const i=queries[k];
      const refs=program.functionsReferencing(addresses[i],1n,16);
      if (!Array.isArray(refs)) continue;
      for (const [j,ref] of refs.slice(0,16).entries()) {
        const addr=ref?.addr??ref;
        hits.push({addr,j,i});
      }
    }
    for (let start=0;start<hits.length;start+=32768) {
      const page=hits.slice(start,start+32768), n=page.length;
      const groups=addressRows(page.map(h=>h.addr));
      const users=new Uint32Array(1+3*n);
      for (let i=0;i<n;++i) {
        users[1+2*i]=groups[i] ? groups[i]-1 : 0;
        users[2+2*i]=groups[i] ? page[i].j : 16;
        if (groups[i]===i+1) users[1+2*n+i]=map.get(page[i].addr)?.length||0;
      }
      const selected=summaryBatch(15,users,n,n);
      for (let k=1;k<=selected[0];++k) {
        const {addr,i}=page[selected[k]];
        if (!map.has(addr)) map.set(addr,[]);
        map.get(addr).push(block[i].text);
      }
    }
  }
  return map.size?map:null;
}
export function autoMutationSites(entries) {
  const families=new Map(), sites=new Map(), rows=[];
  for (const entry of entries) {
    const owner=entry?.identity??null;
    if (!families.has(owner)) families.set(owner,families.size);
    for (const {addr} of entry?.sites||[]) {
      if (addr==null) continue;
      const key=String(addr);
      if (!sites.has(key)) sites.set(key,sites.size);
      rows.push({addr,family:families.get(owner),id:sites.get(key)});
    }
  }
  const d=new Uint32Array(1+3*rows.length);
  for (const [i,r] of rows.entries()) d.set([r.family,r.id],1+2*i);
  const out=summaryBatch(16,d,rows.length);
  return Array.from(out.subarray(1,1+out[0]),i=>({addr:rows[i].addr,kind:'store'}));
}

export function autoDeepUpdates(updates) {
  const d=new Uint32Array(1+updates.length);
  for (const [i,u] of updates.entries()) d[i+1]=+(u.kind==='compute-store');
  const out=summaryBatch(17,d,updates.length);
  return Array.from(out.subarray(1,1+out[0]),i=>updates[i]);
}
