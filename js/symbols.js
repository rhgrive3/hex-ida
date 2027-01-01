/*
 * 名前（シンボル）と関数の切れ目を、アドレスから引けるようにする索引。
 *
 * ワーカーからは型付き配列で受け取る。数十万件あっても、
 * 1 回の検索は二分探索なので 20 回程度の比較で終わる。
 * 描画のたびに全行ぶん引かれるので、ここが遅いとスクロールが死ぬ。
 */

export const SYM_DEFINED = 0;   // このファイルの中で定義された名前
export const SYM_STUB = 1;      // 外部ライブラリへの中継地点 (__stubs)
export const SYM_POINTER = 2;   // 外部関数のアドレスを入れる箱 (__got など)

const DEFAULT_BINARY_SYMBOL_PROVENANCE = Object.freeze({ source: 'binary-symbol', confidence: 1, confirmed: true });
const DEFAULT_FUNC_STARTS_PROVENANCE = Object.freeze({ source: 'function-starts', confidence: 1, confirmed: true });
const DEFAULT_FUNC_META_PROVENANCE = Object.freeze({ source: 'metadata', confidence: 0.7, confirmed: false });
const DEFAULT_GUESSED_FUNC_PROVENANCE = Object.freeze({ source: 'heuristic', confidence: 0.55, confirmed: false });
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function finiteListMax(value, fallback = 50000) {
  if (value == null) return fallback;
  // 件数上限は primitive な非負 safe integer だけが authority (#5250):
  // numeric string / Array / boolean を Number() で昇格させない。
  // fractional 値は「最大件数」契約を満たさないので採用しない。
  // 0 は正当な zero-cap（0件）であり、除外しない。
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('result limit must be a non-negative safe integer');
  }
  return value;
}

function isCanonicalAddress(value) {
  return typeof value === 'bigint' && value >= 0n;
}

function canonicalAddressKey(value) {
  return isCanonicalAddress(value) ? value.toString() : null;
}

