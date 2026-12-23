import { deepFreeze, stableDigest, stableDigestBytes } from '../core/identity/index.js';
import { isValidatedStage2CapabilityProof } from '../platform/stage2-profile-evidence.js';
import {
  discoveryArtifactForRebuild,
  isFactoryIssuedDiscoveryRebuildBinding,
  verifyDiscoveryReparse,
} from '../analysis/discovery/artifact.js';
import { RangeReader } from '../bytesource/range-reader.js';
import { recordFallback } from '../core/wasm-telemetry.js';

export const DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES = 128 * 1024 * 1024;
export const REBUILD_TRANSACTION_SCHEMA = 'hex-rebuild-transaction-v2';
export const REBUILD_VALIDATION_SCHEMA = 'hex-rebuild-validation-v2';
export const INDEPENDENT_ORACLE_RESULT_SCHEMA = 'hex-rebuild-independent-oracle-result-v1';
const ATOMIC_PUBLICATION_PROTOCOLS = new Set(['temp-then-atomic-rename', 'transactional-store']);
const REBUILD_FORMATS = new Set(['macho', 'elf', 'pe']);
const FORMAT_PROFILES = Object.freeze({
  macho: Object.freeze(['macho:64']),
  elf: Object.freeze(['elf:64']),
  pe: Object.freeze(['pe:pe32', 'pe:pe32+']),
});
export const F6_REBUILD_UNITS = Object.freeze([
  'transaction-identity', 'layout-and-structure', 'relocations-and-bindings', 'branch-ranges',
  'unwind-and-debug', 'imports-and-exports', 'signature-consequence', 'loader-reparse',
  'independent-differential-oracle', 'atomic-publication', 'real-fixture', 'negative-validator-corpus',
]);
export const F6_REBUILD_PROFILES = Object.freeze(['macho:64', 'elf:64', 'pe:pe32', 'pe:pe32+']);
const F6_NATIVE_INVARIANT_UNITS = Object.freeze([
  'layout-and-structure', 'relocations-and-bindings', 'branch-ranges',
  'unwind-and-debug', 'imports-and-exports', 'signature-consequence',
]);
const F6_PRESERVATION_ORACLE_IDENTITY = 'external:llvm-readobj';
const F6_PRESERVATION_ORACLE_VERSION = 'LLVM version 18.1.';
const TRUSTED_INDEPENDENT_ORACLE_PROVIDERS = new WeakSet();

// The preservation denominator accepts only the repository's registered
// independent-provider adapter. A caller-supplied function cannot mint a
// preservation result by copying the result schema or report fields.
export function registerCanonicalIndependentOracleProvider(provider) {
  if (typeof provider !== 'function') throw new TypeError('independent-oracle-provider-required');
  TRUSTED_INDEPENDENT_ORACLE_PROVIDERS.add(provider);
  return provider;
}

function isCanonicalIndependentOracleProvider(provider) {
  return typeof provider === 'function' && TRUSTED_INDEPENDENT_ORACLE_PROVIDERS.has(provider);
}

const TRUSTED_ATOMIC_PUBLICATION_PROVIDERS = new WeakSet();
const TRUSTED_ATOMIC_PUBLICATION_RECEIPTS = new WeakSet();
const DISCOVERY_VALIDATOR = 'discovery-preservation';
const ISSUED_DISCOVERY_TRANSACTIONS = new WeakMap();

// Atomic publication is a proof boundary, so the promoter that reaches it must
// be host-owned: only a registered trusted provider can mint a publication
// receipt, and a receipt-shaped object copied by a caller carries no authority.
export function registerCanonicalAtomicPublicationProvider(provider) {
  if (typeof provider !== 'function') throw new TypeError('atomic-publication-provider-required');
  TRUSTED_ATOMIC_PUBLICATION_PROVIDERS.add(provider);
  return provider;
}

function isCanonicalAtomicPublicationProvider(provider) {
  return typeof provider === 'function' && TRUSTED_ATOMIC_PUBLICATION_PROVIDERS.has(provider);
}

export function isValidatedAtomicPublicationReceipt(value) {
  return !!value && value.status === 'published' && TRUSTED_ATOMIC_PUBLICATION_RECEIPTS.has(value);
}
export const F6_UNIMPLEMENTED_OPERATION_UNITS = Object.freeze([]);
// These are evaluator-level bounded capabilities, not replacements for the
// locked profile-wide F6 units above.  A capability can close only when its
// exact production operation, loader reparse, and independent oracle evidence
// are present; the parent unit remains blocking until the complete matrix is
// implemented.
export const F6_BOUNDED_OPERATION_CELLS = Object.freeze([
  'elf:64:layout-and-structure:terminal-sht-nobits-append',
  'pe:pe32:layout-and-structure:text-virtual-size-within-alignment',
  'pe:pe32+:layout-and-structure:text-virtual-size-within-alignment',
  'macho:64:layout-and-structure:text-section-size-within-file-gap',
]);
const BYTE_HASH_RE = /^bytes:[0-9a-f]{32}$/;
const VALID_REBUILD_PROFILE_SUPPORT = new WeakSet();
const CANONICAL_REBUILD_V2_VALIDATIONS = new WeakSet();

// Identity-bearing fields must be primitive strings. String(value) makes
// ['elf'], {toString(){return 'elf'}} and 'elf' indistinguishable, so a
// structured input would be minted into the canonical transactionId of a
// publishable rebuild proposal (#3969).
function required(value, code) {
  if (typeof value !== 'string') throw new TypeError(code);
  const text = value.trim();
  if (!text) throw new TypeError(code);
  return text;
}

function toBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (Array.isArray(value)) {
    for (const byte of value) {
      if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 0xff) throw new TypeError('rebuild-v2-byte-invalid');
    }
    return Uint8Array.from(value);
  }
  throw new TypeError('rebuild-v2-bytes-required');
}

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clone);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
}

function hashBytes(value) {
  return `bytes:${stableDigestBytes(toBytes(value))}`;
}

function sorted(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(String).filter(Boolean))].sort();
}

function canonicalHash(value, code = 'rebuild-v2-source-hash-invalid') {
  const text = required(value, code).toLowerCase();
  if (!BYTE_HASH_RE.test(text)) throw new TypeError(code);
  return text;
}

function optionalRecord(value, code) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(code);
  return clone(value);
}

function canonicalTransactionId(transaction) {
  const payload = clone(transaction);
  payload.transactionId = null;
  return `rebuild-transaction:${stableDigest(payload)}`;
}

function canonicalOutputIdentity(transactionId, outputHash) {
  return `rebuild-output:${transactionId}:${outputHash}`;
}

function validationIdentityValid(validation) {
  try {
    if (!validation || typeof validation !== 'object' || typeof validation.validationId !== 'string') return false;
    if (!CANONICAL_REBUILD_V2_VALIDATIONS.has(validation) || !Object.isFrozen(validation)) return false;
    const payload = clone(validation);
    delete payload.validationId;
    return validation.validationId === `rebuild-validation:${stableDigest(payload)}`;
  } catch {
    return false;
  }
}

