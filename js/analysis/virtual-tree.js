/**
 * Unified UI-independent virtual folder tree builder for C++ RTTI, ObjC, Swift,
 * role-based (API/string), callgraph-propagated, and unclassified functions.
 *
 * Pure JS module with zero static imports from other analysis tracks.
 * All internal function keys are BigInt; all dictionaries use Map to prevent
 * prototype pollution.
 */

function binarySearchBigInt(sortedArr, target) {
  let lo = 0;
  let hi = sortedArr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sortedArr[mid];
    if (v === target) return true;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

class LazyFolderMap extends Map {
  constructor() {
    super();
    this._unclassifiedAddrs = null;
    this._unclassifiedId = null;
    this._lazySource = null;
    this._lazyResolver = null;
    this._lazyCount = 0;
    this._lazyAllValid = false;
    this._deleted = null;
  }
  _attachUnclassified(sortedAddrs, folderId) {
    this._unclassifiedAddrs = sortedAddrs;
    this._unclassifiedId = folderId;
  }
  _attachLazySource(sourceMap, resolver, lazyCount, allValid = false) {
    this._lazySource = sourceMap;
    this._lazyResolver = resolver;
    this._lazyCount = lazyCount;
    this._lazyAllValid = Boolean(allValid);
    if (sourceMap && sourceMap._isBigIntKeyed === true) {
      this._isBigIntKeyed = true;
    }
  }
  _readAuto(keys, normalize, unified, snapshot, lookup = null) {
    const values = [];
    for (let base = 0; base < keys.length; base += 8192) {
      const end = Math.min(keys.length, base + 8192);
      const cached = this._lazySource && this._lazySource === unified && (snapshot || lookup);
      const refs = !cached && this._lazySource?._readAuto?.(keys.slice(base, end), normalize);
      for (let i = base; i < end; ++i) {
        const key = keys[i];
        if ((!refs && !cached) || super.has(key) || this._deleted?.has(key)) values.push(this.get(key));
        else {
          const ref = cached ? (lookup ? lookup(i, key) : cached.get(key)) : refs[i - base];
          const id = ref && this._lazyResolver(ref);
          values.push(id ?? (this._unclassifiedAddrs && binarySearchBigInt(this._unclassifiedAddrs, key)
            ? this._unclassifiedId : undefined));
        }
      }
    }
    return values;
  }
  _resolveLazySourceFolderId(key) {
    if (this._lazySource === null) return undefined;
    const raw = this._lazySource.get(key);
    if (raw === undefined) return undefined;
    return this._lazyResolver(raw);
  }
  _isLazyPresent(key) {
    if (this._deleted !== null && this._deleted.has(key)) return false;
    if (this._lazySource !== null) {
      if (this._lazyAllValid ? this._lazySource.has(key) : (this._resolveLazySourceFolderId(key) !== undefined)) {
        return true;
      }
    }
    return this._unclassifiedAddrs !== null
      && typeof key === 'bigint'
      && binarySearchBigInt(this._unclassifiedAddrs, key);
  }
  get size() {
    const deletedCount = this._deleted ? this._deleted.size : 0;
    return super.size
      + this._lazyCount
      + (this._unclassifiedAddrs ? this._unclassifiedAddrs.length : 0)
      - deletedCount;
  }
  _superHas(key) { return super.has(key); }
  _superSize() { return super.size; }
  _hasAssigned(key) {
    if (super.has(key)) return true;
    if (this._deleted !== null && this._deleted.has(key)) return false;
    if (this._lazySource !== null) {
      return this._lazyAllValid
        ? this._lazySource.has(key)
        : (this._resolveLazySourceFolderId(key) !== undefined);
    }
    return false;
  }
  _getAssigned(key) {
    const v = super.get(key);
    if (v !== undefined || super.has(key)) return v;
    if (this._deleted !== null && this._deleted.has(key)) return undefined;
    return this._resolveLazySourceFolderId(key);
  }
  has(key) {
    if (super.has(key)) return true;
    return this._isLazyPresent(key);
  }
  get(key) {
    const v = super.get(key);
    if (v !== undefined || super.has(key)) return v;
    if (this._deleted !== null && this._deleted.has(key)) return undefined;
    const lazyId = this._resolveLazySourceFolderId(key);
    if (lazyId !== undefined) return lazyId;
    if (
      this._unclassifiedAddrs !== null
      && typeof key === 'bigint'
      && binarySearchBigInt(this._unclassifiedAddrs, key)
    ) {
      return this._unclassifiedId;
    }
    return undefined;
  }
  set(key, value) {
    if (!super.has(key) && this._isLazyPresent(key)) {
      if (this._deleted === null) this._deleted = new Set();
      this._deleted.add(key);
    }
    return super.set(key, value);
  }
  delete(key) {
    const deletedSuper = super.delete(key);
    if (this._isLazyPresent(key)) {
      if (this._deleted === null) this._deleted = new Set();
      this._deleted.add(key);
      return true;
    }
    return deletedSuper;
  }
  clear() {
    super.clear();
    this._unclassifiedAddrs = null;
    this._unclassifiedId = null;
    this._lazySource = null;
    this._lazyResolver = null;
    this._lazyCount = 0;
    this._lazyAllValid = false;
    this._deleted = null;
  }
  *keys() {
    yield* super.keys();
    if (this._lazySource !== null) {
      const deleted = this._deleted;
      if (this._lazyAllValid) {
        for (const va of this._lazySource.keys()) {
          if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
          yield va;
        }
      } else {
        const resolver = this._lazyResolver;
        for (const [va, raw] of this._lazySource.entries()) {
          if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
          if (resolver(raw) !== undefined) yield va;
        }
      }
    }
    if (this._unclassifiedAddrs) {
      const deleted = this._deleted;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        yield va;
      }
    }
  }
  *values() {
    yield* super.values();
    if (this._lazySource !== null) {
      const resolver = this._lazyResolver;
      const deleted = this._deleted;
      for (const [va, raw] of this._lazySource.entries()) {
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        const id = resolver(raw);
        if (id !== undefined) yield id;
      }
    }
    if (this._unclassifiedAddrs) {
      const id = this._unclassifiedId;
      const deleted = this._deleted;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        yield id;
      }
    }
  }
  *entries() {
    yield* super.entries();
    if (this._lazySource !== null) {
      const resolver = this._lazyResolver;
      const deleted = this._deleted;
      for (const [va, raw] of this._lazySource.entries()) {
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        const id = resolver(raw);
        if (id !== undefined) yield [va, id];
      }
    }
    if (this._unclassifiedAddrs) {
      const id = this._unclassifiedId;
      const deleted = this._deleted;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        yield [va, id];
      }
    }
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  forEach(cb, thisArg) {
    super.forEach(cb, thisArg);
    if (this._lazySource !== null) {
      const resolver = this._lazyResolver;
      const deleted = this._deleted;
      for (const [va, raw] of this._lazySource.entries()) {
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        const id = resolver(raw);
        if (id !== undefined) cb.call(thisArg, id, va, this);
      }
    }
    if (this._unclassifiedAddrs) {
      const id = this._unclassifiedId;
      const deleted = this._deleted;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (super.has(va) || (deleted !== null && deleted.has(va))) continue;
        cb.call(thisArg, id, va, this);
      }
    }
  }
}
// REG-TREE-QUEUE-METADATA. Only this built-in reader understands
// ordinal lookups. A replaced method still receives its regular Map.
export const readAutoFolders = LazyFolderMap.prototype._readAuto;

const ROOT_ID = 'root';
const UNCLASSIFIED_ID = 'Unclassified';
const DEFAULT_MAX_NODES = 250000;
const DEFAULT_MAX_DEPTH = 32;
const UTILITY_HUB_CALLER_LIMIT = 16;
const MAX_CALLGRAPH_HOPS = 2;
const VA_LOCALITY_MAX_GAP_FUNCS = 64;
const VA_LOCALITY_MAX_SPAN_BYTES = 262144n; // 256 KB
const VA_LOCALITY_GENERIC_BUCKETS = new Set([
  ROOT_ID,
  UNCLASSIFIED_ID,
  'ObjC',
  'Roles',
  'Modules',
  'Shared',
]);

const ROLE_ORDER = Object.freeze([
  'Security',
  'Crypto',
  'Network',
  'Storage',
  'Audio',
  'UI',
  'Game',
]);

const ROLE_PATTERNS = Object.freeze({
  Security: /(?:antidebug|anti_debug|antitamper|anti_tamper|anticheat|anti_cheat|jailbreak|jailbroken|\bfrida\b|\bptrace\b|\bcydia\b|\bsubstrate\b|\bcodesign\b|mach_exception|debugger_?detect|tamper_?detect|root_?detect)/i,
  Crypto: /(?:cccrypt|commoncrypto|seckey|openssl|boringssl|\bevp\b|\baes\b|\bsha1\b|\bsha256\b|\bsha512\b|\bmd5\b|\bhmac\b|\brsa\b|\becdsa\b|\bchacha\b|\bpoly1305\b|\bpbkdf\b|\bhkdf\b|\bcipher\b|\bencrypt\b|\bdecrypt\b|\bdigest\b|\bsignature\b|\bx509\b|\bcrypto\b|\bkeystore\b)/i,
  Network: /(?:nsurl|urlsession|cfnetwork|cfstream|websocket|https?:\/\/|\bhttp\b|\bhttps\b|\bsocket\b|\btcp\b|\budp\b|\btls\b|\bssl\b|\bcurl\b|\bgrpc\b|\bprotobuf\b|\breachability\b|\bendpoint\b|\bdns\b|\bfetch\b|\bconnect\b|\brecv\b|\bnetwork\b)/i,
  Storage: /(?:sqlite|coredata|userdefaults|keychain|secitem|nsfilemanager|leveldb|rocksdb|sharedpreferences|\bsql\b|\brealm\b|\bfopen\b|\bfread\b|\bfwrite\b|\bmmap\b|\bplist\b|\barchive\b|\bdatabase\b|\bstorage\b|\bsavefile\b|\bloadfile\b|\bdiskcache\b)/i,
  Audio: /(?:avaudio|audiounit|coreaudio|openal|\bfmod\b|\bwwise\b|\baudio\b|\bsound\b|\bmusic\b|\bmixer\b|\bpcm\b|\bwav\b|\bmp3\b|\bogg\b|\bsynth\b|\bplayback\b|\bmicrophone\b|\bbgm\b|\bsfx\b)/i,
  UI: /(?:uiview|uikit|swiftui|appkit|calayer|coregraphics|cgcontext|coreanimation|mtldevice|opengl|gldraw|viewcontroller|\bmetal\b|\bvulkan\b|\bcanvas\b|\bshader\b|\btexture\b|\bsprite\b|\bbutton\b|\bdialog\b|\bwindow\b|\blayout\b|\bgesture\b|\btoast\b|\balert\b)/i,
  Game: /(?:il2cpp|\bcoin\b|\bgem\b|\bruby\b|\bgold\b|\bscore\b|\bstage\b|\bplayer\b|\benemy\b|\bboss\b|\bweapon\b|\bdamage\b|\bhealth\b|\bstamina\b|\benergy\b|\bgacha\b|\binventory\b|\bquest\b|\bmission\b|\bbattle\b|\bcombat\b|\bskill\b|\bbuff\b|\bdebuff\b|\bcollider\b|\brigidbody\b|\bunity\b|\bunreal\b|\bcocos\b|\bgame\b)/i,
});

const HEX_VA_RE = /^0[xX][0-9a-fA-F]+$/;
const DEC_VA_RE = /^[0-9]+$/;

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null;
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (!HEX_VA_RE.test(s) && !DEC_VA_RE.test(s)) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function compareBigInt(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function compareLex(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function normalizePositiveInt(value, fallback, min = 1) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= min) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeNonNegativeInt(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

/**
 * Normalize an external function-keyed map (`Map<bigint, T>`, `Map<string, T>`,
 * or plain `Record<string, T>`) into a `Map<bigint, T>`.
 */
function normalizeFunctionMap(input) {
  const out = new Map();
  if (!input || typeof input !== 'object') return out;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      const va = toBigIntOrNull(k);
      if (va != null) out.set(va, v);
    }
    return out;
  }
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const va = toBigIntOrNull(k);
    if (va != null) out.set(va, input[k]);
  }
  return out;
}

// #9993: string/number metadata keys otherwise shadow the same bigint VA
// as a second function. Preserve callback-backed lazy inputs (virtual-tree.test).
function canonicalFunctionMap(input) {
  if (!(input instanceof Map)) return normalizeFunctionMap(input);
  if (typeof input._forEachUnified === 'function' || typeof input._forEachPrimary === 'function') return input;
  for (const key of input.keys()) {
    if (typeof key !== 'bigint' || key < 0n) return normalizeFunctionMap(input);
  }
  return input;
}

function extractTextList(raw) {
  if (!raw) return [];
  if (typeof raw === 'string') return raw ? [raw] : [];
  const out = [];
  if (Array.isArray(raw) || raw instanceof Set) {
    for (const item of raw) {
      if (typeof item === 'string') {
        if (item) out.push(item);
      } else if (item && typeof item === 'object') {
        const text = item.text ?? item.value ?? item.str ?? item.name ?? item.api ?? item.symbol;
        if (typeof text === 'string' && text) out.push(text);
      }
    }
  }
  return out;
}

