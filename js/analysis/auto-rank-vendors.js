// @ts-check
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

// All identity numbers here refer to dictionary entries. No matching,
// thresholds or conflict scoring are performed during object conversion.
export function vendorBatch(names, learned, mode, patterns, prefixes) {
  const dictionary = patterns.map((p, i) => [7, i, mode === 6 ? p.textRe || p.re : p.re]);
  const refs = [];
  if (mode !== 6 && learned) {
    for (const name of Object.keys(prefixes)) dictionary.push([10, 0, name]);
    for (const [name, v] of learned.prefixes || []) dictionary.push([11, refs.push(v) - 1, name, v.confidence === 'high' ? 2 : 0]);
    for (const [name, v] of learned.modules || []) dictionary.push([12, refs.push(v) - 1, name]);
  }
  const output = new Array(names.length).fill(null);
  for (const row of scanLexicon(encodeLexicon(dictionary), names, mode)) {
    if (row.flags === 7) {
      const { vendor, kind } = patterns[row.id];
      output[row.index] = { confidence:'high', vendor, kind, via:'name' };
    } else if (row.flags === 12) output[row.index] = { ...refs[row.id], via:'module', module:row.term };
    else output[row.index] = { ...refs[row.id], prefix:row.term };
  }
  return output;
}

export function trainVendors(names, patterns, prefixes, corroboration) {
  const ids = new Map();
  const refs = [null];
  function identity({vendor, kind}) {
    if (!ids.has(vendor)) ids.set(vendor, refs.push({vendor, kind}) - 1);
    return ids.get(vendor);
  }
  const dictionary = patterns.map(p => [7, identity(p), p.re]);
  for (const [name, v] of Object.entries(prefixes)) dictionary.push([10, identity(v), name]);
  for (const rule of corroboration) dictionary.push([8, identity(rule), rule.re]);
  const rows = scanLexicon(encodeLexicon(dictionary), names, 8);
  const groups = new Map(), keys = [];
  const events = [];
  let last = -1;
  for (const row of rows) {
    if (row.index !== last) events.push(0, 0, 0, 0);
    last = row.index;
    const key = row.flags + ':' + row.term;
    if (row.term && !groups.has(key)) groups.set(key, keys.push(row.term) - 1);
    events.push(row.flags, row.id === 0xffffffff ? 0 : row.id, groups.get(key) ?? 0, row.length);
  }
  const bytes = events.length * 4 + keys.length * 32 + refs.length * 4;
  const answer = requireAutoBatch('auto_rank_vendors', 'hex_auto_rank_vendors', bytes, (train, buffer, ptr) => {
    const wire = new Uint32Array(buffer, ptr, bytes / 4);
    wire.set(events);
    if (train(ptr, bytes, events.length / 4, keys.length, refs.length)) return null;
    return wire.slice(events.length, events.length + keys.length * 8);
  });
  const result = { prefixes:new Map(), modules:new Map() };
  for (let i = 0; i < keys.length; ++i) {
    const key = keys[i], base = i * 8;
    const hit = refs[answer[base + 6]];
    if (answer[base + 7] === 1) {
      result.prefixes.set(key, {vendor:key, kind:'library', via:'cluster', prefix:key, classes:answer[base], confidence:'low'});
    } else if (hit && answer[base + 3] === 12) {
      result.modules.set(key, {...hit, via:'module', confidence:'high'});
    } else if (hit) {
      result.prefixes.set(key, {...hit, via:'prefix', prefix:key, confidence:'high'});
    }
  }
  return result;
}