function safeIndex(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function byteArrayValid(value) {
  return Array.isArray(value) && value.every((byte) => typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 0xff);
}

function operationShapeValid(operations) {
  if (!Array.isArray(operations) || operations.length === 0) return false;
  const ids = new Set();
  let previousEnd = 0n;
  let sizeDelta = 0;
  try {
    for (const operation of operations) {
      if (!operation || typeof operation !== 'object' || Array.isArray(operation)) return false;
      if (typeof operation.id !== 'string' || operation.id.trim() === '' || ids.has(operation.id)) return false;
      ids.add(operation.id);
      const offset = explicitBigInt(operation.offset, 'rebuild-v2-offset-invalid');
      if (offset < 0n || !byteArrayValid(operation.before) || !byteArrayValid(operation.after) || (operation.before.length === 0 && operation.after.length === 0)) return false;
      if (offset < previousEnd) return false;
      previousEnd = offset + BigInt(operation.before.length);
      sizeDelta += operation.after.length - operation.before.length;
      if (!Number.isSafeInteger(sizeDelta)) return false;
      if (!operation.provenance || typeof operation.provenance !== 'object' || Array.isArray(operation.provenance)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function validatorIdentityValues(result, image, fields, imageField) {
  // Presence is distinct from a nullish value. Validate every supplied alias
  // before choosing the first one, so a fallback cannot hide malformed proof.
  const values = fields.filter((field) => field in result).map((field) => result[field]);
  if (image != null && imageField in Object(image)) values.push(image[imageField]);
  return values;
}

function formatIdentityMismatch(result, transaction, expectedOutputHash) {
  if (!result || typeof result !== 'object') return null;
  const image = result.image;
  const formats = validatorIdentityValues(result, image, ['format'], 'format');
  if (formats.some((value) => typeof value !== 'string')) return 'validator-format-invalid';
  if (formats.some((value) => value.toLowerCase() !== transaction.format)) return 'validator-format-mismatch';
  const architectures = validatorIdentityValues(result, image, ['architecture', 'arch'], 'arch');
  if (architectures.some((value) => typeof value !== 'string')) return 'validator-architecture-invalid';
  if (architectures.some((value) => value.toLowerCase() !== transaction.architecture)) return 'validator-architecture-mismatch';
  const loaderVersions = validatorIdentityValues(result, image, ['loaderVersion', 'parserVersion'], 'loaderVersion');
  if (loaderVersions.some((value) => typeof value !== 'string')) return 'validator-loader-identity-invalid';
  if (loaderVersions.some((value) => value !== transaction.loaderVersion)) return 'validator-loader-identity-mismatch';
  const sourceHashes = validatorIdentityValues(result, image, ['sourceHash', 'inputHash'], 'sourceHash');
  if (sourceHashes.some((value) => typeof value !== 'string')) return 'validator-source-identity-invalid';
  if (sourceHashes.some((value) => value.toLowerCase() !== transaction.sourceHash)) return 'validator-source-identity-mismatch';
  const outputHashes = validatorIdentityValues(result, image, ['outputHash', 'bytesHash'], 'outputHash');
  if (outputHashes.some((value) => typeof value !== 'string')) return 'validator-output-identity-invalid';
  if (outputHashes.some((value) => value.toLowerCase() !== expectedOutputHash)) return 'validator-output-identity-mismatch';
  return null;
}

function relocationResultFailure(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.bindingIntegrity === false || result.bindingsMatch === false || result.relocationBindingsMatch === false) return 'relocation-binding-mismatch';
  for (const key of ['unboundBindings', 'unresolvedBindings', 'mismatchedBindings', 'bindingMismatches', 'unresolvedRelocations']) {
    const value = result[key];
    if ((typeof value === 'number' && Number.isSafeInteger(value) && value > 0) || (Array.isArray(value) && value.length > 0)) return 'relocation-binding-mismatch';
  }
  return null;
}

function loaderReparseResultFailure(result, context) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'validator-loader-result-invalid';
  const image = result.image;
  const checks = [
    [validatorIdentityValues(result, image, ['format'], 'format'), 'validator-format-identity-required', 'validator-format-invalid', 'validator-format-mismatch', context.transaction.format, (value) => value.toLowerCase()],
    [validatorIdentityValues(result, image, ['architecture', 'arch'], 'arch'), 'validator-architecture-identity-required', 'validator-architecture-invalid', 'validator-architecture-mismatch', context.transaction.architecture, (value) => value.toLowerCase()],
    [validatorIdentityValues(result, image, ['loaderVersion', 'parserVersion'], 'loaderVersion'), 'validator-loader-identity-required', 'validator-loader-identity-invalid', 'validator-loader-identity-mismatch', context.transaction.loaderVersion, (value) => value],
    [validatorIdentityValues(result, image, ['outputHash', 'bytesHash'], 'outputHash'), 'validator-output-identity-required', 'validator-output-identity-invalid', 'validator-output-identity-mismatch', context.expectedOutputHash, (value) => value.toLowerCase()],
  ];
  for (const [values, missingReason, invalidReason, mismatchReason, expected, normalize] of checks) {
    if (!values.length) return missingReason;
    if (values.some((value) => typeof value !== 'string' || !value.trim())) return invalidReason;
    if (values.some((value) => normalize(value) !== normalize(String(expected)))) return mismatchReason;
  }
  const sourceHashes = validatorIdentityValues(result, image, ['sourceHash', 'inputHash'], 'sourceHash');
  if (sourceHashes.some((value) => typeof value !== 'string' || !value.trim())) return 'validator-source-identity-invalid';
  if (sourceHashes.some((value) => value.toLowerCase() !== context.transaction.sourceHash)) return 'validator-source-identity-mismatch';
  return null;
}

function independentOracleResultFailure(result, context) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'independent-oracle-result-invalid';
  if (result.schemaVersion !== INDEPENDENT_ORACLE_RESULT_SCHEMA) return 'independent-oracle-contract-invalid';
  if (result.ok !== true || !['passed', 'valid'].includes(String(result.status || '').toLowerCase())) return 'independent-oracle-contract-invalid';
  for (const [field, reason] of [
    ['oracleIdentity', 'independent-oracle-identity-required'],
    ['oracleVersion', 'independent-oracle-version-required'],
    ['oracleSource', 'independent-oracle-source-required'],
    ['sourceDigest', 'independent-oracle-source-digest-required'],
    ['outputDigest', 'independent-oracle-output-digest-required'],
  ]) {
    if (typeof result[field] !== 'string' || result[field].trim() === '') return reason;
  }
  const loaderIdentity = String(context.transaction.loaderVersion || '').trim();
  if (result.oracleIdentity === loaderIdentity || result.oracleVersion === loaderIdentity || result.oracleSource === loaderIdentity) {
    return 'independent-oracle-identity-not-distinct';
  }
  const format = result.format ?? result.image?.format;
  if (typeof format !== 'string' || !format.trim()) return 'independent-oracle-format-required';
  if (format.toLowerCase() !== context.transaction.format) return 'independent-oracle-format-mismatch';
  const architecture = result.architecture ?? result.arch ?? result.image?.arch;
  if (typeof architecture !== 'string' || !architecture.trim()) return 'independent-oracle-architecture-required';
  if (architecture.toLowerCase() !== context.transaction.architecture) return 'independent-oracle-architecture-mismatch';
  if (result.sourceDigest !== context.transaction.sourceHash) return 'independent-oracle-source-digest-mismatch';
  if (result.outputDigest !== context.expectedOutputHash) return 'independent-oracle-output-digest-mismatch';
  const preservationKind = context.transaction.expectedOriginalState?.formatSafe?.kind;
  if (['elf-comment', 'pe-timestamp', 'macho-min-version'].includes(preservationKind) && result.preservationEvidence?.complete === true) {
    if (result.oracleIdentity !== F6_PRESERVATION_ORACLE_IDENTITY
      || typeof result.oracleVersion !== 'string' || !result.oracleVersion.includes(F6_PRESERVATION_ORACLE_VERSION)
      || typeof result.oracleSource !== 'string' || !/(?:^|[/\\])llvm-readobj(?:-\d+)?@sha256:[0-9a-f]{64}(?:\s|$)/.test(result.oracleSource)
      || typeof result.oracleOutputDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(result.oracleOutputDigest)) {
      return 'independent-oracle-preservation-provider-identity-invalid';
    }
  }
  return null;
}

function rebuildIdentityMatches(left, right) {
  return left?.binaryId === right?.binaryId
    && left?.format === right?.format
    && left?.architecture === right?.architecture
    && left?.loaderVersion === right?.loaderVersion
    && left?.sourceHash === right?.sourceHash;
}

function f6ProfileId(transaction) {
  if (transaction?.format === 'macho') return transaction.architecture === 'x86_64' || transaction.architecture === 'arm64' ? 'macho:64' : null;
  if (transaction?.format === 'elf') return transaction.architecture === 'x86_64' ? 'elf:64' : null;
  if (transaction?.format === 'pe') return transaction.architecture === 'x86' ? 'pe:pe32' : transaction.architecture === 'x86_64' ? 'pe:pe32+' : null;
  return null;
}

function f6Cell(profileId, unit, status, reason = null, evidence = null) {
  return Object.freeze({ id: `${profileId}:${unit}`, unit, status, reason, evidence });
}

function f6BoundedOperationCell(id, parentUnit, operation, status, reason = null, evidence = null) {
  return Object.freeze({ id, parentUnit, operation, status, reason, evidence });
}

export function f6KnownImplementationGaps() {
  return Object.freeze(F6_REBUILD_PROFILES.flatMap((profileId) => F6_UNIMPLEMENTED_OPERATION_UNITS.map((unit) => `${profileId}:${unit}`)));
}

function preservationEvidenceValid(transaction, validation) {
  const expected = transaction?.expectedOriginalState?.formatSafe;
  const expectedImpactSection = expected?.kind === 'elf-comment'
    ? expected.section
    : expected?.kind === 'pe-timestamp'
      ? expected.field
      : expected?.kind === 'macho-min-version'
        ? expected.command
        : null;
  // Bind every format-safe target's impact section (including Mach-O's
  // command target) so a caller cannot rebind transaction/validation identities
  // while changing the claimed affected section and still inherit a proof.
  const impactSections = transaction?.impact?.sections;
  const impactSectionMatches = expectedImpactSection == null
    ? Array.isArray(impactSections) && impactSections.length === 1 && impactSections[0] == null
    : Array.isArray(impactSections) && impactSections.length === 1 && impactSections[0] === expectedImpactSection;
  if (!['elf-comment','pe-timestamp','macho-min-version'].includes(expected?.kind)
    || expected.signaturePolicy !== 'unsigned-input-required'
    || !impactSectionMatches
    || transaction?.sizeDelta !== 0
    || transaction?.impact?.layoutMoving !== false
    || transaction?.impact?.relocations !== false
    || transaction?.impact?.branchRanges !== false
    || transaction?.impact?.unwind !== false
    || transaction?.impact?.importsExports !== false
    || transaction?.impact?.signature !== false
    || transaction?.impact?.relocationBindings?.length !== 0) return false;
  const formatResult = validation?.validators?.find((item) => item.validator === 'format-invariants');
  const oracleResult = validation?.validators?.find((item) => item.validator === 'independent-differential');
  const local = formatResult?.detail?.preservationEvidence;
  const independent = oracleResult?.detail?.preservationEvidence;
  const oracleDetail = oracleResult?.detail;
  const exactUnits = (value) => JSON.stringify(value || []) === JSON.stringify(F6_NATIVE_INVARIANT_UNITS);
  return formatResult?.status === 'passed'
    && oracleResult?.status === 'passed'
    && oracleDetail?.oracleIdentity === F6_PRESERVATION_ORACLE_IDENTITY
    && typeof oracleDetail?.oracleVersion === 'string'
    && oracleDetail.oracleVersion.includes(F6_PRESERVATION_ORACLE_VERSION)
    && typeof oracleDetail?.oracleSource === 'string'
    && /(?:^|[/\\])llvm-readobj(?:-\d+)?@sha256:[0-9a-f]{64}(?:\s|$)/.test(oracleDetail.oracleSource)
    && /^sha256:[0-9a-f]{64}$/.test(String(oracleDetail?.oracleOutputDigest || ''))
    && local?.complete === true
    && local?.signaturePolicy === 'unsigned-input-required'
    && local?.unchangedBytesExceptTarget === true
    && local?.unchangedStructure === true
    && exactUnits(local?.units)
    && independent?.complete === true
    && independent?.signaturePolicy === 'unsigned-input-required'
    && /^sha256:[0-9a-f]{64}$/.test(String(oracleResult?.detail?.oracleExecutableDigest || ''))
    && String(oracleResult?.detail?.oracleSource || '').includes(`@${oracleResult.detail.oracleExecutableDigest} `)
    && independent?.sourceReportDigest === independent?.outputReportDigest
    && /^sha256:[0-9a-f]{64}$/.test(String(independent?.sourceReportDigest || ''))
    && exactUnits(independent?.units);
}

function elfLayoutEvidenceValid(transaction, validation) {
  const expected = transaction?.expectedOriginalState?.formatSafe;
  if (transaction?.format !== 'elf' || transaction?.architecture !== 'x86_64'
    || expected?.schema !== 'hex-format-safe-rebuild/v1' || expected?.kind !== 'elf-add-nobits-section'
    || transaction?.impact?.layoutMoving !== true || transaction?.sizeDelta !== 64) return false;
  const formatResult = validation?.validators?.find((item) => item.validator === 'format-invariants');
  const layoutResult = validation?.validators?.find((item) => item.validator === 'layout');
  const oracleResult = validation?.validators?.find((item) => item.validator === 'independent-differential');
  const matches = (evidence) => evidence?.sectionCount === expected.outputSectionCount
    && evidence?.section?.name === expected.section
    && evidence?.section?.type === expected.type
    && evidence?.section?.size === expected.size
    && evidence?.section?.alignment === expected.alignment;
  return formatResult?.status === 'passed' && layoutResult?.status === 'passed'
    && oracleResult?.status === 'passed'
    && matches(formatResult.detail?.layoutEvidence)
    && matches(layoutResult.detail?.layoutEvidence)
    && matches(oracleResult.detail?.layoutEvidence);
}

function peLayoutEvidenceValid(transaction, validation) {
  const expected = transaction?.expectedOriginalState?.formatSafe;
  if (transaction?.format !== 'pe' || !['x86', 'x86_64'].includes(transaction?.architecture)
    || expected?.schema !== 'hex-format-safe-rebuild/v1' || expected?.kind !== 'pe-section-virtual-size'
    || transaction?.impact?.layoutMoving !== true || transaction?.sizeDelta !== 0
    || expected?.section !== '.text' || expected?.sourceSectionCount !== expected?.outputSectionCount) return false;
  const formatResult = validation?.validators?.find((item) => item.validator === 'format-invariants');
  const layoutResult = validation?.validators?.find((item) => item.validator === 'layout');
  const oracleResult = validation?.validators?.find((item) => item.validator === 'independent-differential');
  const matches = (evidence) => evidence?.sectionCount === expected.outputSectionCount
    && evidence?.section?.index === expected.sectionIndex
    && evidence?.section?.name === expected.section
    && evidence?.section?.virtualAddress === expected.virtualAddress
    && evidence?.section?.rawSize === expected.rawSize
    && evidence?.section?.originalVirtualSize === expected.originalVirtualSize
    && evidence?.section?.virtualSize === expected.virtualSize
    && evidence?.section?.sectionAlignment === expected.sectionAlignment
    && evidence?.section?.sizeOfImage === expected.outputSizeOfImage;
  return formatResult?.status === 'passed' && layoutResult?.status === 'passed'
    && oracleResult?.status === 'passed'
    && matches(formatResult.detail?.layoutEvidence)
    && matches(layoutResult.detail?.layoutEvidence)
    && matches(oracleResult.detail?.layoutEvidence);
}

function machoLayoutEvidenceValid(transaction, validation) {
  const expected = transaction?.expectedOriginalState?.formatSafe;
  if (transaction?.format !== 'macho' || transaction?.architecture !== 'x86_64'
    || expected?.schema !== 'hex-format-safe-rebuild/v1' || expected?.kind !== 'macho-section-size'
    || transaction?.impact?.layoutMoving !== true || transaction?.sizeDelta !== 0
    || expected?.segment !== '__TEXT' || expected?.section !== '__text'
    || expected?.sourceSectionCount !== expected?.outputSectionCount) return false;
  const formatResult = validation?.validators?.find((item) => item.validator === 'format-invariants');
  const layoutResult = validation?.validators?.find((item) => item.validator === 'layout');
  const oracleResult = validation?.validators?.find((item) => item.validator === 'independent-differential');
  const matches = (evidence) => evidence?.sectionCount === expected.outputSectionCount
    && evidence?.segment?.commandIndex === expected.segmentCommandIndex
    && evidence?.segment?.name === expected.segment
    && evidence?.segment?.fileOffset === expected.segmentFileOffset
    && evidence?.segment?.fileSize === expected.segmentFileSize
    && evidence?.segment?.sectionCount === (expected.segmentSectionCount ?? expected.outputSectionCount)
    && evidence?.section?.index === expected.sectionIndex
    && evidence?.section?.segment === expected.segment
    && evidence?.section?.name === expected.section
    && evidence?.section?.offset === expected.sectionOffset
    && evidence?.section?.originalSize === expected.originalSize
    && evidence?.section?.size === expected.size
    && evidence?.section?.nextSectionOffset === expected.nextSectionOffset;
  return formatResult?.status === 'passed' && layoutResult?.status === 'passed'
    && oracleResult?.status === 'passed'
    && matches(formatResult.detail?.layoutEvidence)
    && matches(layoutResult.detail?.layoutEvidence)
    && matches(oracleResult.detail?.layoutEvidence);
}

/**
 * Evaluate F6's locked unit vocabulary against the actual v2 transaction
 * evidence.  A generic validator result or denominator identity is not an
 * implementation of a native rewrite class: layout growth, relocation,
 * branch, unwind, import/export, and signature consequences remain blocking
 * until a format-aware production adapter and focused evidence exist. The
 * evaluator reports those blockers instead of allowing profile-level proof to
 * promote them.
 *
 * @param {{
 *   transaction?: Record<string, unknown>,
 *   validation?: Record<string, unknown>,
 *   publication?: Record<string, unknown>,
 *   proof?: {
 *     atomicInterruptionTest?: boolean,
 *     exactHead?: boolean,
 *     formatSpecificValidatorTests?: boolean,
 *     negativeValidatorTest?: boolean,
 *     realFixture?: boolean,
 *     realFixtureEvidence?: boolean,
 *     staleIdentityTest?: boolean,
 *     truncationTest?: boolean,
 *     wrongIdentityTest?: boolean,
 *     [key: string]: unknown,
 *   },
 * }} [options]
 */
export function evaluateF6RebuildDenominator({ transaction, validation, publication, proof = {} } = {}) {
  const profileId = f6ProfileId(transaction);
  const prefix = profileId || `${transaction?.format || 'unknown'}:unknown`;
  const cells = {};
  const boundedOperationCells = {};
  const add = (unit, status, reason = null, evidence = null) => { cells[unit] = f6Cell(prefix, unit, status, reason, evidence); };
  if (!profileId) {
    for (const unit of F6_REBUILD_UNITS) add(unit, 'blocking', 'f6-profile-unsupported');
    return Object.freeze({ status: 'blocked', profileId: null, cells: Object.freeze(cells), boundedOperationCells: Object.freeze(boundedOperationCells), boundedOperationClosedIds: Object.freeze([]), boundedOperationBlockingIds: Object.freeze([]), closedUnitIds: Object.freeze([]), blockingUnitIds: Object.freeze(F6_REBUILD_UNITS.map((unit) => `${prefix}:${unit}`)), blockers: Object.freeze(['f6-profile-unsupported']) });
  }

  const validationPassed = transactionIdentityValid(transaction)
    && validation?.status === 'valid'
    && validation?.allRequiredExecuted === true
    && validation?.transactionId === transaction?.transactionId
    && rebuildIdentityMatches(validation, transaction)
    && validationIdentityValid(validation);
  const publicationComplete = publication?.status === 'published'
    && isValidatedAtomicPublicationReceipt(publication)
    && publication.atomic === true
    && publication.committed === true
    && publication.transactionId === transaction?.transactionId
    && publication.outputHash === validation?.outputHash
    && publication.outputIdentity === validation?.outputIdentity
    && ATOMIC_PUBLICATION_PROTOCOLS.has(publication.protocol)
    && !!publication.publicationIdentity;
  add('transaction-identity', validationPassed ? 'closed' : 'blocking', validationPassed ? null : 'f6-transaction-identity-unproven', validationPassed ? 'transaction-v2-validation-identity' : null);

  const preservationProof = validationPassed
    && publicationComplete
    && proof.realFixture === true
    && proof.realFixtureEvidence === true
    && proof.negativeValidatorTest === true
    && proof.staleIdentityTest === true
    && proof.truncationTest === true
    && proof.wrongIdentityTest === true
    && preservationEvidenceValid(transaction, validation);
  for (const unit of F6_NATIVE_INVARIANT_UNITS) add(
    unit,
    preservationProof ? 'closed' : 'blocking',
    preservationProof ? null : 'f6-preservation-profile-proof-incomplete',
    preservationProof ? 'format-safe-unsigned-preservation+hex-whole-file-invariants+llvm-readobj-all-source-output-oracle' : null,
  );
  const boundedLayoutProof = validationPassed
    && publicationComplete
    && proof.realFixture === true
    && proof.realFixtureEvidence === true
    && proof.negativeValidatorTest === true
    && proof.staleIdentityTest === true
    && proof.truncationTest === true
    && proof.wrongIdentityTest === true
    && elfLayoutEvidenceValid(transaction, validation);
  if (profileId === 'elf:64') {
    const boundedId = F6_BOUNDED_OPERATION_CELLS[0];
    boundedOperationCells[boundedId] = f6BoundedOperationCell(
      boundedId,
      'layout-and-structure',
      'elf-add-nobits-section',
      boundedLayoutProof ? 'closed' : 'blocking',
      boundedLayoutProof ? null : 'f6-bounded-elf-layout-proof-incomplete',
      boundedLayoutProof ? 'format-safe-elf-add-nobits-section+hex-loader-reparse+llvm-readobj-independent-oracle+atomic-publication' : null,
    );
  }
  if (profileId === 'pe:pe32' || profileId === 'pe:pe32+') {
    const boundedId = F6_BOUNDED_OPERATION_CELLS.find((id) => id.startsWith(`${profileId}:`));
    const peLayoutProof = validationPassed
      && publicationComplete
      && proof.realFixture === true
      && proof.realFixtureEvidence === true
      && proof.negativeValidatorTest === true
      && proof.staleIdentityTest === true
      && proof.truncationTest === true
      && proof.wrongIdentityTest === true
      && peLayoutEvidenceValid(transaction, validation);
    boundedOperationCells[boundedId] = f6BoundedOperationCell(
      boundedId,
      'layout-and-structure',
      'pe-section-virtual-size',
      peLayoutProof ? 'closed' : 'blocking',
      peLayoutProof ? null : 'f6-bounded-pe-layout-proof-incomplete',
      peLayoutProof ? 'format-safe-pe-section-virtual-size+hex-loader-reparse+llvm-readobj-independent-oracle+atomic-publication' : null,
    );
  }
  if (profileId === 'macho:64') {
    const boundedId = F6_BOUNDED_OPERATION_CELLS.find((id) => id.startsWith(`${profileId}:`));
    const machoLayoutProof = validationPassed
      && publicationComplete
      && proof.realFixture === true
      && proof.realFixtureEvidence === true
      && proof.negativeValidatorTest === true
      && proof.staleIdentityTest === true
      && proof.truncationTest === true
      && proof.wrongIdentityTest === true
      && machoLayoutEvidenceValid(transaction, validation);
    boundedOperationCells[boundedId] = f6BoundedOperationCell(
      boundedId,
      'layout-and-structure',
      'macho-section-size',
      machoLayoutProof ? 'closed' : 'blocking',
      machoLayoutProof ? null : 'f6-bounded-macho-layout-proof-incomplete',
      machoLayoutProof ? 'format-safe-macho-section-size+hex-loader-reparse+llvm-readobj-independent-oracle+atomic-publication' : null,
    );
  }
  if (profileId === 'elf:64' && elfLayoutEvidenceValid(transaction, validation)) {
    add('layout-and-structure', 'blocking', 'f6-layout-and-structure-profile-matrix-incomplete', 'elf64-terminal-section-table-nobits-adapter+llvm-readobj-section-oracle');
  }

  const loader = validation?.validators?.find((item) => item.validator === 'loader-reparse');
  add('loader-reparse', loader?.status === 'passed' ? 'closed' : 'blocking', loader?.status === 'passed' ? null : 'f6-loader-reparse-unproven', loader?.status === 'passed' ? 'production-loader-reparse' : null);
  const independent = validation?.validators?.find((item) => item.validator === 'independent-differential');
  // #8831 — this denominator unit is a release authority: an unregistered caller callback that only
  // echoes the schema/digests/shape proves no independent implementation ran, so it may not close it.
  const independentExecuted = independent?.status === 'passed' && validation?.independentDifferential === 'executed';
  const independentProven = independentExecuted && validation?.independentOracleTrusted === true;
  add('independent-differential-oracle', independentProven ? 'closed' : 'blocking', independentProven ? null : (independentExecuted ? 'f6-independent-oracle-provider-untrusted' : 'f6-independent-oracle-unproven'), independentProven ? 'trusted-independent-oracle-provider' : null);

  add('atomic-publication', publicationComplete ? 'closed' : 'blocking', publicationComplete ? null : 'f6-atomic-publication-unproven', publicationComplete ? 'transaction-v2-publication-identity' : null);
  add('real-fixture', proof.realFixture === true && proof.realFixtureEvidence === true ? 'closed' : 'blocking', proof.realFixture === true && proof.realFixtureEvidence === true ? null : 'f6-real-fixture-evidence-unproven', proof.realFixture === true && proof.realFixtureEvidence === true ? 'compiler-produced-fixture' : null);
  const negativeEvidence = proof.negativeValidatorTest === true
    && proof.staleIdentityTest === true
    && proof.truncationTest === true
    && proof.wrongIdentityTest === true;
  add('negative-validator-corpus', negativeEvidence ? 'closed' : 'blocking', negativeEvidence ? null : 'f6-negative-validator-evidence-incomplete', negativeEvidence ? 'tamper-truncation-identity-negative-corpus' : null);

  const entries = Object.values(cells);
  const boundedEntries = Object.values(boundedOperationCells);
  const closedUnitIds = entries.filter((item) => item.status === 'closed').map((item) => item.id);
  const blockingUnitIds = entries.filter((item) => item.status !== 'closed').map((item) => item.id);
  const boundedOperationClosedIds = boundedEntries.filter((item) => item.status === 'closed').map((item) => item.id);
  const boundedOperationBlockingIds = boundedEntries.filter((item) => item.status !== 'closed').map((item) => item.id);
  return Object.freeze({
    status: blockingUnitIds.length === 0 ? 'closed' : 'blocked',
    profileId,
    cells: Object.freeze(cells),
    boundedOperationCells: Object.freeze(boundedOperationCells),
    boundedOperationClosedIds: Object.freeze(boundedOperationClosedIds),
    boundedOperationBlockingIds: Object.freeze(boundedOperationBlockingIds),
    closedUnitIds: Object.freeze(closedUnitIds),
    blockingUnitIds: Object.freeze(blockingUnitIds),
    blockers: Object.freeze(entries.filter((item) => item.status !== 'closed').map((item) => item.reason)),
  });
}

function positiveSafe(value, fallback, max, code) {
  const n = value == null ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new TypeError(code);
  return n;
}

function explicitBigInt(value, code) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(code);
    return BigInt(value);
  }
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && value.trim()) return BigInt(value);
  throw new TypeError(code);
}

