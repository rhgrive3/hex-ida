// @ts-check
// The five 3D classifiers as one result. Automatic analysis and the
// "3D leads" screen both come through here, so there is one list of groups
// and one classification (hex_auto_* in the C++20/WASM engine). Nothing is
// classified in JavaScript: without the engine this fails with
// AUTO_WASM_REQUIRED.
import { paceSteps } from '../core/steps.js';
import { graphicsSteps } from './auto-graphics-wasm.js';
import { spec as depthState } from './auto-depth-state-wasm.js';
import { spec as boneCoords } from './auto-bone-coords-wasm.js';
import { spec as visibility } from './auto-visibility-wasm.js';
import { spec as viewProj } from './auto-view-proj-wasm.js';
import { spec as aimAssist } from './auto-aim-assist-wasm.js';

/** `field` is the key in the automatic report, `id` the kind of its findings. */
export const GRAPHICS_GROUPS = Object.freeze([
  Object.freeze({ field:'depthState', id:'depth_state', spec:depthState }),
  Object.freeze({ field:'boneCoords', id:'bone_coords', spec:boneCoords }),
  Object.freeze({ field:'visibility', id:'visibility_occlusion', spec:visibility }),
  Object.freeze({ field:'viewProj', id:'view_proj_matrix', spec:viewProj }),
  Object.freeze({ field:'aimAssist', id:'aim_assist', spec:aimAssist }),
]);

/**
 * @param {{ symbols?: any, program?: any, strings?: any[], isCancelled?: () => boolean, turn?: (() => Promise<void>) | null }} input
 * @returns {Promise<Record<string, any> | null>} results by field, or null when cancelled
 */
export async function classifyGraphics({ symbols = null, program = null, strings = [], isCancelled, turn = null } = {}) {
  const run = await paceSteps(graphicsSteps(GRAPHICS_GROUPS.map(group => group.spec), symbols, program, strings), { isCancelled, turn });
  if (run.cancelled) return null;
  return Object.fromEntries(GRAPHICS_GROUPS.map(({ field }, index) => [field, run.value[index]]));
}

// What the classifiers read. A gap in the Swift metadata, for example, makes
// the report partial but cannot hide a name or a string from them.
// REG-GRAPHICS-PARTIAL (tests/ui/graphics-leads.test.mjs): a partial
// string index or report may carry status alone, with no nested lanes.
function fetchPartial(value) {
  return value?.complete === false || value?.partial === true || value?.truncated === true
    || value?.status === 'partial' || value?.completeness === 'partial';
}

function isPartial(value) {
  return fetchPartial(value) || value?.completeness?.complete === false;
}

const INPUT_LANES = new Set(['strings', 'string-reads', 'program']);

/**
 * The groups of a finished automatic report, or null when it has none.
 * REG-3D-LEADS (tests/ui/graphics-leads.test.mjs): a cancelled report, and the
 * placeholder an assistant tool installs, hold null or no groups. Reading them
 * as "nothing found" would be wrong, so all five must be there.
 */
export function graphicsFromReport(report) {
  if (!report || GRAPHICS_GROUPS.some(({ field }) => !Array.isArray(report[field]?.matches))) return null;
  const lanes = Array.isArray(report.completeness?.lanes) ? report.completeness.lanes : [];
  const gaps = lanes.filter(row => INPUT_LANES.has(row?.lane)).map(row => row.lane);
  // REG-T3-GRAPHICS-GAP (tests/ui/graphics-leads.test.mjs): a Swift
  // metadata gap alone is unrelated, but cannot explain a short fetch.
  if (!gaps.length && (fetchPartial(report) || (!lanes.length && report.completeness?.complete === false))) gaps.push('unknown');
  if (report.stats?.capped === true || report.stats?.statsComplete === false) gaps.push('program');
  return { groups:Object.fromEntries(GRAPHICS_GROUPS.map(({ field }) => [field, report[field]])), gaps:[...new Set(gaps)] };
}

/** @type {WeakMap<object, any>} */
const manualRuns = new WeakMap();
const bindingOf = app => ({ backend:app.backend, epoch:app.backend?.gen, file:app.store?.get?.('file'),
  slice:app.sliceIndex, symbols:app.symbols, generation:app.symbols?.gen });
const sameBinding = (a, b) => Object.keys(a).every(key => a[key] === b[key]);
const sameFile = (a, b) => ['backend', 'epoch', 'file', 'slice'].every(key => a[key] === b[key]);

/** A result that needs no scan: the automatic report first, then the last run here. */
export function knownGraphics(app) {
  const known = graphicsFromReport(app?.autoReport?.report);
  if (known) return known;
  const run = app && manualRuns.get(app);
  return run && sameBinding(run.binding, bindingOf(app)) ? run.result : null;
}

const aborted = () => Object.assign(new Error('graphics-classification-aborted'), { name:'AbortError' });

/**
 * Run the classifiers for the open file. The string and call indexes are the
 * shared ones, so an index that already exists is not built again.
 */
export async function runGraphics(app, { signal = null, onProgress = null } = {}) {
  const started = bindingOf(app);
  const check = () => { if (signal?.aborted || !sameFile(started, bindingOf(app))) throw aborted(); };
  await (app.analysisBaseSymbolsReady ?? app.symbolsReady);
  check();
  const strings = await app.ensureStrings({ autoWasm:true, completeScan:true, signal, onProgress });
  check();
  const { ensureCurrentProgram } = await import('./shared-app-artifacts.js');
  const program = await ensureCurrentProgram(app, { autoWasm:true, signal, onProgress }, () => sameFile(started, bindingOf(app)));
  check();
  const binding = bindingOf(app);
  const { autoIndices } = await import('./auto-structure-wasm.js');
  const indices = autoIndices(program ?? null, app.symbols ?? null);
  const groups = await classifyGraphics({ ...indices, strings:strings ?? [],
    isCancelled:() => signal?.aborted === true || !sameFile(started, bindingOf(app)) });
  if (!groups) throw aborted();
  const gaps = [];
  if (!strings || isPartial(strings)) gaps.push('strings');
  const graph = program?.graphCompleteness;
  if (!program || isPartial(program) || program.statsComplete === false
      || graph?.callsComplete === false || graph?.refsComplete === false || program.callsCapped || program.refsCapped) gaps.push('program');
  const result = { groups, gaps };
  manualRuns.set(app, { binding, result });
  return result;
}
