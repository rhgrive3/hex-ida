// @ts-check
import { rankQueryDictionary } from '../rank.js';
import { goalLabelledTexts } from './auto-rank-presets.js';
import { automaticWindows } from './auto-rank-bounds.js';
import { conditionedStateChecks } from './auto-operation-wasm.js';
import { autoIndices } from './auto-structure-wasm.js';
import { autoEvidence } from './auto-fusion-wasm.js';
import { autoShapeIndex } from './auto-shapes-wasm.js';
import { autoMutationSites, autoStringsByFunction } from './auto-summary-wasm.js';
import { ensureAutoModel } from './auto-verify-wasm.js';
import { pinpointWorkerStartup } from '../pinpoint.js';

/*
 * REG-QUERY-STRICT (tests/wasm-query-service.test.mjs). What the investigation
 * service hands to the engine for one typed ARM64 request. Every function here
 * either calls an engine export or fails with AUTO_WASM_REQUIRED.
 */

/** Scores of texts that the canonical index has not reached yet, null for a miss. */
export function requestTextScores(goal) {
  let dictionary = null;
  return texts => goalLabelledTexts(dictionary ??= rankQueryDictionary(goal), texts);
}

/** @param {any} context */
export function queryIndices({ program, symbols }) {
  return autoIndices(program ?? null, symbols ?? null);
}

export function stateChecks(code, program, symbols, candidates) {
  return conditionedStateChecks({ code, program, candidates,
    windows:automaticWindows(program, symbols, { maxBytes:32768, exact:true }) });
}

// One index serves every question about the same strings and program.
const texts = new WeakMap();
/**
 * @param {object} program
 * @param {{ program: object, strings?: readonly object[] }} context
 */
export function stringsByFunction(program, { program:key, strings }) {
  if (!program || !strings) return null;
  const known = texts.get(key);
  if (known?.strings === strings && known.count === strings.length) return known.value;
  const value = autoStringsByFunction(program, strings);
  texts.set(key, { strings, count:strings.length, value });
  return value;
}

/** @param {any} context */
export function pinOptions({ shapes }, program, ranked, analyzer) {
  const analyze = async (addr, end, options) => ensureAutoModel(await analyzer(addr, end, options), addr);
  const startup = pinpointWorkerStartup.get(analyzer);
  if (startup) pinpointWorkerStartup.set(analyze, startup);
  return { autoWasm:true, autoEvidence, autoMutationSites, shapeIndex:autoShapeIndex(shapes),
    matchedStrings:ranked.matchedStrings, analyze };
}
