// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { evidence } from '../evidence.js';
import { ACTION, roleStoragePatterns } from '../role.js';
import { GOALS, fieldVocab } from '../goals.js';
import { autoPresetFieldMatches, autoPresetTextMatches } from '../rank.js';
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';
import { autoEvidence } from './auto-fusion-wasm.js';

const ACTIONS = Object.values(ACTION);
const KINDS = ['read', 'write', 'read-modify-write'];
const SUBJECTS = ['none', 'field', 'local', 'location', 'computed'];
const OPS = ['add', 'adds', 'fadd', 'sub', 'subs', 'fsub', 'msub', 'mul', 'madd', 'fmul', 'lsl',
  'sdiv', 'udiv', 'fdiv', 'lsr', 'asr', 'and', 'orr', 'eor', 'bic',
  'mov', 'movz', 'movk', 'fmov', 'csel', 'csinc', 'csinv', 'csneg'];
const APIS = ['objc_alloc', 'prefs', 'database', 'file', 'filemanager'];
const CATEGORIES = ['storage', 'io', 'network', 'ui', 'secret', 'crypto', 'antidebug'];
const TYPES = ['int', 'float', 'bool', 'object', 'cstring', 'class', 'selector', 'block', 'pointer'];
const VERDICTS = ['none', 'ambiguous', 'likely', 'confirmed'];
const MISSING = ['role-no-field-name', 'role-no-formula', 'role-no-topic', 'role-not-disassembled', 'role-topic-unsettled'];
const CODES = [
  'role-chain-verified', 'role-formula-verified', 'role-step-labelled', 'role-verb-rmw', 'role-verb-imm',
  'role-verb-selector', 'role-accessor-metadata', 'role-verb-accessor', 'role-accessor-match', 'role-verb-shape',
  'role-verb-none', 'role-verb-api', 'role-subject-field', 'type-numeric', 'type-conflict', 'role-topic-conflict',
  'role-subject-unnamed', 'role-topic-name', 'role-topic-selector', 'role-topic-string', 'role-topic-class',
  'role-topic-callee', 'role-topic-caller', 'role-topic-agree', 'role-topic-conflict',
];
const HEADER = 3152, CANDIDATE = 130;
const ioPatterns = encodeLexicon(roleStoragePatterns().map((re, i) => [7, i, re]));

function run(data, op, n, m = 0, steps = 0, length = data.length) {
  return requireAutoBatch('auto_role', 'hex_auto_role', data.byteLength, (execute, memory, ptr) => {
    const view = new Uint32Array(memory, ptr, data.length);
    view.set(data);
    if (execute(ptr, data.byteLength, op, n, m, steps) !== 0) return null;
    return view.slice(0, length);
  });
}

function intern(map, value) {
  if (!map.has(value)) map.set(value, map.size + 1);
  return map.get(value);
}

function label(c) { return typeof c === 'string' ? c : c?.name; }

