import { recordFallback } from './core/wasm-telemetry.js';
import { regionContainingAddress } from './binary/region-lookup.js';
import { Backend } from './backend.js';
import { SymbolIndex } from './symbols.js';
import {
  createHexProject,
  exportHexProject,
  importHexProject,
  serializeHexProject,
  parseHexProject,
  normalizeNavigation,
  projectAnnotationCommitList,
  projectPatchEnabled,
  ProjectFormatError,
} from './project/index.js';
import {
  MAX_NAME_LENGTH,
  MAX_TYPE_LENGTH,
  MAX_VAR_KEY_LENGTH,
} from './project/limits.js';
import { runDiffInWorker } from './diff/runtime.js';
import { createCompactFunctionSet, demoteLowInformationAbsenceClaims } from './diff/compact-function-set.js';
import { stripSecrets, createInvestigationSession, isValidSessionId } from './ai/session-core/index.js';
import { PatchSet } from './patch.js';

const LOCAL_PREFIX='hex.project.v1.';
const MAX_PROJECT_AI_TURNS=200;
const MAX_PROJECT_FINDINGS=1000;
const MAX_DIFF_FUNCTIONS=350000;
const PROJECT_LANGUAGES=new Set(['ja','en']);
const PROJECT_TEXT_SIZES=new Set(['s','m','l','xl']);
const PROJECT_THEMES=new Set(['system','light','dark']);
const PROJECT_NOTE_STYLES=new Set(['ja','pseudo','both']);

function safeLocalStorage(){
  try{return globalThis.localStorage??null;}catch{return null;}
}
const IDENTITY_INTEGER_FIELDS=new Set(['sliceIndex','sliceOffset','sliceSize']);
const IDENTITY_STRING_FIELDS=new Set(['uuid','architecture']);
function canonicalizeIdentityField(field,value){
  if(typeof value==='bigint'){
    if(IDENTITY_INTEGER_FIELDS.has(field))return {state:'match',token:'i:'+value.toString()};
    return {state:'invalid'};
  }
  if(typeof value==='number'){
    if(IDENTITY_INTEGER_FIELDS.has(field)&&Number.isSafeInteger(value))return {state:'match',token:'i:'+String(value)};
    return {state:'invalid'};
  }
  if(typeof value==='string'){
    if(IDENTITY_STRING_FIELDS.has(field))return {state:'match',token:'s:'+value};
    return {state:'invalid'};
  }
  if(value==null)return {state:'absent'};
  return {state:'invalid'};
}
function keyOf(value){return value==null?'':String(value);}
function cleanName(name){return String(name||'analysis').replace(/[^a-z0-9._-]+/gi,'_').replace(/^_+|_+$/g,'').slice(0,120)||'analysis';}
function asBigInt(value){
  let address;
  try {
    if(typeof value==='bigint')address=value;
    else if(typeof value==='number'){
      if(!Number.isSafeInteger(value))return null;
      address=BigInt(value);
    }else if(typeof value==='string'){
      const text=value.trim();
      if(!text||!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(text))return null;
      address=BigInt(text);
    }else return null;
  }catch{return null;}
  return address>=0n?address:null;
}
function bytesOf(value){return Array.from(value||[],(x)=>Number(x)&255);}
function identityKey(identity){
  const meta=identity?.metadata||{};
  return [identity?.hash||'',meta.sliceIndex,meta.sliceOffset,meta.sliceSize,meta.uuid,meta.architecture].map(keyOf).join('\0');
}
function staleWorkspaceError(){const error=new Error('workspace-binding-changed');error.code='HEX_WORKSPACE_STALE';return error;}
function abortError(reason = 'Operation aborted'){
  if(reason instanceof Error)return reason;
  const error=new Error(reason==null?'Operation aborted':String(reason));
  error.name='AbortError';
  error.code='ABORT_ERR';
  return error;
}
function throwIfAborted(signal){if(!signal?.aborted)return;throw abortError(signal.reason);}
function applyWorkspaceAnalysisSettings(app,settings,restoreLanguage){
  if(!settings||typeof settings!=='object'||Array.isArray(settings))return;
  if(restoreLanguage && PROJECT_LANGUAGES.has(settings.language)){
    if(typeof app?.setLanguage==='function')app.setLanguage(settings.language);
    else if(app?.prefs)app.prefs.lang=settings.language;
  }
  if(typeof settings.explain==='boolean'){
    if(typeof app?.setExplain==='function')app.setExplain(settings.explain);
    else if(app?.prefs)app.prefs.explain=settings.explain;
  }
  if(PROJECT_TEXT_SIZES.has(settings.textSize)){
    if(typeof app?.setTextSize==='function')app.setTextSize(settings.textSize);
    else if(app?.prefs)app.prefs.textSize=settings.textSize;
  }
  if(PROJECT_THEMES.has(settings.theme)){
    if(typeof app?.setTheme==='function')app.setTheme(settings.theme);
    else{
      if(app?.prefs)app.prefs.theme=settings.theme;
      app?.store?.set?.({theme:settings.theme});
    }
  }
  if(typeof settings.hexJoined==='boolean'){
    if(typeof app?.setHexJoined==='function')app.setHexJoined(settings.hexJoined);
    else{
      if(app?.prefs)app.prefs.hexJoined=settings.hexJoined;
      app?.store?.set?.({hexJoined:settings.hexJoined});
    }
  }
  if(PROJECT_NOTE_STYLES.has(settings.noteStyle)){
    if(typeof app?.setNoteStyle==='function')app.setNoteStyle(settings.noteStyle);
    else if(app?.prefs)app.prefs.noteStyle=settings.noteStyle;
  }
}

function normalizeFileSize(app){
  const raw = app?.store?.get?.('file')?.size ?? app?.store?.get?.('fileInfo')?.size ?? null;
  if(typeof raw==='bigint')return raw>=0n?raw:null;
  if(typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>=0)return BigInt(raw);
  return null;
}

export function resolvePrimaryHash(backend){
  return backend?.binaryId || backend?.contentHash || null;
}

export function resolveLegacyHash(backend){
  return backend?.contentHash || null;
}

export function binaryIdentity(app, hash=null, legacyHash=null){
  const info=app?.store?.get?.('fileInfo')||null;
  const index=app?.store?.get?.('sliceIndex')??-1;
  const slice=index>=0?info?.slices?.[index]||null:null;
  const meta=slice?.info||{};
  const primary=hash||resolvePrimaryHash(app?.backend);
  const candidateLegacy=legacyHash??resolveLegacyHash(app?.backend);
  const resolvedLegacy=candidateLegacy && candidateLegacy!==primary ? candidateLegacy : null;
  return {
    hash:primary,
    ...(resolvedLegacy ? { legacyHash: resolvedLegacy } : {}),
    metadata:{
      name:info?.name||app?.store?.get?.('file')?.name||null,
      size:info?.size??app?.store?.get?.('file')?.size??null,
      format:info?.format||app?.backend?.formatId||null,
      sliceIndex:index,
      sliceOffset:slice?.offset??null,
      sliceSize:slice?.size??null,
      uuid:meta.uuid||null,
      architecture:app?.store?.get?.('architecture')||meta.architecture||meta.cpu||null,
    },
  };
}

export function sameProjectIdentity(project, identity){
  const projectHash=project?.binary?.hash||null;
  const hashMatches=Boolean(
    projectHash && (
      (identity?.hash && projectHash===identity.hash) ||
      (identity?.legacyHash && projectHash===identity.legacyHash)
    )
  );
  if(!hashMatches)return {ok:false,reason:'binary-hash-mismatch'};
  const a=project.binary.metadata||{}, b=identity.metadata||{};
  const keys=['sliceIndex','sliceOffset','sliceSize','uuid','architecture'];
  for(const key of keys){
    const projectValue=canonicalizeIdentityField(key,a[key]);
    const liveValue=canonicalizeIdentityField(key,b[key]);
    if(projectValue.state==='invalid'||liveValue.state==='invalid')return {ok:false,reason:'slice-identity-mismatch',field:key};
    if(liveValue.state==='absent')continue;
    if(projectValue.state==='absent')return {ok:false,reason:'slice-identity-incomplete',field:key};
    if(projectValue.token!==liveValue.token)return {ok:false,reason:'slice-identity-mismatch',field:key};
  }
  return {ok:true};
}

