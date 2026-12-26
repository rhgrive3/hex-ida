// @ts-check
import { GOALS, goalFromPreset } from '../goals.js';
import { autoVendorBatch } from '../vendors.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { rankDictionary } from '../rank.js';
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';
import { encodeVendor } from './auto-rank-run.js';
import { goalFlags } from './auto-rank-score.js';
import { hasAutoRttiMethods, visitAutoRttiMethods, autoRttiPrimaryOwner } from './cxx/stripped-rtti-resolver.js';

// Automatic RTTI rows keep the token and vocabulary pass in one engine.
// The public free-query scorer still accepts its independent callback API.
export function prepareAutoRtti(cxx, checks) {
  const rules = checks.slice(0, 3).map((re,i) => [9, i, re]);
  const columns = new Map();
  GOALS.forEach((g, i) => {
    rules.push([14, i, goalFromPreset(g.id).text], [15, i, g.id]);
    columns.set(g.id, {matches:new Map(), owners:new Map()});
  });
  const base = rankDictionary(), extras = encodeLexicon(rules);
  const dict = new Uint16Array(base.length + extras.length);
  dict.set(base);
  dict.set(extras, base.length);
  const classes = cxx?.classes || [];
  // REG-AUTO-LAZY-RTTI (tests/wasm-auto-rank.test.mjs). Reading the
  // methods getter can materialize a whole vtable. A nonmatching owner
  // cannot contribute slots to any goal, so scan its spelling first.
  const names = classes.map(c => {
    const name = c?.className;
    if (typeof name !== 'string') return '';
    // Oversized names cannot be encoded. A methodless record formerly
    // contributed an empty spelling and must not reject the whole batch.
    if (name.length > 65535 && !(Array.isArray(c.methods) && c.methods.length)) return '';
    return name;
  });
  const hits = scanLexicon(dict, names, 12);
  const byClass = new Map();
  let previous=-1, populated=false;
  for (const row of hits) {
    if (row.index!==previous) {
      previous=row.index;
      populated=hasAutoRttiMethods(classes[previous]);
    }
    if (!populated) continue;
    const column = columns.get(GOALS[row.id].id);
    column.matches.set(row.index, row.score);
    column.owners.set(names[row.index], row.flags);
    byClass.set(row.index,0);
  }
  const vendors = autoVendorBatch(Array.from(byClass.keys(),i=>names[i]), null);
  let vendor=0;
  for (const id of byClass.keys()) byClass.set(id,encodeVendor(vendors[vendor++]));
  const displayRules = encodeLexicon(checks.slice(3).map((re,i) => [7, i, re]));
  return { autoWasm:true, columns, names, dict, byClass, displayRules };
}

function selectClasses(batch, column, goal) {
  const rows = Array.from(column.matches);
  const n = rows.length, bytes = n * 24;
  if (!n) return [];
  const flags = goalFlags(goal, null, presetScopeLexicon.values.has(goal.id));
  return requireAutoBatch('auto_rank_classes', 'hex_auto_rank_classes', bytes, (run, buffer, ptr) => {
    const data = new Float64Array(buffer, ptr, n * 2);
    for (let i = 0; i < n; ++i) {
      data[2*i] = rows[i][1];
      data[2*i+1] = batch.byClass.get(rows[i][0]);
    }
    const kept = run(ptr, bytes, n, flags);
    if (kept < 0 || kept > n) return null;
    const order = new Uint32Array(buffer, ptr + 16*n, kept);
    return Array.from(order, i => ({index:rows[i][0], specificity:data[2*i]}));
  });
}