const FORMAT_SAFE_IMPACT_SCHEMA = 'hex-format-safe-rebuild/v1';

function hasFormatSafeImpactProof(input, operations, expectedOriginalState) {
  const additional = Array.isArray(input.additionalValidators) ? input.additionalValidators : [];
  const safeState = expectedOriginalState?.formatSafe;
  if (input.requireIndependentOracle !== true
      || !additional.includes('format-invariants')
      || !safeState || typeof safeState !== 'object' || Array.isArray(safeState)
      || safeState.schema !== FORMAT_SAFE_IMPACT_SCHEMA
      || typeof safeState.kind !== 'string' || !safeState.kind) return false;
  return operations.length > 0 && operations.every((operation) => {
    const provenance = operation?.provenance;
    return provenance && typeof provenance === 'object' && !Array.isArray(provenance)
      && provenance.source === 'format-safe-rebuild-adapter'
      && provenance.schema === FORMAT_SAFE_IMPACT_SCHEMA
      && provenance.mutationKind === safeState.kind;
  });
}

function requiredValidators(impact, additional = [], requireIndependentOracle = false) {
  const set = new Set(['source-precondition', 'structure', 'loader-reparse', 'unchanged-regions', 'evidence']);
  if (impact.layoutMoving) set.add('layout');
  if (impact.relocations) set.add('relocations');
  if (impact.branchRanges) set.add('branch-ranges');
  if (impact.unwind) set.add('unwind');
  if (impact.importsExports) set.add('imports-exports');
  if (impact.signature) set.add('signature-consequence');
  for (const item of additional) set.add(String(item));
  if (requireIndependentOracle) set.add('independent-differential');
  return [...set].sort();
}

