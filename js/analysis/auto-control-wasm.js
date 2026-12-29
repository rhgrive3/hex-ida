// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { orderedAddresses, targetWindows } from './auto-structure-wasm.js';
import { addressRows } from './auto-summary-wasm.js';

// Wire format of auto_control.cpp. One caller-owned snapshot per report.
// No shared scratch view crosses a callback, a worker call or an await.
const PIN = 26, WIDTH = 7, HEADER = PIN + 3 * WIDTH;
const MODE = ['', 'field', 'location', 'function'];
const VERDICT = new Map([['none', 0], ['ambiguous', 1], ['likely', 2], ['confirmed', 3]]);
function encodePin(out, at, pin) {
  const fusion = pin?.top?.fusion;
  out.set([VERDICT.get(pin?.verdict) ?? 0, fusion?.probability || 0,
    fusion?.verified || 0, fusion?.identifying || 0, MODE.indexOf(pin?.kind),
    pin?.tiedVerified || 0, pin?.namedValue ? 4 : pin?.top?.objectUnknown === true ? 2 : Number(pin?.top?.source === 'cxx')], at);
}

export function createAutoControl(o, goalCount) {
  const header = new Float64Array(HEADER);
  function send(command, n, data = new Float64Array()) {
    const bytes = header.byteLength + data.byteLength;
    requireAutoBatch('auto_control', 'hex_auto_control', bytes, (run, buffer, ptr) => {
      const view = new Float64Array(buffer, ptr, bytes / 8);
      view.set(header);
      view.set(data, HEADER);
      if (run(ptr, bytes, command, n) !== 0) return null;
      header.set(view.subarray(0, HEADER));
      data.set(view.subarray(HEADER));
      return true;
    });
  }
  header.set([o.pinpointBudget, o.pinpointPerGoal, o.pinpointFieldBudget,
    o.pinpointLocationBudget, o.pinpointFunctionBudget, o.deepLimit]
    .map(value => typeof value === 'number' ? value : NaN));
  header[6] = Number(!!o.analyze);
  send(0, goalCount);
  return {
    order(entries, report) {
      const n = entries.length;
      const width = Math.max(1, ...entries.map(({ ranked }) => ranked.candidates.length));
      const data = new Float64Array(n * (3 + 2 * width));
      const rows = [];
      for (const [i, { goal, ranked }] of entries.entries()) {
        data.set([ranked.candidates[0]?.score || 0, ranked.candidates.length], 2*i);
        for (const [j, c] of ranked.candidates.entries()) {
          const state = c.reasons?.find(r => r.code === 'state-key' || r.code === 'field-label');
          data.set([c.score || 0, state?.points || 0], 3*n + 2*(width*i + j));
        }
        rows.push({ goal, candidates: ranked.candidates, best: ranked.candidates[0],
          matchedStrings: ranked.matchedStrings.length, notes: ranked.notes });
      }
      header[7] = Number(!!(o.fields?.classCount || o.cxxFields?.fieldCount));
      header[8] = o.shapes?.size || 0;
      header[9] = report.wasmAnalysis?.cxxRtti?.classes?.length || 0;
      send(1, n, data);
      const ordered = [];
      for (const index of data.subarray(2*n, 3*n)) {
        const row = data[2*index+1] ? rows[index] : null;
        if (row) report.goals.push(row);
        ordered.push({ ...entries[index], row });
      }
      report.stats.pinpointModes = { field: 0, location: 0, function: 0 };
      return { ordered, enabled: !!header[13] };
    },
    get hasBudget() { return !!header[11]; },
    begin(ranked) {
      header[10] = ranked.length;
      header.fill(0, PIN);
      const pins = [null, null, null, null];
      let last = 0;
      return (pin = null, returned = 0) => {
        if (last) {
          pins[last] = pin;
          encodePin(header, PIN + (last-1)*WIDTH, pin);
          header[15] = returned;
        }
        send(2, last);
        last = header[13];
        const named = pins[header[16]]?.top;
        const best = pins[header[17]];
        if (best) {
          best.alternatives = [];
          if (header[18]) best.alternatives.push(pins[header[18]]);
          if (header[19]) best.alternatives.push(pins[header[19]]);
          if (header[20]) best[best.kind === 'function' ? 'value' : 'function'] = pins[header[20]];
        }
        return { mode: MODE[last], budget: { left: header[14] }, best,
          field: named ? { offset: named.offset, className: named.className, plain: named.plain, name: named.field?.name } : null };
      };
    },
    finish(report) {
      const pins = report.pinned;
      const n = pins.length;
      const data = new Float64Array((WIDTH+2)*n);
      pins.forEach((pin, i) => encodePin(data, WIDTH*i, pin));
      send(3, n, data);
      report.pinned = [];
      report.multiple = [];
      for (const index of data.subarray((WIDTH+1)*n)) {
        const pin = pins[index], flags = data[WIDTH*n+index];
        report.pinned.push(pin);
        if (flags & 1) report.confirmed.push(pin);
        if (flags & 2) { pin.resolution = 'multiple'; report.multiple.push(pin); }
        (flags & 4 ? report.settled : report.unsettled).push(pin);
      }
      Object.assign(report.stats, {
        pinpointBudget: header[0], pinpointUsed: header[21], goalsExamined: header[22],
        pinpointModes: { field: header[23], location: header[24], function: header[25] },
      });
    },
    targets(report, rankedByGoal) {
      const rows = [];
      for (const { goal } of report.goals) {
        const inputs = rankedByGoal.get(goal.id)?.ranked.semanticCandidates ?? [];
        for (const [position, candidate] of inputs.entries()) rows.push({ addr: candidate.addr, position, why: 'goal', goal });
      }
      for (const item of report.notable) rows.push({ addr: item.addr, position: 0, why: 'notable', goal: null });
      const n = rows.length;
      const data = new Float64Array(3*n + 1);
      const identities = new Map();
      for (const [i, { addr, position }] of rows.entries()) {
        if (addr == null) continue;
        const key = addr.toString();
        if (!identities.has(key)) identities.set(key, identities.size + 1);
        data.set([identities.get(key), position], 2*i);
      }
      send(4, n, data);
      return Array.from(data.subarray(2*n, 2*n + data[3*n]), index => rows[index]);
    },
    deepOrder(rows) {
      const n = rows.length;
      const data = new Float64Array(3*n);
      rows.forEach((row, i) => data.set([row.updates.length, Number(!!row.goal)], 2*i));
      send(5, n, data);
      return Array.from(data.subarray(2*n), index => rows[index]);
    },
  };
}

