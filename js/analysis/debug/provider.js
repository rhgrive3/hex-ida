/**
 * P7-5 — the common DebugInfoProvider boundary.
 *
 * DWARF and PDB are very different formats, and the temptation is to let each
 * one apply its own facts its own way. That is exactly what this boundary
 * exists to prevent: both ecosystems produce the same result shapes, both go
 * through the same identity verdict, and neither has a private path into the
 * type graph or the symbol store (§11, FM-7).
 *
 * The load-bearing rule is identity. Debug information is evidence *about a
 * particular build*. Applying a plausible-but-wrong PDB or DWARF file produces
 * confident, detailed, false types — a far worse outcome than having no debug
 * information at all. So only a contract-approved identity match may create
 * authoritative facts, and every other state is surfaced diagnostically without
 * authority.
 *
 * Providers are paged. A large PDB or a heavily templated DWARF build can carry
 * hundreds of megabytes of records, and an iPad has to be able to open it.
 */

import { deepFreeze, stableDigest } from '../../core/identity/index.js';
import { createAnalysisStatus } from '../status.js';

export const DEBUG_PROVIDER_CONTRACT_VERSION = '1.0.0';
export const DEBUG_PROVIDER_SCHEMA_VERSION = 1;

/**
 * Identity verdicts. Only `matched-authoritative` and the covered parts of
 * `matched-partial` may produce hard constraints (§11.2).
 */
export const DEBUG_IDENTITY_VERDICTS = Object.freeze([
  'matched-authoritative',
  'matched-partial',
  'identity-unavailable',
  'identity-mismatch',
  'companion-missing',
  'unsupported',
]);

const AUTHORITATIVE_VERDICTS = new Set(['matched-authoritative', 'matched-partial']);

export const DEBUG_RECORD_KINDS = Object.freeze(['symbol', 'type', 'line', 'inline-frame', 'unwind']);

const VERDICT_SET = new Set(DEBUG_IDENTITY_VERDICTS);
const KIND_SET = new Set(DEBUG_RECORD_KINDS);

export const DEBUG_DEFAULT_PAGE_SIZE = 512;
export const DEBUG_DEFAULT_BUDGET = Object.freeze({
  maxBytesScanned: 64 * 1024 * 1024,
  maxDecompressedBytes: 64 * 1024 * 1024,
  maxRecords: 200000,
  maxDepth: 64,
  // PDB type names are materialized after parsing, so byte/record/depth
  // limits alone cannot bound a shared type DAG's expansion cost.
  maxTypeWork: 4096,
  maxTypeOutputChars: 64 * 1024,
});

/**
 * Canonicalizes a caller-supplied budget against the defaults. A partial or
 * malformed budget object must merge over the defaults field-by-field, never
 * disable a cap (comparisons against undefined are always false) nor zero out
 * coverage (#5604) — the DWARF and PDB backends must agree on this contract.
 */
export function resolveDebugBudget(budget) {
  const source = budget && typeof budget === 'object' ? budget : {};
  const bounded = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
  const typeWork = bounded(source.maxTypeWork)
    ?? bounded(source.maxTypeExpansions)
    ?? DEBUG_DEFAULT_BUDGET.maxTypeWork;
  const typeOutputChars = bounded(source.maxTypeOutputChars)
    ?? bounded(source.maxTypeNameChars)
    ?? DEBUG_DEFAULT_BUDGET.maxTypeOutputChars;
  return Object.freeze({
    maxBytesScanned: bounded(source.maxBytesScanned) ?? DEBUG_DEFAULT_BUDGET.maxBytesScanned,
    maxDecompressedBytes: Math.min(
      bounded(source.maxDecompressedBytes) ?? DEBUG_DEFAULT_BUDGET.maxDecompressedBytes,
      DEBUG_DEFAULT_BUDGET.maxDecompressedBytes,
      bounded(source.maxBytesScanned) ?? DEBUG_DEFAULT_BUDGET.maxBytesScanned,
    ),
    maxRecords: bounded(source.maxRecords) ?? DEBUG_DEFAULT_BUDGET.maxRecords,
    maxDepth: bounded(source.maxDepth) ?? DEBUG_DEFAULT_BUDGET.maxDepth,
    maxTypeWork: typeWork,
    maxTypeOutputChars: typeOutputChars,
  });
}

