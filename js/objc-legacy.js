import { objcIvarRangeWithinInstance } from './objc-ivar-layout.js';

/*
 * Objective-C のクラス表を読んで、関数に本当の名前を戻す。
 *
 * 配布用のアプリは自作の関数名を削ってあるので、関数一覧は sub_100123456 だらけになる。
 * ところが Objective-C のメソッドは、実行時にクラス名とメソッド名で探せる必要があるため、
 * **名前と実装アドレスの対応表がバイナリの中に必ず残っている**。これを読めば
 *
 *   sub_100123456  →  -[LoginViewController loginButtonTapped:]
 *
 * まで戻せる。「この関数はアプリの何をしているのか」に対する、いちばん強い答え。
 *
 * ここは読み取りだけを担当し、ファイルへの実際のアクセスは呼び出し側から
 * read(addr, len) として渡してもらう（worker でも node のテストでも動くように）。
 *
 * 読めなかったものは、いっさい名前を付けずに黙って飛ばす。
 * 表の形が想定と違うときに、でたらめな名前を付けるのがいちばん困るため。
 */

/* ── 構造体の中の位置（64 ビット） ────────────────────────── */

const PTR = 8;
const CLASS_ISA = 0;
const CLASS_SUPER = 8;          // class_t.superclass
const CLASS_DATA = 32;          // class_t.data — 下位ビットはフラグ
const RO_INSTANCE_SIZE = 8;     // class_ro_t.instanceSize
const RO_NAME = 24;             // class_ro_t.name
const RO_METHODS = 32;          // class_ro_t.baseMethods
const RO_IVARS = 48;            // class_ro_t.ivars ← ここが「フィールドの名前」の在り処
const RO_PROPS = 64;            // class_ro_t.baseProperties ← 宣言された名前と型
const RO_SIZE = 72;             // baseProperties まで読むのに必要な長さ
const CLASS_SIZE = 40;

const PROP_STRIDE = 16;         // property_t = name* + attributes*
const MAX_PROPS = 400;
const MAX_PROTOCOLS = 400;

const IVAR_STRIDE_MIN = 32;     // ivar_t = offset* + name* + type* + alignment + size
const MAX_IVARS = 400;

/* ── ポインタ幅（pointer ABI）────────────────────────────
 *
 * arm64_32（watchOS）は AArch64 命令セットのまま ILP32 ポインタ ABI を使う。
 * Mach-O のファイルクラスは 64 ビットでも、Objective-C ランタイム構造体の
 * ポインタは 4 バイトで、ポインタ表の 1 エントリも 4 バイトになる。
 *
 * ここを 8 バイト固定で読むと、正しい 1 エントリの __objc_classlist が
 * 「declared 0 件 + 4 バイト端数」になり、クラス・プロトコル・カテゴリが
 * 丸ごと消える（#8280）。明示された幅が最優先、無ければ宣言された
 * アーキテクチャ、どちらも無いときだけ LP64 を既定にする。宣言済みで
 * 未知の ABI は 8 バイトへ黙って広げず fail-closed にする。
 */
const OBJC_ARCH_POINTER_BYTES = new Map([
  ['arm64', 8], ['arm64e', 8], ['x86_64', 8], ['x86_64h', 8], ['ppc64', 8],
  ['arm64_32', 4], ['arm', 4], ['armv6', 4], ['armv7', 4], ['armv7s', 4], ['armv7k', 4],
  ['i386', 4], ['x86', 4], ['ppc', 4],
]);

export function resolveObjcPointerBytes(...sources) {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const raw = source.pointerBytes ?? source.pointerSize;
    if (raw == null) continue;
    return raw === 4 || raw === 8
      ? { bytes:raw, provenance:'explicit' }
      : { bytes:null, reason:'objc-pointer-abi-invalid' };
  }
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const architecture = source.architecture ?? source.arch ?? null;
    if (architecture == null || architecture === '') continue;
    const key = String(architecture).trim().toLowerCase();
    const bytes = OBJC_ARCH_POINTER_BYTES.get(key);
    return bytes == null
      ? { bytes:null, reason:'objc-pointer-abi-unsupported', architecture:key }
      : { bytes, provenance:'architecture', architecture:key };
  }
  return { bytes:PTR, provenance:'default-lp64' };
}

function pointerBytesOf(get) { return get?.pointerBytes === 4 ? 4 : PTR; }

// A pointer field inside an already-read structure is a native word: 4 bytes on
// ILP32, 8 on LP64. Wide reads must never span two 4-byte components.
function readWord(get, buffer, offset) {
  return pointerBytesOf(get) === 4 ? BigInt(u32(buffer, offset)) : u64(buffer, offset);
}

// Objective-C runtime structure layout for a native pointer width.
function legacyLayout(pointerBytes) {
  const ilp32 = pointerBytes === 4;
  return {
    pointerBytes,
    alignmentMask:~(BigInt(pointerBytes) - 1n),
    classIsa:0,
    classSuper:pointerBytes,
    classData:pointerBytes * 4,
    classSize:pointerBytes * 5,
    roInstanceSize:8,
    roName:ilp32 ? 16 : 24,
    roMethods:ilp32 ? 20 : 32,
    roProtocols:ilp32 ? 24 : 40,
    roIvars:ilp32 ? 28 : 48,
    roProps:ilp32 ? 36 : 64,
    roSize:ilp32 ? 40 : 72,
    propStride:ilp32 ? 8 : 16,
    ivarStrideMin:ilp32 ? 20 : 32,
    ivarTypeOffset:pointerBytes * 2,
    ivarSizeOffset:ilp32 ? 16 : 28,
  };
}

const REL_FLAG = 0x80000000;    // relative/small method entries
const DIRECT_SEL_FLAG = 0x40000000; // selector field points directly at cstring
const ENTSIZE_MASK = 0xfffc;
export function decodeMethodListHeader(rawEntsize) {
  const raw=Number(rawEntsize)>>>0;
  return { relative:!!(raw&REL_FLAG), directSelector:!!(raw&DIRECT_SEL_FLAG), stride:raw&ENTSIZE_MASK };
}

/**
 * Resolve the selector-address representation declared by a relative
 * method-list header. Indirect entries are never reinterpreted as
 * direct C strings when pointer resolution fails (#2392).
 */
export async function resolveRelativeMethodSelectorAddress(directSelector, nameTarget, dereference) {
  if (directSelector) return nameTarget;
  if (typeof dereference !== 'function') return null;
  try {
    const resolved = await dereference(nameTarget);
    return resolved == null ? null : BigInt(resolved);
  } catch {
    return null;
  }
}

const MAX_CLASSES = 20000;
const MAX_METHODS = 60000;
const MAX_NAME = 512;

