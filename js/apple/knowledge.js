import { deepFreeze } from '../core/identity/index.js';
import { machOImageAuthority } from '../binary/macho-core.js';
import {
  SWIFT_PROVIDER_ID,
  SWIFT_PROVIDER_VERSION,
  probeCanonicalSwiftMetadata,
} from '../metadata/swift.js';
import {
  OBJC_PROVIDER_ID,
  OBJC_PROVIDER_VERSION,
  probeCanonicalObjcMetadata,
} from '../metadata/objc.js';
import { sanitizePointer } from '../objc-legacy.js';
import {
  APPLE_CODE_SIGNATURE_SCHEMA,
  CODE_DIRECTORY_VERSIONS,
  CSMAGIC_DETACHED_SIGNATURE,
  CSMAGIC_EMBEDDED_SIGNATURE,
  assessAppleSigningImpact,
  malformedAppleCodeSignature,
  parseAppleCodeSignature,
} from './code-signature.js';
import {
  DYLD_CACHE_MAPPING_SIZE,
  DYLD_SHARED_CACHE_SCHEMA,
  SUPPORTED_CACHE_ARCHITECTURES,
  authoritativeDyldSharedCacheBase,
  dyldCacheAuthority,
  nonEmptyIdentity,
  parseDyldSharedCache,
  uniqueReasons,
} from './dyld-cache.js';

export {
  APPLE_CODE_SIGNATURE_SCHEMA,
  DYLD_SHARED_CACHE_SCHEMA,
  parseDyldSharedCache,
  authoritativeDyldSharedCacheBase,
  dyldCacheAuthority,
  malformedAppleCodeSignature,
  parseAppleCodeSignature,
  assessAppleSigningImpact,
};

export const APPLE_KNOWLEDGE_SCHEMA = 'hex-apple-knowledge/v1';
export const APPLE_KNOWLEDGE_PROVIDER_ID = 'apple.knowledge';
export const APPLE_KNOWLEDGE_PROVIDER_VERSION = '1.0.0';
export const APPLE_KNOWLEDGE_MATRIX_VERSION = '2026.09';

const FAILURE_CELL_STATUSES = new Set(['partial', 'unsupported', 'malformed', 'ambiguous', 'unknown']);
const APPLE_KNOWLEDGE_CELLS = Object.freeze(['dyldCache', 'chainedFixups', 'swift', 'objc', 'pointerAuthentication', 'codeSigning']);
const ISSUED_APPLE_KNOWLEDGE = new WeakSet();
const ISSUED_LANGUAGE_RESULTS = new WeakMap();

export const APPLE_KNOWLEDGE_FORMAT_MATRIX = deepFreeze({
  version: APPLE_KNOWLEDGE_MATRIX_VERSION,
  dyldCache: { headers: ['dyld_v1'], architectures: [...SUPPORTED_CACHE_ARCHITECTURES].sort(), mappingRecordBytes: DYLD_CACHE_MAPPING_SIZE },
  chainedFixups: {
    versions: [0],
    importFormats: [1, 2, 3],
    symbolPoolFormats: [0],
    pointerFormats: [1, 2, 3, 4, 5, 6, 7, 9, 10, 12],
    authenticatedPointerFormats: [1, 7, 9, 10, 12],
  },
  swift: { providerId: 'metadata.swift', providerVersions: [SWIFT_PROVIDER_VERSION], abiFamilies: ['swift-5'] },
  objc: { providerId: 'metadata.objc', providerVersions: [OBJC_PROVIDER_VERSION], runtimeFamilies: ['objc-2.0'] },
  codeSigning: {
    superBlobMagics: [CSMAGIC_EMBEDDED_SIGNATURE, CSMAGIC_DETACHED_SIGNATURE],
    codeDirectoryVersions: [...CODE_DIRECTORY_VERSIONS],
    validityAuthority: 'external-only',
  },
});

