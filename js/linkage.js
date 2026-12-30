/*
 * 外とのつながり — インポート・エクスポート・ライブラリ・グローバル変数。
 *
 * アプリの実行ファイルは、それ単体では動きません。画面を出すのも、通信するのも、
 * 暗号を計算するのも、iOS が用意したライブラリ（framework）を呼んで実現しています。
 *
 *   インポート（import）… このアプリが「外から借りている」関数
 *   エクスポート（export）… このアプリが「外へ貸している」名前
 *   ライブラリ（dylib）  … 借りに行く先の一覧（LC_LOAD_DYLIB）
 *
 * 何を借りているかを見るだけで、アプリが何をするものかが半分わかります。
 * 「SecItemAdd を借りている＝パスワードを保管している」といった具合です。
 *
 * グローバル変数（どこからでも触れる置き場）も、ここで扱います。
 */

import { SYM_STUB, SYM_POINTER } from './symbols.js';
import { readableName } from './rtti.js';

/* ── どの framework の関数かを名前から見当づける ────────────
   正確な対応表はバイナリの中になく（LC_LOAD_DYLIB は「借りる先の一覧」で、
   どの関数がどこから来たかまでは書かれていない）、ここは推測です。
   画面でも「推測」と分かるように出します。 */

const FRAMEWORK_HINTS = [
  [/^_?objc_|^_?class_|^_?sel_|^_?method_/, 'libobjc（Objective-C ランタイム）', 'objc'],
  [/^_?swift_|^_?\$s/, 'libswiftCore（Swift 標準ライブラリ）', 'swift'],
  [/^_?UI[A-Z]/, 'UIKit（画面の部品）', 'ui'],
  [/^_?NS[A-Z]/, 'Foundation（文字列・配列・日付など）', 'foundation'],
  [/^_?CF[A-Z]/, 'CoreFoundation（Foundation の基盤 API）', 'foundation'],
  [/^_?CG[A-Z]/, 'CoreGraphics（描画）', 'graphics'],
  [/^_?CA[A-Z]/, 'QuartzCore（アニメーション）', 'graphics'],
  [/^_?MTL|^_?GL|^_?gl[A-Z]/, 'Metal / OpenGL（3D 描画）', 'graphics'],
  [/^_?AV[A-Z]|^_?AudioUnit|^_?AudioQueue/, 'AVFoundation（音と動画）', 'media'],
  [/^_?Sec[A-Z]/, 'Security（キーチェーン・証明書）', 'secret'],
  [/^_?CC(Crypt|HmacInit|SHA|MD5|Digest)/, 'CommonCrypto（暗号・ハッシュ）', 'crypto'],
  [/^_?sqlite3_/, 'libsqlite3（データベース）', 'database'],
  [/^_?SK[A-Z]/, 'StoreKit（アプリ内課金）', 'purchase'],
  [/^_?GK[A-Z]/, 'GameKit（Game Center 連携）', 'game'],
  [/^_?CL[A-Z]/, 'CoreLocation（位置情報）', 'location'],
  [/^_?ASIdentifier|^_?AD[A-Z]|^_?ATTracking/, 'AdSupport / AppTrackingTransparency（広告・トラッキング管理）', 'ads'],
  [/^_?dispatch_|^_?pthread_/, 'libdispatch / pthread（並行処理）', 'concurrency'],
  [/^_?(malloc|free|calloc|realloc|memcpy|memset|strlen|strcmp|printf|open|read|write|close|socket|connect)$/, 'libSystem（C の基本関数）', 'system'],
  [/^_?os_log|^_?NSLog$/, 'os_log（ログ出力）', 'log'],
  [/^_?ptrace$|^_?sysctl$/, 'libSystem（デバッガ検出に使われることがある）', 'antidebug'],
];

// Malformed external bounds must not disable collection caps.
function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** その名前がどのライブラリのものか（推測）。 */
export function frameworkOf(name) {
  if (!name) return null;
  for (const [re, label, cat] of FRAMEWORK_HINTS) {
    if (re.test(name)) return { label, cat };
  }
  return null;
}

/**
 * このアプリが借りている関数の一覧。
 *
 * __stubs（中継地点）と __got（アドレスの箱）に名前が付いているものが、
 * そのまま「外から借りているもの」です。
 *
 * @param {object} symbols SymbolIndex
 * @param {object} program ProgramIndex（あれば呼ばれた回数も数える）
 */
export function importList(symbols, program, limit = 4000) {
  return importInventory(symbols, program, limit).imports;
}