function noteEntries(map){
  const out=[];
  for(const [address,value] of map||[])out.push({address:asBigInt(address),value});
  return out.filter((x)=>x.address!=null);
}
function patchMetadata(p){
  return {
    addr:p.addr??null,label:p.label??null,reason:p.reason??null,text:p.text??null,
    ...(Array.isArray(p.lines)?{lines:p.lines.map(String)}:{}),
    ...(typeof p.source==='string'?{source:p.source}:{}),
  };
}
function patchEntries(patches){
  return (patches?.listAll?.()??patches?.list?.()??[]).map((p)=>({
    offset:p.offset,before:bytesOf(p.before),after:bytesOf(p.after),
    enabled:projectPatchEnabled(p),...patchMetadata(p),
  }));
}
// REG-PATCH-SESSION-STATE (tests/project-roundtrip.mjs): restoring a parked
// +1 via add() activates it or fails on active [0,3). Use the same operation
// for validation, publication and rollback after a failed notes.save().
function restorePatch(patches,p){
  const meta=patchMetadata(p);
  if(p.enabled===false)patches.addDisabled(p.offset,p.before,p.after,meta);
  else patches.add(p.offset,p.before,p.after,meta);
}
function safeFindings(app){
  const report=app?.autoReport?.report||null;
  if(!report)return [];
  return (report.confirmed||report.settled||report.pinned||[]).slice(0,MAX_PROJECT_FINDINGS);
}
function safeEvidence(app){
  const report=app?.autoReport?.report||null;
  return (report?.deep||[]).slice(0,MAX_PROJECT_FINDINGS);
}
function safeProjectAnnotations(app){
  return (Array.isArray(app?.projectAnnotations)?app.projectAnnotations:[]).slice(0,MAX_PROJECT_FINDINGS);
}
function aiTurns(){
  const session=globalThis.window?.__hexAi?.session||globalThis.window?.__hexUi?.assistant?.session||null;
  return Array.isArray(session?.turns)?session.turns.slice(-MAX_PROJECT_AI_TURNS).map((t)=>({
    role:t.role,status:t.status||null,text:t.text||t.response?.answerText||'',mode:t.mode||null,scope:t.scope||null,at:t.at||null,
  })):[];
}

// AI investigation sessions carry either the raw content hash or the strong
// `content:<hash>[:<slice>]` binary identity. Project round-trips must match
// both spellings, or valid sessions are dropped on export/import (#5652).
function sessionMatchesBinaryHash(sessionBinaryId, hash) {
  if (typeof sessionBinaryId !== 'string' || !sessionBinaryId || !hash) return false;
  if (sessionBinaryId === hash) return true;
  if (sessionBinaryId === `content:${hash}`) return true;
  return sessionBinaryId.startsWith(`content:${hash}:`);
}

function sessionMatchesAnyHash(sessionBinaryId, primaryHash, legacyHash) {
  if (primaryHash && sessionMatchesBinaryHash(sessionBinaryId, primaryHash)) return true;
  if (legacyHash && sessionMatchesBinaryHash(sessionBinaryId, legacyHash)) return true;
  return false;
}

export function snapshotWorkspace(app, identity, { automaticNotes=false }={}){
  const notes=app.notes;
  const entries=(key)=>(automaticNotes?notes?.persistenceEntries?.(key):null)??notes?.[key]??[];
  const navigation=app.navigation;
  const bookmarks=(app.bookmarks?.list?.()||[]).slice(-500);
  const currentProjectId = app?.project?.id || app?.currentProject?.id || app?.workspace?.project?.id || app?.activeProject?.id || app?.workspace?.projectId || null;
  const allSessions = app?.aiRuntime?.sessionStore?.list?.()
    || (app?.aiRuntime?.sessionStore?.sessions ? Array.from(app.aiRuntime.sessionStore.sessions.values()) : null)
    || (Array.isArray(app?.investigationSessions) ? app.investigationSessions : (Array.isArray(app?.project?.findings?.investigationSessions) ? app.project.findings.investigationSessions : []));
  const activeSessions = Array.isArray(allSessions)
    ? allSessions.filter((session) => {
        // A bound session must never be exported without a matching live
        // binary identity. Otherwise a caller that invokes snapshotWorkspace
        // before ProductWorkspace.bind() can leak a prior binary's session
        // into the next project (#5652).
        if (session?.binaryId != null && (!identity?.hash || !sessionMatchesAnyHash(session.binaryId, identity.hash, identity.legacyHash))) return false;
        if (session?.projectId != null && currentProjectId != null && session.projectId !== currentProjectId) return false;
        return true;
      })
    : allSessions;
  const rawTurns = aiTurns();
  const safeTurns = rawTurns.map((turn) => stripSecrets(turn));
  const safeSessions = Array.isArray(activeSessions) && activeSessions.length
    ? activeSessions.map((s) => stripSecrets(s))
    : (safeTurns.length ? [{ id: 'default', binaryId: identity?.hash || identity?.binaryId || null, projectId: currentProjectId, turns: safeTurns }] : []);
  const serializableBinary = identity
    ? { hash: identity.hash ?? null, metadata: identity.metadata || {} }
    : identity;
  const project=createHexProject({
    id: currentProjectId,
    binary:serializableBinary,
    userNames:noteEntries(entries('names')),
    comments:noteEntries(entries('comments')),
    types:[...entries('types')].map(([key,value])=>({key,value})),
    vars:[...entries('vars')].map(([key,value])=>({key,value})),
    structs:Array.isArray(notes?.structs)?notes.structs:[],
    bookmarks:bookmarks.slice(-500),
    patches:patchEntries(app.patches),
    confirmedFindings:safeFindings(app),
    projectAnnotations:safeProjectAnnotations(app),
    evidence:safeEvidence(app),
    investigationSessions:safeSessions,
    agentAnswers:safeTurns.filter((t)=>t.role==='assistant'&&t.status==='done'),
    analysisSettings:{ language:app?.prefs?.lang||null, explain:app?.prefs?.explain??null, textSize:app?.prefs?.textSize||null, theme:app?.prefs?.theme??app?.store?.get?.('theme')??null, hexJoined:typeof app?.prefs?.hexJoined==='boolean'?app.prefs.hexJoined:(typeof app?.store?.get?.('hexJoined')==='boolean'?app.store.get('hexJoined'):null), noteStyle:app?.prefs?.noteStyle||null },
    navigation:{
      currentFunction:app?.store?.get?.('currentAddress')??null,
      history:(navigation?.entries||[]).slice(-500),
      cursorIndex:navigation?.index??null,
      bookmarks:bookmarks.slice(-500),
      lastQuery:app?.lastGoal?.text||null,
    },
  });
  project.compare=app?.workspace?.diffState?.provenance||null;
  return project;
}