/** Derive and execute an exact built-in provider from parser-issued image evidence. */
export async function probeAppleLanguageMetadata(image, ecosystem) {
  const imageAuthority = machOImageAuthority(image);
  if (!imageAuthority) throw new TypeError('apple-language-image-unissued');
  if (ecosystem !== 'swift' && ecosystem !== 'objc') throw new TypeError('apple-language-ecosystem-invalid');
  const binaryIdentity = imageAuthority.binaryIdentity;
  const architecture = imageAuthority.architecture;
  const sections = imageAuthority.sections;
  const metadataSource = imageAuthority.createMetadataSource();
  const relevantSections = sections.filter((section) => ecosystem === 'swift'
    ? section.name.includes('swift5') || section.name.includes('sw5')
    : section.name.includes('objc_') || section.name.includes('__OBJC'));
  const sourceComplete = imageAuthority.sourceComplete === true
    && metadataSource !== null
    && imageAuthority.machoMetadata?.complete === true
    && imageAuthority.codeSignatureCommandsComplete === true
    && imageAuthority.contentMatches();
  const common = {
    readAt: metadataSource?.readAt ?? null,
    sections,
    binaryIdentity,
    architecture,
    platform: imageAuthority.platform,
  };
  const expectedProviderId = ecosystem === 'swift' ? SWIFT_PROVIDER_ID : OBJC_PROVIDER_ID;
  const expectedProviderVersion = ecosystem === 'swift' ? SWIFT_PROVIDER_VERSION : OBJC_PROVIDER_VERSION;
  let objcPointerFormat = null;
  let objcResolvePointer = null;
  if (ecosystem === 'objc') {
    const chainedSites = Array.isArray(imageAuthority.chainedSites) ? imageAuthority.chainedSites : [];
    const formats = [...new Set(chainedSites.map((s) => s?.pointerFormat).filter((f) => Number.isInteger(f)))];
    if (formats.length === 1) objcPointerFormat = formats[0];
    if (chainedSites.length > 0) {
      const siteByAddress = new Map();
      for (const site of chainedSites) {
        if (site?.address == null) continue;
        const key = BigInt(site.address).toString();
        if (!siteByAddress.has(key)) siteByAddress.set(key, site);
        else siteByAddress.set(key, null);
      }
      objcResolvePointer = (raw, context = {}) => {
        if (context?.address != null) {
          const site = siteByAddress.get(BigInt(context.address).toString());
          if (site && site.raw === BigInt(raw)) {
            return site.semantics === 'rebase' ? (site.target ?? null) : null;
          }
        }
        return sanitizePointer(
          BigInt(raw),
          context?.imageBase ?? imageAuthority.imageBase ?? null,
          objcPointerFormat,
        );
      };
    }
  }
  const result = ecosystem === 'swift'
    ? await probeCanonicalSwiftMetadata(common)
    : await probeCanonicalObjcMetadata({
      ...common,
      options: {
        imageBase: imageAuthority.imageBase,
        ...(objcPointerFormat != null ? { pointerFormat: objcPointerFormat } : {}),
        ...(objcResolvePointer ? { resolvePointer: objcResolvePointer } : {}),
        runtimeSections: {
          architecture,
          ...(objcResolvePointer ? { resolvePointer: objcResolvePointer } : {}),
          executableRanges: imageAuthority.segments
            .filter((segment) => segment.perms.execute)
            .map((segment) => ({ vmAddr: segment.address, size: segment.size })),
        },
      },
    });
  if (!result || typeof result !== 'object'
    || result.providerId !== expectedProviderId
    || result.providerVersion !== expectedProviderVersion
    || result.identity?.binaryIdentity !== binaryIdentity
    || result.identity?.architecture !== architecture) {
    throw new TypeError('apple-language-result-binding-invalid');
  }
  const contentMatches = imageAuthority.contentMatches();
  ISSUED_LANGUAGE_RESULTS.set(result, Object.freeze({
    binaryIdentity,
    architecture,
    image,
    ecosystem,
    sourceComplete: sourceComplete && contentMatches,
    declaredPresent: relevantSections.length > 0,
  }));
  return result;
}

function cell(status, version, evidence, reasons = [], complete = status === 'supported' || status === 'absent') {
  return { status, version: version ?? null, complete: !!complete, reasons: uniqueReasons(reasons), evidence: evidence ?? {} };
}

