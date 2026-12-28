/**
 * HEX-C3-03 — Unified Language & Runtime Metadata Module.
 *
 * Central registry, dispatch, and aggregation for Go, Rust, Swift, Objective-C and Unreal
 * metadata providers.
 */

import {
  METADATA_PROVIDER_CONTRACT_VERSION,
  METADATA_PROVIDER_SCHEMA_VERSION,
  METADATA_IDENTITY_VERDICTS,
  METADATA_RECORD_KINDS,
  createLanguageMetadataIdentity,
  createLanguageMetadataRecord,
  createLanguageMetadataPage,
  createLanguageMetadataResult,
  LanguageMetadataProvider,
  isAuthoritative,
  isLanguageRecordAuthoritative,
  applyLanguageMetadataTypesToGraph,
  languageMetadataFunctionEvidence,
} from './provider.js';

import { UnrealMetadataProvider, UNREAL_PROVIDER_ID, UNREAL_PROVIDER_VERSION } from './unreal.js';
import { GoMetadataProvider, GO_PROVIDER_ID, GO_PCLNTAB_MAGICS } from './go.js';
import { RustMetadataProvider, RUST_PROVIDER_ID, demangleRustSymbol, isRustLayoutStable, stripLegacyRustPrefix, isRustCandidateSymbol } from './rust.js';
import { SwiftMetadataProvider, SWIFT_PROVIDER_ID } from './swift.js';
import { ObjcMetadataProvider, OBJC_PROVIDER_ID } from './objc.js';

export {
  METADATA_PROVIDER_CONTRACT_VERSION,
  METADATA_PROVIDER_SCHEMA_VERSION,
  METADATA_IDENTITY_VERDICTS,
  METADATA_RECORD_KINDS,
  createLanguageMetadataIdentity,
  createLanguageMetadataRecord,
  createLanguageMetadataPage,
  createLanguageMetadataResult,
  LanguageMetadataProvider,
  isAuthoritative,
  isLanguageRecordAuthoritative,
  applyLanguageMetadataTypesToGraph,
  languageMetadataFunctionEvidence,
  UnrealMetadataProvider,
  UNREAL_PROVIDER_ID,
  UNREAL_PROVIDER_VERSION,
  GoMetadataProvider,
  GO_PROVIDER_ID,
  GO_PCLNTAB_MAGICS,
  RustMetadataProvider,
  RUST_PROVIDER_ID,
  demangleRustSymbol,
  isRustLayoutStable,
  stripLegacyRustPrefix,
  isRustCandidateSymbol,
  SwiftMetadataProvider,
  SWIFT_PROVIDER_ID,
  ObjcMetadataProvider,
  OBJC_PROVIDER_ID,
};

/**
 * Universal runtime call classifier spanning Go, Rust, Swift, and ObjC.
 */
