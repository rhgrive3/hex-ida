// Cheap ranking of existing anonymous members, never an evidence producer.
// The scoring formula is the pre-frozen real-game deterministic comparator.
import { demangleCxx } from '../../rtti.js';
import { cxxQueryTokens, cxxRecoveryTokens } from '../cxx/query-recovery.js';
import { isCxxMemberField, isCxxMemberIndex } from '../cxx/member-index.js';
import { isCanonicalCppMemberEvidence, isCanonicalCppReceiverEvidence, cxxBinarySymbolNameAt } from '../cxx/object-evidence.js';

const CXX_CTOR_RE = /^~?([A-Za-z_]\w*)$/;
const CXX_MUTATOR_RE = /^(?:set|add|sub|inc|dec|apply|take|spend|consume|earn|gain|modify|update|change|reset|init|charge|drain)/i;

export function cxxSemanticScores(query, views, { goal = null } = {}) {
  if (!Array.isArray(views) || views.length > 400) return [];
  const tokens = new Set(cxxQueryTokens(query));
  const wantsStore = Boolean(goal?.expects?.store || ['increase', 'decrease', 'set'].includes(goal?.query?.action));
  // Count how many distinct members of the same class each function touches (fan-out dilution).
  const funcMemberCounts = new Map();
  for (const view of views) {
    if (view?.source !== 'cxx') continue;
    for (const ctx of (view.functionContexts ?? []).slice(0, 64)) {
      const fid = `${view.className || ''}@${ctx.address || ctx.name || ''}`;
      funcMemberCounts.set(fid, (funcMemberCounts.get(fid) || 0) + 1);
    }
  }
  return views.map((view, index) => {
    let score = 0;
    if (view?.source === 'cxx' && view.conflict !== true) {
      const leafClass = String(view.className || '').split('::').at(-1) || '';
      const owner = cxxQueryTokens(view.className);
      const classHits = owner.filter(token => tokens.has(token)).length;
      let bestGetter = 0;
      let bestSetter = 0;
      let bestOther = 0;
      for (const ctx of (view.functionContexts ?? []).slice(0, 64)) {
        const method = ctx.name ? (demangleCxx(ctx.name) ?? ctx.name).split('(')[0].split('::').at(-1) : '';
        const isCtorOrDtor = Boolean(leafClass && (method === leafClass || method === '~' + leafClass));
        const hits = cxxQueryTokens(method).filter(token => tokens.has(token) && !owner.includes(token)).length;
        const fid = `${view.className || ''}@${ctx.address || ctx.name || ''}`;
        const fanOut = funcMemberCounts.get(fid) || 1;
        const dilution = fanOut > 3 ? 1 / Math.sqrt(fanOut / 2) : 1;
        const ctorScale = isCtorOrDtor ? 0.35 : 1;
        const returned = ctx.accessRoles?.includes('return-input')
          || (ctx.accessRoles?.includes('computed-return-input') && ctx.returnedMemberCount === 1
            && ctx.returnExpressionIncomplete !== true);
        const hasWrite = (ctx.writtenArgumentRegisters?.length > 0)
          || ctx.accessRoles?.includes('store-value')
          || ctx.accessRoles?.includes('write')
          || CXX_MUTATOR_RE.test(method);
        const base = 4 * hits * dilution * ctorScale;
        if (returned) bestGetter = Math.max(bestGetter, base * 2);
        else if (hasWrite && !isCtorOrDtor) bestSetter = Math.max(bestSetter, base * (wantsStore ? 2.2 : 1.6));
        else bestOther = Math.max(bestOther, base);
      }
      // Combine getter + setter with damping instead of discarding one via Math.max.
      const primary = Math.max(bestGetter, bestSetter, bestOther);
      const pairBonus = (bestGetter > 0 && bestSetter > 0) ? Math.min(bestGetter, bestSetter) * 0.45 : 0;
      score = 2 * classHits + primary + pairBonus;
    }
    return Object.freeze({ key: view?.key, index, score });
  });
}

// Prospective comparator: an explicitly mentioned owning object precedes an
// action word in an unrelated helper class. No offsets, gold names, particular
// classes, learned confidence cutoffs, or external answers enter this rule.
export function cxxObjectSemanticScores(query, views, opts = {}) {
  const tokens = new Set(cxxRecoveryTokens(query));
  return cxxSemanticScores(query, views, opts).map(row => Object.freeze({ ...row,
    objectMatches: views[row.index]?.conflict ? 0
      : cxxRecoveryTokens(views[row.index]?.className?.split('::').at(-1))
        .filter(token => tokens.has(token)).length }));
}

export const compareCxxSemanticScores = (a, b) =>
  (b.objectMatches ?? 0) - (a.objectMatches ?? 0) || b.score - a.score || a.index - b.index;

