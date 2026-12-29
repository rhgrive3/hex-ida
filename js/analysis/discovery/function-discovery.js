// @ts-check

// REG-WO5-DISCOVERY (tests/x86-64-analysis-completion.test.mjs): scanning
// 128 MiB of ARM64 text with 500 exact starts doubled peak RSS before the
// candidate cap could fire. Bound the input before worker or gap reads.
const EAGER_TEXT_LIMIT = 32n * 1024n * 1024n;

export function deferLargeDiscovery(symbols, regions, architecture, context) {
  if (!['arm64', 'arm64e', 'arm64_32'].includes(architecture)
      || symbols.allSeedsExact !== true || (symbols.functionCount || 0) < 500
      || regions.reduce((sum, r) => sum + BigInt(r.size), 0n) <= EAGER_TEXT_LIMIT) return false;

  const reasons = ['function-discovery-byte-budget'];
  // A stricter automatic request must preserve completed manual evidence.
  if (context.autoWasm && symbols.functionDiscovery?.complete === true) {
    throw Object.assign(new Error('Automatic function discovery incomplete'), {
      code:'FUNCTION_DISCOVERY_INCOMPLETE', discovery:symbols.functionDiscovery, reasons,
    });
  }
  symbols.functionStartsComplete = false;
  symbols.functionStartsCapped = true;
  symbols.functionDiscovery = {
    ...context, complete:false, attempted:false, capped:true, reasons,
    regions:regions.map(r => ({ regionId:r.id, skipped:true, complete:false })),
  };
  return true;
}

// REG-X64-QUERY-REASONS (tests/x86-64-analysis-completion.test.mjs):
// keep region-qualified worker diagnostics through both query routes.
export function discoveryIncompleteReason(symbols) {
  const reasons = symbols?.functionDiscovery?.reasons;
  return (Array.isArray(reasons) && reasons.find(reason => typeof reason === 'string' && reason))
    || 'function-discovery-incomplete';
}