function makePlan(input) {
  const updates = input.updates || [], apis = input.apis || [];
  const owner = input.owner, meta = owner?.accessorField;
  const property = String(meta?.property?.name || meta?.name || '');
  const objects = new Map();
  const texts = [];
  const header = new Uint32Array(32 + updates.length * 6 + apis.length * 3);
  let units = 0;
  function string(at, text) {
    const s = typeof text === 'string' ? text : '';
    header[at] = units;
    header[at + 1] = s.length;
    texts.push(s);
    units += s.length;
  }
  string(0, input.name);
  string(2, owner?.sel);
  string(4, property);
  header.set([owner?.className ? intern(objects, owner.className) : 0, !!meta, !!input.verified,
    input.comparisons, input.calls, input.conditionals, input.stores, 0, ACTIONS.length], 6);
  updates.forEach((u, i) => {
    const p = 32 + 6 * i;
    header[p] = KINDS.indexOf(u.kind) + 1;
    header[p + 1] = (u.field?.certain ? 1 : 0) | (u.location && !u.location.stack ? 2 : 0);
    header[p + 2] = u.field?.className ? intern(objects, u.field.className) : 0;
    header[p + 3] = intern(objects, u);
    string(p + 4, String(u.field?.plain || u.field?.name || ''));
  });
  const start = 32 + 6 * updates.length;
  apis.forEach((a, i) => {
    header[start + 3 * i] = APIS.indexOf(a.id) + 1;
    header[start + 3 * i + 1] = CATEGORIES.indexOf(a.cat) + 1;
  });
  if (apis.length) {
    const hints = [...apis.map(a => a.name), input.name, owner?.sel,
      ...(input.selectors || []), ...(input.callees || []).map(label)].map(s => String(s || ''));
    for (const row of scanLexicon(ioPatterns, hints, 6)) {
      const at = row.index < apis.length ? start + 3 * row.index + 2 : 13;
      header[at] |= [1, 1, 2, 2][row.id];
    }
  }
  const wire = new Uint32Array(header.length + Math.ceil(units / 2));
  wire.set(header);
  const chars = new Uint16Array(wire.buffer, header.byteLength);
  let cursor = 0;
  for (const s of texts) for (let k = 0; k < s.length; ++k) chars[cursor++] = s.charCodeAt(k);
  const plan = run(wire, 1, updates.length, apis.length, 0, 32);
  const changes = Array.from(plan.subarray(16, 16 + plan[20]), idx => {
    if (idx) return updates[idx - 1];
    return {
      kind: KINDS[plan[22] - 1],
      field: {
        className: owner.className || null, name: meta.name || null,
        plain: property.slice(plan[23]), type: meta.declaredType || meta.type || null,
        offset: meta.offset, certain: true,
      },
      location: { base: 0, disp: meta.offset != null ? BigInt(meta.offset) : null, size: meta.size || null },
      __metadataAccessor: true,
    };
  });
  return { plan, changes };
}

function roleInputs(input, plan, changes) {
  const source = [];
  function push(code, text) { if (text) source.push({ code, text: String(text) }); }
  if (!plan[27]) push(0, input.name);
  push(1, input.owner?.sel);
  push(3, input.owner?.className);
  for (const sel of (input.selectors || []).slice(0, plan[29])) push(6, sel);
  for (const s of (input.strings || []).slice(0, plan[30])) push(2, s?.text ?? s);
  for (const [code, items] of [[4, input.callees], [5, input.callers]]) {
    for (const c of (items || []).slice(0, plan[31])) {
      const name = label(c);
      if (typeof name === 'string') push(code, name);
    }
  }
  const texts = source.map(s => s.text);
  const all = texts.concat(changes.map(u => typeof u.field?.name === 'string' ? u.field.name : ''));
  const fields = autoPresetFieldMatches(all), labels = autoPresetTextMatches(texts);
  const cm = input.comprehension, formula = cm?.formula;
  const labelled = (cm?.steps || []).filter(s => s.label);
  const stepRows = [];
  const header = new Uint32Array(32);
  header.set([!!input.verified, changes.length, plan[25], plan[26], cm?.steps?.length,
    formula?.distinct, labelled.length, !!formula]);
  changes.forEach((u, i) => {
    const t = u.field?.type, steps = u.steps || [];
    const flags = Number(!!u.field) | (u.location?.stack ? 2 : 0) | (u.field?.name ? 4 : 0) |
      (plan[21] && plan[21] === plan[16 + i] ? 8 : 0) | (u.__metadataAccessor ? 16 : 0) |
      (t?.bool ? 32 : 0) | (t?.bytes === 1 ? 64 : 0);
    header.set([KINDS.indexOf(u.kind) + 1, flags, TYPES.indexOf(t?.kind) + 1, stepRows.length / 3, steps.length], 12 + 5 * i);
    for (const step of steps) {
      const imm = step?.imm;
      const bits = (step?.signMaskClampPart ? 1 : 0) | (step?.signMaskClamp ? 2 : 0) |
        (step?.sourceOnLeft === false ? 4 : 0) | (imm != null ? 8 : 0) | (imm === 0 || imm === 0n ? 16 : 0);
      const integer = typeof imm === 'bigint' || Number.isSafeInteger(imm);
      const shift = integer && imm >= 0 && imm < 0xffffffff ? Number(imm) : 0xffffffff;
      stepRows.push(OPS.indexOf(step?.op) + 1, bits, shift);
    }
  });
  const sourceAt = HEADER + GOALS.length * 2;
  const matchAt = sourceAt + source.length * 2;
  const stepsAt = matchAt + (source.length + 4) * GOALS.length * 4;
  const data = new Uint32Array(stepsAt + stepRows.length);
  const doubles = new Float64Array(data.buffer, 0, stepsAt / 2);
  data.set(header);
  doubles[4] = formula?.strength ?? 1;
  source.forEach((s, i) => { data[sourceAt + 2 * i] = s.code; });
  GOALS.forEach(({ id }, g) => {
    data[HEADER + g * 2] = 1 + ['number', 'bool', 'text'].indexOf(fieldVocab(id)?.type);
    for (const [i, m] of fields.get(id)) doubles[matchAt / 2 + (i * GOALS.length + g) * 2] = m.score;
    for (const [i, m] of labels.get(id)) doubles[matchAt / 2 + (i * GOALS.length + g) * 2 + 1] = m.score;
  });
  data.set(stepRows, stepsAt);
  return {
    output: run(data, 2, source.length, GOALS.length, stepRows.length / 3, HEADER),
    fields, labels, texts, labelled,
  };
}

