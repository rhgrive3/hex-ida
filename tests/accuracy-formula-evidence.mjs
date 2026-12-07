// Benchmark-only telemetry. Only fixed category labels and numeric counts leave this module.
export function formulaEvidenceEnabled(env, args) {
  const setting = env.HEX_ACCURACY_FORMULA_COUNTS;
  return setting === '1' || (setting !== '0' && env.GITHUB_ACTIONS === 'true' &&
    args.some(x => x.startsWith('--only=') && x.slice(7).split(',').includes('formula')));
}

export function createFormulaEvidence() {
  const result = { failingSamples: 0, cappedSamples: 0, missing: { mul: 0, div: 0 }, retainedShapes: {}, rejectionReasons: {}, carrierKinds: {}, uncorrelatedDivisions: 0 };
  function observe(snapshot) {
    result.failingSamples++;
    if (snapshot.capped) result.cappedSamples++;
    result.missing.mul += snapshot.missing.mul;
    result.missing.div += snapshot.missing.div;
    result.uncorrelatedDivisions += snapshot.uncorrelatedDivisions;
    for (const [key, value] of Object.entries(snapshot.rejectionReasons)) {
      result.rejectionReasons[key] = (result.rejectionReasons[key] || 0) + value;
    }
    for (const [key, value] of Object.entries(snapshot.carrierKinds)) {
      result.carrierKinds[key] = (result.carrierKinds[key] || 0) + value;
    }
    for (const [key, value] of Object.entries(snapshot.retainedShapes)) {
      result.retainedShapes[key] = (result.retainedShapes[key] || 0) + value;
    }
  }
  return { observe, report: (failed = false) => result.failingSamples || failed
    ? '[formula-shape-summary] ' + JSON.stringify(failed ? { ...result, observationFailed: true } : result) + '\n' : '' };
}

// accuracy-base.mjs is the pinned benchmark scorer. Add the observation only
// in the existing ephemeral driver copy, leaving the source and score path intact.
export function instrumentFormulaEvidence(source) {
  const call = '    const c = comprehend({ model, symbolFor: (x) => w.symbols.nameAt(x) });\n    const ratio = c && c.formula';
  const end = "  const base = opt('base', null);";
  if (source.split(call).length !== 2 || source.split(end).length !== 2) return source;
  const setup = "import { createFormulaEvidence } from './accuracy-formula-evidence.mjs';\n" +
    "import { formulaEvidenceObserverFailed } from '../js/comprehend.js';\n" +
    'const formulaShapeEvidence = createFormulaEvidence();\n';
  return setup + source
    .replace(call, call.replace('nameAt(x) });', 'nameAt(x), onFormulaEvidence: formulaShapeEvidence.observe });'))
    .replace(end, '  try { process.stderr.write(formulaShapeEvidence.report(formulaEvidenceObserverFailed(formulaShapeEvidence.observe))); } catch {}\n' + end);
}