export function createRebuildTransaction(input = {}) {
  if (!Array.isArray(input.operations) || input.operations.length === 0) throw new TypeError('rebuild-v2-operations-required');
  const operations = input.operations.map((operation, index) => {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) throw new TypeError('rebuild-v2-operation-invalid');
    const offset = explicitBigInt(operation.offset ?? operation.fileOffset ?? -1, 'rebuild-v2-offset-invalid');
    if (offset < 0n) throw new TypeError('rebuild-v2-offset-invalid');
    const before = toBytes(operation.before ?? []);
    const after = toBytes(operation.after ?? []);
    if (before.length === 0 && after.length === 0) throw new TypeError('rebuild-v2-empty-operation');
    return {
      id: required(operation.id ?? `operation:${index}:${stableDigest({ offset: offset.toString(), before: Array.from(before), after: Array.from(after) })}`, 'rebuild-v2-operation-id-required'),
      offset: offset.toString(),
      before: Array.from(before),
      after: Array.from(after),
      address: operation.address == null ? null : String(operation.address),
      provenance: clone(operation.provenance || { source: 'local-patch' }),
    };
  }).sort((a, b) => BigInt(a.offset) < BigInt(b.offset) ? -1 : BigInt(a.offset) > BigInt(b.offset) ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (let index = 1; index < operations.length; index++) {
    const previous = operations[index - 1];
    const current = operations[index];
    const previousEnd = BigInt(previous.offset) + BigInt(previous.before.length);
    if (BigInt(current.offset) < previousEnd) throw new TypeError('rebuild-v2-overlapping-original-ranges');
  }

  const sizeDelta = operations.reduce((sum, operation) => sum + operation.after.length - operation.before.length, 0);
  if (!Number.isSafeInteger(sizeDelta)) throw new TypeError('rebuild-v2-size-delta-invalid');
  const operationIds = new Set();
  for (const operation of operations) {
    if (operationIds.has(operation.id)) throw new TypeError('rebuild-v2-duplicate-operation-id');
    operationIds.add(operation.id);
  }
  const declaredImpact = input.impact || {};
  if (typeof declaredImpact !== 'object' || Array.isArray(declaredImpact)) throw new TypeError('rebuild-v2-impact-invalid');
  const format = required(input.format, 'rebuild-v2-format-required').toLowerCase();
  if (!REBUILD_FORMATS.has(format)) throw new TypeError('rebuild-v2-format-unsupported');
  const architecture = required(input.architecture, 'rebuild-v2-architecture-required').toLowerCase();
  const sourceHash = canonicalHash(input.sourceHash);
  const loaderVersion = required(input.loaderVersion, 'rebuild-v2-loader-version-required');
  const expectedOriginalState = optionalRecord(input.expectedOriginalState || { sourceHash }, 'rebuild-v2-original-state-invalid');
  if (expectedOriginalState.sourceHash != null && canonicalHash(expectedOriginalState.sourceHash) !== sourceHash) throw new TypeError('rebuild-v2-original-state-identity-mismatch');
  expectedOriginalState.sourceHash = sourceHash;
  const relocationBindings = input.relocationBindings ?? declaredImpact.relocationBindings ?? [];
  if (!Array.isArray(relocationBindings)) throw new TypeError('rebuild-v2-relocation-bindings-invalid');
  const sections = input.sections ?? declaredImpact.sections ?? [];
  if (!Array.isArray(sections)) throw new TypeError('rebuild-v2-sections-invalid');
  // #5192: arbitrary generic byte patches have no loader-derived range
// authority. Caller `false` declarations cannot prove a same-size edit
// misses relocation, branch, unwind, import/export, or signature data.
// Only the format-safe path may retain narrow impact, and only when it
// carries its invariant validator plus the independent-oracle gate.
const conservativeGenericImpact = !hasFormatSafeImpactProof(input, operations, expectedOriginalState);
const impact = {
  layoutMoving: sizeDelta !== 0 || declaredImpact.layoutMoving === true,
  relocations: conservativeGenericImpact || declaredImpact.relocations === true || relocationBindings.length > 0,
  branchRanges: conservativeGenericImpact || declaredImpact.branchRanges === true,
  unwind: conservativeGenericImpact || declaredImpact.unwind === true,
  importsExports: conservativeGenericImpact || declaredImpact.importsExports === true,
  signature: conservativeGenericImpact || declaredImpact.signature === true,
  sections: clone(sections),
  relocationBindings: clone(relocationBindings),
};
  const binaryId = required(input.binaryId, 'rebuild-v2-binary-id-required');
  const additionalValidators = input.additionalValidators == null ? [] : input.additionalValidators;
  if (!Array.isArray(additionalValidators)) throw new TypeError('rebuild-v2-additional-validators-invalid');
  const directDiscoveryBinding = expectedOriginalState?.discoveryBinding ?? expectedOriginalState?.discovery ?? input.discoveryBinding ?? null;
  const discoveryRequested = input.requireDiscoveryPreservation === true
    || input.discoveryArtifact != null
    || input.discoveryRequired === true
    || directDiscoveryBinding != null
    || additionalValidators.includes(DISCOVERY_VALIDATOR);
  let discoveryBinding = null;
  if (discoveryRequested) {
    const expectedDiscovery = { binaryId, sourceHash, architectureId: architecture };
    if (input.snapshotId != null) expectedDiscovery.snapshotId = required(input.snapshotId, 'rebuild-v2-discovery-snapshot-id-invalid');
    if (input.discoveryArtifact != null) {
      discoveryBinding = discoveryArtifactForRebuild(input.discoveryArtifact, expectedDiscovery);
      if (directDiscoveryBinding != null && (!isFactoryIssuedDiscoveryRebuildBinding(directDiscoveryBinding) || directDiscoveryBinding.digest !== discoveryBinding.digest)) throw new TypeError('rebuild-v2-discovery-binding-mismatch');
    } else if (input.discoveryBinding != null) {
      if (!isFactoryIssuedDiscoveryRebuildBinding(input.discoveryBinding)) {
        throw new TypeError('rebuild-v2-discovery-binding-unissued');
      }
      discoveryBinding = input.discoveryBinding;
      for (const [key, expected] of Object.entries(expectedDiscovery)) {
        if (discoveryBinding.binding?.[key] !== expected) throw new TypeError(`rebuild-v2-discovery-${key}-mismatch`);
      }
    } else if (expectedOriginalState?.discoveryBinding != null || expectedOriginalState?.discovery != null) {
      const binding = expectedOriginalState?.discoveryBinding ?? expectedOriginalState?.discovery;
      if (!isFactoryIssuedDiscoveryRebuildBinding(binding)) {
        throw new TypeError('rebuild-v2-discovery-binding-untrusted');
      }
      discoveryBinding = binding;
      for (const [key, expected] of Object.entries(expectedDiscovery)) {
        if (discoveryBinding.binding?.[key] !== expected) throw new TypeError(`rebuild-v2-discovery-${key}-mismatch`);
      }
    } else if (discoveryRequested) {
      throw new TypeError('rebuild-v2-discovery-binding-required');
    }
    if (discoveryBinding != null) {
      expectedOriginalState.discovery = clone(discoveryBinding);
      expectedOriginalState.discoveryBinding = discoveryBinding;
    }
  }
  const effectiveAdditionalValidators = [...additionalValidators];
  const isV1 = discoveryBinding && (discoveryBinding.schemaVersion === 'hex-discovery-rebuild-binding/v1' || input.discoveryRequired === true);
  const isV2 = discoveryBinding && (discoveryBinding.schemaVersion === 'hex-discovery-rebuild-binding/v2' || input.requireDiscoveryPreservation === true || additionalValidators.includes(DISCOVERY_VALIDATOR));
  const requireIndependentOracle = input.requireIndependentOracle === true || isV1 === true;
  if (isV2 && !effectiveAdditionalValidators.includes(DISCOVERY_VALIDATOR)) effectiveAdditionalValidators.push(DISCOVERY_VALIDATOR);
  const transaction = {
    schemaVersion: REBUILD_TRANSACTION_SCHEMA,
    transactionId: null,
    binaryId,
    sourceHash,
    format,
    architecture,
    loaderVersion,
    operations: clone(operations),
    sizeDelta,
    impact,
    relocationBindings: clone(relocationBindings),
    expectedOriginalState,
    ...(isV1 ? { discoveryRequired: true } : {}),
    discovery: isV2 ? {
      required: true,
      artifactId: discoveryBinding.artifactId,
      snapshotId: discoveryBinding.binding.snapshotId,
      digest: discoveryBinding.digest,
    } : null,
    requiredValidators: requiredValidators(impact, effectiveAdditionalValidators, requireIndependentOracle),
    requireIndependentOracle,
    unresolvedRisks: sorted(input.unresolvedRisks),
    authority: 'L3-explicit-rebuild-proposal',
  };
  transaction.transactionId = `rebuild-transaction:${stableDigest(transaction)}`;
  const issued = deepFreeze(transaction);
  if (discoveryBinding) ISSUED_DISCOVERY_TRANSACTIONS.set(issued, discoveryBinding);
  return issued;
}

