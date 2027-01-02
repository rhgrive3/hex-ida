/* Thin conflict-resistant wrapper around the exact main decompiler snapshot.
 * `decompile-base.js` remains the compatibility implementation. Canonical
 * Semantic-v2 function results can attach a presentation-only model carrying
 * the already-produced decompiler snapshot; never re-decompile that snapshot
 * through the legacy architecture path. */
import { declarationBearingSource, namedGlobalAddressPreludeText } from './decompiler/c-output-closure.js';
import { irFor } from './ir.js';
import { decompile as baseDecompile } from './decompile-base.js';
import { markUnprovenArm64WideReturn } from './analysis/arm64-wide-return-publication.js';
import { withholdUnmodeledArm64SimdConversion } from './analysis/arm64-simd-conversion-publication.js';
import { optimizeSemanticDecompilation } from './decompiler/pipeline.js';
import {
  directArm64Targets,
  getEngineMode,
  isObjcMethodSymbol,
  isWasmEngineAvailable,
  verifiedElfPointerImports,
  wasmElfLocalBssSizes,
  isObjcMsgSendStubName,
  recordFallback,
  scopedArm64CxxEvidence,
  wasmDiscoveryDecisions,
  arm64DecompileLimit,
  wasArm64DecompileRejected,
  wasmDecompileArm64Function,
  wasmDecompileX86_64Function,
} from './core/hex-engine-bridge.js';
import { recordWasmCall } from './core/wasm-telemetry.js';
import { buildRenderProvenance } from './decompiler/phase8/render-provenance.js';
import { autoWasmRequired } from './core/wasm-auto-batch.js';
import { cleanupBatchWasm, mergeLayoutsWasm, liftHintWasm, unshownWasm } from './decompiler/ida-batch-wasm.js';
import { liftReexecutableLines } from './decompiler/ida-style.js';
import { extractInferredParamStructs, mergeInferredStructLayouts } from './decompiler/ida-pointers.js';
import { displayAliases, applyWasmUserOverlay, hasOverlayWork, nativeOverlayOptions } from './decompiler/wasm-user-overlay.js';
import { blocksWithoutDirectEntry } from './expr.js';
import { knownCallSignature } from './decompiler/call-prototypes.js';
import { liftArm64ControlEffects } from './targets/architecture/arm64/effects/control.js';
import { DARWIN_SWIFT_ARM64_ABI } from './targets/abi/index.js';
import { classifyTinyFunction } from './analysis/tiny-func-classifier.js';
export { optimizeSemanticDecompilation } from './decompiler/pipeline.js';

export * from './decompile-base.js';

// Per-binary WeakMap-isolated registry for cross-function inferred struct sharing (Section 2F #3).
// Keyed by `opts.fileBytes` (Uint8Array) so separate binaries never pollute each other and GC cleanly.
const INFERRED_STRUCT_REGISTRIES = new WeakMap();

function getBinaryInferredStructRegistry(fileBytes) {
  if (fileBytes && (fileBytes instanceof Uint8Array || ArrayBuffer.isView(fileBytes))) {
    let reg = INFERRED_STRUCT_REGISTRIES.get(fileBytes);
    if (!reg) {
      reg = new Map();
      INFERRED_STRUCT_REGISTRIES.set(fileBytes, reg);
    }
    return reg;
  }
  return new Map();
}

function mergeLayouts(left,right,opts) {
  const merged=mergeLayoutsWasm(left,right,opts);
  if (merged) return merged;
  if (opts.autoWasm) autoWasmRequired('ida_merge','hex_ida_cleanup');
  return mergeInferredStructLayouts(left,right);
}

function mergeIntoStructRegistry(registry, fnKey, paramIdx, layout, opts) {
  if (!registry || !fnKey || !Number.isInteger(paramIdx) || paramIdx < 0 || !layout) return;
  let paramMap = registry.get(fnKey);
  if (!paramMap) {
    paramMap = new Map();
    registry.set(fnKey, paramMap);
  }
  const prev = paramMap.get(paramIdx);
  const merged = prev ? mergeLayouts(prev, layout, opts) : layout;
  if (merged) paramMap.set(paramIdx, merged);
}

function lookupInferredParamStructs(registry, addrHex, fnName, opts) {
  if (!registry || registry.size === 0) return null;
  const byAddr = addrHex ? registry.get(`addr:${addrHex}`) : null;
  const byName = fnName ? registry.get(`name:${fnName}`) : null;
  if (!byAddr && !byName) return null;
  const out = new Map();
  if (byAddr) {
    for (const [idx, lay] of byAddr) out.set(idx, lay);
  }
  if (byName) {
    for (const [idx, lay] of byName) {
      out.set(idx, out.has(idx) ? (mergeLayouts(out.get(idx), lay, opts) || lay) : lay);
    }
  }
  return out.size > 0 ? out : null;
}


// REG-DWARF-ARM64-RET-X0: a type spelling alone is not evidence of
// which register supplies the result. The DWARF reader proves one exact
// 4-byte range with a complete scalar prototype and a direct X0 parameter.
function witnessedArm64RetX0Overlay(words, baseAddr, arch, isArm64Ilp32, prototype, opts) {
  const witness = prototype?.dwarfRetX0;
  if (!witness || arch !== 'arm64' || isArm64Ilp32 ||
      words.length !== 1 || words[0] !== 0xd65f03c0 ||
      witness.address !== String(baseAddr) ||
      prototype.params?.length !== 1 ||
      prototype.returnType !== witness.type || prototype.params[0].type !== (witness.inputType ?? witness.type) ||
      prototype.params[0].name !== witness.paramName ||
      hasOverlayWork({ ...opts, functionPrototype: null })) return null;
  const abi = opts?.abiAdapter?.id;
  if (witness.inputType && (!opts.allowLinkedStorageDisplay || (abi && abi !== 'aapcs64'))) return null;
  if (abi && abi !== 'aapcs64' && abi !== 'darwin-arm64') return null;
  if (prototype.callingConvention || prototype.convention || prototype.cc) return null;
  const prefix = `${baseAddr}:`;
  return { notes: {
    types: new Map([[prefix + 'a1', witness.inputType ?? witness.type], [prefix + 'ret', witness.type]]),
    vars: new Map([[prefix + 'a1', witness.paramName]]),
  } };
}

function canonicalSnapshot(model) {
  const snapshot = model?.__canonicalDecompiler ?? null;
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    ...snapshot,
    lines: Array.isArray(snapshot.lines) ? snapshot.lines.map((line) => ({ ...line })) : [],
    warnings: Array.isArray(snapshot.warnings) ? snapshot.warnings.slice() : [],
    evidence: Array.isArray(snapshot.evidence) ? snapshot.evidence.slice() : [],
  };
}

function detectModelArchitecture(model, opts) {
  const raw = opts?.arch
    ?? opts?.architecture
    ?? model?.arch
    ?? model?.architecture
    ?? model?.profile?.architecture
    ?? model?.__canonicalArchitectureId
    ?? null;
  if (typeof raw === 'string' && raw.trim()) {
    const norm = raw.trim().toLowerCase();
    if (norm === 'arm64' || norm === 'aarch64') return 'arm64';
    return norm;
  }
  const insns = model?.instructions;
  if (Array.isArray(insns) && insns.length > 0) {
    const first = insns[0];
    if (typeof first?.arch === 'string' && first.arch.trim()) {
      const norm = first.arch.trim().toLowerCase();
      return norm === 'aarch64' ? 'arm64' : norm;
    }
    const dsv = String(
      opts?.decoderSemanticVersion
      ?? model?.decoderSemanticVersion
      ?? first?.decoderSemanticVersion
      ?? '',
    ).toLowerCase();
    if (dsv) {
      if (dsv.includes('arm64e')) return 'arm64e';
      if (dsv.includes('arm64_32')) return 'arm64_32';
      if (dsv.includes('arm64') || dsv.includes('aarch64')) return 'arm64';
      if (dsv.includes('x86_64') || dsv.includes('amd64')) return 'x86_64';
      if (dsv.includes('x86')) return 'x86';
      if (dsv.includes('riscv')) return 'riscv64';
      return 'unknown';
    }
    if (typeof first?.word === 'number' && Number.isFinite(first.word)) {
      return 'arm64';
    }
  }
  return 'unknown';
}

// REG-ARM64-SCRIPT-WASM (issues-454-455-script-architecture.mjs): every
// ARM64 display entry point must request the native producer, including
// scripts that bypass the query adapter.
export function arm64DisplayOptions(app, model = null) {
  const arch = String(app?.store?.get?.('architecture') || app?.store?.get?.('capability')?.architecture
    || app?.currentSlice?.()?.capability?.architecture || detectModelArchitecture(model)).trim().toLowerCase();
  return arch === 'arm64' || arch === 'aarch64' || arch === 'arm64e'
    ? { autoWasm:true, globalDataDisplay:true, allowGeneralObjcWasm:true } : {};
}