/**
 * ポインタとして読む。
 *
 * iOS 15 以降のアプリは、ポインタをそのままの形では持っていない。
 * 起動時に dyld が埋める形（chained fixups）で書いてあって、1 個の 64 ビットが
 * こうなっている:
 *
 *     bit 63     … 1 なら「他のライブラリの記号を入れる」（bind）
 *     bit 51-62  … 次のポインタまでの距離
 *     bit 36-43  … アドレスの上位 8 ビット
 *     bit  0-35  … **イメージの先頭からの距離**（アドレスそのものではない）
 *
 * つまり下位 36 ビットを取り出しただけでは、イメージの先頭（ふつう 0x100000000）が
 * 抜け落ちる。0x1018a13a8 のつもりが 0x18a13a8 になり、そこには何も無いので
 * クラス表が 1 個も読めない。ここを取り違えると、このツールでいちばん効く
 * 「値の名前が残っている表」がまるごと失われる。
 *
 * @param {BigInt} v      その 8 バイトをそのまま読んだ値
 * @param {BigInt} [base] イメージの先頭（__TEXT の vmaddr）。無ければ足さない。
 */
export function sanitizePointer(v, base, pointerFormat = null) {
  if (typeof v !== 'bigint' || v === 0n) return null;
  const baseBig = base == null ? null : BigInt(base);
  const format = pointerFormat == null ? null : Number(pointerFormat);
  const composeTaggedOffset = (offset, high8) => {
    if (baseBig == null) return null;
    const baseTarget = baseBig + offset;
    if (baseTarget > 0xffffffffffffffffn) return null;
    if (high8 !== 0n && baseTarget > 0x00ffffffffffffffn) return null;
    return (baseTarget | (high8 << 56n)) & 0xffffffffffffffffn;
  };
  if (format === 2 || format === 6) {
    if (((v >> 63n) & 1n) !== 0n) return null;
    const target = v & 0xfffffffffn;
    if (target === 0n) return null;
    const high8 = (v >> 36n) & 0xffn;
    if (format === 6) return composeTaggedOffset(target, high8);
    return (target | (high8 << 56n)) & 0xffffffffffffffffn;
  }
  /* ARM64E chained fixup formats (dyld_chained_ptr_arm64e_*). They share auth /
     bind bit placement with each other, not with format 2/6: bind = bit 62,
     and an authenticated rebase carries a 32-bit runtime offset instead of a
     vmaddr. Formats 7/9/12 rebase by image offset; 1/10 carry a preferred
     vmaddr in target:43 + high8. Without this branch every arm64e metadata
     pointer collapsed to `null` (#2198). */
  if (format === 1 || format === 7 || format === 9 || format === 10 || format === 12) {
    const auth = ((v >> 63n) & 1n) !== 0n;
    if (((v >> 62n) & 1n) !== 0n) return null;    // bind ordinal, not an address
    if (auth) {
      // dyld chains "diversity+addr" authentication on bits 32..61 — no address.
      if (baseBig == null) return null;
      const offset = v & 0xffffffffn;
      if (offset === 0n) return null;
      const target = baseBig + offset;
      return target <= 0xffffffffffffffffn ? target : null;
    }
    const target = v & 0x7ffffffffffn;
    if (target === 0n) return null;
    const high8 = (v >> 43n) & 0xffn;
    if (format === 7 || format === 9 || format === 12) {
      return composeTaggedOffset(target, high8);
    }
    return (target | (high8 << 56n)) & 0xffffffffffffffffn;
  }
  if (format != null) return null;
  /* Some modern Mach-O metadata fields contain a bare image-relative offset
     without the chained-pointer next/high bits.  When the image base is known,
     a non-zero value below that base cannot be a valid in-image VM address;
     interpret it as the same image-relative form instead of trying to read
     page zero.  Plain legacy VM pointers remain unchanged because they are
     already >= base. */
  if (baseBig != null && v < baseBig) return baseBig + v;
  if (v < 0x0001000000000000n) return v;          // 素のポインタ（古い形式）
  const low = v & 0x0000000fffffffffn;
  if (low === 0n) return null;

  /*
   * 最上位ビットは「他のライブラリの記号を入れる」印（bind）。
   * そこに書いてあるのはアドレスではなく取り込み表の番号なので、
   * このファイルの中を指しているようには見えないなら、読めたことにしない。
   * （親クラスが NSObject のときにここへ来る。番号をアドレスと取り違えると、
   *   たまたま同じ値だった別のクラスを親として拾ってしまう。）
   */
  if (v & 0x8000000000000000n) {
    return (baseBig == null || low >= baseBig) ? low : null;
  }

  /*
   * 形式が 2 つある。target にアドレスそのものが入っているもの（DYLD_CHAINED_PTR_64）と、
   * イメージ先頭からの距離が入っているもの（同 _64_OFFSET）。
   * 距離のほうは必ずイメージ先頭より小さいので、そこで見分けられる。
   */
  if (baseBig != null && low < baseBig) return baseBig + low;
  return low;
}

function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function i32(b, o) { return u32(b, o) | 0; }
function u64(b, o) {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]);
  return v;
}

/**
 * read(addr, len) を、64 KiB ごとにまとめて読むように包む。
 * クラス表は飛び飛びに読むので、素直に呼ぶと往復が多くなりすぎる。
 */
function pagedBudgetInteger(value, fallback, min) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min) return value;
  return fallback;
}

