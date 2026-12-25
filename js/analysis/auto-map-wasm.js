// @ts-check
import { CATEGORY_ICON, categoryLabel } from '../appmap.js';
import { featureIdAt } from '../features.js';
import { autoApiBatch } from './auto-api-wasm.js';
import { autoVendorBatch, vendorsOf } from '../vendors.js';
import { summaryBatch, scanSummaryText, summaryAddress, addressRows } from './auto-summary-wasm.js';

const CLASS_WORDS = 394, GROUP_WORDS = 422, STRING_GROUP_WORDS = 20 + 18 * 304;
const API_CATEGORIES = [
  'network', 'httpapi', 'crypto', 'secret', 'keychain', 'antidebug', 'storage',
  'io', 'database', 'prefs', 'ui', 'log', 'error',
];
const REASONS = ['vendor', 'class-name', 'string', 'api'];

function category(f) {
  return f === 19 ? 'unknown' : f === 18 ? 'system' : featureIdAt(f);
}
function heading(f) {
  const id = category(f);
  return { id, label: categoryLabel(id), icon: CATEGORY_ICON[id] || CATEGORY_ICON.unknown, classes: [] };
}

function stringMap(strings, program, symbols, plan) {
  const source = Array.from(plan.subarray(2, 2 + plan[1]), i => strings[i]);
  const rows = [];
  const users = [null], handles = new Map(), texts = new Map();
  scanSummaryText(source, 1, (i, output, p) => {
    const mask = output[p + 3], span = output[p + 7];
    if (!mask || !span) return;
    const { addr, text } = source[i];
    const address = summaryAddress(addr);
    if (address == null) return;
    const refs = program.functionsReferencing(address, BigInt(span), 8);
    if (!texts.has(text)) texts.set(text, i);
    for (let start = 0; start < refs.length; start += 8) {
      const row = rows.length, n = Math.min(8, refs.length - start);
      rows.push(mask | (start ? 0x80000000 : 0), texts.get(text), n, 0, 0, 0, 0, 0, 0, 0, 0);
      for (let k = 0; k < n; ++k) {
        const addr = refs[start + k].addr;
        if (addr == null) continue;
        const key = String(addr);
        if (!handles.has(key)) handles.set(key, users.push(addr) - 1);
        rows[row + 3 + k] = handles.get(key);
      }
    }
  });
  const input = new Uint32Array(STRING_GROUP_WORDS + rows.length + users.length * 6);
  input.set(rows, STRING_GROUP_WORDS);
  const out = summaryBatch(10, input, rows.length / 11, handles.size, 0, STRING_GROUP_WORDS);
  const subsystems = [];
  for (const f of out.subarray(1, 1 + out[0])) {
    const p = 20 + f * 304;
    const functions = [];
    for (let i = 0; i < out[p + 3]; ++i) {
      const k = p + 4 + 5 * i, addr = users[out[k]];
      const samples = Array.from(out.subarray(k + 2, k + 2 + out[k + 1]), j => source[j].text);
      functions.push({ addr, name: symbols ? symbols.nameAt(addr) : null, samples });
    }
    subsystems.push({ ...heading(f), functions, classCount: 0, methods: out[p + 2], score: out[p + 1], calls: 0 });
  }
  return { subsystems, hasClasses: false, classCount: 0, byStrings: true, unclassified: 0 };
}

function method(cls, index) {
  const n = cls.methods?.length ?? 0;
  return index < n ? cls.methods[index] : cls.classMethods[index - n];
}

function queryMethods(ctx, classes, rows, details, pending) {
  const { program, symbols, strings } = ctx;
  const referenced = [], slots = [], callees = [];
  for (let i = 0; i < classes.length; ++i) {
    const p = 1 + i * CLASS_WORDS, request = rows[p + 8];
    if (!request) continue;
    pending.push(p);
    rows.fill(0, p + 34, p + 106);
    const m = method(classes[i], rows[p + 7]);
    const range = m?.addr == null ? null : program.functionRange(m.addr);
    // #5208: do not issue an unbounded program query for a method of
    // unknown extent. The engine receives no string or API response.
    if (range?.end == null) continue;
    if (request & 1) {
      let k = p + 34;
      for (const ref of program.refsFrom(range.start, range.end, 24)) {
        const text = strings.get(summaryAddress(ref.target));
        if (text == null) continue;
        slots.push(k);
        referenced.push({ text });
        rows[k + 1] = details.push({ text, sel: m.sel }) - 1;
        k += 2;
        if (k >= p + 82) break;
      }
    }
    if (request & 2) {
      let k = p + 82;
      for (const callee of program.calleesOf(range.start, range.end, 12)) {
        const name = symbols.nameAt(callee.addr);
        if (!name) continue;
        callees.push({ name, sel: m.sel, k });
        k += 2;
        if (k >= p + 106) break;
      }
    }
  }
  if (callees.length) {
    const matches = autoApiBatch(callees.map(c => c.name));
    matches.forEach((api, i) => {
      if (!api) return;
      const { name, sel, k } = callees[i];
      rows[k] = 1 + API_CATEGORIES.indexOf(api.cat);
      rows[k + 1] = details.push({ name, api: api.id, sel }) - 1;
    });
  }
  scanSummaryText(referenced, 1, (i, out, p) => { rows[slots[i]] = out[p + 3]; });
}