// A negative deep index denotes an ordinary check, outside the deep cap.
// The budget object belongs to the caller and never aliases engine memory.
export function autoVerificationAllowed(budget, consume = false, deepIndex = -1, maxDeep = undefined) {
  const left = budget?.left;
  const args = [left ?? Infinity, Number(consume), deepIndex, typeof maxDeep === 'number' ? maxDeep : NaN];
  const bytes = (HEADER + args.length) * 8;
  const result = requireAutoBatch('auto_control', 'hex_auto_control', bytes, (run, buffer, ptr) => {
    const row = new Float64Array(buffer, ptr + HEADER * 8, args.length);
    row.set(args);
    if (run(ptr, bytes, 6, 1) !== 0) return null;
    return { left: row[0], allowed: !!row[1] };
  });
  if (consume && left != null && result.allowed) budget.left = result.left;
  return result.allowed;
}

export function assertAutoEngine() {
  createAutoControl({}, 0);
}

// Decode the selected addresses and their reason lists in native order.
export function numericLeadRows({anchors, sources}) {
  const entries = [...anchors, ...sources];
  if (!entries.length) return [];
  const data = new BigUint64Array(entries.length * 2);
  for (const [i, detail] of entries.entries()) data[i * 2] = detail.addr;
  requireAutoBatch('auto_numeric_leads', 'hex_auto_numeric_leads', data.byteLength, (run, buffer, ptr) => {
    const view = new BigUint64Array(buffer, ptr, data.length);
    view.set(data);
    if (run(ptr, data.byteLength, anchors.length) !== 0) return null;
    data.set(view);
    return true;
  });
  const rows = [];
  for (const [i, detail] of entries.entries()) {
    const slot = Number(data[i * 2 + 1]) - 1;
    if (slot < 0) continue;
    const code = i < anchors.length ? 'threshold-coefficient' : 'threshold-input-return';
    const row = rows[slot] ??= { addr:detail.addr, site:detail.site, name:null,
      score:0, stars:0, confidence:0, reasons:[], structuralOnly:true };
    row.reasons.unshift({code, detail, points:0});
  }
  return rows;
}