export function classifyLanguageRuntimeCall(name) {
  const symbol = typeof name === 'string' ? name : '';
  if (!symbol) return null;

  // ObjC
  if (/^[+-]\[/.test(symbol) || /^_?objc_/.test(symbol) || /objc_msgSend/.test(symbol)) {
    const noise = /^_?objc_(retain|release|autorelease|storeStrong|loadWeak|destroyWeak)\b/.test(symbol);
    return { runtime: 'objc', noise, category: 'runtime', name: symbol };
  }

  // Swift
  if (/^_?\$[sS]/.test(symbol) || /^_?swift_/.test(symbol)) {
    const noise = /^_?swift_(retain|release|bridgeObjectRetain|bridgeObjectRelease)\b/.test(symbol);
    return { runtime: 'swift', noise, category: 'runtime', name: symbol };
  }

  // Go
  if (/^runtime\./.test(symbol) || /^go:/.test(symbol)) {
    const noise = /^runtime\.(morestack|gcWriteBarrier|newobject|mallocgc|panicIndex|slicebytetostring)\b/.test(symbol);
    return { runtime: 'go', noise, category: 'runtime', name: symbol };
  }

  // Rust. `std::` is also the C++ standard library namespace, so a bare
  // `std::` prefix is ambiguous: demangled C++ symbols like
  // `std::vector<int>::size()` would otherwise be pinned as Rust. Rust
  // legacy symbols are distinguishable by their symbol-name hash, which
  // survives demangling either as the raw `17h<16 hex>E` / `h<16 hex>E`
  // component or as the toolchain-style `::h<16 hex>` suffix. Require one of
  // those hash forms before treating a `std::`-prefixed demangled symbol as
  // Rust evidence.
  if (/^core::/.test(symbol) || /^alloc::/.test(symbol) || /^_?rust_/.test(symbol)
    || (/^std::/.test(symbol) && /(?:17h|h)[0-9a-f]{16}E?(@)?$|::h[0-9a-f]{16}$/.test(symbol))) {
    const noise = /_rust_alloc|_rust_dealloc|core::panicking|alloc::raw_vec/.test(symbol);
    return { runtime: 'rust', noise, category: 'runtime', name: symbol };
  }

  return null;
}

function safeSectionName(s) {
  if (!s || typeof s !== 'object') return '';
  if (typeof s.name === 'string') return s.name;
  if (typeof s.section === 'string') return s.section;
  if (typeof s.sectname === 'string') return s.sectname;
  return '';
}

function safeSymbolName(s) {
  if (typeof s === 'string') return s;
  if (!s || typeof s !== 'object') return '';
  if (typeof s.name === 'string') return s.name;
  if (typeof s.symbol === 'string') return s.symbol;
  return '';
}

/**
 * Parses and aggregates language metadata across all detected ecosystems.
 */
export async function parseUnifiedLanguageMetadata(context = {}, options = {}) {
  const providers = [];
  const sections = Array.isArray(context.sections)
    ? context.sections
    : (context.sections && typeof context.sections === 'object' ? Object.values(context.sections) : []);
  const symbols = Array.isArray(context.symbols) ? context.symbols : [];

  // 1. Go
  if (context.pclntabBuffer || sections.some((s) => safeSectionName(s).includes('gopclntab'))) {
    providers.push(new GoMetadataProvider({
      pclntabBuffer: context.pclntabBuffer,
      rodataBuffer: context.rodataBuffer,
      sections,
      binaryIdentity: context.binaryIdentity,
      architecture: context.architecture,
      platform: context.platform,
      options,
    }));
  }

  if (symbols.some((s) => isRustCandidateSymbol(safeSymbolName(s))) || context.commentBuffer) {
    providers.push(new RustMetadataProvider({
      symbols,
      commentBuffer: context.commentBuffer,
      sections,
      binaryIdentity: context.binaryIdentity,
      architecture: context.architecture,
      platform: context.platform,
      options,
    }));
  }

  // 3. Swift
  if (sections.some((s) => safeSectionName(s).includes('swift5') || safeSectionName(s).includes('sw5'))) {
    providers.push(new SwiftMetadataProvider({
      readAt: context.readAt,
      sections,
      binaryIdentity: context.binaryIdentity,
      architecture: context.architecture,
      platform: context.platform,
      options,
    }));
  }

  // 4. ObjC
  if (sections.some((s) => safeSectionName(s).includes('objc_') || safeSectionName(s).includes('__OBJC'))) {
    providers.push(new ObjcMetadataProvider({
      readAt: context.readAt,
      sections,
      binaryIdentity: context.binaryIdentity,
      architecture: context.architecture,
      platform: context.platform,
      options,
    }));
  }

  if (symbols.length || (Array.isArray(context.strings) && context.strings.length)) {
    providers.push(new UnrealMetadataProvider({
      symbols, strings: context.strings, binaryIdentity: context.binaryIdentity,
      architecture: context.architecture, platform: context.platform, options,
    }));
  }

  const results = [];
  for (const provider of providers) {
    try {
      const probeResult = await provider.probe();
      if (provider.id === UNREAL_PROVIDER_ID && !probeResult.completeness.present) continue;
      results.push({
        ecosystem: provider.ecosystem,
        provider,
        result: probeResult,
      });
    } catch (err) {
      results.push({
        ecosystem: provider.ecosystem,
        provider,
        result: createLanguageMetadataResult({
          providerId: provider.id,
          providerVersion: provider.version,
          ecosystem: provider.ecosystem,
          identity: createLanguageMetadataIdentity({
            verdict: 'malformed',
            providerId: provider.id,
            providerVersion: provider.version,
            ecosystem: provider.ecosystem,
            method: 'provider-probe',
            detail: String(err?.message || err),
          }),
          completeness: { present: true, declared: 0, scanned: 0, parsed: 0, complete: false, reasons: [String(err?.message || err)] },
        }),
      });
    }
  }

  return {
    results,
    ecosystems: results.map((r) => r.ecosystem),
    authoritative: results.some((r) => r.result.authoritative),
    complete: results.length > 0 && results.every((r) => r.result.completeness?.complete === true),
  };
}
