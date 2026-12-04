import { buildObjcRuntimeIndex, cleanClassName, classifyObjcRuntimeCall, isObjcMsgSendSymbol, objcMessage } from './objc-runtime.js';
import { buildSelectorIndex, resolveSelectorStub } from './selector-stubs.js';
import { buildSwiftRuntimeIndex, classifySwiftRuntimeCall, resolveSwiftDispatch, swiftCallingConvention, formatSwiftCall } from '../swift.js';
import { classifyLanguageRuntimeCall } from '../metadata/index.js';
import { canonicalAddress } from '../core/identity/index.js';

export function runtimeOriginForSymbol(name) {
  const n = typeof name === 'string' ? name : '';
  if (/^_?\$[sS]/.test(n) || /^_?swift_/.test(n)) return 'swift';
  // Keep the broad objc_ family for the other runtime helpers, but do not let
  // malformed objc_msgSend-prefixed user symbols bypass the anchored entry
  // point grammar in isObjcMsgSendSymbol().
  if (/^[+-]\[/.test(n)
    || (/^_?objc_/.test(n) && !/^_?objc_msgSend/.test(n))
    || isObjcMsgSendSymbol(n)) return 'objc';
  if (/^runtime\./.test(n) || /^go:/.test(n)) return 'go';
  // `std::` is the C++ standard library namespace too, so it is ambiguous with
  // Rust's demangled `std::...`. Rust legacy symbols are distinguishable by
  // their symbol-name hash (`17h<16 hex>E`, `h<16 hex>E`, or the toolchain
  // style `::h<16 hex>`), so a `std::` form without any hash falls through to
  // the C++/C verdicts below instead of being pinned as Rust.
  if (/^core::/.test(n) || /^alloc::/.test(n) || /^_?rust_/.test(n) || /^_R/.test(n)
    || /^_ZN.*17h[0-9a-f]{16}E/.test(n)
    || (/^std::/.test(n) && /(?:17h|h)[0-9a-f]{16}E?(@)?$|::h[0-9a-f]{16}$/.test(n))) return 'rust';
  if (/^__?Z|^_Z/.test(n)) return 'cpp';
  return n ? 'c' : 'unknown';
}

export function buildAppleRuntimeIndex({ objc = null, swift = null, selectorRefs = [], selectorStubs = [], fixups = [] } = {}) {
  return {
    objc: objc && objc.runtime === 'objc' && objc.methodsBySelector ? objc : buildObjcRuntimeIndex(objc || {}),
    swift: swift && swift.runtime === 'swift' && swift.typesByName ? swift : buildSwiftRuntimeIndex(swift || {}),
    selectors: buildSelectorIndex({ selectorRefs, stubs: selectorStubs, fixups }),
    runtime: 'mixed',
  };
}

export function classifyRuntimeCall(name) {
  const symbol = typeof name === 'string' ? name : '';
  return classifyObjcRuntimeCall(symbol)
    || classifySwiftRuntimeCall(symbol)
    || classifyLanguageRuntimeCall(symbol)
    || { runtime: runtimeOriginForSymbol(symbol), noise: false, category: 'call', name: symbol };
}

/** Suppress only well-known compiler/runtime bookkeeping, retaining expert evidence. */
export function shouldFoldRuntimeCall(name, opts = {}) {
  if (opts.expert === true) return false;
  const c = classifyRuntimeCall(name);
  return !!c.noise;
}

function objcImpAddressKey(address) {
  try { return BigInt(canonicalAddress(address)).toString(); }
  catch { return null; }
}

/** Resolve an Objective-C IMP/function pointer without pretending duplicate IMPs are unique. */
export function resolveObjcIMP(objcIndex, address, { receiverType = null, selector = null, classMethod = null } = {}) {
  if (!objcIndex || address == null) return { resolved: null, candidates: [], confidence: 0 };
  const addressKey = objcImpAddressKey(address);
  if (addressKey == null) return { resolved: null, candidates: [], confidence: 0 };
  let candidates = (objcIndex.methodsByIMP?.get(addressKey) || []).slice();
  if (selector) candidates = candidates.filter((m) => m.selector === selector);
  if (classMethod != null) {
    if (typeof classMethod !== 'boolean') return { resolved: null, candidates: [], confidence: 0 };
    candidates = candidates.filter((m) => m.classMethod === classMethod);
  }
  if (receiverType != null) {
    if (typeof receiverType !== 'string') return { resolved: null, candidates: [], confidence: 0 };
    // Canonical class identity: the dispatch path normalizes spellings like
    // 'class Foo', '@"Foo"', whitespace and pointer suffixes via
    // cleanClassName(); the direct IMP path must accept the same equivalences
    // or equal-type receivers resolve to zero candidates (#5649).
    const type = cleanClassName(receiverType);
    if (!type) return { resolved: null, candidates: [], confidence: 0 };
    const chain = new Set();
    let cur = type;
    let hierarchyComplete = true;
    const classCount = Number.isSafeInteger(objcIndex.classes?.size) && objcIndex.classes.size >= 0 ? objcIndex.classes.size : 0;
    let remaining = classCount + 1;
    while (cur && remaining-- > 0 && !chain.has(cur)) {
      chain.add(cur);
      const cls = objcIndex.classes?.get(cur);
      if (!cls) { hierarchyComplete = false; break; }
      cur = cls.superName || null;
    }
    if (cur) hierarchyComplete = false;
    if (!hierarchyComplete) {
      return {
        resolved: null,
        candidates,
        confidence: candidates.length ? 0.55 : 0,
        reason: candidates.length
          ? 'receiver class hierarchy is unavailable or incomplete; IMP candidates are inconclusive'
          : 'IMP not found in parsed metadata',
        partial: true,
      };
    }
    candidates = candidates.filter((m) => chain.has(m.className));
  }
  const metadataComplete = objcIndex.completeness?.complete === true;
  const unique = metadataComplete && candidates.length === 1 ? candidates[0] : null;
  return {
    resolved: unique,
    candidates,
    confidence: unique ? 0.98 : candidates.length ? 0.55 : 0,
    reason: unique
      ? 'unique IMP in complete Objective-C metadata'
      : candidates.length
        ? (metadataComplete ? 'IMP is shared by multiple methods' : 'Objective-C runtime metadata is partial; IMP identity is not globally unique')
        : 'IMP not found in parsed metadata',
    partial: !metadataComplete,
  };
}

export function resolveAppleCall(index, call = {}) {
  const name = typeof call.name === 'string'
    ? call.name
    : typeof call.symbol === 'string'
      ? call.symbol
      : '';
  let origin = typeof call.runtime === 'string' && call.runtime
    ? call.runtime
    : runtimeOriginForSymbol(name);
  const explicitSelector = typeof call.selector === 'string' && call.selector.length > 0 ? call.selector : null;
  const indirectTarget = call.impTarget ?? call.functionPointer ?? ((call.kind === 'imp' || call.kind === 'function-pointer') ? call.target : null);
  const imp = indirectTarget != null ? resolveObjcIMP(index?.objc, indirectTarget, {
    receiverType: call.receiverType,
    selector: explicitSelector,
    classMethod: call.classMethod,
  }) : null;
  if (origin === 'unknown' && imp?.candidates?.length) origin = 'objc';

  // ObjC IMP evidence is origin inference for unknown origins only (the guard
  // above): an explicit call.runtime (swift/rust/c, …) stays authoritative
  // even when the numeric target happens to match a known IMP address.
  //
  // #5631: Objective-C origin is not itself selector-dispatch authority.
  // Resolve selector-stub evidence first and enter the message path only for a
  // real msgSend entry point, a canonical primitive selector, a selector stub
  // that actually resolved, IMP candidates, or an explicit message-call kind.
  // Structured/coercible selector/stub inputs must not steal a known direct
  // target merely because they are non-null.
  let selectorResolution = null;
  if (!explicitSelector && call.stubAddress != null && index?.selectors) {
    selectorResolution = resolveSelectorStub({ address: call.stubAddress, symbol: name, selectorIndex: index.selectors, selectorFor: call.selectorFor });
  }
  const selector = explicitSelector || selectorResolution?.selector || null;
  const msgSendEntry = isObjcMsgSendSymbol(name);
  const explicitMessage = call.kind === 'message';
  const hasDispatchEvidence = msgSendEntry || explicitMessage || selector != null
    || (selectorResolution?.candidates?.length ?? 0) > 0 || (imp?.candidates?.length ?? 0) > 0;
  if ((origin === 'objc' || msgSendEntry || explicitMessage) && hasDispatchEvidence) {
    if (imp && !msgSendEntry && (imp.candidates?.length || (call.classMethod != null && !explicitMessage && selector == null && !(selectorResolution?.candidates?.length > 0)) || (call.classMethod != null && (call.kind === 'imp' || call.kind === 'function-pointer')))) {
      let text = null;
      if (imp.resolved) {
        if (call.style === 'c') {
          const clean = (s) => String(s || '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
          const cls = clean(imp.resolved.className) || 'Obj';
          const sel = clean(imp.resolved.selector) || 'imp';
          text = `objc_${imp.resolved.classMethod ? 'cls' : 'inst'}_${cls}_${sel}`;
        } else {
          text = `${imp.resolved.classMethod ? '+' : '-'}[${imp.resolved.className} ${imp.resolved.selector}]`;
        }
      }
      return {
        runtime: 'objc', kind: 'imp', imp,
        resolved: imp.resolved,
        candidates: imp.candidates,
        text,
      };
    }
    const defaultCallee = /objc_msgSendSuper2/.test(name) ? 'objc_msgSendSuper2' : 'objc_msgSend';
    const message = selector ? objcMessage(index?.objc, {
      receiver: call.receiver || 'receiver', receiverType: call.receiverType || null,
      selector, args: call.args || [], classMethod: !!call.classMethod,
      protocols: call.protocols || null,
      style: call.style || 'objc',
      callee: call.callee || defaultCallee,
    }) : null;
    return { runtime: 'objc', kind: 'message', message, selectorResolution, resolved: message?.dispatch?.resolved || null, candidates: message?.dispatch?.candidates || selectorResolution?.candidates || [] };
  }
  if (origin === 'swift') {
    const dispatch = resolveSwiftDispatch(index?.swift, call);
    const cc = swiftCallingConvention({ name, mangled: call.mangled || name, metadata: call.metadata, attributes: call.callingConvention });
    return { runtime: 'swift', kind: dispatch.kind, dispatch, callingConvention: cc, text: formatSwiftCall(name, call.args || [], cc), resolved: dispatch.resolved, candidates: dispatch.candidates };
  }
  return { runtime: origin, kind: call.target != null ? (call.kind || 'direct') : 'indirect', resolved: call.target != null ? { target: call.target, name: name || null } : null, candidates: [] };
}