function fail(code) { throw new TypeError(code); }

function nonEmpty(value, code) {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (!text) fail(code);
  return text;
}

function strictNonEmptyString(value, code) {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (!text) fail(code);
  return text;
}

function optionalSizeBytes(value) {
  if (value == null) return null;
  // Extents are parser output, not a coercion boundary. Accept only a
  // primitive number so numeric strings cannot silently become canonical
  // debug evidence (#4371).
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail('debug-record-invalid-size');
  }
  return value;
}

/**
 * Provider cursors are opaque protocol values, but the built-in DWARF/PDB
 * providers currently encode them as canonical non-negative decimal strings.
 * Validate that contract before a backend can apply Number()/slice coercion.
 */
function assertDebugPageCursor(cursor) {
  if (cursor == null) return;
  if (typeof cursor !== 'string' || !/^(0|[1-9]\d*)$/.test(cursor)) fail('debug-page-cursor-invalid');
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset)) fail('debug-page-cursor-invalid');
}

const COVERAGE_LIST_KEYS = Object.freeze([
  'entityIds',
  'recordKinds',
  'addresses',
  'buildIdentities',
  'modules',
]);

function canonicalCoverageForDigest(coverage) {
  if (coverage == null || typeof coverage !== 'object' || Array.isArray(coverage)) return coverage;
  const canonical = { ...coverage };
  for (const key of COVERAGE_LIST_KEYS) {
    const values = coverageList(coverage[key]);
    if (values) canonical[key] = [...values].sort();
  }
  if (typeof coverage.module === 'string' && coverage.module.trim()) {
    canonical.module = coverage.module.trim();
  }
  return canonical;
}

/**
 * The identity verdict for one debug source.
 *
 * Both the expected and the observed identity are recorded even when they
 * match, because a later provider or build change has to be able to tell that
 * the previously matched pair no longer applies.
 */
export function createDebugIdentity(input = {}) {
  const verdict = nonEmpty(input.verdict, 'debug-identity-verdict-required');
  if (!VERDICT_SET.has(verdict)) fail('debug-identity-invalid-verdict');
  const identity = {
    verdict,
    providerId: nonEmpty(input.providerId, 'debug-identity-provider-required'),
    providerVersion: nonEmpty(input.providerVersion, 'debug-identity-provider-version-required'),
    expected: input.expected == null ? null : strictNonEmptyString(input.expected, 'debug-identity-invalid-expected'),
    observed: input.observed == null ? null : strictNonEmptyString(input.observed, 'debug-identity-invalid-observed'),
    method: nonEmpty(input.method ?? 'unavailable', 'debug-identity-method-required'),
    detail: input.detail == null ? null : String(input.detail),
    coverage: input.coverage == null ? null : Object.freeze({ ...input.coverage }),
  };
  // A match must actually have compared something. Filename or path equality is
  // explicitly not authority (§11.2), so a verdict of matched-* with no
  // observed identity is rejected rather than trusted.
  if (AUTHORITATIVE_VERDICTS.has(verdict) && (identity.observed == null || identity.expected == null)) {
    fail('debug-identity-match-requires-compared-identities');
  }
  if (verdict === 'matched-authoritative' && identity.expected !== identity.observed) {
    fail('debug-identity-authoritative-requires-equal-identities');
  }
  if (identity.method.trim().toLowerCase() === 'filename') fail('debug-identity-filename-is-not-authority');
  identity.digest = stableDigest({
    verdict: identity.verdict,
    providerId: identity.providerId,
    providerVersion: identity.providerVersion,
    observed: identity.observed,
    expected: identity.expected,
    // The digest must cover every field that changes record authority
    // (#5732): for matched-partial, `coverage` decides which records carry hard
    // facts, so two identities with different coverage must never collide.
    method: identity.method,
    coverage: canonicalCoverageForDigest(identity.coverage),
  });
  return deepFreeze(identity);
}

/**
 * Set-canonical view of a matched-partial coverage domain (#5849).
 *
 * Selector lists are membership constraints, so their element order must not
 * influence the canonical digest. Known selectors are sorted; unknown keys are
 * kept (sorted) so a coverage object that adds an unrecognized selector still
 * changes the digest rather than silently collapsing into a known one.
 */