function skipOperatorAngles(str, idx) {
  if (str.slice(idx, idx + 8) !== 'operator') return 0;
  if (idx > 0 && /[\w$]/.test(str[idx - 1])) return 0;
  let j = idx + 8;
  while (j < str.length && str[j] === ' ') j++;
  const rest = str.slice(j);
  const m = /^(?:->\*|->|<=>|<<=|>>=|<<|>>|<=|>=|<|>)/.exec(rest);
  return m ? (j + m[0].length - idx) : 0;
}

/**
 * Split a C++ qualified name by top-level `::` while tracking `<>` template
 * bracket depth and capping depth at `maxDepth`.
 */
export function splitCppSegments(name, maxDepth = DEFAULT_MAX_DEPTH) {
  if (typeof name !== 'string') return [];
  const trimmed = name.trim();
  if (!trimmed) return [];

  const limit = normalizePositiveInt(maxDepth, DEFAULT_MAX_DEPTH, 1);
  if (trimmed.indexOf('<') === -1) {
    if (trimmed.indexOf('::') === -1) return [trimmed];
    const rawParts = trimmed.split('::');
    const parts = [];
    for (let k = 0; k < rawParts.length; k++) {
      const seg = rawParts[k].trim();
      if (seg) parts.push(seg);
    }
    if (parts.length > limit) {
      const head = parts.slice(0, limit - 1);
      head.push(parts.slice(limit - 1).join('::'));
      return head;
    }
    return parts;
  }
  const hasOp = trimmed.indexOf('operator') >= 0;

  const segments = [];
  let depth = 0;
  let start = 0;
  let i = 0;

  while (i < trimmed.length) {
    if (hasOp && trimmed.charCodeAt(i) === 111 /* o */) {
      const opSkip = skipOperatorAngles(trimmed, i);
      if (opSkip > 0) {
        i += opSkip;
        continue;
      }
    }
    const ch = trimmed[i];
    if (ch === '<') {
      depth++;
      i++;
      continue;
    }
    if (ch === '>') {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && ch === ':' && i + 1 < trimmed.length && trimmed[i + 1] === ':') {
      const seg = trimmed.slice(start, i).trim();
      if (seg) segments.push(seg);
      i += 2;
      start = i;
      continue;
    }
    i++;
  }

  const tail = trimmed.slice(start).trim();
  if (tail) segments.push(tail);

  if (segments.length > limit) {
    const head = segments.slice(0, limit - 1);
    head.push(segments.slice(limit - 1).join('::'));
    return head;
  }
  return segments;
}

/**
 * Split a Swift qualified name by top-level `.` while tracking `<>` depth
 * and capping depth at `maxDepth`.
 */
export function splitSwiftSegments(name, maxDepth = DEFAULT_MAX_DEPTH) {
  if (typeof name !== 'string') return [];
  const trimmed = name.trim();
  if (!trimmed) return [];

  const limit = normalizePositiveInt(maxDepth, DEFAULT_MAX_DEPTH, 1);
  if (trimmed.indexOf('<') === -1) {
    if (trimmed.indexOf('.') === -1) return [trimmed];
    const rawParts = trimmed.split('.');
    const parts = [];
    for (let k = 0; k < rawParts.length; k++) {
      const seg = rawParts[k].trim();
      if (seg) parts.push(seg);
    }
    if (parts.length > limit) {
      const head = parts.slice(0, limit - 1);
      head.push(parts.slice(limit - 1).join('.'));
      return head;
    }
    return parts;
  }
  const segments = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      if (depth > 0) depth--;
    } else if (depth === 0 && ch === '.') {
      const seg = trimmed.slice(start, i).trim();
      if (seg) segments.push(seg);
      start = i + 1;
    }
  }
  const tail = trimmed.slice(start).trim();
  if (tail) segments.push(tail);

  if (segments.length > limit) {
    const head = segments.slice(0, limit - 1);
    head.push(segments.slice(limit - 1).join('.'));
    return head;
  }
  return segments;
}

function collectFunctionAddrs(functions, symbols, pending = null) {
  const addrSet = new Set();
  let explicitFnNames = null;

  const addEntry = (rawAddr, rawName = null) => {
    const va = typeof rawAddr === 'bigint'
      ? (rawAddr >= 0n ? rawAddr : null)
      : toBigIntOrNull(rawAddr);
    if (va == null) return;
    if (pending) pending.push(va); else addrSet.add(va);
    if (typeof rawName === 'string' && rawName.length > 0) {
      if (explicitFnNames === null) explicitFnNames = new Map();
      if (!explicitFnNames.has(va)) explicitFnNames.set(va, rawName);
    }
  };

  const ingestArrayLike = (list) => {
    if (!list || typeof list.length !== 'number') return;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (item == null) continue;
      if (typeof item === 'bigint') {
        if (item >= 0n) { if (pending) pending.push(item); else addrSet.add(item); }
      } else if (typeof item === 'number' || typeof item === 'string') {
        addEntry(item, null);
      } else if (typeof item === 'object') {
        addEntry(item.start ?? item.va ?? item.addr ?? item.address, item.name ?? null);
      }
    }
  };

  if (functions) {
    if (functions instanceof Set) {
      for (const item of functions) {
        if (typeof item === 'object' && item !== null) {
          addEntry(item.start ?? item.va ?? item.addr ?? item.address, item.name ?? null);
        } else {
          addEntry(item, null);
        }
      }
    } else if (
      Array.isArray(functions)
      || functions instanceof BigUint64Array
      || functions instanceof BigInt64Array
    ) {
      ingestArrayLike(functions);
    } else if (typeof functions === 'object') {
      if (functions.funcs && typeof functions.funcs.length === 'number') {
        ingestArrayLike(functions.funcs);
      }
      if (Array.isArray(functions.functions)) {
        ingestArrayLike(functions.functions);
      } else if (typeof functions.functionList === 'function') {
        let functionListFailed = false;
        try {
          const list = functions.functionList(null, 500000);
          if (Array.isArray(list)) ingestArrayLike(list);
        } catch (error) {
          if (pending && error?.code === 'AUTO_WASM_REQUIRED') throw error;
          functionListFailed = true;
        }
        void functionListFailed;
      }
    }
  }

  if (symbols && typeof symbols === 'object') {
    if ((pending ? pending.length : addrSet.size) === 0 && symbols.funcs && typeof symbols.funcs.length === 'number') {
      ingestArrayLike(symbols.funcs);
    }
  }

  return { addrSet, explicitFnNames };
}

function commonNamespacePrefix(ownerNames, maxDepth) {
  if (!Array.isArray(ownerNames) || ownerNames.length === 0 || maxDepth < 1) return [];
  const first = splitCppSegments(ownerNames[0], maxDepth);
  if (first.length <= 1) return [];
  let prefixLen = first.length - 1;
  for (let i = 1; i < ownerNames.length && prefixLen > 0; i++) {
    const segs = splitCppSegments(ownerNames[i], maxDepth);
    let j = 0;
    const maxJ = Math.min(prefixLen, segs.length - 1);
    while (j < maxJ && segs[j] === first[j]) j++;
    prefixLen = j;
  }
  return first.slice(0, prefixLen);
}

function buildCallersMap(callgraph, native = false) {
  const callersByCallee = new Map();
  if (!callgraph || typeof callgraph !== 'object') return callersByCallee;

  const addEdge = (caller, callee) => {
    if (caller == null || callee == null) return;
    if (native) {
      if (!callersByCallee.has(callee)) callersByCallee.set(callee, []);
      callersByCallee.get(callee).push(caller);
      return;
    }
    if (caller === callee) return;
    let set = callersByCallee.get(callee);
    if (!set) {
      set = new Set();
      callersByCallee.set(callee, set);
    }
    set.add(caller);
  };

  if (callgraph instanceof Map) {
    for (const [rawCaller, rawCallees] of callgraph.entries()) {
      const caller = toBigIntOrNull(rawCaller);
      if (caller == null || !rawCallees) continue;
      if (typeof rawCallees[Symbol.iterator] === 'function') {
        for (const rawCallee of rawCallees) {
          addEdge(caller, toBigIntOrNull(rawCallee));
        }
      }
    }
    return callersByCallee;
  }

  const nodes = callgraph.nodes;
  const edgeSrc = callgraph.edgeSrc;
  const edgeDst = callgraph.edgeDst;
  if (
    nodes && typeof nodes.length === 'number'
    && edgeSrc && typeof edgeSrc.length === 'number'
    && edgeDst && typeof edgeDst.length === 'number'
  ) {
    const nodeCount = nodes.length;
    const edgeCount = Math.min(edgeSrc.length, edgeDst.length);
    for (let i = 0; i < edgeCount; i++) {
      const u = edgeSrc[i];
      const v = edgeDst[i];
      if (u === v || u < 0 || v < 0 || u >= nodeCount || v >= nodeCount) continue;
      addEdge(toBigIntOrNull(nodes[u]), toBigIntOrNull(nodes[v]));
    }
  }

  return callersByCallee;
}

function normalizeTextForRole(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ');
}

const SOURCE_FILE_PATH_EXT_RE = /\.(?:c|cc|cpp|cxx|m|mm|swift|rs|go|java|kt)$/i;
const SOURCE_PATH_URL_PREFIX_RE = /^(?:https?|ftps?|file|mailto|data|about|javascript):/i;
const SOURCE_PATH_SYSTEM_PREFIX_RE = /^(?:\/usr\/|\/System\/|\/Library\/|\/Developer\/|\/Applications\/|\/var\/|\/private\/|\/tmp\/|\/dev\/|\/proc\/|\/sys\/|c:\\windows\\)/i;
const SOURCE_PATH_SAFE_SEG_RE = /^[A-Za-z0-9_.+-]{2,64}$/;
const SOURCE_PATH_FORBIDDEN_SEGS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);
const SOURCE_PATH_GENERIC_DIRS = new Set([
  'src', 'source', 'sources', 'include', 'inc', 'client', 'server',
  'ios', 'android', 'macos', 'darwin', 'linux', 'win32', 'windows',
  'common', 'core', 'shared', 'base', 'impl', 'internal', 'detail', 'details',
  'util', 'utils', 'helper', 'helpers', 'lib', 'libs', 'libraries', 'library',
  'vendor', 'vendors', 'third_party', 'thirdparty', 'external', 'deps',
  'users', 'home', 'desktop', 'documents', 'workspace', 'workspaces',
  'repos', 'repo', 'projects', 'project', 'build', 'classes', 'service', 'services',
  'ver1', 'ver2', 'ver3', 'ver4', 'ver5', 'ios_next', 'main',
]);