async function readBoundedWithRangeReader(reader, maxBytes, signal) {
  const total = reader.size;
  if (total > maxBytes) {
    recordFallback('rebuild_v2:source_size_limit');
    /** @type {RangeError & { code?: string }} */
    const err = new RangeError(`rebuild-v2-source-size-limit-exceeded: ${total} > ${maxBytes}`);
    throw Object.assign(err, { code: 'SOURCE_SIZE_LIMIT' });
  }
  if (total === 0) return new Uint8Array(0);
  const out = new Uint8Array(total);
  const step = Math.max(64 * 1024, Math.min(reader.maxPageSize || 2 * 1024 * 1024, total));
  for (let offset = 0; offset < total; offset += step) {
    if (signal?.aborted) {
      const err = new Error('rebuild-v2-cancelled-during-read');
      err.name = 'AbortError';
      throw err;
    }
    const len = Math.min(step, total - offset);
    const chunk = await reader.read(offset, len, { signal });
    if (!(chunk instanceof Uint8Array) || chunk.byteLength !== len) {
      /** @type {Error & { code?: string }} */
      const err = new Error(`rebuild-v2-source-truncated-at-offset: offset=${offset} expected=${len} got=${chunk?.byteLength ?? 0}`);
      throw Object.assign(err, { code: 'SOURCE_TRUNCATED' });
    }
    out.set(chunk, offset);
  }
  return out;
}

async function sourceBytes(source, { maxBytes = DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES, signal = null } = {}) {
  if (signal?.aborted) {
    const err = new Error('rebuild-v2-cancelled-before-read');
    err.name = 'AbortError';
    throw err;
  }
  const declared = declaredSourceLength(source);
  if (declared != null && declared > maxBytes) {
    recordFallback('rebuild_v2:source_size_limit');
    /** @type {RangeError & { code?: string }} */
    const err = new RangeError(`rebuild-v2-source-size-limit-exceeded: ${declared} > ${maxBytes}`);
    throw Object.assign(err, { code: 'SOURCE_SIZE_LIMIT' });
  }
  if (source instanceof RangeReader) {
    return readBoundedWithRangeReader(source, maxBytes, signal);
  }
  if ((typeof Blob !== 'undefined' && source instanceof Blob)
    || (source && typeof source === 'object' && typeof source.slice === 'function' && Number.isSafeInteger(source.size) && source.size >= 0)) {
    const ownedReader = RangeReader.fromBlob(source);
    try {
      return await readBoundedWithRangeReader(ownedReader, maxBytes, signal);
    } finally {
      ownedReader.clear();
    }
  }
  return toBytes(source).slice();
}

// #8796: an admissible length is available from primitive source metadata
// (typed views, ArrayBuffers, arrays, RangeReader, and a Blob's declared size)
// before any whole-binary read, so an explicit or default output budget can be
// admitted before the source is materialized and hashed.
function declaredSourceLength(source) {
  if (source instanceof RangeReader) return source.size;
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return Number.isSafeInteger(source.size) && source.size >= 0 ? source.size : null;
  }
  if (source && typeof source === 'object' && typeof source.slice === 'function' && Number.isSafeInteger(source.size) && source.size >= 0) {
    return source.size;
  }
  if (source instanceof Uint8Array || source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return source.byteLength;
  if (Array.isArray(source)) return source.length;
  return null;
}

function transactionIdentityValid(transaction) {
  try {
    if (!transaction || transaction.schemaVersion !== REBUILD_TRANSACTION_SCHEMA) return false;
    if (!REBUILD_FORMATS.has(String(transaction.format || '').toLowerCase())) return false;
    if (String(transaction.format).toLowerCase() !== transaction.format) return false;
    if (!BYTE_HASH_RE.test(String(transaction.sourceHash || '').toLowerCase())) return false;
    if (String(transaction.sourceHash).toLowerCase() !== transaction.sourceHash) return false;
    if (!transaction.loaderVersion || !transaction.binaryId || !transaction.architecture) return false;
    if (!operationShapeValid(transaction.operations)) return false;
    const computedDelta = transaction.operations.reduce((sum, operation) => sum + operation.after.length - operation.before.length, 0);
    if (!Number.isSafeInteger(transaction.sizeDelta) || transaction.sizeDelta !== computedDelta) return false;
    if (!Array.isArray(transaction.requiredValidators) || transaction.requiredValidators.length === 0) return false;
    if (!Array.isArray(transaction.impact?.relocationBindings)) return false;
    if (!Array.isArray(transaction.relocationBindings) || stableDigest(transaction.relocationBindings) !== stableDigest(transaction.impact.relocationBindings)) return false;
    if (!Array.isArray(transaction.impact?.sections)) return false;
    if (typeof transaction.impact.layoutMoving !== 'boolean' || typeof transaction.impact.relocations !== 'boolean' || typeof transaction.impact.branchRanges !== 'boolean' || typeof transaction.impact.unwind !== 'boolean' || typeof transaction.impact.importsExports !== 'boolean' || typeof transaction.impact.signature !== 'boolean') return false;
    if (transaction.expectedOriginalState?.sourceHash !== transaction.sourceHash) return false;
    if (transaction.discovery?.required === true) {
      const binding = ISSUED_DISCOVERY_TRANSACTIONS.get(transaction);
      if (!isFactoryIssuedDiscoveryRebuildBinding(binding)) return false;
      if (!transaction.requiredValidators.includes(DISCOVERY_VALIDATOR)) return false;
      if (binding.binding?.binaryId !== transaction.binaryId
          || binding.binding?.sourceHash !== transaction.sourceHash
          || binding.binding?.architectureId !== transaction.architecture
          || binding.digest !== transaction.discovery.digest
          || transaction.expectedOriginalState?.discovery?.digest !== binding.digest) return false;
    } else if (transaction.discovery != null || transaction.requiredValidators.includes(DISCOVERY_VALIDATOR)) return false;
    const expected = requiredValidators(transaction.impact, transaction.requiredValidators.filter((name) => ![
      'source-precondition', 'structure', 'loader-reparse', 'unchanged-regions', 'evidence',
      'layout', 'relocations', 'branch-ranges', 'unwind', 'imports-exports', 'signature-consequence', 'independent-differential',
    ].includes(name)), transaction.requireIndependentOracle === true);
    if (JSON.stringify(expected) !== JSON.stringify(transaction.requiredValidators)) return false;
    if (canonicalTransactionId(transaction) !== transaction.transactionId) return false;
    return true;
  } catch {
    return false;
  }
}

function materializationIdentityValid(transaction, materialized, original) {
  try {
    if (!materialized || materialized.status !== 'materialized' || materialized.transactionId !== transaction.transactionId) return false;
    if (materialized.sourceHash !== transaction.sourceHash) return false;
    if (materialized.binaryId !== transaction.binaryId || materialized.format !== transaction.format || materialized.architecture !== transaction.architecture || materialized.loaderVersion !== transaction.loaderVersion) return false;
    if (!Number.isSafeInteger(materialized.sourceLength) || materialized.sourceLength !== original.length) return false;
    if (!Number.isSafeInteger(materialized.outputLength)) return false;
    if (!Number.isSafeInteger(materialized.sizeDelta) || materialized.sizeDelta !== transaction.sizeDelta) return false;
    if (!materialized.bytes || !ArrayBuffer.isView(materialized.bytes)) return false;
    const output = toBytes(materialized.bytes);
    if (materialized.outputLength !== output.length || materialized.outputLength !== materialized.sourceLength + transaction.sizeDelta) return false;
    if (materialized.outputHash !== hashBytes(output)) return false;
    if (materialized.outputIdentity !== canonicalOutputIdentity(transaction.transactionId, materialized.outputHash)) return false;
    return mappingsMatchTransaction(transaction, materialized.mappings, original.length, output.length)
      // The transaction's approved `after` payloads are authority: materialized
      // operation regions must equal them byte for byte, independently of the
      // output self-hashes (which an attacker can recompute) (#5978).
      && operationRegionsMatchTransaction(transaction, output, materialized.mappings)
      && relocationBindingsMatchMaterialization(transaction, materialized);
  } catch {
    return false;
  }
}