/** @param {{restoreLanguage?:boolean,automaticNotes?:boolean,automaticGuard?:()=>boolean}} [options] */
export function applyWorkspaceProject(app, project, options = {}){
  const { restoreLanguage = true, automaticNotes = false, automaticGuard = () => true } = options;
  const notes=app.notes;
  const atomicNotes=automaticNotes&&notes?.requiresAtomicMirrorSeed===true;
  const preserveNotes=automaticNotes&&(atomicNotes||notes?.canRestoreNotesFromMirror===false);
  if(!notes||!notes.id)throw new Error('notes-unavailable');
  // Keep all navigation validation ahead of the first persistent mutation.
  // Import callers already parse projects, but this exported apply boundary is
  // also used directly by local restore and integration code (#5953).
  const navigation=normalizeNavigation(project.navigation??{});
  // REG-WORKSPACE-BOOKMARK-PREFLIGHT (tests/issue-5944-workspace-region-navigation-restore.mjs):
  // A rejected note used to leave the viewer in the imported data region.
  // Validate the actual restore selection before any notes or UI mutation.
  const navBookmarks = Array.isArray(project.navigation?.bookmarks) ? project.navigation.bookmarks : null;
  const userBookmarks = Array.isArray(project.user?.bookmarks) ? project.user.bookmarks : null;
  const hasBookmarksField = navBookmarks !== null || userBookmarks !== null;
  const bookmarks = (navBookmarks && navBookmarks.length)
    ? navBookmarks
    : (userBookmarks && userBookmarks.length)
      ? userBookmarks
      : [];
  if(hasBookmarksField)app.bookmarks?.validateRestore?.(bookmarks);
  const replaceVars = project.user?.varsPresent !== false;
  // Validate-then-commit (#5646): every imported patch is staged into a
  // throwaway PatchSet BEFORE any live state is touched. PatchSet.add is the
  // authority on byte shape and overlap, and a mid-import throw used to leave
  // notes replaced+persisted and the old patch set cleared. If staging fails,
  // the import fails with the workspace untouched.
  const fileSize = normalizeFileSize(app);
  const rawPatches = project.user?.patches;
  if(rawPatches!=null && !Array.isArray(rawPatches)){
    throw new ProjectFormatError('user.patches must be an array','HEX_PROJECT_INVALID_PATCH');
  }
  const stagedPatches=[];
  const staging=new PatchSet();
  for(const p of rawPatches||[]){
    if(!p || typeof p!=='object' || Array.isArray(p) || p.offset==null){
      throw new ProjectFormatError('patch entry is missing a valid offset','HEX_PROJECT_INVALID_PATCH');
    }
    let offset;
    try {
      if(typeof p.offset==='bigint') offset=p.offset;
      else if(typeof p.offset==='number' && Number.isSafeInteger(p.offset)) offset=BigInt(p.offset);
      else throw new Error('bad-offset');
      if(offset<0n) throw new Error('negative-offset');
    } catch {
      throw new ProjectFormatError('patch offset must be a non-negative integer','HEX_PROJECT_INVALID_PATCH');
    }
    const before = p.before;
    const after = p.after;
    if(!before || !after || typeof before.length!=='number' || typeof after.length!=='number' || before.length===0 || before.length!==after.length){
      throw new ProjectFormatError('patch before/after bytes must have the same non-zero length','HEX_PROJECT_INVALID_PATCH');
    }
    if(fileSize!=null && offset + BigInt(after.length) > fileSize){
      throw new ProjectFormatError(
        `patch range [${offset.toString()}, ${(offset + BigInt(after.length)).toString()}) exceeds binary size ${fileSize.toString()}`,
        'HEX_PROJECT_PATCH_OUT_OF_RANGE',
      );
    }
    if(staging.anyAt(offset)){
      throw new ProjectFormatError(`duplicate patch offset ${offset.toString()}`,'HEX_PROJECT_INVALID_PATCH');
    }
    const entry={offset,before,after,enabled:projectPatchEnabled(p),...patchMetadata(p)};
    try {
      restorePatch(staging,entry);
    } catch (err) {
      throw new ProjectFormatError(err?.message || 'invalid patch entry','HEX_PROJECT_INVALID_PATCH');
    }
    stagedPatches.push(entry);
  }
  const stagedNames=projectAnnotationCommitList(project.user?.names,'user.names');
  const stagedComments=projectAnnotationCommitList(project.user?.comments,'user.comments');
  const stagedTypes=[];
  for(const entry of project.user?.types||[]){
    if(!entry?.key)continue;
    const key=String(entry.key);
    const value=String(entry.value||'');
    if(key.length>MAX_VAR_KEY_LENGTH||value.length>MAX_TYPE_LENGTH){
      throw new ProjectFormatError('user.types entry exceeds maximum length','HEX_PROJECT_TYPE_TOO_LONG');
    }
    stagedTypes.push([key,value]);
  }
  const stagedVars=[];
  if(replaceVars){
    for(const entry of (project.user?.vars||project.user?.varNames||[])){
      if(!entry?.key)continue;
      const key=String(entry.key);
      const value=String(entry.value||'');
      if(key.length>MAX_VAR_KEY_LENGTH||value.length>MAX_NAME_LENGTH){
        throw new ProjectFormatError('user.vars entry exceeds maximum length','HEX_PROJECT_VAR_TOO_LONG');
      }
      stagedVars.push([key,value]);
    }
  }
  const stagedStructs=Array.isArray(project.user?.structs)?project.user.structs.slice():[];

  // Preflight the investigation sessions BEFORE any mutation (#8961). `register`
  // only publishes records that already pass `createInvestigationSession`, whose
  // `requireBindingId` rejects a malformed `binaryId`/`projectId`; a throw here
  // therefore cannot leave a partially-imported workspace, and `notes.save()` is
  // never reached for a structurally invalid project. The register loop below
  // consumes exactly this validated candidate set so the success path is unchanged.
  const primaryHash = resolvePrimaryHash(app?.backend) || app?.store?.get?.('fileInfo')?.hash || null;
  const legacyHash = resolveLegacyHash(app?.backend);
  const sessionStore = app?.aiRuntime?.sessionStore || null;
  const canRegisterSessions = !!(sessionStore && typeof sessionStore.register === 'function' && sessionStore.sessions instanceof Map);
  const sessionCandidates = [];
  if(canRegisterSessions && Array.isArray(project.findings?.investigationSessions)){
    for(const session of project.findings.investigationSessions){
      if(!session || typeof session !== 'object' || !session.id) continue;
      if(session.binaryId != null && (typeof session.binaryId !== 'string' || !session.binaryId.trim())){
        throw new ProjectFormatError('session binaryId must be a non-empty string', 'HEX_PROJECT_INVALID');
      }
      const sessionBinaryId = session.binaryId || null;
      if(sessionBinaryId && (primaryHash || legacyHash) && !sessionMatchesAnyHash(sessionBinaryId, primaryHash, legacyHash)) continue;
      if(!isValidSessionId(session.id)) continue; // `register` would no-op; do not validate a record it will drop.
      // Throws (before any live mutation) on a malformed binding identity.
      sessionCandidates.push({ id: session.id, record: createInvestigationSession(session) });
    }
  }

  // Full-transaction boundary (#8961): snapshot every live collection this
  // function mutates, then apply + persist inside a try. If ANY step throws —
  // a storage-quota `notes.save()` failure or a later fallible publish — the
  // live AND durable workspace are restored to their pre-import semantic state
  // before the error propagates, so a failed import never leaves split state
  // (the #5646 residual where `notes.save()` was only locally staged).
  const previous = {
    names:[...notes.names.entries()],
    comments:[...notes.comments.entries()],
    types:[...notes.types.entries()],
    vars:[...notes.vars.entries()],
    structs:Array.isArray(notes.structs)?notes.structs.slice():[],
    dirty:notes.dirty,
    patches:patchEntries(app.patches),
    autoReport:app.autoReport,
    projectAnnotations:app.projectAnnotations,
    lastGoal:app.lastGoal,
    lastGoalContext:app.lastGoalContext,
    navEntries:app.navigation?app.navigation.entries:null,
    navIndex:app.navigation?app.navigation.index:null,
    navBookmarks:app.navigation?app.navigation.bookmarks:null,
    bookmarks:typeof app.bookmarks?.list==='function'?app.bookmarks.list():null,
    lang:app?.prefs?.lang,
    explain:app?.prefs?.explain,
    textSize:app?.prefs?.textSize,
    currentFunction:app?.store?.get?.('currentAddress')??null,
    project:app.project,
    workspaceProject:app.workspace?.project,
    symbolRenames:app.symbols?.renames instanceof Map?[...app.symbols.renames.entries()]:null,
  };
  const priorSessions=new Map();
  const touchedSessionIds=new Set();
  const restoreMaps=(target,entries)=>{ target.clear(); for(const [k,v] of entries) target.set(k,v); };
  const syncSymbolRenames=(targetEntries,clearExtraAddresses=[])=>{
    if(!app.symbols)return;
    const nextByKey=new Map();
    for(const [addr,name] of targetEntries){
      const big=asBigInt(addr);
      if(big!=null&&name)nextByKey.set(big.toString(),[big,name]);
    }
    if(typeof app.symbols.renameMany==='function'){
      app.symbols.renameMany(nextByKey.values(),{replace:true});
      return;
    }
    if(typeof app.symbols.rename!=='function')return;
    const staleAddresses=new Map();
    if(app.symbols.renames instanceof Map){
      for(const key of app.symbols.renames.keys()){
        if(!nextByKey.has(key)){
          const big=asBigInt(key);
          if(big!=null)staleAddresses.set(big.toString(),big);
        }
      }
    }
    for(const addr of clearExtraAddresses){
      const big=asBigInt(addr);
      if(big!=null&&!nextByKey.has(big.toString()))staleAddresses.set(big.toString(),big);
    }
    for(const big of staleAddresses.values())app.symbols.rename(big,'');
    for(const [big,name] of nextByKey.values())app.symbols.rename(big,name);
  };
  const rollback=()=>{
    app.project=previous.project;
    if(app.workspace)app.workspace.project=previous.workspaceProject;
    if(!preserveNotes){
      if(typeof notes.replaceAll==='function'){
        try{
          notes.replaceAll({
            names:previous.names,
            comments:previous.comments,
            types:previous.types,
            vars:previous.vars,
            structs:previous.structs,
          },{replaceVars,save:false});
          // REG-VAR-ROLLBACK (tests/workspace-resilience.test.mjs): after a
          // failed save, the trusted snapshot must retain even "4096:a1" →
          // "delete", which a new import correctly rejects.
          if(replaceVars)restoreMaps(notes.vars, previous.vars);
        }catch{
          restoreMaps(notes.names, previous.names);
          restoreMaps(notes.comments, previous.comments);
          restoreMaps(notes.types, previous.types);
          if(replaceVars)restoreMaps(notes.vars, previous.vars);
          notes.structs=previous.structs;
        }
      }else{
        restoreMaps(notes.names, previous.names);
        restoreMaps(notes.comments, previous.comments);
        restoreMaps(notes.types, previous.types);
        if(replaceVars)restoreMaps(notes.vars, previous.vars);
        notes.structs=previous.structs;
      }
      notes.dirty=previous.dirty;
    }
    if(app.patches?.clear){ app.patches.clear(); for(const p of previous.patches)restorePatch(app.patches,p); }
    if(app.symbols){
      const restoreTarget=previous.symbolRenames!==null?previous.symbolRenames:previous.names;
      try{
        syncSymbolRenames(restoreTarget,stagedNames.map(([addr])=>addr));
        app.viewer?.setSymbols?.(app.symbols);
        app.syncSymbolsStore?.();
      }catch { recordFallback('workspace:catch_L461'); }
    }
    app.autoReport=previous.autoReport;
    app.projectAnnotations=previous.projectAnnotations;
    app.lastGoal=previous.lastGoal;
    app.lastGoalContext=previous.lastGoalContext;
    if(app.navigation){
      if(previous.navEntries!==null)app.navigation.entries=previous.navEntries;
      if(previous.navIndex!==null)app.navigation.index=previous.navIndex;
      if(previous.navBookmarks!==null)app.navigation.bookmarks=previous.navBookmarks;
      try{ if(typeof app.navigation.snapshot==='function')app.navigation.onChange?.(app.navigation.snapshot()); }catch { recordFallback('workspace:catch_L470'); }
    }
    if(previous.bookmarks!==null&&typeof app.bookmarks?.restore==='function'){ try{ app.bookmarks.restore(previous.bookmarks); }catch { recordFallback('workspace:catch_L472'); } }
    if(app?.prefs){ app.prefs.lang=previous.lang; app.prefs.explain=previous.explain; app.prefs.textSize=previous.textSize; }
    if(previous.currentFunction!=null&&app?.store?.set){ try{ app.store.set({ currentAddress: previous.currentFunction }); }catch { recordFallback('workspace:catch_L474'); } }
    // Undo session records this call published before the failure (memory only;
    // `register` never durably persists, so no queued delete is needed).
    // Pre-existing sessions with colliding IDs are restored rather than deleted.
    if(canRegisterSessions){
      for(const id of touchedSessionIds){
        if(priorSessions.has(id))sessionStore.sessions.set(id,priorSessions.get(id));
        else sessionStore.sessions.delete(id);
      }
    }
    // Re-persist the restored note state so durable storage matches memory.
    try{ if(!preserveNotes)notes.save({ replace: true }); }catch { recordFallback('workspace:catch_L485'); }
  };

  try {
    if(!preserveNotes){
      if(typeof notes.replaceAll==='function'){
        notes.replaceAll({
          names:stagedNames,
          comments:stagedComments,
          types:stagedTypes,
          vars:stagedVars,
          structs:stagedStructs,
        },{replaceVars,save:false});
      }else{
        notes.names.clear();notes.comments.clear();notes.types.clear();if(replaceVars)notes.vars.clear();
        for(const [address,value] of stagedNames)notes.names.set(address,value);
        for(const [address,value] of stagedComments)notes.comments.set(address,value);
        for(const [key,value] of stagedTypes)notes.types.set(key,value);
        if(replaceVars)for(const [key,value] of stagedVars)notes.vars.set(key,value);
        notes.structs=stagedStructs;
        notes.dirty=true;
      }
    }
    app.patches.clear();
    for(const p of stagedPatches)restorePatch(app.patches,p);
    if(app.symbols){syncSymbolRenames(notes.nameEntries().map((entry)=>[entry.addr,entry.name]),previous.names.map(([addr])=>addr));app.viewer?.setSymbols?.(app.symbols);app.syncSymbolsStore?.();}
    const findings=project.findings;
    if(findings&&typeof findings==='object'&&!Array.isArray(findings)
      &&(Array.isArray(findings.confirmed)||Array.isArray(findings.evidence))){
      const confirmed=Array.isArray(findings.confirmed)?findings.confirmed:[];
      const evidence=Array.isArray(findings.evidence)?findings.evidence:[];
      // Normalized empty arrays are an explicit replacement state (#3658), so
      // an import must clear a report from the previously bound project.
      app.autoReport=confirmed.length||evidence.length?{
        report:{confirmed,settled:confirmed,deep:evidence,pinned:confirmed,notes:['restored-project']},
        key:app.codeRegion?.()?.id||null,gen:app.symbols?.gen||0,restored:true,
      }:null;
    }
    app.projectAnnotations=Array.isArray(project.projectAnnotations)?project.projectAnnotations.slice():[];
    const captureSessionPrior=(id)=>{
      if(!id||touchedSessionIds.has(id))return;
      touchedSessionIds.add(id);
      if(sessionStore.sessions.has(id))priorSessions.set(id,sessionStore.sessions.get(id));
    };
    for(const candidate of sessionCandidates){
      captureSessionPrior(candidate.record.id);
      if(candidate.id!==candidate.record.id)captureSessionPrior(candidate.id);
      sessionStore.register(candidate.record);
    }
    // Restore last query (clear when absent)
    app.lastGoal = navigation.lastQuery ? { text: navigation.lastQuery } : null;
    app.lastGoalContext = null;
    // Restore navigation history & cursor (empty history clears previous entries)
    const history=navigation.history||[];
    if(app.navigation){
      if(history.length){
        app.navigation.entries=app.navigation.limit>0?history.slice(-app.navigation.limit):[];
        const droppedHistoryCount=history.length-app.navigation.entries.length;
        const cursor = navigation.cursorIndex;
        app.navigation.index = (app.navigation.entries.length > 0 && cursor != null && !isNaN(Number(cursor)))
          ? Math.max(0, Math.min(app.navigation.entries.length - 1, Number(cursor)-droppedHistoryCount))
          : app.navigation.entries.length - 1;
      }else{
        app.navigation.entries=[];
        app.navigation.index=-1;
      }
      app.navigation.onChange?.(app.navigation.snapshot());
    }
    // Restore currentFunction if present and within valid range
    if(navigation.currentFunction != null){
      const curAddr = navigation.currentFunction;
      if(typeof app.goToAddress === 'function'){
        // Saved positions can live in any region of the active slice. Route the
        // restore through the app-level navigation so the owning region gets
        // selected (secondary code sections, data regions, ...); invalid
        // addresses stay silently skipped exactly as before (#5944).
        const regions=app.store?.get?.('regions')||[];
        const matchesAddr=(r)=>Boolean(r&&!r.zerofill&&r.size>0n&&curAddr>=r.vmAddr&&curAddr<r.vmAddr+r.size);
        let target=regionContainingAddress(regions,curAddr,(r)=>!r.zerofill);
        if(!target){
          const raw=app.store?.get?.('fileInfo')?.raw||null;
          if(raw&&(regions.length===0||app.store?.get?.('currentRegion')===raw)&&matchesAddr(raw))target=raw;
        }
        if(target){
          if(target.id==='raw'&&app.store?.get?.('currentRegion')!==target&&typeof app.selectRegion==='function'){
            app.selectRegion(target,{silent:true});
          }
          app.goToAddress(curAddr,{history:false});
        }
      }else{
        const region = (app.regionForAddress ? app.regionForAddress(curAddr) : null) || app.codeRegion?.();
        if(region && curAddr >= region.vmAddr && curAddr < region.vmAddr + region.size){
          app.store?.set?.({ currentAddress: curAddr });
          app.viewer?.goToAddress?.(curAddr);
        }
      }
    }
    // Restore bookmarks
    if(hasBookmarksField){
      if(app.navigation)app.navigation.bookmarks=bookmarks.slice(-500);
      if(app.bookmarks?.restore)app.bookmarks.restore(bookmarks);
    }
    app.project = project;
    if (app.workspace) app.workspace.project = project;
    // Commit durability before applying side-effecting UI/localStorage settings (#8961):
    // if notes.save fails, rollback restores memory cleanly without leaking prefs/DOM side effects.
    if(!preserveNotes&&!notes.save({ replace: true }))throw new Error(notes.lastSaveError?.code||'notes-save-failed');
    applyWorkspaceAnalysisSettings(app,project.analysis?.settings,restoreLanguage);
  } catch (error) {
    rollback();
    throw error;
  }
  // #10285 (tests/workspace-resilience.test.mjs): for a missing primary,
  // labels listening for this event need the names from the completed seed.
  const announceSymbols = () => {
    try { if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { bulk: true } })); } catch { recordFallback('workspace:catch_L600'); }
  };
  // #10290: keep a nonempty project even if the initial primary read failed.
  // An empty project must still allow a later delta to supply the first memo.
  const hasProjectNotes=Boolean(stagedNames.length||stagedComments.length||stagedTypes.length||stagedVars.length||stagedStructs.length);
  if(atomicNotes&&(notes.canRestoreNotesFromMirror||(hasProjectNotes&&notes.needsMirrorSeedRecovery))){
    const guard=()=>app.notes===notes&&automaticGuard();
    // REG-NOTES-MIRROR-SEED: only a truly missing primary can be seeded,
    // and all note rows must commit before the old mirror becomes visible.
    return notes.restoreNotesFromMirror({names:stagedNames,comments:stagedComments,
      types:stagedTypes,vars:replaceVars?stagedVars:notes.vars,structs:stagedStructs},{guard,project:hasProjectNotes}).then(result=>{
      if(!guard())return false;
      if(!result.refreshed)throw result.error||new Error('Project notes could not be restored.');
      if(app.symbols){
        syncSymbolRenames(notes.nameEntries().map(entry=>[entry.addr,entry.name]),previous.names.map(([addr])=>addr));
        app.viewer?.setSymbols?.(app.symbols);app.syncSymbolsStore?.();
        announceSymbols();
      }
      return true;
    });
  }
  if (app.symbols) announceSymbols();
  return true;
}