// REG-IMPORT-LIMIT-LABEL (#4823 regression suite): retain the two bounded
// reads, but distinguish observed omissions and a potentially capped read
// from a complete in-budget listing. A saturated read need not have omitted
// rows; only the whole index count can rule out omissions at that boundary.
export function importInventory(symbols, program, limit = 4000) {
  if (!symbols || !symbols.symbolCount) return { imports: [], mayBeLimited: false };
  limit = finiteOr(limit, 4000);
  const seen = new Map();
  let mayBeLimited = limit <= 0;
  for (const kind of [SYM_STUB, SYM_POINTER]) {
    const rows = symbols.symbolList({ kind, max: limit });
    if (Number.isSafeInteger(limit) && rows.length === limit && rows.length < symbols.symbolCount) mayBeLimited = true;
    for (const s of rows) {
      const key = s.name;
      if (!seen.has(key)) {
        if (seen.size >= limit) { mayBeLimited = true; continue; }
        const fw = frameworkOf(s.name);
        seen.set(key, {
          name: s.name,
          readable: readableName(s.name),
          addr: s.addr,
          stub: kind === SYM_STUB,
          framework: fw ? fw.label : null,
          cat: fw ? fw.cat : null,
          calls: 0,
        });
      }
      const e = seen.get(key);
      if (!e) continue;
      if (program) e.calls += program.callCountOf(s.addr);
      if (kind === SYM_STUB) { e.addr = s.addr; e.stub = true; }
    }
  }
  const imports = Array.from(seen.values()).sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { imports, mayBeLimited };
}

/** 借りている先を framework ごとにまとめる（アプリの性格が見える）。 */
export function importsByFramework(imports) {
  const groups = new Map();
  for (const i of imports) {
    const key = i.framework || 'その他（分類不明）';
    if (!groups.has(key)) groups.set(key, { name: key, cat: i.cat, items: [], calls: 0 });
    const g = groups.get(key);
    g.items.push(i);
    g.calls += i.calls;
  }
  return Array.from(groups.values()).sort((a, b) => b.items.length - a.items.length);
}

/**
 * このアプリが外へ公開している名前。
 * ふつうのアプリ本体ではあまり多くありませんが、フレームワーク（.framework）の
 * 中身を開いたときは、ここがそのまま「使える API の一覧」になります。
 */
export function exportList(symbols, limit = 4000) {
  if (!symbols || !symbols.symbolCount) return [];
  limit = finiteOr(limit, 4000);
  const out = [];
  for (let i = 0; i < symbols.addrs.length && out.length < limit; i++) {
    if (symbols.kinds[i] !== 0) continue;
    if (!symbols.isExported(i)) continue;
    const name = symbols.names[i];
    if (!name) continue;
    out.push({ addr: symbols.addrs[i], name, readable: readableName(name) });
  }
  return out;
}

/* ── グローバル変数 ─────────────────────────────────────── */

// REG-ELF-DATA-GLOBALS: the global-variable scan used to accept only Mach-O
// section names (__data, __bss, ...). An ARM64 ELF with
// `int g_counter;` (STT_OBJECT g_counter @0x220438 in .bss) therefore had an
// empty Explorer > Data list, and the omnibox could not find g_counter. ELF
// and PE data sections are matched by their own names here. Mergeable string
// sections (.rodata.str*) and TLS sections (.tdata/.tbss, addressed through the
// thread pointer, not by VA) stay excluded, like Mach-O __cstring / __thread_*.
// Unnamed "hot" addresses are not taken from ELF .rodata* / PE .rdata: a
// linked ELF merges string literals into .rodata, so a string used twice would
// be listed as an off_ global. Named objects there (const tables) still are.
// Regression: tests/reg-elf-data-globals.test.mjs.
const ELF_PE_READONLY_DATA_SECTION_RE = /^(?:\.rodata(?:\..+)?|\.rdata(?:\$.+)?|CONST)$/i;
const MACHO_GLOBAL_DATA_SECTION_RE = /(?:^|,)(?:__data(?:_const)?|__bss|__common|__const|__cfstring|__objc_(?:ivar|const|data))$/;
const ELF_PE_GLOBAL_DATA_SECTION_RE = /^(?:\.data(?:\..+|\$.+)?|\.bss(?:\..+|\$.+)?|\.sdata(?:\..+)?|\.sbss(?:\..+)?|\.rodata(?!\.str\d+(?:\.|$))(?:\..+)?|\.rdata(?:\$.+)?|CONST|COMMON)$/i;

function toBigIntOrZero(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.trim() !== '') {
    try { return BigInt(value); } catch { return 0n; }
  }
  return 0n;
}

/** Whether a region's section can hold global variables. */
export function isGlobalDataSection(section) {
  const name = String(section || '');
  return MACHO_GLOBAL_DATA_SECTION_RE.test(name) || ELF_PE_GLOBAL_DATA_SECTION_RE.test(name);
}