function classify(ctx, classes, vendorData) {
  const hosts = (ctx.program ? 1 : 0) | (ctx.program && ctx.symbols ? 2 : 0);
  const input = new Uint32Array(1 + classes.length * CLASS_WORDS);
  const details = [];
  scanSummaryText(classes.map(c => ({ text: c.name })), 2, (i, out, k) => {
    const p = 1 + i * CLASS_WORDS, c = classes[i], vendor = vendorData[i];
    input[p] = c.methods?.length ?? 0;
    input[p + 1] = c.classMethods?.length ?? 0;
    input[p + 2] = out[k + 3];
    input[p + 3] = out[k + 6];
    if (vendor) input[p + 4] = 1 | (vendor.via === 'cluster' ? 2 : 0) |
        (vendor.confidence === 'low' ? 4 : 0) | (vendor.kind === 'ads' ? 8 : 0);
  });
  let rows = summaryBatch(11, input, classes.length, hosts);
  while (rows[0]) {
    // Rows are independent. WASM emits a zero request once that class
    // is finished. Keep completed rows here for the final ordered pass.
    const pending = [];
    queryMethods(ctx, classes, rows, details, pending);
    for (let i = 0; i < pending.length; ++i) {
      const p = pending[i];
      input.set(rows.subarray(p, p + CLASS_WORDS), 1 + i * CLASS_WORDS);
    }
    const batch = summaryBatch(11, input.subarray(0, 1 + pending.length * CLASS_WORDS), pending.length, hosts, 1);
    rows[0] = batch[0];
    for (let i = 0; i < pending.length; ++i) {
      const p = 1 + i * CLASS_WORDS;
      rows.set(batch.subarray(p, p + CLASS_WORDS), pending[i]);
    }
  }
  if (ctx.program) {
    for (let i = 0; i < classes.length; ++i) {
      const p = 1 + i * CLASS_WORDS;
      for (let j = 0; j < rows[p + 5]; ++j) {
        const m = method(classes[i], j);
        if (m.addr != null) rows[p + 14 + j] = ctx.program.callCountOf(m.addr);
      }
    }
  }
  rows = summaryBatch(11, rows, classes.length, hosts, 2);
  return classes.map((c, i) => {
    const p = 1 + i * CLASS_WORDS, f = rows[p + 11], id = category(f);
    const why = [];
    for (let j = 0; j < rows[p + 13]; ++j) {
      const k = p + 106 + f * 15 + 3 + 2 * j;
      const code = REASONS[rows[k] >> 8], points = rows[k] & 255;
      const detail = code === 'vendor' ? { name: c.name, vendor: vendorData[i].vendor }
        : code === 'class-name' ? { name: c.name } : details[rows[k + 1]];
      why.push({ code, id, points, detail });
    }
    return {
      f,
      item: {
        name: c.name, superName: c.superName, category: id, categoryScore: rows[p + 12], why,
        methods: rows[p + 6], fields: c.ivars?.length ?? 0, instanceSize: c.instanceSize,
        calls: rows[p + 393], addr: c.methods?.[0]?.addr ?? c.classMethods?.[0]?.addr ?? null, info: c,
      },
    };
  });
}