function functionsFromSymbols(symbols,limit=MAX_DIFF_FUNCTIONS){
  const funcs=symbols?.funcs||[];const out=[];const n=Math.min(funcs.length,limit);
  for(let i=0;i<n;i++){
    const address=funcs[i], next=i+1<funcs.length?funcs[i+1]:null;
    out.push({address,name:symbols.nameAt?.(address)||null,size:next!=null&&next>address?Number(next-address):0,strings:[],calls:[],imports:[],semantic:{writes:[],thresholds:[]},fieldAccessShape:[]});
  }
  out.complete=n===funcs.length && symbols?.functionStartsComplete===true;
  out.total=funcs.length;out.scanned=n;out.truncationReason=n<funcs.length?'function-budget':symbols?.functionStartsComplete===true?null:'function-discovery-incomplete';
  return out;
}

function currentDiffFunctions(app){
  const records=app?.recognition?.records||[];
  if(records.length){
    const out=records.slice(0,MAX_DIFF_FUNCTIONS).map((x)=>x.fingerprint||{address:x.address,name:x.name||x.originalName||null,size:0,semantic:{},strings:[],calls:[],imports:[]});
    out.complete=app.recognition.complete===true&&records.length<=MAX_DIFF_FUNCTIONS;out.total=app.recognition.total||records.length;out.scanned=out.length;out.truncationReason=out.complete?null:(app.recognition.truncationReason||'function-budget');return out;
  }
  return functionsFromSymbols(app?.symbols);
}