export function apiEdges(program, symbols) {
  const from = program?.callFrom, to = program?.callTo;
  if (!from?.length || !to || !symbols || typeof program.functionStartOf !== 'function') return null;
  const exact = typeof symbols.exact === 'function';
  if (!exact && typeof symbols.nameAt !== 'function') return null;
  const targets = new Map(), dictionary = new Map(), names = [null];
  const result = new Map(), snapshots = new Map();
  const length = Math.min(from.length, to.length, 200000);
  // REG-API-BLOCK. Bulk exact lookup applies only to unmodified symbols
  // with native u64/u8 columns. User renames and custom exact callbacks
  // must still be read through their provider in encounter order.
  const matches=symbols[Symbol.for('hex.standardExact')] && to instanceof BigUint64Array &&
    from instanceof BigUint64Array && symbols.addrs instanceof BigUint64Array &&
    symbols.kinds instanceof Uint8Array && program[Symbol.for('hex.standardRanges')] &&
    program.symbols?.[Symbol.for('hex.standardRanges')] && orderedAddresses(symbols.addrs)
    ? targetWindows(symbols.addrs,to.subarray(0,length),symbols.kinds) : null;
  function send(data,n,groups,pass) {
    requireAutoBatch('auto_api_edges','hex_auto_api_edges',data.byteLength,(run,memory,ptr)=>{
      const view = new Uint32Array(memory,ptr,data.length);
      view.set(data);
      if (run(ptr,data.byteLength,n,groups,pass)) return null;
      data.set(view);
      return true;
    });
  }
  for (let start=0;start<length;start+=8192) {
    const width=Math.min(length-start,8192);
    let n=width;
    let edges=new Uint32Array(width*2);
    const sites=[];
    if (matches) {
      n=0;
      for (let i=start;i<start+width;++i) {
        const row=matches[2*i];
        if (!row) continue;
        const name=symbols.names[row-1];
        if (typeof name!=='string' || !name) continue;
        if (!dictionary.has(name)) dictionary.set(name,names.push(name)-1);
        edges[2*n+1]=dictionary.get(name);
        sites.push(from[i]);
        ++n;
      }
      if (!n) continue;
      edges=edges.subarray(0,2*n);
    } else {
      for (let i=0;i<n;++i) {
        const va=to[start+i];
        if (typeof va!=='bigint') continue;
        let entry=targets.get(va);
        if (!entry) {
          const symbol=exact ? symbols.exact(va) : null;
          const name=exact ? symbol?.name : symbols.nameAt(va);
          const kind=exact ? symbol?.kind : undefined;
          const tag=exact ? (Number.isInteger(kind) && kind>=0 && kind<=65535 ? kind : 0)
            : 65536 + Number(typeof symbols.isFunctionStart==='function' && !!symbols.isFunctionStart(va));
          if (typeof name==='string' && name && !dictionary.has(name)) dictionary.set(name,names.push(name)-1);
          entry=[tag,dictionary.get(name)??0];
          targets.set(va,entry);
        }
        edges.set(entry,2*i);
      }
      send(edges,n,0,0);
      for (let i=0;i<n;++i) sites.push(edges[2*i] && typeof from[start+i]==='bigint' ? from[start+i] : null);
    }
    const callers=program[Symbol.for('hex.autoIndex')]?.ownersFor(program,sites)
      ?? sites.map(site=>site==null ? null : program.functionStartOf(site));
    const groups=addressRows(callers);
    const page=new Uint32Array(18*n);
    page.set(edges);
    for (let i=0;i<n;++i) {
      page[2*i]=groups[i];
      if (groups[i]!==i+1) continue;
      const prior=snapshots.get(callers[i]);
      if (prior) page.set(prior,2*n+16*i);
    }
    send(page,n,n,1);
    for (let i=0;i<n;++i) if (groups[i]===i+1) {
      snapshots.set(callers[i],page.slice(2*n+16*i,2*n+16*(i+1)));
    }
    for (let i=0;i<n;++i) {
      if (!page[2*i]) continue;
      const fn=callers[i];
      if (!result.has(fn)) result.set(fn,[]);
      result.get(fn).push(names[page[2*i+1]]);
    }
  }
  return result.size ? result : null;
}
