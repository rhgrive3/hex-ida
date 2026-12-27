// @ts-check
import { GOALS, fieldVocab, presetRankLexicon } from '../goals.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { scanLexicon, selectorMaskBatch } from './auto-rank-text.js';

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
  const tables = new Map(), masks = new Map();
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
      // A failed native batch must leave missing spellings retryable.
      let rows;
      try {
        rows = scanLexicon(dictionary, texts, mode);
      } catch (error) {
        for (const text of texts) table.delete(text);
        throw error;
      }
      for (const row of rows) {
        const hits = table.get(texts[row.index]);
        hits[row.id] = row;
        if (mode === 2) hits.mask = row.flags;
        if (mode === 15) masks.set(texts[row.index],row.flags);
      }
    }
    return table;
  }
  function preloadSelectors(values) {
    const missing = new Set();
    for (const text of values) {
      if (typeof text === 'string' && text && !masks.has(text)) missing.add(text);
    }
    if (!missing.size) return;
    const texts=Array.from(missing);
    const columns=selectorMaskBatch(dictionary,texts);
    for(let i=0;i<texts.length;++i) masks.set(texts[i],columns[i]);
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
    const hasName = text => !!(masks.get(text) & (1 << i));
    return {
      text:text => match(2,text), field, describe, symbol, type, want,
      // REG-LEXICON-COLUMNS. A cached miss is authoritative for this
      // column only. Request the sparse details only for a scored hit.
      name:text => masks.has(text) && !hasName(text) ? null : match(15,text),
      hasName(text) {
        if (!masks.has(text)) preloadSelectors([text]);
        return hasName(text);
      },
      investigation, column:i+1,
      fieldMasks:text => tables.get(14)?.get(text)?.[31],
      classMask:text => tables.get(2)?.get(text)?.mask || 0,
      selectorMask:text => masks.get(text) || 0,
      // Mode 21 packs both classifications for all preset IDs into
      // one sparse row per spelling. The goal only selects its own bits.
      scope(text) {
        const hit=row(21,text,0);
        return hit ? ((hit.flags>>>i)&1)<<5 | ((hit.length>>>i)&1)<<6 : 0;
      },
      preloadScopes(names) { load(21,names); },
      preload(names, selectors, members, scopes=true) {
        load(2,names);
        if (scopes) load(21,names);
        if (selectors.length) preloadSelectors(selectors);
        load(14,members);
      },
    };
  }
  return {forGoal};
}