export function collectAutoRtti(batch, goal, cxx, opts, toAddress) {
  const column = batch.columns.get(goal.id);
  const classes = selectClasses(batch, column, goal);
  const program = opts.program;
  const tiny = opts.tinyFunctions?.byAddress ?? opts.wasmAnalysis?.tinyFunctions?.byAddress;
  const byFunction = cxx.byFunction instanceof Map ? cxx.byFunction : null;
  const extra = new Set();
  const methods = [];
  function add(cls,group,addr,index,method=undefined) {
    const owner = byFunction ? autoRttiPrimaryOwner(byFunction,addr) : undefined;
    if (owner && !column.owners.has(owner)) extra.add(owner);
    const slotIndex = Number.isInteger(method?.slotIndex) ? method.slotIndex : index;
    methods.push({addr, group, className:cls.className, specificity:classes[group].specificity,
      slotIndex, owner, tiny:tiny instanceof Map && tiny.has(addr),
      fnSize:null, calleeCount:0, count:0});
  }
  visitAutoRttiMethods(cxx, classes, add, (cls,group) => {
    for (const [mi,method] of cls.methods.entries()) {
      const addr = toAddress(typeof method === 'object' ? method?.fnVa ?? method?.addr ?? method?.va : method);
      if (addr == null) continue;
      add(cls,group,addr,mi,method);
    }
  });
  const n = methods.length;
  if (!n) return [];
  if (extra.size) {
    const names = Array.from(extra);
    for (const name of names) column.owners.set(name, 0);
    for (const hit of scanLexicon(batch.dict, names, 12)) {
      batch.columns.get(GOALS[hit.id].id).owners.set(names[hit.index], hit.flags);
    }
  }
  const texts = [], refs = [];
  for (const [index,m] of methods.entries()) {
    const range = program?.functionRange?.(m.addr);
    if (range?.start != null && range.end != null && range.end > range.start) {
      m.fnSize = Number(range.end - range.start);
      m.calleeCount = program.calleesOf?.(range.start, range.end, 100)?.length || 0;
    }
    const list = opts.stringsByFunc?.get?.(m.addr);
    if (!Array.isArray(list)) continue;
    m.count = list.length;
    for (const item of list) {
      texts.push(typeof item === 'string' ? item : typeof item?.text === 'string' ? item.text : '');
      refs.push(index);
    }
  }
  const hits=scanLexicon(batch.displayRules,texts,6);
  const display=new Uint32Array(n);
  for(let start=0;start<hits.length;start+=65536) {
    const count=Math.min(hits.length-start,65536);
    const bytes=4*(n+count);
    requireAutoBatch('auto_rank_display','hex_auto_rank_class_refs',bytes,(run,buffer,ptr)=>{
      const words=new Uint32Array(buffer,ptr,n+count);
      words.set(display);
      for(let j=0;j<count;++j) words[n+j]=refs[hits[start+j].index];
      if(run(ptr,bytes,n|0x10000000)!==n) return null;
      display.set(words.subarray(0,n));
      return true;
    });
  }
  const arch = String(program?.architecture || '');
  const variable = scanLexicon(encodeLexicon([[7, 0, /x86|amd64|i386|x64/i]]), [arch], 6).length;
  const bytes = 84*n;
  const max = Number.isSafeInteger(opts.maxSeeds) && opts.maxSeeds > 0 ? opts.maxSeeds : 24;
  const per = Number.isSafeInteger(opts.maxPerClass) && opts.maxPerClass > 0 ? opts.maxPerClass : 3;
  return requireAutoBatch('auto_rank_methods', 'hex_auto_rank_methods', bytes, (run, buffer, ptr) => {
    const wire = new DataView(buffer, ptr, bytes);
    for (const [i,m] of methods.entries()) {
      const at = i * 72;
      wire.setBigUint64(at, m.addr, true);
      wire.setFloat64(at + 8, m.specificity, true);
      wire.setFloat64(at + 16, m.fnSize || 0, true);
      wire.setFloat64(at + 24, m.calleeCount, true);
      wire.setFloat64(at + 32, m.count, true);
      wire.setFloat64(at + 40, display[i], true);
      wire.setUint32(at + 56, m.group, true);
      wire.setUint32(at + 64, +m.tiny | +!!m.owner << 1 | +(m.owner===m.className) << 2 |
        +!!column.owners.get(m.owner) << 3, true);
      wire.setUint32(at + 68, 0, true);
    }
    const kept = run(ptr, bytes, n, variable | 0x80000000, max, per);
    if (wire.getUint32(68,true)!==0x52545449) return null;
    if (kept < 0 || kept > n) return null;
    const order = new Uint32Array(buffer, ptr + 72*n, kept);
    return Array.from(order, i => {
      const {addr,className,slotIndex,specificity,fnSize,calleeCount} = methods[i];
      return {addr,className,slotIndex,specificity,fnSize,calleeCount,via:'cxx-rtti',
        isDisplayLeaf:!!wire.getUint32(i * 72 + 64, true),rankScore:wire.getFloat64(i * 72 + 48, true)};
    });
  });
}