/** @returns {any} */
export function pagedReader(read, pageBytes = 65536, maxPages = 96, options = {}) {
  pageBytes = pagedBudgetInteger(pageBytes, 65536, 1);
  maxPages = pagedBudgetInteger(maxPages, 96, 0);
  // バイト数上限の LRU キャッシュ（既定: 96 * 64KiB = 6 MiB）
  const maxBytes = pagedBudgetInteger(options?.maxBytes, maxPages * pageBytes, 0);
  const signal = options?.signal ?? null;
  const pageSizeBig = BigInt(pageBytes);
  // The I/O cache retains JS views returned by the asynchronous reader.
  // Index those views here to avoid a WASM call or byte copy per tiny read.
  const segments = new Map(); // BigInt start -> entry
  let oldest = null;
  let newest = null;
  let serial = 0n;
  let totalBytes = 0;
  const negatives = new Set(); // only exact failed read addresses
  const MAX_NEG_ENTRIES = 8192;
  const inflight = new Map(); // key -> Promise
  const MAX_DIRECT_CHUNKS = 1024;

  // REG-OBJC-CACHE-INDEX (tests/issue-bainary-L1-objc-io.test.mjs):
  // with an unmapped page start, [8,65536) must serve address 16 without
  // walking all 96 pages. Only unaligned or cross-page reads can satisfy
  // lookups missed by both exact and aligned keys. Fixed 4 KiB buckets
  // bound references for large reads even with one-byte I/O pages.
  const overlaps = new Map();
  const bucketBytes = 4096n;

  const unlink = (entry) => {
    if (entry.prev) entry.prev.next = entry.next;
    else oldest = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else newest = entry.prev;
  };

  const touchSegment = (entry) => {
    if (entry === newest) return;
    // An existing non-tail entry has a successor. New entries start unlinked.
    if (entry.next) unlink(entry);
    entry.prev = newest;
    entry.next = null;
    if (newest) newest.next = entry;
    else oldest = entry;
    newest = entry;
    if (entry.indexed) entry.order = ++serial;
  };

  const removeSegment = (entry) => {
    unlink(entry);
    segments.delete(entry.start);
    if (entry.indexed) {
      for (let key = entry.start / bucketBytes; key * bucketBytes < entry.end; key++) {
        const bucket = overlaps.get(key);
        bucket.delete(entry);
        if (!bucket.size) overlaps.delete(key);
      }
    }
    totalBytes -= entry.bytes.length;
  };

  const putSegment = (start, bytes) => {
    if (maxBytes <= 0 || !bytes || !bytes.length) return;
    if (bytes.length > maxBytes) return;
    const existing = segments.get(start);
    if (existing) {
      if (existing.bytes.length >= bytes.length) {
        touchSegment(existing);
        return;
      }
      removeSegment(existing);
    }
    while (totalBytes + bytes.length > maxBytes && segments.size > 0) {
      removeSegment(oldest);
    }
    const indexed = bytes.length > 1 && (bytes.length > pageBytes || start % pageSizeBig !== 0n);
    const entry = { start, end: start + BigInt(bytes.length), bytes, indexed, order: 0n, prev: null, next: null };
    segments.set(start, entry);
    if (indexed) {
      for (let key = start / bucketBytes; key * bucketBytes < entry.end; key++) {
        let bucket = overlaps.get(key);
        if (!bucket) {
          bucket = new Set();
          overlaps.set(key, bucket);
        }
        bucket.add(entry);
      }
    }
    touchSegment(entry);
    totalBytes += bytes.length;
  };

  const markNeg = (addr) => {
    if (maxBytes <= 0) return;
    negatives.delete(addr);
    if (negatives.size >= MAX_NEG_ENTRIES) negatives.delete(negatives.values().next().value);
    negatives.add(addr);
  };

  const isNegCached = (addr) => {
    if (!negatives.delete(addr)) return false;
    negatives.add(addr);
    return true;
  };

  const findCachedSlice = (addr, len, stopAtNul = false) => {
    if (maxBytes <= 0) return null;
    const primary = segments.get(addr) || segments.get(addr - addr % pageSizeBig);
    let entry = primary;
    if (!entry || addr >= entry.end) {
      const bucket = overlaps.get(addr / bucketBytes);
      if (!bucket) return null;
      // With [6,20) and [4,24) both covering 18, take the oldest complete
      // hit, else the longest partial (oldest on ties) without touching it.
      entry = null;
      let partial = null;
      for (const seg of bucket) {
        if (addr < seg.start || addr >= seg.end || (entry && entry.order < seg.order)) continue;
        const off = Number(addr - seg.start);
        if (off + len <= seg.bytes.length || (stopAtNul && seg.bytes.indexOf(0, off) !== -1)) {
          entry = seg;
        } else if (!partial || seg.end > partial.end || (seg.end === partial.end && seg.order < partial.order)) {
          partial = seg;
        }
      }
      if (!entry) return partial ? { partial: partial.bytes.subarray(Number(addr - partial.start)) } : null;
    }
    const off = Number(addr - entry.start);
    touchSegment(entry);
    if (off + len <= entry.bytes.length) return { hit: entry.bytes.subarray(off, off + len) };
    if (entry !== primary || (stopAtNul && entry.bytes.indexOf(0, off) !== -1)) return { hit: entry.bytes.subarray(off) };
    return { partial: entry.bytes.subarray(off) };
  };

  const readShared = (readAddr, readLen, cacheKey, allowNeg = true) => {
    if (signal?.aborted) return Promise.resolve(null);
    if (isNegCached(readAddr)) return Promise.resolve(null);
    const existing = inflight.get(cacheKey);
    if (existing) return existing;
    const promise = (async () => {
      try {
        if (signal?.aborted) return null;
        const buf = await read(readAddr, readLen);
        if (signal?.aborted) return null;
        if (buf && buf.length) {
          putSegment(readAddr, buf);
          return buf;
        }
        if (allowNeg) markNeg(readAddr);
        return null;
      } finally {
        inflight.delete(cacheKey);
      }
    })();
    inflight.set(cacheKey, promise);
    return promise;
  };

  const direct = async (addr, len, soft, initialPartial = null) => {
    if (signal?.aborted) return null;
    const isSoft = Boolean(soft);
    const stopAtNul = soft === true;
    let combined = null;
    let done = 0;
    let cursor = addr;
    if (initialPartial && initialPartial.length > 0) {
      if (initialPartial.length >= len) return initialPartial.subarray(0, len);
      if (stopAtNul && initialPartial.indexOf(0) !== -1) return initialPartial;
      combined = new Uint8Array(len);
      combined.set(initialPartial, 0);
      done = initialPartial.length;
      cursor = addr + BigInt(done);
    } else {
      const offInPage = Number(addr % pageSizeBig);
      const want = isSoft ? Math.max(len, pageBytes - offInPage) : Math.max(len, Math.min(pageBytes, pageBytes - offInPage || pageBytes));
      let got = await readShared(addr, want, `d:${addr.toString()}:${want}`, want === len);
      if (signal?.aborted) return null;
      if ((!got || !got.length) && want > len) {
        got = await readShared(addr, len, `d:${addr.toString()}:${len}`, true);
        if (signal?.aborted) return null;
      }
      if (!got || !got.length) return null;
      if (got.length >= len) return got.subarray(0, len);
      if (stopAtNul && got.indexOf(0) !== -1) return got;
      combined = new Uint8Array(len);
      done = got.length;
      combined.set(got, 0);
      cursor = addr + BigInt(done);
    }
    for (let steps = 1; done < len && steps < MAX_DIRECT_CHUNKS; steps++) {
      if (signal?.aborted) return null;
      const cached = findCachedSlice(cursor, len - done, stopAtNul);
      if (cached?.hit) {
        const take = Math.min(cached.hit.length, len - done);
        combined.set(cached.hit.subarray(0, take), done);
        done += take;
        cursor += BigInt(take);
        if (stopAtNul && combined.subarray(0, done).indexOf(0) !== -1) return combined.subarray(0, done);
        continue;
      }
      if (cached?.partial && cached.partial.length > 0) {
        const take = Math.min(cached.partial.length, len - done);
        combined.set(cached.partial.subarray(0, take), done);
        done += take;
        cursor += BigInt(take);
        if (stopAtNul && combined.subarray(0, done).indexOf(0) !== -1) return combined.subarray(0, done);
        continue;
      }
      const rem = len - done;
      const isPageAligned = (cursor % pageSizeBig) === 0n;
      const chunk = (isPageAligned && rem <= pageBytes)
        ? await readShared(cursor, pageBytes, `p:${cursor.toString()}`)
        : await readShared(cursor, rem, `d:${cursor.toString()}:${rem}`);
      if (signal?.aborted) return null;
      if (!chunk || !chunk.length) {
        return (isSoft && done > 0) ? combined.subarray(0, done) : null;
      }
      const take = Math.min(chunk.length, len - done);
      combined.set(chunk.subarray(0, take), done);
      done += take;
      cursor += BigInt(take);
      if (stopAtNul && combined.subarray(0, done).indexOf(0) !== -1) return combined.subarray(0, done);
    }
    if (done === len) {
      putSegment(addr, combined);
      return combined;
    }
    // Reached MAX_DIRECT_CHUNKS without hitting true EOF: fail closed rather than returning truncated data.
    return null;
  };

  return async function get(addr, len, soft) {
    if (signal?.aborted) return null;
    if (addr == null || !Number.isFinite(len) || len <= 0) return null;
    if (typeof addr === 'bigint') {
      if (addr < 0n) return null;
    } else if (typeof addr === 'number') {
      if (!Number.isSafeInteger(addr) || addr < 0) return null;
      addr = BigInt(addr);
    } else {
      return null;
    }
    const stopAtNul = soft === true;
    const cached = findCachedSlice(addr, len, stopAtNul);
    if (cached?.hit) return cached.hit;

    const page = (addr / pageSizeBig) * pageSizeBig;
    const off = Number(addr - page);
    if (off + len <= pageBytes) {
      if (!cached?.partial && !isNegCached(page)) {
        const buf = await readShared(page, pageBytes, `p:${page.toString()}`);
        if (signal?.aborted) return null;
        if (buf) {
          if (off + len <= buf.length) return buf.subarray(off, off + len);
          if (stopAtNul && off < buf.length && buf.indexOf(0, off) !== -1) return buf.subarray(off);
          if (off < buf.length) return direct(addr, len, soft, buf.subarray(off));
        }
      }
      return direct(addr, len, soft, cached?.partial || null);
    }
    return direct(addr, len, soft, cached?.partial || null);
  };
}