function canonicalRenameAddress(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^(?:0|[1-9][0-9]*|0[xX][0-9a-fA-F]+)$/.test(text)) {
      try {
        const big = BigInt(text);
        return big >= 0n ? big : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function canonicalMetadataAddress(value) {
  let big = null;
  if (typeof value === 'bigint') big = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) big = BigInt(value);
  else if (typeof value === 'string') {
    const text = value.trim();
    if (/^(?:0|[1-9][0-9]*|0[xX][0-9a-fA-F]+)$/.test(text)) {
      try { big = BigInt(text); } catch { big = null; }
    }
  }
  if (big == null || big < 0n || big > 18446744073709551615n) return null;
  return big;
}

// REG-SYMBOL-NAME-DELTA (tests/symbols-batch-rename-perf.test.mjs):
// Adding a name at 0x4000 then renaming 0x1000 must refresh both labels.
// Keep only address keys, never past symbol tables or their strings. Generation
// numbers are shared by all files, so gaps in the numbers prove nothing.
const NAME_CHANGE_LIMIT = 4096;
/** @type {WeakMap<SymbolIndex, {gen:number, offsets:Map<number, number>, addresses:bigint[]}>} */
const nameChanges = new WeakMap();

/** @param {SymbolIndex} index @param {bigint[] | null} addresses */
function publishNameChanges(index, addresses) {
  const previous = index.gen;
  index.gen = ++SymbolIndex.gen;
  if (!addresses) {
    nameChanges.delete(index);
    return;
  }
  let log = nameChanges.get(index);
  if (!log || log.gen !== previous || log.offsets.size >= NAME_CHANGE_LIMIT ||
      log.addresses.length + addresses.length > NAME_CHANGE_LIMIT) {
    log = { gen:previous, offsets:new Map(), addresses:[] };
    nameChanges.set(index, log);
  }
  log.offsets.set(previous, log.addresses.length);
  log.addresses.push(...addresses);
  log.gen = index.gen;
}

const nativeIndex = Symbol.for('hex.autoIndex');
export class SymbolIndex {
  get [Symbol.for('hex.standardExact')]() {
    return this.exact === SymbolIndex.prototype.exact && !this.renames.size && !this.recoveredNames.size;
  }
  get [Symbol.for('hex.standardStarts')]() {
    return this.isFunctionStart === SymbolIndex.prototype.isFunctionStart;
  }
  get [Symbol.for('hex.standardRanges')]() {
    return this.functionStartAt === SymbolIndex.prototype.functionStartAt &&
      this.functionAt === SymbolIndex.prototype.functionAt &&
      this._functionEnd === SymbolIndex.prototype._functionEnd &&
      this._functionRegion === SymbolIndex.prototype._functionRegion;
  }
  get [Symbol.for('hex.indexType')]() { return this.constructor === SymbolIndex; }
  static canonicalizeFunctionStarts(raw) {
    if (raw == null) return new BigUint64Array(0);
    if (raw instanceof BigUint64Array) return raw;
    if (Array.isArray(raw)) {
      const out = new BigUint64Array(raw.length);
      for (let index = 0; index < raw.length; index++) {
        const canonical = canonicalMetadataAddress(raw[index]);
        if (canonical == null) throw new TypeError('symbol-function-start-transport-invalid');
        out[index] = canonical;
      }
      return out;
    }
    throw new TypeError('symbol-function-start-transport-invalid');
  }

  constructor(result) {
    const r = result || {};
    const rawAddrs = r.addrs || new BigUint64Array(0);
    const rawKinds = r.kinds || new Uint8Array(rawAddrs.length);
    const rawFlags = r.flags || new Uint8Array(rawAddrs.length);
    const namesArrayTransport = Array.isArray(r.names);
    const rawNames = namesArrayTransport
      ? r.names.map((name) => name)
      : (typeof r.names === 'string' && r.names.length ? r.names.split('\n') : []);
    const symbolNameTypesValid = !namesArrayTransport || rawNames.every((name) => typeof name === 'string');
    const symbolCardinalityValid = symbolNameTypesValid && rawNames.length === rawAddrs.length &&
      rawKinds.length === rawAddrs.length && rawFlags.length === rawAddrs.length;
    this.symbolTransportValid = symbolCardinalityValid;
    this.symbolTransportError = symbolCardinalityValid ? null :
      (symbolNameTypesValid ? 'symbol-cardinality-mismatch' : 'symbol-name-type-invalid');
    /* A mismatched transport can shift every subsequent name to the wrong
       address. Fail closed for symbols while preserving independent function
       starts, so corrupted naming evidence never enters the analysis truth. */
    this.addrs = symbolCardinalityValid ? rawAddrs : new BigUint64Array(0);
    this.kinds = symbolCardinalityValid ? rawKinds : new Uint8Array(0);
    this.names = symbolCardinalityValid ? rawNames : [];
    /* 1 = 外へ公開されている名前（エクスポート）。0 = このファイルの中だけ。 */
    this.flags = symbolCardinalityValid ? rawFlags : new Uint8Array(0);
    /* Function starts must be a canonical typed transport. A raw Number[]
       array survives with Number/BigInt coerced comparisons but fails the
       strict-equality exact-start lookups, so every start becomes invisible
       (#5094): canonicalize the elements and fail closed on non-canonical
       ones instead of keeping a lookup-dead transport. */
    this.funcs = SymbolIndex.canonicalizeFunctionStarts(r.funcs);
    /* Optional exact function ends. A zero/missing entry means unknown. */
    this.funcEnds = r.funcEnds || null;
    /* Executable regions are the trust boundary for containment. */
    this.functionRegions = [];
    this.setFunctionRegions(r.regions || [], false);
    this.capped = !!r.capped;
    this.symbolTruth = r.symbolTruth || null;
    /* Exactness and exhaustiveness are independent. `functionStartsExact` is
       retained as the legacy name for an authoritative complete start set;
       `allSeedsExact` only describes the starts currently present. */
    // REG-X64-SEED-COVERAGE (tests/x86-64-analysis-completion.test.mjs):
    // Old checkpoints marked 500 seeds in 256 KiB complete without a scan.
    // Keep the seeds but discard both cached claims so discovery can retry.
    const skippedDiscovery = r.functionDiscovery?.skippedLargeExactSeeds === true;
    const discoveryComplete = !skippedDiscovery &&
      (r.discoveryComplete === true || r.functionStartsComplete === true || r.functionStartsExact === true);
    const seedExactness = r.allSeedsExact != null
      ? r.allSeedsExact === true
      : (r.functionStartsExact != null ? r.functionStartsExact === true : null);
    this.allSeedsExact = seedExactness === true;
    this.functionStartsComplete = discoveryComplete;
    this.functionStartsExact = discoveryComplete && (seedExactness == null || seedExactness);
    this.functionDiscovery = (!skippedDiscovery && r.functionDiscovery) || {
      complete: discoveryComplete,
      capped: !!r.functionStartsCapped,
      reasons: discoveryComplete ? [] : ['function-discovery-incomplete'],
    };
    const providedNames = Array.isArray(r.nameProvenance) && r.nameProvenance.length > 0 ? r.nameProvenance : null;
    const providedFunctions = Array.isArray(r.functionProvenance) && r.functionProvenance.length > 0 ? r.functionProvenance : null;
    this._nameProvenanceMap = null;
    this._rawNameProvenance = providedNames ? providedNames.slice(0, this.addrs.length) : null;
    this._nameProvenanceOverrides = null;
    this._functionProvenanceMap = null;
    this._rawFunctionProvenance = providedFunctions ? providedFunctions.slice(0, this.funcs.length) : null;
    this._defaultFuncProvenance = this.functionStartsExact ? DEFAULT_FUNC_STARTS_PROVENANCE : DEFAULT_FUNC_META_PROVENANCE;
    this._functionProvenanceOverrides = null;
    this.guessed = false;          // 関数一覧が推測によるものか
    /* 自分で付け直した名前。元の名前より優先される（IDA の Rename と同じ）。
       アドレス（10 進の文字列）→ 名前。names.js の NoteStore が中身の持ち主。 */
    this.renames = new Map();
    this.recoveredNames = new Map();
    /* Rename は元の symbol table に存在しない stripped function にも付く。
       nearest() を描画ごと O(rename count) にしないため、変更時だけ sorted index を再構築する。 */
    this._renameAddrs = [];
    /* Function topology is a semantic identity separate from the byte/analysis
       epoch. `gen` changes for non-topology edits too, so a downstream topology
       refinement publishes its own monotone revision. `functionTopologyEnds`
       overlays an *effective* ownership bound (the new split start) on top of
       the declared/source extent retained in `funcEnds`; the raw loader
       evidence is never overwritten. */
    this.funcPrototypes = new Map();
    if (r.funcPrototypes instanceof Map) {
      for (const [k, proto] of r.funcPrototypes.entries()) {
        const big = canonicalMetadataAddress(k);
        if (big != null && proto && typeof proto === 'object') {
          this.funcPrototypes.set(big.toString(), proto);
        }
      }
    } else if (r.funcPrototypes && typeof r.funcPrototypes === 'object') {
      for (const [k, proto] of Object.entries(r.funcPrototypes)) {
        const big = canonicalMetadataAddress(k);
        if (big != null && proto && typeof proto === 'object') {
          this.funcPrototypes.set(big.toString(), proto);
        }
      }
    }
    this.dwarfTypes = new Map();
    if (r.dwarfTypes instanceof Map) {
      for (const [name, def] of r.dwarfTypes.entries()) {
        if (typeof name === 'string' && name && def && typeof def === 'object') {
          this.dwarfTypes.set(name, def);
        }
      }
    } else if (r.dwarfTypes && typeof r.dwarfTypes === 'object') {
      for (const [name, def] of Object.entries(r.dwarfTypes)) {
        if (typeof name === 'string' && name && def && typeof def === 'object') {
          this.dwarfTypes.set(name, def);
        }
      }
    }
    this.engineDwarfTypes = r.engineDwarfTypes instanceof Map ? r.engineDwarfTypes : this.dwarfTypes;
    this.dwarfEnums = r.dwarfEnums instanceof Map ? r.dwarfEnums : new Map(Object.entries(r.dwarfEnums || {}));
    this.functionDwarfTypes = new Map();
    if (r.functionDwarfTypes instanceof Map) {
      for (const [k, info] of r.functionDwarfTypes.entries()) {
        const big = canonicalMetadataAddress(k);
        if (big != null && info && typeof info === 'object') {
          this.functionDwarfTypes.set(big.toString(), info);
        }
      }
    } else if (r.functionDwarfTypes && typeof r.functionDwarfTypes === 'object') {
      for (const [k, info] of Object.entries(r.functionDwarfTypes)) {
        const big = canonicalMetadataAddress(k);
        if (big != null && info && typeof info === 'object') {
          this.functionDwarfTypes.set(big.toString(), info);
        }
      }
    }
    // dwarfGlobals keys are hex addresses with or without a 0x prefix; never
    // read a bare key as decimal.
    const normalizeDwarfGlobalKey = (k) => {
      if (typeof k === 'string') {
        const stripped = k.trim().replace(/^0[xX]/, '');
        if (/^[0-9a-fA-F]+$/.test(stripped)) {
          try { return BigInt('0x' + stripped).toString(16); } catch { return null; }
        }
        return null;
      }
      const big = canonicalMetadataAddress(k);
      return big != null ? big.toString(16) : null;
    };
    this.dwarfGlobals = new Map();
    if (r.dwarfGlobals instanceof Map) {
      for (const [k, info] of r.dwarfGlobals.entries()) {
        const key = normalizeDwarfGlobalKey(k);
        if (key && info && typeof info === 'object') {
          this.dwarfGlobals.set(key, info);
        }
      }
    } else if (r.dwarfGlobals && typeof r.dwarfGlobals === 'object') {
      for (const [k, info] of Object.entries(r.dwarfGlobals)) {
        const key = normalizeDwarfGlobalKey(k);
        if (key && info && typeof info === 'object') {
          this.dwarfGlobals.set(key, info);
        }
      }
    }
    this.functionTopologyRevision = 0;
    this.functionTopologyEnds = new Map();
    this.gen = ++SymbolIndex.gen;  // 解説のキャッシュ鍵に使う
  }

  /**
   * Addresses whose labels may have changed since a generation of this index.
   * Null requires a rebuild: any non-name mutation breaks the recorded chain.
   * @param {number} generation
   * @returns {bigint[] | null}
   */
  nameChangesSince(generation) {
    if (!Number.isSafeInteger(generation)) return null;
    if (generation === this.gen) return [];
    const log = nameChanges.get(this);
    if (!log || log.gen !== this.gen) return null;
    const offset = log.offsets.get(generation);
    return offset === undefined ? null : [...new Set(log.addresses.slice(offset))];
  }

  _refreshRenameAddrs() {
    const out = new Array(this.renames.size);
    let n = 0;
    let sorted = true;
    let prev = null;
    for (const key of this.renames.keys()) {
      try {
        const big = BigInt(key);
        if (prev !== null && big < prev) sorted = false;
        prev = big;
        out[n++] = big;
      } catch { /* malformed persisted key: ignore */ }
    }
    if (n !== out.length) out.length = n;
    if (!sorted) out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    this._renameAddrs = out;
  }

  /**
   * 自分で付けた名前を差し込む。空文字なら元の名前に戻す。
   * ここを通すと、命令一覧・関数一覧・呼び出し元まで一斉に新しい名前になる。
   */
  rename(addr, name) {
    const big = canonicalRenameAddress(addr);
    if (big == null) return;
    const k = big.toString();
    const had = this.renames.has(k);
    if (name) {
      this.renames.set(k, name);
      if (!had) {
        const idx = this._lowerBound(this._renameAddrs, big);
        if (this._renameAddrs[idx] !== big) this._renameAddrs.splice(idx, 0, big);
      }
    } else {
      if (!had) return;
      this.renames.delete(k);
      const idx = this._lowerBound(this._renameAddrs, big);
      if (idx < this._renameAddrs.length && this._renameAddrs[idx] === big) {
        this._renameAddrs.splice(idx, 1);
      }
    }
    publishNameChanges(this, [big]);
  }

  /**
   * 複数のリネームを一括適用する。
   * ループ後に _refreshRenameAddrs() と gen 更新を 1 回だけ行う（O(N log N)）。
   */
  renameMany(entries, { replace = false } = {}) {
    // A replacement also removes labels omitted by the new batch.
    let touched = [];
    if (Array.isArray(entries) && entries.length > NAME_CHANGE_LIMIT) touched = null;
    else if (replace) touched = this._renameAddrs.length > NAME_CHANGE_LIMIT ? null : this._renameAddrs.slice();
    if (replace && this.renames.size > 0) this.renames.clear();
    let applied = 0;
    try {
      if (entries == null || typeof entries[Symbol.iterator] !== 'function') return 0;
      for (const entry of entries) {
        if (entry == null) continue;
        let rawAddr;
        let rawName;
        if (Array.isArray(entry)) {
          rawAddr = entry[0];
          rawName = entry[1];
        } else if (typeof entry === 'object') {
          rawAddr = entry.addr ?? entry.address;
          rawName = entry.name ?? entry.value;
        } else {
          continue;
        }
        const big = canonicalRenameAddress(rawAddr);
        if (big == null) continue;
        const k = big.toString();
        if (rawName) this.renames.set(k, rawName);
        else if (!this.renames.delete(k)) continue;
        applied++;
        if (touched) {
          if (touched.length === NAME_CHANGE_LIMIT) touched = null;
          else touched.push(big);
        }
      }
      return applied;
    } finally {
      // If an iterator throws after yielding 0x1000, the edit is already visible.
      // REG-SYMBOL-NAME-DELTA: a later rename at 0x2000 must not hide the first.
      if (applied || replace) {
        this._refreshRenameAddrs();
        publishNameChanges(this, touched);
      }
    }
  }

  /** 自分で付けた名前だけを引く。 */
  renamedAt(addr) {
    const k = canonicalAddressKey(addr);
    return k == null ? null : (this.renames.get(k) || null);
  }

  hasSharedSymbolAddressAt(i) {
    // Read only the candidate row. Avoid materializing the entire map.
    const p = this._rawNameProvenance?.[i] ?? this._nameProvenanceMap?.get(this.addrs[i].toString());
    return p?.sharedAddress === true;
  }

  _materializeNameProvenance() {
    if (this._nameProvenanceMap !== null) return this._nameProvenanceMap;
    const map = new Map();
    const addrs = this.addrs;
    const raw = this._rawNameProvenance;
    for (let i = 0, len = addrs.length; i < len; i++) {
      const p = raw ? raw[i] : null;
      map.set(addrs[i].toString(), p ? { ...p } : DEFAULT_BINARY_SYMBOL_PROVENANCE);
    }
    if (this._nameProvenanceOverrides !== null) {
      for (const [k, v] of this._nameProvenanceOverrides) map.set(k, v);
      this._nameProvenanceOverrides = null;
    }
    this._rawNameProvenance = null;
    this._nameProvenanceMap = map;
    return map;
  }

  get nameProvenance() {
    return this._materializeNameProvenance();
  }

  set nameProvenance(value) {
    this._nameProvenanceMap = value;
    this._rawNameProvenance = null;
    this._nameProvenanceOverrides = null;
  }

  _materializeFunctionProvenance() {
    if (this._functionProvenanceMap !== null) return this._functionProvenanceMap;
    const map = new Map();
    const funcs = this.funcs;
    const raw = this._rawFunctionProvenance;
    const def = this._defaultFuncProvenance;
    for (let i = 0, len = funcs.length; i < len; i++) {
      const p = raw ? raw[i] : null;
      map.set(funcs[i].toString(), p ? { ...p } : def);
    }
    if (this._functionProvenanceOverrides !== null) {
      for (const [k, v] of this._functionProvenanceOverrides) map.set(k, v);
      this._functionProvenanceOverrides = null;
    }
    this._rawFunctionProvenance = null;
    this._functionProvenanceMap = map;
    return map;
  }

  get functionProvenance() {
    return this._materializeFunctionProvenance();
  }

  set functionProvenance(value) {
    this._functionProvenanceMap = value;
    this._rawFunctionProvenance = null;
    this._functionProvenanceOverrides = null;
  }

  nameEvidence(addr) {
    if (!isCanonicalAddress(addr)) return null;
    const k = addr.toString();
    if (this.renames.size > 0 && this.renames.has(k)) {
      return { source: 'user', status: 'manual', manual: true, confirmed: false, confidence: null };
    }
    if (this._nameProvenanceMap !== null) return this._nameProvenanceMap.get(k) || null;
    if (this._nameProvenanceOverrides !== null) {
      const ov = this._nameProvenanceOverrides.get(k);
      if (ov !== undefined) return ov || null;
    }
    const i = this[nativeIndex] ? this[nativeIndex].exactRows(this.addrs).get(addr) ?? -1 : this._floor(this.addrs, addr);
    if (i < 0 || this.addrs[i] !== addr) return null;
    const p = this._rawNameProvenance ? this._rawNameProvenance[i] : null;
    return p ? { ...p } : DEFAULT_BINARY_SYMBOL_PROVENANCE;
  }

  functionEvidence(addr, hint = -1) {
    if (!isCanonicalAddress(addr)) return null;
    if (this._functionProvenanceMap !== null) return this._functionProvenanceMap.get(addr.toString()) || null;
    if (this._functionProvenanceOverrides !== null) {
      const ov = this._functionProvenanceOverrides.get(addr.toString());
      if (ov !== undefined) return ov || null;
    }
    const i = this._indexOrFloor(addr,hint);
    if (i < 0 || this.funcs[i] !== addr) return null;
    const p = this._rawFunctionProvenance ? this._rawFunctionProvenance[i] : null;
    return p ? { ...p } : this._defaultFuncProvenance;
  }

  /** DWARF 等から取得した関数プロトタイプをアドレスで引く。なければ null。 */
  functionPrototypeAt(addr) {
    const big = canonicalMetadataAddress(addr);
    if (big == null) return null;
    return this.funcPrototypes.get(big.toString()) || null;
  }

  /** DWARF struct/union 型定義を型名で引く。なければ null。 */
  dwarfTypeByName(name) {
    if (typeof name !== 'string' || !name) return null;
    const direct = this.dwarfTypes.get(name);
    if (direct) return direct;
    const stripped = name.replace(/^(?:const|volatile)\s+/g, '').replace(/^(?:struct|union|class)\s+/, '').trim();
    return stripped ? (this.dwarfTypes.get(stripped) || null) : null;
  }

  /** すべての DWARF struct/union 型定義を plain object で返す。空なら null。 */
  allDwarfTypes() {
    if (this.dwarfTypes.size === 0) return null;
    return Object.fromEntries(this.dwarfTypes.entries());
  }

  /** DWARF から取得した関数ごとの struct/union ポインタ型情報をアドレスで引く。なければ null。 */
  functionDwarfTypesAt(addr) {
    const big = canonicalMetadataAddress(addr);
    if (big == null) return null;
    return this.functionDwarfTypes.get(big.toString()) || null;
  }

  /** DWARF から取得したグローバル変数の型情報をアドレスで引く。なければ null。 */
  dwarfGlobalAt(addr) {
    const big = canonicalMetadataAddress(addr);
    if (big == null) return null;
    return this.dwarfGlobals.get(big.toString(16)) || null;
  }

  /** すべての DWARF グローバル変数型情報 Map を返す。空なら null。 */
  allDwarfGlobals() {
    if (this.dwarfGlobals.size === 0) return null;
    return this.dwarfGlobals;
  }

  get symbolCount() { return this.addrs ? this.addrs.length : 0; }
  get functionCount() { return this.funcs ? this.funcs.length : 0; }
  get hasNames() { return this.addrs ? this.addrs.length > 0 : false; }

  /** addr 以下で最も近いシンボルの添字。なければ -1。 */
  _floor(arr, addr) {
    if (this[nativeIndex]) return this[nativeIndex].bound(arr,addr,true)-1;
    let lo = 0, hi = arr.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= addr) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return best;
  }

  /** addr 以上で最初の添字。なければ arr.length。 */
  _lowerBound(arr, addr) {
    if (this[nativeIndex]) return this[nativeIndex].bound(arr,addr);
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < addr) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // REG-SYMBOL-INDEX (wasm-auto-recognition.test.mjs): a stale hint of
  // 0 for address 12 in [4,12,28] must yield a bound of 28, never 12.
  // Accept only the exact rightmost match that _floorFuncs would return.
  _indexOrFloor(addr, hint) {
    const funcs = this.funcs;
    if (Number.isInteger(hint) && hint >= 0 && hint < funcs.length &&
        funcs[hint] === addr && (hint+1 === funcs.length || funcs[hint+1] > addr)) return hint;
    return this._floorFuncs(addr);
  }

  /** this.funcs (BigUint64Array) 専用のモノモーフィック _floor。 */
  _floorFuncs(addr) {
    if (this[nativeIndex]) return this[nativeIndex].bound(this.funcs,addr,true)-1;
    const funcs = this.funcs;
    let lo = 0, hi = funcs.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (funcs[mid] <= addr) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return best;
  }

  /** this.funcs (BigUint64Array) 専用のモノモーフィック _lowerBound。 */
  _lowerBoundFuncs(addr) {
    if (this[nativeIndex]) return this[nativeIndex].bound(this.funcs,addr);
    const funcs = this.funcs;
    let lo = 0, hi = funcs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (funcs[mid] < addr) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // Display only. Retain the original ABI spelling for analysis and exports.
  setRecoveredFunctionNames(names) {
    if (!names.size && !this.recoveredNames.size) return;
    this.recoveredNames = new Map(names);
    this.gen = ++SymbolIndex.gen;
  }

  /** ちょうどそのアドレスに付いた名前。なければ null。 */
  exact(addr) {
    if (!isCanonicalAddress(addr)) return null;
    const mine = this.renames.size ? this.renames.get(addr.toString()) : null;
    if (mine) return { name: mine, addr, kind: SYM_DEFINED, mine: true };
    const recovered = this.recoveredNames.get(addr);
    if (recovered) return { name: recovered, addr, kind: SYM_DEFINED };
    return this.originalExact(addr);
  }

  originalExact(addr) {
    if (!isCanonicalAddress(addr)) return null;
    const i = this[nativeIndex] ? this[nativeIndex].exactRows(this.addrs).get(addr) ?? -1 : this._floor(this.addrs, addr);
    if (i < 0 || this.addrs[i] !== addr) return null;
    return { name: this.names[i], addr: this.addrs[i], kind: this.kinds[i] };
  }

  /**
   * そのアドレスを含む一番近い名前。`+0x1C` のような差も返す。
   * within を超えて離れているものは、無関係とみなして返さない。
   *
   * 重要: 関数境界を越えて前の関数の symbol を借りない。
   * stripped binary では次の関数に exact symbol が無いことが普通なので、これを
   * 許すと「別関数名+0x...」を現在関数の名前として表示してしまう。
   * Rename は元 symbol table に無い関数にも付くため、rename index も同時に検索する。
   */
  nearest(addr, within = 0x40000n) {
    if (!isCanonicalAddress(addr)) return null;
    const symbolIndex = this._floor(this.addrs, addr);
    const renameIndex = this._floor(this._renameAddrs, addr);

    const symbolAddr = symbolIndex >= 0 ? this.addrs[symbolIndex] : null;
    const renameAddr = renameIndex >= 0 ? this._renameAddrs[renameIndex] : null;

    let base = null;
    let name = null;
    let kind = SYM_DEFINED;
    let mine = false;

    /* Same-address rename wins over the original symbol. */
    if (renameAddr != null && (symbolAddr == null || renameAddr >= symbolAddr)) {
      base = renameAddr;
      name = this.renames.get(renameAddr.toString()) || null;
      mine = !!name;
    } else if (symbolAddr != null) {
      base = symbolAddr;
      name = this.recoveredNames.get(base) ?? this.names[symbolIndex];
      kind = this.kinds[symbolIndex];
    }

    if (base == null || !name) return null;

    /* Do not leak a label across executable-region boundaries or gaps. */
    if (this.functionRegions.length > 0 && addr !== base) {
      const baseRegion = this._functionRegion(base);
      const addrRegion = this._functionRegion(addr);
      if (baseRegion !== addrRegion) return null;
    }

    /* Do not leak a label from a previous function into an unnamed function,
       or past the declared/topology end of the containing function.
       Local labels/symbols inside the current function remain valid because their
       address is >= the current function start and < function end. */
    const fi = this._floorFuncs(addr);
    if (fi >= 0) {
      const functionStart = this.funcs[fi];
      if (base < functionStart) return null;
      const fnEnd = this._functionEnd(fi);
      if (fnEnd != null && addr >= fnEnd && base < fnEnd) return null;
    }

    const delta = addr - base;
    if (delta > within) return null;
    return { name, addr: base, kind, delta, mine };
  }

  /** 表示用: 「_foo」または「_foo+0x1C」。名前がなければ null。 */
  label(addr) {
    const s = this.nearest(addr);
    if (!s) return null;
    return s.delta === 0n ? s.name : s.name + '+0x' + s.delta.toString(16).toUpperCase();
  }

  /** ちょうどそのアドレスの名前だけ（分岐先の表示に使う）。 */
  nameAt(addr) {
    const e = this.exact(addr);
    return e ? e.name : null;
  }

  /** その名前が外へ公開されているか（エクスポートされているか）。 */
  isExported(index) { return !!(this.flags && this.flags[index]); }

  /** そのアドレスが関数の先頭かどうか。 */
  isFunctionStart(addr) {
    if (!isCanonicalAddress(addr)) return false;
    if (this[nativeIndex]) return this[nativeIndex].exactRows(this.funcs).has(addr);
    const i = this._floorFuncs(addr);
    return i >= 0 && this.funcs[i] === addr;
  }

  /** Function containment must never cross executable-region gaps. */
  setFunctionRegions(regions, bump = true) {
    const out = [];
    for (const region of regions || []) {
      if (!region || !region.exec || region.vmAddr == null || region.size == null) continue;
      try {
        const start = BigInt(region.vmAddr);
        const size = BigInt(region.size);
        if (size <= 0n) continue;
        out.push({ start, end: start + size, id: region.id ?? null });
      } catch { /* malformed/untrusted region metadata: ignore */ }
    }
    out.sort((a, b) => (
      a.start < b.start ? -1 : a.start > b.start ? 1
        : a.end > b.end ? -1 : a.end < b.end ? 1 : 0
    ));
    let maxEnd = 0n;
    for (let i = 0; i < out.length; i++) {
      if (out[i].end > maxEnd) maxEnd = out[i].end;
      out[i].maxEnd = maxEnd;
    }
    this.functionRegions = out;
    if (bump) this.gen = ++SymbolIndex.gen;
    return out.length;
  }

  _functionRegion(addr) {
    const rs = this.functionRegions;
    if (this[nativeIndex]) return this[nativeIndex].region(rs,addr);
    let lo = 0, hi = rs.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rs[mid].start <= addr) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (best < 0) return null;
    for (let j = best; j >= 0; j--) {
      if (rs[j].maxEnd <= addr) break; // No earlier band covers this label.
      if (addr < rs[j].end) return rs[j];
    }
    return null;
  }

  _functionEnd(index) {
    if (this[nativeIndex]) return this[nativeIndex].extents(this).values[5*index+1] || null;
    if (index < 0 || index >= this.funcs.length) return null;
    const start = this.funcs[index];
    const region = this._functionRegion(start);
    const cap = this.functionTopologyEnds.size ? (this.functionTopologyEnds.get(start.toString()) ?? null) : null;
    let declared = null;
    if (this.funcEnds && index < this.funcEnds.length) {
      const explicit = this.funcEnds[index];
      if (explicit != null && explicit > start && !(region && explicit > region.end)) declared = explicit;
    }
    if (declared == null && cap == null) return null;
    /* The declared/source extent is evidence; the effective bound is the
       intersection of that evidence with any installed split. */
    const effective = declared == null ? cap : (cap == null || declared < cap ? declared : cap);
    if (effective == null || effective <= start) return null;
    if (region && effective > region.end) return null;
    return effective;
  }

  /**
   * Raw declared/source function end, ignoring any effective split overlay.
   * Presentation and provenance read this; ownership reads `_functionEnd`. */
  declaredFunctionEnd(addr) {
    if (!isCanonicalAddress(addr)) return null;
    const i = this._floorFuncs(addr);
    if (i < 0 || this.funcs[i] !== addr) return null;
    if (!this.funcEnds || i >= this.funcEnds.length) return null;
    const explicit = this.funcEnds[i];
    if (explicit == null || explicit <= addr) return null;
    const region = this._functionRegion(addr);
    if (region && explicit > region.end) return null;
    return explicit;
  }

  /*
   * 解析ウィンドウ用の境界: addr より後ろにある既知の関数開始のうち一番近いもの。
   * これは関数 extent の主張ではない（#2458 の end 契約とは別物）。
   * 末尾関数など次が無い場合は null。
   */
  nextFunctionStart(addr) {
    if (!isCanonicalAddress(addr)) return null;
    const nextIndex = this._floorFuncs(addr) + 1;
    if (nextIndex >= this.funcs.length) return null;
    const next = this.funcs[nextIndex];
    if (next <= addr) return null;
    if (this.functionRegions.length) {
      const region = this._functionRegion(addr);
      if (!region || this._functionRegion(next) !== region) return null;
    }
    return next;
  }

  /**
   * 関数先頭から見て、窓を右から締める既知の境界（#464 ガード付き:
   * 別領域・非実行域・0x40000 超の彼方は境界とみなさない）。無ければ null。
   * extent の主張ではなく解析窓の境界だけの話。
   */
  _containmentBound(index, { allowRegionEnd = true } = {}) {
    if (index < 0 || index >= this.funcs.length) return null;
    const start = this.funcs[index];
    if (this[nativeIndex]) {
      const {rows,values}=this[nativeIndex].extents(this);
      const bound=values[5*index+3];
      const tail=rows[10*index+9];
      if (bound || !allowRegionEnd || tail<2) return bound || null;
      return tail===2 ? this.functionRegions[rows[10*index+8]-1].end : start+0x40000n;
    }
    const end = this._functionEnd(index);
    if (end != null) return end;
    const region = this.functionRegions.length ? this._functionRegion(start) : null;
    const next = index + 1 < this.funcs.length ? this.funcs[index + 1] : null;
    if (next != null) {
      if (this.functionRegions.length) {
        if (!region) return null;
        if (this._functionRegion(next) === region) {
          return (next > start && next - start <= 0x40000n) ? next : null;
        }
      } else {
        return (next > start && next - start <= 0x40000n) ? next : null;
      }
    }
    if (allowRegionEnd && region && region.end > start) {
      const cap = start + 0x40000n;
      return region.end < cap ? region.end : cap;
    }
    return null;
  }

  /**
   * DT_INIT/DT_FINI の loader contract が許可した section-backed analysis window。
   * exact function extent ではないため、exact start 以外の containment には使わない。
   */
  functionAnalysisWindow(addr, hint = -1) {
    if (!isCanonicalAddress(addr)) return null;
    const i = this._indexOrFloor(addr,hint);
    if (i < 0 || this.funcs[i] !== addr) return null;
    if (this._functionEnd(i) != null) return null;
    const provenance = this.functionEvidence(addr,i);
    const contracts = Array.isArray(provenance?.loaderEntryContracts)
      ? provenance.loaderEntryContracts.filter((value) => value === 'DT_INIT' || value === 'DT_FINI')
      : [];
    const window = provenance?.analysisWindow;
    if (!contracts.length || window?.kind !== 'elf-loader-entry-section') return null;
    let start, end;
    try { start = BigInt(window.start); end = BigInt(window.end); } catch { return null; }
    if (start !== addr || end <= start) return null;
    // A loader section end is only a ceiling. A nearer independently known
    // function start remains the stronger local boundary, so loader privilege
    // can never widen analysis across another function start.
    const containmentBound = this._containmentBound(i, { allowRegionEnd: false });
    if (containmentBound != null && containmentBound < end) end = containmentBound;
    if (end <= start) return null;
    const sectionIndex = window.sectionIndex == null ? null : Number(window.sectionIndex);
    if (sectionIndex != null && (!Number.isSafeInteger(sectionIndex) || sectionIndex < 0)) return null;
    if (this.functionRegions.length) {
      const region = this._functionRegion(start);
      if (!region || end > region.end) return null;
    }
    return {
      kind:'elf-loader-entry-section', start, end, sectionIndex,
      contracts:[...new Set(contracts)].sort(),
      provenance:typeof window.provenance === 'string' ? window.provenance : null,
    };
  }

  /** addr を含む関数の解析窓の右端（先頭でなくても、floor した関数の窓）。締める境界が無ければ null。 */
  functionWindowBound(addr, hint = -1) {
    if (!isCanonicalAddress(addr)) return null;
    const i = this._indexOrFloor(addr,hint);
    if (i < 0) return null;
    const start = this.funcs[i];
    const loaderWindow = addr === start ? this.functionAnalysisWindow(start,i) : null;
    const hasExplicitEndTable = !!(this.funcEnds && i < this.funcEnds.length);
    const bound = loaderWindow?.end ?? this._containmentBound(i, { allowRegionEnd: !hasExplicitEndTable });
    if (bound == null || addr >= bound) return null;
    if (this.functionRegions.length) {
      const startRegion = this._functionRegion(start);
      const addrRegion = this._functionRegion(addr);
      if (!startRegion || !addrRegion || startRegion !== addrRegion) return null;
    }
    return bound;
  }

  /**
   * REG-WINDOW-OVER-256K (tests/decompiler/large-function.test.mjs): a function
   * of 322 KB has no window under the guard of #464, so it could not be opened.
   * A gap between guessed starts can hide other functions. LC_FUNCTION_STARTS
   * lists every function of the image in order, so the entry after this one
   * bounds the window. This never claims an end.
   */
  largeFunctionWindowBound(addr) {
    const listed = (a) => {
      const evidence = this.functionEvidence(a);
      return evidence?.confirmed === true && evidence.source === 'function-starts';
    };
    if (!isCanonicalAddress(addr) || !this.isFunctionStart(addr) || this.functionWindowBound(addr) != null) return null;
    const next = this.nextFunctionStart(addr);
    return next != null && listed(addr) && listed(next) ? next : null;
  }

  /**
   * そのアドレスを含む関数の先頭（ containment ）。end（範囲の証明）は主張しない。
   *
   * functionAt は #2409 のとおり「範囲が未証明なら途中アドレスを返さない」。
   * でも「この命令がどの関数の中か」は範囲の証明がなくても安全に答えられる。
   * ルールは #2458 以前の窓（旧 _functionEnd の next-start 派生）と同一。
   * exact start は常に自身の所有。
   */
  functionStartAt(addr) {
    if (!isCanonicalAddress(addr)) return null;
    if (this[nativeIndex]) return this[nativeIndex].owner(this,addr,true);
    const i = this._floorFuncs(addr);
    if (i < 0) return null;
    const start = this.funcs[i];
    if (start === addr) return start;
    const addrRegion = this.functionRegions.length ? this._functionRegion(addr) : null;
    for (let j = i; j >= 0; j--) {
      const s = this.funcs[j];
      const explicitEnd = this._functionEnd(j);
      if (j === i) {
        const bound = this._containmentBound(j, { allowRegionEnd: false });
        if (bound != null && addr < bound) {
          if (!this.functionRegions.length || this._functionRegion(s) === addrRegion) return s;
        }
      } else if (explicitEnd != null && addr < explicitEnd) {
        if (!this.functionRegions.length || this._functionRegion(s) === addrRegion) return s;
      }
      if (addrRegion && s < addrRegion.start) break;
    }
    return null;
  }

  /** そのアドレスを含む関数の {start, end}。分からなければ null。 */
  functionAt(addr) {
    if (!isCanonicalAddress(addr)) return null;
    if (this[nativeIndex]) return this[nativeIndex].owner(this,addr,false);
    const i = this._floorFuncs(addr);
    if (i < 0) return null;
    const start = this.funcs[i];
    const end = this._functionEnd(i);
    if (addr === start) return { start, end, index: i };
    const addrRegion = this.functionRegions.length ? this._functionRegion(addr) : null;
    for (let j = i; j >= 0; j--) {
      const s = this.funcs[j];
      const e = j === i ? end : this._functionEnd(j);
      if (e != null && addr < e) {
        if (this.functionRegions.length) {
          const sr = this._functionRegion(s);
          if (!sr || !addrRegion || sr !== addrRegion) continue;
        }
        return { start: s, end: e, index: j };
      }
      if (addrRegion && s < addrRegion.start) break;
    }
    return null;
  }

  /** region 内の関数数を O(log N) で返す。region が null/undefined なら全関数数。 */
  functionCountIn(region) {
    // REG-FUNCTION-COUNT-NO-INDEX (tests/class-method-counts.test.mjs): without
    // a function index this threw, and the function list showed "検索できませんでした".
    // The answer is 0, as in functionCount.
    if (!this.funcs) return 0;
    if (!region) return this.funcs.length;
    if (region.vmAddr == null || region.size == null) return 0;
    const lo = BigInt(region.vmAddr);
    const size = BigInt(region.size);
    if (size <= 0n) return 0;
    const hi = lo + size;
    return this._lowerBoundFuncs(hi) - this._lowerBoundFuncs(lo);
  }

  /** 関数の一覧を作る。名前があれば付ける。region で範囲を絞る。 */
  functionList(region, max = 50000) {
    const resultMax = finiteListMax(max);
    const out = [];
    const lo = region ? BigInt(region.vmAddr) : 0n;
    const hi = region ? lo + BigInt(region.size) : null;
    const startIdx = region ? this._lowerBoundFuncs(lo) : 0;
    let symIdx = region ? this._lowerBound(this.addrs, lo) : 0;
    const addrs = this.addrs;
    const addrsLen = addrs.length;
    const hasRenames = this.renames.size > 0;
    for (let i = startIdx; i < this.funcs.length && out.length < resultMax; i++) {
      const a = this.funcs[i];
      if (hi != null && a >= hi) break;
      const trustedEnd = this._functionEnd(i);
      const end = trustedEnd != null && (hi == null || trustedEnd <= hi) ? trustedEnd : null;
      let name = hasRenames ? (this.renames.get(a.toString()) || null) : null;
      if (!name) {
        while (symIdx < addrsLen && addrs[symIdx] < a) symIdx++;
        while (symIdx + 1 < addrsLen && addrs[symIdx + 1] === a) symIdx++;
        if (symIdx < addrsLen && addrs[symIdx] === a) name = this.recoveredNames.get(a) ?? this.names[symIdx];
      }
      out.push({
        addr: a,
        name,
        size: end != null && end > a ? end - a : null,
      });
    }
    return out;
  }

  /** 名前つきシンボルの一覧（範囲つき、種類で絞れる）。 */
  symbolList({ region, kind, max = 50000 } = {}) {
    const resultMax = finiteListMax(max);
    const out = [];
    const lo = region ? BigInt(region.vmAddr) : null;
    const hi = region ? lo + BigInt(region.size) : null;
    const startIdx = lo != null ? this._lowerBound(this.addrs, lo) : 0;
    for (let i = startIdx; i < this.addrs.length && out.length < resultMax; i++) {
      const a = this.addrs[i];
      if (hi != null && a >= hi) break;
      if (kind != null && this.kinds[i] !== kind) continue;
      out.push({ addr: a, name: this.names[i], kind: this.kinds[i], exported: this.isExported(i) });
    }
    return out;
  }

  /**
   * 名前をあとから足す（Objective-C のクラス表から復元したものなど）。
   * アドレス順を保ったまま差し込む。同じアドレスに既に名前があればそちらを優先。
   *
   * @param {Array<{addr:BigInt,name:string}>} entries
   */
  addNames(entries, provenance = { source: 'metadata', confidence: 0.9, confirmed: true }) {
    if (!entries || !entries.length) return 0;
    const oldAddrs = this.addrs;
    const oldKinds = this.kinds;
    const oldFlags = this.flags;
    const oldNames = this.names;
    const oldLen = oldAddrs.length;
    const freshSet = new Set();
    const fresh = [];
    for (const e of entries) {
      if (!e || e.addr == null || !e.name) continue;
      const addr = canonicalMetadataAddress(e.addr);
      if (addr == null || freshSet.has(addr)) continue;
      const existingIdx = oldLen ? this._floor(oldAddrs, addr) : -1;
      if (existingIdx >= 0 && oldAddrs[existingIdx] === addr) continue;
      freshSet.add(addr);
      fresh.push({ addr, name: e.name, provenance: e.provenance });
    }
    if (!fresh.length) return 0;

    fresh.sort((a, b) => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
    const total = oldLen + fresh.length;
    const addrs = new BigUint64Array(total);
    const kinds = new Uint8Array(total);
    const flags = new Uint8Array(total);
    const names = new Array(total);
    let oi = 0, fi = 0, wi = 0;
    while (oi < oldLen && fi < fresh.length) {
      if (oldAddrs[oi] < fresh[fi].addr) {
        addrs[wi] = oldAddrs[oi]; kinds[wi] = oldKinds[oi]; names[wi] = oldNames[oi]; flags[wi] = oldFlags[oi] || 0;
        oi++;
      } else {
        addrs[wi] = fresh[fi].addr; kinds[wi] = SYM_DEFINED; names[wi] = fresh[fi].name; flags[wi] = 0;
        fi++;
      }
      wi++;
    }
    while (oi < oldLen) {
      addrs[wi] = oldAddrs[oi]; kinds[wi] = oldKinds[oi]; names[wi] = oldNames[oi]; flags[wi] = oldFlags[oi] || 0;
      oi++; wi++;
    }
    while (fi < fresh.length) {
      addrs[wi] = fresh[fi].addr; kinds[wi] = SYM_DEFINED; names[wi] = fresh[fi].name; flags[wi] = 0;
      fi++; wi++;
    }
    if (this._nameProvenanceMap === null && this._rawNameProvenance !== null) {
      this._materializeNameProvenance();
    }
    this.addrs = addrs; this.kinds = kinds; this.names = names; this.flags = flags;
    if (this._nameProvenanceMap !== null) {
      for (const e of fresh) this._nameProvenanceMap.set(e.addr.toString(), { ...provenance, ...(e.provenance || {}) });
    } else {
      if (this._nameProvenanceOverrides === null) this._nameProvenanceOverrides = new Map();
      for (const e of fresh) this._nameProvenanceOverrides.set(e.addr.toString(), { ...provenance, ...(e.provenance || {}) });
    }
    publishNameChanges(this, fresh.length <= NAME_CHANGE_LIMIT && oldAddrs instanceof BigUint64Array ? [...freshSet] : null);
    return fresh.length;
  }

  /**
   * 関数の先頭を足す。Objective-C のメソッドの実装アドレスは、
   * それ自体が確実な関数の先頭なので、切れ目の情報がないファイルで特に効く。
   */
  addFunctions(list, provenance = { source: 'metadata', confidence: 0.7, confirmed: false }) {
    if (!list || !list.length) return 0;
    const oldFuncs = this.funcs;
    const oldEnds = this.funcEnds;
    const oldLen = oldFuncs.length;
    // Scanner guesses cannot split an already-proven function body. Keep
    // independent confirmed metadata and explicit topology refinement separate.
    // Prefix maxima also cover overlapping source extents without a quadratic
    // candidate-by-function scan; unknown ends provide no exclusion evidence.
    const coveredEnds = [];
    let coveredEnd = 0n;
    if (provenance.source === 'heuristic' && provenance.confirmed !== true) {
      for (let i = 0; i < oldLen; i++) {
        const end = this._functionEnd(i);
        if (end != null && end > coveredEnd) coveredEnd = end;
        coveredEnds.push(coveredEnd);
      }
    }
    const freshSet = new Set();
    const fresh = [];
    for (const a of list) {
      if (a == null) continue;
      const addr = canonicalMetadataAddress(a);
      if (addr == null || freshSet.has(addr)) continue;
      const existingIdx = oldLen ? this._floor(oldFuncs, addr) : -1;
      if (existingIdx >= 0 && oldFuncs[existingIdx] === addr) continue;
      const owner = coveredEnds.length ? existingIdx : -1;
      if (owner >= 0 && addr < coveredEnds[owner]) continue;
      freshSet.add(addr); fresh.push(addr);
    }
    if (!fresh.length) return 0;
    fresh.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    const total = oldLen + fresh.length;
    const out = new BigUint64Array(total);
    const ends = new BigUint64Array(total);
    let hasExactEnd = false;
    let oi = 0, fi = 0, wi = 0;
    while (oi < oldLen && fi < fresh.length) {
      if (oldFuncs[oi] < fresh[fi]) {
        const start = oldFuncs[oi];
        out[wi] = start;
        const end = oldEnds && oi < oldEnds.length ? oldEnds[oi] : 0n;
        if (end > start) { ends[wi] = end; hasExactEnd = true; }
        oi++;
      } else {
        out[wi] = fresh[fi];
        fi++;
      }
      wi++;
    }
    while (oi < oldLen) {
      const start = oldFuncs[oi];
      out[wi] = start;
      const end = oldEnds && oi < oldEnds.length ? oldEnds[oi] : 0n;
      if (end > start) { ends[wi] = end; hasExactEnd = true; }
      oi++; wi++;
    }
    while (fi < fresh.length) {
      out[wi] = fresh[fi];
      fi++; wi++;
    }
    if (this._functionProvenanceMap === null && this._rawFunctionProvenance !== null) {
      this._materializeFunctionProvenance();
    }
    this.funcs = out;
    this.funcEnds = hasExactEnd ? ends : null;
    if (this._functionProvenanceMap !== null) {
      for (let i = 0; i < fresh.length; i++) this._functionProvenanceMap.set(fresh[i].toString(), { ...provenance });
    } else {
      if (this._functionProvenanceOverrides === null) this._functionProvenanceOverrides = new Map();
      for (let i = 0; i < fresh.length; i++) this._functionProvenanceOverrides.set(fresh[i].toString(), { ...provenance });
    }
    this.gen = ++SymbolIndex.gen;
    return fresh.length;
  }

  /**
   * Atomic append-only function-topology refinement (B1a).
   *
   * Adds starts that carry downstream semantic authority (a locally-defined
   * proven-noreturn callee's post-call continuation), and installs the matching
   * *effective* ownership split on each predecessor so an existing declared
   * extent cannot keep describing addresses after the new start. Existing
   * starts are never moved or deleted, duplicates are no-ops, and the raw
   * declared ends stay available through `funcEnds`/`declaredFunctionEnd`.
   *
   * One call is one topology transaction: it bumps `gen` and
   * `functionTopologyRevision` at most once, and a zero-addition call is a
   * complete no-op (no generation or revision change).
   */
  applyFunctionTopologyRefinement(additions, provenance = { source: 'noreturn-continuation-refinement', confidence: 0.6, confirmed: false }) {
    const list = Array.isArray(additions) ? additions : [];
    const oldFuncs = this.funcs;
    const oldEnds = this.funcEnds;
    const oldLen = oldFuncs.length;
    const freshSet = new Set();
    const canonical = [];
    for (const raw of list) {
      const value = raw && typeof raw === 'object' ? (raw.start ?? raw.address) : raw;
      const addr = canonicalMetadataAddress(value);
      if (addr == null || freshSet.has(addr)) continue;
      const existingIdx = oldLen ? this._floor(oldFuncs, addr) : -1;
      if (existingIdx >= 0 && oldFuncs[existingIdx] === addr) continue;
      freshSet.add(addr);
      canonical.push({ start: addr, raw });
    }
    if (!canonical.length) return { added: 0, revision: this.functionTopologyRevision };
    canonical.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));

    /* Compute predecessor effective bounds from the pre-refinement topology so
       the split is derived from the state the refinement proposal was built on. */
    const priorBounds = new Array(oldLen);
    const prefixMaxBound = new Array(oldLen);
    let maxBound = 0n;
    for (let i = 0; i < oldLen; i++) {
      const start = oldFuncs[i];
      const declared = this._functionEnd(i);
      const next = i + 1 < oldLen ? oldFuncs[i + 1] : null;
      const bound = declared != null ? declared : (next != null && next > start && next - start <= 0x40000n ? next : null);
      priorBounds[i] = bound;
      if (bound != null && bound > maxBound) maxBound = bound;
      prefixMaxBound[i] = maxBound;
    }

    for (const { start } of canonical) {
      for (let i = start > 0n && oldLen ? this._floor(oldFuncs, start - 1n) : -1; i >= 0; i--) {
        if (prefixMaxBound[i] <= start) break;
        const bound = priorBounds[i];
        if (bound != null && start < bound) {
          const predKey = oldFuncs[i].toString();
          const previous = this.functionTopologyEnds.get(predKey);
          if (previous == null || start < previous) this.functionTopologyEnds.set(predKey, start);
        }
      }
    }

    const total = oldLen + canonical.length;
    const out = new BigUint64Array(total);
    const ends = new BigUint64Array(total);
    let hasExactEnd = false;
    let oi = 0, ci = 0, wi = 0;
    while (oi < oldLen && ci < canonical.length) {
      if (oldFuncs[oi] < canonical[ci].start) {
        const start = oldFuncs[oi];
        out[wi] = start;
        const declared = oldEnds && oi < oldEnds.length ? oldEnds[oi] : 0n;
        if (declared > start) { ends[wi] = declared; hasExactEnd = true; }
        oi++;
      } else {
        out[wi] = canonical[ci].start;
        ci++;
      }
      wi++;
    }
    while (oi < oldLen) {
      const start = oldFuncs[oi];
      out[wi] = start;
      const declared = oldEnds && oi < oldEnds.length ? oldEnds[oi] : 0n;
      if (declared > start) { ends[wi] = declared; hasExactEnd = true; }
      oi++; wi++;
    }
    while (ci < canonical.length) {
      out[wi] = canonical[ci].start;
      ci++; wi++;
    }
    if (this._functionProvenanceMap === null && this._rawFunctionProvenance !== null) {
      this._materializeFunctionProvenance();
    }
    this.funcs = out;
    this.funcEnds = hasExactEnd ? ends : null;
    if (this._functionProvenanceMap !== null) {
      for (const { start, raw } of canonical) {
        const extra = raw && typeof raw === 'object' ? raw.provenance : null;
        this._functionProvenanceMap.set(start.toString(), { ...provenance, ...(extra || {}) });
      }
    } else {
      if (this._functionProvenanceOverrides === null) this._functionProvenanceOverrides = new Map();
      for (const { start, raw } of canonical) {
        const extra = raw && typeof raw === 'object' ? raw.provenance : null;
        this._functionProvenanceOverrides.set(start.toString(), { ...provenance, ...(extra || {}) });
      }
    }
    this.gen = ++SymbolIndex.gen;
    this.functionTopologyRevision += 1;
    return { added: canonical.length, revision: this.functionTopologyRevision };
  }

  /** Canonical digest of the current effective function-start set. */
  functionTopologyStartDigest() {
    let out = '';
    for (let i = 0; i < this.funcs.length; i++) out += this.funcs[i].toString(16) + ',';
    return out;
  }

  /** 推測で得た関数の先頭を取り込む（LC_FUNCTION_STARTS がないとき）。 */
  setGuessedFunctions(starts) {
    this.funcs = SymbolIndex.canonicalizeFunctionStarts(starts);
    this.funcEnds = null;
    this.functionTopologyEnds.clear();
    this._functionProvenanceMap = null;
    this._rawFunctionProvenance = null;
    this._functionProvenanceOverrides = null;
    this._defaultFuncProvenance = DEFAULT_GUESSED_FUNC_PROVENANCE;
    this.allSeedsExact = false;
    this.functionStartsComplete = false;
    this.functionStartsExact = false;
    this.functionDiscovery = {
      complete: false,
      capped: false,
      reasons: ['guessed-function-starts'],
    };
    this.guessed = true;
    this.gen = ++SymbolIndex.gen;
    this.functionTopologyRevision += 1;
  }
}