function subject(kind, u, chain, certain) {
  if (kind === 'none') return { kind };
  if (kind === 'computed') return {
    kind, className: null, name: null, plain: null, type: null, offset: null,
    base: null, disp: null, size: null, stack: false,
    reg: chain.accumulator ? chain.accumulator.reg : null, steps: chain.steps.length, certain,
  };
  const f = u.field, loc = u.location || {};
  return {
    kind, className: f?.className || null, name: f?.name || null, plain: f?.plain || null,
    type: f?.type || null, offset: f?.offset ?? loc.disp,
    base: loc.base, disp: loc.disp, size: loc.size, stack: !!loc.stack, certain: !!f?.certain,
  };
}

function detail(ctx, c, seat, code, key, value) {
  const { input, plan, fields, labels, texts, labelled } = ctx;
  const { update: u, chain, subject: s, api, topic, op, amount } = c;
  switch (code) {
    case 0: return { steps: chain.steps.length, reg: s.reg };
    case 1: {
      const f = chain.formula;
      return { distinct: f.distinct, matched: f.matched, claimed: f.claimed, texts: f.texts.slice(0, 3),
        address: f.hits.length ? f.hits[0].address : null };
    }
    case 2: return { n: labelled.length, of: chain.steps.length, texts: labelled.slice(0, 3).map(step => step.label.text) };
    case 3: return { address: c.address, op, imm: amount };
    case 4: return { op, imm: amount };
    case 5: return { kind: u.kind, selector: plan[24] ? input.owner.sel : null };
    case 6: case 8: return {
      selector: plan[24] ? input.owner.sel : null, field: u.field ? u.field.plain || u.field.name : null,
      className: u.field ? u.field.className : null,
    };
    case 7: return { kind: u.kind, address: c.address };
    case 9: return u ? { kind: u.kind } : { comparisons: input.comparisons };
    case 10: return null;
    case 11: return { api: api.id, cat: api.cat };
    case 12: {
      const m = fields.get(topic).get(texts.length + seat);
      return { name: s.name, className: s.className, term: m.term, exact: m.exact, kind: u?.kind ?? null };
    }
    case 13: case 14: return { type: s.type };
    case 15: return { name: s.name };
    case 16: return { disp: s.disp, base: s.base };
    case 23: return { sources: key };
    case 24: return { rival: value };
    default: {
      const i = key >>> 1, m = (key & 1 ? fields : labels).get(topic).get(i);
      return { text: texts[i], term: m.term };
    }
  }
}