/** 0 で終わる文字列を読む。読めなければ null。 */
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

async function cstring(get, addr) {
  if (addr == null) return null;
  // 区画の端に置かれた名前も読めるように、短い読み取りも受け取る。
  // Objective-C identifiers/selectors are UTF-8, not ASCII-only (#2373).
  const buf = await get(addr, MAX_NAME, true);
  if (!buf || !buf.length) return null;
  const end = buf.indexOf(0);
  if (end <= 0) return null;
  try {
    const text = UTF8_FATAL_DECODER.decode(buf.subarray(0, end));
    return /[\u0000-\u001f\u007f]/u.test(text) ? null : text;
  } catch {
    return null;
  }
}

function newLegacyCompleteness(present, declared = 0) {
  return {
    present: !!present, declared, scanned: 0, parsed: 0, capped: false,
    unreadableSlots: 0, invalidEntries: 0, invalidIvars: 0, invalidProperties: 0, invalidProtocols: 0, incompleteMethodLists: 0,
    misalignedBytes: 0, sizeValid: true, reasons: [], complete: !present,
  };
}

function markLegacyPartial(status, reason, field = null) {
  if (!status) return;
  status.complete = false;
  if (field) status[field] = (status[field] || 0) + 1;
  if (reason && !status.reasons.includes(reason)) status.reasons.push(reason);
}


export function countObjcMethodTypeArgs(types) {
  if (typeof types !== 'string') return null;
  const s = types.trim();
  if (!s) return null;
  let i = 0;
  const n = s.length;
  const skipQualifiers = () => {
    while (i < n && 'rnNoORVAj'.includes(s[i])) i++;
  };
  const skipBalanced = (open, close) => {
    let depth = 0;
    let quote = false;
    while (i < n) {
      const ch = s[i++];
      if (ch === '"') quote = !quote;
      else if (!quote) {
        if (ch === open) depth++;
        else if (ch === close) {
          depth--;
          if (depth === 0) return true;
        }
      }
    }
    return false;
  };
  const skipOneType = () => {
    let ptrDepth = 0;
    for (;;) {
      skipQualifiers();
      if (i >= n) return false;
      const ch = s[i++];
      if (ch === '^') {
        ptrDepth += 1;
        if (ptrDepth > 256) return false;
        continue;
      }
      if ('cislqCISLQfdDBv*#:?'.includes(ch)) return true;
      if (ch === '@') {
        if (i < n && s[i] === '?') {
          i++;
          if (i < n && s[i] === '<') return skipBalanced('<', '>');
          return true;
        }
        if (i < n && s[i] === '"') {
          i++;
          while (i < n && s[i] !== '"') i++;
          if (i >= n) return false;
          i++;
          return true;
        }
        if (i < n && s[i] === '<') return skipBalanced('<', '>');
        return true;
      }
      if (ch === '{') { i--; return skipBalanced('{', '}'); }
      if (ch === '(') { i--; return skipBalanced('(', ')'); }
      if (ch === '[') { i--; return skipBalanced('[', ']'); }
      if (ch === 'b') {
        while (i < n && s[i] >= '0' && s[i] <= '9') i++;
        return true;
      }
      return false;
    }
  };
  const parsed = [];
  while (i < n) {
    const start = i;
    skipQualifiers();
    if (i >= n) return null;
    const head = s[i];
    if (!skipOneType()) return null;
    parsed.push(head === ':' && i === start + 1 ? ':' : s.slice(start, i));
    while (i < n && s[i] >= '0' && s[i] <= '9') i++;
  }
  return parsed;
}

export function validateObjcSelectorTypeArity(sel, types) {
  if (typeof sel !== 'string' || !sel) return { ok: false, reason: 'method-selector-invalid' };
  const parsed = countObjcMethodTypeArgs(types);
  if (parsed == null) return { ok: true, argCount: null };
  if (parsed.length < 3 || parsed[2] !== ':') {
    return { ok: false, reason: 'method-selector-arity-mismatch' };
  }
  let selArgs = 0;
  for (let i = 0; i < sel.length; i++) {
    if (sel.charCodeAt(i) === 58) selArgs++;
  }
  const typeArgs = parsed.length - 3;
  if (selArgs !== typeArgs) {
    return { ok: false, reason: 'method-selector-arity-mismatch', selArgs, typeArgs };
  }
  return { ok: true, argCount: selArgs };
}

export function filterSharedImpNames(entries = []) {
  const namesByAddr = new Map();
  for (const entry of entries) {
    if (!entry || entry.addr == null || !entry.name) continue;
    const key = BigInt(entry.addr).toString();
    let set = namesByAddr.get(key);
    if (!set) { set = new Set(); namesByAddr.set(key, set); }
    set.add(entry.name);
  }
  return entries.filter((entry) => {
    if (!entry || entry.addr == null || !entry.name) return false;
    const set = namesByAddr.get(BigInt(entry.addr).toString());
    return set && set.size === 1;
  });
}

export function isSuspiciousMethodImp(get, imp, proof = null) {
  if (imp == null || imp <= 0n) return { suspicious: true, reason: 'method-imp-unresolved' };
  if (get?.base != null && imp === get.base) return { suspicious: true, reason: 'method-imp-image-base' };
  const ranges = Array.isArray(get?.executableRanges) ? get.executableRanges : null;
  if (get?.requireFunctionStartProof === true && ranges && ranges.length > 0) {
    const isSectionStart = ranges.some((r) => r?.vmAddr != null && imp === BigInt(r.vmAddr));
    if (isSectionStart) {
      const proven = proof?.functionStartProven === true || get?.knownFunctionStarts?.has?.(imp.toString()) === true;
      if (!proven) return { suspicious: true, reason: 'method-imp-section-start-unproven' };
    }
  }
  return { suspicious: false, reason: null };
}