function mappingsMatchTransaction(transaction, mappings, sourceLength, outputLength) {
  if (!Array.isArray(mappings)) return false;
  let sourceCursor = 0;
  let outputCursor = 0;
  let operationIndex = 0;
  for (const mapping of mappings) {
    if (!mapping || typeof mapping !== 'object' || !safeIndex(mapping.sourceOffset) || !safeIndex(mapping.outputOffset)) return false;
    if (mapping.sourceOffset !== sourceCursor || mapping.outputOffset !== outputCursor) return false;
    if (mapping.kind === 'unchanged') {
      if (!safeIndex(mapping.length) || mapping.length > sourceLength - sourceCursor || mapping.length > outputLength - outputCursor) return false;
      sourceCursor += mapping.length;
      outputCursor += mapping.length;
      continue;
    }
    if (mapping.kind !== 'operation' || operationIndex >= transaction.operations.length) return false;
    const operation = transaction.operations[operationIndex++];
    if (mapping.operationId !== operation.id || mapping.sourceOffset !== Number(BigInt(operation.offset))) return false;
    if (!safeIndex(mapping.beforeLength) || !safeIndex(mapping.afterLength) || mapping.beforeLength !== operation.before.length || mapping.afterLength !== operation.after.length) return false;
    if (mapping.beforeLength > sourceLength - sourceCursor || mapping.afterLength > outputLength - outputCursor) return false;
    sourceCursor += mapping.beforeLength;
    outputCursor += mapping.afterLength;
  }
  return operationIndex === transaction.operations.length && sourceCursor === sourceLength && outputCursor === outputLength;
}

function mappedOutputOffset(mappings, sourceOffset) {
  for (const mapping of mappings || []) {
    if (mapping.kind === 'unchanged' && sourceOffset >= mapping.sourceOffset && sourceOffset <= mapping.sourceOffset + mapping.length) return mapping.outputOffset + (sourceOffset - mapping.sourceOffset);
    if (mapping.kind === 'operation' && sourceOffset === mapping.sourceOffset) return mapping.outputOffset;
  }
  return null;
}