// This is the production trust boundary. Serialized/forged provenance cannot
// acquire a method context. Names come only from the active binary's symbols.
export function cxxSemanticViews(candidates, symbols) {
  if (!Array.isArray(candidates) || candidates.length > 400 || typeof symbols?.nameAt !== 'function') return null;
  const names = new Map();
  return candidates.map(candidate => {
    const field = candidate?.field;
    if (candidate?.source !== 'cxx' || !isCxxMemberField(field)
      || candidate.key !== field.key || candidate.offset !== field.offset
      || candidate.size !== field.size) return null;
    const identity = field.classIdentity;
    const ownerName = identity.className || `anonymous@${identity.vtableAddress != null ? 'vtable' : 'typeinfo'}:0x${(identity.vtableAddress ?? identity.typeinfoAddress).toString(16)}`;
    if (candidate.className !== ownerName) return null;
    const contexts = [];
    for (const { receiver, member } of (candidate.provenance ?? field.provenance ?? []).slice(0, 64)) {
      if (!isCanonicalCppReceiverEvidence(receiver) || !isCanonicalCppMemberEvidence(member)
        || member.receiverDigest !== receiver.digest || member.functionId !== receiver.functionId
        || member.snapshotId !== receiver.snapshotId || member.offsetBytes !== BigInt(field.offset)
        || member.sizeBytes !== field.size || !['this','typed-argument'].includes(receiver.receiverRole)) continue;
      const owner = receiver.classIdentity;
      const ownerKey = owner?.kind === 'named'
        ? JSON.stringify([receiver.snapshotId, 'named', owner.className])
        : owner?.vtableAddress != null ? JSON.stringify([receiver.snapshotId, 'vtable', String(owner.vtableAddress)])
        : owner?.typeinfoAddress != null ? JSON.stringify([receiver.snapshotId, 'typeinfo', String(owner.typeinfoAddress)]) : null;
      if (ownerKey !== field.ownerKey || owner?.offsetToTop !== 0n) continue;
      const address = receiver.functionAddress;
      const cacheKey = String(address);
      if (!names.has(cacheKey)) names.set(cacheKey, cxxBinarySymbolNameAt(symbols,address));
      contexts.push(Object.freeze({ address: cacheKey, name: names.get(cacheKey),
        receiverProven: true, accessRoles: member.accessRoles ?? [],
        ...(member.returnedMemberCount!=null?{returnedMemberCount:member.returnedMemberCount}:{}),
        ...(member.returnExpressionIncomplete===true?{returnExpressionIncomplete:true}:{}),
        receiverRole: receiver.receiverRole,
        writtenArgumentRegisters: member.writtenArgumentRegisters ?? [],
        writtenArgumentBits: member.writtenArgumentBits ?? [],
        writtenArgumentBitsTruncated: member.writtenArgumentBitsTruncated===true }));
    }
    return Object.freeze({ key: candidate.key, source: 'cxx', className: candidate.className,
      conflict: field.conflict === true, functionContexts: Object.freeze(contexts) });
  });
}

function publishPreference(local, scores, decisive) {
  const candidates = scores.map(row => local.candidates[row.index]);
  const top = candidates[0];
  return {
    ...local, top, runnerUp: candidates[1] ?? null, candidates,
    // A lexical/context preference has no evidence margin or stronger verdict.
    margin: null, marginRatio: null,
    changeSites: top === local.top ? local.changeSites : (top.sites ?? []),
    semanticPreference: Object.freeze({ source: 'binary-method-context', verdict: 'weak-preference',
      evidenceTopKey: local.top?.key ?? null, selectedKey: top.key,
      decisive,
      scores: Object.freeze(scores) }),
  };
}

export function withCxxSemanticPreference(query, local, symbols, {policy='legacy', goal=null, autoWasm=false, autoTree=null}={}) {
  if (autoWasm) {
    if (!autoTree?.preferenceGate)
      throw Object.assign(new Error('自動解析に必要な WASM 処理がありません（C++ preference）'), { code: 'AUTO_WASM_REQUIRED' });
    const gate = autoTree.preferenceGate(policy, local, goal);
    if (!gate.eligible) return local;
    // Canonical weak-set membership and binary-symbol reads stay at the host
    // input boundary. No score exists for a forged or unbound context.
    let views;
    try { views = cxxSemanticViews(local.candidates, symbols); }
    catch (error) {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      return local;
    }
    if (!views || views.some(view => !view)) return local;
    const result = autoTree.preferenceScores(query, views, policy === 'object-context-v4', gate.store, CXX_MUTATOR_RE);
    return result.selected ? publishPreference(local, result.scores, result.decisive) : local;
  }
  if(!['legacy','object-context-v4'].includes(policy))return local;
  if (!local || ['confirmed', 'likely'].includes(local.verdict)
    || !Array.isArray(local.candidates) || !local.candidates.length
    || local.candidates.some(candidate => candidate.source !== 'cxx' || candidate.anonymous !== true || candidate.askedByName)) return local;
  try {
    const views = cxxSemanticViews(local.candidates, symbols);
    if (!views || views.some(view => !view)) return local;
    const scores = (policy==='object-context-v4'?cxxObjectSemanticScores:cxxSemanticScores)(query, views, { goal })
      .sort(compareCxxSemanticScores);
    if (!scores.length || scores[0].score <= 0 && (scores[0].objectMatches??0)<=0) return local;
    const decisive = scores.length === 1 || scores[0].score > scores[1].score ||
      (policy === 'object-context-v4' && scores[0].score === scores[1].score &&
       (scores[0].objectMatches ?? 0) > (scores[1].objectMatches ?? 0));
    return publishPreference(local, scores, decisive);
  } catch (_) {
    return local;
  }
}