function cleanPointer(get, value) { return sanitizePointer(value, get.base, get.pointerFormat); }

async function pointer(get, addr) {
  const b = await get(addr, pointerBytesOf(get));
  return b ? cleanPointer(get, readWord(get, b, 0)) : null;
}

/**
 * メソッド一覧を読む。
 *
 * 形式が 2 つある。
 *   従来型: 1 件 24 バイト（名前・型・実装のポインタが 3 本）
 *   相対型: 1 件 12 バイト（それぞれの位置からの差で書く。iOS 14 以降はこちら）
 * 相対型の selector 表現は method-list header の directSelector flag が決める。
 * indirect form は selector-reference を 1 段たどれた場合だけ採用し、解決失敗時に
 * storage 自身を direct C string として読み替えない。
 */
async function readMethods(get, listAddr, out, className, prefix, budget, completeness = null) {
  if (listAddr == null) return;
  const head = await get(listAddr, 8);
  if (!head || head.length < 8) { markLegacyPartial(completeness, 'method-list-unreadable', 'incompleteMethodLists'); return; }
  const entsize = u32(head, 0);
  const count = u32(head, 4);
  if (!count) return;
  if (count > 20000) { markLegacyPartial(completeness, 'method-list-count-invalid', 'incompleteMethodLists'); return; }
  const { relative, directSelector, stride } = decodeMethodListHeader(entsize);
  // A non-relative entry is three native pointers; ILP32 therefore accepts the
  // 12-byte layout that a fixed 24-byte minimum rejected (#8280).
  const pointerBytes = pointerBytesOf(get);
  const entryWidth = relative ? 12 : pointerBytes * 3;
  if (stride < entryWidth) { markLegacyPartial(completeness, 'method-list-stride-invalid', 'incompleteMethodLists'); return; }

  let scanned = 0;
  for (let i = 0; i < count && out.length < budget; i++) {
    const entry = listAddr + 8n + BigInt(i) * BigInt(stride);
    const width = entryWidth;
    const b = await get(entry, width);
    if (!b || b.length < width) { markLegacyPartial(completeness, 'method-entry-unreadable', 'incompleteMethodLists'); return; }
    scanned++;

    let nameAddr = null;
    let typesAddr = null;
    let imp = null;
    if (relative) {
      const nameField = entry + 0n;
      const typesField = entry + 4n;
      const impField = entry + 8n;
      const nameOffset = i32(b, 0);
      const typesOffset = i32(b, 4);
      const impOffset = i32(b, 8);
      if (nameOffset === 0) {
        markLegacyPartial(completeness, 'method-selector-unresolved', 'incompleteMethodLists');
        continue;
      }
      if (impOffset === 0) {
        markLegacyPartial(completeness, 'method-imp-unresolved', 'incompleteMethodLists');
        continue;
      }
      const nameTarget = nameField + BigInt(nameOffset);
      typesAddr = typesOffset !== 0 ? typesField + BigInt(typesOffset) : null;
      imp = impField + BigInt(impOffset);
      nameAddr = await resolveRelativeMethodSelectorAddress(
        directSelector,
        nameTarget,
        (addr) => pointer(get, addr),
      );
      if (nameAddr == null) {
        markLegacyPartial(completeness, 'method-selector-unresolved', 'incompleteMethodLists');
        continue;
      }
    } else {
      nameAddr = cleanPointer(get, readWord(get, b, 0));
      typesAddr = cleanPointer(get, readWord(get, b, pointerBytes));
      imp = cleanPointer(get, readWord(get, b, pointerBytes * 2));
    }
    if (imp == null || imp <= 0n) { markLegacyPartial(completeness, 'method-imp-unresolved', 'incompleteMethodLists'); continue; }
    if (imp > 0xffffffffffffffffn) { markLegacyPartial(completeness, 'method-imp-out-of-range', 'incompleteMethodLists'); continue; }
    let implementationProven = !get.requireImplementationProof, implementationValidationReason = null;
    let proof = null;
    if (typeof get.validateImplementation === 'function') {
      try {
        proof = await get.validateImplementation(imp);
        implementationProven = proof === true || proof?.ok === true;
        if (!implementationProven) implementationValidationReason = proof?.reason || 'method-imp-not-executable';
      } catch {
        implementationProven = false;
        implementationValidationReason = 'method-imp-validation-error';
      }
    }
    const impCheck = isSuspiciousMethodImp(get, imp, proof);
    if (impCheck.suspicious) {
      implementationProven = false;
      implementationValidationReason = impCheck.reason;
      markLegacyPartial(completeness, impCheck.reason, 'incompleteMethodLists');
      continue;
    }
    if (get.requireImplementationProof && !implementationProven) {
      markLegacyPartial(completeness, implementationValidationReason || 'method-imp-unproven', 'incompleteMethodLists');
    }
    const sel = await cstring(get, nameAddr);
    if (!sel) { markLegacyPartial(completeness, 'method-selector-invalid', 'incompleteMethodLists'); continue; }
    const types = await cstring(get, typesAddr);
    if (get.strictSelectorArity === true) {
      const arityCheck = validateObjcSelectorTypeArity(sel, types);
      if (!arityCheck.ok) {
        markLegacyPartial(completeness, arityCheck.reason, 'incompleteMethodLists');
        continue;
      }
    }
    out.push({
      addr: imp,
      // REG-OBJC-IMP-XREF (ui-objc-references.test.mjs): the third field
      // of a relative method is a 32-bit displacement, even in an LP64 image.
      impField: entry + BigInt(relative ? 8 : pointerBytes * 2),
      name: prefix + '[' + className + ' ' + sel + ']',
      sel, kind: prefix, className, types, implementationProven, implementationValidationReason,
    });
  }
  if (scanned < count) markLegacyPartial(completeness, 'method-budget', 'incompleteMethodLists');
}

/* ── フィールド（ivar）──────────────────────────────────────
 *
 * ここがこのファイルでいちばん価値のある部分。
 *
 * Objective-C のクラスには、**メンバ変数の名前・型・位置**の表が必ず残っている。
 * これを読むと、逆アセンブルに出てくる
 *
 *     ldr w8, [x0, #0x20]
 *
 * が「self の _hp（4 バイトの整数）を読み込む」に変わる。
 * 「x0 + 0x20 の値」と言われても初心者には何のことか分からないが、
 * 「HP を読み込んでいる」なら誰にでも分かる。この差はとても大きい。
 */

/**
 * 型エンコーディング（"i" や "@\"NSString\"" など）を、意味の分かる形にする。
 * 読めなければ kind:'unknown'。適当な名前は付けない。
 */