function candidates(ctx) {
  const { input, changes, plan, output } = ctx;
  const values = new Float64Array(output.buffer), factors = new BigUint64Array(output.buffer);
  const result = [];
  for (let i = 0; i < output[10]; ++i) {
    const p = 32 + i * CANDIDATE;
    const seat = output[p], kind = SUBJECTS[output[p + 1]], id = output[p + 2];
    const chain = seat === 5 ? input.comprehension : null;
    const update = seat === 4 ? null : changes[seat];
    const primary = output[p + 4] ? update.steps[output[p + 4] - 1] : null;
    const where = chain ? chain.steps[0] : update?.store;
    const item = {
      action: ACTIONS[output[p + 3]],
      amount: output[p + 5] === 2 ? factors[p / 2 + 3] : output[p + 5] ? primary.imm : null,
      op: primary?.op || null,
      api: seat === 4 && plan[26] ? input.apis[plan[26] - 1] : null,
      subject: subject(kind, update, chain, !!output[p + 9]),
      topic: id ? GOALS[id - 1].id : null, update, chain,
      address: where ? where.address : null, row: where ? where.row : null, items: [],
    };
    for (let j = 0; j < output[p + 8]; ++j) {
      const k = p + 10 + 6 * j, code = output[k];
      const data = detail(ctx, item, seat, code, output[k + 1], values[k / 2 + 2]);
      item.items.push(evidence(CODES[code], values[k / 2 + 1], data));
    }
    item.fusion = autoEvidence.fuse(item.items, { candidates: plan[28], absent: 8 });
    result.push(item);
  }
  return autoEvidence.order(result);
}

// Preserve the manual API's string identity, including a field's disp
// when no spelling was recovered. WASM selects and deduplicates claims.
function subjectHandle(s) {
  if (s.kind === 'field') return (s.className || '') + '.' + (s.name || s.disp);
  if (s.kind === 'computed') return s.reg || '';
  return (s.base || '') + '@' + (s.disp == null ? '?' : String(s.disp));
}

function alternative(c) {
  return { action: c.action, amount: c.amount, subject: c.subject, topic: c.topic, probability: c.fusion.probability };
}

function resolve(input, list) {
  const data = new Uint32Array(38 + list.length * 8), values = new Float64Array(data.buffer);
  const handles = new Map();
  data[0] = Number(!!input.verified);
  list.forEach((c, i) => {
    const p = 38 + i * 8;
    values[p / 2] = c.fusion.logOdds;
    data.set([ACTIONS.indexOf(c.action), intern(handles, subjectHandle(c.subject)), SUBJECTS.indexOf(c.subject.kind),
      GOALS.findIndex(g => g.id === c.topic) + 1, !!c.update?.__metadataAccessor, !!c.subject.certain], p + 2);
  });
  const claims = run(data, 3, list.length, 0, 0, 38);
  const decision = autoEvidence.decide(Array.from(claims.subarray(10, 10 + claims[2]), i => list[i]));
  data[1] = VERDICTS.indexOf(decision.verdict);
  const out = run(data, 3, list.length, 0, 0, 38);
  const top = decision.top, verdict = VERDICTS[out[1]];
  return {
    verdict, probability: top.fusion.probability, stars: autoEvidence.stars(top.fusion, verdict),
    action: top.action, amount: top.amount, op: top.op, api: top.api, subject: top.subject, topic: top.topic,
    topicSettled: !!out[4], rivalTopic: out[5] ? GOALS[out[5] - 1].id : null,
    address: top.address, row: top.row, update: top.update, chain: top.chain || null,
    direction: out[8] ? 'up' : out[9] ? 'down' : 'none',
    evidence: autoEvidence.explain(top.fusion, 8), fusion: top.fusion, marginRatio: decision.marginRatio,
    runnerUp: out[6] ? alternative(list[out[6] - 1]) : null,
    missing: decision.missing.concat(MISSING.filter((_, i) => out[3] & (1 << i))),
    depth: input.verified ? 'full' : 'sketch',
    others: Array.from(out.subarray(34, 34 + out[7]), i => alternative(list[i])),
  };
}

export function inferRoleWasm(input) {
  if (!input) return null;
  const { plan, changes } = makePlan(input);
  const ctx = { input, plan, changes, ...roleInputs(input, plan, changes) };
  return resolve(input, candidates(ctx));
}