/**
 * グローバル変数（どこからでも触れる置き場）を探す。
 *
 * 手がかりは 2 つ:
 *   1. データのセクション（__data / __bss / __const）に名前が付いているもの
 *   2. コードから何度も参照されているデータのアドレス
 *
 * 2 のほうは名前がなくても見つかります。「何度も読み書きされている置き場」は
 * たいていアプリの状態そのもの（所持金、ログイン状態、設定）です。
 *
 * @param {any} symbols SymbolIndex (symbolList / nameAt / renames)
 * @param {any} program ProgramIndex
 * @param {Array} regions
 * @param {{ limit?: number, referenceLimit?: number, minRefs?: number, namedOnly?: boolean, includeRefs?: boolean }} [opts]
 */
export function findGlobals(symbols, program, regions, opts) {
  const o = opts || {};
  const limit = finiteOr(o.limit || 300, 300);
  const minRefs = finiteOr(o.minRefs || 2, 2);
  const namedOnly = o.namedOnly === true;
  const includeRefs = o.includeRefs !== false;
  const graph = program?.graphCompleteness || null;
  const relationSupported = includeRefs && !!program && program.unsupported !== true && graph?.supported !== false;
  const relationComplete = relationSupported && (graph ? graph.refsComplete === true : program?.completeness?.complete !== false && !program?.refsCapped);
  const relationReason = relationSupported
    ? (relationComplete ? null : program?.queryIncompleteReason || graph?.reasons?.[0] || 'program-relations-partial')
    : (program ? 'unsupported-program-analysis' : 'program-relations-unavailable');
  // REG-GLOBAL-SLOTS: include hot Mach-O reference slots, without letting
  // imported pointer symbols displace named variables before ranking.
  const slotRegions = [];
  const dataRegions = (regions || []).filter((r) => {
    if (!r || r.exec) return false;
    if (r.mapped === false || r.unmapped === true) return false;
    if (r.read === false && r.write === false && r.exec === false) return false;
    const vmAddr = toBigIntOrZero(r.vmAddr ?? 0n);
    const spanSize = toBigIntOrZero(r.declaredSize ?? r.size ?? 0n);
    if (vmAddr < 0n || spanSize <= 0n) return false;
    if (/^__(?:got|objc_(?:classrefs|superrefs))$/.test(r.section)) slotRegions.push(r);
    return isGlobalDataSection(r.section);
  });

  const out = [];
  const seen = new Set();

  /* 1. 名前が付いているもの */
  if (symbols) {
    for (const r of dataRegions) {
      // REG-ELF-DATA-GLOBALS: zero-fill sections (.bss, __bss) have
      // size 0 (no file bytes) and declaredSize N; symbolList() bounds the
      // scan by `size`, so g_counter @0x220438 in a 4-byte .bss was never
      // listed by name. Scan the declared VA span instead.
      const span = { vmAddr: toBigIntOrZero(r.vmAddr), size: toBigIntOrZero(r.declaredSize ?? r.size ?? 0n) };
      const scanMax = Math.min(Number.MAX_SAFE_INTEGER, Math.max(50000, Math.floor(Math.max(0, limit)) * 10));
      for (const s of symbols.symbolList({ region: span, kind: 0, max: scanMax })) {
        // ELF ARM/AArch64 mapping symbols ($d, $x, $d.4, ...) mark code/data
        // boundaries; they are not variables.
        const rawName = (typeof symbols.nameAt === 'function' ? symbols.nameAt(s.addr) : null) || s.name;
        if (typeof rawName === 'string' && /^\$[adtx](?:\.|$)/.test(rawName)) continue;
        if (seen.has(s.addr.toString())) continue;
        seen.add(s.addr.toString());
        const refSites = relationSupported ? program.refSitesTo(s.addr, 8n, 200) : null;
        out.push({
          addr: s.addr, name: rawName, readable: readableName(rawName),
          region: r.name,
          refs: refSites ? refSites.length : null,
          refsComplete: refSites ? refSites.complete === true : false,
          relationSupported, relationComplete: refSites ? refSites.complete === true : false, relationReason,
          named: true,
        });
        if (out.length >= limit) break;
      }
      if (out.length >= limit) break;
    }
    // REG-ELF-DATA-GLOBALS (PR #10074 B-R2-3 / A->B-3): include user-renamed
    // addresses in data/BSS/rodata sections that had no original symbol table
    // entry, accepting either Map or plain-object renames consistently.
    const renameEntries = symbols.renames instanceof Map
      ? [...symbols.renames.entries()]
      : (symbols.renames && typeof symbols.renames === 'object' ? Object.entries(symbols.renames) : null);
    if (out.length < limit && renameEntries && renameEntries.length > 0 && dataRegions.length > 0) {
      const regionSpans = dataRegions.map((r) => {
        const lo = toBigIntOrZero(r.vmAddr);
        return { r, lo, hi: lo + toBigIntOrZero(r.declaredSize ?? r.size ?? 0n) };
      });
      for (const [addrKey, renameVal] of renameEntries) {
        if (out.length >= limit) break;
        const rawName = typeof renameVal === 'string' ? renameVal.trim() : '';
        if (!rawName || /^\$[adtx](?:\.|$)/.test(rawName)) continue;
        let addr = null;
        if (typeof addrKey === 'bigint') addr = addrKey >= 0n ? addrKey : null;
        else if (typeof addrKey === 'number') addr = Number.isSafeInteger(addrKey) && addrKey >= 0 ? BigInt(addrKey) : null;
        else if (typeof addrKey === 'string') {
          const trimmed = addrKey.trim();
          if (/^(?:0|[1-9][0-9]*|0[xX][0-9a-fA-F]+)$/.test(trimmed)) addr = BigInt(trimmed);
        }
        if (addr == null) continue;
        const key = addr.toString();
        if (seen.has(key)) continue;
        const owner = regionSpans.find((x) => addr >= x.lo && addr < x.hi);
        if (!owner) continue;
        seen.add(key);
        const refSites = relationSupported ? program.refSitesTo(addr, 8n, 200) : null;
        out.push({
          addr, name: rawName, readable: readableName(rawName),
          region: owner.r.name,
          refs: refSites ? refSites.length : null,
          refsComplete: refSites ? refSites.complete === true : false,
          relationSupported, relationComplete: refSites ? refSites.complete === true : false, relationReason,
          named: true,
        });
      }
    }
  }

  /* 2. よく参照されている名前なしの置き場 */
  // REG-ELF-DATA-GLOBALS (PR #10074 U27): namedOnly skips scanning program.refCount
  // (up to 2M refs) when callers only need named data symbols for search.
  const referenceLimit = Math.max(limit, finiteOr(o.referenceLimit, limit));
  if (!namedOnly && relationSupported && out.length < referenceLimit) {
    const hotRegions = dataRegions.filter((r) => !ELF_PE_READONLY_DATA_SECTION_RE.test(String(r.section || '')));
    // #10273 (reg-elf-data-globals): the Explorer can virtualize the longer
    // list of already counted references without doing per-name lookups for
    // thousands of symbols. Other callers keep their original row budget.
    // #10273: exclude named hits before truncating so duplicate hits cannot
    // hide the limit from Explorer (reg-elf-data-globals.test.mjs).
    const hot = hotDataAddresses(program, hotRegions.concat(slotRegions), referenceLimit - out.length, minRefs, seen);
    for (const h of hot) {
      out.push({
        addr: h.addr, name: null,
        readable: 'off_' + h.addr.toString(16).toUpperCase(),
        region: h.region, refs: h.refs, refsComplete:relationComplete,
        relationSupported:true, relationComplete, relationReason,
        named: false,
      });
    }
  }

  if (includeRefs) {
    out.sort((a, b) => Number(b.refs ?? -1) - Number(a.refs ?? -1));
  }
  Object.defineProperties(out, {
    relationSupported:{value:relationSupported,enumerable:false,configurable:true},
    relationComplete:{value:relationComplete,enumerable:false,configurable:true},
    relationReason:{value:relationReason,enumerable:false,configurable:true},
  });
  return out;
}