export function decodeTypeEncoding(enc) {
  const s = String(enc || '').trim();
  if (!s) return { kind: 'unknown', enc: s };
  const c = s[0];
  switch (c) {
    case 'c': return { kind: 'int', bytes: 1, signed: true, enc: s };
    case 'C': return { kind: 'int', bytes: 1, signed: false, enc: s };
    case 'B': return { kind: 'bool', bytes: 1, enc: s };
    case 's': return { kind: 'int', bytes: 2, signed: true, enc: s };
    case 'S': return { kind: 'int', bytes: 2, signed: false, enc: s };
    case 'i': return { kind: 'int', bytes: 4, signed: true, enc: s };
    case 'I': return { kind: 'int', bytes: 4, signed: false, enc: s };
    case 'l': return { kind: 'int', bytes: 4, signed: true, enc: s };
    case 'L': return { kind: 'int', bytes: 4, signed: false, enc: s };
    case 'q': return { kind: 'int', bytes: 8, signed: true, enc: s };
    case 'Q': return { kind: 'int', bytes: 8, signed: false, enc: s };
    case 'f': return { kind: 'float', bytes: 4, enc: s };
    case 'd': return { kind: 'float', bytes: 8, enc: s };
    case '*': return { kind: 'cstring', bytes: 8, enc: s };
    case '#': return { kind: 'class', bytes: 8, enc: s };
    case ':': return { kind: 'selector', bytes: 8, enc: s };
    case '^': return { kind: 'pointer', bytes: 8, enc: s, to: s.slice(1) };
    case '{': {
      const name = /^\{([^=}]*)/.exec(s);
      return { kind: 'struct', enc: s, name: name ? name[1] : null };
    }
    case '[': return { kind: 'array', enc: s };
    case '@': {
      const m = /^@"([^"]+)"/.exec(s);
      if (m) return { kind: 'object', bytes: 8, enc: s, className: m[1] };
      if (s === '@?') return { kind: 'block', bytes: 8, enc: s };
      return { kind: 'object', bytes: 8, enc: s, className: null };
    }
    default: return { kind: 'unknown', enc: s };
  }
}

/** ivar のオフセットは、__objc_ivar に置かれた変数の中身。1 段たどって読む。 */
async function ivarOffset(get, slotAddr) {
  if (slotAddr == null) return null;
  const b = await get(slotAddr, 4);
  if (!b) return null;
  // 実体は 32 ビットだが、8 バイト確保されていることがある。下位 32 ビットを読む。
  const v = u32(b, 0);
  if (v > 0x100000) return null;              // クラスの大きさとしてありえない
  return v;
}

/** ivar_list_t を読む。読めない項目は黙って飛ばす。 */
async function readIvars(get, listAddr, instanceSize, completeness = null) {
  const out = [];
  if (listAddr == null) return out;
  const head = await get(listAddr, 8);
  if (!head) { markLegacyPartial(completeness, 'ivar-list-unreadable', 'invalidIvars'); return out; }
  const entsize = u32(head, 0);
  const count = u32(head, 4);
  if (!count) return out;
  if (count > MAX_IVARS) { markLegacyPartial(completeness, 'ivar-list-capped', 'invalidIvars'); return out; }
  const layout = legacyLayout(pointerBytesOf(get));
  const stride = entsize & 0xffff;
  if (stride < layout.ivarStrideMin) { markLegacyPartial(completeness, 'ivar-list-stride-invalid', 'invalidIvars'); return out; }

  for (let i = 0; i < count; i++) {
    const entry = listAddr + 8n + BigInt(i) * BigInt(stride);
    const b = await get(entry, layout.ivarStrideMin);
    if (!b) { markLegacyPartial(completeness, 'ivar-entry-unreadable', 'invalidIvars'); break; }
    /*
     * 位置そのものではなく「位置が書いてある場所」も覚えておく。
     *
     * いまの Objective-C は、フィールドの位置を命令に埋め込まない:
     *
     *     adrp x8, _OBJC_IVAR_$_SceneDelegate._window@PAGE
     *     ldr  w8, [x8, …]          ← ここに +0x20 が入っている
     *     ldr  x0, [x0, x8]         ← self の中を、その位置で読む
     *
     * 命令には `#0x20` がどこにも出てこないので、ずらし幅だけを見ていると
     * 「self の何を読んでいるか」が永久に分からない。分かるのは
     * **どの位置変数を読んだか**で、それはこのアドレスで引ける。
     */
    const offsetVar = cleanPointer(get, readWord(get, b, 0));
    const offset = await ivarOffset(get, offsetVar);
    const name = await cstring(get, cleanPointer(get, readWord(get, b, layout.pointerBytes)));
    if (!name) continue;                      // 名前が読めないものだけ採らない
    const typeEnc = await cstring(get, cleanPointer(get, readWord(get, b, layout.ivarTypeOffset)));
    const rawSize = u32(b, layout.ivarSizeOffset);
    const size = rawSize > 0 && rawSize <= 4096 ? rawSize : null;
    if (offset == null) {
      markLegacyPartial(completeness, 'ivar-offset-unresolved', 'invalidIvars');
    } else if (!objcIvarRangeWithinInstance(offset, rawSize > 0 ? rawSize : null, instanceSize)) {
      markLegacyPartial(completeness, 'ivar-layout-out-of-bounds', 'invalidIvars');
      continue;
    }
    out.push({
      name,
      offset,
      offsetVar,
      size,
      type: decodeTypeEncoding(typeEnc),
    });
  }
  out.sort((a, b2) => {
    if (a.offset == null) return b2.offset == null ? 0 : 1;
    if (b2.offset == null) return -1;
    return a.offset - b2.offset;
  });
  return out;
}

/* ── プロパティ（@property）────────────────────────────────
 *
 * ivar の表と並んで、クラスには **宣言されたプロパティ** の表も残っている。
 * これが効くのは、ivar だけでは分からないことが 2 つ分かるため。
 *
 *   1. 人が書いた名前そのもの。ivar は `_hp` だが、プロパティは `hp`。
 *      さらに `_a1` のように潰された ivar でも、プロパティ名は残ることがある。
 *   2. 宣言された型。ivar の型エンコーディングより詳しいことが多く、
 *      `@"NSNumber"` なのか `i` なのかがはっきりする。
 *
 * 属性の文字列は `Ti,N,V_hp` のような形で、
 *   T… 型エンコーディング / V… 裏で使っている ivar の名前 /
 *   R 読み取り専用 / N nonatomic / & strong / C copy / W weak / G,S 別名のアクセサ
 * が並ぶ。V があれば「プロパティ名 ↔ ivar」の対応がそのまま取れる。
 */

/** `Ti,N,V_hp` をほどく。読めないものは黙って飛ばす。 */
export function parsePropertyAttributes(attr) {
  const out = { type: null, ivar: null, readonly: false, weak: false, getter: null, setter: null };
  const s = String(attr || '');
  if (!s) return out;
  // 型エンコーディングにはカンマが入らない（構造体は {..} の中に入る）ので、
  // 素直に区切ってよい。ただし {} と "" の中の区切りは守る。
  const parts = [];
  let depth = 0, quote = false, cur = '';
  for (const ch of s) {
    if (ch === '"') quote = !quote;
    else if (!quote && (ch === '{' || ch === '(' || ch === '[')) depth++;
    else if (!quote && (ch === '}' || ch === ')' || ch === ']')) depth--;
    if (ch === ',' && depth === 0 && !quote) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) parts.push(cur);

  for (const p of parts) {
    const k = p[0];
    const v = p.slice(1);
    switch (k) {
      case 'T': out.type = v; break;
      case 'V': out.ivar = v; break;
      case 'R': out.readonly = true; break;
      case 'W': out.weak = true; break;
      case 'G': out.getter = v; break;
      case 'S': out.setter = v; break;
      default: break;
    }
  }
  return out;
}