/** True when this identity may create authoritative (hard) facts. */
export function isAuthoritative(identity) {
  return !!identity && AUTHORITATIVE_VERDICTS.has(identity.verdict);
}

function coverageList(value) {
  if (value == null) return null;
  if (!Array.isArray(value)) return null;
  if (value.some((item) => typeof item !== 'string' || !item.trim())) return null;
  return new Set(value.map((item) => item.trim()));
}

function debugRecordMatchesIdentitySource(identity, record) {
  if (!identity || !record) return false;
  if (record.providerId !== identity.providerId || record.providerVersion !== identity.providerVersion) return false;
  if (record.buildIdentity != null && record.buildIdentity !== identity.observed) return false;
  return true;
}

export function isCanonicalDebugRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (!Array.isArray(record.evidenceIds)) return false;

  try {
    // Reuse the constructor as the validation oracle so the authoritative path
    // cannot drift into a weaker copy of the record contract. Then require the
    // normalization-sensitive fields to already be in constructor output form;
    // raw records that merely *can* be coerced are not canonical authority.
    const canonical = createDebugRecord(record);
    if (canonical.kind !== record.kind) return false;
    if (canonical.entityId !== record.entityId) return false;
    if (canonical.name !== (record.name ?? null)) return false;
    if (canonical.address !== (record.address ?? null)) return false;
    if (canonical.sizeBytes !== (record.sizeBytes ?? null)) return false;
    if (canonical.descriptor !== record.descriptor) return false;
    if (canonical.providerId !== record.providerId) return false;
    if (canonical.providerVersion !== record.providerVersion) return false;
    if (canonical.buildIdentity !== (record.buildIdentity ?? null)) return false;
    if (canonical.evidenceIds.length !== record.evidenceIds.length) return false;
    return canonical.evidenceIds.every((value, index) => value === record.evidenceIds[index]);
  } catch {
    return false;
  }
}

/**
 * True only when one record is explicitly covered by a partial identity.
 *
 * Coverage is deliberately conjunctive and fail-closed: every supplied
 * selector must be understood and match the record, and a partial match with
 * no usable selector never becomes hard authority. This prevents a source-level
 * `matched-partial` boolean from laundering uncovered records into exact facts.
 */
export function isDebugRecordAuthoritative(result, record) {
  const identity = result?.identity;
  if (!identity || !record || !debugRecordMatchesIdentitySource(identity, record)) return false;
  // Omission is also mismatch: when the identity observes a build, the
  // record must carry that same build identity to claim authority.
  if (identity.observed != null && record.buildIdentity !== identity.observed) return false;
  if (!isCanonicalDebugRecord(record)) return false;
  // A source-level identity match says the build is right; it does not say
  // every record was fully interpreted. A parser that marked its own record
  // `complete:false` has explicitly withheld hard/exact authority from it
  // (#5980). Absence of the field stays neutral for minimal descriptors.
  if (record.descriptor?.complete === false) return false;
  if (identity.verdict === 'matched-authoritative') return true;
  if (identity.verdict !== 'matched-partial') return false;

  const coverage = identity.coverage;
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return false;
  const known = new Set(['entityIds', 'recordKinds', 'addresses', 'buildIdentities', 'modules', 'module']);
  const keys = Object.keys(coverage);
  if (keys.length === 0 || keys.some((key) => !known.has(key))) return false;

  let constrained = false;
  const entityIds = coverageList(coverage.entityIds);
  if (entityIds) {
    constrained = true;
    if (typeof record.entityId !== 'string' || !entityIds.has(record.entityId)) return false;
  } else if (coverage.entityIds != null) return false;

  const recordKinds = coverageList(coverage.recordKinds);
  if (recordKinds) {
    constrained = true;
    if (typeof record.kind !== 'string' || !recordKinds.has(record.kind)) return false;
  } else if (coverage.recordKinds != null) return false;

  const addresses = coverageList(coverage.addresses);
  if (addresses) {
    constrained = true;
    if (typeof record.address !== 'string' || !addresses.has(record.address)) return false;
  } else if (coverage.addresses != null) return false;

  const buildIdentities = coverageList(coverage.buildIdentities);
  if (buildIdentities) {
    constrained = true;
    if (typeof record.buildIdentity !== 'string' || !buildIdentities.has(record.buildIdentity)) return false;
  } else if (coverage.buildIdentities != null) return false;

  const modules = coverageList(coverage.modules);
  if (modules) {
    constrained = true;
    const moduleId = record.descriptor?.module ?? record.descriptor?.moduleId ?? null;
    if (typeof moduleId !== 'string' || !modules.has(moduleId)) return false;
  } else if (coverage.modules != null) return false;

  if (coverage.module != null) {
    constrained = true;
    const moduleId = record.descriptor?.module ?? record.descriptor?.moduleId ?? null;
    if (typeof coverage.module !== 'string' || !coverage.module.trim()) return false;
    if (typeof moduleId !== 'string' || moduleId !== coverage.module.trim()) return false;
  }

  // Same record-completeness gate for the matched-partial path (#5980).
  return constrained && record.descriptor?.complete !== false;
}