function languageCell(result, expectedProviderId, expectedProviderVersion, binding, matrixAuthoritative, image) {
  if (!result) return cell('unknown', null, {}, ['provider-evidence-missing'], false);
  const issued = ISSUED_LANGUAGE_RESULTS.get(result);
  if (!issued) return cell('malformed', null, {}, ['provider-result-unissued'], false);
  if (!matrixAuthoritative || issued.image !== image || issued.binaryIdentity !== binding.binaryIdentity || issued.architecture !== binding.architecture) {
    return cell('partial', result.providerVersion ?? null, {}, ['provider-result-binding-mismatch'], false);
  }
  if (issued.sourceComplete !== true) return cell('partial', result.providerVersion ?? null, {}, ['provider-source-incomplete'], false);
  if (result.providerId !== expectedProviderId || typeof result.providerVersion !== 'string' || !result.providerVersion) {
    return cell('malformed', result.providerVersion ?? null, {
      providerId: result.providerId ?? null,
      providerVersion: result.providerVersion ?? null,
      identity: result.identity ?? null,
      authoritative: false,
      completeness: result.completeness ?? null,
      counts: result.counts ?? {},
      sections: result.sections ?? [],
    }, [`provider-identity-mismatch:${expectedProviderId}`], false);
  }
  if (result.providerVersion !== expectedProviderVersion) {
    return cell('unsupported', result.providerVersion, {
      providerId: result.providerId,
      providerVersion: result.providerVersion,
      identity: result.identity ?? null,
      authoritative: false,
      completeness: result.completeness ?? null,
      counts: result.counts ?? {},
      sections: result.sections ?? [],
    }, [`provider-version-unsupported:${result.providerVersion}`], false);
  }
  const verdict = result.identity?.verdict ?? 'identity-unavailable';
  let status = 'partial';
  if (verdict === 'unsupported') status = 'unsupported';
  else if (verdict === 'malformed' || verdict === 'identity-mismatch') status = 'malformed';
  else if (verdict === 'ambiguous') status = 'ambiguous';
  else if (verdict === 'identity-unavailable' && result.completeness?.present !== true && issued.declaredPresent !== true) status = 'absent';
  else if (verdict === 'matched-authoritative' && result.authoritative === true && result.completeness?.complete === true) status = 'supported';
  const reasons = [...(result.completeness?.reasons || []), ...(result.diagnostics || [])];
  if (issued.declaredPresent === true && result.completeness?.present !== true) reasons.push('provider-declared-section-not-parsed');
  if (status !== 'supported' && status !== 'absent') reasons.push(`provider-verdict:${verdict}`);
  return cell(status, result.providerVersion ?? null, {
    providerId: result.providerId ?? null,
    providerVersion: result.providerVersion ?? null,
    identity: result.identity ?? null,
    authoritative: result.authoritative === true,
    completeness: result.completeness ?? null,
    counts: result.counts ?? {},
    sections: result.sections ?? [],
  }, reasons, status === 'supported' || status === 'absent');
}

