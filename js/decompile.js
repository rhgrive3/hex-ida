/* Thin conflict-resistant wrapper around the exact main decompiler snapshot.
 * `decompile-base.js` remains the compatibility implementation. Canonical
 * Semantic-v2 function results can attach a presentation-only model carrying
 * the already-produced decompiler snapshot; never re-decompile that snapshot
 * through the legacy architecture path. */
import { decompile as baseDecompile } from './decompile-base.js';
import { markUnprovenArm64WideReturn } from './analysis/arm64-wide-return-publication.js';
import { withholdUnmodeledArm64SimdConversion } from './analysis/arm64-simd-conversion-publication.js';
import { optimizeSemanticDecompilation } from './decompiler/pipeline.js';
import {
  getEngineMode,
  isObjcMethodSymbol,
  isWasmEngineAvailable,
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
// display entry point should request the same native producer. Explicit
// manual JS mode and other architectures keep their own engine selection.
export function arm64DisplayOptions(app, model = null) {
  const arch = String(app?.store?.get?.('architecture') || app?.store?.get?.('capability')?.architecture
    || app?.currentSlice?.()?.capability?.architecture || detectModelArchitecture(model)).trim().toLowerCase();
  return (arch === 'arm64' || arch === 'aarch64') && getEngineMode() !== 'js'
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
      symbolFor: opts?.symbolFor ?? model?.symbolFor ?? null,
      readBytes: opts?.readBytes ?? model?.readBytes ?? null,
      fileBytes: opts?.fileBytes ?? model?.fileBytes ?? null,
      sections: opts?.sections ?? model?.sections ?? null,
      functionPrototype: opts?.functionPrototype ?? model?.functionPrototype ?? null,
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
  if (words.length && getEngineMode(options)!=='js') {
    const mask=wasmDiscoveryDecisions(words instanceof Uint32Array ? words : Uint32Array.from(words),19,words.length);
    if (mask) {
      const addresses=[];
      for (let i=0;i<mask.length;++i) if (mask[i]) addresses.push(baseAddr+BigInt(i*4));
      return addresses;
    }
  }
  if (options.autoWasm && words.length) autoWasmRequired('code_breaks','hex_auto_structure');
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] >>> 0;
    const ends = (w & 0xfc000000) >>> 0 === 0x14000000 // b
      || (w & 0xfffffc1f) >>> 0 === 0xd61f0000 // br
      || (w & 0xfffff800) >>> 0 === 0xd61f0800 // braaz, brabz
      || (w & 0xfffff800) >>> 0 === 0xd71f0800 // braa, brab
      || (w & 0xfffffc1f) >>> 0 === 0xd65f0000 // ret
      // #10170: mirror ARM64 PAC return bounds for manual JS mode.
      // decompiler-provenance-initial-jump.test.mjs covers immediate and register forms.
      || (w & 0xfffffbe0) >>> 0 === 0xd65f0be0 // retaa, retab, retaasppcr, retabsppcr
      || (w & 0xffc0001f) >>> 0 === 0x5500001f // retaasppc, retabsppc
      || w === 0xd69f03e0 || w === 0xd69f0bff || w === 0xd69f0fff // eret, eretaa, eretab
      || (w & 0xffe0001f) >>> 0 === 0xd4200000 // brk
      || (w & 0xffff0000) >>> 0 === 0; // udf
    if (ends) out.push(baseAddr + BigInt(i * 4));
  }
  return out;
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
  const canonical = canonicalSnapshot(model);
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
  // app names the rejection and offers Assembly. The JavaScript renderer runs
  // on ARM64 only when somebody asks for it.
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
  if (opts?.autoWasm) autoWasmRequired('decompile',fallbackReason ?? 'js_fallback');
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
