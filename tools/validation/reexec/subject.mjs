#!/usr/bin/env node
/**
 * Re-executability subject: opens one binary through the shipped product path
 * (`product-host.mjs` -> Backend -> App -> AnalysisQueryAPI), decompiles one
 * named function, and reports which engine produced the final result.
 *
 * Engine attribution is exact, not inferred from text: `js/decompile.js`
 * records `decompile_result_wasm` (WASM engine result) or
 * `decompile_result:js` / `decompile_result:canonical` (other routes) once per
 * top-level decompile. The subject resets telemetry immediately before the one
 * query and reads the counters immediately after it.
 *
 * Two presentations are reported, matching the two product views:
 *   - `raw`:   the decompiler output exactly as published (`pseudocode`);
 *   - `clean`: the Clean View rendering shown by the pseudo-C tab
 *              (`js/ui/decompiler-provenance.js` options, same line rendering).
 *
 * Usage: node subject.mjs <binary> <functionName>
 * Prints one JSON object on stdout. Exit 0 on a produced result, 1 otherwise.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openEngineOnlyProduct } from '../public-benchmark/product-host.mjs';
import * as telemetry from '../../../js/core/wasm-telemetry.js';
import { formatCleanViewLines } from '../../../js/decompiler/clean-view.js';

export const REEXEC_SUBJECT_SCHEMA = 'hex-reexec-subject/v1';

// Exactly the options the product pseudo-C tab passes to Clean View.
export const PRODUCT_CLEAN_VIEW_OPTIONS = Object.freeze({
  hideTypedefPrelude: false,
  elideDeadSpills: true,
  refineAppleSwift: true,
});

/** Renders DTO lines the same way the pseudo-C tab renders a row. */
export function renderLines(lines) {
  return lines.map((line) => {
    if (typeof line === 'string') return line;
    if (!line || line.kind === 'blank') return '';
    return '    '.repeat(Math.max(0, line.indent || 0)) + String(line.text ?? '');
  }).join('\n');
}

export function cleanViewText(value) {
  const rawLines = Array.isArray(value?.lines) && value.lines.length > 0
    ? value.lines
    : String(value?.pseudocode ?? '').split('\n');
  const indexed = rawLines.map((line, i) => (typeof line === 'string' ? line : { ...line, _origIdx: i }));
  const result = formatCleanViewLines(indexed, PRODUCT_CLEAN_VIEW_OPTIONS);
  const lines = Array.isArray(result?.lines) ? result.lines : indexed;
  return { code: renderLines(lines), stats: result?.stats ?? null };
}

/** Exact engine attribution from the per-query telemetry snapshot. */
export function attributeEngine(calls, fallbacks) {
  const wasm = Number(calls?.decompile_result_wasm ?? 0);
  const js = Number(fallbacks?.['decompile_result:js'] ?? 0);
  const canonical = Number(fallbacks?.['decompile_result:canonical'] ?? 0);
  if (wasm === 1 && js === 0 && canonical === 0) return 'wasm';
  if (wasm === 0 && js === 1 && canonical === 0) return 'js';
  if (wasm === 0 && js === 0 && canonical === 1) return 'canonical';
  if (wasm === 0 && js === 0 && canonical === 0) return 'none';
  return 'ambiguous';
}

function bigintSafe(_key, value) {
  return typeof value === 'bigint' ? `0x${value.toString(16)}` : value;
}

async function main() {
  const [, , binary, functionName] = process.argv;
  if (!binary || !functionName) {
    console.error('usage: subject.mjs <binary> <functionName>');
    process.exit(2);
  }
  let product;
  const out = { schema: REEXEC_SUBJECT_SCHEMA, state: 'ERROR', functionName };
  try {
    product = await openEngineOnlyProduct(binary);
    if (product.unsupported) {
      out.state = 'UNSUPPORTED';
      out.reason = product.reason ?? 'unsupported';
    } else {
      out.productEngineOnly = product.productEngineOnly;
      const snapshot = await product.query.snapshot();
      let fn = null;
      let offset = 0;
      while (!fn) {
        const page = await product.query.functions(snapshot, {}, { offset, limit: 1000 });
        fn = (page.value ?? []).find((f) => f.name === functionName) ?? null;
        if (fn || page.page?.next == null) break;
        offset = page.page.next;
      }
      if (!fn) {
        out.state = 'NOT_FOUND';
      } else {
        telemetry.resetAllTelemetry();
        const response = await product.query.decompile(await product.query.snapshot(), fn.address);
        const calls = telemetry.getWasmCallCounts();
        const fallbacks = telemetry.getFallbackCounts();
        const value = response?.value ?? null;
        const pseudocode = value?.pseudocode ?? value?.code ?? null;
        out.address = String(fn.address);
        out.engine = attributeEngine(calls, fallbacks);
        out.telemetry = { calls, fallbacks };
        out.completeness = response?.status?.completeness ?? value?.completeness ?? 'unknown';
        out.lossReasons = Array.isArray(value?.lossReasons) ? value.lossReasons : [];
        if (typeof pseudocode === 'string' && pseudocode.trim()) {
          out.state = 'DECOMPILED';
          out.raw = pseudocode;
          const clean = cleanViewText(value);
          out.clean = clean.code;
          out.cleanStats = clean.stats;
        } else {
          out.state = 'NO_OUTPUT';
          out.reason = response?.status?.reason ?? null;
        }
      }
    }
  } catch (error) {
    out.state = 'CRASH';
    out.reason = String(error?.stack || error).slice(0, 4000);
  } finally {
    try { await product?.close?.(); } catch {}
  }
  process.stdout.write(`${JSON.stringify(out, bigintSafe)}\n`);
  process.exitCode = out.state === 'DECOMPILED' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
