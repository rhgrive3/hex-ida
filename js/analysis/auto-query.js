// @ts-check
import { rankQueryDictionary } from '../rank.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { paceSteps } from '../core/steps.js';
import { scanLexiconSteps } from './auto-rank-text.js';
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

// REG-DROP-CLASS-LABELS (tests/ui/investigation-candidate-presentation.test.mjs).
// CoinProbInfo suggests a probability table but does not identify a drop.
// Keep these names outside ranking, the verdict and the evidence store.
export async function probabilityClassLabels(classes, isCancelled) {
  // Optional labels must not start an engine for an explicit JS request.
  if (getEngineMode() === 'js' || typeof WebAssembly === 'undefined' || isCancelled()) return [];
  const labels = new Map();
  for (const cls of classes) {
    const name = cls?.className || cls?.name;
    if (typeof name === 'string' && name.length && name.length <= 240 && !labels.has(name)) labels.set(name, cls);
  }
  const names = [...labels.keys()];
  const dictionary = rankQueryDictionary({
    id:'free', text:'',
    strong:[/(?:prob(?:ability)?|odds|chance)[ _-]*(?:table|data|info|config|list|entry|weights?)$/i, /確率(?:表|一覧|情報)$/],
    avoid:[/(?:network|error|frame|packet|retry|debug|sample|telemetry|failure|analytics|advertising|^ad|[<>()$]).*$/i],
  });
  const matches = await paceSteps(scanLexiconSteps(dictionary, names, 0), { isCancelled });
  return (matches.value ?? []).slice(0, 8).map(row => labels.get(names[row.index]));
}

// REG-QUERY-INDICES (tests/question-reuse.test.mjs): the overview and every
// question sorted the same calls and references again, 0.3 to 1.1 s each time on
// a program with 293,794 functions. One pair serves them all. It holds what was
// derived from the names and extents, so a rename or a new function list ends it.
const indices = new WeakMap();
const VERSION = ['gen', 'funcs', 'funcEnds', 'functionRegions', 'names', 'renames'];
/** @param {any} context */
export function queryIndices({ program, symbols }) {
  if (!program || !symbols) return autoIndices(program ?? null, symbols ?? null);
  const known = indices.get(program);
  if (known?.symbols === symbols && program.symbols === known.owner
    && VERSION.every((name, i) => symbols[name] === known.version[i])) return known.value;
  const value = autoIndices(program, symbols);
  indices.set(program, { symbols, owner:program.symbols, version:VERSION.map(name => symbols[name]), value });
  return value;
}

export function stateChecks(code, program, symbols, candidates) {
  return conditionedStateChecks({ code, program, candidates,
    windows:automaticWindows(program, symbols, { maxBytes:32768, exact:true }) });
}

// One index serves the overview and every question about the same strings and
// program. `program` is the one of queryIndices().
const texts = new WeakMap();
/**
 * @param {object | null} program
 * @param {readonly object[] | null | undefined} strings
 */
export function stringsByFunction(program, strings) {
  if (!program || !strings) return null;
  const known = texts.get(program);
  if (known?.strings === strings && known.count === strings.length) return known.value;
  const value = autoStringsByFunction(program, strings);
  texts.set(program, { strings, count:strings.length, value });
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