SymbolIndex.gen = 0;

/** 空の索引。ファイルを開く前や、Mach-O でないファイル用。 */
export const EMPTY_INDEX = new SymbolIndex();

// REG-WO5-DISCOVERY (tests/x86-64-analysis-completion.test.mjs): scanning
// 128 MiB of ARM64 text with 500 exact starts doubled peak RSS before the
// candidate cap could fire. Bound the input before worker or gap reads.
const EAGER_TEXT_LIMIT = 32n * 1024n * 1024n;

export function deferLargeDiscovery(symbols, regions, architecture, context) {
  if (!['arm64', 'arm64e', 'arm64_32'].includes(architecture)
      || symbols.allSeedsExact !== true || (symbols.functionCount || 0) < 500
      || regions.reduce((sum, r) => sum + BigInt(r.size), 0n) <= EAGER_TEXT_LIMIT) return false;

  const reasons = ['function-discovery-byte-budget'];
  // A stricter automatic request must preserve completed manual evidence.
  if (context.autoWasm && symbols.functionDiscovery?.complete === true) {
    throw Object.assign(new Error('Automatic function discovery incomplete'), {
      code:'FUNCTION_DISCOVERY_INCOMPLETE', discovery:symbols.functionDiscovery, reasons,
    });
  }
  // #10239 (x86-64-analysis-completion): retain the exact same stamp
  // across unchanged byte deferrals without claiming a scan was attempted.
  const prior = symbols.functionDiscovery;
  if (context.discoveryKey && prior?.discoveryKey === context.discoveryKey
      && (prior.autoWasm || !context.autoWasm) && prior.byteDeferred === true
      && prior.complete === false && symbols.functionStartsComplete === false) return true;
  symbols.functionStartsComplete = false;
  symbols.functionStartsCapped = true;
  symbols.functionDiscovery = {
    ...context, byteDeferred:true, complete:false, attempted:false, capped:true, reasons,
    regions:regions.map(r => ({ regionId:r.id, skipped:true, complete:false })),
  };
  return true;
}

// REG-X64-QUERY-REASONS (tests/x86-64-analysis-completion.test.mjs):
// keep region-qualified worker diagnostics through both query routes.
export function discoveryIncompleteReason(symbols) {
  const reasons = symbols?.functionDiscovery?.reasons;
  return (Array.isArray(reasons) && reasons.find(reason => typeof reason === 'string' && reason))
    || 'function-discovery-incomplete';
}