// Each sorted row is four words. Merge two runs in bounded windows;
// only WASM compares keys and chooses the next run for ties.
function merge(left, right) {
  const result = new Uint32Array(left.length + right.length);
  let l = 0, r = 0;
  while (l < left.length && r < right.length) {
    const a = left.subarray(l, l + 32768), b = right.subarray(r, r + 32768);
    const size = a.length + b.length;
    const input = new Uint32Array(2 + size * 2);
    input.set(a, 2);
    input.set(b, 2 + a.length);
    const out = summaryBatch(13, input, size / 4, a.length / 4, 1);
    const used = (out[0] + out[1]) * 4;
    result.set(out.subarray(2 + size, 2 + size + used), l + r);
    l += out[0] * 4;
    r += out[1] * 4;
  }
  result.set(left.subarray(l), l + r);
  result.set(right.subarray(r), l + r);
  return result;
}

function order(runs) {
  let sorted = runs.map(run => {
    const data = new Uint32Array(2 + run.length * 2);
    data.set(run, 2);
    return summaryBatch(13, data, run.length / 4, 0, 0, 2 + run.length).subarray(2);
  });
  while (sorted.length > 1) {
    const next = [];
    for (let i = 0; i < sorted.length; i += 2)
      next.push(i + 1 < sorted.length ? merge(sorted[i], sorted[i + 1]) : sorted[i]);
    sorted = next;
  }
  return sorted[0] || [];
}

function group(items) {
  let state = new Uint32Array(GROUP_WORDS);
  const all = [], byGroup = [];
  for (let first = 0; first < items.length; first += 16384) {
    const n = Math.min(16384, items.length - first);
    const input = new Uint32Array(GROUP_WORDS + 14 * n);
    input.set(state);
    for (let i = 0; i < n; ++i) {
      const { f, item } = items[first + i];
      input.set([f, item.categoryScore, item.methods, item.fields, item.calls, first + i], GROUP_WORDS + 6 * i);
    }
    const out = summaryBatch(12, input, n);
    state = out.subarray(0, GROUP_WORDS);
    all.push(out.subarray(GROUP_WORDS + n * 6, GROUP_WORDS + n * 10));
    byGroup.push(out.subarray(GROUP_WORDS + n * 10));
  }
  const groups = Array.from({ length: 20 }, () => []);
  const globalOrder = order(all), groupOrder = order(byGroup);
  const classes = [];
  for (let i = 0; i < globalOrder.length; i += 4) {
    classes.push(items[globalOrder[i + 2]].item);
    groups[groupOrder[i + 3]].push(items[groupOrder[i + 2]].item);
  }
  const totals = new Float64Array(state.buffer);
  const subsystems = Array.from(state.subarray(0, state[20]), f => {
    const p = 22 + 10 * f;
    return {
      ...heading(f), classes: groups[f], classCount: state[p + 8],
      methods: totals[p / 2], fields: totals[p / 2 + 1], calls: totals[p / 2 + 2], score: totals[p / 2 + 3],
    };
  });
  return {
    subsystems, classes, unclassified: state[220],
    unclassifiedClasses: Array.from(state.subarray(222, 222 + state[21]), i => items[i].item),
    classCount: classes.length, hasClasses: !!classes.length,
  };
}

export function autoMap({ fields, program, symbols, strings }) {
  const source = Array.isArray(strings) ? strings : Array.from(strings || []);
  const plan = summaryBatch(9, new Uint32Array(4002), source.length, (fields?.classCount ? 1 : 0) | (program ? 2 : 0));
  if (!plan[0]) return { subsystems: [], hasClasses: false, classCount: 0, byStrings: true };
  if (plan[0] === 1) return stringMap(source, program, symbols, plan);
  const byAddress = new Map();
  // Keep the last text at a VA in each page. Later pages overwrite
  // earlier ones in the provider-facing lookup map.
  const addresses = [], labels = [];
  function flush() {
    const live = addressRows(addresses,true);
    for (let i=0;i<live.length;++i) if (live[i]) byAddress.set(addresses[i],labels[i]);
    addresses.length = labels.length = 0;
  }
  for (const s of source) {
    if (typeof s?.text !== 'string') continue;
    const address = summaryAddress(s.addr);
    if (address != null) {
      addresses.push(address);
      labels.push(s.text);
      if (addresses.length===32768) flush();
    }
  }
  flush();
  const ctx = { program, symbols, strings: byAddress };
  const classes = Array.from(fields.classes.values()), items = [];
  const learned = vendorsOf(fields, { autoWasm: true });
  for (let i = 0; i < classes.length; i += 256) {
    const chunk = classes.slice(i, i + 256);
    const data = autoVendorBatch(chunk.map(c => typeof c.name === 'string' ? c.name : ''), learned);
    items.push(...classify(ctx, chunk, data));
  }
  return group(items);
}
