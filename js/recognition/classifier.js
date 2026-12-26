import { getEngineMode, recordFallback } from '../core/hex-engine-bridge.js';
import { runAutoBatch, autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { symbolOrder } from '../analysis/auto-structure-wasm.js';
import { rankCandidateBatch } from '../analysis/rank-wasm.js';
import { canonicalFingerprintAddress, fingerprintFunction, projectSymbolFingerprint, symbolHashes } from '../fingerprint/index.js';
export const FUNCTION_CLASSES = Object.freeze(['APPLICATION','SYSTEM','RUNTIME','SDK','LIBRARY','GENERATED','UNKNOWN']);

const RUNTIME_IMPORTS = [/^_?objc_/, /^_?swift_/, /^_?dyld_/, /^_?__?cxa_/, /^_?pthread_/, /^_?malloc$/, /^_?free$/, /^il2cpp_/, /^mono_/];
const GENERATED = [/\bthunk\b/i, /^outlined(?: function)?\b/i, /block_invoke/i, /partial apply/i, /witness thunk/i, /metadata accessor/i, /@plt$/i, /^__stub_helper/i, /^j_/, /^___cxx_global_var_init/i, /^il2cpp_codegen_/i, /^_?\$s.*T[aoWm]$/];
const RUNTIME_NAMES = [/^_?(?:objc_|swift_|dyld_|__?cxa_|pthread_|il2cpp_(?!codegen_)|mono_|_?ZNSt|_?ZSt)/i, /^(?:std::|System\.|mscorlib\.|UnityEngine\.)/];

function libraryBasename(value) {
  const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!text) return '';
  return text.slice(text.lastIndexOf('/') + 1);
}

const APPLE_SYSTEM_FRAMEWORKS = [
  'Foundation', 'CoreFoundation', 'UIKit', 'AppKit', 'CoreGraphics', 'QuartzCore',
  'Security', 'CFNetwork', 'AVFoundation', 'AVFAudio', 'CoreAudio', 'AudioToolbox',
  'CoreData', 'CoreMedia', 'CoreVideo', 'CoreText', 'CoreImage', 'CoreLocation',
  'CoreMotion', 'CoreServices', 'Metal', 'MetalKit', 'SpriteKit', 'SceneKit',
  'GameKit', 'StoreKit', 'WebKit', 'SystemConfiguration', 'ImageIO', 'Accelerate',
  'SwiftUI', 'Combine', 'CloudKit', 'UserNotifications', 'CryptoKit', 'IOKit',
  'OpenGLES', 'GLKit',
].join('|');
const APPLE_FRAMEWORK_BASE_RE = new RegExp(`^(?:${APPLE_SYSTEM_FRAMEWORKS})$`, 'i');
const APPLE_FRAMEWORK_PATH_RE = new RegExp(`(?:^|/)(${APPLE_SYSTEM_FRAMEWORKS})\\.framework/(?:Versions/[A-Za-z0-9._-]+/)?\\1$`, 'i');

function isAppleSystemLibrary(value) {
  const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const base = libraryBasename(text);
  /* #5438: macOS keeps every framework binary under
     <Name>.framework/Versions/<V>/<Name> (otool -L output), so the version
     segment must not disqualify canonical Apple frameworks; \1 enforces
     that the framework bundle name and binary name match. */
  if (APPLE_FRAMEWORK_BASE_RE.test(base)) {
    return APPLE_FRAMEWORK_PATH_RE.test(text) || !text.includes('/');
  }
  if (/^libobjc(?:\.A)?\.dylib$/i.test(base)) return true;
  // Accept canonical Darwin libSystem names such as libSystem.B.dylib and
  // libsystem_kernel.dylib without restoring the old loose substring match.
  if (/^libsystem(?:(?:\.[a-z0-9]+)|(?:_[a-z0-9]+))?\.dylib$/i.test(base)) return true;
  if (/^libc\+\+(?:abi)?(?:\.[0-9]+)?\.dylib$/i.test(base)) return true;
  if (/^libdispatch\.dylib$/i.test(base)) return true;
  if (/^libswift[a-z0-9_]*\.dylib$/i.test(base)) return true;
  if (/^(?:libc|libm|libdl|libpthread|librt|libstdc\+\+|libgcc_s|libart)\.so(?:\.\d+)*$/i.test(base)) return true;
  if (/^(?:kernel32|ntdll|user32|advapi32|ucrtbase|msvcrt|vcruntime\d+)\.dll$/i.test(base)) return true;
  return false;
}