/** One record from a provider, always carrying its debug-source provenance. */
export function createDebugRecord(input = {}) {
  const kind = nonEmpty(input.kind, 'debug-record-kind-required');
  if (!KIND_SET.has(kind)) fail('debug-record-invalid-kind');
  return deepFreeze({
    kind,
    entityId: strictNonEmptyString(input.entityId, 'debug-record-entity-required'),
    name: input.name == null ? null : String(input.name),
    address: input.address == null ? null : strictNonEmptyString(input.address, 'debug-record-invalid-address'),
    sizeBytes: optionalSizeBytes(input.sizeBytes),
    descriptor: input.descriptor ?? null,
    // Provenance is not optional. A debug-derived fact that cannot say which
    // provider and which matched build produced it cannot be invalidated
    // correctly when either changes.
    providerId: nonEmpty(input.providerId, 'debug-record-provider-required'),
    providerVersion: nonEmpty(input.providerVersion, 'debug-record-provider-version-required'),
    buildIdentity: input.buildIdentity == null ? null : strictNonEmptyString(input.buildIdentity, 'debug-record-invalid-build-identity'),
    evidenceIds: [...new Set((input.evidenceIds ?? []).map((value) => strictNonEmptyString(value, 'debug-record-invalid-evidence-id')))].sort(),
  });
}

/** One page of records plus the cursor for the next page. */
export function createDebugPage(input = {}) {
  return deepFreeze({
    records: deepFreeze([...(input.records ?? [])]),
    nextCursor: input.nextCursor == null ? null : String(input.nextCursor),
    truncated: input.truncated === true,
  });
}

/**
 * The provider result.
 *
 * `identity` gates everything: `symbols`, `types` and friends may be populated
 * regardless, but `authoritative` is what decides whether those records may
 * become hard constraints.
 */
export function createDebugProviderResult(input = {}) {
  const identity = createDebugIdentity(input.identity ?? {});
  const status = createAnalysisStatus(input.status ?? {});
  return deepFreeze({
    schemaVersion: DEBUG_PROVIDER_SCHEMA_VERSION,
    contractVersion: DEBUG_PROVIDER_CONTRACT_VERSION,
    providerId: identity.providerId,
    providerVersion: identity.providerVersion,
    ecosystem: nonEmpty(input.ecosystem, 'debug-result-ecosystem-required'),
    identity,
    authoritative: isAuthoritative(identity),
    sections: deepFreeze([...(input.sections ?? [])].map(String).sort()),
    counts: deepFreeze({ ...(input.counts ?? {}) }),
    diagnostics: deepFreeze([...(input.diagnostics ?? [])].map(String)),
    status,
  });
}

/**
 * The abstract provider.
 *
 * Subclasses implement `#probe` and the paged readers. The base class owns the
 * identity gate so no backend can accidentally skip it: `authoritativeTypes`
 * and `authoritativeSymbols` are the only accessors the application layer uses,
 * and they return nothing at all when the identity did not match.
 */