function chooseSlice(info,architecture){
  const slices=info?.slices||[];
  let index=architecture?slices.findIndex((x)=>x?.capability?.architecture===architecture||x?.info?.architecture===architecture||x?.info?.cpu===architecture):-1;
  if(index<0)index=slices.findIndex((x)=>x?.info?.isArm64);
  if(index<0)index=slices.findIndex((x)=>x?.info);
  return index;
}

export class ProductWorkspace{
  constructor(app,{
    backendFactory=()=>new Backend(),
    storage=safeLocalStorage(),
    idb=null,
    onAutosaveError=null,
    onAutosaveSuccess=null,
    onRestoreError=null,
    autosaveDebounceMs=250,
  }={}){
    this.app=app;
    this.backendFactory=backendFactory;
    this.storage=storage||null;
    this.idb=idb||null;
    this.onAutosaveError=typeof onAutosaveError==='function'?onAutosaveError:null;
    this.onAutosaveSuccess=typeof onAutosaveSuccess==='function'?onAutosaveSuccess:null;
    this.onRestoreError=typeof onRestoreError==='function'?onRestoreError:null;
    this.autosaveDebounceMs=Number.isFinite(autosaveDebounceMs)&&autosaveDebounceMs>=0?autosaveDebounceMs:250;
    this.lastAutosaveError=null;
    this._autosaveTimer=null;
    this._autosavePromise=Promise.resolve(false);
    this._autosaveRevision=0;
    this._pendingResetWrites=new Map();
    this.project=null;this.identity=null;this.baseline=null;this.diffState=null;this.busy=null;
    this._busyAbortController=null;
    this.bindingRevision=0;this.bindSequence=0;this.baselineSequence=0;
    this._bindingPending=false;this._projectRestoreIncomplete=false;this._importSequence=0;
    this._pendingImportReceipt=null;this._lastImport=null;this._importReceipts=new WeakMap();
  }
  setIdb(idb){this.idb=idb||null;}
  _cancelAutosaveTimer(){
    if(this._autosaveTimer!=null){
      clearTimeout(this._autosaveTimer);
      this._autosaveTimer=null;
    }
  }
  _resetBoundState({flushPending=true}={}){
    if(this._autosaveTimer!=null){
      this._cancelAutosaveTimer();
      if(flushPending&&this.identity&&this.idb&&typeof this.idb.saveProject==='function'){
        const liveHash=resolvePrimaryHash(this.app?.backend);
        const liveKey=liveHash?identityKey(binaryIdentity(this.app,liveHash)):'';
        if(liveKey&&liveKey===identityKey(this.identity)){
          this.autosave({immediate:true});
        }
      }
    }
    this._projectRestoreIncomplete=false;this._lastImport=null;this._pendingImportReceipt=null;
    const previous=this.baseline;this.bindingRevision++;this.baselineSequence++;this.lastAutosaveError=null;this.project=null;if(this.app)this.app.project=null;this.baseline=null;this.diffState=null;
    try{this._busyAbortController?.abort('workspace-reset');}catch { recordFallback('workspace:catch_L676'); }
    this._busyAbortController=null;this.busy=null;this._busyKey=null;this._busyJoin=null;
    if(previous?.ownedBackend)previous.backend?.dispose?.();
  }
  _assertBinding(revision){if(revision!==this.bindingRevision)throw staleWorkspaceError();}
  async bind(){
    const sequence=++this.bindSequence;
    this._bindingPending=true;
    try {
    const sourceInfo=this.app?.store?.get?.('fileInfo')||null;
    if(!sourceInfo){this._resetBoundState({flushPending:false});this.identity=null;return null;}
    const sourceSlice=this.app?.store?.get?.('sliceIndex')??-1;
    const sourceBackendGen=this.app?.backend?.gen;
    const backend=this.app?.backend;
    let primaryHash=null;
    let legacyHash=null;
    if(typeof backend?.ensureBinaryId==='function'){
      const [idHash, contentHash]=await Promise.all([
        backend.ensureBinaryId(),
        typeof backend.ensureContentHash==='function'
          ? backend.ensureContentHash().catch(()=>null)
          : Promise.resolve(backend.contentHash||null),
      ]);
      primaryHash=idHash||contentHash||null;
      legacyHash=contentHash && contentHash!==primaryHash ? contentHash : null;
    }else if(typeof backend?.ensureContentHash==='function'){
      primaryHash=await backend.ensureContentHash();
      legacyHash=null;
    }else{
      primaryHash=resolvePrimaryHash(backend);
      legacyHash=resolveLegacyHash(backend);
      if(legacyHash===primaryHash)legacyHash=null;
    }
    const isSuperseded=()=>sequence!==this.bindSequence || this.app?.store?.get?.('fileInfo')!==sourceInfo ||
      (this.app?.store?.get?.('sliceIndex')??-1)!==sourceSlice ||
      (sourceBackendGen!=null&&this.app?.backend?.gen!==sourceBackendGen);
    if(isSuperseded()){if(sequence===this.bindSequence){this._resetBoundState({flushPending:false});this.identity=null;}return null;}
    const nextIdentity=binaryIdentity(this.app,primaryHash,legacyHash);
    if(this.identity&&identityKey(this.identity)!==identityKey(nextIdentity))this._resetBoundState({flushPending:false});
    this.identity=null;
    // A rapid A -> B -> A navigation must not publish the pre-reset project
    // while the A tombstone and any subsequent outgoing A snapshot are queued.
    const pendingReset=this._pendingResetWrites.get(this._localKey(nextIdentity));
    if(pendingReset){
      const queuedBeforeBind=this._autosavePromise;
      await Promise.allSettled([pendingReset,queuedBeforeBind]);
      if(isSuperseded())return null;
    }
    // REG-ORDINARY-BACKUP-READ (tests/workspace-resilience.test.mjs):
    // a failed read is not proof that the project-only metadata is absent.
    let incomplete=false;
    const saved=await this._loadLocal(nextIdentity,()=>{incomplete=true;});
    // The AI assistant installs lazily; its session store must exist before
    // saved investigation sessions are registered below.
    // A failed assistant install must not fail the restore: the sessions are
    // then skipped, the rest of the project is still applied.
    if(saved&&!this.app?.aiRuntime&&this.app?.aiRuntimeReady)await Promise.resolve(this.app.aiRuntimeReady).catch((error)=>{ recordFallback('workspace:ai-runtime-ready'); console.error(error); return null; });
    if(isSuperseded()){if(sequence===this.bindSequence){this._resetBoundState({flushPending:false});this.identity=null;}return null;}
    this.identity=nextIdentity;
    this._projectRestoreIncomplete=incomplete;
    this.project=null;
    if(saved){const ok=sameProjectIdentity(saved,this.identity);if(ok.ok){try{
      await applyWorkspaceProject(this.app,saved,{automaticNotes:true,automaticGuard:()=>!isSuperseded()});
      if(isSuperseded())return null;
      this.project=saved;this.app.project=saved;
    }catch(error){ recordFallback('workspace:catch_L717'); if(!this.app?.notes?.needsMirrorSeedRecovery)this._projectRestoreIncomplete=true; this.onRestoreError?.(error); }}}
    if(!this.project)this.project=snapshotWorkspace(this.app,this.identity,{automaticNotes:true});
    this.app.project=this.project;
    // A completed healthy rebind retires a receipt for an older binding,
    // but an unread mirror or retained dirty draft cannot do so.
    const last=this._lastImport, notes=this.app?.notes;
    if(last && last.bindSequence!==sequence && !this._projectRestoreIncomplete &&
        !notes?.needsMirrorSeedRecovery && !notes?.dirty && !notes?.lastSaveError && notes?.canCaptureNotesMirror!==false){
      this._lastImport=null;
      if(this._pendingImportReceipt===last.receipt)this._pendingImportReceipt=null;
    }
    return this.project;
    } finally {
      if(sequence===this.bindSequence)this._bindingPending=false;
    }
  }
  canEditBookmarkMetadata(){
    return !this._bindingPending && !this._projectRestoreIncomplete && this.isBoundForReset();
  }
  canImportProject(){
    // An explicit portable restore can recover a bound unread mirror, but
    // must not race the initial binding or replace a newly attached store.
    return !this._bindingPending && this.isBoundForReset();
  }
  // A sheet can outlive a binding, including a switch away and back to the
  // same file. Bind all asynchronous generation actions to its actual epoch.
  historyBinding() {
    const identity=this.identity, revision=this.bindingRevision, seq=this.bindSequence;
    const info=this.app.store.get('fileInfo'), gen=this.app.backend?.gen;
    const guard=()=>{
      if(!identity || this.identity!==identity || revision!==this.bindingRevision || seq!==this.bindSequence ||
         info!==this.app.store.get('fileInfo') || gen!==this.app.backend?.gen || !this.isBoundForReset())throw staleWorkspaceError();
    };
    guard();
    return {owner:identityKey(identity), guard};
  }
  isBoundForReset(){
    const liveHash=resolvePrimaryHash(this.app?.backend);
    return Boolean(liveHash && this.identity && identityKey(binaryIdentity(this.app,liveHash))===identityKey(this.identity));
  }
  async confirmEditSave({commentAddr = null} = {}){
    if(this._isEphemeral())return 'tab-only';
    const revision=this.bindingRevision, sequence=this.bindSequence, notes=this.app?.notes, noteRevision=notes?._revCounter;
    const current=()=>revision===this.bindingRevision&&sequence===this.bindSequence&&this.app?.notes===notes&&this.isBoundForReset();
    if(!current())return 'failed';
    // REG-TYPE-PRIMARY-SAVE (tests/notes-idb.test.mjs): Apply after a failed
    // write must send the signature again. A comment's receipt stays its own.
    if(commentAddr==null)notes?.saveTypeEdits?.();
    const primary=typeof notes?.confirmPrimarySave==='function'?await notes.confirmPrimarySave({commentAddr}):true;
    if(!current())return 'stale';
    if(!primary||!this.autosave({immediate:true}))return 'failed';
    const saved=this.idb?.saveProject ? await this.flushAutosave() : true;
    if(!current())return 'stale';
    return saved && noteRevision===notes?._revCounter && !notes?.lastSaveError &&
      !this.app?._hasPendingFallbackError?.() ? 'saved' : 'failed';
  }
  /** @param {boolean|Promise<boolean>} [primary] */
  persistReset(primary=true){
    if(!primary || !this.isBoundForReset() || this._isEphemeral())return false;
    // REG-RESET-PRIMARY-MIRROR (#10285): explicit confirmed reset owns a
    // cleared project snapshot, not an ordinary automatic backup. A prior
    // uncertain mirror read must not prohibit the user from replacing it.
    // Keep the old mirror on primary failure and retire read protection only
    // after this exact cleared mirror has committed for the current binding.
    this._cancelAutosaveTimer();
    const identity=this.identity, key=this._localKey(identity);
    const binding=this.bindingRevision, sequence=this.bindSequence, notes=this.app.notes;
    const storage=this.storage, idb=this.idb, queued=typeof idb?.saveProject==='function';
    const assertUnedited=this.captureImportEditGuard(), importAtReset=this._lastImport;
    let receipt, project, serialized;
    const current=()=>this.identity===identity && binding===this.bindingRevision &&
      sequence===this.bindSequence && notes===this.app.notes && this.isBoundForReset() &&
      (!receipt || this._pendingResetWrites.get(key)===receipt);
    const fail=error=>{
      if(current()){this.lastAutosaveError=error;this.onAutosaveError?.(error);}
      return false;
    };
    try{
      project=snapshotWorkspace(this.app,identity,{automaticNotes:true});
      serialized=serializeHexProject(project,{compact:true});
    }catch(error){return fail(error);}
    const publishSuccess=()=>{
      if(current()){
        const wasIncomplete=this._projectRestoreIncomplete;
        this._projectRestoreIncomplete=false;
        if(this._lastImport===importAtReset){
          this._lastImport=null;
          if(this._pendingImportReceipt===importAtReset?.receipt)this._pendingImportReceipt=null;
        }
        let unchanged=true;
        try{assertUnedited();}catch{unchanged=false;}
        if(unchanged){
          this.app.project=this.project=project;
          this.lastAutosaveError=null;this.onAutosaveSuccess?.();
        }else if(wasIncomplete){
          // The cleared baseline is now known. Edits entered after its
          // capture keep their own ordinary receipt and can save normally.
          this.autosave();
        }
      }
      return true;
    };
    const writeLocal=()=>{
      if(!storage)return false;
      try{storage.setItem(key,serialized);return publishSuccess();}
      catch(error){return fail(error);}
    };
    if(primary===true&&!queued)return writeLocal();
    const publish=async()=>{
      if(await primary!==true)return false;
      if(!queued)return writeLocal();
      if(this._isEphemeral())return false;
      try{
        await idb.saveProject(key,serialized,{revision:++this._autosaveRevision});
        return publishSuccess();
      }catch(error){return fail(error);}
    };
    // Wait on this transaction's receipt, not the mutable latest autosave.
    // Same-key rebind still waits for the captured reset publication.
    receipt=this._autosavePromise=this._autosavePromise.then(publish,publish);
    this._pendingResetWrites.set(key,receipt);
    const release=()=>{if(this._pendingResetWrites.get(key)===receipt)this._pendingResetWrites.delete(key);};
    receipt.then(release,release);
    return receipt;
  }
  snapshot(options){if(!this.identity)return null;this.project=snapshotWorkspace(this.app,this.identity,options);this.app.project=this.project;return this.project;}
  _snapshotForAutosave(){
    const notes=this.app?.notes;
    if(this._projectRestoreIncomplete){
      const error=new Error('Project restoration is incomplete; the previous backup was kept.');
      error.code='PROJECT_RESTORE_INCOMPLETE';
      throw error;
    }
    if(notes?.canCaptureNotesMirror===false||(notes?.canRestoreNotesFromMirror===false&&!notes.hasAuthoritativeNoteSnapshot)){
      const error=new Error('Notes are not ready; the previous automatic backup was kept.');
      error.code='NOTES_MIRROR_NOT_READY';
      throw error;
    }
    return this.snapshot({automaticNotes:true});
  }
  _isEphemeral(){return Boolean(this.app?._isEphemeralMode?.());}
  async _writeIdbPayload(key,serialized,bindingRevision=this.bindingRevision){
    if(this._isEphemeral())return false;
    if(!this.idb||typeof this.idb.saveProject!=='function')return false;
    const revision=++this._autosaveRevision;
    try{
      await this.idb.saveProject(key,serialized,{revision});
      if(bindingRevision===this.bindingRevision){
        this.lastAutosaveError=null;
        this.onAutosaveSuccess?.();
      }
      return true;
    }catch(error){
      if(bindingRevision===this.bindingRevision){
        this.lastAutosaveError=error;
        this.onAutosaveError?.(error);
      }
      return false;
    }
  }
  async _performIdbAutosave(expectedRevision=null){
    if(this._isEphemeral())return false;
    if(expectedRevision!=null&&this.bindingRevision!==expectedRevision)return false;
    if(!this.identity||!this.idb||typeof this.idb.saveProject!=='function')return false;
    const bindingRevision=expectedRevision??this.bindingRevision;
    let key;
    let serialized;
    try{
      const project=this._snapshotForAutosave();
      if(!project)return false;
      key=this._localKey(this.identity);
      serialized=serializeHexProject(project,{compact:true});
    }catch(error){
      if(bindingRevision===this.bindingRevision){
        this.lastAutosaveError=error;
        this.onAutosaveError?.(error);
      }
      return false;
    }
    return this._writeIdbPayload(key,serialized,bindingRevision);
  }
  autosave({immediate=false}={}){
    if(this._isEphemeral()||this._bindingPending)return false;
    if(!this.identity)return false;
    if(this.idb&&typeof this.idb.saveProject==='function'){
      this._cancelAutosaveTimer();
      const expectedRevision=this.bindingRevision;
      if(immediate||this.autosaveDebounceMs===0){
        let key;
        let serialized;
        try{
          const project=this._snapshotForAutosave();
          if(!project)return false;
          key=this._localKey(this.identity);
          serialized=serializeHexProject(project,{compact:true});
        }catch(error){
          this.lastAutosaveError=error;
          this.onAutosaveError?.(error);
          return false;
        }
        this._autosavePromise=this._autosavePromise.then(
          ()=>this._writeIdbPayload(key,serialized,expectedRevision),
          ()=>this._writeIdbPayload(key,serialized,expectedRevision),
        );
      }else{
        this._autosaveTimer=setTimeout(()=>{
          this._autosaveTimer=null;
          this._autosavePromise=this._autosavePromise.then(
            ()=>this._performIdbAutosave(expectedRevision),
            ()=>this._performIdbAutosave(expectedRevision),
          );
        },this.autosaveDebounceMs);
      }
      return true;
    }
    if(!this.storage)return false;
    try{
      const project=this._snapshotForAutosave();
      if(!project)return false;
      this.storage.setItem(this._localKey(this.identity),serializeHexProject(project,{compact:true}));
      this.lastAutosaveError=null;
      this.onAutosaveSuccess?.();
      return true;
    }catch(error){
      this.lastAutosaveError=error;
      this.onAutosaveError?.(error);
      return false;
    }
  }
  async flushAutosave(){
    // REG-IMPORT-RECEIPT-REPEAT: a settled rejected import still cannot
    // borrow an older successful queue receipt. A later independent save
    // (including a new debounced capture) owns its own flush result.
    for(;;){
      const last=this._lastImport;
      if(!last || (this._pendingImportReceipt!==last.receipt && last.baseAutosave!==this._autosavePromise))break;
      const saved=await last.receipt;
      // A different import may have become current while the old receipt
      // settled. Judge the current receipt, not that earlier operation.
      if(this._lastImport!==last)continue;
      if(!saved && last.baseAutosave===this._autosavePromise && this._autosaveTimer==null)return false;
      break;
    }
    return this._flushAutosave();
  }
  async _flushAutosave(){
    if(this._isEphemeral()){
      this._cancelAutosaveTimer();
      return false;
    }
    if(this._autosaveTimer!=null){
      this._cancelAutosaveTimer();
      if(this.idb&&typeof this.idb.saveProject==='function'&&this.identity){
        this.autosave({immediate:true});
      }
    }
    const result=await this._autosavePromise;
    if(this.idb&&typeof this.idb.flush==='function'){
      try{
        await this.idb.flush();
      }catch(error){
        this.lastAutosaveError=error;
        this.onAutosaveError?.(error);
        return false;
      }
    }
    return result;
  }
  assertCompleteBackup(){
    const notes=this.app?.notes;
    if(this._bindingPending || this._projectRestoreIncomplete || notes?.canCaptureNotesMirror===false ||
        (notes?.canRestoreNotesFromMirror===false&&!notes.hasAuthoritativeNoteSnapshot)){
      const error=new Error('Project restoration is incomplete; reopen it before creating a backup.');
      error.code='HEX_PROJECT_BACKUP_INCOMPLETE';
      throw error;
    }
  }
  exportProject(){this.assertCompleteBackup();const project=this.snapshot();if(!project)throw new Error('project-unbound');return exportHexProject(project,cleanName(this.identity?.metadata?.name)+'.hexproj');}
  // REG-ORDINARY-IMPORT-EPOCH: a file read or named-snapshot verification
  // must not overwrite newer ordinary notes or bookmark edits.
  captureImportEditGuard(){
    const notes=this.app?.notes, noteRevision=notes?._revCounter, remoteRevision=notes?.remoteVisibleRevision;
    // Local edit tickets do not advance for every accepted peer-storage notice.
    // Capture ordinary memo content as well, so actual remote changes block
    // replacement while duplicate notices with identical content do not.
    const comments=notes?.comments instanceof Map ? new Map(notes.comments) : null;
    const commentsUnchanged=()=>{
      if(!comments)return true;
      const current=notes.comments;
      if(!(current instanceof Map)||comments.size!==current.size)return false;
      for(const [key,value] of comments)
        if(!current.has(key)||current.get(key)!==value)return false;
      return true;
    };
    const bookmarks=this.app?.bookmarks, bookmarkRevision=bookmarks?.revision;
    const historyRevision=this.app?._editHistorySeq;
    return ()=>{
      if(this.app?.notes!==notes || notes?._revCounter!==noteRevision || notes?.remoteVisibleRevision!==remoteRevision || !commentsUnchanged() ||
          this.app?.bookmarks!==bookmarks || bookmarks?.revision!==bookmarkRevision ||
          this.app?._editHistorySeq!==historyRevision){
        throw Object.assign(new Error('Project edits changed during import.'),{code:'HEX_PROJECT_EDIT_CHANGED'});
      }
    };
  }
  async confirmImportedProjectSave(project){
    const last=this._importReceipts.get(project);
    return Boolean(last && this._lastImport===last && await last.receipt && this._lastImport===last);
  }
  async _saveImportedProject(current){
    const notes=this.app?.notes;
    try{
      const primary=typeof notes?.confirmPrimarySave==='function'?await notes.confirmPrimarySave():true;
      current();
      if(!primary || !this.autosave({immediate:true}))return false;
      const saved=this.idb?.saveProject?await this._flushAutosave():true;
      current();
      return saved && !notes?.lastSaveError;
    }catch(error){
      if(error?.code!=='HEX_PROJECT_EDIT_CHANGED' && error?.code!=='HEX_WORKSPACE_STALE')
        this.onAutosaveError?.(error);
      return false;
    }
  }
  async importProject(input, {beforeApply = null} = {}){
    const importSequence=++this._importSequence;
    const assertImportSequence=()=>{
      if(importSequence!==this._importSequence)
        throw Object.assign(new Error('A newer import replaced this request.'),{code:'HEX_PROJECT_EDIT_CHANGED'});
    };
    const liveHash=resolvePrimaryHash(this.app?.backend);
    const liveKey=liveHash?identityKey(binaryIdentity(this.app,liveHash)):'';
    if(!this.identity||!liveHash||identityKey(this.identity)!==liveKey)await this.bind();
    assertImportSequence();
    if(!this.identity)throw staleWorkspaceError();
    const assertUnedited=this.captureImportEditGuard();
    const revision=this.bindingRevision, bindSequence=this.bindSequence, boundKey=identityKey(this.identity);
    const sourceInfo=this.app?.store?.get?.('fileInfo')||null;
    const sourceSlice=this.app?.store?.get?.('sliceIndex')??-1;
    const sourceBackendGen=this.app?.backend?.gen;
    const assertCurrent=()=>{
      this._assertBinding(revision);
      if(bindSequence!==this.bindSequence)throw staleWorkspaceError();
      const currentHash=resolvePrimaryHash(this.app?.backend);
      const currentLiveKey=currentHash?identityKey(binaryIdentity(this.app,currentHash)):'';
      if(identityKey(this.identity)!==boundKey || currentLiveKey!==boundKey || this.app?.store?.get?.('fileInfo')!==sourceInfo ||
        (this.app?.store?.get?.('sliceIndex')??-1)!==sourceSlice ||
        (sourceBackendGen!=null&&this.app?.backend?.gen!==sourceBackendGen) || !currentHash)throw staleWorkspaceError();
    };
    const project=await importHexProject(input);assertCurrent();assertImportSequence();assertUnedited();
    const match=sameProjectIdentity(project,this.identity);
    if(!match.ok){const error=new Error(match.reason);error.code='HEX_PROJECT_BINARY_MISMATCH';error.detail=match;throw error;}
    // Named restore may become stale or encounter an unsupported edit while
    // reading the file. Recheck immediately before the first visible mutation.
    beforeApply?.();assertCurrent();assertImportSequence();assertUnedited();
    // Portable files restore analysis and presentation settings, not the reader's UI language.
    applyWorkspaceProject(this.app,project,{restoreLanguage:false});
    this.project=project;this.app.project=project;
    // An explicit import replaces the previous project by user choice.
    this._projectRestoreIncomplete=false;
    // REG-IMPORT-SAVE-RECEIPT: wait for the new primary before capturing
    // the mirror. An old autosave receipt cannot certify this replacement.
    // An earlier debounce must not capture the replacement before its own
    // primary receipt. Only a genuinely newer edit can start another timer.
    this._cancelAutosaveTimer();
    const afterApply=this.captureImportEditGuard(),baseAutosave=this._autosavePromise;
    const receipt=this._saveImportedProject(()=>{assertCurrent();assertImportSequence();afterApply();});
    // The receipt must not retain an entire superseded portable project.
    this._lastImport={receipt,baseAutosave,bindSequence};
    this._importReceipts.set(project,this._lastImport);
    this._pendingImportReceipt=receipt;
    const release=()=>{if(this._pendingImportReceipt===receipt)this._pendingImportReceipt=null;};
    void receipt.then(release,release);
    return project;
  }
  _localKey(identity){return LOCAL_PREFIX+identity.hash+':'+keyOf(identity.metadata?.sliceIndex)+':'+keyOf(identity.metadata?.uuid||identity.metadata?.architecture);}
  async _loadLocal(identity,onIncomplete=()=>{}){
    if(this._isEphemeral())return null;
    const keys=[this._localKey(identity)];
    if(identity?.legacyHash && identity.legacyHash!==identity.hash){
      keys.push(this._localKey({...identity,hash:identity.legacyHash}));
    }
    if(this.idb&&typeof this.idb.loadProject==='function'){
      for(const key of keys){
        try{
          const rec=await this.idb.loadProject(key);
          const raw=typeof rec==='string'?rec:rec?.payload;
          if(raw)return parseHexProject(raw);
        }catch(error){ recordFallback('workspace:catch_L865'); onIncomplete(); this.onRestoreError?.(error); }
      }
    }
    if(!this.storage)return null;
    for(const key of keys){
      try{
        const raw=this.storage.getItem(key);
        if(raw)return parseHexProject(raw);
      }catch(error){ recordFallback('workspace:catch_L873'); onIncomplete(); this.onRestoreError?.(error); }
    }
    return null;
  }
  async loadBaseline(file,{backend=null,signal=null}={}){
    if(!file)throw new Error('baseline-file-required');
    if(!this.identity)await this.bind();
    if(!this.identity)throw staleWorkspaceError();
    const revision=this.bindingRevision, request=++this.baselineSequence;
    const assertCurrent=()=>{this._assertBinding(revision);if(request!==this.baselineSequence)throw staleWorkspaceError();};
    const ownedBackend=!backend, other=backend||this.backendFactory();
    let disposed=false, listenerRegistered=false;
    const disposeOwned=()=>{if(ownedBackend&&!disposed){disposed=true;other?.dispose?.();}};
    const onAbort=disposeOwned;
    try{
      throwIfAborted(signal);
      if(signal){listenerRegistered=true;signal.addEventListener('abort',onAbort,{once:true});}
      throwIfAborted(signal);
      const info=await other.open(file);throwIfAborted(signal);assertCurrent();
      const currentArch=this.identity?.metadata?.architecture||null;const sliceIndex=chooseSlice(info,currentArch);
      if(sliceIndex<0)throw new Error('baseline-slice-unavailable');
      const slice=info.slices[sliceIndex];const arch=slice?.capability?.architecture||slice?.info?.architecture||slice?.info?.cpu||null;
      if(currentArch&&arch&&currentArch!==arch){const error=new Error(`architecture mismatch: ${currentArch} vs ${arch}`);error.code='DIFF_ARCH_MISMATCH';throw error;}
      const hash=typeof other.ensureBinaryId==='function'
        ? await other.ensureBinaryId({signal})
        : await other.ensureContentHash(null,signal);
      throwIfAborted(signal);assertCurrent();
      const result=await other.analyze(sliceIndex,{signal});throwIfAborted(signal);assertCurrent();
      const symbols=new SymbolIndex({...result,regions:slice?.regions||[]});
      const functions=createCompactFunctionSet(symbols,arch,MAX_DIFF_FUNCTIONS);assertCurrent();
      const previous=this.baseline;
      this.baseline={file,backend:other,ownedBackend,info,sliceIndex,slice,architecture:arch,hash,symbols,functions,complete:functions.complete===true};
      if(previous?.ownedBackend&&previous.backend!==other)previous.backend?.dispose?.();
      this.diffState=null;
      try{this._busyAbortController?.abort('baseline-replaced');}catch { recordFallback('workspace:catch_L907'); }
      this._busyAbortController=null;this.busy=null;this._busyKey=null;this._busyJoin=null;
      return this.baseline;
    }catch(error){disposeOwned();throw error;}
    finally{if(listenerRegistered)signal.removeEventListener('abort',onAbort);}
  }
  async diff(options={}){
    const threshold=options.threshold??0.62;
    const matchBudget=options.matchBudget||{maxCandidateEvaluations:1500000,maxEdges:300000,maxComponentNodes:4096,maxComponentEdges:65536};
    const optionsKey=JSON.stringify({threshold,matchBudget});
    const waitWithSignal=(promise,signal)=>{
      if(!signal)return promise;
      if(signal.aborted){Promise.resolve(promise).catch(()=>{});return Promise.reject(abortError());}
      return new Promise((resolve,reject)=>{
        const onAbort=()=>{cleanup();reject(abortError());};
        const cleanup=()=>{signal.removeEventListener('abort',onAbort);};
        signal.addEventListener('abort',onAbort,{once:true});
        Promise.resolve(promise).then((v)=>{cleanup();resolve(v);},(e)=>{cleanup();reject(e);});
      });
    };
    while(this.busy){
      if(this._busyKey===optionsKey){
        const join=this._busyJoin;
        return join?join(options.signal):waitWithSignal(this.busy,options.signal);
      }
      try{await waitWithSignal(this.busy,options.signal);}catch(e){if(options.signal?.aborted)throw e;}
      throwIfAborted(options.signal);
    }
    throwIfAborted(options.signal);
    const revision=this.bindingRevision, baseline=this.baseline;
    const sharedController=new AbortController();
    const sharedSignal=sharedController.signal;
    let activeWaiters=0, settled=false;
    const attachWaiter=(promise,signal)=>{
      if(signal?.aborted){Promise.resolve(promise).catch(()=>{});if(activeWaiters===0&&!settled)sharedController.abort();return Promise.reject(abortError());}
      activeWaiters++;
      let released=false;
      const release=(fromAbort)=>{
        if(released)return;
        released=true;
        activeWaiters--;
        if(fromAbort&&activeWaiters===0&&!settled)sharedController.abort();
      };
      if(!signal){
        return Promise.resolve(promise).finally(()=>release(false));
      }
      return new Promise((resolve,reject)=>{
        const onAbort=()=>{cleanup();release(true);reject(abortError());};
        const cleanup=()=>{signal.removeEventListener('abort',onAbort);};
        signal.addEventListener('abort',onAbort,{once:true});
        Promise.resolve(promise).then((v)=>{cleanup();release(false);resolve(v);},(e)=>{cleanup();release(false);reject(e);});
      });
    };
    let task;
    task=(async()=>{
      if(!baseline)throw new Error('baseline-not-loaded');
      const assertCurrent=()=>{this._assertBinding(revision);if(this.baseline!==baseline)throw staleWorkspaceError();};
      throwIfAborted(sharedSignal);
      try{await this.app.ensureRecognition?.({maxFunctions:MAX_DIFF_FUNCTIONS,knowledgeLimit:0,signal:sharedSignal});}catch(error){if(sharedSignal.aborted)throwIfAborted(sharedSignal);/* symbol fallback remains valid */}
      throwIfAborted(sharedSignal);assertCurrent();
      const current=createCompactFunctionSet(this.app?.symbols,this.identity?.metadata?.architecture,MAX_DIFF_FUNCTIONS), before=baseline.functions;
      let result=await runDiffInWorker(before,current,{mode:'fast',signal:sharedSignal,threshold,matchBudget});
      assertCurrent();
      result=demoteLowInformationAbsenceClaims(result);
      const inputsComplete=before.complete===true&&current.complete===true;
      result.completeness={complete:false,reasons:['low-information-symmetric-profile'],evidenceProfile:before.evidenceProfile,evidenceSymmetric:true,baseline:{complete:before.complete===true,total:before.total,scanned:before.count,reason:before.truncationReason},current:{complete:current.complete===true,total:current.total,scanned:current.count,reason:current.truncationReason}};
      if(!before.complete)result.completeness.reasons.push('baseline-function-set-incomplete');
      if(!current.complete)result.completeness.reasons.push('current-function-set-incomplete');
      if(result.truncated)result.completeness.reasons.push('matcher-truncated');
      result.provenance={baselineHash:baseline.hash,currentHash:this.identity?.hash||null,architecture:baseline.architecture,currentArchitecture:this.identity?.metadata?.architecture||null,baselineName:baseline.info?.name||baseline.file?.name||null,currentName:this.identity?.metadata?.name||null,complete:false,functionSetsComplete:inputsComplete,fingerprintProfile:before.evidenceProfile,evidenceSymmetric:true};
      assertCurrent();
      this.diffState=result;return result;
    })().catch((error)=>{
      // Rebinding (another binary) or replacing the baseline aborts the shared
      // signal (#9804). Report that as a stale workspace, not as a user abort.
      if(revision!==this.bindingRevision||this.baseline!==baseline)throw staleWorkspaceError();
      throw error;
    }).finally(()=>{settled=true;if(this.busy===task){this.busy=null;this._busyKey=null;this._busyJoin=null;this._busyAbortController=null;}});
    task.catch(()=>{});
    this.busy=task;this._busyKey=optionsKey;this._busyJoin=(signal)=>attachWaiter(task,signal);this._busyAbortController=sharedController;
    return attachWaiter(task,options.signal);
  }
  getBinaryDiff(){return this.diffState;}
  invalidate(){this.bindSequence++;this._bindingPending=false;this._resetBoundState();this.identity=null;}
  dispose(){this.invalidate();}
}

export default ProductWorkspace;