// A prospective single-function retrieval result can express only a weak
// preference for the one existing member feeding that function's return,
// directly or through a closed bounded scalar expression.
// Inspect the complete published owner, not merely the ranked shortlist: a
// second return-linked member outside that shortlist still makes it ambiguous.
// This helper does no analysis, publication, HTTP, or semantic-name recovery.
export function withCxxReturnedMemberPreference(local, selection, symbols, index,
  { baseline=local, mode='partial', isCurrent=()=>false, shortlist=local?.candidates }={}) {
  try {
    if (mode!=='partial' || isCurrent()!==true || selection?.source!=='jev-retrieval'
      || !isCxxMemberIndex(index) || !local || !baseline
      || ['confirmed','likely'].includes(baseline.verdict)
      || ['confirmed','likely'].includes(local.verdict)
      || !Array.isArray(local.candidates) || !local.candidates.length
      || local.candidates.some(c=>c.source!=='cxx'||c.anonymous!==true||c.askedByName)
      || baseline.candidates?.some(c=>c.source!=='cxx'||c.anonymous!==true||c.askedByName)) return local;
    if (!Array.isArray(shortlist) || shortlist.length>255 || !shortlist.length
      || new Set(shortlist.map(c=>c.key)).size!==shortlist.length
      || shortlist.some(c=>!local.candidates.includes(c))) return local;
    const rawAddr = selection.selectedAddress;
    const address = typeof rawAddr === 'bigint' ? rawAddr
      : typeof rawAddr === 'number' && Number.isSafeInteger(rawAddr) ? BigInt(rawAddr)
      : typeof rawAddr === 'string' && /^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(rawAddr.trim()) ? BigInt(rawAddr.trim())
      : -1n;
    const owner=index.classInfo(selection.selectedClass);
    if (!owner || typeof selection.selectedClass!=='string' || address<0n
      || owner.ivars.length>400) return local;
    const views=cxxSemanticViews(local.candidates,symbols);
    if (!views || views.some(view=>!view)) return local;
    // Never reuse a stale baseline top after a genuine layout contradiction.
    if (baseline.top) {
      const current=local.candidates.find(c=>c.key===baseline.top.key);
      if (!current || current.field.conflict || current.offset!==baseline.top.offset
        || current.size!==baseline.top.size) return local;
    }
    const returned=[];
    for (const field of owner.ivars) {
      if (!isCxxMemberField(field,owner) || field.conflict || field.provenanceTruncated
        || field.memberNamesTruncated || !field.anonymous) return local;
      if(field.provenance.some(({receiver,member})=>isCanonicalCppReceiverEvidence(receiver)
        &&isCanonicalCppMemberEvidence(member)&&receiver.functionAddress===address
        &&member.receiverDigest===receiver.digest&&member.snapshotId===index.snapshotId
        &&(member.returnExpressionIncomplete===true
          ||member.returnedMemberCount!=null&&member.returnedMemberCount!==1)))return local;
      const linked=field.provenance.some(({receiver,member})=>
        isCanonicalCppReceiverEvidence(receiver) && isCanonicalCppMemberEvidence(member)
        && receiver.completeness==='complete' && receiver.snapshotId===index.snapshotId
        && receiver.classIdentity?.className===selection.selectedClass
        && receiver.functionAddress===address && member.functionId===receiver.functionId
        && member.snapshotId===receiver.snapshotId && member.receiverDigest===receiver.digest
        && member.offsetBytes===BigInt(field.offset) && member.sizeBytes===field.size
        && member.readCount>0 && (member.accessRoles?.includes('return-input')
          ||member.accessRoles?.includes('computed-return-input')&&member.returnedMemberCount===1));
      if (linked) returned.push(field);
    }
    if (returned.length!==1) return local;
    const top=local.candidates.find(c=>c.field===returned[0]);
    if (!top || !shortlist.includes(top) || isCurrent()!==true) return local;
    const candidates=[top,...local.candidates.filter(c=>c!==top)];
    return {...local,top,runnerUp:candidates[1]??null,candidates,margin:null,marginRatio:null,
      changeSites:top===local.top?local.changeSites:(top.sites??[]),
      semanticPreference:Object.freeze({source:'jev-selected-release-accessor',verdict:'weak-preference',
        evidenceTopKey:baseline.top?.key??null,selectedKey:top.key,
        selectedAddress:String(address),selectedClass:selection.selectedClass})};
  } catch (_) { return local; }
}