export function buildAppleKnowledge({ image = null, binaryIdentity = null, sliceIdentity = null, swift = null, objc = null, dyldCache = null, mutations = [] } = {}) {
  const imageAuthority = machOImageAuthority(image);
  const requestedBinaryIdentity = binaryIdentity == null ? imageAuthority?.binaryIdentity ?? null : nonEmptyIdentity(binaryIdentity);
  const requestedSliceIdentity = sliceIdentity == null ? imageAuthority?.sliceIdentity ?? null : nonEmptyIdentity(sliceIdentity);
  const identityAuthoritative = !!imageAuthority
    && imageAuthority.binaryIdentity !== null
    && imageAuthority.sliceIdentity !== null
    && imageAuthority.binaryIdentity === requestedBinaryIdentity
    && imageAuthority.sliceIdentity === requestedSliceIdentity
    && imageAuthority.contentMatches();
  const cacheBindingAuthority = dyldCache ? dyldCacheAuthority(dyldCache) : null;
  const identity = {
    binaryIdentity: requestedBinaryIdentity,
    sliceIdentity: requestedSliceIdentity,
    architecture: imageAuthority?.architecture ?? cacheBindingAuthority?.architecture ?? null,
    platform: 'apple',
    buildVersion: imageAuthority?.buildVersion ?? null,
    fileOffset: imageAuthority?.fileOffset ?? null,
    fileSize: imageAuthority?.fileSize ?? null,
    authoritative: identityAuthoritative,
  };
  const binding = {
    binaryIdentity: requestedBinaryIdentity,
    sliceIdentity: requestedSliceIdentity,
    architecture: identity.architecture,
  };
  const cacheIssued = !!cacheBindingAuthority;
  const imageCacheAuthority = imageAuthority?.dyldCache === dyldCache && imageAuthority.dyldCacheBinding
    ? { ...imageAuthority.dyldCacheBinding, architecture: imageAuthority.architecture }
    : null;
  // An issued cache is not enough to bind it to an issued image: only the
  // parser-private image/cache association can authorize this cell.
  const cacheBinding = imageAuthority ? imageCacheAuthority ?? {} : binding;
  const cacheCell = !dyldCache
    ? cell('unknown', null, {}, ['dyld-cache-evidence-missing'], false)
    : !cacheIssued
      ? cell('malformed', null, {}, ['dyld-cache-evidence-unissued'], false)
      : authoritativeDyldSharedCacheBase(dyldCache, cacheBinding) == null
        ? cell(dyldCache.status === 'supported' ? 'partial' : dyldCache.status, 'dyld_v1', dyldCache, [...(dyldCache.reasons || []), 'dyld-cache-binding-unverified'], false)
        : cell('supported', 'dyld_v1', dyldCache, dyldCache.reasons, true);
  const machoComplete = imageAuthority?.machoMetadata?.complete === true
    && imageAuthority?.codeSignatureCommandsComplete === true;
  const chained = imageAuthority?.chainedFixups ?? null;
  const sites = imageAuthority?.chainedSites ?? [];
  let chainedStatus = !identityAuthoritative ? 'unknown' : machoComplete ? 'absent' : 'partial';
  if (identityAuthoritative && chained) {
    if (chained.version !== 0) chainedStatus = 'unsupported';
    else if (chained.partialReason === 'invalid-or-truncated-payload') chainedStatus = 'malformed';
    else chainedStatus = machoComplete && chained.complete === true && chained.importsComplete !== false && chained.bindingSitesComplete !== false ? 'supported' : 'partial';
  }
  const chainedReasons = [
    !identityAuthoritative ? 'mach-o-image-or-binding-unverified' : null,
    !machoComplete && identityAuthoritative ? 'mach-o-metadata-incomplete' : null,
    chained?.partialReason,
    chained?.importsPartialReason,
    ...(chained?.bindingSiteReasons || []),
  ];
  for (const format of chained?.unsupportedPointerFormats || []) chainedReasons.push(`unsupported-pointer-format:${format}`);
  const chainedCell = cell(chainedStatus, chained?.version ?? null, { metadata: chained, sites }, chainedReasons, chainedStatus === 'supported' || chainedStatus === 'absent');
  const authenticatedSites = sites.filter((site) => site.authenticated);
  let pacStatus = chainedCell.complete ? (authenticatedSites.length ? 'supported' : 'absent') : 'partial';
  const pacReasons = [];
  if (!chainedCell.complete) pacReasons.push('chained-fixup-coverage-incomplete');
  if (authenticatedSites.some((site) => !site.authentication)) { pacStatus = 'malformed'; pacReasons.push('authentication-fields-missing'); }
  if (authenticatedSites.length && identity.architecture !== 'arm64e') { pacStatus = 'ambiguous'; pacReasons.push('authenticated-pointer-on-non-arm64e-slice'); }
  const pacCell = cell(pacStatus, authenticatedSites.length ? 'arm64e-chained-auth/v1' : null, {
    sites: authenticatedSites,
    cryptographicValidation: 'not-performed',
  }, pacReasons, pacStatus === 'supported' || pacStatus === 'absent');
  const signature = imageAuthority?.codeSignature ?? null;
  let signatureStatus = !identityAuthoritative ? 'unknown' : !machoComplete ? 'partial' : 'absent';
  if (identityAuthoritative && signature) {
    if (signature.status === 'structurally-valid' && machoComplete) signatureStatus = 'supported';
    else if (signature.status === 'unsupported') signatureStatus = 'unsupported';
    else if (signature.status === 'malformed') signatureStatus = 'malformed';
    else if (signature.status === 'partial') signatureStatus = 'partial';
    else if (signature.status === 'absent' && machoComplete) signatureStatus = 'absent';
    else signatureStatus = 'partial';
  }
  const signingReasons = [
    ...(signature?.reasons || []),
    !identityAuthoritative ? 'mach-o-image-or-binding-unverified' : null,
    !machoComplete && identityAuthoritative ? 'mach-o-metadata-incomplete' : null,
  ];
  const signingCell = cell(signatureStatus, signature?.codeDirectories?.map((item) => item.version).join(',') || null, {
    structure: signature,
    consequence: assessAppleSigningImpact(signature, mutations),
    validity: 'unknown',
    authoritativeValidation: null,
  }, signingReasons, signatureStatus === 'supported' || signatureStatus === 'absent');
  const cells = {
    dyldCache: cacheCell,
    chainedFixups: chainedCell,
    swift: languageCell(swift, SWIFT_PROVIDER_ID, SWIFT_PROVIDER_VERSION, binding, identityAuthoritative, image),
    objc: languageCell(objc, OBJC_PROVIDER_ID, OBJC_PROVIDER_VERSION, binding, identityAuthoritative, image),
    pointerAuthentication: pacCell,
    codeSigning: signingCell,
  };
  const reasons = [];
  if (!identity.authoritative) reasons.push('binary-or-slice-identity-missing');
  for (const [name, value] of Object.entries(cells)) {
    if (FAILURE_CELL_STATUSES.has(value.status)) for (const reason of value.reasons.length ? value.reasons : [value.status]) reasons.push(`${name}:${reason}`);
  }
  const result = {
    schema: APPLE_KNOWLEDGE_SCHEMA,
    matrixVersion: APPLE_KNOWLEDGE_MATRIX_VERSION,
    formatMatrix: APPLE_KNOWLEDGE_FORMAT_MATRIX,
    provider: { id: APPLE_KNOWLEDGE_PROVIDER_ID, version: APPLE_KNOWLEDGE_PROVIDER_VERSION },
    identity,
    cells,
    complete: identity.authoritative && Object.values(cells).every((value) => value.complete),
    reasons: uniqueReasons(reasons),
  };
  const issued = deepFreeze(result);
  ISSUED_APPLE_KNOWLEDGE.add(issued);
  return issued;
}