function boundedConfidence(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function vendorConfidenceOf(vendor) {
  const v = vendor?.confidence;
  if (typeof v === 'number') return boundedConfidence(v);
  if (v === 'high') return 0.85;
  if (v === 'medium') return 0.6;
  if (v === 'low') return 0.3;
  return 0;
}

function classifyFingerprint(fp, context = {}) {
  const evidence = [];
  const signature = context.signature?.classification && FUNCTION_CLASSES.includes(context.signature.classification) ? context.signature : null;
  const signatureConfidence = boundedConfidence(signature?.confidence ?? 0);
  const signatureExact = signature?.exact === true || ['exact','normalized-identical'].includes(signature?.identity);
  if (signature && signatureExact && signatureConfidence >= 0.9) {
    return { classification:signature.classification, confidence:signatureConfidence, evidence:['signature:'+(signature.library||signature.name||'known')], hardSuppress:true };
  }
  const name = fp.name || '';
  if (signature) evidence.push('signature-hint:' + (signature.library || signature.name || signature.classification));
  if (context.owningLibrary && isAppleSystemLibrary(context.owningLibrary)) return { classification:'SYSTEM', confidence:0.92, evidence:['system-library:' + context.owningLibrary], hardSuppress:true };
  if (GENERATED.some((rx) => rx.test(name))) return { classification:'GENERATED', confidence:0.9, evidence:['compiler-generated-name'], hardSuppress:true };
  if (RUNTIME_NAMES.some((rx) => rx.test(name))) return { classification:'RUNTIME', confidence:0.88, evidence:['runtime-symbol-name'], hardSuppress:true };
  const runtimeImports = fp.imports.filter((x) => RUNTIME_IMPORTS.some((rx) => rx.test(String(x))));
  const vendorConfidence = vendorConfidenceOf(context.vendor);
  if (context.vendor && vendorConfidence >= 0.8) {
    const classification = FUNCTION_CLASSES.includes(context.vendor.classification) ? context.vendor.classification : context.vendor.kind === 'runtime' ? 'RUNTIME' : context.vendor.kind === 'library' ? 'LIBRARY' : 'SDK';
    return { classification, confidence: vendorConfidence, evidence: context.vendor.evidence || [], hardSuppress:true };
  }
  let appScore = 0;
  if (fp.objc.class && !context.vendor) { appScore += 0.24; evidence.push('custom-objc-type'); }
  if (fp.swift.typeDescriptor && !context.vendor) { appScore += 0.24; evidence.push('custom-swift-type'); }
  if (fp.strings.some((s) => context.appStrings?.has?.(s))) { appScore += 0.18; evidence.push('app-specific-string'); }
  if (fp.semantic.writes.length) { appScore += 0.16; evidence.push('state-writes'); }
  if (context.calledFromApplication) { appScore += 0.16; evidence.push('application-entry-path'); }
  if (context.notKnownVendor) { appScore += 0.14; evidence.push('not-known-vendor'); }
  if (runtimeImports.length) evidence.push('uses-runtime-api');
  if (appScore >= 0.38) return { classification:'APPLICATION', confidence:Math.min(0.95,0.5+appScore/2), evidence, hardSuppress:false };
  if (signature) return { classification:signature.classification, confidence:Math.min(0.79,Math.max(0.35,signatureConfidence)), evidence, hardSuppress:false };
  return { classification:'UNKNOWN', confidence:0.35, evidence, hardSuppress:false };
}

export function classifyFunction(input = {}, context = {}) {
  return classifyFingerprint(fingerprintFunction(input), context);
}

function scoreFingerprint(fp, cls, context = {}) {
  let score = cls.classification === 'APPLICATION' ? 0.45 : cls.classification === 'UNKNOWN' ? 0.2 : 0;
  if (context.notKnownVendor) score += 0.12;
  if (fp.objc.class || fp.swift.typeDescriptor) score += 0.1;
  if (fp.semantic.writes.length || fp.fieldAccessShape.length) score += 0.12;
  if (fp.strings.some((s) => context.appStrings?.has?.(s))) score += 0.1;
  if (context.calledFromApplication) score += 0.08;
  const penalties = { SYSTEM:0.7, RUNTIME:0.7, SDK:0.65, LIBRARY:0.65, GENERATED:0.75 };
  const hard = cls.hardSuppress === true && cls.confidence >= 0.8;
  score -= hard ? (Object.hasOwn(penalties, cls.classification) ? penalties[cls.classification] : 0) : (['SYSTEM','RUNTIME','SDK','LIBRARY','GENERATED'].includes(cls.classification) ? 0.08 * Math.max(0,Math.min(1,cls.confidence || 0)) : 0);
  if (vendorConfidenceOf(context.vendor) >= 0.8 && cls.classification !== 'APPLICATION') score -= 0.15;
  return Math.max(0, Math.min(1, score));
}

export function applicationCodeScore(input = {}, context = {}) {
  const fp = fingerprintFunction(input);
  const cls = classifyFingerprint(fp, context);
  return scoreFingerprint(fp, cls, context);
}

const SUBSYSTEM_RULES = {
  UI: { strings: [/button|view|screen|menu|dialog|label/i], calls: [/ui(view|button|label)|presentview|layout/i] },
  network: { strings: [/https?:|api\.|socket|request|response/i], calls: [/urlsession|http|socket|connect|(?<!objc_msg)send|recv/i] },
  persistence: { strings: [/database|sqlite|save|load|preferences|keychain/i], calls: [/sqlite|write|serialize|deserialize|userdefaults|keychain/i, /(?:^|[_:\s])[fp]?[Rr]ead(?:[A-Z_:\]\(\s]|$)/] },
  gameplay: { strings: [/player|enemy|battle|stage|damage|attack/i], calls: [/update|tick|physics|collision/i] },
  'economy/reward': { strings: [/coin(?!cid)|gem(?!ent)|reward|currency|purchase|gacha|\bxp\b|experience/i], calls: [/purchase|reward|inventory|wallet/i] },
  'security/integrity': { strings: [/integrity|jailbreak|tamper|signature|checksum|receipt/i], calls: [/seccode|crypto|hash|verify|attest/i] },
  ads: { strings: [/rewarded.?ad|interstitial|admob|applovin|ironsource|unityads/i], calls: [/loadad|showad|adrequest/i] },
  analytics: { strings: [/analytics|event|telemetry|firebase|appsflyer|adjust(?:sdk|\.com|attribution)/i], calls: [/logevent|track|telemetry/i] },
  crypto: { strings: [/aes[-_]?\d*|sha[-_]?\d+|hmac|chacha|\brsa\b|cipher|decrypt|encrypt|secret[_-]?key/i], calls: [/cccrypt|evp_|aes_|sha\d+_|hmac|chacha|cipher|encrypt|decrypt/i] },
  serialization: { strings: [/protobuf|flatbuffers|msgpack|json|base64|zlib/i], calls: [/parsefrom|serializeto|tojson|fromjson|base64|inflate|deflate/i] },
};
function discoverSubsystemsFromFingerprint(fp) {
  const hayStrings = fp.strings;
  const hayCalls = fp.name ? [fp.name, ...fp.calls, ...fp.imports] : [...fp.calls, ...fp.imports];
  const out = [];
  for (const [name, rule] of Object.entries(SUBSYSTEM_RULES)) {
    const stringHits = hayStrings.filter((s) => rule.strings.some((rx) => rx.test(s)));
    const callHits = hayCalls.filter((s) => rule.calls.some((rx) => rx.test(s)));
    const semanticHit = name === 'economy/reward' && (stringHits.length > 0 || callHits.length > 0) && fp.semantic.writes.length > 0 && fp.semantic.thresholds.length > 0;
    const independent = Number(stringHits.length > 0) + Number(callHits.length > 0) + Number(semanticHit);
    if (!independent) continue;
    const confidence = independent >= 2 ? Math.min(0.92, 0.6 + 0.12 * independent) : 0.48;
    out.push({ subsystem: name, confidence, inferred: true, evidence: [...stringHits.slice(0,3), ...callHits.slice(0,3), ...(semanticHit ? ['semantic-write-threshold'] : [])] });
  }
  return out.sort((a,b) => b.confidence - a.confidence);
}

export function discoverSubsystems(input = {}) {
  return discoverSubsystemsFromFingerprint(fingerprintFunction(input));
}

export function clusterFunctions(functions = []) {
  const groups = new Map();
  for (const raw of functions) {
    const fp = fingerprintFunction(raw);
    const cls = classifyFingerprint(fp, raw.context || {});
    const subs = discoverSubsystemsFromFingerprint(fp);
    const suppressed = ['SYSTEM','RUNTIME','SDK','LIBRARY','GENERATED'].includes(cls.classification) && cls.hardSuppress === true && cls.confidence >= 0.8;
    const safeSize = typeof fp.size === 'number' && Number.isFinite(fp.size) && fp.size > 0 ? fp.size : 1;
    const key = suppressed ? `class:${cls.classification}` : subs[0]?.confidence >= 0.6 ? `sub:${subs[0].subsystem}` : fp.cfgHash ? `cfg:${fp.cfgHash}` : cls.classification === 'APPLICATION' ? 'class:APPLICATION' : `unknown:size:${Math.floor(Math.log2(Math.max(1,safeSize)))}`;
    let group = groups.get(key); if (!group) groups.set(key, group = { key, classification: cls.classification, subsystem: subs[0]?.subsystem || null, functions: [] });
    group.functions.push(fp);
  }
  return [...groups.values()].sort((a,b) => b.functions.length - a.functions.length);
}

const MAX_RECOGNITION_BYTES = 1024 * 1024;
const RECOGNITION_ROW_BYTES = 24;

function rankIndividual(row, context) {
  row.classification = classifyFingerprint(row.function, context);
  row.score = scoreFingerprint(row.function, row.classification, context);
  return row;
}

// REG-RECOGNITION-EVIDENCE. Native masks already encode precedence
// and suppression. Only the resolver's ordered public labels are shared.
const evidenceLabels = ['custom-objc-type','custom-swift-type','state-writes','application-entry-path',
  'not-known-vendor','uses-runtime-api','compiler-generated-name','runtime-symbol-name'];
function recognitionEvidence(mask) {
  return evidenceLabels.filter((_,i) => mask & (1<<i));
}

function rankFingerprintBatch(batch, bytes, strict) {
  const result = runAutoBatch('auto_recognition', 'hex_auto_recognition', bytes, (recognize, buffer, ptr) => {
    const n = batch.length;
    const words = new Uint32Array(buffer,ptr,6*n), numbers = new Float64Array(buffer,ptr,3*n);
    const text = new Uint16Array(buffer,ptr+24*n,(bytes-24*n)/2);
    let pos = 0;
    for (let i = 0; i < n; ++i) {
      const { name, flags } = batch[i];
      words[6*i] = flags;
      words[6*i+1] = name.length;
      for (let j = 0; j < name.length; ++j) text[pos++] = name.charCodeAt(j);
    }
    if (recognize(ptr, bytes, n | 0x80000000) !== 0) return null;
    for (let i = 0; i < n; ++i) {
      const { row } = batch[i];
      const id = words[6*i], classification = FUNCTION_CLASSES[id], mask = words[6*i+1];
      const confidence = numbers[3*i+1], score = numbers[3*i+2];
      if (![0,2,5,6].includes(id) || mask > 255 || !(confidence >= 0 && confidence <= 1 && score >= 0 && score <= 1)) return null;
      row.classification = { classification, confidence, evidence:recognitionEvidence(mask), hardSuppress:!!(mask & 192) };
      row.score = score;
    }
    return true;
  });
  if (!result) {
    if (strict) autoWasmRequired('auto_recognition', 'hex_auto_recognition');
    for (const { row, flags } of batch) {
      rankIndividual(row, { calledFromApplication:!!(flags & 16), notKnownVendor:!!(flags & 32) });
    }
  }
}

/**
 * @param {object[]} [functions]
 * @param {(fn: object, index: number) => { calledFromApplication?: boolean, notKnownVendor?: boolean, [key: string]: unknown }} [contextFor]
 */
export function rankApplicationFunctions(functions = [], contextFor = () => ({}), strict = false) {
  const native = getEngineMode() !== 'js';
  const batch = [];
  let bytes = 0;
  const rows = functions.map((fn, index) => {
    const context = contextFor(fn, index);
    const fp = fingerprintFunction(fn);
    const row = { function:fp, index, score:0, classification:null };
    // REG-RECOGNITION-BATCH: keep externally supplied authority and
    // observable lookups (e.g. appStrings.has) in their original order.
    // Snapshot ordinary inputs before the next call to contextFor.
    if (!native || !context || typeof context !== 'object' ||
        'vendor' in context || 'signature' in context || 'owningLibrary' in context || 'appStrings' in context ||
        Object.getOwnPropertyDescriptor(context, 'notKnownVendor')?.get ||
        Object.getOwnPropertyDescriptor(context, 'calledFromApplication')?.get) {
      if (strict) autoWasmRequired('auto_recognition', 'hex_auto_recognition');
      return rankIndividual(row, context);
    }
    const name = fp.name || '';
    if (typeof name !== 'string' || name.length > (MAX_RECOGNITION_BYTES - RECOGNITION_ROW_BYTES) / 2) {
      recordFallback('auto_recognition:name_domain');
      if (strict) autoWasmRequired('auto_recognition', 'hex_auto_recognition');
      return rankIndividual(row, context);
    }
    const size = RECOGNITION_ROW_BYTES + name.length * 2;
    const flags = (fp.objc.class ? 1 : 0) | (fp.swift.typeDescriptor ? 2 : 0) |
      (fp.semantic.writes.length ? 4 : 0) | (fp.fieldAccessShape.length ? 8 : 0) |
      (context.calledFromApplication ? 16 : 0) | (context.notKnownVendor ? 32 : 0);
    const runtimeImport = fp.imports.length && fp.imports.some(x => RUNTIME_IMPORTS.some(rx => rx.test(String(x))));
    if (batch.length === 8192 || bytes + size > MAX_RECOGNITION_BYTES) {
      rankFingerprintBatch(batch, bytes, strict);
      batch.length = 0;
      bytes = 0;
    }
    batch.push({ row, name, flags:flags | (runtimeImport ? 64 : 0) });
    bytes += size;
    return row;
  });
  if (batch.length) rankFingerprintBatch(batch, bytes, strict);

  return orderRankings(rows, native, strict);
}

function orderRankings(rows, native, strict) {
  // A 500k-function image exceeds scratch if sorted as individual rows.
  // The default signals yield only a handful of distinct scores. Rank
  // those scores once and keep input order for ties across all batches.
  if (native && rows.length > 1) {
    const groups = new Map();
    for (let i = 0; i < rows.length; ++i) {
      const row = rows[i];
      if (strict && !row) autoWasmRequired('auto_recognition', 'hex_auto_recognition');
      if (!row) return rows.sort((a,b) => b.score - a.score);
      let group = groups.get(row.score);
      if (!group) {
        if ((groups.size + 1) * 24 > MAX_RECOGNITION_BYTES) {
          if (strict) autoWasmRequired('auto_recognition', 'hex_auto_recognition');
          return rows.sort((a,b) => b.score - a.score);
        }
        groups.set(row.score, group = { score:row.score, addr:BigInt(i), rows:[] });
      }
      group.rows.push(row);
    }
    const order = rankCandidateBatch([...groups.values()]);
    if (order) {
      let pos = 0;
      for (const group of order) for (const row of group.rows) rows[pos++] = row;
      return rows;
    }
  }
  if (strict) {
    if (rows.length <= 1) return rows;
    autoWasmRequired('auto_recognition', 'hex_auto_rank_candidates');
  }
  return rows.sort((a,b) => b.score - a.score);
}

export function classificationMetrics(results = []) {
  const total = results.length || 1;
  const counts = Object.fromEntries(FUNCTION_CLASSES.map((x) => [x, 0]));
  for (const item of results) { const c = item.classification?.classification || item.classification || 'UNKNOWN'; if (Object.hasOwn(counts, c)) counts[c]++; }
  const suppressed = counts.SYSTEM + counts.RUNTIME + counts.SDK + counts.LIBRARY + counts.GENERATED;
  return { total: results.length, counts, librarySuppressionRate: suppressed / total, applicationCodeReduction: suppressed / total, applicationVisibleRate: counts.APPLICATION / total };
}


// REG-SYMBOL-STREAM (tests/wasm-auto-recognition.test.mjs): 350k functions
// previously allocated mutable arrays for every unused fingerprint. Keep
// only captured scalar inputs and the native digest until a consumer asks
// for the public record. Neither symbol lookups nor analysis run on access.
// REG-SYMBOL-DIGEST. Store the snapshot on the existing plain object, preserving
// Object.prototype, its enumerable accessor, and Object.freeze semantics.
// This avoids a separate WeakMap entry per symbol and retains no page data.
class SymbolSnapshot extends class { constructor(record) { return record; } } {
  #snapshot;
  constructor(record, snapshot) { super(record); this.#snapshot = snapshot; }

  get fingerprint() {
    const s = this.#snapshot;
    if (!Object.hasOwn(s, 'value')) {
      const hash = typeof s.hash === 'bigint' ? s.hash.toString(16).padStart(16,'0') : s.hash;
      s.value = projectSymbolFingerprint(s,hash);
    }
    return s.value;
  }
  set fingerprint(value) {
    if (Object.isFrozen(this)) throw new TypeError('read-only fingerprint');
    if (#snapshot in this) this.#snapshot = {value};
    else new SymbolSnapshot(this,{value});
  }
}
const fingerprintProperty = Object.getOwnPropertyDescriptor(SymbolSnapshot.prototype,'fingerprint');
fingerprintProperty.enumerable = true;

export function autoSymbolWindows(rows) {
  symbolBatches(rows, false, () => true);
}

export function recognizeSymbols(rows, isCurrent) {
  const scores = new Float64Array(rows.length);
  if (!symbolBatches(rows, true, isCurrent, scores)) return null;
  if (rows.length < 2) return rows;
  const order = symbolOrder(scores);
  const result = new Array(rows.length);
  for (let i = 0; i < rows.length; ++i) result[i] = rows[order[i]];
  return result;
}

function symbolBatches(rows, classify, isCurrent, scores) {
  const domain = classify ? 'auto_recognize_symbols' : 'auto_symbol_windows';
  const operation = 'hex_' + domain;
  const paletteSize = classify ? 28 * 24 : 0;
  for (let start = 0; start < rows.length;) {
    if (!isCurrent()) return false;
    // Snapshot provider properties before borrowing shared memory. Names
    // are immutable, so write their UTF-16 units directly into the lease.
    const inputs = [];
    let bytes = paletteSize, ownerBytes = 0;
    while (start + inputs.length < rows.length && inputs.length < 8192) {
      const row = rows[start + inputs.length];
      const name = row.name || null;
      if (name && typeof name !== 'string') autoWasmRequired(domain,operation);
      const width = 24 + 2*(name?.length || 0);
      if (bytes + width > 2097152) break;
      const owners = row.ownerCount ?? 0;
      const address = canonicalFingerprintAddress(row.address);
      const end = canonicalFingerprintAddress(row.windowEnd ?? 0n);
      // REG-SYMBOL-PALETTE / REG-SYMBOL-STREAM: 2**64+7 must not
      // become end 7, nor may 2**32+1 owners become a unique owner.
      if (address == null || address < 0n || address > 0xffffffffffffffffn ||
          end < 0n || end > (1n << 64n) ||
          !Number.isInteger(owners) || owners < 0 || owners > 0xffffffff) autoWasmRequired(domain,operation);
      // REG-WINDOW-COLUMNS (wasm-auto-recognition.test.mjs). The owner
      // can be edited after ranking. Capture the class used by the digest.
      const className = classify ? row.objc?.class : null;
      // REG-SYMBOL-DIGEST. Keep the original page boundary and getter
      // order even for very long names and classes with custom toJSON.
      // Such pages still use the native JSON scalar batch after the lease.
      if (className) ownerBytes += typeof className === 'string' && className.length <= 4095
        ? 2*className.length : Infinity;
      inputs.push({address,end,name,owners,className});
      bytes += width;
    }
    const n = inputs.length;
    if (!n) autoWasmRequired(domain,operation);
    const fused = classify && bytes + ownerBytes <= 2097152;
    if (fused) bytes += ownerBytes;
    const metadata = [], palette = Object.create(null);
    requireAutoBatch(domain,operation,bytes,(run,buffer,ptr) => {
      const header = new BigUint64Array(buffer,ptr,3*n);
      const words = new Uint32Array(buffer,ptr,6*n+paletteSize/4);
      const textStart = 24*n+paletteSize;
      const text = new Uint16Array(buffer,ptr+textStart,(bytes-textStart)/2);
      let pos = 0;
      for (let i=0; i<n; ++i) {
        const {address,end,name,owners,className} = inputs[i];
        header[3*i] = address;
        header[3*i+1] = end;
        // REG-SYMBOL-EXCLUSIVE. The bounded UTF-16 length leaves bit
        // 31 available for the exclusive upper-address carry.
        const owner = fused && className ? className.length : 0;
        words[6*i+4] = (name?.length ?? 0) | (owner<<19) | (end === 1n<<64n ? 0x80000000 : 0);
        words[6*i+5] = owners;
        if (name) for (let j=0; j<name.length; ++j) text[pos++] = name.charCodeAt(j);
        for (let j=0; j<owner; ++j) text[pos++] = className.charCodeAt(j);
      }
      if (run(ptr,bytes,n | (fused ? 0xe0000000 : classify ? 0xf0000000 : 0)) !== 0) return null;
      const numbers = new Float64Array(buffer,ptr,3*n+paletteSize/8);
      for (let i=0; i<n; ++i) {
        const {address,name,className} = inputs[i];
        const size = classify ? numbers[3*i] : Number(header[3*i]);
        const length = words[6*i+2];
        const swift = length ? {typeDescriptor:name.slice(0,length)} : null;
        if (!classify) {
          inputs[i] = {size,swift,unique:!!header[3*i+2]};
          continue;
        }
        const slot = words[6*i+3], index = slot & 31;
        if (slot >= 64 || index >= 28 || !(size >= 0 && size <= 2**64)) return null;
        if (!palette[index]) {
          const classification = FUNCTION_CLASSES[words[6*(n+index)]], mask = words[6*(n+index)+1];
          const confidence = numbers[3*(n+index)+1], score = numbers[3*(n+index)+2];
          if (!classification || mask > 255 || !(confidence >= 0 && confidence <= 1 && score >= 0 && score <= 1)) return null;
          palette[index] = {classification,reasons:recognitionEvidence(mask),confidence,score};
        }
        const {classification,reasons,confidence,score} = palette[index];
        scores[start+i] = score;
        const objc = (index & 1) ? {class:className} : null;
        const hash = fused && (slot & 32) ? header[3*i+2] : null;
        const snapshot = {address,name,size,objc,swift,hash};
        if (!fused && (slot & 32)) metadata.push(snapshot);
        const record = {address,name,originalName:name,score,classification,confidence,evidence:reasons.slice()};
        new SymbolSnapshot(record,snapshot);
        Object.defineProperty(record,'fingerprint',fingerprintProperty);
        record.knowledge = null;
        record.knowledgeConfidence = 0;
        record.knowledgeSourceId = null;
        inputs[i] = record;
      }
      return true;
    });
    if (metadata.length) symbolHashes(metadata).forEach((hash,i) => { metadata[i].hash = hash; });
    for (let i=0; i<n; ++i) {
      if (classify) rows[start+i] = inputs[i];
      else {
        const row = rows[start+i], {size,swift,unique} = inputs[i];
        row.size = size;
        if (swift) row.swift = swift;
        if (!unique && row.objc?.class) row.objc = {};
        delete row.windowEnd;
        delete row.ownerCount;
      }
    }
    start += n;
  }
  return isCurrent();
}
