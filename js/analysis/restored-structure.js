// @ts-check
/*
 * The live half of a restored automatic report.
 *
 * Results come back from storage after a reload, but the class trees and engine
 * indexes behind them cannot be stored. This runs that part alone, with the
 * inputs InvestigationService.overview() uses, instead of repeating the whole
 * report. All computation is in the engine: without it this throws
 * AUTO_WASM_REQUIRED and the restored report stays without class trees.
 */
import { autoStructuralAnalysis } from '../auto.js';
import { assertAutoEngine } from './auto-control-wasm.js';
import { autoIndices } from './auto-structure-wasm.js';
import { investigationServiceFor } from './investigation-service.js';
import { buildWasmAnalysisInputs } from './wasm-input-builder.js';

export async function rebuildReportStructure(app, { signal = null } = {}) {
  assertAutoEngine();
  const context = await investigationServiceFor(app).prepareGoal(
    { id:'overview', expects:{ numeric:true, store:true, call:true, compare:true } },
    { signal, autoWasm:true, priority:'background', includeCxxRtti:false },
  );
  const { program, symbols } = autoIndices(context.program, context.symbols);
  const inputs = await buildWasmAnalysisInputs(app, {
    captureFileProjection:true, autoWasm:true, region:context.region, program, symbols, signal,
  });
  signal?.throwIfAborted?.();
  const sliceInfo = app.currentSlice?.()?.info || null;
  const failures = [];
  const result = await autoStructuralAnalysis({
    region:context.region,
    image:inputs.image ?? app.image ?? app.backend?.image ?? null,
    dataSections:inputs.dataSections ?? (Array.isArray(app.dataSections) ? app.dataSections : null),
    objcModel:context.metadata?.objc ?? app.objcModel ?? null,
    swiftModel:context.metadata?.swift ?? app.swiftModel ?? null,
    codeBytes:inputs.codeBytes ?? app.codeBytes ?? null,
    dataBytes:app.dataBytes ?? null,
    textConstBytes:app.textConstBytes ?? null,
    textConstVa:app.textConstVa ?? null,
    dataVa:app.dataVa ?? null,
    imageBase:inputs.imageBase ?? app.imageBase ?? app.image?.imageBase ?? sliceInfo?.textVM ?? null,
    textVa:inputs.textVa ?? undefined,
    textLo:inputs.textLo ?? undefined,
    textHi:inputs.textHi ?? undefined,
    apisByFunc:inputs.apisByFunc ?? undefined,
    pointerFormat:inputs.pointerFormat ?? undefined,
    architecture:inputs.architecture || app.store?.get?.('architecture') || sliceInfo?.architecture || null,
  }, {
    program,
    symbols,
    strings:context.evidenceStrings ?? context.strings, // the list of the first run (REG-LONG-TEXT)
    cancelled:() => !!signal?.aborted,
    diagnose:(phase, error) => {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      failures.push(phase);
    },
  });
  signal?.throwIfAborted?.();
  if (!result.wasmAnalysis) throw new Error(failures[0] || 'report-structure-unavailable');
  return result.wasmAnalysis;
}