function canonicalJsonValue(value) {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('apple-knowledge-non-finite-number');
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJsonValue(value[key])]));
  throw new TypeError('apple-knowledge-value-not-serializable');
}

function reviveBigInts(value) {
  if (Array.isArray(value)) return value.map(reviveBigInts);
  if (!value || typeof value !== 'object') return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === '$bigint') {
    if (typeof value.$bigint !== 'string' || !/^-?(?:0|[1-9][0-9]*)$/.test(value.$bigint)) throw new TypeError('apple-knowledge-bigint-tag-invalid');
    return BigInt(value.$bigint);
  }
  return Object.fromEntries(keys.map((key) => [key, reviveBigInts(value[key])]));
}

export function serializeAppleKnowledge(result) {
  if (!result || result.schema !== APPLE_KNOWLEDGE_SCHEMA || !ISSUED_APPLE_KNOWLEDGE.has(result)) {
    throw new TypeError('apple-knowledge-schema-invalid');
  }
  const cells = Object.fromEntries(APPLE_KNOWLEDGE_CELLS.map((name) => {
    const source = result.cells[name];
    return [name, cell('unknown', source.version, source.evidence, [
      ...source.reasons,
      'serialized-evidence-requires-source-reparse',
    ], false)];
  }));
  const serialized = {
    schema: APPLE_KNOWLEDGE_SCHEMA,
    matrixVersion: APPLE_KNOWLEDGE_MATRIX_VERSION,
    formatMatrix: APPLE_KNOWLEDGE_FORMAT_MATRIX,
    provider: { id: APPLE_KNOWLEDGE_PROVIDER_ID, version: APPLE_KNOWLEDGE_PROVIDER_VERSION },
    identity: { ...result.identity, authoritative: false },
    cells,
    complete: false,
    reasons: uniqueReasons([...result.reasons, 'serialized-evidence-requires-source-reparse']),
    serializedEvidence: { authority: 'untrusted', assertedComplete: result.complete },
  };
  return JSON.stringify(canonicalJsonValue(serialized));
}