/** データ参照の多いアドレスを正確に数え上げる。 */
function hotDataAddresses(program, dataRegions, limit, minRefs, named) {
  const counts = new Map();
  // Regions are few; sorting lets us reject most non-data refs without allocating
  // per-reference objects. Unlike the old fixed-phase sampler, every xref counts.
  const ranges = dataRegions
    .map((r) => {
      const lo = toBigIntOrZero(r.vmAddr);
      return { r, lo, hi: lo + toBigIntOrZero(r.declaredSize ?? r.size ?? 0n) };
    })
    .filter((x) => x.hi > x.lo)
    .sort((a, b) => a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0);
  const inData = (addr) => {
    let lo = 0, hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const x = ranges[mid];
      if (addr < x.lo) hi = mid - 1;
      else if (addr >= x.hi) lo = mid + 1;
      else return x.r;
    }
    return null;
  };
  const n = program.refCount || 0;
  // #10273: refTo may materialize a view. Read it once for the whole scan.
  const targets = n > 0 ? program.refTo : null;
  for (let i = 0; i < n; i++) {
    const target = targets[i];
    if (target == null) continue;
    const r = inData(target);
    if (!r) continue;
    const key = target.toString();
    if (named.has(key)) continue;
    const hit = counts.get(key);
    if (hit) hit.refs++;
    else counts.set(key, { addr: target, refs: 1, region: r.name, complete: true });
  }
  return Array.from(counts.values())
    .filter((c) => c.refs >= minRefs)
    .sort((a, b) => b.refs - a.refs || (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0))
    .slice(0, limit);
}