/** property_list_t を読む。読めない項目は黙って飛ばす。 */
async function readProperties(get, listAddr, completeness = null, reasonPrefix = 'property') {
  const out = [];
  if (listAddr == null) return out;
  const head = await get(listAddr, 8);
  if (!head) { markLegacyPartial(completeness, `${reasonPrefix}-list-unreadable`, 'invalidProperties'); return out; }
  const entsize = u32(head, 0);
  const count = u32(head, 4);
  if (!count) return out;
  if (count > MAX_PROPS) { markLegacyPartial(completeness, `${reasonPrefix}-list-capped`, 'invalidProperties'); return out; }
  const layout = legacyLayout(pointerBytesOf(get));
  const stride = entsize & 0xffff;
  if (stride < layout.propStride) { markLegacyPartial(completeness, `${reasonPrefix}-list-stride-invalid`, 'invalidProperties'); return out; }

  for (let i = 0; i < count; i++) {
    const entry = listAddr + 8n + BigInt(i) * BigInt(stride);
    const b = await get(entry, layout.propStride);
    if (!b) { markLegacyPartial(completeness, `${reasonPrefix}-entry-unreadable`, 'invalidProperties'); break; }
    const name = await cstring(get, cleanPointer(get, readWord(get, b, 0)));
    if (!name) { markLegacyPartial(completeness, `${reasonPrefix}-name-invalid`, 'invalidProperties'); continue; }
    const attrText = await cstring(get, cleanPointer(get, readWord(get, b, layout.pointerBytes)));
    const attrs = parsePropertyAttributes(attrText);
    out.push({
      name,
      ivar: attrs.ivar,
      readonly: attrs.readonly,
      weak: attrs.weak,
      getter: attrs.getter || name,
      setter: attrs.setter || ('set' + name.charAt(0).toUpperCase() + name.slice(1) + ':'),
      type: attrs.type ? decodeTypeEncoding(attrs.type) : null,
      attributes: attrText || null,
    });
  }
  return out;
}

async function readProtocolList(get, listAddr, completeness = null) {
  const out = [];
  if (listAddr == null) return out;
  const pointerBytes = pointerBytesOf(get);
  const head = await get(listAddr, pointerBytes);
  if (!head || head.length < pointerBytes) { markLegacyPartial(completeness, 'protocol-list-unreadable', 'invalidProtocols'); return out; }
  const declared = readWord(get, head, 0);
  if (declared === 0n) return out;
  if (declared > BigInt(MAX_PROTOCOLS)) { markLegacyPartial(completeness, 'protocol-list-capped', 'invalidProtocols'); return out; }
  for (let i = 0; i < Number(declared); i++) {
    const slot = listAddr + BigInt(pointerBytes) + BigInt(i * pointerBytes);
    const raw = await get(slot, pointerBytes);
    if (!raw || raw.length < pointerBytes) { markLegacyPartial(completeness, 'protocol-entry-unreadable', 'invalidProtocols'); continue; }
    const address = cleanPointer(get, readWord(get, raw, 0));
    if (address == null) { markLegacyPartial(completeness, 'protocol-pointer-unresolved', 'invalidProtocols'); continue; }
    const nameCell = await get(address, pointerBytes * 2);
    const name = nameCell ? await cstring(get, cleanPointer(get, readWord(get, nameCell, pointerBytes))) : null;
    if (!name) { markLegacyPartial(completeness, 'protocol-name-invalid', 'invalidProtocols'); continue; }
    out.push({ name, address });
  }
  if (out.length !== Number(declared)) markLegacyPartial(completeness, 'protocol-list-incomplete', 'invalidProtocols');
  return out;
}

/** クラス 1 つぶん（インスタンスメソッドとクラスメソッドの両方）。 */
async function readClass(get, classAddr, out, seen, meta, completeness = null) {
  if (classAddr == null || seen.has(classAddr.toString())) return null;
  seen.add(classAddr.toString());

  const layout = legacyLayout(pointerBytesOf(get));
  const cls = await get(classAddr, layout.classSize);
  if (!cls || cls.length < layout.classSize) { markLegacyPartial(completeness, 'class-unreadable'); return null; }
  const roAddr = cleanPointer(get, readWord(get, cls, layout.classData) & layout.alignmentMask);
  if (roAddr == null) { markLegacyPartial(completeness, 'class-ro-unresolved'); return null; }
  /*
   * 短くても受け取る。baseProperties まで読めるとうれしいが、そこまで
   * 載っていない表もある。「プロパティが読めない」を理由にクラスごと
   * 捨ててしまうと、いちばん大事な ivar の名前まで失う。
   */
  const ro = await get(roAddr, layout.roSize, 'bytes');
  if (!ro || ro.length < layout.roIvars + layout.pointerBytes) { markLegacyPartial(completeness, 'class-ro-unreadable'); return null; }

  const name = await cstring(get, cleanPointer(get, readWord(get, ro, layout.roName)));
  if (!name) { markLegacyPartial(completeness, 'class-name-invalid'); return null; }

  const before = out.length;
  await readMethods(get, cleanPointer(get, readWord(get, ro, layout.roMethods)), out, name,
    meta ? '+' : '-', MAX_METHODS, completeness);
  const methods = out.slice(before);

  const info = {
    name,
    addr: classAddr,
    meta: !!meta,
    superAddr: cleanPointer(get, readWord(get, cls, layout.classSuper)),
    instanceSize: u32(ro, layout.roInstanceSize),
    methods,
    ivars: [],
    properties: [],
    classProperties: [],
  };

  // ivar とプロパティはインスタンス側にしかない（クラスメソッド側には持たせない）
  if (!meta) {
    try {
      info.ivars = await readIvars(get, cleanPointer(get, readWord(get, ro, layout.roIvars)), info.instanceSize, completeness);
    } catch { markLegacyPartial(completeness, 'ivar-read-error', 'invalidIvars'); info.ivars = []; }
    try {
      // 表が短くて baseProperties まで届かないことがある。届かなければ空のまま。
      if (ro.length >= layout.roProps + layout.pointerBytes) {
        info.properties = await readProperties(get, cleanPointer(get, readWord(get, ro, layout.roProps)), completeness);
      }
    } catch { markLegacyPartial(completeness, 'property-read-error', 'invalidProperties'); info.properties = []; }
    try {
      if (ro.length >= layout.roProtocols + layout.pointerBytes) {
        info.protocols = await readProtocolList(get, cleanPointer(get, readWord(get, ro, layout.roProtocols)), completeness);
      }
    } catch { markLegacyPartial(completeness, 'protocol-read-error', 'invalidProtocols'); info.protocols = []; }
  } else {
    try {
      if (ro.length >= layout.roProps + layout.pointerBytes) {
        info.classProperties = await readProperties(get, cleanPointer(get, readWord(get, ro, layout.roProps)), completeness, 'class-property');
      }
    } catch { markLegacyPartial(completeness, 'class-property-read-error', 'invalidProperties'); info.classProperties = []; }
  }

  // isa はメタクラス。そちらにクラスメソッド（+）が入っている。
  if (!meta) {
    const isa = cleanPointer(get, readWord(get, cls, layout.classIsa));
    if (isa != null) {
      const metaInfo = await readClass(get, isa, out, seen, true, completeness);
      if (metaInfo && metaInfo.methods) info.classMethods = metaInfo.methods;
      if (metaInfo && Array.isArray(metaInfo.classProperties) && metaInfo.classProperties.length) {
        info.classProperties = metaInfo.classProperties;
      }
    }
  }
  return info;
}