function extractDeterministicSourceModule(text) {
  if (typeof text !== 'string' || text.length < 5 || text.length > 512) return null;
  if (/[\s\r\n\t?*<>|"']/.test(text)) return null;
  if (SOURCE_PATH_URL_PREFIX_RE.test(text) || SOURCE_PATH_SYSTEM_PREFIX_RE.test(text)) return null;
  if (!text.includes('/') && !text.includes('\\')) return null;
  if (!SOURCE_FILE_PATH_EXT_RE.test(text)) return null;

  const rawParts = text.split(/[\/\\]+/).filter(Boolean);
  if (rawParts.length < 2) return null;

  // Walk from immediate parent directory upward to pick the first non-generic module directory.
  // Stop before user home directory segment right after "Users"/"home" when path starts with /Users/<user>/...
  let userHomeSegIdx = -1;
  if (rawParts.length >= 3 && /^(?:users|home)$/i.test(rawParts[0])) {
    userHomeSegIdx = 1;
  }

  for (let i = rawParts.length - 2; i >= 0; i--) {
    if (i === userHomeSegIdx) break;
    const seg = rawParts[i];
    if (!seg || seg === '.' || seg === '..') continue;
    if (SOURCE_PATH_FORBIDDEN_SEGS.has(seg)) return null;
    if (/^[A-Za-z]:$/.test(seg)) continue;
    if (SOURCE_PATH_GENERIC_DIRS.has(seg.toLowerCase())) continue;
    if (!SOURCE_PATH_SAFE_SEG_RE.test(seg)) return null;
    return seg;
  }
  return null;
}

function classifyDeterministicSourceModule(stringsList) {
  if (!Array.isArray(stringsList) || stringsList.length === 0) return null;
  let matched = null;
  for (let i = 0; i < stringsList.length; i++) {
    const mod = extractDeterministicSourceModule(stringsList[i]);
    if (!mod) continue;
    if (matched === null) {
      matched = mod;
    } else if (matched !== mod) {
      // Conflicting source paths in the same function: fail closed (zero false positives).
      return null;
    }
  }
  return matched;
}

function classifyRole(stringsList, apisList) {
  if (stringsList.length === 0 && apisList.length === 0) return null;
  const counts = new Map();

  const scoreText = (text) => {
    if (typeof text !== 'string' || !text) return;
    const normalized = normalizeTextForRole(text);
    for (let i = 0; i < ROLE_ORDER.length; i++) {
      const role = ROLE_ORDER[i];
      if (ROLE_PATTERNS[role].test(normalized)) {
        counts.set(role, (counts.get(role) || 0) + 1);
      }
    }
  };

  for (let i = 0; i < apisList.length; i++) scoreText(apisList[i]);
  for (let i = 0; i < stringsList.length; i++) scoreText(stringsList[i]);

  if (counts.size === 0) return null;

  let bestRole = null;
  let bestScore = 0;
  for (let i = 0; i < ROLE_ORDER.length; i++) {
    const role = ROLE_ORDER[i];
    const score = counts.get(role) || 0;
    if (score > bestScore) {
      bestScore = score;
      bestRole = role;
    }
  }
  return bestRole;
}

// Top-level factory functions to prevent V8 shared closure Context from retaining build temporaries.

function createRttiFolderResolver(cppFolderNodeCache) {
  return function resolveRttiFolderId(link) {
    if (link && typeof link.primaryOwner === 'string' && link.primaryOwner) {
      const node = cppFolderNodeCache.get(link.primaryOwner);
      if (node) return node.id;
    }
    return undefined;
  };
}

function createUnifiedFolderResolver(cppFolderNodeCache, objcFolderNodeCache, swiftFolderNodeCache) {
  return function resolveUnifiedFolderId(ref) {
    if (!ref || typeof ref !== 'object') return undefined;
    const cn = ref.className;
    if (typeof cn !== 'string' || !cn) return undefined;
    const lang = ref.language;
    let node;
    if (lang === 'cpp' || lang === undefined || lang === null || lang === '') {
      node = cppFolderNodeCache.get(cn);
    } else if (lang === 'objc') {
      node = objcFolderNodeCache.get(cn);
    } else if (lang === 'swift') {
      node = swiftFolderNodeCache.get(cn);
    } else {
      const lower = typeof lang === 'string' ? lang.toLowerCase() : '';
      if (lower === 'objc') node = objcFolderNodeCache.get(cn);
      else if (lower === 'swift') node = swiftFolderNodeCache.get(cn);
      else node = cppFolderNodeCache.get(cn);
    }
    return node ? node.id : undefined;
  };
}

function isSyntheticSharedBucket(node) {
  if (!node) return false;
  return node.kind === 'namespace'
    && (node.label === 'Shared' || node.id === 'Shared' || node.id.endsWith('/Shared'));
}

function isTier1FolderNode(node) {
  if (!node) return false;
  if (
    node.id === ROOT_ID
    || node.kind === 'root'
    || node.kind === 'unclassified'
    || node.kind === 'helpers'
    || node.kind === 'role'
  ) {
    return false;
  }
  return node.source === 'cxx-rtti' || node.source === 'objc' || node.source === 'swift';
}

function isValidSharedNamespaceNode(node) {
  if (!node) return false;
  if (
    node.id === ROOT_ID
    || node.kind === 'root'
    || node.kind === 'unclassified'
    || node.kind === 'role'
    || node.kind === 'helpers'
  ) {
    return false;
  }
  if (VA_LOCALITY_GENERIC_BUCKETS.has(node.id)) return false;
  if (isSyntheticSharedBucket(node)) return false;
  return true;
}

function resolveVaLocalityTarget(nodes, folderIdL, folderIdR) {
  const nodeL = nodes.get(folderIdL);
  const nodeR = nodes.get(folderIdR);
  if (!isTier1FolderNode(nodeL) || !isTier1FolderNode(nodeR)) return null;

  // Case A: Exact folder match (same non-root Tier-1 folder)
  if (folderIdL === folderIdR) {
    if (VA_LOCALITY_GENERIC_BUCKETS.has(folderIdL)) return null;
    if (isSyntheticSharedBucket(nodeL)) {
      let parent = nodeL.parentId ? nodes.get(nodeL.parentId) : null;
      while (parent && parent.id !== ROOT_ID) {
        if (isValidSharedNamespaceNode(parent)) {
          return { folderId: parent.id, reason: 'va-locality-ns' };
        }
        parent = parent.parentId ? nodes.get(parent.parentId) : null;
      }
      return null;
    }
    return {
      folderId: folderIdL,
      reason: nodeL.kind === 'class' ? 'va-locality-class' : 'va-locality-ns',
    };
  }

  // Case B: Shared Namespace/Parent Sandwich (deepest shared non-root ancestor, excluding generic/Shared buckets)
  const ancestorsL = new Set();
  let cur = nodeL;
  while (cur && cur.id !== ROOT_ID) {
    ancestorsL.add(cur.id);
    cur = cur.parentId ? nodes.get(cur.parentId) : null;
  }

  cur = nodeR;
  while (cur && cur.id !== ROOT_ID) {
    if (ancestorsL.has(cur.id)) {
      if (isValidSharedNamespaceNode(cur)) {
        return { folderId: cur.id, reason: 'va-locality-ns' };
      }
      if (!isSyntheticSharedBucket(cur)) return null;
    }
    cur = cur.parentId ? nodes.get(cur.parentId) : null;
  }

  return null;
}

function createGetFunctionSource(nodes, functionToFolderId, vaLocalityByAddr) {
  return function getFunctionSource(va) {
    const addr = typeof va === 'bigint' ? (va >= 0n ? va : null) : toBigIntOrNull(va);
    if (addr == null) return null;
    const vaLoc = vaLocalityByAddr.get(addr);
    if (vaLoc !== undefined) return vaLoc;
    const folderId = functionToFolderId.get(addr);
    if (!folderId) return null;
    const node = nodes.get(folderId);
    return node ? node.source : null;
  };
}

function createGetChildren(nodes) {
  return function getChildren(folderId, childOpts = {}) {
    const targetId = typeof folderId === 'string' && folderId ? folderId : ROOT_ID;
    const node = nodes.get(targetId);
    if (!node) {
      return {
        folders: [],
        functions: [],
        totalFolders: 0,
        totalFunctions: 0,
        hasMore: false,
      };
    }
    /** @type {any} */ const co = childOpts && typeof childOpts === 'object' ? childOpts : {};
    const offset = normalizeNonNegativeInt(co.offset, 0);
    const limit = normalizeNonNegativeInt(co.limit, 100);

    const totalChildFolders = node.childFolderIds.length;
    const totalDirectFunctions = node.functionAddrs.length;

    const folders = [];
    const folderEnd = Math.min(totalChildFolders, offset + limit);
    for (let i = offset; i < folderEnd; i++) {
      const child = nodes.get(node.childFolderIds[i]);
      if (child) folders.push(child);
    }

    const functionsSlice = node.functionAddrs.slice(offset, offset + limit);
    const hasMore = (offset + folders.length < totalChildFolders)
      || (offset + functionsSlice.length < totalDirectFunctions);

    return {
      folders,
      functions: functionsSlice,
      totalFolders: totalChildFolders,
      totalFunctions: totalDirectFunctions,
      hasMore,
    };
  };
}

function createSearch(nodes, functionToFolderId, symbols, explicitFnNames, methodsByFn) {
  let normalizedSymbolsMap = null;
  const hasSymbolsMap = symbols instanceof Map;
  const hasNameAt = !hasSymbolsMap && symbols && typeof symbols.nameAt === 'function';

  const lookupFnName = (fnVa) => {
    if (hasSymbolsMap) {
      if (normalizedSymbolsMap === null) {
        normalizedSymbolsMap = normalizeFunctionMap(symbols);
      }
      const v = normalizedSymbolsMap.get(fnVa);
      if (typeof v === 'string' && v) return v;
    }
    if (explicitFnNames !== null) {
      const v = explicitFnNames.get(fnVa);
      if (typeof v === 'string' && v) return v;
    }
    if (hasNameAt) {
      let nameAtFailed = false;
      try {
        const name = symbols.nameAt(fnVa);
        if (typeof name === 'string' && name) return name;
      } catch {
        nameAtFailed = true;
      }
      void nameAtFailed;
    }
    if (methodsByFn !== null) {
      const ref = methodsByFn.get(fnVa);
      if (ref && typeof ref.methodName === 'string' && ref.methodName) {
        return ref.className ? `${ref.className}::${ref.methodName}` : ref.methodName;
      }
    }
    return null;
  };

  return function search(query, searchOpts = {}) {
    if (typeof query !== 'string') return { matches: [] };
    const needle = query.trim().toLowerCase();
    if (!needle) return { matches: [] };
    /** @type {any} */ const so = searchOpts && typeof searchOpts === 'object' ? searchOpts : {};
    const limit = normalizeNonNegativeInt(so.limit, 50);
    if (limit === 0) return { matches: [] };

    const matches = [];
    const needleNoPrefix = needle.startsWith('0x') ? needle.slice(2) : needle;

    // Prefer an exact class or a word ending at a case boundary
    // (Director in CCDirectorCaller) over prefixes such as Directory.
    const folders = [[], [], []];
    for (const node of nodes.values()) {
      if (node.id === ROOT_ID) continue;
      if (
        node.label.toLowerCase().includes(needle)
        || node.fullPath.toLowerCase().includes(needle)
      ) {
        const label = node.label.toLowerCase();
        const at = label.indexOf(needle);
        const after = node.label[at + needle.length];
        const rank = label === needle ? 0 : at >= 0 && (!after || !/[a-z]/.test(after)) ? 1 : 2;
        if (folders[rank].length >= limit) continue;
        folders[rank].push({
          kind: 'folder',
          nodeId: node.id,
          label: node.label,
          fullPath: node.fullPath,
          confidence: node.confidence,
        });
      }
    }

    for (const group of folders) {
      for (const item of group) {
        if (matches.length >= limit) break;
        matches.push(item);
      }
    }

    // 2. Search functions by hex address or lazily resolved symbol/method name.
    if (matches.length < limit) {
      for (const [fnVa, folderId] of functionToFolderId.entries()) {
        if (matches.length >= limit) break;
        const hex = `0x${fnVa.toString(16)}`;
        const symName = lookupFnName(fnVa);
        const hitHex = hex.includes(needle) || (needleNoPrefix.length >= 2 && hex.slice(2).includes(needleNoPrefix));
        const hitName = symName ? symName.toLowerCase().includes(needle) : false;
        if (!hitHex && !hitName) continue;
        const folderNode = nodes.get(folderId);
        matches.push({
          kind: 'function',
          nodeId: folderId,
          label: symName || hex,
          fullPath: folderNode ? `${folderNode.fullPath}/${symName || hex}` : (symName || hex),
          addr: fnVa,
          confidence: folderNode ? folderNode.confidence : 'low',
        });
      }
    }

    return { matches };
  };
}

/**
 * Build a unified UI-independent virtual folder tree over binary functions.
 *
 * @param {any} [opts]
 * @returns {{
 *   rootId: string,
 *   nodes: Map<string, object>,
 *   functionToFolderId: Map<bigint, string>,
 *   vaLocalityByAddr: Map<bigint, 'va-locality-class' | 'va-locality-ns'>,
 *   completeness: 'complete' | 'partial',
 *   truncated: boolean,
 *   stats: {
 *     totalFolders: number,
 *     totalFunctions: number,
 *     tier1Count: number,
 *     tier2Count: number,
 *     tier3Count: number,
 *     tier4Count: number,
 *     vaLocalityCount: number,
 *     vaLocalityClassCount: number,
 *     vaLocalityNamespaceCount: number,
 *     elapsedMs: number,
 *   },
 *   getChildren: (folderId: string, opts?: { offset?: number, limit?: number }) => object,
 *   getFunctionSource: (va: bigint | number | string) => string | null,
 *   search: (query: string, opts?: { limit?: number }) => object,
 * }}
 */
class FolderNode {
  constructor(id, parentId, kind, label, fullPath, source, confidence) {
    this.id = id;
    this.parentId = parentId;
    this.kind = kind;
    this.label = label;
    this.fullPath = fullPath;
    this.source = source;
    this.confidence = confidence;
    this.functionCount = 0;
    this.childFolderIds = [];
    this.functionAddrs = [];
  }
}

const MAX_SAFE_BIGINT = 9007199254740991n;

function isAllBigIntArray(arr) {
  for (let i = 0; i < arr.length; i++) {
    if (typeof arr[i] !== 'bigint') return false;
  }
  return true;
}

function ensureChildSegmentIdx(state, pIdx, seg, isLeaf, leafKind, source, confidence) {
  const childKey = (pIdx === 0 && seg === UNCLASSIFIED_ID && leafKind === 'unclassified')
    ? '__reserved:Unclassified'
    : seg;
  const { nodes, allNodes, allParents, childMaps, firstSeg, firstIdx } = state;
  const cMap = childMaps[pIdx];
  let cIdx = -1;
  if (cMap !== undefined) {
    const hit = cMap.get(childKey);
    if (hit !== undefined) cIdx = hit;
  } else if (firstIdx[pIdx] >= 0 && firstSeg[pIdx] === childKey) {
    cIdx = firstIdx[pIdx];
  }

  if (cIdx >= 0) {
    if (isLeaf && leafKind === 'class') {
      const existing = allNodes[cIdx];
      if (existing.kind === 'namespace') existing.kind = 'class';
    }
    return cIdx;
  }

  if (nodes.size >= state.maxNodes) {
    state.truncated = true;
    return -1;
  }
  const kind = isLeaf ? leafKind : (leafKind === 'role' ? 'role' : 'namespace');
  return appendFolder(state, pIdx, seg, kind, source, confidence, childKey);
}

// Project the selected child into the public Map and its string ID space.
function appendFolder(state, pIdx, seg, kind, source, confidence, childKey = seg, collisionId = null, reserved = 0) {
  const { nodes, allNodes, allParents, childMaps, firstSeg, firstIdx } = state;
  const cMap = childMaps[pIdx];
  const parentNode = allNodes[pIdx];
  const basePath = parentNode.fullPath ? `${parentNode.fullPath}/${seg}` : seg;
  let nextId = basePath;
  if (collisionId) {
    if (reserved || nodes.has(basePath)) nextId = collisionId(nodes, basePath);
  } else if (basePath === ROOT_ID || (basePath === UNCLASSIFIED_ID && kind !== 'unclassified') || nodes.has(basePath)) {
    let suffix = 1;
    while (nodes.has(`${basePath}#${suffix}`)) suffix++;
    nextId = `${basePath}#${suffix}`;
  }
  const nextNode = new FolderNode(nextId, parentNode.id, kind, seg, basePath, source, confidence);
  const cIdx = allNodes.length;
  allNodes.push(nextNode);
  allParents.push(parentNode);
  childMaps.push(undefined);
  firstSeg.push(null);
  firstIdx.push(-1);
  if (cMap !== undefined) {
    cMap.set(childKey, cIdx);
  } else if (firstIdx[pIdx] < 0) {
    firstSeg[pIdx] = childKey;
    firstIdx[pIdx] = cIdx;
  } else {
    const m = new Map();
    m.set(firstSeg[pIdx], firstIdx[pIdx]);
    m.set(childKey, cIdx);
    childMaps[pIdx] = m;
  }
  nodes.set(nextId, nextNode);
  parentNode.childFolderIds.push(nextId);
  return cIdx;
}

function ensureFolderPathNodeTop(state, segments, leafKind, source, confidence) {
  let pIdx = 0;
  const lastIdx = segments.length - 1;
  const { allNodes, childMaps, firstSeg, firstIdx } = state;
  const isNotUnclass = leafKind !== 'unclassified';
  for (let i = 0; i <= lastIdx; i++) {
    const seg = segments[i];
    if (!seg) continue;
    if (i < lastIdx && isNotUnclass) {
      const cMap = childMaps[pIdx];
      if (cMap !== undefined) {
        const hit = cMap.get(seg);
        if (hit !== undefined) {
          pIdx = hit;
          continue;
        }
      } else if (firstIdx[pIdx] >= 0 && firstSeg[pIdx] === seg) {
        pIdx = firstIdx[pIdx];
        continue;
      }
    }
    const nextIdx = ensureChildSegmentIdx(state, pIdx, seg, i === lastIdx, leafKind, source, confidence);
    if (nextIdx < 0) return pIdx === 0 ? null : allNodes[pIdx];
    pIdx = nextIdx;
  }
  return pIdx === 0 ? null : allNodes[pIdx];
}

function ensureFolderPathWithLeafTop(state, prefixSegs, leafSeg, leafKind, source, confidence) {
  let pIdx = 0;
  const pLen = prefixSegs.length;
  const { allNodes, childMaps, firstSeg, firstIdx } = state;
  for (let i = 0; i < pLen; i++) {
    const seg = prefixSegs[i];
    if (!seg) continue;
    const cMap = childMaps[pIdx];
    if (cMap !== undefined) {
      const hit = cMap.get(seg);
      if (hit !== undefined) {
        pIdx = hit;
        continue;
      }
    } else if (firstIdx[pIdx] >= 0 && firstSeg[pIdx] === seg) {
      pIdx = firstIdx[pIdx];
      continue;
    }
    const nextIdx = ensureChildSegmentIdx(state, pIdx, seg, false, leafKind, source, confidence);
    if (nextIdx < 0) return pIdx === 0 ? null : allNodes[pIdx];
    pIdx = nextIdx;
  }
  if (leafSeg) {
    const nextIdx = ensureChildSegmentIdx(state, pIdx, leafSeg, true, leafKind, source, confidence);
    if (nextIdx < 0) return pIdx === 0 ? null : allNodes[pIdx];
    pIdx = nextIdx;
  }
  return pIdx === 0 ? null : allNodes[pIdx];
}

function mergeUnclassifiedFromSortedF64(fnList, sortedAssigned, assignedLen, outAddrs) {
  const fnListLen = fnList.length;
  let p = 0;
  let prevSeen = -1;
  let prevUnclassNum = -1;
  let isStrictlyAsc = true;
  let fallbackIdx = -1;
  for (let i = 0; i < fnListLen; i++) {
    const fnVa = fnList[i];
    const numVa = Number(fnVa);
    if (numVa < 0) continue;
    if (numVa > 9007199254740991 || numVa < prevSeen) {
      fallbackIdx = i;
      break;
    }
    prevSeen = numVa;
    while (p < assignedLen && sortedAssigned[p] < numVa) p++;
    if (p < assignedLen && sortedAssigned[p] === numVa) continue;
    if (numVa <= prevUnclassNum) isStrictlyAsc = false;
    prevUnclassNum = numVa;
    outAddrs.push(fnVa);
  }
  return { isStrictlyAsc, fallbackIdx };
}

function finalizeTreeNodes(allNodes, allParents, preSortedUnclassNode) {
  for (let i = allNodes.length - 1; i >= 0; i--) {
    const node = allNodes[i];
    const arr = node.functionAddrs;
    const fnLen = arr.length;
    if (fnLen > 1 && node !== preSortedUnclassNode) {
      if (fnLen <= 16) {
        for (let j = 1; j < fnLen; j++) {
          const key = arr[j];
          if (arr[j - 1] > key) {
            let k = j - 1;
            do {
              arr[k + 1] = arr[k];
              k--;
            } while (k >= 0 && arr[k] > key);
            arr[k + 1] = key;
          }
        }
      } else {
        let fnSorted = true;
        for (let j = 1; j < fnLen; j++) {
          if (arr[j - 1] > arr[j]) {
            fnSorted = false;
            break;
          }
        }
        if (!fnSorted) arr.sort(compareBigInt);
      }
    }

    const kids = node.childFolderIds;
    const kidLen = kids.length;
    if (kidLen === 2) {
      if (kids[0] > kids[1]) {
        const tmp = kids[0];
        kids[0] = kids[1];
        kids[1] = tmp;
      }
    } else if (kidLen > 2) {
      let kidsSorted = true;
      for (let j = 1; j < kidLen; j++) {
        if (kids[j - 1] > kids[j]) {
          kidsSorted = false;
          break;
        }
      }
      if (!kidsSorted) kids.sort();
    }

    const total = node.functionCount + fnLen;
    node.functionCount = total;
    if (i > 0) {
      allParents[i].functionCount += total;
    }
  }
}

export function buildVirtualFolderTree(opts = {}) {
  const steps = buildVirtualFolderTreeSteps(opts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function* buildVirtualFolderTreeSteps(opts = {}) {
  const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

  /** @type {{maxNodes?: number, maxDepth?: number, stringsByFunc?: unknown, apisByFunc?: unknown,
   *   functions?: unknown, symbols?: unknown,
   *   callgraph?: {nodes?: ArrayLike<bigint>, edgeSrc?: ArrayLike<number>, edgeDst?: ArrayLike<number>}}} */
  const o = opts && typeof opts === 'object' ? opts : {};
  const auto = /** @type {any} */ (o).autoWasm ? /** @type {any} */ (o).autoTree : null;
  if (/** @type {any} */ (o).autoWasm && !auto?.policy)
    throw Object.assign(new Error('自動解析に必要な WASM 処理がありません（virtual tree）'), { code: 'AUTO_WASM_REQUIRED' });
  const limits = auto?.policy(o);
  const maxNodes = limits?.maxNodes ?? normalizePositiveInt(o.maxNodes, DEFAULT_MAX_NODES, 1);
  const maxDepth = limits?.maxDepth ?? normalizePositiveInt(o.maxDepth, DEFAULT_MAX_DEPTH, 1);

  const nodes = new Map();
  const functionToFolderId = new LazyFolderMap();

  let inputPartial = false;

  const rootNode = new FolderNode(ROOT_ID, null, 'root', ROOT_ID, '', 'unclassified', 'low');
  const allNodes = [rootNode];
  const allParents = [null];
  const treeState = {
    nodes,
    allNodes,
    allParents,
    childMaps: [new Map()],
    firstSeg: [null],
    firstIdx: [-1],
    maxNodes,
    truncated: false,
  };
  nodes.set(ROOT_ID, rootNode);

  const ensureFolderPathNode = (segments, leafKind, source, confidence) =>
    ensureFolderPathNodeTop(treeState, segments, leafKind, source, confidence);

  const ensureFolderPathWithLeaf = (prefixSegs, leafSeg, leafKind, source, confidence) =>
    ensureFolderPathWithLeafTop(treeState, prefixSegs, leafSeg, leafKind, source, confidence);

  const ensureFolderPath = (segments, leafKind, source, confidence) => {
    const node = ensureFolderPathNodeTop(treeState, segments, leafKind, source, confidence);
    return node ? node.id : null;
  };

  const assignFunction = (fnVa, folderId) => {
    if (fnVa == null || !folderId || functionToFolderId.has(fnVa)) return false;
    const node = nodes.get(folderId);
    if (!node) return false;
    functionToFolderId.set(fnVa, folderId);
    node.functionAddrs.push(fnVa);
    return true;
  };

  const ccList = Array.isArray(/** @type {any} */ (o).cocitationClusters?.clusters) ? /** @type {any} */ (o).cocitationClusters.clusters : null;
  const assignCocitationClusters = (members = addrSet) => {
    if (!ccList || ccList.length === 0) return;
    // #9993: fast BigInt lists intentionally have no addrSet. Preserve
    // membership without materializing a second index for sorted lists.
    // Regression: virtual-tree.test, typed and unordered cocitation inputs.
    // Only the fast BigInt branch below omits the address set.
    const indexed = /** @type {bigint[] | BigUint64Array | BigInt64Array} */ (addrSet ? null : o.functions);
    if (!members) {
      for (let i = 1; i < indexed.length; i++) {
        if (indexed[i] < indexed[i - 1]) {
          members = new Set(indexed);
          break;
        }
      }
    }
    const assignNormalized = (rawVa, folderId) => {
      const va = toBigIntOrNull(rawVa);
      if (va == null || !(members?.has(va) || (!members && binarySearchBigInt(indexed, va))
          || metadataClusterMembership?.get(va) === true)) return;
      if (assignFunction(va, folderId)) tier3Count++;
    };
    for (let ci = 0; ci < ccList.length; ci++) {
      const cl = ccList[ci];
      if (!cl || cl.hubVa == null) continue;
      const hubVa = toBigIntOrNull(cl.hubVa);
      if (hubVa == null) continue;
      const fallbackLabel = `hub_0x${hubVa.toString(16)}`;
      const rawAnchor = Array.isArray(cl.anchors) && cl.anchors[0] ? String(cl.anchors[0]) : fallbackLabel;
      const cleaned = rawAnchor
        .replace(/^Function::(?:[^:]+::)*LF::/, '')
        .replace(/::\$_\d+.*$/, '')
        .replace(/::lambda.*$/, '');
      const segs = cleaned.split('::').filter(Boolean);
      const label = segs.length >= 2 ? `${segs[0]}::${segs[1]}` : (segs[0] || fallbackLabel);
      const folderId = ensureFolderPath(['Subsystems', label], 'namespace', 'callgraph', 'medium');
      if (!folderId) continue;
      assignNormalized(hubVa, folderId);
      if (Array.isArray(cl.subClusters)) {
        for (let si = 0; si < cl.subClusters.length; si++) {
          const sc = cl.subClusters[si];
          if (!sc || !Array.isArray(sc.memberVas)) continue;
          for (let mi = 0; mi < sc.memberVas.length; mi++) {
            assignNormalized(sc.memberVas[mi], folderId);
          }
        }
      }
      if (Array.isArray(cl.members)) {
        for (let mi = 0; mi < cl.members.length; mi++) {
          const mVa = cl.members[mi]?.va ?? cl.members[mi];
          if (mVa != null) assignNormalized(mVa, folderId);
        }
      }
    }
  };

  const stringsMap = normalizeFunctionMap(o.stringsByFunc);
  const apisMap = normalizeFunctionMap(o.apisByFunc);

  const isCsrCallgraph = Boolean(
    o.callgraph
    && typeof o.callgraph === 'object'
    && !(o.callgraph instanceof Map)
    && o.callgraph.nodes && typeof o.callgraph.nodes.length === 'number'
    && o.callgraph.edgeSrc && typeof o.callgraph.edgeSrc.length === 'number'
    && o.callgraph.edgeDst && typeof o.callgraph.edgeDst.length === 'number'
  );
  const csrEdgeCount = isCsrCallgraph
    ? Math.min(o.callgraph.edgeSrc.length, o.callgraph.edgeDst.length)
    : 0;
  const callersByCallee = isCsrCallgraph ? null : buildCallersMap(o.callgraph, !!auto);
  const hasCallgraphEdges = isCsrCallgraph ? csrEdgeCount > 0 : callersByCallee.size > 0;
  const needsTier23 = stringsMap.size > 0 || apisMap.size > 0 || hasCallgraphEdges;

  let fastBigIntFunctions = false;
  if (!auto && !needsTier23) {
    if (
      (o.functions instanceof BigUint64Array || o.functions instanceof BigInt64Array)
      && o.functions.length > 0
    ) {
      fastBigIntFunctions = true;
    } else if (Array.isArray(o.functions) && o.functions.length > 0) {
      fastBigIntFunctions = isAllBigIntArray(o.functions);
    }
  }

  const pending = auto ? [] : null;
  const { addrSet, explicitFnNames } = fastBigIntFunctions
    ? { addrSet: null, explicitFnNames: null }
    : collectFunctionAddrs(o.functions, o.symbols, pending);

  // Only remember addresses that a cocitation actually asks about. This
  // keeps the typed fast path from duplicating the whole metadata index.
  let metadataClusterMembership = null;
  if (fastBigIntFunctions && ccList?.length && (o.unifiedMetadata || o.cxxRtti || o.objcSwift)) {
    metadataClusterMembership = new Map();
    const ask = (raw) => {
      const va = toBigIntOrNull(raw);
      if (va != null) metadataClusterMembership.set(va, false);
    };
    for (const cluster of ccList) {
      if (!cluster || toBigIntOrNull(cluster.hubVa) == null) continue;
      ask(cluster.hubVa);
      if (Array.isArray(cluster.members)) {
        for (const m of cluster.members) ask(m?.va ?? m);
      }
      if (Array.isArray(cluster.subClusters)) {
        for (const sub of cluster.subClusters) {
          if (Array.isArray(sub?.memberVas)) for (const va of sub.memberVas) ask(va);
        }
      }
    }
  }
  const noteMetadataAddress = (va) => {
    if (pending) pending.push(va);
    else if (addrSet) addrSet.add(va);
    else if (metadataClusterMembership?.has(va)) metadataClusterMembership.set(va, true);
  };

  let tier1Count = 0;
  let tier2Count = 0;
  let tier3Count = 0;
  let tier4Count = 0;
  let vaLocalityCount = 0;
  let vaLocalityClassCount = 0;
  let vaLocalityNamespaceCount = 0;
  const vaLocalityByAddr = new Map();

  const runVaLocalityPass = (sortedAddrs) => {
    const len = sortedAddrs.length;
    if (tier1Count < 2 || len < 3) return;

    let prevT1Idx = -1;
    let prevT1FolderId = null;

    for (let i = 0; i < len; i++) {
      const va = sortedAddrs[i];
      const folderId = functionToFolderId.get(va);
      if (folderId === undefined) continue;
      const folderNode = nodes.get(folderId);
      if (!isTier1FolderNode(folderNode)) continue;

      if (prevT1Idx >= 0 && i > prevT1Idx + 1) {
        const gapCount = i - prevT1Idx - 1;
        const vaSpan = va - sortedAddrs[prevT1Idx];
        if (gapCount <= VA_LOCALITY_MAX_GAP_FUNCS && vaSpan <= VA_LOCALITY_MAX_SPAN_BYTES) {
          const target = resolveVaLocalityTarget(nodes, prevT1FolderId, folderId);
          if (target !== null) {
            const targetFolderId = target.folderId;
            const reason = target.reason;
            for (let k = prevT1Idx + 1; k < i; k++) {
              const candVa = sortedAddrs[k];
              if (functionToFolderId._hasAssigned(candVa)) continue;
              if (assignFunction(candVa, targetFolderId)) {
                vaLocalityByAddr.set(candVa, reason);
                tier3Count++;
                vaLocalityCount++;
                if (reason === 'va-locality-class') vaLocalityClassCount++;
                else vaLocalityNamespaceCount++;
              }
            }
          }
        }
      }

      prevT1Idx = i;
      prevT1FolderId = folderId;
    }
  };

  // Pre-index pre-split C++ class names from cxxRtti.classes (usable in both unifiedMetadata and cxxRtti paths).
  const cppPreSplitByClass = new Map();
  if (o.cxxRtti && typeof o.cxxRtti === 'object' && Array.isArray(o.cxxRtti.classes)) {
    const rttiClasses = o.cxxRtti.classes;
    for (let i = 0; i < rttiClasses.length; i++) {
      const cls = rttiClasses[i];
      if (!cls || typeof cls !== 'object') continue;
      const cn = cls.className;
      if (
        typeof cn === 'string' && cn
        && !cppPreSplitByClass.has(cn)
        && Array.isArray(cls.namespacePath)
        && typeof cls.shortClassName === 'string'
        && cls.shortClassName
      ) {
        cppPreSplitByClass.set(cn, cls);
      }
    }
  }

  const cppFolderNodeCache = new Map();
  const resolveCppClassFolderNode = (className) => {
    const cached = cppFolderNodeCache.get(className);
    if (cached !== undefined) return cached;
    const pre = cppPreSplitByClass.size > 0 ? cppPreSplitByClass.get(className) : undefined;
    let node;
    if (pre) {
      const ns = pre.namespacePath;
      if (ns.length + 1 <= maxDepth) {
        node = ensureFolderPathWithLeaf(ns, pre.shortClassName, 'class', 'cxx-rtti', 'high');
      } else {
        let segs = ns.length > 0 ? [...ns, pre.shortClassName] : [pre.shortClassName];
        segs = [...segs.slice(0, maxDepth - 1), segs.slice(maxDepth - 1).join('::')];
        node = ensureFolderPathNode(segs, 'class', 'cxx-rtti', 'high');
      }
    } else {
      const segs = splitCppSegments(className, maxDepth);
      node = segs.length > 0
        ? ensureFolderPathNode(segs, 'class', 'cxx-rtti', 'high')
        : null;
    }
    cppFolderNodeCache.set(className, node);
    return node;
  };

  const objcFolderNodeCache = new Map();
  let objcRootIdx = -1;
  const resolveObjcClassFolderNode = (className, clean = null) => {
    const cached = objcFolderNodeCache.get(className);
    if (cached !== undefined) return cached;
    const trimmed = clean ?? className.trim();
    let node = null;
    if (trimmed) {
      if (objcRootIdx < 0) {
        objcRootIdx = ensureChildSegmentIdx(treeState, 0, 'ObjC', false, 'class', 'objc', 'high');
      }
      if (objcRootIdx >= 0) {
        const childIdx = ensureChildSegmentIdx(treeState, objcRootIdx, trimmed, true, 'class', 'objc', 'high');
        node = childIdx >= 0 ? allNodes[childIdx] : allNodes[objcRootIdx];
      }
    }
    objcFolderNodeCache.set(className, node);
    return node;
  };

  const swiftFolderNodeCache = new Map();
  const resolveSwiftClassFolderNode = (className) => {
    const cached = swiftFolderNodeCache.get(className);
    if (cached !== undefined) return cached;
    const segs = splitSwiftSegments(className, maxDepth);
    const node = segs.length > 0
      ? ensureFolderPathNode(segs, 'class', 'swift', 'high')
      : null;
    swiftFolderNodeCache.set(className, node);
    return node;
  };

  const placeCppClass = (fnVa, className, isShared = false, sharedOwners = null) => {
    if (fnVa == null) return;
    noteMetadataAddress(fnVa);
    if (functionToFolderId.has(fnVa)) return;

    if (typeof className === 'string' && className.trim()) {
      const node = resolveCppClassFolderNode(className);
      if (node) {
        functionToFolderId.set(fnVa, node.id);
        node.functionAddrs.push(fnVa);
        tier1Count++;
        return;
      }
    }

    if (isShared && Array.isArray(sharedOwners) && sharedOwners.length > 0) {
      const prefix = commonNamespacePrefix(sharedOwners, maxDepth - 1);
      const segs = prefix.length > 0 ? [...prefix, 'Shared'] : ['Shared'];
      const folderId = ensureFolderPath(segs, 'namespace', 'cxx-rtti', 'medium');
      if (assignFunction(fnVa, folderId)) tier1Count++;
    }
  };

  const placeObjcClass = (fnVa, className) => {
    if (fnVa == null || typeof className !== 'string' || !className.trim()) return;
    noteMetadataAddress(fnVa);
    if (functionToFolderId.has(fnVa)) return;
    const node = resolveObjcClassFolderNode(className);
    if (node) {
      functionToFolderId.set(fnVa, node.id);
      node.functionAddrs.push(fnVa);
      tier1Count++;
    }
  };

  const placeSwiftClass = (fnVa, className) => {
    if (fnVa == null || typeof className !== 'string' || !className.trim()) return;
    noteMetadataAddress(fnVa);
    if (functionToFolderId.has(fnVa)) return;
    const node = resolveSwiftClassFolderNode(className);
    if (node) {
      functionToFolderId.set(fnVa, node.id);
      node.functionAddrs.push(fnVa);
      tier1Count++;
    }
  };

  const hierarchy = { state: treeState, maxDepth, preSplit: cppPreSplitByClass,
    append: appendFolder, folders: functionToFolderId };
  const publishClass = (va, id) => {
    noteMetadataAddress(va);
    if (id) assignFunction(va, id);
  };

  // --- Tier 1: Metadata-backed placement ---
  // Precedence: unifiedMetadata is canonical; cxxRtti / objcSwift are fallbacks only when unifiedMetadata is absent.
  let searchMethodsByFn = null;
  let lazySourceAllAssigned = false;
  let lazySourceSuperCount = 0;
  let assignedBuf = null;
  let assignedBufLen = 0;
  const hasUnified = Boolean(o.unifiedMetadata && typeof o.unifiedMetadata === 'object');
  if (hasUnified) {
    const um = o.unifiedMetadata;
    if (um.completeness === 'partial' || um.truncated === true) inputPartial = true;

    const methodsByFn = canonicalFunctionMap(um.methodsByFn);
    if (methodsByFn.size > 0) searchMethodsByFn = methodsByFn;

    let lazyUnifiedCount = 0;
    let unifiedSuperCount = 0;
    const useLazyUnified = methodsByFn.size > 0 && functionToFolderId.size === 0;
    if (fastBigIntFunctions && useLazyUnified) {
      assignedBuf = new Float64Array(methodsByFn.size);
    }
    const recordAssignedVa = (fnVa) => {
      if (assignedBuf !== null) {
        if (assignedBufLen < assignedBuf.length && fnVa >= 0n && fnVa <= MAX_SAFE_BIGINT) {
          assignedBuf[assignedBufLen++] = Number(fnVa);
        } else {
          assignedBuf = null;
        }
      }
    };
    const processUnifiedEntry = (fnVa, rawLang, cn, isShared, sharedOwners) => {
      noteMetadataAddress(fnVa);
      if (rawLang === 'cpp' || rawLang === undefined || rawLang === null || rawLang === '') {
        let node = cn ? cppFolderNodeCache.get(cn) : undefined;
        if (node === undefined && typeof cn === 'string' && cn.length > 0 && cn.trim()) {
          node = resolveCppClassFolderNode(cn);
        }
        if (node) {
          if (useLazyUnified) lazyUnifiedCount++;
          else functionToFolderId.set(fnVa, node.id);
          node.functionAddrs.push(fnVa);
          tier1Count++;
          recordAssignedVa(fnVa);
          return;
        }
        if (isShared) {
          const owners = sharedOwners !== undefined ? sharedOwners : methodsByFn.get(fnVa)?.sharedOwners;
          if (Array.isArray(owners) && owners.length > 0) {
            const prefix = commonNamespacePrefix(owners, maxDepth - 1);
            const segs = prefix.length > 0 ? [...prefix, 'Shared'] : ['Shared'];
            const folderId = ensureFolderPath(segs, 'namespace', 'cxx-rtti', 'medium');
            if (assignFunction(fnVa, folderId)) {
              tier1Count++;
              unifiedSuperCount++;
              recordAssignedVa(fnVa);
            }
          }
        }
        return;
      }
      if (rawLang === 'objc') {
        let node = cn ? objcFolderNodeCache.get(cn) : undefined;
        if (node === undefined && typeof cn === 'string' && cn.length > 0 && cn.trim()) {
          node = resolveObjcClassFolderNode(cn);
        }
        if (node) {
          if (useLazyUnified) lazyUnifiedCount++;
          else functionToFolderId.set(fnVa, node.id);
          node.functionAddrs.push(fnVa);
          tier1Count++;
          recordAssignedVa(fnVa);
        }
        return;
      }
      if (rawLang === 'swift') {
        let node = cn ? swiftFolderNodeCache.get(cn) : undefined;
        if (node === undefined && typeof cn === 'string' && cn.length > 0 && cn.trim()) {
          node = resolveSwiftClassFolderNode(cn);
        }
        if (node) {
          if (useLazyUnified) lazyUnifiedCount++;
          else functionToFolderId.set(fnVa, node.id);
          node.functionAddrs.push(fnVa);
          tier1Count++;
          recordAssignedVa(fnVa);
        }
        return;
      }
      const lang = typeof rawLang === 'string' ? rawLang.toLowerCase() : '';
      if (lang === 'objc') {
        if (typeof cn === 'string' && cn.length > 0 && cn.trim()) {
          const node = resolveObjcClassFolderNode(cn);
          if (node) {
            if (useLazyUnified) lazyUnifiedCount++;
            else functionToFolderId.set(fnVa, node.id);
            node.functionAddrs.push(fnVa);
            tier1Count++;
            recordAssignedVa(fnVa);
          }
        }
      } else if (lang === 'swift') {
        if (typeof cn === 'string' && cn.length > 0 && cn.trim()) {
          const node = resolveSwiftClassFolderNode(cn);
          if (node) {
            if (useLazyUnified) lazyUnifiedCount++;
            else functionToFolderId.set(fnVa, node.id);
            node.functionAddrs.push(fnVa);
            tier1Count++;
            recordAssignedVa(fnVa);
          }
        }
      } else {
        if (typeof cn === 'string' && cn.length > 0 && cn.trim()) {
          const node = resolveCppClassFolderNode(cn);
          if (node) {
            if (useLazyUnified) lazyUnifiedCount++;
            else functionToFolderId.set(fnVa, node.id);
            node.functionAddrs.push(fnVa);
            tier1Count++;
            recordAssignedVa(fnVa);
            return;
          }
        }
        if (isShared) {
          const owners = sharedOwners !== undefined ? sharedOwners : methodsByFn.get(fnVa)?.sharedOwners;
          if (Array.isArray(owners) && owners.length > 0) {
            const prefix = commonNamespacePrefix(owners, maxDepth - 1);
            const segs = prefix.length > 0 ? [...prefix, 'Shared'] : ['Shared'];
            const folderId = ensureFolderPath(segs, 'namespace', 'cxx-rtti', 'medium');
            if (assignFunction(fnVa, folderId)) {
              tier1Count++;
              unifiedSuperCount++;
              recordAssignedVa(fnVa);
            }
          }
        }
      }
    };

    let autoResolver;
    yield;
    if (auto) {
      autoResolver = auto.bindFolders(methodsByFn, hierarchy,
        (fnVa, id, shared) => {
          noteMetadataAddress(fnVa);
          if (!id) return;
          if (shared) { assignFunction(fnVa, id); return; }
          if (useLazyUnified) lazyUnifiedCount++;
          else functionToFolderId.set(fnVa, id);
          nodes.get(id).functionAddrs.push(fnVa);
        });
    } else if (typeof methodsByFn._forEachUnified === 'function') {
      let lastCppCn = '';
      let lastCppNode = null;
      let lastObjcCn = '';
      let lastObjcNode = null;
      const buf = assignedBuf;
      const bufCap = buf !== null ? buf.length : 0;
      methodsByFn._forEachUnified((fnVa, lang, cn, _methodName, isShared) => {
        noteMetadataAddress(fnVa);
        if (lang === 'cpp') {
          let node;
          if (cn && cn === lastCppCn) {
            node = lastCppNode;
          } else {
            node = cn ? cppFolderNodeCache.get(cn) : undefined;
            if (node === undefined && typeof cn === 'string' && cn.length > 0 && cn.trim()) {
              node = resolveCppClassFolderNode(cn);
            }
            if (node) {
              lastCppCn = cn;
              lastCppNode = node;
            }
          }
          if (node) {
            if (useLazyUnified) lazyUnifiedCount++;
            else functionToFolderId.set(fnVa, node.id);
            node.functionAddrs.push(fnVa);
            tier1Count++;
            if (assignedBuf !== null) {
              const numVa = Number(fnVa);
              if (assignedBufLen < bufCap && numVa >= 0 && numVa <= 9007199254740991) assignedBuf[assignedBufLen++] = numVa;
              else assignedBuf = null;
            }
            return;
          }
          if (isShared) processUnifiedEntry(fnVa, lang, cn, true, undefined);
          return;
        }
        if (lang === 'objc') {
          let node;
          if (cn && cn === lastObjcCn) {
            node = lastObjcNode;
          } else {
            node = cn ? objcFolderNodeCache.get(cn) : undefined;
            if (node === undefined && typeof cn === 'string' && cn.length > 0 && cn.trim()) {
              node = resolveObjcClassFolderNode(cn);
            }
            if (node) {
              lastObjcCn = cn;
              lastObjcNode = node;
            }
          }
          if (node) {
            if (useLazyUnified) lazyUnifiedCount++;
            else functionToFolderId.set(fnVa, node.id);
            node.functionAddrs.push(fnVa);
            tier1Count++;
            if (assignedBuf !== null) {
              const numVa = Number(fnVa);
              if (assignedBufLen < bufCap && numVa >= 0 && numVa <= 9007199254740991) assignedBuf[assignedBufLen++] = numVa;
              else assignedBuf = null;
            }
          }
          return;
        }
        processUnifiedEntry(fnVa, lang, cn, Boolean(isShared), undefined);
      });
    } else {
      for (const [fnVa, ref] of methodsByFn.entries()) {
        if (!ref || typeof ref !== 'object') continue;
        processUnifiedEntry(fnVa, ref.language, ref.className, Boolean(ref.isShared), ref.sharedOwners);
      }
    }

    if (useLazyUnified && lazyUnifiedCount > 0) {
      functionToFolderId._attachLazySource(
        methodsByFn,
        autoResolver ?? createUnifiedFolderResolver(cppFolderNodeCache, objcFolderNodeCache, swiftFolderNodeCache),
        lazyUnifiedCount,
        lazyUnifiedCount === methodsByFn.size && !treeState.truncated,
      );
      if (lazyUnifiedCount + unifiedSuperCount === methodsByFn.size && !treeState.truncated) {
        lazySourceAllAssigned = true;
        lazySourceSuperCount = unifiedSuperCount;
      }
    }

    yield;
    if (auto) auto.bindClasses(um.classes, 0, methodsByFn.size, hierarchy, publishClass);
    else if (Array.isArray(um.classes)) {
      const skipClassMethods = methodsByFn.size >= 64;
      for (let i = 0; i < um.classes.length; i++) {
        const cls = um.classes[i];
        if (!cls || typeof cls !== 'object') continue;
        const lang = typeof cls.language === 'string' ? cls.language.toLowerCase() : '';
        if (skipClassMethods) {
          const isEmpty = typeof cls._methodCount === 'number'
            ? cls._methodCount === 0
            : (typeof cls.methodCount === 'number'
              ? cls.methodCount === 0
              : (!Array.isArray(cls.methods) || cls.methods.length === 0));
          if (isEmpty && typeof cls.className === 'string' && cls.className.trim()) {
            if (lang === 'objc') resolveObjcClassFolderNode(cls.className);
            else if (lang === 'swift') resolveSwiftClassFolderNode(cls.className);
            else resolveCppClassFolderNode(cls.className);
          }
          continue;
        }
        const methods = Array.isArray(cls.methods) ? cls.methods : [];
        if (methods.length === 0 && typeof cls.className === 'string' && cls.className.trim()) {
          if (lang === 'objc') resolveObjcClassFolderNode(cls.className);
          else if (lang === 'swift') resolveSwiftClassFolderNode(cls.className);
          else resolveCppClassFolderNode(cls.className);
          continue;
        }
        for (let j = 0; j < methods.length; j++) {
          const m = methods[j];
          const fnVa = toBigIntOrNull(m?.fnVa ?? m?.addr ?? m?.va);
          if (fnVa == null) continue;
          if (lang === 'objc') {
            placeObjcClass(fnVa, cls.className);
          } else if (lang === 'swift') {
            placeSwiftClass(fnVa, cls.className);
          } else {
            placeCppClass(fnVa, cls.className, Boolean(m.isShared), m.sharedOwners);
          }
        }
      }
    }
  } else {
    // Fallback: cxxRtti
    if (o.cxxRtti && typeof o.cxxRtti === 'object') {
      const rtti = o.cxxRtti;
      if (rtti.completeness === 'partial' || rtti.truncated === true) inputPartial = true;

      const byFn = canonicalFunctionMap(rtti.byFunction);

      if (functionToFolderId.size === 0 && byFn.size > 0) {
        let lazyRttiCount = 0;
        let rttiSuperCount = 0;
        if (fastBigIntFunctions) {
          assignedBuf = new Float64Array(byFn.size);
        }
        const useLazyMap = typeof byFn._forEachPrimary === 'function';
        const placeFast = (fnVa, className, isShared, sharedOwners) => {
          noteMetadataAddress(fnVa);
          let node = className ? cppFolderNodeCache.get(className) : undefined;
          if (node === undefined && typeof className === 'string' && className.length > 0 && className.trim()) {
            node = resolveCppClassFolderNode(className);
          }
          if (node) {
            lazyRttiCount++;
            node.functionAddrs.push(fnVa);
            tier1Count++;
            if (assignedBuf !== null) {
              const numVa = Number(fnVa); if (assignedBufLen < assignedBuf.length && numVa >= 0 && numVa <= 9007199254740991) assignedBuf[assignedBufLen++] = numVa;
              else assignedBuf = null;
            }
            return;
          }
          const prevTier1 = tier1Count;
          placeCppClass(fnVa, className, isShared, sharedOwners);
          if (tier1Count > prevTier1) {
            rttiSuperCount++;
            if (assignedBuf !== null) {
              const numVa = Number(fnVa); if (assignedBufLen < assignedBuf.length && numVa >= 0 && numVa <= 9007199254740991) assignedBuf[assignedBufLen++] = numVa;
              else assignedBuf = null;
            }
          }
        };
        let autoResolver;
        if (auto) {
          autoResolver = auto.bindFolders(byFn, hierarchy, (fnVa, id, shared) => {
            noteMetadataAddress(fnVa);
            if (!id) return;
            if (shared) { assignFunction(fnVa, id); return; }
            nodes.get(id).functionAddrs.push(fnVa);
            lazyRttiCount++;
          }, true);
        } else if (useLazyMap) {
          byFn._forEachPrimary(placeFast);
        } else {
          for (const [fnVa, link] of byFn.entries()) {
            if (!link || typeof link !== 'object') continue;
            placeFast(fnVa, link.primaryOwner, Boolean(link.isShared), link.sharedOwners);
          }
        }
        if (lazyRttiCount > 0) {
          functionToFolderId._attachLazySource(
            byFn,
            autoResolver ?? createRttiFolderResolver(cppFolderNodeCache),
            lazyRttiCount,
            lazyRttiCount === byFn.size && !treeState.truncated,
          );
          if (lazyRttiCount + rttiSuperCount === byFn.size && !treeState.truncated) {
            lazySourceAllAssigned = true;
            lazySourceSuperCount = rttiSuperCount;
          }
        }
      } else if (!auto) {
        for (const [fnVa, link] of byFn.entries()) {
          if (!link || typeof link !== 'object') continue;
          placeCppClass(fnVa, link.primaryOwner, Boolean(link.isShared), link.sharedOwners);
        }
      }

      yield;
      if (auto) auto.bindClasses(rtti.classes, 1, byFn.size, hierarchy, publishClass, 'cpp');
      else if (Array.isArray(rtti.classes)) {
        const hasByFn = byFn.size > 0;
        for (let i = 0; i < rtti.classes.length; i++) {
          const cls = rtti.classes[i];
          if (!cls || typeof cls !== 'object') continue;
          if (hasByFn) {
            const isEmpty = typeof cls._methodCount === 'number'
              ? cls._methodCount === 0
              : (typeof cls.methodCount === 'number'
                ? cls.methodCount === 0
                : (!Array.isArray(cls.methods) || cls.methods.length === 0));
            if (isEmpty && typeof cls.className === 'string' && cls.className.trim()) {
              resolveCppClassFolderNode(cls.className);
            }
            continue;
          }
          const methods = Array.isArray(cls.methods) ? cls.methods : [];
          if (methods.length === 0 && typeof cls.className === 'string' && cls.className.trim()) {
            resolveCppClassFolderNode(cls.className);
            continue;
          }
          for (let j = 0; j < methods.length; j++) {
            const m = methods[j];
            const fnVa = toBigIntOrNull(m?.fnVa ?? m?.addr ?? m?.va);
            if (fnVa != null) placeCppClass(fnVa, cls.className);
          }
        }
      }
    }

    // Fallback: objcSwift
    if (o.objcSwift && typeof o.objcSwift === 'object') {
      const os = o.objcSwift;
      if (os.completeness === 'partial' || os.truncated === true) inputPartial = true;

      if (auto) {
        auto.bindClasses(os.objcClasses, 2, 0, hierarchy, publishClass, 'objc');
        auto.bindClasses(os.swiftClasses, 2, 0, hierarchy, publishClass, 'swift');
        auto.bindClasses(os.classes, 2, 0, hierarchy, publishClass);
      } else if (Array.isArray(os.objcClasses)) {
        for (let i = 0; i < os.objcClasses.length; i++) {
          const cls = os.objcClasses[i];
          if (!cls || typeof cls !== 'object' || typeof cls.name !== 'string') continue;
          const methods = Array.isArray(cls.methods) ? cls.methods : [];
          for (let j = 0; j < methods.length; j++) {
            const m = methods[j];
            const fnVa = toBigIntOrNull(m?.imp ?? m?.fnVa ?? m?.addr ?? m?.va);
            if (fnVa != null) placeObjcClass(fnVa, cls.name);
          }
        }
      }
      if (!auto && Array.isArray(os.swiftClasses)) {
        for (let i = 0; i < os.swiftClasses.length; i++) {
          const cls = os.swiftClasses[i];
          if (!cls || typeof cls !== 'object' || typeof cls.name !== 'string') continue;
          const methods = Array.isArray(cls.methods) ? cls.methods : [];
          for (let j = 0; j < methods.length; j++) {
            const m = methods[j];
            const fnVa = toBigIntOrNull(m?.fnVa ?? m?.addr ?? m?.va);
            if (fnVa != null) placeSwiftClass(fnVa, cls.name);
          }
        }
      }
      if (!auto && Array.isArray(os.classes)) {
        for (let i = 0; i < os.classes.length; i++) {
          const cls = os.classes[i];
          if (!cls || typeof cls !== 'object') continue;
          const name = cls.className ?? cls.name;
          const lang = String(cls.language || 'objc').toLowerCase();
          const methods = Array.isArray(cls.methods) ? cls.methods : [];
          const classMethods = Array.isArray(cls.classMethods) ? cls.classMethods : [];
          const allMethods = classMethods.length > 0 ? methods.concat(classMethods) : methods;
          for (let j = 0; j < allMethods.length; j++) {
            const m = allMethods[j];
            const fnVa = toBigIntOrNull(m?.imp ?? m?.fnVa ?? m?.addr ?? m?.va);
            if (fnVa == null) continue;
            if (lang === 'swift') placeSwiftClass(fnVa, name);
            else placeObjcClass(fnVa, name);
          }
        }
      }
    }
  }

  let preSortedUnclassNode = null;
  yield;
  if (auto) {
    const events = [], counts = new Uint32Array(6);
    const ordered = yield* auto.placeSteps({
      addrSet: pending, stringsMap, apisMap, graph: o.callgraph, callers: callersByCallee, hasCallgraphEdges,
      patterns: ROLE_PATTERNS, directories: SOURCE_PATH_GENERIC_DIRS, read: extractTextList,
      folders: functionToFolderId, state: treeState, hierarchy, events, counts,
      generic: VA_LOCALITY_GENERIC_BUCKETS, clusters: ccList,
      assign(va, id, tier, reason = 0) {
        if (!assignFunction(va, id)) return false;
        events.push(tier | (reason << 8));
        if (reason) vaLocalityByAddr.set(va, reason === 1 ? 'va-locality-class' : 'va-locality-ns');
        return true;
      },
    });
    [tier1Count, tier2Count, tier3Count, vaLocalityClassCount, vaLocalityNamespaceCount, vaLocalityCount] = counts;
    if (ordered.length) {
      const id = auto.folder(hierarchy, [UNCLASSIFIED_ID], 5, 7, 'low');
      if (id) {
        preSortedUnclassNode = nodes.get(id);
        preSortedUnclassNode.functionAddrs = ordered;
        tier4Count = ordered.length;
        functionToFolderId._attachUnclassified(ordered, id);
      }
    }
  } else if (fastBigIntFunctions) {
    const fnList = /** @type {bigint[] | BigUint64Array | BigInt64Array} */ (o.functions);
    const fnListLen = fnList.length;

    // --- Tier 3b: Linker VA-locality (sandwich) pass before Tier 4 ---
    if (tier1Count >= 2 && fnListLen > 0) {
      let fnSortedUnique = true;
      let tier1SeenInFnList = 0;
      let prevVa = -1n;
      for (let i = 0; i < fnListLen; i++) {
        const va = fnList[i];
        if (va < 0n || va <= prevVa) {
          fnSortedUnique = false;
          break;
        }
        prevVa = va;
        const fid = functionToFolderId._getAssigned(va);
        if (fid != null && isTier1FolderNode(nodes.get(fid))) tier1SeenInFnList++;
      }
      if (fnSortedUnique && tier1SeenInFnList === tier1Count) {
        runVaLocalityPass(fnList);
      } else if (fnSortedUnique) {
        const missingTier1 = [];
        for (const [va, fid] of functionToFolderId.entries()) {
          if (va >= 0n && isTier1FolderNode(nodes.get(fid)) && !binarySearchBigInt(fnList, va)) {
            missingTier1.push(va);
          }
        }
        const missingLen = missingTier1.length;
        if (missingLen === 0) {
          runVaLocalityPass(fnList);
        } else {
          if (missingLen > 1) missingTier1.sort(compareBigInt);
          const merged = new Array(fnListLen + missingLen);
          let i = 0;
          let j = 0;
          let w = 0;
          while (i < fnListLen && j < missingLen) {
            const a = fnList[i];
            const b = missingTier1[j];
            if (a < b) {
              merged[w++] = a;
              i++;
            } else {
              merged[w++] = b;
              j++;
            }
          }
          while (i < fnListLen) merged[w++] = fnList[i++];
          while (j < missingLen) merged[w++] = missingTier1[j++];
          runVaLocalityPass(merged);
        }
      } else {
        const allSet = new Set();
        for (let i = 0; i < fnListLen; i++) {
          const va = fnList[i];
          if (va >= 0n) allSet.add(va);
        }
        for (const va of functionToFolderId.keys()) {
          if (va >= 0n) allSet.add(va);
        }
        const sortedAll = Array.from(allSet);
        sortedAll.sort(compareBigInt);
        runVaLocalityPass(sortedAll);
      }
    }

    assignCocitationClusters();

    // Fast-path Tier 4 directly without building a 150k+ BigInt Set or re-hashing Unclassified into Map.
    let unclassifiedFolderId = null;
    let unclassifiedNode = null;
    let unclassifiedAddrs = null;
    let isStrictlyAsc = true;
    let prevUnclass = -1n;
    const lazySource = functionToFolderId._lazySource;
    const hasExtraSuper = functionToFolderId._superSize() > lazySourceSuperCount;
    const useDirectLazyHas = lazySource !== null && lazySourceAllAssigned && functionToFolderId._deleted === null;

    if (useDirectLazyHas && !hasExtraSuper && assignedBuf !== null && assignedBufLen > 0) {
      const sortedAssigned = assignedBufLen === assignedBuf.length
        ? assignedBuf.sort()
        : assignedBuf.subarray(0, assignedBufLen).sort();
      const tempAddrs = [];
      const res = mergeUnclassifiedFromSortedF64(fnList, sortedAssigned, assignedBufLen, tempAddrs);
      isStrictlyAsc = res.isStrictlyAsc;
      if (res.fallbackIdx >= 0) {
        isStrictlyAsc = false;
        for (let i = res.fallbackIdx; i < fnListLen; i++) {
          const fnVa = fnList[i];
          if (fnVa < 0n || lazySource.has(fnVa)) continue;
          tempAddrs.push(fnVa);
        }
      }
      if (tempAddrs.length > 0) {
        unclassifiedFolderId = ensureFolderPath([UNCLASSIFIED_ID], 'unclassified', 'unclassified', 'low');
        if (unclassifiedFolderId) {
          unclassifiedNode = nodes.get(unclassifiedFolderId);
          unclassifiedNode.functionAddrs = tempAddrs;
          tier4Count = tempAddrs.length;
        }
      }
    } else if (useDirectLazyHas && !hasExtraSuper) {
      for (let i = 0; i < fnListLen; i++) {
        const fnVa = fnList[i];
        if (fnVa < 0n || lazySource.has(fnVa)) continue;
        if (unclassifiedAddrs === null) {
          unclassifiedFolderId = ensureFolderPath([UNCLASSIFIED_ID], 'unclassified', 'unclassified', 'low');
          if (!unclassifiedFolderId) break;
          unclassifiedNode = nodes.get(unclassifiedFolderId);
          unclassifiedAddrs = unclassifiedNode.functionAddrs;
        }
        if (fnVa <= prevUnclass) isStrictlyAsc = false;
        prevUnclass = fnVa;
        unclassifiedAddrs.push(fnVa);
        tier4Count++;
      }
    } else if (useDirectLazyHas) {
      for (let i = 0; i < fnListLen; i++) {
        const fnVa = fnList[i];
        if (fnVa < 0n || functionToFolderId._superHas(fnVa) || lazySource.has(fnVa)) continue;
        if (unclassifiedAddrs === null) {
          unclassifiedFolderId = ensureFolderPath([UNCLASSIFIED_ID], 'unclassified', 'unclassified', 'low');
          if (!unclassifiedFolderId) break;
          unclassifiedNode = nodes.get(unclassifiedFolderId);
          unclassifiedAddrs = unclassifiedNode.functionAddrs;
        }
        if (fnVa <= prevUnclass) isStrictlyAsc = false;
        prevUnclass = fnVa;
        unclassifiedAddrs.push(fnVa);
        tier4Count++;
      }
    } else {
      for (let i = 0; i < fnListLen; i++) {
        const fnVa = fnList[i];
        if (fnVa < 0n || functionToFolderId._hasAssigned(fnVa)) continue;
        if (unclassifiedAddrs === null) {
          unclassifiedFolderId = ensureFolderPath([UNCLASSIFIED_ID], 'unclassified', 'unclassified', 'low');
          if (!unclassifiedFolderId) break;
          unclassifiedNode = nodes.get(unclassifiedFolderId);
          unclassifiedAddrs = unclassifiedNode.functionAddrs;
        }
        if (fnVa <= prevUnclass) isStrictlyAsc = false;
        prevUnclass = fnVa;
        unclassifiedAddrs.push(fnVa);
        tier4Count++;
      }
    }
    if (unclassifiedNode && unclassifiedNode.functionAddrs.length > 0) {
      if (!isStrictlyAsc) {
        unclassifiedNode.functionAddrs.sort(compareBigInt);
        // Deduplicate if unsorted input had duplicate addresses
        const arr = unclassifiedNode.functionAddrs;
        let w = 1;
        for (let r = 1; r < arr.length; r++) {
          if (arr[r] !== arr[w - 1]) arr[w++] = arr[r];
        }
        arr.length = w;
        tier4Count = w;
      }
      functionToFolderId._attachUnclassified(unclassifiedNode.functionAddrs, unclassifiedFolderId);
      preSortedUnclassNode = unclassifiedNode;
    }
  } else {
    // Deterministic sorted list of all candidate functions (O(N) check before sort).
    const allFuncAddrs = Array.from(addrSet);
    let allSorted = true;
    for (let i = 1; i < allFuncAddrs.length; i++) {
      if (allFuncAddrs[i - 1] > allFuncAddrs[i]) {
        allSorted = false;
        break;
      }
    }
    if (!allSorted) allFuncAddrs.sort(compareBigInt);

    // --- Tier 2: Deterministic source-path modules & OS API / String role classification ---
    if (stringsMap.size > 0 || apisMap.size > 0) {
      const classifyTier2Fn = (fnVa) => {
        if (functionToFolderId.has(fnVa)) return;
        const stringsList = extractTextList(stringsMap.get(fnVa));
        const apisList = extractTextList(apisMap.get(fnVa));
        if (stringsList.length === 0 && apisList.length === 0) return;
        const sourceModule = classifyDeterministicSourceModule(stringsList);
        if (sourceModule) {
          const folderId = ensureFolderPath(['Modules', sourceModule], 'namespace', 'source-path', 'high');
          if (assignFunction(fnVa, folderId)) {
            tier2Count++;
            return;
          }
        }
        const role = classifyRole(stringsList, apisList);
        if (!role) return;
        const folderId = ensureFolderPath(['Roles', role], 'role', 'api-role', 'medium');
        if (assignFunction(fnVa, folderId)) tier2Count++;
      };
      if (stringsMap.size + apisMap.size < allFuncAddrs.length) {
        const tier2Candidates = [];
        for (const fnVa of stringsMap.keys()) {
          if (addrSet.has(fnVa)) tier2Candidates.push(fnVa);
        }
        for (const fnVa of apisMap.keys()) {
          if (!stringsMap.has(fnVa) && addrSet.has(fnVa)) tier2Candidates.push(fnVa);
        }
        if (tier2Candidates.length > 1) tier2Candidates.sort(compareBigInt);
        for (let i = 0; i < tier2Candidates.length; i++) classifyTier2Fn(tier2Candidates[i]);
      } else {
        for (let i = 0; i < allFuncAddrs.length; i++) classifyTier2Fn(allFuncAddrs[i]);
      }
    }

    // Helper for Tier 3 <Parent>/helpers node creation
    let nodeIdxById = null;
    const ensureHelpersNode = (parentId) => {
      if (nodeIdxById === null) {
        nodeIdxById = new Map();
        for (let i = 0; i < allNodes.length; i++) {
          nodeIdxById.set(allNodes[i].id, i);
        }
      }
      const pIdx = nodeIdxById.get(parentId);
      if (pIdx === undefined) return null;
      const prevLen = allNodes.length;
      const hIdx = ensureChildSegmentIdx(treeState, pIdx, 'helpers', true, 'helpers', 'callgraph', 'medium');
      if (hIdx < 0) return null;
      if (allNodes.length > prevLen) {
        nodeIdxById.set(allNodes[hIdx].id, hIdx);
      }
      return allNodes[hIdx];
    };

    // --- Tier 3: Callgraph propagation (up to 2 hops) ---
    if (isCsrCallgraph && csrEdgeCount > 0) {
      // Zero-allocation CSR reverse adjacency list + Int32Array folder index propagation.
      const cgNodes = o.callgraph.nodes;
      const edgeSrc = o.callgraph.edgeSrc;
      const edgeDst = o.callgraph.edgeDst;
      const nodeCount = cgNodes.length;

      if (nodeCount > 0) {
        const inDeg = new Int32Array(nodeCount);
        const outDeg = new Int32Array(nodeCount);
        let validEdges = 0;
        for (let i = 0; i < csrEdgeCount; i++) {
          const u = edgeSrc[i];
          const v = edgeDst[i];
          if (u === v || u < 0 || v < 0 || u >= nodeCount || v >= nodeCount) continue;
          inDeg[v]++;
          outDeg[u]++;
          validEdges++;
        }

        if (validEdges > 0) {
          const inOff = new Int32Array(nodeCount + 1);
          for (let v = 0; v < nodeCount; v++) {
            inOff[v + 1] = inOff[v] + inDeg[v];
          }
          const inSrc = new Int32Array(validEdges);
          const cursor = new Int32Array(inOff);
          for (let i = 0; i < csrEdgeCount; i++) {
            const u = edgeSrc[i];
            const v = edgeDst[i];
            if (u === v || u < 0 || v < 0 || u >= nodeCount || v >= nodeCount) continue;
            inSrc[cursor[v]++] = u;
          }

          // Deduplicate parallel edges (u, v) in-place so caller counts and votes match Set semantics.
          const inEnd = new Int32Array(nodeCount);
          for (let v = 0; v < nodeCount; v++) {
            const start = inOff[v];
            const end = inOff[v + 1];
            const deg = end - start;
            if (deg <= 1) {
              inEnd[v] = end;
              continue;
            }
            if (deg <= 32) {
              for (let a = start + 1; a < end; a++) {
                const key = inSrc[a];
                let b = a - 1;
                while (b >= start && inSrc[b] > key) {
                  inSrc[b + 1] = inSrc[b];
                  b--;
                }
                inSrc[b + 1] = key;
              }
            } else {
              inSrc.subarray(start, end).sort();
            }
            let w = start + 1;
            for (let r = start + 1; r < end; r++) {
              if (inSrc[r] !== inSrc[w - 1]) inSrc[w++] = inSrc[r];
            }
            inEnd[v] = w;
          }

          const folderIdByIdx = [];
          const folderPathByIdx = [];
          const folderIdxById = new Map();
          const getTargetParentFolderIdx = (folderId) => {
            const node = nodes.get(folderId);
            if (!node || node.kind === 'unclassified' || node.kind === 'root') return -1;
            const targetId = (node.kind === 'helpers' && node.parentId && node.parentId !== ROOT_ID)
              ? node.parentId
              : folderId;
            let idx = folderIdxById.get(targetId);
            if (idx === undefined) {
              idx = folderIdByIdx.length;
              folderIdByIdx.push(targetId);
              folderPathByIdx.push(nodes.get(targetId)?.fullPath || targetId);
              folderIdxById.set(targetId, idx);
            }
            return idx;
          };

          const nodeFolderIdx = new Int32Array(nodeCount).fill(-1);
          // 0 = unassigned candidate, 1 = assigned, 2 = excluded/hub/not in addrSet
          const nodeState = new Uint8Array(nodeCount);
          const nodeVas = new Array(nodeCount);

          for (let i = 0; i < nodeCount; i++) {
            if (inDeg[i] === 0 && outDeg[i] === 0) {
              nodeState[i] = 2;
              continue;
            }
            const raw = cgNodes[i];
            const va = typeof raw === 'bigint' ? (raw >= 0n ? raw : null) : toBigIntOrNull(raw);
            nodeVas[i] = va;
            if (va == null) {
              nodeState[i] = 2;
              continue;
            }
            const fid = functionToFolderId.get(va);
            if (fid !== undefined) {
              nodeState[i] = 1;
              if (outDeg[i] > 0) nodeFolderIdx[i] = getTargetParentFolderIdx(fid);
            } else if (inDeg[i] === 0 || !addrSet.has(va)) {
              nodeState[i] = 2;
            }
          }

          const voteFolderIdx = new Int32Array(UTILITY_HUB_CALLER_LIMIT);
          const voteCounts = new Int32Array(UTILITY_HUB_CALLER_LIMIT);
          const hopNodeIdx = [];
          const hopParentIdx = [];

          for (let hop = 0; hop < MAX_CALLGRAPH_HOPS; hop++) {
            hopNodeIdx.length = 0;
            hopParentIdx.length = 0;

            for (let v = 0; v < nodeCount; v++) {
              if (nodeState[v] !== 0) continue;
              const start = inOff[v];
              const end = inEnd[v];
              const callerCount = end - start;
              if (callerCount === 0) continue;
              if (callerCount > UTILITY_HUB_CALLER_LIMIT) {
                nodeState[v] = 2;
                continue;
              }

              let voteLen = 0;
              let resolvedCallers = 0;
              for (let e = start; e < end; e++) {
                const fIdx = nodeFolderIdx[inSrc[e]];
                if (fIdx < 0) continue;
                resolvedCallers++;
                let found = -1;
                for (let k = 0; k < voteLen; k++) {
                  if (voteFolderIdx[k] === fIdx) {
                    found = k;
                    break;
                  }
                }
                if (found >= 0) {
                  voteCounts[found]++;
                } else {
                  voteFolderIdx[voteLen] = fIdx;
                  voteCounts[voteLen] = 1;
                  voteLen++;
                }
              }

              if (resolvedCallers === 0) continue;

              let winningIdx = -1;
              let winningVotes = 0;
              let winningPath = '';
              for (let k = 0; k < voteLen; k++) {
                const votes = voteCounts[k];
                if (votes * 5 < resolvedCallers * 4) continue;
                const candIdx = voteFolderIdx[k];
                const candPath = folderPathByIdx[candIdx];
                if (
                  votes > winningVotes
                  || (votes === winningVotes && (winningIdx < 0 || compareLex(candPath, winningPath) < 0))
                ) {
                  winningVotes = votes;
                  winningIdx = candIdx;
                  winningPath = candPath;
                }
              }

              if (winningIdx >= 0) {
                hopNodeIdx.push(v);
                hopParentIdx.push(winningIdx);
              }
            }

            if (hopNodeIdx.length === 0) break;

            for (let j = 0; j < hopNodeIdx.length; j++) {
              const v = hopNodeIdx[j];
              const pIdx = hopParentIdx[j];
              nodeState[v] = 1;
              const helpersNode = ensureHelpersNode(folderIdByIdx[pIdx]);
              if (!helpersNode) continue;
              if (assignFunction(nodeVas[v], helpersNode.id)) {
                tier3Count++;
                nodeFolderIdx[v] = pIdx;
              }
            }
          }
        }
      }
    } else if (callersByCallee && callersByCallee.size > 0) {
      // Non-CSR fallback (Map<bigint, Iterable<bigint>>)
      const visited = new Set();
      for (let hop = 0; hop < MAX_CALLGRAPH_HOPS; hop++) {
        const hopAssignments = new Map();

        for (let i = 0; i < allFuncAddrs.length; i++) {
          const fnVa = allFuncAddrs[i];
          if (functionToFolderId.has(fnVa) || visited.has(fnVa)) continue;

          const callers = callersByCallee.get(fnVa);
          if (!callers || callers.size === 0) continue;
          // Exclude utility hubs with > 16 callers.
          if (callers.size > UTILITY_HUB_CALLER_LIMIT) {
            visited.add(fnVa);
            continue;
          }

          const folderVotes = new Map();
          let resolvedCallers = 0;
          for (const callerVa of callers) {
            const callerFolderId = functionToFolderId.get(callerVa);
            if (!callerFolderId) continue;
            const callerNode = nodes.get(callerFolderId);
            if (!callerNode || callerNode.kind === 'unclassified' || callerNode.kind === 'root') continue;
            // Collapse <Parent>/helpers back to <Parent> to avoid helpers/helpers nesting.
            const targetParentId = callerNode.kind === 'helpers' && callerNode.parentId && callerNode.parentId !== ROOT_ID
              ? callerNode.parentId
              : callerFolderId;
            resolvedCallers++;
            folderVotes.set(targetParentId, (folderVotes.get(targetParentId) || 0) + 1);
          }

          if (resolvedCallers === 0) continue;

          let winningParentId = null;
          let winningVotes = 0;
          let winningPath = '';
          for (const [candidateId, votes] of folderVotes.entries()) {
            // Exact >= 80% threshold (votes / resolvedCallers >= 0.8 => votes * 5 >= resolvedCallers * 4).
            if (votes * 5 < resolvedCallers * 4) continue;
            const candidatePath = nodes.get(candidateId)?.fullPath || candidateId;
            if (
              votes > winningVotes
              || (votes === winningVotes && (winningParentId === null || compareLex(candidatePath, winningPath) < 0))
            ) {
              winningVotes = votes;
              winningParentId = candidateId;
              winningPath = candidatePath;
            }
          }

          if (winningParentId) {
            hopAssignments.set(fnVa, winningParentId);
          }
        }

        if (hopAssignments.size === 0) break;

        for (const [fnVa, parentId] of hopAssignments.entries()) {
          visited.add(fnVa);
          const helpersNode = ensureHelpersNode(parentId);
          if (!helpersNode) continue;
          if (assignFunction(fnVa, helpersNode.id)) tier3Count++;
        }
      }
    }

    // --- Tier 3b: Linker VA-locality (sandwich) pass before Tier 4 ---
    runVaLocalityPass(allFuncAddrs);

    assignCocitationClusters();

    // --- Tier 4: Unclassified (lazily backed in LazyFolderMap, zero super.set overhead) ---
    let unclassifiedFolderId = null;
    let unclassifiedNode = null;
    const lazySourceT4 = functionToFolderId._lazySource;
    const useDirectLazyT4 = lazySourceT4 !== null && lazySourceAllAssigned && functionToFolderId._deleted === null;
    for (let i = 0; i < allFuncAddrs.length; i++) {
      const fnVa = allFuncAddrs[i];
      if (useDirectLazyT4
        ? (functionToFolderId._superHas(fnVa) || lazySourceT4.has(fnVa))
        : functionToFolderId._hasAssigned(fnVa)) continue;
      if (!unclassifiedFolderId) {
        unclassifiedFolderId = ensureFolderPath([UNCLASSIFIED_ID], 'unclassified', 'unclassified', 'low');
        if (!unclassifiedFolderId) break;
        unclassifiedNode = nodes.get(unclassifiedFolderId);
      }
      unclassifiedNode.functionAddrs.push(fnVa);
      tier4Count++;
    }
    if (unclassifiedNode && unclassifiedNode.functionAddrs.length > 0) {
      // allFuncAddrs is strictly ascending and unique (derived from addrSet).
      functionToFolderId._attachUnclassified(unclassifiedNode.functionAddrs, unclassifiedFolderId);
      preSortedUnclassNode = unclassifiedNode;
    }
  }

  // Single-pass reverse topological finalization:
  // Because parents are always created before children in allNodes, iterating backwards
  // sorts functionAddrs & childFolderIds (skipping already-sorted arrays) and rolls up
  // recursive functionCount in O(N) with zero auxiliary DFS structures.
  yield;
  if (auto) auto.finish(allNodes, allParents, preSortedUnclassNode);
  else finalizeTreeNodes(allNodes, allParents, preSortedUnclassNode);

  const summary = auto?.treeSummary(tier1Count, tier2Count, tier3Count, tier4Count,
    nodes.size, treeState.truncated, inputPartial);
  if (summary) {
    rootNode.source = summary.source;
    rootNode.confidence = summary.confidence;
  } else if (tier1Count > 0) {
    rootNode.source = 'cxx-rtti';
    rootNode.confidence = 'high';
  } else if (tier2Count > 0) {
    rootNode.source = 'api-role';
    rootNode.confidence = 'medium';
  } else if (tier3Count > 0) {
    rootNode.source = 'callgraph';
    rootNode.confidence = 'medium';
  }

  const totalFunctions = summary?.functions ?? (tier1Count + tier2Count + tier3Count + tier4Count);
  const totalFolders = summary?.folders ?? Math.max(0, nodes.size - 1);
  const truncated = treeState.truncated;
  const completeness = summary?.completeness ?? ((truncated || inputPartial) ? 'partial' : 'complete');

  const t1 = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  const elapsedMs = Math.max(0, Number((t1 - t0).toFixed(2)));

  const symbolsRef = o.symbols && typeof o.symbols === 'object' ? o.symbols : null;
  const getChildren = createGetChildren(nodes);
  const getFunctionSource = createGetFunctionSource(nodes, functionToFolderId, vaLocalityByAddr);
  const search = createSearch(nodes, functionToFolderId, symbolsRef, explicitFnNames, searchMethodsByFn);

  return {
    rootId: ROOT_ID,
    nodes,
    functionToFolderId,
    vaLocalityByAddr,
    completeness,
    truncated,
    stats: {
      totalFolders,
      totalFunctions,
      tier1Count,
      tier2Count,
      tier3Count,
      tier4Count,
      vaLocalityCount,
      vaLocalityClassCount,
      vaLocalityNamespaceCount,
      elapsedMs,
    },
    getChildren,
    getFunctionSource,
    search,
  };
}