function toBigIntSafe(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

// REG-FRAME-INPUT-RPC. Use the renderer's base and word validation
// for BigInt, numeric and string addresses before resolving worker names.
export function* arm64WorkerCallTargets(insns, addr) {
  const base = toBigIntSafe(addr ?? insns[0]?.address ?? 0n);
  if (base === null || base < 0n) return;
  const words = extractArm64Words(insns);
  if (words) yield* directArm64Targets(words, base);
}

export function extractArm64Words(insns) {
  if (!Array.isArray(insns) || insns.length === 0) return null;
  const words = new Uint32Array(insns.length);
  const hasFirstAddr = insns[0]?.address != null;
  let expectedAddr = null;
  if (hasFirstAddr) {
    expectedAddr = toBigIntSafe(insns[0].address);
    if (expectedAddr === null) return null;
  }
  for (let i = 0; i < insns.length; i += 1) {
    const ins = insns[i];
    if (hasFirstAddr) {
      if (ins?.address == null) return null;
      const addr = toBigIntSafe(ins.address);
      if (addr === null || addr !== expectedAddr) return null;
      expectedAddr += 4n;
    } else if (ins?.address != null) {
      return null;
    }
    const hasWord = ins?.word !== undefined && ins?.word !== null;
    const hasRawBytes = ins?.rawBytes instanceof Uint8Array && ins.rawBytes.length === 4;
    if (hasWord) {
      if (typeof ins.word !== 'number' || !Number.isInteger(ins.word) || ins.word < 0 || ins.word > 0xFFFFFFFF) {
        return null;
      }
      const wordVal = ins.word >>> 0;
      if (hasRawBytes) {
        const b = ins.rawBytes;
        const rawVal = ((b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0);
        if (rawVal !== wordVal) return null;
      }
      words[i] = wordVal;
    } else if (hasRawBytes) {
      const b = ins.rawBytes;
      words[i] = ((b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0);
    } else {
      return null;
    }
  }
  return words;
}

function extractX86_64Bytes(insns) {
  if (!Array.isArray(insns) || insns.length === 0) return null;
  let totalBytes = 0;
  const chunks = [];
  const hasFirstAddr = insns[0]?.address != null;
  let expectedAddr = null;
  if (hasFirstAddr) {
    expectedAddr = toBigIntSafe(insns[0].address);
    if (expectedAddr === null) return null;
  }
  for (let i = 0; i < insns.length; i += 1) {
    const ins = insns[i];
    const raw = ins?.rawBytes ?? ins?.bytes;
    if (!(raw instanceof Uint8Array || Array.isArray(raw)) || raw.length === 0) return null;
    if (Array.isArray(raw)) {
      for (let j = 0; j < raw.length; j += 1) {
        const b = raw[j];
        if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
      }
    }
    if (hasFirstAddr) {
      if (ins?.address == null) return null;
      const addr = toBigIntSafe(ins.address);
      if (addr === null || addr !== expectedAddr) return null;
      expectedAddr += BigInt(raw.length);
    } else if (ins?.address != null) {
      return null;
    }
    chunks.push(raw);
    totalBytes += raw.length;
  }
  if (totalBytes === 0) return null;
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export function normalizeStackSlotAliases(inputLines, options = {}) {
  if (!Array.isArray(inputLines) || inputLines.length === 0) return inputLines;
  const getText = (line) => (typeof line === 'string' ? line : String(line?.text ?? ''));
  const native=cleanupBatchWasm(inputLines,1,options);
  if (native) return native;
  if (options?.autoWasm) autoWasmRequired('ida_aliases','hex_ida_cleanup');
  const normHex = (hex) => hex.replace(/^0+(?=[0-9A-Fa-f])/, '').toUpperCase();
  const varByHex = new Map();
  const negLocalByHex = new Map();
  const twosCompNegLocals = new Map();
  const varDeclared = new Set();

  const varIdentRe = /\b(var_([0-9A-Fa-f]+))\b/g;
  const localIdentRe = /\b(local_(p?)([0-9A-Fa-f]+))\b/g;
  const simpleDeclRe = /^\s*(?:(?:const|volatile|register|static)\s+)*(?:(?:unsigned|signed|long|short|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*)*\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*(?:\/\/.*)?$/;

  const transformCodeOutsideLiteralsAndComments = (text, fn, stateRef) => {
    let outStr = '';
    let codeStart = -1;
    let i = 0;
    const flushCode = (endIdx) => {
      if (codeStart >= 0 && endIdx > codeStart) {
        outStr += fn(text.slice(codeStart, endIdx));
      }
      codeStart = -1;
    };
    while (i < text.length) {
      const ch = text[i];
      const next = text[i + 1];
      if (stateRef.inBlockComment) {
        if (ch === '*' && next === '/') {
          outStr += '*/';
          stateRef.inBlockComment = false;
          i += 2;
          continue;
        }
        outStr += ch;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        flushCode(i);
        outStr += text.slice(i);
        i = text.length;
        break;
      }
      if (ch === '/' && next === '*') {
        flushCode(i);
        outStr += '/*';
        stateRef.inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        flushCode(i);
        const quote = ch;
        let j = i + 1;
        while (j < text.length) {
          if (text[j] === '\\' && j + 1 < text.length) { j += 2; continue; }
          if (text[j] === quote) { j += 1; break; }
          j += 1;
        }
        outStr += text.slice(i, j);
        i = j;
        continue;
      }
      if (codeStart < 0) codeStart = i;
      i += 1;
    }
    flushCode(text.length);
    return outStr;
  };

  const scanState = { inBlockComment: false };
  for (const line of inputLines) {
    const text = getText(line);
    transformCodeOutsideLiteralsAndComments(text, (codeSeg) => {
      let m;
      varIdentRe.lastIndex = 0;
      while ((m = varIdentRe.exec(codeSeg)) !== null) {
        const hex = normHex(m[2]);
        if (!varByHex.has(hex)) varByHex.set(hex, m[1]);
      }
      localIdentRe.lastIndex = 0;
      while ((m = localIdentRe.exec(codeSeg)) !== null) {
        const full = m[1];
        const isPositivePrefix = m[2] === 'p';
        const rawHex = m[3];
        if (!isPositivePrefix) {
          const hex = normHex(rawHex);
          if (!negLocalByHex.has(hex)) negLocalByHex.set(hex, new Set());
          negLocalByHex.get(hex).add(full);
        } else if (rawHex.length === 16) {
          try {
            const val = BigInt(`0x${rawHex}`);
            if (val >= 0x8000000000000000n && val <= 0xFFFFFFFFFFFFFFFFn) {
              const magHex = normHex((0x10000000000000000n - val).toString(16));
              twosCompNegLocals.set(full, magHex);
            }
          } catch {
            // Ignore unparseable hex tokens.
          }
        }
      }
      return codeSeg;
    }, scanState);
    const dm = simpleDeclRe.exec(text);
    if (dm && /^var_[0-9A-Fa-f]+$/.test(dm[1])) {
      varDeclared.add(dm[1]);
    }
  }

  const aliasMap = new Map();
  for (const [hex, varName] of varByHex.entries()) {
    const locals = negLocalByHex.get(hex);
    if (!locals) continue;
    for (const loc of locals) {
      aliasMap.set(loc, varName);
    }
  }
  for (const [loc, magHex] of twosCompNegLocals.entries()) {
    const targetVar = varByHex.get(magHex) ?? `var_${magHex}`;
    aliasMap.set(loc, targetVar);
  }
  if (aliasMap.size === 0) return inputLines;

  const emittedVarDecls = new Set(varDeclared);
  const out = [];
  const replaceState = { inBlockComment: false };
  for (const line of inputLines) {
    const text = getText(line);
    const dm = simpleDeclRe.exec(text);
    if (dm && aliasMap.has(dm[1])) {
      const targetVar = aliasMap.get(dm[1]);
      if (emittedVarDecls.has(targetVar)) {
        continue;
      }
      emittedVarDecls.add(targetVar);
    }
    const replaced = transformCodeOutsideLiteralsAndComments(
      text,
      (codeSeg) => codeSeg.replace(/\blocal_p?[0-9A-Fa-f]+\b/g, (tok) => aliasMap.get(tok) ?? tok),
      replaceState,
    );
    if (typeof line === 'string') {
      out.push(replaced);
    } else if (line && typeof line === 'object') {
      out.push(replaced === text ? line : { ...line, text: replaced });
    } else {
      out.push(line);
    }
  }
  return out;
}

// REG-IDA-LIFT-DECISION: use the same bounded scanner for automatic output
// and the stack-frame compatibility route. Forced JS remains a parity oracle.
function liftDecision(text,options) {
  const native=liftHintWasm([text],false,options);
  if (native!=null) return native;
  if (options?.autoWasm) autoWasmRequired('ida_lift','hex_ida_cleanup');
  return (
      /^\s*(?:uint64 x\d+|double d\d+|uint128 q\d+) = /m.test(text)
      || /^[A-Za-z_][A-Za-z0-9_\s*]*?\s+[A-Za-z_][A-Za-z0-9_]*\([^)]*\)\s*\{(?:\s*\/\/.*)?$/m.test(text)
      || /\b(?:goto\s+\w+|stack_buf|local_sp_|phi_\d+|tmp_\d+|var_\w+)\b/.test(text)
    );
}

// REG-RET-ONLY-BODY (bainary-test 0x10056a320, applicationWillTerminate:):
// the whole function is `ret`, so its C is `{ }`. An empty body alone does not
// say that: `cbz x0, .; ret` prints one too, and may never return. Report the
// fact from the instruction bytes, or not at all. `ret x5` jumps elsewhere.
// Regression: tests/ui/pseudocode-quiet.test.mjs.
const ARM64_PLAIN_RETURNS = new Set([0xd65f03c0, 0xd65f0bff, 0xd65f0fff]); // ret, retaa, retab
function returnsImmediately(code, arch, opts) {
  if (arch === 'arm64' ? code.length !== 1 || !ARM64_PLAIN_RETURNS.has(code[0] >>> 0) : code.length > 2) return false;
  const bytes = arch === 'arm64' ? new Uint8Array(Uint32Array.of(code[0]).buffer) : Uint8Array.from(code);
  return classifyTinyFunction({ bytes, size:bytes.length, arch, autoWasm:opts?.autoWasm === true })?.kind === 'ret-only';
}

function tryWasmDecompile(model, opts) {
  const effectiveMode = getEngineMode(opts);
  if (effectiveMode === 'js') {
    recordFallback('decompile:wasm_disabled');
    return { result: null, fallbackReason: 'wasm_disabled' };
  }
  if (opts?.forceLegacyDecompiler === true || opts?.semanticIR === false) {
    recordFallback('decompile:legacy_or_no_semantic_ir');
    return { result: null, fallbackReason: 'legacy_or_no_semantic_ir' };
  }
  if (opts?.phase8PrepareProof === true || opts?.phase8ProofOnlyRewrites === true) {
    recordFallback('decompile:proof_mode');
    return { result: null, fallbackReason: 'proof_mode' };
  }
  if (!isWasmEngineAvailable()) {
    recordFallback('decompile:wasm_unavailable');
    return { result: null, fallbackReason: 'wasm_unavailable' };
  }
  const arch = detectModelArchitecture(model, opts);
  const isArm64Ilp32 = arch === 'arm64_32';
  const isArm64 = arch === 'arm64' || arch === 'aarch64' || isArm64Ilp32 || arch === 'arm64e';
  const isX86_64 = arch === 'x86_64' || arch === 'amd64';
  if (!isArm64 && !isX86_64) {
    const reason = `non_arm64_arch:${arch}`;
    recordFallback(`decompile:${reason}`);
    return { result: null, fallbackReason: reason };
  }
  if (opts?.ir) {
    recordFallback('decompile:explicit_js_ir');
    return { result: null, fallbackReason: 'explicit_js_ir' };
  }
  const checkAbort = () => {
    if (typeof opts?.shouldAbort !== 'function') return false;
    return opts.shouldAbort() === true;
  };
  if (checkAbort()) {
    return {
      result: {
        pseudocode: '',
        lines: [],
        sourceMap: [],
        warnings: ['aborted'],
        evidence: [],
        semantic: false,
        wasmAccelerated: true,
        aborted: true,
      },
      fallbackReason: null,
    };
  }
  const insns = model?.instructions;
  let baseAddr = 0n;
  if (opts?.addr != null) {
    baseAddr = toBigIntSafe(opts.addr);
    if (baseAddr === null || baseAddr < 0n) {
      recordFallback('decompile:invalid_base_addr');
      return { result: null, fallbackReason: 'invalid_base_addr' };
    }
  } else if (insns?.[0]?.address != null) {
    baseAddr = toBigIntSafe(insns[0].address);
    if (baseAddr === null || baseAddr < 0n) {
      recordFallback('decompile:invalid_base_addr');
      return { result: null, fallbackReason: 'invalid_base_addr' };
    }
  }
  const funcName = String(opts?.name ?? model?.name ?? '');

  if (isX86_64) {
    const bytes = extractX86_64Bytes(insns);
    if (!bytes) {
      recordFallback('decompile:missing_x86_64_bytes');
      return { result: null, fallbackReason: 'missing_x86_64_bytes' };
    }
    const rawAbiId = opts?.abiId ?? model?.abiId ?? null;
    const abiHintCandidates = [
      opts?.abi,
      opts?.abiAdapter?.id,
      model?.abi,
      opts?.platform,
      model?.platform,
      model?.profile?.platform,
    ];
    const abiHint = String(
      abiHintCandidates.find((v) => typeof v === 'string' && v.trim().length > 0) ?? '',
    ).trim().toLowerCase();
    const overlay = nativeOverlayOptions(opts,baseAddr);
    const overlayActive = hasOverlayWork(overlay);
    const wasmRes = wasmDecompileX86_64Function({
      autoWasm: !!opts?.autoWasm,
      bytes,
      baseAddr,
      funcName,
      abiId: rawAbiId,
      abi: abiHint,
      insns,
      userOverlayOpts: overlayActive ? overlay : null,
      _engine: opts?._engine ?? null,
    });
    if (!wasmRes) return { result: null, fallbackReason: 'wasm_rejected' };
    if (checkAbort()) {
      return {
        result: {
          pseudocode: '',
          lines: [],
          sourceMap: [],
          warnings: ['aborted'],
          evidence: [],
          semantic: false,
          wasmAccelerated: true,
          aborted: true,
        },
        fallbackReason: null,
      };
    }
    const baseOut = {
      pseudocode: wasmRes.pseudocode,
      lines: wasmRes.lines,
      sourceMap: wasmRes.sourceMap,
      warnings: [],
      evidence: [],
      semantic: false,
      wasmAccelerated: true,
      ...(returnsImmediately(bytes, 'x86_64', opts) ? { returnsImmediately:true } : {}),
    };
    if (overlayActive && !wasmRes.userContextApplied) {
      if (opts?.autoWasm) autoWasmRequired('user_context','native_overlay');
      return {
        result: applyWasmUserOverlay(baseOut, { ...opts, addr: baseAddr, name: funcName }),
        fallbackReason: null,
      };
    }
    return {
      result: wasmRes.userContextApplied ? { ...baseOut, nativeWasmUserContext: true } : baseOut,
      fallbackReason: null,
    };
  }

  const modelWords = extractArm64Words(insns);
  // REG-LARGE-FUNCTION-WORDS (tests/decompiler/large-function.test.mjs): the
  // model of a 56 KB function ends after 6,000 instructions. C of that prefix
  // turns every later branch target into a call. Use the whole function when
  // the analysis kept its words and the model is a prefix of them.
  const codeWords = modelWords && opts?.modelOnly !== true && model.truncated === true && model.codeWords instanceof Uint32Array
    && model.codeWords.length > 0 && insns[0]?.address != null && toBigIntSafe(insns[0].address) === baseAddr
    && modelWords.every((word, i) => i >= model.codeWords.length || word === model.codeWords[i])
    ? model.codeWords : null;
  let words = codeWords ?? modelWords;
  if (!words) {
    recordFallback('decompile:missing_arm64_words');
    return { result: null, fallbackReason: 'missing_arm64_words' };
  }
  // REG-SWIFT-MODEL-ABI (wasm-first-migration.test.mjs): ADDs from X20 and
  // X22 need swift_self and swift_async when the model carries the Swift ABI.
  // A plain symbol or an adapter ID alone cannot prove those inputs. Keep any
  // explicit convention authoritative, including for the RET X0 guard below.
  const functionPrototype = opts?.functionPrototype ?? model?.functionPrototype ?? null;
  if (opts?.autoWasm === true && !isArm64Ilp32 && opts.abiAdapter == null &&
      functionPrototype?.callingConvention == null && functionPrototype?.convention == null && functionPrototype?.cc == null) {
    const adapter = model?.abiAdapter;
    if (adapter === DARWIN_SWIFT_ARM64_ABI ||
        (adapter?.supported === true && adapter.id === DARWIN_SWIFT_ARM64_ABI.id &&
         adapter.registryPlugin === DARWIN_SWIFT_ARM64_ABI)) {
      opts = { ...opts, abiAdapter: DARWIN_SWIFT_ARM64_ABI };
    }
  }
  if (opts?.cxxEvidence && !scopedArm64CxxEvidence(opts.cxxEvidence, baseAddr)) {
    opts = { ...opts, cxxEvidence: null };
  }
  const overlay = nativeOverlayOptions(opts,baseAddr);
  // #10212 (decompile-engine-field): a variable on a different IMP
  // must not disable the two-register projection that evaluates the load.
  const overlayActive = hasOverlayWork(overlay, opts?.objcVoidMethod ? baseAddr : null);
  const pointerSizeBytes = isArm64Ilp32 ? 4 : 8;
  const wasmArgs = {
    signal: opts?.signal,
    autoWasm: !!opts?.autoWasm,
    engineOnly: opts?.engineOnly === true,
    words,
    baseAddr,
    funcName,
    insns: codeWords ? null : insns,
    arch,
    pointerSizeBytes,
    ilp32: isArm64Ilp32,
    symbolFor: opts?.symbolFor ?? model?.symbolFor ?? null,
    readBytes: opts?.readBytes ?? model?.readBytes ?? null,
    fileBytes: opts?.fileBytes ?? model?.fileBytes ?? null,
    sections: opts?.sections ?? model?.sections ?? null,
    functionPrototype,
    abiAdapter: opts?.abiAdapter ?? null,
    allowLinkedStorageDisplay: opts?.allowLinkedStorageDisplay === true,
    globalDataDisplay: opts?.globalDataDisplay === true,
    objcVoidMethod: opts?.objcVoidMethod === true,
    // REG-VOID-SUPER-SELREF (decompile-engine-field): the verified v16@0:8
    // signature requires no user overrides. Slot evidence is independent.
    objcDisplaySlots: opts?.globalDataDisplay ? model?.objcDisplaySlots : null,
    dwarfLinkedGpCalls: (opts?.allowLinkedStorageDisplay === true || opts?.globalDataDisplay === true) ? opts?.dwarfLinkedGpCalls ?? null : null,
    dwarfGlobals: opts?.dwarfGlobals ?? model?.dwarfGlobals ?? null,
    // #10212 (decompile-engine-field): #10208's two-register flag
    // requires an empty overlay. Otherwise carry the verified IMP through
    // the native context even if a rename belongs to another function.
    userOverlayOpts: model?.objcMethod && opts?.globalDataDisplay && (!opts?.objcVoidMethod || overlayActive)
      ? { ...(overlayActive ? overlay : {}), objcMethod:model.objcMethod }
      : overlayActive ? overlay : null,
    // REG-AUTO-OBJC-C (issue-bainary-L6-decompiler.test.mjs): -[Foo count]
    // produces valid native C without an id typedef. Opt into that output
    // only for complete method names when automatic mode has no override.
    allowGeneralObjcWasm: opts?.allowGeneralObjcWasm === true || opts?.objcSyntax === 'c'
      || (opts?.autoWasm === true && opts.allowGeneralObjcWasm == null && opts.objcSyntax == null
        && isObjcMethodSymbol(funcName) && (!funcName.includes(':') || funcName.endsWith(':]'))),
  };
  const identityOverlay = witnessedArm64RetX0Overlay(
    words, baseAddr, arch, isArm64Ilp32, wasmArgs.functionPrototype, opts);
  // Ask native SSA to preserve the explicitly identified X0 live-in. Do
  // not synthesize a source-level return after emitting unrelated code.
  let wasmRes = identityOverlay
    ? wasmDecompileArm64Function({ ...wasmArgs, functionPrototype: null, userOverlayOpts: identityOverlay })
    : null;
  // #10195 (wasm-first-migration.test.mjs): a witnessed RET X0 needs its
  // input binding. Do not silently discard a rejected automatic overlay.
  if (identityOverlay && opts?.autoWasm) {
    if (!wasmRes) autoWasmRequired('decompile', 'wasm_rejected', arm64DecompileLimit());
    if (!wasmRes.userContextApplied) autoWasmRequired('user_context', 'native_overlay');
  }
  if (!wasmRes?.userContextApplied) wasmRes = wasmDecompileArm64Function(wasmArgs);
  // REG-LARGE-FUNCTION-PREFIX (tests/decompiler/large-function.test.mjs): a
  // 139 KB function does not fit in the 80 MB that the engine may use. Give the
  // engine the longest prefix that it accepts, and say where the C stops.
  while (!wasmRes && codeWords && words.length > modelWords.length && opts?.wholeOnly !== true
    && wasArm64DecompileRejected() && !checkAbort()) {
    const shorter = Math.floor(words.length * 2 / 3);
    words = shorter > modelWords.length ? codeWords.subarray(0, shorter) : modelWords;
    wasmRes = wasmDecompileArm64Function({ ...wasmArgs, words, insns: words === modelWords ? insns : null });
  }
  const wholeWords = codeWords != null && words.length === model.codeRows;
  if (!wasmRes) return { result: null, fallbackReason: 'wasm_rejected' };
  if (checkAbort()) {
    return {
      result: {
        pseudocode: '',
        lines: [],
        sourceMap: [],
        warnings: ['aborted'],
        evidence: [],
        semantic: false,
        wasmAccelerated: true,
        aborted: true,
      },
      fallbackReason: null,
    };
  }
  let skippedStyle = null;
  let finalPseudocode = wasmRes.pseudocode;
  let finalLines = wasmRes.lines;
  let finalSourceMap = wasmRes.sourceMap;
  // REG-VOID-SUPER-SELREF: the legacy lift drops the live selector
  // read which accompanies [super open] in the native display AST.
  const lift = !(wasmArgs.objcVoidMethod && wasmArgs.objcDisplaySlots?.length)
    && opts?.preserveRegisterLevel !== true
    && typeof wasmRes.pseudocode === 'string'
    && liftDecision(wasmRes.pseudocode,opts);
  if (lift === 'work-budget') skippedStyle = lift;
  if (lift === true) {
    try {
      const inputLines = Array.isArray(wasmRes.lines) && wasmRes.lines.length > 0
        ? wasmRes.lines
        : wasmRes.pseudocode.split('\n');
      const { liftOpts, structRegistry, addrHex } = buildReexecutableLiftOpts(model, overlay, {
        isArm64Ilp32,
        baseAddr,
        funcName,
      });
      const normalizedLines = normalizeStackSlotAliases(inputLines,liftOpts);
      const lifted = liftReexecutableLines(normalizedLines, liftOpts);
      skippedStyle = lifted?.styleSkipped;
      if (lifted?.applied && Array.isArray(lifted.lines) && lifted.lines.length > 0) {
        try {
          const extracted = liftOpts.autoWasm || liftOpts._nativeLayouts.native ? liftOpts._nativeLayouts : extractInferredParamStructs(lifted.lines, liftOpts._outInferredTypedefs);
          for (const entry of extracted) {
            if (addrHex) mergeIntoStructRegistry(structRegistry, `addr:${addrHex}`, entry.paramIdx, entry, liftOpts);
            if (funcName) mergeIntoStructRegistry(structRegistry, `name:${funcName}`, entry.paramIdx, entry, liftOpts);
          }
          if (Array.isArray(extracted.calleeArgs)) {
            for (const ca of extracted.calleeArgs) {
              if (ca.calleeAddrHex) mergeIntoStructRegistry(structRegistry, `addr:${ca.calleeAddrHex}`, ca.argIdx, ca, liftOpts);
              if (ca.calleeName) mergeIntoStructRegistry(structRegistry, `name:${ca.calleeName}`, ca.argIdx, ca, liftOpts);
            }
          }
        } catch (error) {
          if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
          // Fail-closed: cross-function struct propagation is best-effort.
        }
      }
      if (lifted?.applied && Array.isArray(lifted.lines) && lifted.lines.length > 0) {
        const rendered = lifted.lines.map((line) => {
          if (typeof line === 'string') return line;
          if (!line || line.kind === 'blank') return '';
          return '    '.repeat(Math.max(0, line.indent || 0)) + String(line.text ?? '');
        }).join('\n');
        if (rendered.trim()) {
          finalPseudocode = rendered;
          finalLines = lifted.lines;
          finalSourceMap = rebuildLiftedSourceMap(lifted.lines, wasmRes.sourceMap);
        }
      }
    } catch (error) {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      // Fail-closed: keep original WASM result untouched.
    }
  }
  const lossReasons = Array.isArray(wasmRes.lossReasons) ? wasmRes.lossReasons.slice() : [];
  // REG-ARM64-PREFIX (wasm-first-migration.test.mjs): after 6,000
  // instructions even a missing ADD/RET suffix can look like an empty body.
  const capped = isArm64 && model.truncated === true && !wholeWords;
  if (capped) lossReasons.unshift('truncated-input');
  const partial = capped || Boolean(wasmRes.partial);
  const completeness = capped ? 'partial' : wasmRes.completeness || (partial ? 'partial' : 'complete');
  const lossFlags = wasmRes.lossFlags ?? 0;
  const warnings = lossReasons.map(reason => reason === 'unknown-call-arguments' && wasmRes.uncertainCallPc != null
    ? reason + ':0x' + wasmRes.uncertainCallPc.toString(16).toUpperCase()
    : reason === 'truncated-input' && codeWords ? `${reason}:${words.length}/${model.codeRows}` : reason);
  if (skippedStyle) warnings.push('wasm-style-skipped:' + skippedStyle);
  if (isArm64Ilp32 && !warnings.includes('arm64_32_ilp32_pointer_width:4')) {
    warnings.push('arm64_32_ilp32_pointer_width:4');
  }
  const unshown = unshownEntryBlocks(model, wasmRes.sourceMap, opts);
  if (unshown) warnings.push(`unshown-exception-code:${unshown}`);
  const baseOut = {
    pseudocode: finalPseudocode,
    lines: finalLines,
    sourceMap: finalSourceMap,
    warnings,
    evidence: [],
    semantic: false,
    wasmAccelerated: true,
    completeness,
    partial,
    lossFlags,
    lossReasons,
    codeBreaks: arm64CodeBreaks(words, baseAddr, opts),
    ...(wholeWords ? { wholeFunction:true } : {}),
    ...(returnsImmediately(words, 'arm64', opts) ? { returnsImmediately:true } : {}),
    ...(isArm64Ilp32 ? { arch: 'arm64_32', pointerSizeBytes: 4, abiModel: 'ilp32' } : {}),
  };
  // The TU adapter requests C syntax even for plain C functions. Keep
  // the same producer as the individual query when that is its only option.
  const plainCRequest = overlay?.objcSyntax === 'c' && !model.objcMethod && !opts.objcMethod &&
    !opts.objcVoidMethod && !model.objcDisplaySlots?.length && !opts.objcDisplaySlots?.length &&
    !hasOverlayWork({...overlay, objcSyntax:undefined});
  if ((wasmRes.sharedOutput || opts?.globalDataDisplay === true) && !partial && (!overlayActive || plainCRequest) && !opts.autoWasm && !opts.engineOnly &&
      !isArm64Ilp32 && !functionPrototype && !opts.functionDwarfTypes && !opts.userTypes &&
      !opts.preserveRegisterLevel && !model.truncated && words === modelWords && words.length <= 512 &&
      model.instructions?.length === words.length && wasmArgs.fileBytes) {
    const view = frameInputView(model, opts, baseOut, wasmRes.sharedOutput, wasmArgs.fileBytes);
    // Keep the attestation in the private context. The full worker RPC
    // clones this object and its line references together, unlike a WeakMap.
    if (view) {
      const rows = baseOut.lines.map(({text, addr, row, source}) =>
        ({text, addr, row, addresses:source?.addresses?.slice()}));
      Object.assign(baseOut, {ctx:{frameInputs:{lines:baseOut.lines, rows, original:baseOut.pseudocode, view}}});
    }
  }
  if (overlayActive && !wasmRes.userContextApplied) {
    if (opts?.autoWasm) autoWasmRequired('user_context','native_overlay');
    return {
      result: applyWasmUserOverlay(baseOut, {
        ...opts, arch, addr: baseAddr, name: funcName, objcMethod:wasmArgs.userOverlayOpts?.objcMethod,
      }),
      fallbackReason: null,
    };
  }
  return {
    result: wasmRes.userContextApplied ? { ...baseOut, nativeWasmUserContext: true } : baseOut,
    fallbackReason: null,
  };
}

/**
 * Addresses of the ARM64 instructions control never continues past (ret, eret,
 * br, b, brk, udf). The viewer uses them so an instruction the engine left out,
 * such as a landing pad behind `ret`, is not taken for part of the line before
 * it (REG-UNMAPPED-INSN, bainary-test 0x100007728 → 0x100007718).
 * @param {ArrayLike<number>} words @param {bigint} baseAddr @returns {bigint[]}
 */
export function arm64CodeBreaks(words, baseAddr, options = {}) {
  if (!words.length) return [];
  options.signal?.throwIfAborted();
  const mask = wasmDiscoveryDecisions(words instanceof Uint32Array ? words : Uint32Array.from(words), 19, words.length);
  if (!mask) autoWasmRequired('code_breaks', 'hex_auto_structure');
  const addresses = [];
  for (let i = 0; i < mask.length; ++i) if (mask[i]) addresses.push(baseAddr + BigInt(i * 4));
  return addresses;
}

/**
 * Places with calls that no branch in the function enters and that have no line
 * in the output.
 *
 * REG-UNSHOWN-LANDING-PAD: the engine leaves exception clean-up code out.
 * 0x10043f2b4 (bainary-test) was published as complete although the calls of
 * its landing pad are nowhere in the text; the reader has to be told.
 * Regression: tests/issue-bainary-call-conservation.test.mjs.
 */
export function unshownEntryBlocks(model, sourceMap, options = {}) {
  if (!Array.isArray(sourceMap) || !Array.isArray(model?.basicBlocks)) return 0;
  if (model.basicBlocks.length<2) return 0;
  const native=unshownWasm(model,sourceMap,options);
  if (native!=null) return native;
  if (options.autoWasm) autoWasmRequired('unshown_entries','hex_auto_structure');
  const starts = new Set(blocksWithoutDirectEntry(model));
  if (!starts.size) return 0;
  const shown = new Set();
  for (const entry of sourceMap) for (const address of entry?.source?.addresses ?? []) shown.add(String(BigInt(address)));
  const isShown = (insn) => insn?.address != null && shown.has(String(BigInt(insn.address)));
  const code = (model.instructions || []).filter((insn) => insn?.address != null && !insn.data);
  let places = 0;
  for (let i = 0; i < code.length; i++) {
    if (!starts.has(code[i].row)) continue;
    // The clean-up runs on through its own blocks until shown code or the next pad.
    let end = i;
    while (end < code.length && !isShown(code[end]) && (end === i || !starts.has(code[end].row))) end++;
    // A last call only hands the exception on (`_Unwind_Resume`).
    if (code.slice(i, end - 1).some((insn) => insn.isCall)) places++;
  }
  return places;
}

function buildReexecutableLiftOpts(model, opts, { isArm64Ilp32 = false, baseAddr = null, funcName = '' } = {}) {
  const liftOpts = { reexecutable: true, autoWasm:opts?.autoWasm === true, engineOnly:opts?.engineOnly === true, _engine:opts?._engine };
  if (isArm64Ilp32) liftOpts.pointerSizeBytes = 4;
  if (opts?.dwarfTypes) liftOpts.dwarfTypes = opts.dwarfTypes;
  if (opts?.functionDwarfTypes) liftOpts.functionDwarfTypes = opts.functionDwarfTypes;
  if (opts?.functionPrototype) liftOpts.functionPrototype = opts.functionPrototype;
  // #10178 REG-10178-SCOPED-DWARF: EMPTY_NOTES and another
  // function's edits do not own this parameter. The automatic adapter
  // already normalized the slots to the current function's decimal key.
  if (opts?.autoWasm && opts.functionDwarfTypes) {
    liftOpts._preserveUserNames=hasOverlayWork({cxxEvidence:opts.cxxEvidence});
    liftOpts._userVars=opts.notes?.vars;
    liftOpts._userScope=String(baseAddr)+':';
  }
  const dwarfGlobals = opts?.dwarfGlobals ?? model?.dwarfGlobals ?? null;
  if (dwarfGlobals) liftOpts.dwarfGlobals = dwarfGlobals;
  const binaryBytes = opts?.fileBytes ?? model?.fileBytes ?? null;
  const structRegistry = getBinaryInferredStructRegistry(binaryBytes);
  const addrHex = baseAddr != null ? BigInt(baseAddr).toString(16).toLowerCase() : '';
  const knownInferred = lookupInferredParamStructs(structRegistry, addrHex, funcName, liftOpts);
  if (knownInferred) liftOpts.inferredParamStructs = knownInferred;
  liftOpts._outInferredTypedefs = [];
  liftOpts._nativeLayouts = [];
  return { liftOpts, structRegistry, addrHex };
}

function renderLiftedLines(lines) {
  return lines.map((line) => {
    if (typeof line === 'string') return line;
    if (!line || line.kind === 'blank') return '';
    return '    '.repeat(Math.max(0, line.indent || 0)) + String(line.text ?? '');
  }).join('\n');
}

function rebuildLiftedSourceMap(liftedLines, origSourceMap) {
  if (!Array.isArray(origSourceMap)) return origSourceMap;
  const rebuilt = [];
  let seenSig = false;
  let lineNo = 0;
  for (const line of liftedLines) {
    lineNo += 1;
    if (!line || typeof line !== 'object') continue;
    const kind = line.kind || 'stmt';
    if (kind === 'sig') seenSig = true;
    if (!seenSig) continue;
    const addresses = Array.isArray(line.source?.addresses)
      ? line.source.addresses.slice()
      : (line.addr != null ? [line.addr] : []);
    const rows = Array.isArray(line.source?.rows)
      ? line.source.rows.slice()
      : (line.row != null ? [line.row] : []);
    const ir = Array.isArray(line.source?.ir) ? line.source.ir.slice() : [];
    const ssaDefs = Array.isArray(line.source?.ssaDefs) ? line.source.ssaDefs.slice() : [];
    const ssaUses = Array.isArray(line.source?.ssaUses) ? line.source.ssaUses.slice() : [];
    const evidence = Array.isArray(line.source?.evidence) ? line.source.evidence.slice() : [];
    rebuilt.push({
      outputStartLine: lineNo,
      outputEndLine: lineNo,
      source: { addresses, rows, ir, ssaDefs, ssaUses, evidence },
      kind,
    });
  }
  return rebuilt.length > 0 ? rebuilt : origSourceMap;
}

// REG-ELF-FRAME-DOMAIN (wasm-ir-v2-unk-globals.test.mjs). Fixed
// frame intervals are compared as mathematical integers. Keep the
// entire interval in one non-wrapping domain, including STUR aliases.
const frameDisplacement = d => typeof d === 'bigint' && d >= 0n && d <= 0xffffffffn;
const ELF_POINTER_IMPORT_RE = /^(?:strto(?:u?ll?|d|f|ld)|__ctype_(?:b|tolower|toupper)_loc|__stack_chk_fail)$/;
const MACHINE_POINTER_OPS = new Set(['mov','phi','const','bin','un','bfx','cmp','sel','cbr','br','ret']);
const MACHINE_POINTER_SIZES = new Set([1,2,4,8]);
const MACHINE_ENTRY_KILL_KINDS = new Set(['unknown','global','field']);
const MACHINE_CMP_BIN_SUBS = new Set(['sub','and','or','xor']);
const MACHINE_EQ_CONDS = new Set(['eq','ne']);
const MACHINE_EQ_BRANCH_MNEMONICS = new Set(['b.eq','b.ne']);
const MACHINE_NZCV_RE = /^NZCV\.[NZCV]$/;
const MACHINE_MEM_KINDS = new Set(['memory-read','memory-write']);

// Hoist invariant IR validation and use-def indexing once per function
// instead of rescanning all instructions for every candidate parameter.
function buildMachinePointerIndex(ir, imports) {
  const {instructions, blocks} = ir;
  if (!Array.isArray(instructions) || !Array.isArray(blocks) || blocks.length > 32 ||
      instructions.length > 2048 || (ir.truncated && !imports?.size) || ir.entry !== 0) return null;
  for (let b = 0; b < blocks.length; ++b) {
    const succ = blocks[b]?.succ;
    if (!Array.isArray(succ) || succ.length > 2) return null;
    for (let s = 0; s < succ.length; ++s) {
      const n = succ[s];
      if (!Number.isInteger(n) || !blocks[n]) return null;
    }
  }
  const members = new Set(instructions);
  const users = new Map();
  const byBlock = Array.from({length: blocks.length}, () => []);
  const calls = new Map();
  const spBases = new Set();
  const argById = new Map();
  const recordArg = v => {
    const id = v?.id;
    if (id == null) return;
    const prev = argById.get(id);
    if (prev === undefined) argById.set(id, v);
    else if (prev !== v) argById.set(id, null);
  };
  const consume = (v, u) => {
    if (!v) return;
    let list = users.get(v);
    if (!list) {
      list = [];
      users.set(v, list);
    }
    list.push(u);
  };
  for (let idx = 0; idx < instructions.length; ++idx) {
    const i = instructions[idx];
    const blk = i.block;
    if (!Number.isInteger(blk) || blk < 0 || blk >= blocks.length ||
        !Number.isInteger(i.row) || i.extra?.opaqueExternalTarget != null) return null;
    byBlock[blk].push(i);
    const e = i.extra?.attributes?.machineEffects;
    const op = i.op;
    if (op !== 'phi' && (e?.architectureId !== 'arm64' || e.bundleCompleteness !== 'exact' ||
        (ir.truncated && op !== 'call' && i.extra.completeness !== 'complete'))) return null;
    if (op === 'phi') {
      const args = i.args;
      if (!args?.length || args.length > 32) return null;
      const inc = i.incoming;
      if (inc) {
        if (inc.length !== args.length) return null;
        for (let j = 0; j < inc.length; ++j) {
          const a = inc[j];
          if (a.value !== args[j].value || !blocks[a.from]?.succ.includes(blk)) return null;
        }
      }
    }
    if (op === 'call') {
      // Only versioned, direct libc imports with no arguments or a
      // string conversion with a single pointer-sized endptr write.
      const target = i.extra?.target;
      const name = typeof target === 'bigint' ? imports?.get?.(target) : undefined;
      // REG-ELF-ENDPTR: a pointer parameter alone (e.g. strcmp) is
      // not evidence of an endptr write, even for a known signature.
      if (typeof name !== 'string' || !ELF_POINTER_IMPORT_RE.test(name)) return null;
      const sig = knownCallSignature(name);
      if (!sig || i.extra.indirect !== false || !e.bundleMetadata?.direct ||
          sig.variadic || !sig.paramTypes || sig.paramTypes.length !== sig.arity ||
          !i.args || sig.arity > i.args.length ||
          (name.startsWith('strto') ? sig.paramTypes[0] !== 'ptr' || sig.paramTypes[1] !== 'ptr' : sig.arity !== 0)) return null;
      for (let n = 0; n < sig.arity; ++n) {
        const a = i.args[n];
        if (a?.value?.reg !== 'x' + n || (sig.paramTypes[n] === 'ptr' && a.bits !== 64)) return null;
      }
      calls.set(i, sig);
    } else if (op === 'store' || op === 'load') {
      const a = i.addr;
      if (e.operationKind !== (op === 'store' ? 'memory-write' : 'memory-read') ||
          e.bundleMetadata?.family !== 'arm64-memory' || !a?.precise ||
          a.base?.bits !== 64 || typeof a.disp !== 'bigint' ||
          !MACHINE_POINTER_SIZES.has(a.size) || (op === 'load' && (i.memoryBarrier || i.memKills?.length))) return null;
      // Entry frame saves invalidate unknown partitions. Do not
      // override an explicit stack kill, a fence or a partial definition.
      if (blk === 0 && op === 'store' && a.baseReg === 'sp' && (i.memoryBarrier || i.memKills?.length)) {
        if (!i.memKills?.length || i.memDef?.inst !== i || i.memDef.aliasRelation !== 'must') return null;
        for (let k = 0; k < i.memKills.length; ++k) {
          const kill = i.memKills[k];
          if (!kill?.regionId || !MACHINE_ENTRY_KILL_KINDS.has(kill.kind)) return null;
        }
      }
    } else if (!MACHINE_POINTER_OPS.has(op) || i.memoryBarrier || i.memKills?.length) return null;
    const args = i.args;
    if (args) {
      for (let a = 0; a < args.length; ++a) {
        const item = args[a];
        if (!item.value || item.bits !== item.value.bits) return null;
        consume(item.value, i);
        recordArg(item.value);
      }
    }
    const addr = i.addr;
    if (addr) {
      if (addr.index) consume(addr.index, null);
      if (addr.base) {
        if (addr.baseReg === 'sp') spBases.add(addr.base);
        // An address derived from SP must not be dereferenced under a new
        // register name, even if the projected location lost its stack tag.
        else consume(addr.base, 'base');
        recordArg(addr.base);
      }
    }
  }
  if (ir.truncated && !calls.size) return null;
  return { members, users, byBlock, calls, spBases, argById };
}

// REG-ELF-LIFTED-POINTERS (wasm-ir-v2-unk-globals.test.mjs). The full
// manual lift has exact machine effects even where MemorySSA conservatively
// kills unknown partitions for *every* frame save. Use those effects only
// to check a standalone declaration. Do not forward memory or change IR.
function machinePointerWitness(lines, stores, ir, arg, inputLoads, direct, imports, liveAddresses,
    copyRoot, sameFrame, inputByteTest, irCache) {
  if (!Number.isInteger(arg.valueId)) return false;
  const index = irCache
    ? (irCache.machineIndex !== undefined ? irCache.machineIndex : (irCache.machineIndex = buildMachinePointerIndex(ir, imports)))
    : buildMachinePointerIndex(ir, imports);
  if (!index) return false;
  const {instructions, blocks} = ir;
  const {members, users, byBlock, calls, spBases, argById} = index;
  const effects = i => i.extra?.attributes?.machineEffects;
  const argument = argById.get(arg.valueId);
  if (!argument || argument.kind !== 'arg' || argument.reg !== arg.reg || argument.bits !== 64) return false;
  // An exit store reached through the empty-input arm must also be
  // unavoidable on every returning path. A clean edge alone cannot prove
  // the value at a join. Check the PHI or the whole spill lifetime below.
  const witnessed = access => {
    const seen = new Set(), work = [0];
    let reached = false;
    while (work.length) {
      const b = work.pop();
      if (seen.has(b)) continue;
      seen.add(b);
      if (!byBlock[b]) return false;
      if (b === access.block) { reached = true; continue; }
      const succ = blocks[b].succ;
      if (!succ?.length || succ.length > 2 || byBlock[b].some(i=>i.op === 'ret')) return false;
      work.push(...succ);
    }
    if (!reached) return false;
    // Require a call-free entry path, with at most one witnessed byte
    // test. In particular an unverified or nonreturning call before a
    // spill/reload must never establish the argument's type.
    let b = 0, tested = false;
    seen.clear();
    while (!seen.has(b)) {
      seen.add(b);
      const prefix = byBlock[b].filter(i=>b !== access.block || i.row <= access.row);
      if (prefix.some(i=>i.op === 'call' || i.op === 'ret' ||
          (i.op === 'store' && i !== access && (i.addr.baseReg !== 'sp' || i.loc?.kind !== 'stack')))) return false;
      if (b === access.block) return !prefix.some(i=>i.op === 'br' || i.op === 'cbr');
      const branch = prefix.find(i=>i.op === 'cbr');
      if (blocks[b].succ.length === 1 && !branch) b = blocks[b].succ[0];
      else {
        if (tested || !branch || !inputByteTest(branch) || blocks[b].succ.length !== 2) return false;
        tested = true;
        b = ['cbz','eq'].includes(branch.cond ?? branch.extra.kind) ?
          branch.extra.targetBlock : branch.extra.fallthroughBlock;
        if (!blocks[branch.block].succ.includes(b)) return false;
      }
    }
    return false;
  };
  const offsets = stores.map(([,offset])=>offset);
  const overlaps = (disp,size) => offsets.some(o=>disp < o + 8n && disp + BigInt(size) > o);
  const seeds = [argument], saves = new Set(), forwarded = new Set();
  let access, root, directEnd = null;
  if (stores.length) {
    for (const [index,offset] of stores) {
      const save = byBlock[0].find(i=>i.row === lines[index].row && i.op === 'store' &&
        i.addr.baseReg === 'sp' && !i.addr.index && i.addr.size === 8 && i.addr.disp === offset &&
        i.loc?.kind === 'stack');
      if (!save || saves.has(save) || save.args?.length !== 1) return false;
      root ??= copyRoot(save.addr.base);
      let value = copyRoot(save.args[0]?.value,true);
      // A second cursor spill may be printed directly as the argument.
      // Require a matching full-width MemorySSA definition and no intervening
      // store to that slot, checked against every frame write below.
      const f = value?.def;
      if (f?.op === 'mov' && f.sub === 'memory-forward' && f.block === 0 &&
          f.memoryAliasRelation === 'must' && saves.has(f.memUse?.inst) &&
          f.memUse.inst.row < f.row && f.row < save.row && f.addr?.precise && f.addr.baseReg === 'sp' &&
          f.addr.index == null && f.addr.size === 8 && f.args?.length === 1 && members.has(f) &&
          f.addr.disp === f.memUse.inst.addr.disp && sameFrame(f.addr.base,root)) {
        forwarded.add(f);
        value = copyRoot(f.args[0].value);
      }
      if (!root || value !== argument) return false;
      saves.add(save);
    }
    for (const i of instructions) {
      if (i.op === 'mov' && i.sub === 'memory-forward' && !forwarded.has(i) &&
          (!i.addr?.precise || i.addr.baseReg !== 'sp' || i.addr.index || i.addr.size !== 8 ||
           typeof i.addr.disp !== 'bigint' || !sameFrame(i.addr.base,root) || overlaps(i.addr.disp,8))) return false;
      if (i.op !== 'load' && i.op !== 'store') continue;
      const a = i.addr;
      if (a.baseReg !== 'sp') {
        // A defined access to an independently bound global array is
        // disjoint from the private frame. A scaled index on an unknown
        // pointer, or a derived stack address, provides no such guarantee.
        if (a.stack || i.loc?.kind === 'stack' || a.baseReg === 'x29') return false;
        if (i.op === 'store' && liveAddresses.has(a.base.const)) {
          if (a.disp !== 0n || a.size > liveAddresses.get(a.base.const) ||
              (a.index && (a.scale !== Math.log2(a.size) || ![32,64].includes(a.index.bits)))) return false;
        } else if (i.op === 'store' &&
            !(copyRoot(a.base)?.def?.op === 'load' && a.index == null && a.disp === 0n)) return false;
        continue;
      }
      if (a.index || !sameFrame(a.base,root)) return false;
      if (!overlaps(a.disp,a.size)) continue;
      if (a.size !== 8 || !offsets.includes(a.disp)) return false;
      if (i.op === 'load') {
        if (i.dst?.def !== i || i.dst.bits !== 64 || seeds.length > 32) return false;
        seeds.push(i.dst);
      }
    }
    for (const use of instructions) {
      if (!['load','store'].includes(use.op) || use.addr.index || use.addr.disp !== 0n) continue;
      const load = copyRoot(use.addr.base)?.def;
      if (load?.op !== 'load' || !seeds.includes(load.dst) || load.block !== use.block ||
          load.row >= use.row || !members.has(load) || !witnessed(use)) continue;
      if (byBlock[0].some(i=>saves.has(i) && load.block === 0 && i.row >= load.row)) continue;
      access = use;
      break;
    }
    if (!access) return false;
    // A mutable cursor can advance only after its first dereference.
    // Other relevant slots, including the output pointer, stay immutable.
    const first = copyRoot(access.addr.base).def;
    // The only allowed frame escape is a converter's endptr. Its entire
    // pointer-sized output must be independent of all argument slots.
    const cursor = first.addr.disp;
    const endSlots = new Map();
    for (const [call, sig] of calls) {
      if (!sig.arity) continue;
      const add = copyRoot(call.args[1]?.value)?.def;
      const disp = add?.args?.[1]?.value?.const;
      if (add?.op !== 'bin' || add.sub !== 'add' || add.args?.length !== 2 || add.args[1].bits !== 64 ||
          !members.has(add) || !frameDisplacement(disp) || !sameFrame(add.args[0].value,root) ||
          overlaps(disp,8) || disp % 8n || endSlots.has(disp)) return false;
      endSlots.set(disp,call);
    }
    // REG-ELF-CURSOR-UPDATE (wasm-ir-v2-unk-globals.test.mjs). A store
    // of 0x4141 to a loop-carried cursor must not inherit its pointer role.
    // Admit a step from this slot, or the end pointer from a conversion
    // of this cursor. Validate the entire auxiliary slot lifetime too.
    const reloadOf = (value, slot, use) => {
      const load = copyRoot(value)?.def;
      return load?.op === 'load' && load.addr.baseReg === 'sp' && load.addr.disp === slot &&
        load.addr.size === 8 && load.block === use.block && load.row < use.row && members.has(load);
    };
    const stepOf = (store, slot) => {
      const add = store.args?.length === 1 ? copyRoot(store.args[0]?.value)?.def : null;
      return add?.op === 'bin' && add.sub === 'add' && add.args?.length === 2 && add.args[1].bits === 64 &&
        add.block === store.block && add.row < store.row && members.has(add) &&
        add.args[1].value?.const === BigInt(access.addr.size) && reloadOf(add.args[0].value,slot,add);
    };
    if (access.op === 'load') {
      for (const [slot,call] of endSlots) {
        if (!reloadOf(call.args[0].value,cursor,call)) return false;
        const before = new Set([0]);
        for (const b of before) {
          if (b !== call.block) for (const n of blocks[b].succ) before.add(n);
        }
        for (const i of instructions) {
          const a = i.addr;
          if (a?.baseReg !== 'sp' || a.disp >= slot + 8n || a.disp + BigInt(a.size) <= slot) continue;
          if (a.disp !== slot || a.size !== 8 || (i.block === call.block ? i.row <= call.row : before.has(i.block))) return false;
          if (i.op === 'load' && i.dst?.def === i && i.dst.bits === 64) seeds.push(i.dst);
          else if (i.op !== 'store' || !stepOf(i,slot)) return false;
        }
        offsets.push(slot);
      }
    }
    // A store after the final read cannot replace that read. Include
    // successors of a back edge, even if the first iteration was clean.
    const readers = new Set(seeds.slice(1).map(v=>v.def.block));
    for (let changed = true; changed;) {
      changed = false;
      for (let b = 0; b < blocks.length; ++b) {
        if (!readers.has(b) && blocks[b].succ.some(n=>readers.has(n))) {
          readers.add(b);
          changed = true;
        }
      }
    }
    for (const i of instructions) {
      if (i.op !== 'store' || saves.has(i) || !readers.has(i.block)) continue;
      const a = i.addr;
      if (a.baseReg === 'sp' ? overlaps(a.disp,a.size) : !liveAddresses.has(a.base.const)) {
        if (i === access && i.block === first.block && !blocks[i.block].succ.some(n=>readers.has(n))) continue;
        if (access.op !== 'load' || a.baseReg !== 'sp') return false;
        if (endSlots.has(a.disp)) continue; // already checked above
        if (a.disp !== cursor || i.block === 0 || i.block === first.block ||
            blocks[0].succ.length !== 1 || blocks[0].succ[0] !== first.block) return false;
        if (!stepOf(i,cursor) && !Array.from(endSlots.keys()).some(slot =>
            reloadOf(i.args?.[0]?.value,slot,i))) return false;
      }
    }
  } else {
    access = instructions.find(i=>i.op === direct.op && i.row === direct.row &&
      i.addr.disp === 0n && sameFrame(i.addr.base,argument));
    if (!access || !witnessed(access) || !!access.addr.index !== !!direct.indexed ||
        (direct.indexed && access.addr.scale !== Math.log2(access.addr.size))) return false;
    // A register cursor may merge with a converter result. Accept
    // only a private endptr at SP, dominated by that call. The loads
    // enter the proof only on reaching the converter or slot from this cursor.
    if (access.op === 'load') for (const [call,sig] of calls) {
      if (!sig.arity) continue;
      root = copyRoot(byBlock[0].find(i=>i.addr?.baseReg === 'sp')?.addr.base);
      if (!root || directEnd || !sameFrame(call.args[1].value,root)) return false;
      const before = new Set([0]);
      for (const b of before) {
        if (b !== call.block) for (const n of blocks[b].succ) before.add(n);
      }
      const loads = [], endStores = [];
      for (const i of instructions) {
        const a = i.addr;
        if (!a) continue;
        if (a.baseReg !== 'sp') {
          if (a.stack || i.loc?.kind === 'stack' || a.baseReg === 'x29') return false;
          continue;
        }
        if (a.index || !sameFrame(a.base,root)) return false;
        if (a.disp >= 8n) continue;
        if (a.disp !== 0n || a.size !== 8 ||
            (i.block === call.block ? i.row <= call.row : before.has(i.block))) return false;
        if (i.op === 'load' && i.dst?.def === i && i.dst.bits === 64) loads.push(i.dst);
        else if (i.op === 'store' && i.args?.length === 1) endStores.push(i.args[0].value);
        else return false;
      }
      directEnd = { call, loads, stores: endStores };
    }
  }
  // Dead register PHIs can join unrelated old register contents. Ignore
  // only SSA-generated joins with no observable use, including unused
  // ABI argument registers on known calls.
  const deadJoin = phi => {
    const work = new Set([phi]);
    for (const i of work) {
      if (work.size > 64 || i.extra?.proof?.kind !== 'dominance-frontier' || !i.incoming ||
          spBases.has(i.dst)) return false;
      for (const u of users.get(i.dst) ?? []) {
        if (u?.op === 'phi') work.add(u);
        else if (u?.op !== 'call' || u.args.slice(0,calls.get(u).arity).some(a=>a.value === i.dst)) return false;
      }
    }
    return true;
  };
  // REG-ELF-CURSOR-DOMAIN (wasm-ir-v2-unk-globals.test.mjs).
  // The lift expands CMP into a comparison carrier and flag arithmetic.
  // Check both operands and confine every intermediate and NZCV flag
  // write to equality branches. A flags label alone would admit CMP Wn,
  // an integer peer, or ordered/arithmetic flag consumers.
  const comparisons = new Map();
  const pointerComparison = (i, v) => {
    const id = effects(i).instructionId;
    if (!id) return false;
    if (!comparisons.has(id)) {
      const bundle = byBlock[i.block].filter(j=>j.row === i.row && effects(j)?.instructionId === id);
      const cmp = bundle.find(j=>j.op === 'cmp' && j.sub === 'sub');
      const cmpUsers = cmp?.dst ? users.get(cmp.dst) : null;
      if (!cmp || cmp.args?.length !== 2 || cmp.args.some(a=>a.bits !== 64) ||
          effects(cmp).operationMetadata?.widthBits !== 64 || cmp.dst?.bits !== 1 ||
          !cmpUsers?.length || !cmpUsers.every(j=>j?.op === 'cbr' && MACHINE_EQ_CONDS.has(j.cond))) return false;
      const values = new Set(cmp.args.map(a=>a.value));
      const arithmetic = new Set();
      for (const j of bundle) {
        const e = effects(j);
        if (e.operationKind !== 'value' || e.operationMetadata?.sourceMnemonic !== 'cmp') continue;
        if (j.op === 'const' || j === cmp) continue;
        const bit = (j.op === 'un' && j.sub === 'is-zero') || (j.op === 'bfx' && j.sub === 'extract');
        if (!bit && !(j.op === 'un' && j.sub === 'not') &&
            !(j.op === 'bin' && MACHINE_CMP_BIN_SUBS.has(j.sub))) return false;
        if (j.dst?.bits !== (bit ? 1 : 64) || !j.args?.every(a=>values.has(a.value))) return false;
        if (!bit) values.add(j.dst);
        arithmetic.add(j);
      }
      for (const j of arithmetic) {
        const jUsers = users.get(j.dst);
        if (!jUsers?.length) return false;
        for (const k of jUsers) {
          if (j.dst.bits === 64) {
            if (!arithmetic.has(k)) return false;
          } else {
            if (k?.op !== 'mov' || effects(k)?.instructionId !== id ||
                effects(k).operationKind !== 'flag-write' ||
                !MACHINE_NZCV_RE.test(k.dst?.reg) || k.dst.bits !== 1) return false;
            for (const u of users.get(k.dst) ?? []) {
              if (u?.op === 'phi' && deadJoin(u)) continue;
              if (k.dst.reg === 'NZCV.Z' && u?.op === 'mov' &&
                  effects(u)?.operationKind === 'flag-read' &&
                  MACHINE_EQ_BRANCH_MNEMONICS.has(effects(u).operationMetadata?.sourceMnemonic) &&
                  !users.has(u.dst)) continue;
              return false;
            }
          }
        }
      }
      comparisons.set(id,{cmp,arithmetic});
    }
    const {cmp,arithmetic} = comparisons.get(id);
    return (i === cmp || arithmetic.has(i)) && cmp.args.some(a=>a.value === v);
  };
  // Follow every scalar consumer, including mixed cursor PHIs, to avoid
  // mistaking a dereference plus a numeric use for a pointer-only role.
  const escapes = (work, frame) => {
    const seen = new Set();
    let usedDirectEnd = false;
    const activateDirectEnd = () => {
      if (!usedDirectEnd) {
        usedDirectEnd = true;
        work.push(...directEnd.loads);
      }
    };
    while (work.length) {
      const v = work.pop();
      if (seen.has(v)) continue;
      if (!v || v.bits !== 64 || seen.size >= 96) return true;
      seen.add(v);
      for (const i of users.get(v) ?? []) {
        if (!i) return true;
        if (i === 'base') {
          if (frame) return true;
          continue;
        }
        const e = effects(i);
        if (i.op === 'call') {
          const sig = calls.get(i);
          for (let n=0; n<sig.arity; ++n) {
            if (i.args[n].value !== v) continue;
            if (!frame && n === 0 && sig.paramTypes[n] === 'ptr') {
              if (access.op !== 'load') return true;
              if (directEnd?.call === i) activateDirectEnd();
              continue;
            }
            if (!frame || n !== 1) return true;
          }
          continue;
        }
        if (!frame && i.op === 'store') {
          if (saves.has(i) || (i.addr.baseReg === 'sp' && offsets.includes(i.addr.disp))) continue;
          if (directEnd && i.addr.baseReg === 'sp' && i.addr.disp === 0n && i.addr.size === 8) {
            activateDirectEnd();
            continue;
          }
        }
        if (!frame && e?.bundleMetadata?.family === 'flags' &&
            e.operationMetadata?.sourceMnemonic === 'cmp' && e.operationKind === 'value') {
          if (!pointerComparison(i,v)) return true;
          continue;
        }
        if (!frame && i.op === 'phi' && deadJoin(i)) continue;
        if ((i.op === 'bfx' || (i.op === 'un' && i.sub === 'is-zero')) &&
            i.dst?.bits === 1 && !users.has(i.dst) && i.row === v.def?.row) continue;
        const mov = i.op === 'mov' && i.args?.length === 1 && (i.sub == null ||
          (!frame && forwarded.has(i)));
        const add = i.op === 'bin' && i.sub === 'add' && i.args.length === 2 &&
          i.args[0].value === v && i.args[1].value !== v && i.args[1].bits === 64 &&
          frameDisplacement(i.args[1].value.const) &&
          (frame || (access.op === 'load' && i.args[1].value.const === BigInt(access.addr.size)) ||
           (i.args[1].value.const === 0n && i.extra?.addressSemantic === true &&
            e.bundleMetadata?.family === 'arm64-memory' && MACHINE_MEM_KINDS.has(e.operationKind)));
        if (!mov && !add && i.op !== 'phi') return true;
        work.push(i.dst);
      }
    }
    // Check after walking the whole cycle so a loop-carried step
    // can prove its own back edge, but a foreign scalar cannot.
    for (const v of seen) {
      if (v.def?.op === 'phi' && v.def.args.some(a=>!seen.has(a.value))) return true;
    }
    if (!frame) {
      if (usedDirectEnd && (!seen.has(directEnd.call.args[0].value) ||
          directEnd.stores.some(v=>!seen.has(v)))) return true;
      for (const {cmp} of comparisons.values()) {
        if (cmp.args.some(a=>!(a.value.const === 0n && (!a.value.def || a.value.def.op === 'const')) &&
            !seen.has(a.value))) return true;
      }
    }
    return false;
  };
  if (escapes(seeds,false) || (root && escapes([root],true))) return false;
  if (access.op === 'load' && access.addr.size === 1 && !access.addr.index) inputLoads.add(access);
  return true;
}

// REG-ELF-LIFTED-POINTERS (wasm-ir-v2-unk-globals.test.mjs). An
// unoptimized frame can still hold the argument in an eight-byte slot.
// Require a full-width reload used as a memory base, not just a spill.
// Entry stores precede the first load. Exclude overlapping writes before
// it, including partial stores. Only use precise fixed frame addresses.
function liftedPointerAddress(lines, stores, ir, arg, inputLoads, direct, imports, liveAddresses, irCache) {
  const instructions = ir.instructions;
  if (!Array.isArray(instructions) || stores.length > 16) return false;
  const spOk = irCache
    ? (irCache.spOk !== undefined ? irCache.spOk : (irCache.spOk = !instructions.some(i=>i.addr?.baseReg === 'sp' && !frameDisplacement(i.addr.disp))))
    : !instructions.some(i=>i.addr?.baseReg === 'sp' && !frameDisplacement(i.addr.disp));
  if (!spOk) return false;
  // REG-ELF-POINTER-WITNESS (wasm-ir-v2-unk-globals.test.mjs).
  // Only a straight-line expression can stand on its own in a display
  // without SSA argument IDs. Never override contradictory IR evidence.
  const pure = i => !i.memoryBarrier && !i.memKills?.length &&
    ['mov','phi','const','bin','un','bfx','cmp'].includes(i.op);
  if (!Number.isInteger(arg.valueId)) {
    if (direct?.machine) return false;
    return !stores.length && direct && instructions.every(i =>
      ['store','load'].includes(i.op) && i.addr?.precise && !i.memoryBarrier && !i.memKills?.length) &&
      !ir.blocks?.some(b => b.succ?.length > 1);
  }
  if (ir.entry !== 0) return false;
  // Bound repeated frame/overlap checks on large, heavily spilled lifts.
  let remainingReloads = 32;
  const frameSlot = inst => inst?.addr?.precise && inst.addr.baseReg === 'sp' &&
    inst.addr.index == null && inst.addr.size === 8 && typeof inst.addr.disp === 'bigint';
  const copyRoot = (value, stopForward = false) => {
    for (let n = 0; n < 16 && value?.bits === 64; n++) {
      const def = value.def;
      if (def?.op !== 'mov' || (stopForward && def.sub === 'memory-forward')) return value;
      if (def.sub != null || def.args?.length !== 1 || def.args[0].bits !== 64) break;
      value = def.args[0].value;
    }
    return null;
  };
  // The reload and spill must address the same frame even through
  // loop joins. Reject any incoming base other than a full-width copy
  // of the original frame. A cycle alone cannot establish the root.
  const sameFrame = (base, root) => {
    if (!root) return false;
    const seen = new Set(), work = [base];
    let reached = false;
    while (work.length) {
      const value = copyRoot(work.pop());
      if (!value || seen.size > 64) return false;
      if (value === root) { reached = true; continue; }
      if (seen.has(value)) continue;
      seen.add(value);
      const phi = value.def;
      if (phi?.op !== 'phi' || !phi.args?.length || phi.args.length > 64) return false;
      for (const a of phi.args) work.push(a.value);
    }
    return reached;
  };
  // A single equality test on a witnessed input byte admits zero and
  // nonzero. A second condition or unknown branch invalidates
  // the witness if it reaches the reload. No load is forwarded or changed by this proof.
  const inputByteTest = branch => {
    const cmp = branch.args?.[0]?.value?.def;
    const zeroBranch = branch.extra?.attributes?.machineEffects?.bundleCompleteness === 'exact' &&
      ['cbz','cbnz'].includes(branch.extra.kind) && branch.cond == null;
    if (!zeroBranch && (!['eq', 'ne'].includes(branch.cond) || cmp?.op !== 'cmp' || cmp.sub !== 'sub' ||
        cmp.args?.[1]?.value?.const !== 0n)) return false;
    let v = zeroBranch ? branch.args?.[0]?.value : cmp.args?.[0]?.value;
    for (let n = 0; n < 12 && v?.def?.op === 'mov'; n++) {
      if (!(v.bits >= 8) || ![null, 'zext', 'trunc'].includes(v.def.sub)) return false;
      v = v.def.args?.[0]?.value;
    }
    return inputLoads.has(v?.def) && v.def.block === branch.block && v.def.row < branch.row;
  };
  const hasMachineBarrier = irCache
    ? (irCache.hasMachineBarrier !== undefined ? irCache.hasMachineBarrier :
        (irCache.hasMachineBarrier = instructions.some(i=>i.op === 'store' && i.memoryBarrier && i.extra?.attributes?.machineEffects)))
    : instructions.some(i=>i.op === 'store' && i.memoryBarrier && i.extra?.attributes?.machineEffects);
  if (direct?.machine || (stores.length && hasMachineBarrier)) {
    return machinePointerWitness(lines,stores,ir,arg,inputLoads,direct,imports,liveAddresses,
      copyRoot,sameFrame,inputByteTest,irCache);
  }
  const reaches = (spill, load, offset) => {
    const root = copyRoot(spill.addr.base);
    const blocked = new Set();
    const branches = new Map();
    for (const i of instructions) {
      if (i === spill || (i.block === load.block && (i === load || i.row > load.row))) continue;
      // REG-ELF-PRESPILL-EXIT: a call or trap before the entry spill can
      // bypass every pointer use. Check earlier frame saves for overlap below.
      if (i.block === spill.block && i.row < spill.row && !pure(i) &&
          (!['store', 'load'].includes(i.op) || !i.addr?.precise || i.memoryBarrier || i.memKills?.length)) return false;
      if (!Number.isInteger(i.block)) return false;
      if (i.op === 'cbr') branches.set(i.block, i);
      else if (i.op === 'store') {
        const a = i.addr;
        if (!a?.precise || a.baseReg !== 'sp' || a.index != null ||
            !sameFrame(a.base, root) || typeof a.disp !== 'bigint' ||
            !Number.isSafeInteger(a.size) || a.size <= 0 ||
            (a.disp < offset + 8n && a.disp + BigInt(a.size) > offset)) blocked.add(i.block);
      } else if (!['br','mov','phi','const','bin','un','bfx','cmp','load'].includes(i.op) ||
                 i.memoryBarrier || i.memKills?.length) blocked.add(i.block);
    }
    // REG-ELF-SPILL-JOIN. Check every path to the first reload. Keep
    // clobbered states through merges, even if the clean edge was seen
    // first. A sibling which exits without reaching the reload is benign.
    const work = [[spill.block, false, false]];
    const seen = new Set();
    let reached = false;
    while (work.length) {
      const [block, tested, dirty] = work.pop();
      const clobbered = dirty || blocked.has(block);
      if (block === load.block) {
        if (clobbered) return false;
        reached = true;
        continue;
      }
      const key = block * 4 + (tested ? 2 : 0) + (clobbered ? 1 : 0);
      if (seen.has(key)) continue;
      if (seen.size >= 32) return false;
      seen.add(key);
      const succ = ir.blocks?.[block]?.succ;
      if (!Array.isArray(succ) || succ.length > 2) return false;
      const branch = branches.get(block);
      const uncertain = branch ? tested || succ.length !== 2 || !inputByteTest(branch) : succ.length > 1;
      for (const next of succ) {
        if (!Number.isInteger(next) || !ir.blocks[next]) return false;
        work.push([next, tested || !!branch, clobbered || uncertain]);
      }
    }
    return reached;
  };
  // REG-ELF-POINTER-WITNESS. Even a sibling which exits without
  // rejoining can read the spill as a scalar. Require known stack reads
  // and follow the frame and argument through *all* full-width copies.
  const scalarUse = root => {
    const users = new Map(), reads = [], addressRows = new Map();
    const record = (value, consumer) => {
      if (!value || typeof value !== 'object') return;
      for (const key of [value, value.def, value.id]) {
        if (key == null) continue;
        if (!users.has(key)) users.set(key, new Set());
        users.get(key).add(consumer);
      }
    };
    for (const i of instructions) {
      for (const a of i.args ?? []) record(a.value, i);
      // An index is never proof of an address base.
      record(i.addr?.index, null);
      const a = i.addr;
      if (a?.base) {
        if (!addressRows.has(a.base)) addressRows.set(a.base, new Set());
        addressRows.get(a.base).add(i.row);
      }
      if (!root || i.op !== 'load') continue;
      if (!a?.precise || !a.base || a.index != null) return true;
      if (a.baseReg !== 'sp') {
        // x29 and derived frame aliases cannot establish disjointness.
        // A read through a previously loaded pointer is not a frame read.
        if (i.loc?.kind === 'stack' || a.stack || a.baseReg === 'x29' ||
            !frameSlot(copyRoot(a.base)?.def)) return true;
        continue;
      }
      if (typeof a.disp !== 'bigint' || !Number.isSafeInteger(a.size) || a.size <= 0) return true;
      // A different SP PHI cannot prove disjointness. Include every such
      // read in the use check, even if its displacement looks unrelated.
      if (!sameFrame(a.base, root) || stores.some(([, offset]) =>
          a.disp < offset + 8n && a.disp + BigInt(a.size) > offset)) reads.push(i);
    }
    const escapes = (keys, frame) => {
      const seen = new Set();
      while (keys.length) {
        const key = keys.pop();
        if (key == null || seen.has(key)) continue;
        if (seen.size >= 128) return true;
        seen.add(key);
        for (const i of users.get(key) ?? []) {
          if (!i) return true;
          if (!frame && i.op === 'store' && frameSlot(i) && stores.some(([idx, disp]) =>
              lines[idx].row === i.row && disp === i.addr.disp)) continue;
          const copy = i.op === 'mov' && i.sub == null && i.dst?.bits === 64 &&
            i.args?.length === 1 && i.args[0].bits === 64;
          const address = !frame && i.op === 'bin' && i.sub === 'add' &&
            i.args?.length === 2 && i.args[1].value?.const === 0n && i.dst?.bits === 64 &&
            addressRows.get(i.args[0].value)?.has(i.row);
          if (!copy && !address && !(frame && i.op === 'phi' && sameFrame(i.dst, root))) return true;
          keys.push(i, i.dst, i.dst?.id);
        }
      }
      return false;
    };
    if (root && escapes([root, root.id, root.def], true)) return true;
    const keys = [arg.valueId];
    for (const i of reads) keys.push(i, i.dst, i.dst?.id);
    return escapes(keys, false);
  };
  if (!stores.length) {
    if (!direct || !Number.isInteger(direct.row)) return false;
    // A rendered dereference in a dead block or beyond a call is not
    // evidence of an input pointer. Require an entry-block use of Xn.
    const access = instructions.find(i => i.block === ir.entry && i.op === direct.op &&
      i.row === direct.row && i.addr?.precise && i.addr.index == null &&
      i.addr.disp === 0n && copyRoot(i.addr.base)?.id === arg.valueId);
    if (!access || scalarUse(null)) return false;
    return instructions.every(i => i === access || i.block !== ir.entry || i.row > access.row ||
      pure(i) || (i.op === 'load' && i.addr?.precise && !i.memoryBarrier && !i.memKills?.length));
  }
  for (const [index, offset] of stores) {
    const spill = instructions.find(i => i.row === lines[index].row && i.op === 'store' &&
      i.block === 0 && i.loc?.kind === 'stack' && frameSlot(i) && i.addr.disp === offset);
    if (!spill || !Number.isInteger(arg.valueId) || copyRoot(spill.args?.[0]?.value)?.id !== arg.valueId) continue;
    for (const use of instructions) {
      if (!['store','load'].includes(use.op) || !use.addr?.precise || use.addr.index != null) continue;
      const load = copyRoot(use.addr.base)?.def;
      if (load?.op !== 'load' || !frameSlot(load) || load.addr.disp !== offset ||
          load.block !== use.block || load.row <= spill.row || load.row >= use.row) continue;
      if (--remainingReloads < 0) return false;
      if (!sameFrame(load.addr.base, copyRoot(spill.addr.base))) continue;
      // A callee or trap after the reload may exit before the first
      // dereference. Check the entire gap, even within one basic block.
      const members = irCache
        ? (irCache.members ??= new Set(instructions))
        : new Set(instructions);
      if (!members.has(load) || !reaches(spill, load, offset) ||
          instructions.some(i => i !== load && i !== use && i.block === load.block &&
            i.row >= load.row && i.row <= use.row && !pure(i))) continue;
      if (scalarUse(copyRoot(spill.addr.base))) return false;
      if (use.op === 'load' && use.addr.size === 1 && use.addr.disp === 0n) inputLoads.add(use);
      return true;
    }
  }
  return false;
}

// Project only the JS lift's otherwise unknown LP64 slots. A recovered
// object address establishes the pointer class, not an element type. Keep
// the existing typed accesses and byte offsets. Never replace an explicit
// prototype, and never use a pointer-looking name or a cast alone.
export function projectLivePointerSignature(lines, result, opts = {}) {
  const bindings = result.ctx?.liveGlobalBindings;
  if (!bindings?.length || result.ir?.arch !== 'arm64' || opts.functionPrototype ||
      opts.functionDwarfTypes || opts.userTypes || result.types?.ret?.type !== 'unknown' ||
      result.prototype?.variadic || result.prototype?.indirectResult || result.prototype?.arguments?.length ||
      (result.types.ret.semanticType?.bits && result.types.ret.semanticType.bits !== 64) ||
      (result.prototype?.returnType && result.prototype.returnType !== 'unknown')) return lines;
  const sig = lines.findIndex(l => l.kind === 'sig');
  const signature = lines[sig]?.text;
  const m = /^uint64 ([A-Za-z_]\w*)\((uint64 a[1-8](?:, uint64 a[1-8])*)\)$/.exec(signature);
  if (!m || signature !== result.signature) return lines;
  const prelude = new Set(lines.slice(0, sig).map(l => l.text));
  const verifiedBindings = bindings.filter(b => b.provenance === 'elf-local-live-binding' &&
    typeof b.address === 'bigint' && b.size > 0 && !b.interior && !b.extentConflict && b.type === `uint8_t[${b.size}]` &&
    prelude.has(namedGlobalAddressPreludeText(b.name, b.address, b.size, true)));
  if (!verifiedBindings.length) return lines;
  const live = new Set(verifiedBindings.map(b => b.name));
  const liveAddresses = new Map(verifiedBindings.map(b => [b.address, b.size]));
  const code = declarationBearingSource(lines.map(l => l.text).join('\n')).split('\n');
  if (code.length !== lines.length) return lines;
  const next = lines.slice();
  let returned = false;
  for (let i = sig + 1; i < code.length; i++) {
    if (!/\breturn\b/.test(code[i]) || lines[i].text.trim() === 'return 0;') continue;
    const ret = /^return \(uintptr_t\)([A-Za-z_]\w*);$/.exec(lines[i].text);
    if (!ret || !live.has(ret[1])) return lines;
    next[i] = {...lines[i], text:`return ${ret[1]};`};
    returned = true;
  }
  if (!returned) return lines;
  // REG-ELF-POINTER-WITNESS. For direct uses, recognize only a
  // straight-line prefix of simple lifted assignments. An arbitrary
  // guard, label, call or earlier exit can bypass the dereference.
  const spillText = /^stack_buf\[(\d+)\] = (a[1-8]);$/;
  const storeText = /^\*\(u?int(?:8|16|32|64)_t \*\)(a[1-8]) = ([A-Za-z_]\w*|\d+);$/;
  const aliasText = /^u?int(?:8|16|32|64)_t \*([A-Za-z_]\w*) = \(u?int(?:8|16|32|64)_t \*\)(a[1-8]);$/;
  const readText = /^(?:u?int(?:8|16|32|64)_t )?([A-Za-z_]\w*) = \*([A-Za-z_]\w*);$/;
  const stackReadText = /^(?:u?int(?:8|16|32|64)_t )?\w+ = \*\(u?int(?:8|16|32|64)_t \*\)stack_buf\[\d+\];$/;
  let straightEnd = sig + 1;
  if (code[straightEnd]?.trim() === '{') {
    const simple = [spillText, storeText, aliasText, readText, stackReadText];
    while (++straightEnd < code.length) {
      const text = String(lines[straightEnd].text ?? '').trim();
      if (text && !simple.some(pattern => pattern.test(text))) break;
    }
  }
  const grouped = /^u?int(?:8|16|32|64)_t (?:\*[A-Za-z_]\w*, )+\*([A-Za-z_]\w*) = \(u?int(?:8|16|32|64)_t \*\)(a[1-8]);$/;
  const indexed = /^([A-Za-z_]\w*) = ([A-Za-z_]\w*)\[(?:\(u?int(?:32|64)_t\))?[A-Za-z_]\w*\];$/;
  const inputLoads = new Set();
  const irCache = {};
  const params = m[2].split(', ').map((param, index) => {
    const arg = result.types.args?.[index];
    const name = 'a' + (index + 1);
    if (param !== 'uint64 ' + name || arg?.reg !== 'x' + index || arg.index !== index ||
        arg.type !== 'unknown' || (arg.semanticType?.bits && arg.semanticType.bits !== 64)) return param;
    const uses = new RegExp(`\\b${name}\\b`);
    let direct = null;
    let remainingAliases = 16;
    const stores = [];
    for (let i = sig + 1; i < code.length; i++) {
      if (!uses.test(code[i])) continue;
      // declarationBearingSource masks every numeric literal as zero.
      // Compare original indices and return constants, never masked ones.
      const text = lines[i].text.trim();
      const spill = spillText.exec(text);
      if (spill && spill[2] === name && spill[1].length <= 8) {
        stores.push([i, BigInt(spill[1]) * 8n]);
        continue;
      }
      const store = storeText.exec(text);
      if (store && store[1] === name && store[2] !== name) {
        if (direct && i >= straightEnd) return param;
        direct ??= {op:'store', row:lines[i].row, machine:i >= straightEnd};
        continue;
      }
      const alias = aliasText.exec(text) ?? grouped.exec(text);
      if (alias && alias[2] === name && lines[i].kind === 'decl' && !/^a[1-8]$/.test(alias[1])) {
        if (--remainingAliases < 0) return param;
        const token = new RegExp(`\\b${alias[1]}\\b`);
        let read = false;
        for (let j = i + 1; j < code.length; j++) {
          if (!token.test(code[j])) continue;
          const use = lines[j].text.trim();
          const subscript = indexed.exec(use);
          const access = readText.exec(use) ?? subscript;
          const copy = /^([A-Za-z_]\w*) = ([A-Za-z_]\w*);$/.exec(use);
          if (read && direct?.machine && copy && copy[2] === alias[1] && copy[1] !== alias[1] &&
              text.includes('*' + copy[1] + ', ')) continue;
          if (direct && !direct.machine && (j >= straightEnd || subscript)) return param;
          if (!access || access[2] !== alias[1] || access[1] === alias[1]) return param;
          direct ??= {op:'load', row:lines[j].row, machine:!!subscript || grouped.test(text) || j >= straightEnd,
            indexed:!!subscript};
          read = true;
        }
        if (read) continue;
      }
      return param;
    }
    if ((!stores.length && !direct) || (direct?.machine && stores.length) ||
        !liftedPointerAddress(lines, stores, result.ir, arg, inputLoads, direct,
          result.ctx.pointerImports, liveAddresses, irCache)) return param;
    for (const [i] of stores) {
      next[i] = {...lines[i], text:lines[i].text.replace('= ' + name + ';', '= (uintptr_t)' + name + ';')};
    }
    return 'void *' + name;
  });
  next[sig] = {...lines[sig], text:`void *${m[1]}(${params.join(', ')})`};
  return next;
}

// Keep the producer and its shared TU cache in the original calling
// convention. A standalone pointer view is not a cross-function ABI.
// REG-WASM-FRAME-INPUTS. A manual, single-function display can use the
// same machine witnesses as the JS lift even when the WASM producer owns
// the body. The split cursor in arm64-signature-recovery.test.mjs lost
// both pointers on the switch to WASM. Use the manual compatibility graph
// only here. Never change the producer ABI or request a second rendering.
function frameInputView(model, opts, output, binding, fileBytes) {
  const { lines, pseudocode } = output;
  const signature = lines.findIndex(l => /^void\* [A-Za-z_]\w*\((?:uint64_t|void\*) a1(?:, (?:uint64_t|void\*) a[2-8])*\)$/.test(l.text));
  if (signature < 0 || !pseudocode.includes('struct stack_frame {')) return;
  const text = lines[signature].text;
  const params = text.slice(text.indexOf('(') + 1, -1).split(', ');
  const numeric = params.map((_, n) => 'uint64_t a' + (n + 1));
  if (params.some((p,n) => p !== numeric[n] && p !== 'void* a' + (n + 1))) return;
  // REG-WASM-FRAME-INPUTS. Native inference can now prove a pointer
  // before the manual view runs. Its callers still pass register words.
  // Recover the numeric producer only for verified, full-width spills.
  const producerEdits = new Map();

  // Only the manual model has this compatibility graph. Check the
  // original row/address coverage even for a truncated call summary.
  const ir = irFor(model, {rowOfAddress:opts.rowOfAddress, symbolFor:opts.symbolFor});
  if (ir?.arch !== 'arm64' || ir.compat?.projection !== 'semantic-ir-v2-to-v1' ||
      ir.instructions.length > 2048) return;
  const rows = new Map(ir.instructions.filter(i => i.op !== 'phi').map(i => [i.row,i.address]));
  if (rows.size !== model.instructions.length ||
      model.instructions.some(i => !rows.has(i.row) || rows.get(i.row) !== i.address)) return;
  const imports = verifiedElfPointerImports(fileBytes);
  const index = buildMachinePointerIndex(ir, imports);
  if (!index || !index.calls.size) return;
  const cache = {machineIndex:index}, loads = new Set();
  // REG-FRAME-INPUT-RPC. Global display keeps the live image names and
  // skips the standalone .comm declaration. For the disjointness check
  // ask the native loader about the exact indexed store base instead.
  // Never derive an object from the displayed identifier or page alone.
  if (!binding) {
    let address, width;
    for (const i of ir.instructions) {
      if (i.op !== 'store' || typeof i.addr?.base?.const !== 'bigint') continue;
      const {base, index, disp, size, scale} = i.addr;
      if (!index || disp !== 0n || ![2,4,8].includes(size) || scale !== Math.log2(size) ||
          base.const % BigInt(size) || (width && (address !== base.const || width !== size))) return;
      address = base.const;
      width = size;
    }
    if (!width) return;
    const size = wasmElfLocalBssSizes(fileBytes, [address])?.get(address);
    if (!size || size % width) return;
    binding = {address, size};
  }
  const addresses = new Map([[binding.address, binding.size]]);
  const edits = new Map();
  for (let n = 0; n < params.length; n++) {
    const reg = 'x' + n, name = 'a' + (n + 1);
    const saved = [];
    let arg;
    for (const inst of index.byBlock[0]) {
      if (inst.op !== 'store' || inst.addr.baseReg !== 'sp' || inst.addr.size !== 8) continue;
      let v = inst.args[0]?.value;
      for (let j = 0; j < 16 && v?.def?.op === 'mov'; ++j) v = v.def.args[0]?.value;
      if (v?.kind === 'arg' && v.reg === reg) {
        if (arg && arg !== v) return;
        arg = v;
        saved.push(inst);
      }
    }
    if (!arg || saved.length > 16) continue;
    const stores = saved.map((i,k) => [k,i.addr.disp]);
    if (!liftedPointerAddress(saved, stores, ir, {valueId:arg.id,reg}, loads, null, imports, addresses, cache)) continue;
    // Every printed use must be the full-width frame save represented
    // by that instruction. Preserve the exact bits of integer slots.
    // REG-WASM-FRAME-INPUTS / REG-SPILL-BYTES: byte-frame saves may
    // print as an alias-safe 8-byte __builtin_memcpy into the spill slot.
    const token = new RegExp('\\b' + name + '\\b');
    const memcpyPrefix = '__builtin_memcpy(';
    const pointer = params[n] !== numeric[n];
    const savedValue = pointer ? '(uint64_t)' + name : name;
    const memcpySuffix = ', &(uint64_t){' + savedValue + '}, sizeof(uint64_t));';
    const uses = [];
    for (let i = signature + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!token.test(l.text)) continue;
      if (!saved.some(s => s.address === l.addr)) return;
      if (/^(?:frame\.local_[0-9a-f]+|\*\(uint64_t ?\*\)v\d+|s_v\d+->f[0-9a-f]+) = (?:\(uint64_t\))?a[1-8];$/.test(l.text) &&
          l.text.endsWith(' = ' + savedValue + ';')) {
        uses.push([i, l.text.replace(' = ' + savedValue, ' = (uintptr_t)' + name)]);
        continue;
      }
      if (l.text.startsWith(memcpyPrefix) && l.text.endsWith(memcpySuffix)) {
        const dst = l.text.slice(memcpyPrefix.length, l.text.length - memcpySuffix.length);
        if (!token.test(dst) &&
            /^(?:v\d+|&?frame\.local_[0-9a-f]+|s_v\d+->f[0-9a-f]+|\(void ?\*\)\([\w\s+*()\-]+\))$/.test(dst)) {
          uses.push([i, l.text.slice(0, -memcpySuffix.length) + ', &(uint64_t){(uintptr_t)' + name + '}, sizeof(uint64_t));']);
          continue;
        }
      }
      return;
    }
    if (!uses.length) continue;
    params[n] = 'void *' + name;
    for (const [i, replacement] of uses) {
      edits.set(i, replacement);
      if (pointer) producerEdits.set(i, lines[i].text.replace(savedValue, name));
    }
  }
  // Do not publish a partially converted native signature.
  if (!edits.size || params.some(p => p.startsWith('void* '))) return;
  edits.set(signature, text.slice(0, text.indexOf('(') + 1) + params.join(', ') + ')');
  const raw = pseudocode.split('\n');
  const projected = lines.slice();
  const producer = producerEdits.size ? raw.slice() : null;
  if (producer) producerEdits.set(signature, text.slice(0, text.indexOf('(') + 1) + numeric.join(', ') + ')');
  for (const [i, replacement] of edits) {
    if (raw[i]?.trim() !== lines[i].text) return;
    if (producer && producerEdits.has(i)) producer[i] = raw[i].replace(lines[i].text, producerEdits.get(i));
    raw[i] = raw[i].replace(lines[i].text, replacement);
    projected[i] = {...lines[i], text:replacement};
  }
  if (producer) {
    output.lines = lines.map((l,i) => producerEdits.has(i) ? {...l, text:producerEdits.get(i)} : l);
    output.pseudocode = producer.join('\n');
  }
  return {lines:projected, pseudocode:raw.join('\n'), signature:edits.get(signature)};
}

export function standalonePointerView(result) {
  if (result?.engine === 'wasm') {
    const projection = result.ctx?.frameInputs;
    if (!projection || projection.lines !== result.lines || projection.original !== result.pseudocode) return result;
    // REG-FRAME-INPUT-RPC. A caller can edit a displayed row in place
    // without replacing the array or the cached C string.
    if (!Array.isArray(projection.rows) || result.lines.length !== projection.rows.length ||
        projection.rows.some(({text, addr, row, addresses},i) => {
          const current = result.lines[i];
          const actual = current?.source?.addresses;
          return !current || current.text !== text || current.addr !== addr || current.row !== row ||
            (addresses === undefined ? actual !== undefined : !Array.isArray(actual) ||
              actual.length !== addresses.length || addresses.some((a,j) => a !== actual[j]));
        })) return result;
    const {lines, pseudocode, signature} = projection.view;
    return { ...result, lines:structuredClone(lines), pseudocode, signature };
  }
  if (result?.engine !== 'js' || !result.ctx?.liftedPointerView || !Array.isArray(result.lines)) return result;
  const lines = projectLivePointerSignature(result.lines, result);
  if (lines === result.lines) return result;
  const view = { ...result, lines, signature:lines.find(l => l.kind === 'sig').text,
    pseudocode:renderLiftedLines(lines) };
  if (result.renderProvenance != null) {
    view.renderProvenance = buildRenderProvenance({
      result:view, snapshotId:result.renderProvenance.snapshotId ?? null,
      budget:result.renderProvenance.budget ?? null,
    });
  }
  return view;
}

function applyFallbackStackFrameLift(res, model, opts) {
  if (!res || typeof res !== 'object') return res;
  if (
    opts?.preserveRegisterLevel === true
    || opts?.phase8PrepareProof === true
    || opts?.phase8ProofOnlyRewrites === true
    || opts?.forceLegacyDecompiler === true
    || opts?.semanticIR === false
  ) {
    return res;
  }
  const arch = detectModelArchitecture(model, opts);
  const isArm64Ilp32 = arch === 'arm64_32';
  const isArm64 = arch === 'arm64' || arch === 'aarch64' || isArm64Ilp32 || arch === 'arm64e';
  const isX86_64 = arch === 'x86_64' || arch === 'amd64';
  if (!isArm64 && !isX86_64) return res;
  if (!Array.isArray(res.lines) || res.lines.length === 0) return res;
  const hasPseudoStackFrame = liftHintWasm(res.lines,true,opts) ?? res.lines.some((line) => {
    const text = typeof line === 'string' ? line : (line && typeof line === 'object' ? String(line.text ?? '') : '');
    return /\b__hex_stack_frame\b/.test(text);
  });
  if (!hasPseudoStackFrame) return res;

  try {
    const insns = model?.instructions;
    let baseAddr = null;
    if (opts?.addr != null) {
      baseAddr = toBigIntSafe(opts.addr);
    } else if (insns?.[0]?.address != null) {
      baseAddr = toBigIntSafe(insns[0].address);
    }
    const funcName = String(opts?.name ?? model?.name ?? '');
    const { liftOpts, structRegistry, addrHex } = buildReexecutableLiftOpts(model, opts, {
      isArm64Ilp32,
      baseAddr,
      funcName,
    });
    const normalizedLines = normalizeStackSlotAliases(res.lines,liftOpts);
    const lifted = liftReexecutableLines(normalizedLines, liftOpts);
    if (!lifted?.applied || !Array.isArray(lifted.lines) || lifted.lines.length === 0) {
      return res;
    }
    try {
      const extracted = liftOpts.autoWasm || liftOpts._nativeLayouts.native ? liftOpts._nativeLayouts : extractInferredParamStructs(lifted.lines, liftOpts._outInferredTypedefs);
      for (const entry of extracted) {
        if (addrHex) mergeIntoStructRegistry(structRegistry, `addr:${addrHex}`, entry.paramIdx, entry, liftOpts);
        if (funcName) mergeIntoStructRegistry(structRegistry, `name:${funcName}`, entry.paramIdx, entry, liftOpts);
      }
      if (Array.isArray(extracted.calleeArgs)) {
        for (const ca of extracted.calleeArgs) {
          if (ca.calleeAddrHex) mergeIntoStructRegistry(structRegistry, `addr:${ca.calleeAddrHex}`, ca.argIdx, ca, liftOpts);
          if (ca.calleeName) mergeIntoStructRegistry(structRegistry, `name:${ca.calleeName}`, ca.argIdx, ca, liftOpts);
        }
      }
    } catch (error) {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      // Fail-closed: cross-function struct propagation is best-effort.
    }
    const rendered = renderLiftedLines(lifted.lines);
    if (!rendered.trim()) return res;
    const rebuiltSourceMap = rebuildLiftedSourceMap(lifted.lines, res.sourceMap);
    const updated = {
      ...res,
      pseudocode: rendered,
      lines: lifted.lines,
      sourceMap: rebuiltSourceMap,
    };
    if (arch === 'arm64' && res.ctx?.liveGlobalBindings?.length && !model?.functionPrototype &&
        !opts.functionPrototype && !opts.functionDwarfTypes && !opts.userTypes && !opts.engineOnly) {
      updated.ctx = { ...res.ctx, liftedPointerView:true };
      // REG-ELF-LIFTED-POINTERS. The compatibility IR also reports
      // truncated for unknown call summaries. Admit those calls only
      // after checking original row coverage and verified PLT targets.
      if (!opts.autoWasm && !model.truncated && !res.ctx.unknownInstructions &&
          model.instructions?.length <= 512 && res.ir?.instructions?.length <= 2048 &&
          res.ir.instructions.some(i=>i.op === 'call')) {
        const rows = new Map(res.ir.instructions.filter(i=>i.op !== 'phi').map(i=>[i.row,i.address]));
        if (rows.size === model.instructions.length &&
            model.instructions.every(i=>rows.has(i.row) && rows.get(i.row) === i.address)) {
          updated.ctx.pointerImports = verifiedElfPointerImports(opts.fileBytes);
        }
      }
    }
    if (res.renderProvenance != null) {
      try {
        updated.renderProvenance = buildRenderProvenance({
          result: updated,
          snapshotId: res.renderProvenance?.snapshotId ?? null,
          budget: opts?.renderProvenanceBudget,
          shouldAbort: opts?.shouldAbort,
        });
      } catch {
        delete updated.renderProvenance;
      }
    }
    return updated;
  } catch {
    return res;
  }
}

function isArm64Model(model, opts) {
  const arch = detectModelArchitecture(model, opts);
  return arch === 'arm64' || arch === 'arm64e' || arch === 'arm64_32';
}

// Selector labels/arity are navigation evidence, not a bound method ABI.
function jsSelectorStubAbiUnproven(model, opts) {
  return isArm64Model(model, opts) && Array.isArray(model?.calls) && model.calls.some((call) =>
    call?.indirect !== true && toBigIntSafe(call?.target) != null && isObjcMsgSendStubName(call?.name));
}

function hasExplicitTailAbi(insn, target, opts) {
  let proto = insn.callPrototype ?? null;
  if (!proto && typeof opts.callPrototypeFor === 'function') {
    try {
      proto = opts.callPrototypeFor(target, insn);
    } catch {
      recordFallback('decompile:legacy_tail_prototype_unavailable');
    }
  }
  if (!proto || typeof proto !== 'object' || proto.variadic === true) return false;
  const args = proto.args ?? proto.parameters ?? proto.params ?? proto.arguments;
  const declaredType = (t) => typeof t === 'string' && !/^(?:unknown|auto|\?)?$/i.test(t.trim());
  const typedArgs = Array.isArray(args)
    ? (proto.arity == null || proto.arity === args.length) &&
      args.every((arg) => declaredType(typeof arg === 'string' ? arg : arg?.type))
    : proto.arity === 0;
  const typedReturn = proto.returnsValue === false || declaredType(proto.returnType);
  return typedArgs && typedReturn;
}

function jsLegacyTailAbiUnproven(model, opts) {
  if ((opts.forceLegacyDecompiler !== true && opts.semanticIR !== false) || !isArm64Model(model, opts) ||
      !Array.isArray(model?.instructions) || !Array.isArray(model?.calls)) return false;
  const byRow = new Map(model.calls.map((call) => [call?.row, call]));
  return model.instructions.some((insn) => {
    // Only B already classified as outgoing, never BL or an indirect transfer.
    if (insn?.mnemonic !== 'b' || insn.isTailCall !== true) return false;
    const target = toBigIntSafe(insn.callTarget);
    const call = byRow.get(insn.row);
    if (!call || call.indirect === true) return false;
    if (target == null || target < 0n || target !== toBigIntSafe(call.target)) return true;
    // Names and prototypes cannot repair contradictory bytes; preserve text-only compatibility.
    if ([insn.word, insn.encodingWord, insn.rawBytes, insn.bytes].some((item) => item != null)) {
      const effects = liftArm64ControlEffects({ ...insn, instructionId: `legacy-tail:${insn.row}` });
      if (effects?.metadata?.targetEncodingVerified !== true ||
          toBigIntSafe(effects.controlEffect?.target?.value) !== target) return true;
    }
    if (isObjcMsgSendStubName(call.name)) return false;
    const signature = knownCallSignature(call.name);
    if (signature?.retType && !signature.variadic && Array.isArray(signature.paramTypes)) return false;
    return !hasExplicitTailAbi(insn, target, opts);
  });
}

// Final-result engine provenance (telemetry counters plus DTO `engine` and
// `fallbackReason` fields):
// `decompile_result_wasm` counts results produced by the unified WASM engine,
// `decompile_result:js` / `decompile_result:canonical` count the other routes.
// Nested helper decompiles inside the WASM bridge never touch these counters,
// so measurement harnesses can attribute each top-level result exactly.
export function decompile(model, opts = {}) {
  const fast = tryDecompileFastPath(model, opts);
  if (fast.result) return fast.result;
  return decompileJsFallback(model, opts, fast.fallbackReason);
}

/**
 * The first half of `decompile()`: the canonical snapshot or the WASM engine.
 * Returns `{ result }` when one of them produced the final result, otherwise
 * `{ result: null, fallbackReason }`; the caller then finishes with
 * `decompileJsFallback(model, opts, fallbackReason)` on the same `model` and
 * `opts` (possibly on another thread). `decompile()` is exactly these two
 * calls, so splitting them never changes the output.
 */
export function tryDecompileFastPath(model, opts = {}) {
  const aliases = displayAliases(opts, model);
  const fast = decompileFast(model, aliases?.options ?? opts);
  if (aliases && fast.result) fast.result = aliases.project(fast.result);
  return fast;
}

function decompileFast(model, opts) {
  // #10308: a UI presentation can retain stale JS C (even with copied
  // native status flags). Strict requests need a native result for this
  // model/options; the cached DTO is not that authority.
  const canonical = opts.autoWasm || opts.engineOnly ? null : canonicalSnapshot(model);
  if (canonical) {
    recordFallback('decompile_result:canonical');
    const arch = detectModelArchitecture(model, opts);
    const result = withholdUnmodeledArm64SimdConversion(canonical, model?.instructions, arch);
    return {
      result: markUnprovenArm64WideReturn({ ...result, engine: 'canonical' },
        opts.functionPrototype ?? model?.functionPrototype, arch),
      fallbackReason: null,
    };
  }
  const { result: wasmRes, fallbackReason } = tryWasmDecompile(model, opts);
  if (wasmRes) {
    recordWasmCall('decompile_result_wasm');
    return { result: { ...wasmRes, engine: 'wasm' }, fallbackReason: null };
  }
  // REG-ARM64-ENGINE-ONLY (tests/arm64-engine-policy.test.mjs): the product
  // app names the rejection and offers Assembly. Only legacy callers
  // outside the product can reach the compatibility renderer.
  const limit = fallbackReason === 'wasm_rejected' ? arm64DecompileLimit() : null;
  if (opts?.autoWasm) autoWasmRequired('decompile', fallbackReason, limit);
  // An engine that trapped or never loaded says nothing about the function.
  if (opts?.engineOnly) autoWasmRequired('decompile', fallbackReason === 'wasm_rejected' && !wasArm64DecompileRejected() ? 'wasm_failed' : fallbackReason, limit);
  return { result: null, fallbackReason };
}

/** The second half of `decompile()`: the JS decompiler after the fast path declined. */
export function decompileJsFallback(model, opts = {}, fallbackReason = null) {
  const aliases = displayAliases(opts, model);
  const result = decompileFallback(model, aliases?.options ?? opts, fallbackReason);
  return aliases ? aliases.project(result) : result;
}

function decompileFallback(model, opts, fallbackReason) {
  if (opts?.autoWasm || opts?.engineOnly) autoWasmRequired('decompile', fallbackReason ?? 'js_fallback');
  recordFallback('decompile_result:js');
  let jsRes;
  if (getEngineMode(opts) === 'js') {
    const prevMode = globalThis.__HEX_ENGINE_MODE__;
    globalThis.__HEX_ENGINE_MODE__ = 'js';
    try {
      jsRes = applyFallbackStackFrameLift(baseDecompile(model, opts), model, opts);
    } finally {
      if (prevMode === undefined) {
        delete globalThis.__HEX_ENGINE_MODE__;
      } else {
        globalThis.__HEX_ENGINE_MODE__ = prevMode;
      }
    }
  } else {
    jsRes = applyFallbackStackFrameLift(baseDecompile(model, opts), model, opts);
  }
  const publication = {
    engine: 'js',
    fallbackReason: fallbackReason ?? 'wasm_rejected',
  };
  const arch = detectModelArchitecture(model, opts);
  jsRes = withholdUnmodeledArm64SimdConversion(jsRes, model?.instructions, arch);
  jsRes = markUnprovenArm64WideReturn(jsRes, opts.functionPrototype ?? model?.functionPrototype, arch);
  const reasons = [];
  if (jsSelectorStubAbiUnproven(model, opts)) reasons.push('unknown-call-arguments');
  if (jsLegacyTailAbiUnproven(model, opts)) reasons.push('opaque-external-branch');
  if (reasons.length) {
    publication.partial = true;
    // Keep existing stronger statuses, regardless of the producer's schema.
    const prior = jsRes?.completeness ?? jsRes?.status?.completeness;
    if ((prior == null || prior === 'complete') && !jsRes?.unsupported && !jsRes?.truncated &&
        jsRes?.status?.completeness !== 'unsupported' && jsRes?.status?.completeness !== 'truncated') {
      publication.completeness = 'partial';
    }
    const lossReasons = Array.isArray(jsRes?.lossReasons) ? jsRes.lossReasons : [];
    publication.lossReasons = [...new Set([...lossReasons, ...reasons])];
  }
  if (jsRes && typeof jsRes === 'object' && !Object.isFrozen(jsRes)) {
    return Object.assign(jsRes, publication);
  }
  return { ...jsRes, ...publication };
}

/** Explicit asynchronous optimization; the default decompile stays synchronous. */
export async function decompileWithProof(model, options = {}, proofOptions = {}) {
  const result = decompile(model,{...options,phase8Optimize:false,phase8PrepareProof:true,phase8ProofOnlyRewrites:true});
  return optimizeSemanticDecompilation(result,{...proofOptions,requireProofOnlyRewrites:true});
}