/**
 * __objc_classlist をたどって、クラスの一覧をまるごと作る。
 *
 * 返すのは「アプリがどんな部品でできているか」そのもの。
 * 関数を数万個並べる代わりに、この単位で見せるのがこのツールの入口になる。
 *
 * @param {function} read  async (addr:BigInt, len:number) => Uint8Array|null
 * @param {{vmAddr:BigInt, size:BigInt}} classList  __objc_classlist の範囲
 * @param {function} [onProgress]
 * @param {BigInt} [imageBase] イメージの先頭（__TEXT の vmaddr）。
 *   chained fixups のポインタを組み立てるのに要る。渡されなければ
 *   クラス表の位置から推定する（iOS のアプリは 4 GiB 境界に置かれる）。
 */
export async function buildObjcModel(read, classList, onProgress, imageBase = undefined, pointerFormat = undefined, options = {}) {
  const names = [];
  const classes = [];
  const seen = new Set();
  if (!classList || !classList.size) {
    const classesCompleteness = newLegacyCompleteness(false, 0);
    classesCompleteness.complete = true;
    return { classes, names, count: 0, completeness: { classes: classesCompleteness, complete: true } };
  }

  const pointerAbi = resolveObjcPointerBytes(options, classList);
  if (pointerAbi.bytes == null) {
    // A declared but unsupported pointer ABI must not be silently read as LP64.
    const classesCompleteness = newLegacyCompleteness(true, 0);
    classesCompleteness.complete = false;
    classesCompleteness.sizeValid = false;
    classesCompleteness.misalignedBytes = null;
    classesCompleteness.reasons.push(pointerAbi.reason);
    return { classes: [], names: [], count: 0, pointerBytes: null,
      pointerAbiReason: pointerAbi.reason,
      completeness: { classes: classesCompleteness, complete: false } };
  }
  const PTR = pointerAbi.bytes;
  const size = BigInt(classList.size);
  const sizeValid = size >= 0n && size <= BigInt(Number.MAX_SAFE_INTEGER);
  const declared = sizeValid ? Number(size / BigInt(PTR)) : 0;
  const classesCompleteness = newLegacyCompleteness(true, declared);
  classesCompleteness.sizeValid = sizeValid;
  classesCompleteness.misalignedBytes = sizeValid ? Number(size % BigInt(PTR)) : null;
  classesCompleteness.capped = declared > MAX_CLASSES;
  classesCompleteness.complete = sizeValid && classesCompleteness.misalignedBytes === 0 && !classesCompleteness.capped;
  if (!sizeValid) markLegacyPartial(classesCompleteness, 'class-list-size-invalid');
  if (classesCompleteness.misalignedBytes) markLegacyPartial(classesCompleteness, 'class-list-size-misaligned');
  if (classesCompleteness.capped) markLegacyPartial(classesCompleteness, 'class-budget');

  const classListVmAddr = BigInt(classList.vmAddr);
  const get = pagedReader(read, 65536, 96, { signal: options?.signal });
  get.pointerBytes = PTR;
  get.base = imageBase != null
    ? BigInt(imageBase)
    : (classListVmAddr / 0x100000000n) * 0x100000000n;
  get.pointerFormat = pointerFormat ?? classList.pointerFormat ?? classList.pointer_format ?? null;
  get.validateImplementation = typeof options.validateImplementation === 'function' ? options.validateImplementation : null;
  get.requireImplementationProof = options.requireImplementationProof === true;
  get.executableRanges = Array.isArray(options.executableRanges) ? options.executableRanges : null;
  get.knownFunctionStarts = options.knownFunctionStarts instanceof Set ? options.knownFunctionStarts : null;
  get.requireFunctionStartProof = options.requireFunctionStartProof === true;
  get.strictSelectorArity = options.strictSelectorArity === true;
  const total = Math.min(declared, MAX_CLASSES);

  for (let i = 0; i < total && names.length < MAX_METHODS; i++) {
    if (options?.signal?.aborted) {
      markLegacyPartial(classesCompleteness, 'cancelled');
      break;
    }
    if ((i & 63) === 0 && i > 0) {
      await new Promise((r) => setTimeout(r, 0));
      if (options?.signal?.aborted) {
        markLegacyPartial(classesCompleteness, 'cancelled');
        break;
      }
    }
    const slot = classListVmAddr + BigInt(i) * BigInt(PTR);
    let ptr;
    try { ptr = await pointer(get, slot); }
    catch { markLegacyPartial(classesCompleteness, 'class-slot-unreadable', 'unreadableSlots'); break; }
    classesCompleteness.scanned++;
    if (ptr == null) { markLegacyPartial(classesCompleteness, 'class-pointer-unresolved', 'invalidEntries'); continue; }
    try {
      const info = await readClass(get, ptr, names, seen, false, classesCompleteness);
      if (info) classes.push(info);
      else markLegacyPartial(classesCompleteness, 'class-invalid', 'invalidEntries');
    } catch { markLegacyPartial(classesCompleteness, 'class-parse-error', 'invalidEntries'); }
    if (onProgress && (i & 63) === 0) onProgress(total ? i / total : 1);
  }
  if (names.length >= MAX_METHODS && classesCompleteness.scanned < total) {
    markLegacyPartial(classesCompleteness, 'method-budget');
  }
  classesCompleteness.parsed = classes.length;
  if (classesCompleteness.scanned < total) markLegacyPartial(classesCompleteness, 'class-scan-incomplete');
  if (onProgress) onProgress(1);

  // 親クラスの名前を解決しておく（部品の系統が見えるようにする）
  const byAddr = new Map(classes.map((c) => [c.addr.toString(), c]));
  for (const c of classes) {
    const parent = c.superAddr != null ? byAddr.get(c.superAddr.toString()) : null;
    c.superName = parent ? parent.name : null;
  }
  return {
    classes, names, count: classes.length, pointerBytes: PTR,
    completeness: { classes: classesCompleteness, complete: classesCompleteness.complete === true },
  };
}

/**
 * 実装アドレス → 名前 の一覧だけが欲しいとき（既存の呼び出し元向け）。
 */
export async function buildObjcNames(read, classList, onProgress, imageBase, pointerFormat) {
  const model = await buildObjcModel(read, classList, onProgress, imageBase, pointerFormat);
  return { names: model.names, classes: model.count };
}
