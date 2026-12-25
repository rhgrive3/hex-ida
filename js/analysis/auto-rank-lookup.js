// @ts-check
import { GOALS, fieldVocab, presetRankLexicon } from '../goals.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { scanLexicon } from './auto-rank-text.js';

const TYPES = ['','int','float','bool','object','cstring','class','selector','block','pointer'];
const TARGETS = ['any','number','bool'];
export const fits = ['unknown','fit','conflict'];
export function typeCode(type) {
  const kind = TYPES.indexOf(type?.kind);
  return (kind < 0 ? 0 : kind) | +(type?.bytes === 1) << 4 | +!!type?.bool << 5;
}
function role(index) {
  return presetRankLexicon.roles[index]?.role || 'plain';
}

// Per-investigation sparse lookup tables. Prewarm whole metadata columns;
// an address or newly supplied spelling still goes to the same native engine.
export function automaticLookups(dictionary) {
  const tables = new Map();
  const investigation = Object.freeze({});
  function load(mode, values) {
    if (!tables.has(mode)) tables.set(mode, new Map());
    const table = tables.get(mode);
    const texts = [];
    for (const text of values) {
      if (typeof text !== 'string' || !text || table.has(text)) continue;
      texts.push(text);
      table.set(text, []);
    }
    if (texts.length) {
      const rows = scanLexicon(dictionary, texts, mode);
      for (const row of rows) {
        const hits = table.get(texts[row.index]);
        hits[row.id] = row;
        if (mode === 15) hits.mask = (hits.mask || 0) | (1 << row.id);
      }
    }
    return table;
  }
  let typeFits;
  function forGoal(goal) {
    const i = GOALS.findIndex(g => g.id === goal.id);
    const want = TARGETS.indexOf(fieldVocab(goal.id)?.type);
    const roles = new Map();
    const row = (mode, text, id = i) =>
      (tables.get(mode)?.get(text) || load(mode, [text]).get(text))?.[id];
    function match(mode, text) {
      const hit = row(mode, text);
      return hit ? {score:hit.score, term:hit.term} : null;
    }
    function field(text) {
      const hit = row(14, text);
      return hit ? { score:hit.score, term:hit.term, exact:!!hit.length, role:role(hit.flags),
        literal:false, sequence:false, words:false, exactTier:null, isPluralMatch:false } : null;
    }
    function describe(text) {
      const meta = row(14, text, 31);
      return {normalized:meta?.term || '', plain:typeof text === 'string' ? text.slice(meta?.length || 0) : '',
        role:role(meta?.flags)};
    }
    function symbol(text) {
      if (!text) return 'neutral';
      if (!roles.has(text)) {
        const [hit] = scanLexicon(dictionary, [text], 13, i);
        roles.set(text, ['non-value','neutral','value'][hit.flags]);
      }
      return roles.get(text);
    }
    function type(type) {
      if (!typeFits) typeFits = requireAutoBatch('auto_rank_types', 'hex_auto_rank_types', 192,
        (run,buffer,ptr) => run(ptr,192) ? null : new Uint8Array(buffer,ptr,192).slice());
      return fits[typeFits[want*64+typeCode(type)]];
    }
    return {
      text:text => match(2,text), name:name => match(15,name), field, describe, symbol, type, want,
      investigation, column:i+1,
      fieldMasks:text => tables.get(14)?.get(text)?.[31],
      selectorMask:text => tables.get(15)?.get(text)?.mask || 0,
      scope:text => row(16,text)?.flags || 0,
      preload(names, selectors, members) {
        load(2,names);
        load(16,names);
        load(15,selectors);
        load(14,members);
      },
    };
  }
  return {forGoal};
}