export class DebugInfoProvider {
  constructor({ id, version, ecosystem }) {
    this.id = nonEmpty(id, 'debug-provider-id-required');
    this.version = nonEmpty(version, 'debug-provider-version-required');
    this.ecosystem = nonEmpty(ecosystem, 'debug-provider-ecosystem-required');

    // The built-in readers share the same cursor protocol. Own the validation
    // at this common public boundary so DWARF and PDB cannot drift apart again.
    for (const readerName of ['symbols', 'types']) {
      const reader = this[readerName];
      if (typeof reader !== 'function') continue;
      Object.defineProperty(this, readerName, {
        configurable: true,
        writable: true,
        value: function (...args) {
          assertDebugPageCursor(args[1]?.cursor ?? null);
          return Reflect.apply(reader, this, args);
        },
      });
    }
  }

  /** Must return a `createDebugProviderResult`. */
  probe() { fail('debug-provider-probe-not-implemented'); }

  symbols() { return createDebugPage({}); }
  types() { return createDebugPage({}); }
  lines() { return createDebugPage({}); }
  inlineFrames() { return createDebugPage({}); }

  /**
   * Records that may become authoritative facts.
   *
   * Non-matching identity yields an empty page — not the records with a lower
   * confidence attached. Surfacing them as "probably right" is precisely how a
   * wrong PDB ends up in someone's decompilation.
   */
  authoritativeRecords(result, reader, scope, options = {}) {
    if (!result.authoritative) return createDebugPage({ records: [], truncated: false });
    const page = reader.call(this, scope, options);
    return createDebugPage({
      records: (page.records ?? []).filter((record) => isDebugRecordAuthoritative(result, record)),
      nextCursor: page.nextCursor,
      truncated: page.truncated,
    });
  }
}

/**
 * Applies debug records to the canonical TypeConstraintGraph.
 *
 * This is the *only* sanctioned path from a debug backend into type recovery.
 * Neither DWARF nor PDB may construct a type result of its own; both hand
 * constraints to the graph and let it decide (§11.1 step 6).
 */
export function applyDebugTypesToGraph(graph, result, page) {
  if (!graph) fail('debug-apply-graph-required');
  const applied = { hard: 0, soft: 0, skipped: 0 };
  for (const record of page.records ?? []) {
    if (record.kind !== 'type') { applied.skipped += 1; continue; }
    const claims = [
      {
        layer: record.descriptor?.layer ?? 'nominal',
        entityId: record.entityId,
        descriptor: record.descriptor?.claim ?? record.descriptor,
      },
    ];
    if (record.descriptor?.machine != null && typeof record.descriptor.machine === 'object') {
      claims.push({
        layer: 'machine',
        entityId: record.entityId,
        descriptor: record.descriptor.machine,
      });
    }

    if (isDebugRecordAuthoritative(result, record)) {
      for (const claim of claims) {
        graph.addHardConstraint({
          kind: 'debug-type',
          origin: 'debug-matched',
          claim,
          evidenceIds: record.evidenceIds,
          providerVersion: record.providerVersion,
          buildIdentity: record.buildIdentity,
        });
        applied.hard += 1;
      }
      continue;
    }
    // Unmatched or uncovered debug data is still information — it just has no
    // authority. It enters as soft evidence so it can never overrule a hard
    // constraint or reach certainty on its own.
    for (const claim of claims) {
      graph.addSoftEvidence({
        kind: 'signature-candidate',
        origin: 'debug-unmatched',
        weight: 0.3,
        claim,
        evidenceIds: record.evidenceIds,
      });
      applied.soft += 1;
    }
  }
  return applied;
}

/**
 * Turns debug symbol records into function-discovery evidence.
 *
 * Same rule: an unmatched provider contributes weak, clearly-labelled evidence
 * rather than authoritative starts.
 */
export function debugFunctionEvidence(result, page) {
  return (page.records ?? [])
    .filter((record) => record.kind === 'symbol' && record.address != null && record.descriptor?.isFunction === true)
    .map((record) => ({
      kind: 'debug-symbol',
      address: record.address,
      sizeBytes: record.sizeBytes ?? null,
      name: record.name,
      confidence: isDebugRecordAuthoritative(result, record) ? 'exact' : 'heuristic',
      providerId: record.providerId,
      providerVersion: record.providerVersion,
      buildIdentity: record.buildIdentity,
      evidenceIds: record.evidenceIds,
    }));
}