function relocationBindingsMatchMaterialization(transaction, materialized) {
  const bindings = transaction.impact?.relocationBindings || [];
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return false;
    let sourceOffset = null;
    try {
      const candidate = binding.sourceOffset ?? binding.fileOffset ?? binding.offset;
      if (candidate != null) sourceOffset = explicitBigInt(candidate, 'rebuild-v2-relocation-offset-invalid');
    } catch {
      return false;
    }
    if (sourceOffset == null) continue;
    if (sourceOffset < 0n) return false;
    const sourceNumber = Number(sourceOffset);
    if (!Number.isSafeInteger(sourceNumber) || sourceNumber > materialized.sourceLength) return false;
    const mapped = mappedOutputOffset(materialized.mappings, sourceNumber);
    if (mapped == null) return false;
    if (binding.outputOffset != null) {
      try {
        if (explicitBigInt(binding.outputOffset, 'rebuild-v2-relocation-output-offset-invalid') !== BigInt(mapped)) return false;
      } catch {
        return false;
      }
    }
    const width = binding.width ?? binding.size ?? binding.length;
    if (width != null) {
      try {
        const n = explicitBigInt(width, 'rebuild-v2-relocation-width-invalid');
        if (n <= 0n || n > BigInt(materialized.sourceLength) - sourceOffset) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

function resolveMaxSourceBytes(transaction, options, invalidStatus) {
  let sourceCeiling = DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES;
  if (options.maxSourceBytes != null) {
    try { sourceCeiling = positiveSafe(options.maxSourceBytes, DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES, 2_147_483_647, 'rebuild-v2-max-source-budget-invalid'); }
    catch { return { ok: false, result: { status: invalidStatus, reason: 'rebuild-v2-max-source-budget-invalid', transactionId: transaction.transactionId } }; }
  }
  if (options.maxOutputBytes == null) {
    return { ok: true, maxSourceBytes: sourceCeiling, declaredLimit: null };
  }
  let declaredLimit;
  try { declaredLimit = positiveSafe(options.maxOutputBytes, 2_147_483_647, 2_147_483_647, 'rebuild-v2-max-output-budget-invalid'); }
  catch { return { ok: false, result: { status: invalidStatus, reason: 'rebuild-v2-max-output-budget-invalid', transactionId: transaction.transactionId } }; }
  const sizeDelta = transaction.sizeDelta;
  if (!Number.isSafeInteger(sizeDelta)) {
    return { ok: false, result: { status: invalidStatus, reason: 'rebuild-v2-size-delta-invalid', transactionId: transaction.transactionId } };
  }
  const shrinkAllowance = sizeDelta < 0 ? Math.min(sourceCeiling, -sizeDelta) : 0;
  const maxSourceBytes = Math.min(sourceCeiling, Math.max(declaredLimit, declaredLimit + shrinkAllowance));
  return { ok: true, maxSourceBytes, declaredLimit };
}

export async function materializeRebuildTransaction(transaction, source, options = {}) {
  if (!transaction || transaction.schemaVersion !== REBUILD_TRANSACTION_SCHEMA) return { status: 'rejected', reason: 'rebuild-v2-transaction-schema-invalid' };
  if (!transactionIdentityValid(transaction)) return { status: 'rejected', reason: 'rebuild-v2-transaction-identity-invalid', transactionId: transaction.transactionId || null };
  if (options.signal?.aborted) return { status: 'cancelled', reason: 'rebuild-v2-cancelled-before-materialization', transactionId: transaction.transactionId };
  // #8796: a caller-supplied output budget must be admitted before the source
  // is read, hashed, and copied; otherwise the advertised resource budget
  // cannot protect materialization admission. The implicit budget is derived
  // from the source length itself, so only an explicit limit is evaluable here.
  const sourceBudget = resolveMaxSourceBytes(transaction, options, 'rejected');
  if (!sourceBudget.ok) return sourceBudget.result;
  const { maxSourceBytes, declaredLimit } = sourceBudget;
  if (declaredLimit != null) {
    const declaredLength = declaredSourceLength(source);
    if (declaredLength != null) {
      const declaredFinal = declaredLength + transaction.sizeDelta;
      if (!Number.isSafeInteger(declaredFinal) || declaredFinal < 0 || declaredFinal > declaredLimit) {
        return { status: 'rejected', reason: 'rebuild-v2-output-budget-exceeded', finalLength: declaredFinal, maxOutputBytes: declaredLimit };
      }
    }
  }
  let original;
  try { original = await sourceBytes(source, { maxBytes: maxSourceBytes, signal: options.signal }); }
  catch (error) {
    if (options.signal?.aborted || error?.name === 'AbortError') {
      return { status: 'cancelled', reason: 'rebuild-v2-cancelled-during-materialization', transactionId: transaction.transactionId };
    }
    if (error?.code === 'SOURCE_SIZE_LIMIT') {
      return { status: 'rejected', reason: 'rebuild-v2-source-size-limit-exceeded', maxBytes: maxSourceBytes, transactionId: transaction.transactionId };
    }
    return { status: 'rejected', reason: 'rebuild-v2-source-unavailable', detail: String(error?.message || error), transactionId: transaction.transactionId };
  }
  if (options.signal?.aborted) return { status: 'cancelled', reason: 'rebuild-v2-cancelled-during-materialization', transactionId: transaction.transactionId };
  const observedHash = hashBytes(original);
  if (observedHash !== transaction.sourceHash) return { status: 'rejected', reason: 'rebuild-v2-source-identity-mismatch', expected: transaction.sourceHash, observed: observedHash, transactionId: transaction.transactionId };

  const finalLength = original.length + transaction.sizeDelta;
  const defaultBudget = Math.min(Math.max(original.length * 4 + 1024 * 1024, 16 * 1024 * 1024), 2_147_483_647);
  let maxOutputBytes;
  try { maxOutputBytes = positiveSafe(options.maxOutputBytes, defaultBudget, 2_147_483_647, 'rebuild-v2-max-output-budget-invalid'); }
  catch { return { status: 'rejected', reason: 'rebuild-v2-max-output-budget-invalid' }; }
  if (!Number.isSafeInteger(finalLength) || finalLength < 0 || finalLength > maxOutputBytes) return { status: 'rejected', reason: 'rebuild-v2-output-budget-exceeded', finalLength, maxOutputBytes };

  const output = new Uint8Array(finalLength);
  const mappings = [];
  let sourceCursor = 0;
  let outputCursor = 0;
  for (const operation of transaction.operations) {
    if (options.signal?.aborted) return { status: 'cancelled', reason: 'rebuild-v2-cancelled-during-materialization', transactionId: transaction.transactionId };
    const offset = Number(BigInt(operation.offset));
    if (!Number.isSafeInteger(offset) || offset < sourceCursor || offset > original.length) return { status: 'rejected', reason: 'rebuild-v2-operation-out-of-range', operationId: operation.id };
    const before = Uint8Array.from(operation.before);
    const after = Uint8Array.from(operation.after);
    if (offset + before.length > original.length) return { status: 'rejected', reason: 'rebuild-v2-operation-out-of-range', operationId: operation.id };
    for (let i = 0; i < before.length; i++) if (original[offset + i] !== before[i]) return { status: 'rejected', reason: 'rebuild-v2-original-precondition-mismatch', operationId: operation.id, byteIndex: i };

    const untouchedLength = offset - sourceCursor;
    output.set(original.subarray(sourceCursor, offset), outputCursor);
    if (untouchedLength > 0) mappings.push({ kind: 'unchanged', sourceOffset: sourceCursor, outputOffset: outputCursor, length: untouchedLength });
    outputCursor += untouchedLength;
    output.set(after, outputCursor);
    mappings.push({ kind: 'operation', operationId: operation.id, sourceOffset: offset, outputOffset: outputCursor, beforeLength: before.length, afterLength: after.length });
    outputCursor += after.length;
    sourceCursor = offset + before.length;
  }
  const tailLength = original.length - sourceCursor;
  output.set(original.subarray(sourceCursor), outputCursor);
  if (tailLength > 0) mappings.push({ kind: 'unchanged', sourceOffset: sourceCursor, outputOffset: outputCursor, length: tailLength });
  outputCursor += tailLength;
  if (outputCursor !== output.length) return { status: 'rejected', reason: 'rebuild-v2-materialization-length-mismatch' };

  return deepFreeze({
    status: 'materialized',
    transactionId: transaction.transactionId,
    binaryId: transaction.binaryId,
    format: transaction.format,
    architecture: transaction.architecture,
    loaderVersion: transaction.loaderVersion,
    sourceHash: observedHash,
    outputHash: hashBytes(output),
    outputIdentity: canonicalOutputIdentity(transaction.transactionId, hashBytes(output)),
    requiredValidators: [...transaction.requiredValidators],
    sourceLength: original.length,
    outputLength: output.length,
    sizeDelta: transaction.sizeDelta,
    bytes: output,
    mappings,
    temporary: true,
    publication: 'not-published',
  });
}

function verifyUnchangedMappings(original, output, mappings) {
  for (const mapping of mappings) {
    if (mapping.kind !== 'unchanged') continue;
    const left = original.subarray(mapping.sourceOffset, mapping.sourceOffset + mapping.length);
    const right = output.subarray(mapping.outputOffset, mapping.outputOffset + mapping.length);
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  }
  return true;
}

// The output self-consistency checks (outputHash/outputIdentity) prove nothing
// about WHAT the operation regions contain: an attacker can swap an operation's
// bytes and recompute both hashes (#5978). The operation regions must equal the
// transaction-approved `after` payloads byte for byte.
function operationRegionsMatchTransaction(transaction, output, mappings) {
  let operationIndex = 0;
  for (const mapping of mappings) {
    if (mapping.kind !== 'operation') continue;
    const operation = transaction.operations[operationIndex++];
    const after = operation.after;
    if (mapping.afterLength !== after.length) return false;
    const region = output.subarray(mapping.outputOffset, mapping.outputOffset + mapping.afterLength);
    if (region.length !== after.length) return false;
    for (let i = 0; i < after.length; i++) if (region[i] !== after[i]) return false;
  }
  return true;
}

function validatorResult(name, executed, ok, reason = null, detail = null) {
  return deepFreeze({ validator: name, executed, status: ok ? 'passed' : 'failed', reason: ok ? null : reason, detail: clone(detail) });
}

async function executeExternal(name, fn, context) {
  if (typeof fn !== 'function') return validatorResult(name, false, false, 'required-validator-unavailable');
  if (name === 'independent-differential' && context.preservationRequiresTrustedProvider && !context.independentOracleTrusted) {
    return validatorResult(name, false, false, 'independent-oracle-provider-untrusted');
  }
  try {
    const result = await fn(context);
    // Fail-closed normalization (#5785): explicit failure tokens win over
    // success tokens. A result that says both `ok:false` and `status:'passed'`
    // is a contradiction, and contradictions must never count as passed.
    if (!result) return validatorResult(name, true, false, 'validator-rejected', null);
    if (name === 'independent-differential') {
      const contractFailure = independentOracleResultFailure(result, context);
      if (contractFailure) return validatorResult(name, true, false, contractFailure, result);
    }
    if (result.ok === false) return validatorResult(name, true, false, result?.reason || 'validator-reported-failure', result);
    const normalizedStatus = result.status == null ? null : String(result.status).trim().toLowerCase();
    if (normalizedStatus !== null && normalizedStatus !== 'passed' && normalizedStatus !== 'valid') {
      return validatorResult(name, true, false, result?.reason || `validator-status-${normalizedStatus || 'invalid'}`, result);
    }
    if (result.ok !== true && normalizedStatus !== 'passed' && normalizedStatus !== 'valid') return validatorResult(name, true, false, result?.reason || 'validator-rejected', result || null);
    if (name === 'loader-reparse') {
      const contractFailure = loaderReparseResultFailure(result, context);
      if (contractFailure) return validatorResult(name, true, false, contractFailure, result);
    }
    const identityFailure = formatIdentityMismatch(result, context.transaction, context.expectedOutputHash);
    if (identityFailure) return validatorResult(name, true, false, identityFailure, result);
    if (name === 'loader-reparse' && context.transaction.discoveryRequired) {
      const sourceBinding = context.transaction.expectedOriginalState?.discoveryBinding;
      const reparsedArtifact = result.discoveryArtifact ?? null;
      const discoveryValidation = verifyDiscoveryReparse(sourceBinding, reparsedArtifact, { expectedOutputHash: context.expectedOutputHash });
      if (!discoveryValidation.ok) return validatorResult(name, true, false, discoveryValidation.reason, discoveryValidation);
    }
    const relocationFailure = name === 'relocations' ? relocationResultFailure(result) : null;
    if (relocationFailure) return validatorResult(name, true, false, relocationFailure, result);
    return validatorResult(name, true, true, null, result);
  } catch (error) {
    return validatorResult(name, true, false, String(error?.message || error));
  }
}

export async function validateRebuildTransaction(transaction, materialized, options = {}) {
  if (!transaction || transaction.schemaVersion !== REBUILD_TRANSACTION_SCHEMA) return { status: 'invalid', reason: 'rebuild-v2-transaction-schema-invalid' };
  if (!transactionIdentityValid(transaction)) return { status: 'invalid', reason: 'rebuild-v2-transaction-identity-invalid', transactionId: transaction.transactionId || null };
  if (!materialized || materialized.status !== 'materialized' || materialized.transactionId !== transaction.transactionId) return { status: 'invalid', reason: 'rebuild-v2-materialization-invalid' };
  let original;
  if (options.original == null) return { status: 'invalid', reason: 'rebuild-v2-original-source-required', transactionId: transaction.transactionId };
  const sourceBudget = resolveMaxSourceBytes(transaction, options, 'invalid');
  if (!sourceBudget.ok) return sourceBudget.result;
  const { maxSourceBytes } = sourceBudget;
  try { original = await sourceBytes(options.original, { maxBytes: maxSourceBytes, signal: options.signal }); }
  catch (error) {
    if (options.signal?.aborted || error?.name === 'AbortError') {
      return { status: 'cancelled', reason: 'rebuild-v2-cancelled-during-validation', transactionId: transaction.transactionId };
    }
    if (error?.code === 'SOURCE_SIZE_LIMIT') {
      return { status: 'invalid', reason: 'rebuild-v2-source-size-limit-exceeded', maxBytes: maxSourceBytes, transactionId: transaction.transactionId };
    }
    return { status: 'invalid', reason: 'rebuild-v2-original-source-unavailable', detail: String(error?.message || error), transactionId: transaction.transactionId };
  }
  if (!materializationIdentityValid(transaction, materialized, original)) return { status: 'invalid', reason: 'rebuild-v2-materialization-identity-invalid', transactionId: transaction.transactionId };
  if (transaction.requireIndependentOracle === true && options.loaderReparse === options.independentOracle) {
    return { status: 'invalid', reason: 'rebuild-v2-independent-oracle-reuses-loader', transactionId: transaction.transactionId };
  }
  const validators = [];
  const builtins = new Map();
  const sourceMatches = hashBytes(original) === transaction.sourceHash;
  const structureMatches = materialized.outputLength === materialized.sourceLength + transaction.sizeDelta
    && materialized.outputHash === hashBytes(materialized.bytes)
    && materialized.outputIdentity === canonicalOutputIdentity(transaction.transactionId, materialized.outputHash);
  const unchangedMatches = verifyUnchangedMappings(original, materialized.bytes, materialized.mappings);
  const operationRegionsMatch = mappingsMatchTransaction(transaction, materialized.mappings, materialized.sourceLength, materialized.outputLength)
    && operationRegionsMatchTransaction(transaction, materialized.bytes, materialized.mappings);
  const evidenceComplete = transaction.operations.every((operation) => operation.provenance && Object.keys(operation.provenance).length > 0);
  const preservationRequiresTrustedProvider = transaction.expectedOriginalState?.formatSafe?.schema === FORMAT_SAFE_IMPACT_SCHEMA;
  const independentOracleTrusted = isCanonicalIndependentOracleProvider(options.independentOracle);
  builtins.set('source-precondition', () => validatorResult('source-precondition', true, sourceMatches, 'source-hash-mismatch'));
  builtins.set('structure', () => validatorResult('structure', true, structureMatches, 'output-length-inconsistent'));
  builtins.set('unchanged-regions', () => validatorResult('unchanged-regions', true, unchangedMatches, 'unchanged-region-differed'));
  builtins.set('evidence', () => validatorResult('evidence', true, evidenceComplete, 'operation-provenance-missing'));
  let discoveryComparison = null;
  if (transaction.discovery?.required === true) {
    const sourceBinding = ISSUED_DISCOVERY_TRANSACTIONS.get(transaction);
    discoveryComparison = verifyDiscoveryReparse(sourceBinding, options.discoveryArtifact, { expectedOutputHash: materialized.outputHash });
    builtins.set(DISCOVERY_VALIDATOR, () => validatorResult(
      DISCOVERY_VALIDATOR, true, discoveryComparison.ok === true,
      discoveryComparison.reason || 'discovery-preservation-failed', discoveryComparison,
    ));
  }

  for (const name of transaction.requiredValidators) {
    if (builtins.has(name)) {
      validators.push(builtins.get(name)());
      continue;
    }
    const external = name === 'loader-reparse'
      ? options.loaderReparse
        : name === 'independent-differential'
          ? options.independentOracle
        : options.validators?.[name];
    validators.push(await executeExternal(name, external, { transaction, materialized, original, output: materialized.bytes, expectedOutputHash: materialized.outputHash, preservationRequiresTrustedProvider, independentOracleTrusted }));
  }

  const failures = validators.filter((item) => item.status !== 'passed');
  const allExecuted = validators.every((item) => item.executed === true);
  const independent = validators.find((item) => item.validator === 'independent-differential');
  const validation = {
    schemaVersion: REBUILD_VALIDATION_SCHEMA,
    transactionId: transaction.transactionId,
    binaryId: transaction.binaryId,
    format: transaction.format,
    architecture: transaction.architecture,
    loaderVersion: transaction.loaderVersion,
    sourceHash: transaction.sourceHash,
    outputHash: materialized.outputHash,
    outputIdentity: canonicalOutputIdentity(transaction.transactionId, materialized.outputHash),
    requiredValidators: [...transaction.requiredValidators],
    validators,
    allRequiredExecuted: allExecuted,
    status: failures.length === 0 && allExecuted ? 'valid' : 'invalid',
    failures,
    discovery: transaction.discovery?.required === true ? {
      required: true,
      sourceArtifactId: transaction.discovery.artifactId,
      outputArtifactId: options.discoveryArtifact?.artifactId ?? null,
      comparison: clone(discoveryComparison),
    } : null,
    independentDifferential: independent ? (independent.status === 'passed' ? 'executed' : 'failed') : 'unavailable',
    independentOracleTrusted: transaction.requireIndependentOracle === true ? independentOracleTrusted : false,
  };
  const sealed = deepFreeze({ ...validation, validationId: `rebuild-validation:${stableDigest(validation)}` });
  if (sealed.status === 'valid' && sealed.allRequiredExecuted === true) CANONICAL_REBUILD_V2_VALIDATIONS.add(sealed);
  return sealed;
}

export async function publishRebuildTransaction(materialized, validation, options = {}) {
  if (!materialized || materialized.status !== 'materialized') return { status: 'rejected', reason: 'rebuild-v2-materialization-not-complete' };
  if (!validation || validation.schemaVersion !== REBUILD_VALIDATION_SCHEMA || validation.status !== 'valid' || validation.allRequiredExecuted !== true) return { status: 'rejected', reason: 'rebuild-v2-validation-not-green' };
  if (validation.transactionId !== materialized.transactionId) return { status: 'rejected', reason: 'rebuild-v2-validation-transaction-mismatch' };
  if (!rebuildIdentityMatches(validation, materialized)) return { status: 'rejected', reason: 'rebuild-v2-validation-identity-mismatch' };
  if (validation.outputHash !== materialized.outputHash) return { status: 'rejected', reason: 'rebuild-v2-validation-output-mismatch' };
  if (validation.outputIdentity !== materialized.outputIdentity) return { status: 'rejected', reason: 'rebuild-v2-validation-output-identity-mismatch' };
  if (JSON.stringify(validation.requiredValidators) !== JSON.stringify(materialized.requiredValidators)) return { status: 'rejected', reason: 'rebuild-v2-validation-validator-set-mismatch' };
  if (!validationIdentityValid(validation)) return { status: 'rejected', reason: 'rebuild-v2-validation-not-green' };
  try {
    if (hashBytes(materialized.bytes) !== materialized.outputHash) return { status: 'rejected', reason: 'rebuild-v2-materialization-output-tampered' };
  } catch (error) {
    return { status: 'rejected', reason: 'rebuild-v2-materialization-output-invalid', detail: String(error?.message || error) };
  }
  const discoveryRequired = validation.requiredValidators.includes(DISCOVERY_VALIDATOR);
  if (discoveryRequired) {
    if (validation.discovery?.comparison?.ok !== true) return { status: 'rejected', reason: 'rebuild-v2-discovery-validation-not-green' };
    if (!isCanonicalAtomicPublicationProvider(options.atomicPromote)) {
      return { status: 'not-published', reason: 'rebuild-v2-canonical-atomic-publication-required', outputHash: materialized.outputHash };
    }
  }
  if (typeof options.atomicPromote !== 'function') return { status: 'not-published', reason: 'rebuild-v2-atomic-promotion-required', outputHash: materialized.outputHash };
  try {
    // The promoter receives a detached copy. A publication adapter must not be
    // able to mutate the validated temporary output after its identity is fixed.
    const result = await options.atomicPromote(materialized.bytes.slice(), { materialized, validation });
    if (!result || result.atomic !== true || result.committed !== true) return { status: 'rejected', reason: 'rebuild-v2-publication-not-atomic' };
    const protocol = result.protocol;
    if (typeof protocol !== 'string' || !ATOMIC_PUBLICATION_PROTOCOLS.has(protocol)) return { status: 'rejected', reason: 'rebuild-v2-publication-protocol-invalid' };
    if (result.publicationIdentity != null && typeof result.publicationIdentity !== 'string') return { status: 'rejected', reason: 'rebuild-v2-publication-identity-invalid' };
    const publicationIdentity = typeof result.publicationIdentity === 'string' ? result.publicationIdentity.trim() : '';
    if (!publicationIdentity) return { status: 'rejected', reason: 'rebuild-v2-publication-identity-required' };
    if (result.transactionId == null || result.outputHash == null || result.outputIdentity == null) return { status: 'rejected', reason: 'rebuild-v2-publication-identity-incomplete' };
    if (typeof result.transactionId !== 'string' || typeof result.outputHash !== 'string' || typeof result.outputIdentity !== 'string') return { status: 'rejected', reason: 'rebuild-v2-publication-identity-invalid' };
    if (result.transactionId !== materialized.transactionId) return { status: 'rejected', reason: 'rebuild-v2-publication-transaction-mismatch' };
    if (result.outputHash !== materialized.outputHash) return { status: 'rejected', reason: 'rebuild-v2-publication-output-mismatch' };
    const outputIdentity = canonicalOutputIdentity(materialized.transactionId, materialized.outputHash);
    if (result.outputIdentity !== outputIdentity) return { status: 'rejected', reason: 'rebuild-v2-publication-output-identity-mismatch' };
    for (const field of ['binaryId', 'format', 'architecture', 'loaderVersion', 'sourceHash']) {
      if (field in result) {
        const observed = result[field];
        if (typeof observed !== 'string') return { status: 'rejected', reason: 'rebuild-v2-publication-identity-invalid' };
        const expected = materialized[field];
        if ((field === 'sourceHash' ? observed.toLowerCase() : observed) !== (field === 'sourceHash' ? String(expected).toLowerCase() : String(expected))) {
          return { status: 'rejected', reason: 'rebuild-v2-publication-identity-mismatch' };
        }
      }
    }
    const authority = isCanonicalAtomicPublicationProvider(options.atomicPromote)
      ? 'trusted-atomic-publication'
      : 'untrusted-atomic-promotion';
    const publication = deepFreeze({
      status: 'published',
      atomic: true,
      committed: true,
      protocol,
      transactionId: materialized.transactionId,
      outputHash: materialized.outputHash,
      outputIdentity,
      publicationIdentity,
      authority,
      result: clone(result),
    });
    if (authority === 'trusted-atomic-publication') TRUSTED_ATOMIC_PUBLICATION_RECEIPTS.add(publication);
    return publication;
  } catch (error) {
    return { status: 'rejected', reason: 'rebuild-v2-publication-failed', detail: String(error?.message || error) };
  }
}

/**
 * @param {{
 *   transaction?: Record<string, any>,
 *   validation?: Record<string, any>,
 *   publication?: Record<string, any>,
 *   proof?: {
 *     atomicInterruptionTest?: boolean,
 *     exactHead?: boolean,
 *     formatSpecificValidatorTests?: boolean,
 *     negativeValidatorTest?: boolean,
 *     realFixture?: boolean,
 *     realFixtureEvidence?: boolean,
 *     staleIdentityTest?: boolean,
 *     truncationTest?: boolean,
 *     wrongIdentityTest?: boolean,
 *     [key: string]: unknown,
 *   },
 *   profileProof?: Record<string, any>|null,
 *   expectedCommitSha?: string|null,
 *   expectedTreeSha?: string|null,
 * }} [options]
 */
export function rebuildProfileSupport({ transaction, validation, publication, proof = {}, profileProof = null, expectedCommitSha = null, expectedTreeSha = null } = {}) {
  const requiredCount = transaction?.requiredValidators?.length || 0;
  const executedCount = validation?.validators?.filter((item) => item.executed === true && item.status === 'passed').length || 0;
  const f6Denominator = evaluateF6RebuildDenominator({ transaction, validation, publication, proof });
  const expectedProfiles = FORMAT_PROFILES[transaction?.format] || [];
  const itemId = transaction?.format ? `S2-F6-${String(transaction.format).toUpperCase()}` : null;
  const formatCoverageComplete = itemId != null && isValidatedStage2CapabilityProof(profileProof, { itemId, profileIds: expectedProfiles });
  const formatProfileIds = formatCoverageComplete ? sorted(profileProof.profileIds) : [];
  const expectedCommit = String(expectedCommitSha || '').toLowerCase();
  const expectedTree = String(expectedTreeSha || '').toLowerCase();
  const exactCandidateIdentity = /^[0-9a-f]{40}$/.test(expectedCommit)
    && /^[0-9a-f]{40}$/.test(expectedTree)
    && profileProof?.commitSha === expectedCommit
    && profileProof?.treeSha === expectedTree;
  const outputIdentity = transaction?.transactionId && validation?.outputHash
    ? canonicalOutputIdentity(transaction.transactionId, validation.outputHash)
    : null;
  const exact = transaction?.schemaVersion === REBUILD_TRANSACTION_SCHEMA
    && transactionIdentityValid(transaction)
    && validation?.schemaVersion === REBUILD_VALIDATION_SCHEMA
    && validationIdentityValid(validation)
    && validation.status === 'valid'
    && validation.allRequiredExecuted === true
    && executedCount === requiredCount
    && validation.transactionId === transaction.transactionId
    && rebuildIdentityMatches(validation, transaction)
    && validation.sourceHash === transaction.sourceHash
    && JSON.stringify(validation.requiredValidators) === JSON.stringify(transaction.requiredValidators)
    && validation.outputIdentity === outputIdentity
    && publication?.status === 'published'
    && isValidatedAtomicPublicationReceipt(publication)
    && publication.atomic === true
    && publication.committed === true
    && publication.transactionId === transaction.transactionId
    && publication.outputHash === validation.outputHash
    && publication.outputIdentity === outputIdentity
    && ATOMIC_PUBLICATION_PROTOCOLS.has(publication.protocol)
    && !!publication.publicationIdentity
    && transaction.requiredValidators.includes('loader-reparse')
    && transaction.requiredValidators.includes('independent-differential')
    && proof.exactHead === true
    && proof.negativeValidatorTest === true
    && proof.staleIdentityTest === true
    && proof.formatSpecificValidatorTests === true
    && proof.atomicInterruptionTest === true
    && proof.realFixture === true
    && f6Denominator.status === 'closed'
    && formatCoverageComplete
    && exactCandidateIdentity;
  const result = deepFreeze({
    format: transaction?.format || null,
    architecture: transaction?.architecture || null,
    operationClass: transaction?.sizeDelta === 0 ? 'same-size' : transaction?.sizeDelta > 0 ? 'growth' : 'shrink',
    requiredValidatorCount: requiredCount,
    executedValidatorCount: executedCount,
    formatProfileIds,
    formatCoverageComplete,
    f6Denominator,
    outputIdentity,
    status: exact ? 'supported-for-exact-rebuild-profile' : 'unsupported',
    authority: exact ? 'L4-validated-atomic-publication' : 'L3-plan-only',
  });
  if (exact) VALID_REBUILD_PROFILE_SUPPORT.add(result);
  return result;
}

export function isValidatedRebuildProfileSupport(value) {
  return !!value && VALID_REBUILD_PROFILE_SUPPORT.has(value) && value.status === 'supported-for-exact-rebuild-profile';
}