function serializedCell(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('apple-knowledge-contract-invalid');
  const allowedStatuses = new Set(['supported', 'absent', 'partial', 'unsupported', 'malformed', 'ambiguous', 'unknown']);
  if (!allowedStatuses.has(value.status)
      || (value.version != null && typeof value.version !== 'string' && !Number.isSafeInteger(value.version))
      || typeof value.complete !== 'boolean'
      || value.complete !== (value.status === 'supported' || value.status === 'absent')
      || !Array.isArray(value.reasons)
      || value.reasons.some((reason) => typeof reason !== 'string' || !reason)
      || !value.evidence || typeof value.evidence !== 'object' || Array.isArray(value.evidence)) {
    throw new TypeError('apple-knowledge-contract-invalid');
  }
  if (name === 'codeSigning'
      && (value.evidence.validity !== 'unknown' || value.evidence.authoritativeValidation !== null)) {
    throw new TypeError('apple-knowledge-contract-invalid');
  }
  return value;
}

export function parseSerializedAppleKnowledge(text) {
  if (typeof text !== 'string') throw new TypeError('apple-knowledge-serialized-text-required');
  let parsed;
  try { parsed = reviveBigInts(JSON.parse(text)); }
  catch (error) { throw new TypeError(`apple-knowledge-serialized-invalid:${error.message}`); }
  if (!parsed || parsed.schema !== APPLE_KNOWLEDGE_SCHEMA
    || parsed.matrixVersion !== APPLE_KNOWLEDGE_MATRIX_VERSION
    || JSON.stringify(canonicalJsonValue(parsed.formatMatrix)) !== JSON.stringify(canonicalJsonValue(APPLE_KNOWLEDGE_FORMAT_MATRIX))
    || parsed.provider?.id !== APPLE_KNOWLEDGE_PROVIDER_ID
    || parsed.provider?.version !== APPLE_KNOWLEDGE_PROVIDER_VERSION
    || !parsed.identity || !parsed.cells || typeof parsed.complete !== 'boolean'
    || typeof parsed.identity.authoritative !== 'boolean'
    || Object.keys(parsed.cells).sort().join('\0') !== [...APPLE_KNOWLEDGE_CELLS].sort().join('\0')) {
    throw new TypeError('apple-knowledge-contract-invalid');
  }
  const sourceCells = Object.fromEntries(APPLE_KNOWLEDGE_CELLS.map((name) => [name, serializedCell(parsed.cells[name], name)]));
  const assertedComplete = parsed.identity.authoritative && Object.values(sourceCells).every((value) => value.complete);
  if (parsed.complete !== assertedComplete
      || parsed.complete !== false
      || parsed.identity.authoritative !== false
      || parsed.serializedEvidence?.authority !== 'untrusted'
      || typeof parsed.serializedEvidence?.assertedComplete !== 'boolean'
      || Object.values(sourceCells).some((value) => value.status !== 'unknown' || value.complete !== false)) {
    throw new TypeError('apple-knowledge-contract-invalid');
  }

  // A JSON payload has no private/module identity and carries no raw Mach-O
  // bytes from which completeness can be rederived. Preserve its candidate
  // evidence for inspection, but withdraw every authority-bearing verdict.
  const cells = Object.fromEntries(APPLE_KNOWLEDGE_CELLS.map((name) => {
    const source = sourceCells[name];
    return [name, cell('unknown', source.version, source.evidence, [
      ...source.reasons,
      'serialized-evidence-requires-source-reparse',
    ], false)];
  }));
  return deepFreeze({
    schema: APPLE_KNOWLEDGE_SCHEMA,
    matrixVersion: APPLE_KNOWLEDGE_MATRIX_VERSION,
    formatMatrix: APPLE_KNOWLEDGE_FORMAT_MATRIX,
    provider: { id: APPLE_KNOWLEDGE_PROVIDER_ID, version: APPLE_KNOWLEDGE_PROVIDER_VERSION },
    identity: { ...parsed.identity, authoritative: false },
    cells,
    complete: false,
    reasons: uniqueReasons([
      ...(Array.isArray(parsed.reasons) ? parsed.reasons.filter((reason) => typeof reason === 'string') : []),
      'serialized-evidence-requires-source-reparse',
    ]),
    serializedEvidence: { authority: 'untrusted', assertedComplete: parsed.serializedEvidence.assertedComplete },
  });
}
