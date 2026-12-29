export { ResumableStructuralAnalysis, STRUCTURAL_ANALYSIS_STAGES, runResumableStructuralAnalysis } from './analysis/resumable-analysis.js';
import { stableDigest, jsonSafe } from './core/identity/index.js';
/*
 * 自動解析 — 利用者が何も指示しなくても、分かることを全部やる。
 * 重い処理は索引 → 採点 → pinpoint → 深掘りの順で、失敗を隠さない。
 */
import { GOALS, goalFromPreset } from './goals.js';
import { automaticRttiGoals } from './analysis/cxx/rtti-goal-seeder.js';
import { prepareRankContextSteps, rankAutoCandidatesSteps } from './rank.js';
import { nextTurn, paceSteps } from './core/steps.js';
import { vendorsOf } from './vendors.js';
import { stripHeavyIrRefs } from './dataflow.js';
import { pinpointField, pinpointFunction, pinpointLocation, pinpointWorkerStartup } from './pinpoint.js';
import { preferSavedValue } from './analysis/saved-value-answer.js';
import { VERDICT } from './evidence.js';
import { wasmStructuralSteps } from './analysis/wasm-suite.js';

const SIGNALS = [
  { id: 'endpoint', level: 'high', re: /^https?:\/\/[^\s"']{4,}/i, max: 12 },
  { id: 'anticheat', level: 'high', re: /cheat|jailbr|jailbroken|cydia|frida(?!y)|substrate|tamper|integrity|debugger|ptrace|sandbox_?check|不正|改造|チート/i, max: 8 },
  { id: 'crypto', level: 'normal', re: /\baes\b|\bsha(1|256|512)\b|\bhmac\b|\brsa\b|encrypt|decrypt|cipher|keychain|private_?key/i, max: 8 },
  { id: 'ads', level: 'normal', re: /admob|applovin|unityads|ironsource|vungle|tapjoy|adjust\.com|appsflyer|interstitial|rewarded[\s_-]?(?:ads?|video|interstitial)/i, max: 6 },
  { id: 'purchase', level: 'high', re: /storekit|skpayment|receipt|verifyreceipt|subscription|in_?app_?purchase/i, max: 6 },
  { id: 'debuglog', level: 'low', re: /\bdebug\b|verbose|assert|FIXME/i, caseRe: /\bTODO\b/, max: 4 },
  { id: 'path', level: 'low', re: /^\/(Users|var|private|tmp|Applications)\/[^\s"']{4,}/, max: 6 },
  { id: 'depth_state', level: 'normal', re: /(?:\b(?:glDepthFunc|glDepthMask|glClearDepthf?|glDepthRangef?|GL_DEPTH_TEST|rl(?:Enable|Disable)Depth(?:Test|Mask)|DepthEnable|DepthTest|ZTest|ZWrite|DepthFunc|DepthWriteMask|OMSetDepthStencilState|OMSetDepthBounds|CreateDepthStencilState|vkCmdSetDepth(?:TestEnable|WriteEnable|CompareOp|BoundsTestEnable|Bounds|Bias)|depthTestEnable|depthWriteEnable|depthCompareOp|depthCompareFunction|isDepthWriteEnabled|MTLDepthStencilDescriptor|MTLDepthStencilState|VkPipelineDepthStencilStateCreateInfo)\b|setDepth(?:CompareFunction|WriteEnabled|StencilState):?)/, max: 12 },
  { id: 'bone_coords', level: 'normal', re: /(?:\b(?:GetBoneMatrix|GetBoneLocation|GetBoneQuaternion|GetBoneTransform|GetBoneWorldPosition|GetBonePosition|GetSocketTransform|GetSocketLocation|BoneSpaceTransforms|CachedComponentSpaceTransforms|ComponentToWorld|FBoneContainer|HumanBodyBones|SkinnedMeshRenderer|USkinnedMeshComponent|USkeletalMeshComponent|UpdateModelAnimationBones|UpdateModelAnimation|LoadModelAnimations|LoadBoneInfoGLTF|BuildPoseFromParentJoints|boneNormalMatrices|vertexBoneWeights|boneMatrices|BoneMatrices|jointMatrices|JointMatrices|skinMatrices|SkinningMatrices|inverseBindMatrices|boneTransforms|BoneTransforms|get_bindposes|get_boneWeights|get_rootBone|get_bones)\b)/, max: 12 },
  { id: 'visibility_occlusion', level: 'normal', re: /(?:\b(?:GL_ANY_SAMPLES_PASSED|GL_SAMPLES_PASSED|GLAD_GL_ARB_occlusion_query2?|GL_ARB_occlusion_query|MTLVisibilityResultMode|visibilityResultBuffer|D3D11_QUERY_OCCLUSION|D3D12_QUERY_TYPE_OCCLUSION|D3D12_QUERY_TYPE_BINARY_OCCLUSION|VK_QUERY_TYPE_OCCLUSION|LineOfSightTo|LineTraceSingleByChannel|LineTraceSingleByObjectType|LineTraceSingleByProfile|WasRecentlyRendered|bHiddenInGame|SetActorHiddenInGame|HZBOcclusion|TestPlanesAABB|CalculateFrustumPlanes|OnBecameVisible|OnBecameInvisible|GetRayCollision(?:Mesh|Box|Sphere|Triangle|Quad)|OcclusionQuery|OcclusionCulling|IsOccluded|FrustumCull|IsInFrustum|ViewFrustum|CheckLineOfSight|HasLineOfSight)\b|setVisibilityResultMode:?)/, max: 12 },
  { id: 'view_proj_matrix', level: 'normal', re: /(?:\b(?:ProjectWorldLocationToScreen|ProjectWorldToScreen|DeprojectScreenPositionToWorld|FViewMatrices|FSceneView|WorldToScreenPoint|WorldToViewportPoint|ScreenToWorldPoint|get_worldToCameraMatrix|set_worldToCameraMatrix|get_projectionMatrix|set_projectionMatrix|GetGPUProjectionMatrix|GetWorldToScreen|GetWorldToScreenEx|GetCameraMatrix|MatrixLookAt|MatrixPerspective|MatrixOrtho|MatrixFrustum|rlFrustum|rl(?:Get|Set)Matrix(?:Modelview|Projection(?:Stereo)?)|XMMatrixLookAt(?:LH|RH)|XMMatrixLookTo(?:LH|RH)|XMMatrixPerspectiveFov(?:LH|RH)|XMMatrixOrthographic(?:LH|RH)|WorldToScreen|ScreenToWorld|ViewProjectionMatrix|viewProjectionMatrix|ViewProjection|MVPMatrix|ModelViewProjection|mvpMatrix|matMVP|ViewMatrix|viewMatrix|matView|ProjectionMatrix|projectionMatrix|matProj|GetViewProjectionMatrix|GetViewMatrix|GetProjectionMatrix)\b)/, max: 12 },
  { id: 'aim_assist', level: 'normal', re: /(?:\b(?:AimAssist(?:Enabled|Settings|Config|Strength|Weight|Scale|Factor|Sensitivity|Range|MaxRange|Distance|Angle|FOV|Fov|Cone|Radius|Magnetism|Friction|Slowdown|Damping|Pull|Snap|Adhesion)?|aimAssist|bEnableAimAssist|enableAimAssist|(?:Set|Is)AimAssistEnabled|(?:Update|Apply|Calc|Compute|Process)AimAssist|UAimAssistTargetManagerComponent|UAimAssistInputModifier|FAimAssist(?:Settings|Filter|TargetOptions)|ULyraAimAssistTargetComponent|AimMagnetism|Magnetism(?:Strength|Range|Radius|Angle)|StickyAim(?:Strength)?|AutoAim(?:Strength)?|AimLock|LockOnAssist|TrackingAssist|SnapAim|ReticleAdhesion|TargetAdhesion|AimFriction|ReticleFriction(?:Range)?|AimSlowdown|(?:Inner|Outer)AimAssistRadius|aim_assist(?:_strength|_range|_fov|_angle)?|aim_magnetism|sticky_aim|auto_aim|aim_friction|aim_slowdown)\b)/, max: 12 },
];
const ALL_SIGNALS_RE = new RegExp(
  SIGNALS.flatMap((sig) => (sig.caseRe ? [`(?:${sig.re.source})`, `(?:${sig.caseRe.source})`] : [`(?:${sig.re.source})`])).join('|'),
  'i',
);

function lowerBoundBig(values, target) {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * Fairly sample the whole function range rather than silently taking the first
 * N addresses. This prevents late executable regions/functions from starving.
 */
function fairFunctionList(symbols, region, max = 20000) {
  if (!symbols?.funcs?.length) return [];
  if (!region) {
    // SymbolIndex.functionList() returns a plain, silently truncated Array with
    // no completeness metadata, and readers treat missing metadata fail-open.
    // Publish the authority explicitly: a list cut at `max` is a sample, not a
    // complete inventory (#4044).
    const list = symbols.functionList?.(region, max) || [];
    const total = Number.isSafeInteger(symbols.functionCount) ? symbols.functionCount : list.length;
    Object.defineProperties(list, {
      complete: { value: list.length >= total, enumerable: false },
      sampled: { value: list.length < total, enumerable: false },
      totalFunctions: { value: total, enumerable: false },
    });
    return list;
  }
  const lo = region.vmAddr;
  const hi = region.vmAddr + region.size;
  const first = lowerBoundBig(symbols.funcs, lo);
  const last = lowerBoundBig(symbols.funcs, hi);
  const total = Math.max(0, last - first);
  if (!total) return [];
  const count = Math.min(max, total);
  const indexes = [];
  if (total <= max) {
    for (let i = first; i < last; i++) indexes.push(i);
  } else {
    const seen = new Set();
    for (let slot = 0; slot < count; slot++) {
      const rel = count === 1 ? 0 : Math.round(slot * (total - 1) / (count - 1));
      const idx = first + rel;
      if (!seen.has(idx)) { seen.add(idx); indexes.push(idx); }
    }
  }
  const hasDirectEnd = typeof symbols._functionEnd === 'function';
  const hasDirectAddrs = symbols.addrs?.length > 0 && Array.isArray(symbols.names);
  const renames = symbols.renames instanceof Map && symbols.renames.size > 0 ? symbols.renames : null;
  let symCursor = hasDirectAddrs ? lowerBoundBig(symbols.addrs, symbols.funcs[indexes[0]]) : 0;
  const out = indexes.map((idx) => {
    const addr = symbols.funcs[idx];
    const end = hasDirectEnd ? symbols._functionEnd(idx) : (symbols.functionAt?.(addr)?.end ?? null);
    let name = null;
    if (renames) name = renames.get(addr.toString()) || null;
    if (name == null) {
      if (hasDirectAddrs) {
        while (symCursor < symbols.addrs.length && symbols.addrs[symCursor] < addr) symCursor++;
        while (symCursor + 1 < symbols.addrs.length && symbols.addrs[symCursor + 1] === addr) symCursor++;
        if (symCursor < symbols.addrs.length && symbols.addrs[symCursor] === addr) {
          name = symbols.names[symCursor] || null;
        }
      } else {
        name = symbols.nameAt?.(addr) || null;
      }
    }
    return { addr, end, name, size: end != null ? end - addr : null };
  });
  Object.defineProperties(out, {
    complete: { value: total <= max, enumerable: false },
    sampled: { value: total > max, enumerable: false },
    totalFunctions: { value: total, enumerable: false },
  });
  return out;
}

function fallbackFunctionEnd(symbols, addr, region) {
  const funcs = symbols?.funcs;
  if (!funcs || !funcs.length) return null;
  const idx = lowerBoundBig(funcs, addr);
  if (idx < 0 || idx >= funcs.length || funcs[idx] !== addr) return null;
  if (typeof symbols._containmentBound === 'function') {
    const bound = symbols._containmentBound(idx);
    if (bound != null && bound > addr) return bound;
  }
  const regionEnd = (region && region.vmAddr != null && region.size != null)
    ? BigInt(region.vmAddr) + BigInt(region.size)
    : null;
  const next = idx + 1 < funcs.length ? funcs[idx + 1] : null;
  if (next != null && next > addr && next - addr <= 0x40000n) {
    return regionEnd != null && regionEnd < next ? regionEnd : next;
  }
  if (regionEnd != null && regionEnd > addr) {
    const capped = addr + 0x40000n;
    return regionEnd < capped ? regionEnd : capped;
  }
  return null;
}

export function notableFunctions(program, symbols, region, limit = 12) {
  if (!program || !symbols || !symbols.functionCount) return [];
  const list = fairFunctionList(symbols, region, 20000);
  const canFastRange = region != null && program.symbols === symbols && typeof program._regionFor === 'function';
  const out = [];
  for (const f of list) {
    const rawRange = (canFastRange && f.end !== undefined)
      ? { start: f.addr, end: f.end, region: program._regionFor(f.addr) || program.region }
      : program.functionRange(f.addr);
    if (!rawRange) continue;
    const end = rawRange.end != null ? rawRange.end : fallbackFunctionEnd(symbols, rawRange.start, rawRange.region || region);
    if (end == null || end <= rawRange.start) continue;
    const range = rawRange.end != null ? rawRange : { ...rawRange, end };
    const stats = program.statsOf(range.start, range.end);
    if (!stats.total) continue;
    const called = program.callCountOf(f.addr);
    const reasons = [];
    let score = 0;
    if (called >= 2) {
      const p = Math.min(18, called * 3); score += p;
      reasons.push({ code: 'called', points: p, detail: { n: called } });
    }
    if (stats.numeric) {
      const p = Math.min(12, stats.numeric * 3); score += p;
      reasons.push({ code: 'numeric', points: p, detail: { mul: stats.mul, div: stats.div, fmul: stats.fmul } });
    }
    if (stats.store && stats.load) {
      const p = Math.min(10, stats.store * 2); score += p;
      reasons.push({ code: 'readwrite', points: p, detail: { load: stats.load, store: stats.store } });
    }
    if (f.name) { score += 6; reasons.push({ code: 'named', points: 6, detail: { name: f.name } }); }
    if (stats.cmp >= 2) { score += 4; reasons.push({ code: 'compare', points: 4, detail: { n: stats.cmp } }); }
    if (stats.total > 1500) { score -= 10; reasons.push({ code: 'huge', points: -10, detail: { n: stats.total } }); }
    if (score <= 6) continue;
    out.push({ addr: f.addr, name: f.name, score, reasons, stats, called, range, sampleComplete: list.complete !== false });
  }
  out.sort((a, b) => b.score - a.score || (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
  const normalizedLimit = (typeof limit === 'number' && Number.isFinite(limit) && Number.isInteger(limit))
    ? Math.max(0, limit)
    : 12;
  const result = out.slice(0, normalizedLimit);
  Object.defineProperties(result, {
    complete: { value: list.complete !== false, enumerable: false },
    sampled: { value: list.sampled === true, enumerable: false },
  });
  return result;
}

/**
 * Keep interesting dead/unreferenced strings visible as data, but mark them
 * explicitly non-actionable. Only proven code xrefs may drive next-step advice.
 */
// The xref span must be the string's original UTF-8 byte extent (#5698).
// Producer contract (worker scanStrings): display text is control-escaped
// (`\t`/`\r`/`\n`), and the emitted byteLength is the raw run's extent. A
// non-escape display code point has a determined UTF-8 width (1..4 bytes by
// code-point range). An escape is ambiguous from the display alone — a real
// escaped control is 1 raw byte but a literal backslash+letter is 2 — so it
// counts 1..2. From the display text that gives a provable [minRaw, maxRaw]
// window; a carried byteLength outside it (or of the wrong type) is a
// forged/malformed authority and fails closed.
function producerByteExtentWindow(text) {
  let minRaw = 0;
  let maxRaw = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x5c && (text[i + 1] === 't' || text[i + 1] === 'r' || text[i + 1] === 'n')) {
      // Ambiguous from the display alone: a real escaped control is 1 raw
      // byte, a literal backslash+letter is 2. The window admits both so a
      // genuine producer extent is never rejected (#5698 completeness).
      minRaw += 1;
      maxRaw += 2;
      i++;
      continue;
    }
    const unit = text.codePointAt(i);
    if (unit > 0xffff) i++;
    // A non-escape decoded code point has a determined UTF-8 width: the
    // producer scanned raw UTF-8, so U+0020..U+007E came from 1 byte,
    // U+0080..U+07FF from 2, U+0800..U+FFFF from 3, astral from 4. Both
    // window edges take that exact width — a smaller claimed byteLength
    // (e.g. a truncated slice) must not become xref authority (#5698).
    const width = unit <= 0x7f ? 1 : unit <= 0x7ff ? 2 : unit <= 0xffff ? 3 : 4;
    minRaw += width;
    maxRaw += width;
  }
  return { minRaw, maxRaw };
}

// Returns the authoritative raw byte span, or null when the entry carries no
// provable extent (missing byteLength falls back to the provable minimum; a
// malformed/forged carried value gets no xref authority at all).
function toBigIntAddress(addr) {
  if (typeof addr === 'bigint') return addr >= 0n ? addr : null;
  if (typeof addr === 'number') return Number.isSafeInteger(addr) && addr >= 0 ? BigInt(addr) : null;
  if (typeof addr === 'string') {
    const text = addr.trim();
    if (/^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(text)) {
      try {
        const v = BigInt(text);
        return v >= 0n ? v : null;
      } catch { return null; }
    }
  }
  return null;
}

function stringByteSpan(s) {
  if (typeof s?.text !== 'string') return null;
  const carried = s.byteLength;
  if (carried === undefined || carried === null) {
    const { minRaw } = producerByteExtentWindow(s.text);
    return minRaw > 0 ? minRaw : null;
  }
  if (typeof carried !== 'number' || !Number.isSafeInteger(carried) || carried <= 0) {
    return null;
  }
  const { minRaw, maxRaw } = producerByteExtentWindow(s.text);
  if (carried < minRaw || carried > maxRaw) return null;
  return carried;
}

export function findings(strings, program, symbols, limit = 50) {
  const out = [];
  if (!program || limit <= 0) return out;
  // Collect referenced (actionable) matches first per signal so dead/unreferenced
  // strings at the front of the table cannot starve real code references (#findings-priority).
  const buckets = SIGNALS.map((sig) => ({
    actionable: [],
    unreferenced: [],
    byText: new Map(),
    probes: 0,
    maxProbes: Math.max(sig.max * 512, 2048),
    done: false,
  }));
  let activeSignals = SIGNALS.length;
  for (const s of strings || []) {
    if (activeSignals === 0) break;
    if (typeof s?.text !== 'string') continue;
    const text = s.text;
    if (!ALL_SIGNALS_RE.test(text)) continue;
    for (let si = 0; si < SIGNALS.length; si++) {
      const sig = SIGNALS[si];
      const bucket = buckets[si];
      if (bucket.done) continue;
      if (!sig.re.test(text) && !(sig.caseRe && sig.caseRe.test(text))) continue;
      // The xref span is a virtual-address byte range (#5698): use the
      // string's authoritative raw byte extent; entries without one stay
      // visible as data but get no xref authority (no over-inclusive
      // display-derived span), so they cannot be marked referenced.
      const span = stringByteSpan(s);
      const addr = toBigIntAddress(s.addr);
      const users = (span == null || addr == null)
        ? { length: 0, complete: false, map: () => [] }
        : program.functionsReferencing(addr, BigInt(Math.max(1, Math.min(span, 256))), 8);
      const actionable = users.length > 0;
      const mappedUsers = users.map((u) => ({
        addr: u.addr, site: u.site,
        name: u.addr != null && symbols ? symbols.nameAt(u.addr) : null,
      }));
      bucket.probes++;
      const existing = bucket.byText.get(text);
      if (existing) {
        for (const u of mappedUsers) {
          if (existing.users.length >= 8) break;
          if (!existing.users.some((eu) => eu.addr === u.addr && eu.site === u.site)) {
            existing.users.push(u);
          }
        }
        if (actionable && !existing.actionable) {
          existing.actionable = true;
          existing.status = 'referenced';
          existing.addr = addr ?? existing.addr;
          existing.xrefsComplete = users.complete !== false;
          const idx = bucket.unreferenced.indexOf(existing);
          if (idx >= 0) bucket.unreferenced.splice(idx, 1);
          bucket.actionable.push(existing);
          if (bucket.actionable.length >= sig.max) {
            bucket.done = true;
            activeSignals--;
          }
        }
      } else {
        const entry = {
          id: sig.id, level: sig.level, text: s.text, addr: addr ?? s.addr,
          actionable,
          status: actionable ? 'referenced' : 'unreferenced',
          xrefsComplete: users.complete !== false,
          users: mappedUsers,
        };
        if (actionable) {
          bucket.byText.set(text, entry);
          bucket.actionable.push(entry);
          if (bucket.actionable.length >= sig.max) {
            bucket.done = true;
            activeSignals--;
          }
        } else if (bucket.unreferenced.length < sig.max) {
          bucket.byText.set(text, entry);
          bucket.unreferenced.push(entry);
        }
      }
      if (!bucket.done && bucket.probes >= bucket.maxProbes) {
        bucket.done = true;
        activeSignals--;
      }
    }
  }
  for (let si = 0; si < SIGNALS.length; si++) {
    const sig = SIGNALS[si];
    const bucket = buckets[si];
    const combined = bucket.actionable.concat(bucket.unreferenced).slice(0, sig.max);
    for (const entry of combined) out.push(entry);
  }
  // Proven/actionable findings always precede dead strings before applying total limit.
  out.sort((a, b) => Number(b.actionable) - Number(a.actionable) || b.users.length - a.users.length);
  return out.slice(0, limit);
}

/**
 * Class trees, vtables, virtual calls and semantic names: the part of the
 * automatic analysis that storage cannot keep (it holds live indexes). A report
 * restored after a reload runs only this part again.
 */
export async function autoStructuralAnalysis(o, { program, symbols, strings, cancelled, diagnose }) {
  const [{ autoStringsByFunction }, { autoStructure }, { autoTree }, { autoXref }, { autoObjc }] = await Promise.all([
    import('./analysis/auto-summary-wasm.js'), import('./analysis/auto-structure-wasm.js'),
    import('./analysis/auto-tree-wasm.js'), import('./analysis/auto-xref-wasm.js'), import('./analysis/auto-objc-wasm.js'),
  ]);
  let stringsByFunc=o.stringsByFunc ?? null;
  let wasmAnalysis = null;
  try {
    const codeBytes = o.codeBytes
      || (o.region && o.region.bytes instanceof Uint8Array ? o.region.bytes : null)
      || (program && typeof program.textBytes === 'function' ? program.textBytes() : null);
    const dataBytes = o.dataBytes
      || (program && typeof program.dataBytes === 'function' ? program.dataBytes() : null);
    const dataSections = Array.isArray(o.dataSections) && o.dataSections.length
      ? o.dataSections
      : autoStructure.constSections(o.image);
    const imageBase = o.imageBase ?? o.image?.imageBase ?? null;
    const hasWasmBinaryInputs = Boolean(
      codeBytes
      || dataBytes
      || (dataSections && dataSections.length > 0)
      || o.textConstBytes
      || o.image
      || o.objcModel
      || o.swiftModel
    );
    if ((hasWasmBinaryInputs || program) && cancelled()) {
      return { cancelled:true, wasmAnalysis:null, stringsByFunc };
    }
    if (hasWasmBinaryInputs || program) {
      let imgTextLo = null;
      let imgTextHi = null;
      if (Array.isArray(o.image?.sections)) {
        for (const s of o.image.sections) {
          if (!s || typeof s !== 'object') continue;
          const sName = String(s.name || '');
          const segName = String(s.segment || s.segname || '');
          if (sName === '__text' || sName === '.text' || (segName === '__TEXT' && sName === '__text')) {
            const addr = toBigIntAddress(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
            const size = toBigIntAddress(s.size ?? s.byteLength ?? s.fileSize);
            if (addr != null && size != null && size > 0n) {
              imgTextLo = addr;
              imgTextHi = imgTextLo + size;
              break;
            }
          }
        }
      }
      const textVa = o.textVa ?? (o.region?.vmAddr != null ? o.region.vmAddr : (imgTextLo ?? 0n));
      const textLo = o.textLo ?? (o.region?.vmAddr != null ? o.region.vmAddr : imgTextLo);
      const textHi = o.textHi ?? (o.region?.vmAddr != null && o.region?.size != null
        ? BigInt(o.region.vmAddr) + BigInt(o.region.size)
        : imgTextHi);
      stringsByFunc ??= autoStringsByFunction(program,strings);
      const paced = await paceSteps(wasmStructuralSteps({
        autoWasm: true, autoStructure, autoTree, autoXref, autoObjc, codeBytes,
        dataBytes,
        dataSections,
        image: o.image,
        textConstBytes: o.textConstBytes,
        textConstVa: o.textConstVa,
        dataVa: o.dataVa,
        imageBase,
        textVa,
        textLo,
        textHi,
        arch: o.architecture || o.arch || program?.architecture || program?.arch || 'arm64',
        ptrSize: o.ptrSize ?? 8,
        pointerFormat: o.pointerFormat ?? o.image?.pointerFormat ?? null,
        onError: (stage, err) => diagnose(`wasm-analysis:${stage}`, err),
        resolveBindSymbol: typeof o.resolveBindSymbol === 'function' ? o.resolveBindSymbol : null,
        stringsByFunc,
        apisByFunc: o.apisByFunc ?? null,
        cryptoHints: o.cryptoHints ?? null,
        objcModel: o.objcModel ?? null,
        swiftModel: o.swiftModel ?? null,
        accessesByFunc: o.accessesByFunc ?? null,
        program,
        symbols,
      }), { isCancelled: cancelled });
      if (paced.cancelled) {
        return { cancelled:true, wasmAnalysis:null, stringsByFunc };
      }
      const wa = paced.value;
      if (
        wa.rmw || wa.x86Rmw || wa.vtables || wa.jumpTables || wa.constTables
        || wa.callgraph || wa.objcSwift || wa.xrefLinks
        || wa.cxxRtti || wa.vtableRefOwners || wa.objcMethods || wa.unifiedMetadata || wa.virtualTree || wa.semanticNames || wa.classFields
      ) {
        wasmAnalysis = wa;
      }
    }
  } catch (error) {
    diagnose('wasm-analysis', error);
  }
  return { cancelled:false, wasmAnalysis, stringsByFunc };
}

export async function autoAnalyze(opts) {
  const o = opts || {};
  const { strings = [], region = null } = o;
  // Progress/cancel callbacks are invocation authorities: only callable
  // values may be invoked. Truthy non-functions must not raise TypeError
  // mid-analysis (#3308).
  const progress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
  const cancelled = typeof o.isCancelled === 'function' ? o.isCancelled : () => false;
  const { createAutoControl } = await import('./analysis/auto-control-wasm.js');
  const control = createAutoControl(o, GOALS.length);
  const [{ autoStringSummarySteps, autoNotable, autoMutationSites, autoDeepUpdates }, { autoMap }, { autoEvidence }, { autoShapeIndex }, { ensureAutoModel }, { inferRoleWasm }, { autoIndices }] = await Promise.all([
    import('./analysis/auto-summary-wasm.js'), import('./analysis/auto-map-wasm.js'),
    import('./analysis/auto-fusion-wasm.js'), import('./analysis/auto-shapes-wasm.js'),
    import('./analysis/auto-verify-wasm.js'), import('./analysis/auto-role-wasm.js'),
    import('./analysis/auto-structure-wasm.js'),
  ]);

  const { program, symbols } = autoIndices(o.program ?? null, o.symbols ?? null);
  const report = {
    map: null, engine: null, features: [], goals: [], pinned: [], confirmed: [],
    settled: [], unsettled: [], unexamined: [], notable: [], findings: [], deep: [],
    diagnostics: [],
    stats: {
      strings: strings.length,
      calls: program ? program.callCount : 0,
      refs: program ? program.refCount : 0,
      functions: symbols ? symbols.functionCount : 0,
      statsComplete: program ? program.statsComplete : false,
      capped: !!(program && (program.callsCapped || program.refsCapped)),
    },
    wasmAnalysis: null,
    depthState: null,
    boneCoords: null,
    visibility: null,
    viewProj: null,
    aimAssist: null,
    notes: [],
  };

  const diagnose = (phase, error, detail = null) => {
    if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
    const type = String(error?.type || error?.code || error?.name || 'analysis_error');
    const message = String(error?.message || error || 'analysis failed').slice(0, 1000);
    const retryable = !['cancelled', 'AbortError', 'scope_violation', 'invalid_tool_call'].includes(type);
    report.diagnostics.push({ phase, type, message, retryable, detail });
  };

  progress({ phase: 'features', done: 0, all: 1 });
  await tick();
  const summary = await paceSteps(autoStringSummarySteps(strings, program, symbols, o), { isCancelled: cancelled });
  if (summary.cancelled) {
    report.notes.push('cancelled');
    return report;
  }
  Object.assign(report, summary.value);
  await tick();
  const cryptoConstants = report.crypto.constants;

  progress({ phase: 'map', done: 0, all: 1 });
  const fields = o.fields || null;
  report.map = autoMap({ fields, program, symbols, strings, region });
  // PR #10225: use the engine matches for the automatic report. The manual
  // findings() regexes are not a fallback for a missing native operation.
  const { GRAPHICS_GROUPS, classifyGraphics } = await import('./analysis/auto-graphics-report.js');
  const graphics = await classifyGraphics({ symbols, program, strings, isCancelled:cancelled });
  if (!graphics) {
    report.notes.push('cancelled');
    return report;
  }
  for (const { field, id } of GRAPHICS_GROUPS) {
    report[field] = graphics[field];
    // Native priority has already been applied before both caps (#10225).
    for (const hit of report[field].matches.slice(0, 12)) {
      const actionable = hit.callers.length > 0;
      report.findings.push({
        id, level:'normal', text:hit.name, addr:hit.addr, actionable,
        status:actionable ? 'referenced' : 'unreferenced',
        xrefsComplete:hit.xrefsComplete, users:hit.callers,
      });
    }
  }
  if (GRAPHICS_GROUPS.some(({ field }) => graphics[field].total)) {
    const { prioritizeFindings } = await import('./analysis/auto-summary-wasm.js');
    report.findings = prioritizeFindings(report.findings);
  }
  report.stats.classes = fields ? fields.classCount : 0;
  report.stats.fields = fields ? fields.fieldCount : 0;
  await tick();

  const structural = await autoStructuralAnalysis(o, { program, symbols, strings, cancelled, diagnose });
  if (structural.cancelled) {
    report.notes.push('cancelled');
    return report;
  }
  report.wasmAnalysis = structural.wasmAnalysis;
  const { stringsByFunc } = structural;

  const all = GOALS.length;
  const rankedByGoal = new Map();
  const vendors = vendorsOf(fields, { autoWasm: true });
  const classOwners = report.wasmAnalysis?.cxxRtti?.byFunction ?? null;
  if (cancelled()) { report.notes.push('cancelled'); return report; }
  progress({ phase: 'goals', done: 0, all });
  await tick();
  const prepared = await paceSteps(prepareRankContextSteps({
    strings, symbols, region, vendors, classOwners, program,
    stateKeys: o.stateKeys ?? null, fieldLabels: o.fieldLabels ?? null, valueForms: o.valueForms ?? null, autoWasm: true,
  }), { isCancelled: cancelled });
  if (prepared.cancelled) { report.notes.push('cancelled'); return report; }
  let sharedRankCtx = prepared.value;
  for (let i = 0; i < GOALS.length; i++) {
    if (cancelled()) { sharedRankCtx = null; report.notes.push('cancelled'); return report; }
    if (i > 0) progress({ phase: 'goals', done: i, all });
    const goal = goalFromPreset(GOALS[i].id, { autoWasm: true });
    const pacedRank = await paceSteps(rankAutoCandidatesSteps({
      goal, limit: 12, cryptoConstants, sharedContext: sharedRankCtx,
    }), { isCancelled: cancelled });
    if (pacedRank.cancelled) {
      sharedRankCtx = null;
      report.notes.push('cancelled');
      return report;
    }
    rankedByGoal.set(goal.id, { goal, ranked: pacedRank.value });
    await tick();
  }
  sharedRankCtx = null;
  // #10223: the last rank used to leave progress at 19/20. Report the
  // boundary before the first pinpoint cancellation check (issue-5109).
  progress({ phase: 'goals', done: all, all });
  const { ordered, enabled } = control.order(Array.from(rankedByGoal.values()), report);

  const budgetExceeded = new Set();
  const baseMemo = o.analyze ? memoize(async (addr, end, options) =>
    ensureAutoModel(await o.analyze(addr, end, options), addr)) : null;
  const isStandardAnalyzeOptions = (opts) => {
    if (opts === undefined) return true;
    if (!opts || typeof opts !== 'object') return false;
    for (const k of Object.keys(opts)) {
      if (k !== 'signal' && k !== 'perFunctionBudgetMs') return false;
    }
    return true;
  };
  const memo = baseMemo ? (addr, end, options = undefined) => {
    if (isStandardAnalyzeOptions(options) && (typeof addr === 'bigint' || typeof addr === 'number' || typeof addr === 'string')) {
      const bKey = `${typeof addr}:${String(addr)}`;
      if (budgetExceeded.has(bKey)) return Promise.resolve(null);
      return Promise.resolve(baseMemo(addr, end, options)).catch((err) => {
        if (err?.reason === 'per-function-budget-exceeded' || err?.code === 'pinpoint-analysis-timeout') {
          budgetExceeded.add(bKey);
          return null;
        }
        throw err;
      });
    }
    return baseMemo(addr, end, options);
  } : null;
  const startup = pinpointWorkerStartup.get(o.analyze);
  if (memo && startup) {
    pinpointWorkerStartup.set(memo, (addr, end, options) => {
      if (budgetExceeded.has(`${typeof addr}:${String(addr)}`)) return;
      return startup(addr, end, options);
    });
  }
  if (enabled) {
    const shapeIndex = autoShapeIndex(o.shapes);
    let rttiGoals;
    for (const [i, { goal, ranked: entry, row }] of ordered.entries()) {
      const stop = cancelled();
      if (stop) report.notes.push('pin-cancelled');
      else progress({ phase: 'pinpoint', done: i, all });
      if (stop || !control.hasBudget) {
        report.unexamined.push(...ordered.slice(i).map(item => item.goal));
        break;
      }
      // REG-OWNER-TIE: display-only hints cannot change pinpoint seeds.
      const ranked = entry.semanticCandidates ?? [];
      const common = {
        goal, fields, program, symbols, strings, region, map: report.map,
        matchedStrings: entry.matchedStrings, autoWasm: true, autoEvidence, shapeIndex, stringsByFunc, autoMutationSites,
        cxxFields: o.cxxFields || null, wasmAnalysis: report.wasmAnalysis || null,
        cxxRtti: report.wasmAnalysis?.cxxRtti || null,
        binaryContextPreference: true,
        shapes: o.shapes || null, analyze: memo, scanAccess: o.scanAccess || null,
        isCancelled: cancelled, limit: 12,
      };
      const next = control.begin(ranked);
      let task = next();
      while (task.mode) {
        const { mode, budget, field } = task;
        let pin = null;
        try {
          if (mode === 'field') pin = await pinpointField({ ...common, budget });
          if (mode === 'location') pin = await pinpointLocation({ ...common, ranked, budget });
          if (mode === 'function') {
            if (common.cxxRtti) rttiGoals ??= automaticRttiGoals(common.cxxRtti);
            pin = await pinpointFunction({ ...common, rttiGoals, ranked, budget,
              functionCount: symbols ? symbols.functionCount : 0, field });
          }
        } catch (error) {
          diagnose(`pinpoint-${mode}:${goal.id}`, error);
        }
        // REG-AUTO-TIMEOUT (tests/deep-audit-track-04.test.mjs): a late
        // check can expire in pinpoint even when the analyzer resolves.
        // Keep the partial status even if another mode wins this goal.
        if (pin?.budgetExceeded?.length) report.truncated = true;
        task = next(pin, budget.left);
      }
      const best = preferSavedValue(task.best, goal, ranked, o, symbols);
      if (best) {
        report.pinned.push(best);
        if (row) row.pinned = best;
        await tick();
      }
    }
    control.finish(report);
  }

  progress({ phase: 'notable', done: 0, all: 1 });
  report.notable = autoNotable(program, symbols, region, o.recognition);
  report.stats.recognition = o.recognition ? { scanned:o.recognition.scannedCount||0,total:o.recognition.total||0,complete:o.recognition.complete===true,knowledgeMatches:o.recognition.knowledgeMatches||0 } : null;
  if (report.notable.sampled) report.notes.push('notable-functions-sampled');

  {
    const targets = control.targets(report, rankedByGoal);
    for (let i = 0; i < targets.length; i++) {
      if (cancelled()) { report.notes.push('deep-cancelled'); break; }
      progress({ phase: 'deep', done: i, all: targets.length });
      const t = targets[i];
      const range = program ? program.functionRange(t.addr) : null;
      let model = null;
      try {
        if (startup) await pinpointWorkerStartup.get(memo)(t.addr, range?.end ?? null);
        model = await (memo || o.analyze)(t.addr, range ? range.end : null);
      } catch (error) {
        diagnose('deep-analyze', error, { address: t.addr.toString() });
      }
      if (!model) continue;
      const updates = autoDeepUpdates(model._autoVisible);
      const compares = model._autoScoped;
      const owner = autoEvidence.location.ownerOf(fields,t.addr);
      autoEvidence.location.resolveAccesses(fields,owner?.className,updates);
      const f = model.facts || {};
      const selectors = (model.calls || []).map((c) => c.selector).filter(Boolean);
      const stringFacts = f.strings || [];
      const role = inferRoleWasm({
        name: symbols ? symbols.nameAt(t.addr) : null, owner, updates,
        apis: f.apis || [], selectors,
        strings: stringFacts.map((text) => ({ text })), callees: f.calledNames || [], callers: typeof program?.callersOf === 'function' ? program.callersOf(t.addr).slice(0, 12).map((a) => (a && a.addr != null ? symbols?.nameAt?.(a.addr) : null)).filter(Boolean) : [],
        comparisons: compares.length, conditionals: f.conditionals || 0,
        calls: f.calls || 0, stores: f.stores || 0, verified: true,
      });
      report.deep.push({
        addr: t.addr, owner, name: symbols ? symbols.nameAt(t.addr) : null,
        why: t.why, goal: t.goal ? t.goal.id : null, goalLabel: t.goal ? t.goal.text : null,
        role, updates: updates.slice(0, 4).map(stripHeavyIrRefs), compares: compares.slice(0, 4),
        instructions: f.instructionCount || 0, selectors: selectors.slice(0, 4), strings: stringFacts.slice(0, 3),
      });
      await tick();
    }
    report.deep = control.deepOrder(report.deep);
  }

  // REG-AUTO-TIMEOUT: a worker timeout memoized as null can leave all
  // goals visited but the instruction checks incomplete (N4-11).
  if (budgetExceeded.size) report.truncated = true;
  progress({ phase: 'done', done: 1, all: 1 });
  return report;
}

export function autoNextSteps(report) {
  const steps = [];
  if (!report) return steps;
  const confirmed = (report.confirmed || []).filter((p) => p.top && p.top.kind === 'field');
  if (confirmed.length) {
    const p = confirmed[0];
    const write = (p.changeSites || []).find((s) => s.stores);
    steps.push({ code: 'open-pinned', detail: { label: p.goal.text, className: p.top.className, field: p.top.plain, addr: write ? write.first : null } });
  } else {
    const split = (report.pinned || []).find((x) => x.verdict === VERDICT.AMBIGUOUS && x.top && x.top.kind === 'field');
    if (split) steps.push({ code: 'decide-ambiguous', detail: { label: split.goal.text, a: split.top.plain, b: split.runnerUp?.kind === 'field' ? split.runnerUp.plain : null } });
  }
  const withUpdates = (report.deep || []).filter((d) => d.updates.length);
  if (withUpdates.length) steps.push({ code: 'open-update', detail: { addr: withUpdates[0].updates[0].store.address, name: withUpdates[0].name } });
  if (report.goals?.length) steps.push({ code: 'open-goal', detail: { label: report.goals[0].goal.text, addr: report.goals[0].best.addr } });
  if (report.findings?.some((f) => f.id === 'endpoint' && f.actionable !== false)) steps.push({ code: 'check-endpoint', detail: null });
  if (report.findings?.some((f) => f.id === 'anticheat' && f.actionable !== false)) steps.push({ code: 'check-anticheat', detail: null });
  if (!report.goals?.length && !report.notable?.length) steps.push({ code: 'nothing-found', detail: null });
  if (report.engine) steps.push({ code: 'other-binary', detail: { engine: report.engine.id } });
  steps.push({ code: 'verify-runtime', detail: null });
  return steps;
}

// clock-ok: cooperative event-loop yield (never alters analysis results)
function tick() { return nextTurn(); }

/*
 * Cache only successful, non-null analysis. Rejections/nulls are retryable.
 * Option-bearing calls are intentionally never shared (#5068): options enter
 * the execution semantics but not the addr/end cache identity, and a
 * caller-owned AbortSignal must never become the cancellation authority
 * for another caller's analysis.
 */
export function memoizeAnalysis(analyze) {
  const cache = new Map();
  return (addr, end, options = undefined) => {
    if (options !== undefined) return Promise.resolve().then(() => analyze(addr, end, options));
    // Cache identity is analysis authority (#3309): structured values must
    // not collide with their primitive lookalikes through toString(), or a
    // malformed address would reuse another address's cached analysis.
    const keyPart = (value) => {
      if (value === null) return ['null', null];
      if (value === undefined) return ['undefined', null];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return [typeof value, String(value)];
      try { return ['structured', stableDigest(jsonSafe(value))]; } catch { return null; }
    };
    const addrPart = keyPart(addr);
    const endPart = keyPart(end);
    // An uncanonicalizable value has no safe cache identity. Running it without
    // memoization preserves the analyzer's actual input and avoids sharing one
    // opaque sentinel across unrelated cyclic values (#3309).
    if (addrPart == null || endPart == null) return Promise.resolve().then(() => analyze(addr, end, options));
    const key = JSON.stringify([addrPart, endPart]);
    if (cache.has(key)) {
      const hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const p = Promise.resolve()
      .then(() => analyze(addr, end, options))
      .then((value) => {
        if (value == null) cache.delete(key);
        return value;
      }, (error) => {
        cache.delete(key);
        throw error;
      });
    cache.set(key, p);
    if (cache.size > 256) cache.delete(cache.keys().next().value);
    return p;
  };
}

function memoize(analyze) { return memoizeAnalysis(analyze); }
