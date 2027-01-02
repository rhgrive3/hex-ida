// @ts-check
import {
  classifyOmnibox,
  COMMANDS,
  hasExplicitSymbolPrefix,
  hasNonAsciiText,
  matchGoalForQuery,
  rankSearchResults,
  scoreSearchMatch,
} from '../ai/interaction/omnibox.js';
import { isJa } from '../i18n.js';
import { presetLabelId } from '../goals.js';
import { compileGoal } from '../goalc.js';
import { addrHex } from '../format.js';
import { asmQueryShape, looksLikeHexBytes } from './query-shape.js';
import { fileBackedRegionForAddress, regionHasFileBackedBytesAt } from '../binary/region-lookup.js';
import { numberQuery } from './numeric-pattern.js';

export /** @param {any} compiled */
function isGoalCompilationUseful(compiled) {
  if (!compiled?.goal) return false;
  if (!(/** @type {any} */ (compiled)).goal.free) return true;
  if (compiled.confident) return true;
  const hasEntity = Array.isArray(compiled.entity?.terms) && compiled.entity.terms.length > 0;
  const hasActionOrEvent = Boolean(compiled.action || compiled.event);
  return hasEntity && hasActionOrEvent;
}

function clipNote(val) {
  const sVal = String(val || '').replace(/\s+/g, ' ').trim();
  if (sVal.length <= 44) return sVal;
  let end = 43;
  const c = sVal.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return sVal.slice(0, end) + '…';
}

function safeBigInt(val) {
  // #9993: stale history entries such as -1 or non-address radix strings
  // must not become navigable addresses (ux-omnibox-offset-and-selection).
  if (typeof val === 'bigint') return val >= 0n ? val : null;
  if (typeof val === 'number') return Number.isSafeInteger(val) && val >= 0 ? BigInt(val) : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

/**
 * Synchronous fast-path for empty/command/explicit-ai/quoted-string queries so
 * focus/input updates can render immediately without awaiting microtasks.
 */
export function buildOmniboxCandidatesSync(app, rawInput, deps = {}) {
  const raw = String(rawInput ?? '').trim();
  const intent = classifyOmnibox(rawInput);
  const ja = deps.ja ? Boolean(deps.ja()) : isJa();

  if (!raw || intent.kind === 'empty') {
    const out = [];
    const seen = new Set();
    const pushUnique = (entry) => {
      if (!entry || entry.addr == null || out.length >= 10) return;
      const big = safeBigInt(entry.addr);
      if (big == null) return;
      const key = big.toString();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ ...entry, addr: big });
    };
    const saved = deps.bookmarkListOf ? deps.bookmarkListOf(app) : [];
    for (const bm of saved.slice(0, 6)) {
      // #9993: format only valid keys and pass the same bigint we dispatch.
      const bmBig = safeBigInt(bm?.addr);
      if (bmBig == null) continue;
      pushUnique({
        kind: 'saved',
        badge: '★',
        title: bm.name || deps.bookmarkLabel?.(app, bmBig) || String(bm.addr),
        note: clipNote(bm.note),
        addr: bmBig,
      });
    }
    const recents = deps.recentNavEntries ? deps.recentNavEntries() : [];
    for (let i = recents.length - 1; i >= 0 && out.length < 10; i--) {
      const entry = recents[i];
      const a = entry?.addr ?? entry?.address ?? entry;
      const big = safeBigInt(a);
      if (big == null) continue;
      pushUnique({
        kind: 'recent',
        badge: '↺',
        title: entry?.label || entry?.name || deps.bookmarkLabel?.(app, big) || String(big),
        addr: big,
      });
    }
    return { items: out, autoSelectFirst: false, intent, syncHandled: true };
  }

  if (intent.kind === 'command') {
    const cq = String(intent.value || '').trim().toLowerCase();
    const classTreeCommand = {
      id: 'classtree',
      ja: 'クラスツリーを開く',
      en: 'Open class tree',
      match: /^(class-?tree|tree|クラスツリー|ツリー)$/i,
    };
    const availableCommands = deps.hasVirtualTree?.() ? [...COMMANDS, classTreeCommand] : COMMANDS;
    const cmdItems = [];
    for (const cmd of availableCommands) {
      if (
        !cq
        || cmd.id.toLowerCase().includes(cq)
        || cmd.ja.toLowerCase().includes(cq)
        || cmd.en.toLowerCase().includes(cq)
        || (typeof cmd.kw === 'string' && cmd.kw.toLowerCase().includes(cq))
        || cmd.match.test(intent.value)
      ) {
        cmdItems.push({
          kind: 'command',
          badge: '>',
          title: ja ? cmd.ja : cmd.en,
          subtitle: '>' + cmd.id,
          command: cmd.id,
        });
      }
    }
    if (!cmdItems.length) {
      cmdItems.push({
        kind: 'unknown-command',
        badge: '>',
        title: ja ? `不明なコマンド: >${intent.value}` : `Unknown command: >${intent.value}`,
        subtitle: ja ? 'コマンド' : 'Command',
        value: intent.value,
      });
    }
    return { items: cmdItems, autoSelectFirst: true, intent, syncHandled: true };
  }

  if (intent.kind === 'ai' && intent.explicit) {
    return {
      items: [{
        kind: 'ai-ask',
        badge: '?',
        title: ja ? `AI に聞く: ${intent.value}` : `Ask AI: ${intent.value}`,
        subtitle: ja ? 'AI' : 'AI',
        query: intent.value,
      }],
      autoSelectFirst: true,
      intent,
      syncHandled: true,
    };
  }

  if (intent.kind === 'invalid-address') {
    const msg = intent.reason === 'invalid-file-offset'
      ? (ja ? `不正なファイルオフセット形式です: ${raw}` : `Invalid file offset format: ${raw}`)
      : (ja ? `不正なアドレス形式です: ${raw}` : `Invalid address format: ${raw}`);
    return {
      items: [{
        kind: 'address-error',
        badge: '!',
        title: msg,
        subtitle: ja ? '入力エラー' : 'Invalid input',
        reason: intent.reason || 'invalid-hex',
        value: raw,
      }],
      autoSelectFirst: true,
      intent,
      syncHandled: true,
    };
  }

  if (intent.kind === 'file-offset') {
    const fileInfo = app?.store?.get?.('fileInfo') || null;
    if (!fileInfo) {
      return {
        items: [{
          kind: 'address-error',
          badge: '!',
          title: ja ? 'ファイルを開いてからオフセットへ移動してください。' : 'Open a file before jumping to a file offset',
          subtitle: ja ? 'ファイル未読込' : 'No file open',
          reason: 'no-file',
          value: raw,
        }],
        autoSelectFirst: true,
        intent,
        syncHandled: true,
      };
    }
    const offset = safeBigInt(intent.value);
    const fileSize = safeBigInt(fileInfo.size);
    if (offset == null || offset < 0n || (fileSize != null && offset >= fileSize)) {
      return {
        items: [{
          kind: 'address-error',
          badge: '!',
          title: ja ? `ファイル範囲外のオフセットです: ${intent.value}` : `File offset out of range: ${intent.value}`,
          subtitle: ja ? '範囲外' : 'Out of range',
          reason: 'out-of-range',
          value: raw,
        }],
        autoSelectFirst: true,
        intent,
        syncHandled: true,
      };
    }
    let va = null;
    try { va = safeBigInt(app?.image?.offsetToAddress?.(offset)); } catch { va = null; }
    if (va == null) {
      const regions = app?.store?.get?.('regions') || [];
      for (const r of regions) {
        if (!r || r.id === 'raw' || r.zerofill || r.fileOffset == null || r.vmAddr == null || r.size == null) continue;
        const rOff = safeBigInt(r.fileOffset);
        const rVm = safeBigInt(r.vmAddr);
        const rSz = safeBigInt(r.size);
        if (rOff != null && rVm != null && rSz != null && rSz > 0n && offset >= rOff && offset < rOff + rSz) {
          va = rVm + (offset - rOff);
          break;
        }
      }
    }
    if (va == null) {
      return {
        items: [{
          kind: 'address-error',
          badge: '!',
          title: ja
            ? `ファイルオフセット 0x${offset.toString(16).toUpperCase()} に対応する仮想アドレスがありません。`
            : `No virtual address maps to file offset 0x${offset.toString(16).toUpperCase()}`,
          subtitle: ja ? '変換不能' : 'Unmapped offset',
          reason: 'unmapped',
          value: raw,
        }],
        autoSelectFirst: true,
        intent,
        syncHandled: true,
      };
    }
    const offHex = '0x' + offset.toString(16).toUpperCase();
    const vaHex = '0x' + va.toString(16).toUpperCase();
    return {
      items: [{
        kind: 'file-offset',
        badge: '→',
        title: ja ? `ファイル ${offHex} → VA ${vaHex}` : `File ${offHex} → VA ${vaHex}`,
        subtitle: ja ? 'ファイルオフセット' : 'File offset',
        offset,
        addr: va,
      }],
      autoSelectFirst: true,
      intent,
      syncHandled: true,
    };
  }

  if (intent.kind === 'string') {
    return {
      items: [{
        kind: 'search-strings',
        badge: 'Aa',
        title: ja ? `文字列「${intent.value}」を探す` : `Find string "${intent.value}"`,
        subtitle: ja ? '文字列' : 'Strings',
        query: intent.value,
      }],
      autoSelectFirst: true,
      intent,
      syncHandled: true,
    };
  }

  return { items: [], autoSelectFirst: true, intent, syncHandled: false };
}

function decimalSearchAvailable(app, raw) {
  return Boolean(app?.store?.get?.('fileInfo')) && /^\d{1,20}$/.test(raw) && Boolean(numberQuery(raw));
}
function canJumpToMappedAddress(app, parsed) {
  return parsed != null && (regionHasFileBackedBytesAt(app?.store?.get?.('currentRegion'), parsed) ||
    Boolean(fileBackedRegionForAddress(app?.store?.get?.('regions'), parsed)));
}
export function decimalSearchIsDefault(app, raw, parseAddressInput) {
  if (!decimalSearchAvailable(app, raw)) return false;
  const addr = safeBigInt(parseAddressInput?.(app, raw, { allowBareSymbol: false }));
  return !canJumpToMappedAddress(app, addr);
}

/**
 * Unified candidate builder shared by Dropdown, Enter, and Go button.
 *
 * Priority order:
 *   1. Address
 *   2. Unique internal symbol unless the input is a whole preset label
 *   3. Preset goal (matchGoalForQuery)
 *   4. Compiled free-text goal (compileGoal when useful)
 *   5. Global search (functions, strings, external symbols, bookmarks)
 *      - External symbols without explicit prefix are candidates, not auto-jump.
 *      - Non-ASCII free text searches strings/goals rather than function literals only;
 *        0 hits yields a next-action item instead of a dead end.
 */
export async function buildOmniboxCandidates(app, rawInput, deps = {}) {
  const syncResult = buildOmniboxCandidatesSync(app, rawInput, deps);
  if (syncResult.syncHandled) return syncResult;

  const raw = String(rawInput ?? '').trim();
  const { intent } = syncResult;
  const ja = deps.ja ? Boolean(deps.ja()) : isJa();
  const hasFile = Boolean(app?.store?.get?.('fileInfo'));
  const signal = deps.signal;

  const out = [];
  const seenAddr = new Set();
  let hasPrimaryAction = false;

  const pushAddrItem = (entry) => {
    if (!entry || entry.addr == null || out.length >= 10) return false;
    const big = safeBigInt(entry.addr);
    if (big == null) return false;
    const key = big.toString();
    if (seenAddr.has(key)) return false;
    seenAddr.add(key);
    out.push({ ...entry, addr: big });
    return true;
  };

  // 1. Address
  const parsed = deps.parseAddressInput
    ? safeBigInt(deps.parseAddressInput(app, raw, { allowBareSymbol: false }))
    : null;
  const numeric = decimalSearchAvailable(app, raw)
    ? { kind: 'search-code', badge: '⌗', mode: 'num', query: raw,
      title: ja ? `「${raw}」を10進数として検索` : `Search for ${raw} as a decimal number`,
      subtitle: ja ? `10進アドレスに移動するには #${raw}` : `Jump to decimal address with #${raw}` }
    : null;
  const mapped = parsed != null && (!numeric || canJumpToMappedAddress(app, parsed));
  if (mapped) {
    const label = deps.bookmarkLabel ? deps.bookmarkLabel(app, parsed) : `0x${parsed.toString(16)}`;
    if (pushAddrItem({ kind: 'address', badge: '→', title: label, addr: parsed })) {
      hasPrimaryAction = true;
    }
  }
  if (numeric) {
    out.push(numeric);
    hasPrimaryAction = true;
  }

  // 1b. Byte pattern or instruction text: the code search answers it. Names
  // and strings never contain `C0 03 5F D6`, so "Search all" was a dead end.
  let codeSearch = null;
  if (hasFile && parsed == null && !numeric) {
    const hexBytes = looksLikeHexBytes(raw);
    const asmShape = hexBytes ? null : asmQueryShape(raw);
    if (hexBytes || asmShape) {
      codeSearch = {
        kind: 'search-code',
        badge: '⌗',
        mode: hexBytes ? 'hex' : 'asm',
        title: hexBytes
          ? (ja ? `バイト列「${raw}」をコードから検索` : `Search code for bytes "${raw}"`)
          : (ja ? `命令「${raw}」をコードから検索` : `Search code for instruction "${raw}"`),
        subtitle: hexBytes ? (ja ? 'バイト検索' : 'Byte search') : (ja ? '命令検索' : 'Instruction search'),
        query: raw,
      };
      if (hexBytes || asmShape === 'strong') {
        out.push(codeSearch);
        hasPrimaryAction = true;
      }
    }
  }

  // 2. Unique defined (internal) function symbol (or explicit symbol prefix)
  const fns = hasFile && typeof deps.matchingFunctionItems === 'function'
    ? await deps.matchingFunctionItems(app, raw, { limit: 1000, signal }) : null;
  if (signal?.aborted) return { items: [], autoSelectFirst: false, intent, syncHandled: false };
  const explicitPrefix = hasExplicitSymbolPrefix(raw);
  if (hasFile && parsed == null) {
    const exactInternal = deps.resolveUniqueExactSymbol
      ? deps.resolveUniqueExactSymbol(app, raw, { requireFunction: true, excludeExternal: true, functions: fns })
      : { addr: null, ambiguous: false };
    if (exactInternal?.addr != null) {
      const title = deps.functionName ? deps.functionName(app, exactInternal.addr) : raw;
      if (pushAddrItem({ kind: 'function', badge: 'ƒ', title, addr: exactInternal.addr, exactInternal: true })) {
        hasPrimaryAction = true;
      }
    } else if (explicitPrefix) {
      const exactAny = deps.resolveUniqueExactSymbol
        ? deps.resolveUniqueExactSymbol(app, raw, { requireFunction: false, excludeExternal: false })
        : { addr: null, ambiguous: false };
      const symAddr = exactAny?.addr ?? (!exactAny?.ambiguous && deps.symbolAddress ? deps.symbolAddress(app, raw) : null);
      if (symAddr != null) {
        let isFn = true;
        if (exactAny?.isFunction === false || exactAny?.kind === 'data') {
          isFn = false;
        } else if (typeof deps.isExternalSymbolAddr === 'function' && deps.isExternalSymbolAddr(app, symAddr)) {
          isFn = true;
        } else if (typeof deps.isFunctionStart === 'function') {
          isFn = Boolean(deps.isFunctionStart(app, symAddr));
        } else if (typeof deps.resolveUniqueExactSymbol === 'function') {
          const fnExact = deps.resolveUniqueExactSymbol(app, raw, { requireFunction: true, excludeExternal: false });
          if (fnExact && fnExact.addr == null && !fnExact.ambiguous) {
            isFn = Boolean(app?.symbols?.isFunction?.(symAddr) ?? app?.symbols?.functionAt?.(symAddr));
          }
        } else if (typeof app?.symbols?.isFunction === 'function') {
          isFn = Boolean(app.symbols.isFunction(symAddr));
        }
        const item = isFn
          ? { kind: 'function', badge: 'ƒ', title: deps.functionName ? deps.functionName(app, symAddr) : raw, addr: symAddr, explicitSymbol: true }
          : { kind: 'data', badge: '◆', title: raw, subtitle: ja ? 'データ' : 'Data', addr: symAddr, explicitSymbol: true };
        if (pushAddrItem(item)) {
          hasPrimaryAction = true;
        }
      }
    }
  }

  // 3. Preset goal (matchGoalForQuery)
  let goalMatch = null;
  if (hasFile && parsed == null) {
    goalMatch = matchGoalForQuery(raw, ja);
    if (goalMatch) {
      // REG-GOAL-LABEL (tests/ux-review-55-search-relevance.test.mjs):
      // A bare label such as HP names both actions. Keep the exact function
      // second, but never displace an explicit symbol, code search or address.
      const labelFirst = out[0]?.exactInternal && !explicitPrefix && presetLabelId(raw) === goalMatch.id;
      out.splice(labelFirst ? 0 : out.length, 0, {
        kind: 'investigate',
        badge: '◎',
        title: goalMatch.actionLabel,
        subtitle: ja ? '目的' : 'Goal',
        query: raw,
        goal: goalMatch.goal,
      });
      hasPrimaryAction = true;
    }
  }

  // 4. Compiled free-text goal (compileGoal)
  if (hasFile && parsed == null && !goalMatch) {
    const compiled = compileGoal(raw);
    if (isGoalCompilationUseful(compiled)) {
      out.push({
        kind: 'investigate',
        badge: '◎',
        title: ja ? `「${raw}」を自動解析で探す` : `Auto-investigate "${raw}"`,
        subtitle: ja ? '自動解析' : 'Auto',
        query: raw,
        goal: (/** @type {any} */ (compiled)).goal,
      });
      hasPrimaryAction = true;
    }
  }

  // 5. Global search across bookmarks, functions, external symbols, and strings
  const bookmarkHits = [];
  const paddedBookmarkHits = [];
  const ql = raw.toLowerCase();
  // The dropdown displays a zero-padded ID. Keep compact matches as well.
  const paddedQuery = /^(?:0?x)?0[0-9a-f]*$/.test(ql);
  const bookmarks = deps.bookmarkListOf ? deps.bookmarkListOf(app) : [];
  for (const bm of bookmarks) {
    const bmBig = safeBigInt(bm?.addr);
    if (bmBig == null) continue;
    const tags = Array.isArray(bm?.tags) ? bm.tags.join(' ') : String(bm?.tag || '');
    const addrStr = '0x' + bmBig.toString(16);
    const hay = [bm?.name, bm?.note, tags, addrStr].filter(Boolean).join(' ').toLowerCase();
    const direct = hay.includes(ql);
    if (direct || (paddedQuery && addrHex(bmBig).toLowerCase().includes(ql))) {
      const hits = direct ? bookmarkHits : paddedBookmarkHits;
      hits.push({
        kind: 'saved',
        badge: '★',
        title: bm.name || deps.bookmarkLabel?.(app, bmBig) || addrStr,
        note: clipNote(bm.note),
        addr: bmBig,
      });
    }
  }

  const fnHits = [];
  const extHits = [];
  // REG-INFERRED-NAMES (tests/ui/inferred-names.test.mjs): "coin" is in about
  // 100 inferred names of bainary-test and in 60 texts. Counted as functions,
  // they hid the texts, so an inferred name is a hit of its own, after others.
  const inferredHits = [];
  if (fns) {
    const len = Number(fns?.length || 0);
    const rawFns = [];
    for (let i = 0; i < len; i++) {
      const item = Array.isArray(fns) ? fns[i] : fns.itemAt?.(i);
      if (item?.addr != null) {
        const name = item.name || deps.functionName?.(app, item.addr) || String(item.addr);
        if (item.inferred) {
          inferredHits.push({ kind: 'function', badge: '', title: name, note: (ja ? '推定 ' : 'Inferred ') + item.inferred, addr: item.addr });
          continue;
        }
        rawFns.push({ name, addr: item.addr, score: scoreSearchMatch(name, raw) });
      }
    }
    const rankedFns = rankSearchResults(rawFns, raw, (it) => it.name);
    const orderedFns = rankedFns.length ? rankedFns : rawFns;
    for (const item of orderedFns) {
      const isExt = deps.isExternalSymbolAddr ? deps.isExternalSymbolAddr(app, item.addr) : false;
      if (isExt) {
        extHits.push({
          kind: 'external',
          badge: '↗',
          title: item.name,
          subtitle: ja ? '外部' : 'External',
          addr: item.addr,
          query: raw,
        });
      } else {
        fnHits.push({
          kind: 'function',
          badge: '',
          title: item.name,
          addr: item.addr,
          score: Number(item.score) || 0,
        });
      }
    }
  }

  if (hasFile && typeof deps.externalItems === 'function') {
    const extItems = deps.externalItems(app, raw) || [];
    for (const item of extItems.slice(0, 10)) {
      extHits.push({
        kind: 'external',
        badge: '↗',
        title: item.name,
        subtitle: item.meta || (ja ? '外部' : 'External'),
        addr: item.addr ?? null,
        query: raw,
      });
    }
  }

  // REG-ELF-DATA-GLOBALS: named global variables (e.g. `g_counter` in .bss)
  // used to have no omnibox route at all: only functions, external symbols,
  // strings and bookmarks were searched, so typing a variable name offered
  // "Search all" into the Functions list, which cannot contain it.
  const dataHits = [];
  if (hasFile && typeof deps.dataItems === 'function' && raw) {
    const items = deps.dataItems(app, raw) || [];
    const rawData = [];
    for (const item of items) {
      if (item?.addr == null || !item.name || item.kind !== 'global' || item.named === false) continue;
      rawData.push({ name: String(item.name), addr: item.addr, meta: item.meta || '' });
    }
    const rankedData = rankSearchResults(rawData, raw, (it) => it.name);
    for (const item of rankedData.slice(0, 10)) {
      dataHits.push({
        kind: 'data',
        badge: '◆',
        title: item.name,
        subtitle: ja ? 'データ' : 'Data',
        addr: item.addr,
      });
    }
  }

  const nonAscii = hasNonAsciiText(raw);
  let stringHits = [];
  // True when the string index has not covered the whole file yet: a miss
  // here is then not a real miss, so "Search all" opens the Strings list,
  // which keeps scanning.
  let stringsIncomplete = false;
  // REG-GOAL-STRINGS (tests/ui/omnibox-goal-strings.test.mjs): "coin" named a
  // preset, so the list held that one row, although 60 texts contain the word.
  const onlyGoal = out.length > 0 && out.every((item) => item.kind === 'investigate')
    && !fnHits.length && !extHits.length && !dataHits.length && !bookmarkHits.length;
  if (hasFile && typeof deps.queryStrings === 'function' && (nonAscii || !hasPrimaryAction || onlyGoal)) {
    try {
      const strRes = await deps.queryStrings(app, raw, { limit: 10, signal });
      if (signal?.aborted) return { items: [], autoSelectFirst: false, intent, syncHandled: false };
      const list = Array.isArray(strRes) ? strRes : (Array.isArray(strRes?.items) ? strRes.items : []);
      stringHits = list.slice(0, 10);
      stringsIncomplete = strRes?.incomplete === true;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
    }
  }

  const hasAnyHit = fnHits.length > 0 || extHits.length > 0 || dataHits.length > 0 || stringHits.length > 0 || bookmarkHits.length > 0;
  // A known class also takes precedence over a goal inferred from the method (Sprite::draw).
  // REG-STRIPPED-CLASS (issue-bainary-L3-omnibox): a stripped static
  // method may have an indexed owner but no function address. Offer the
  // owner explicitly without using its virtual table as a code address.
  if (hasFile && (!hasPrimaryAction || onlyGoal) && !hasAnyHit && !inferredHits.length && raw.includes('::')) {
    const name = raw.split('(', 1)[0].split('::').map(part => part.trim()).join('::');
    const owner = name.endsWith('::') ? null : deps.classSearch?.(app, name, raw.includes('('));
    if (owner) out.unshift({
      kind: 'search-all', badge: 'C', query: owner.query, preferScope: 'classes',
      title: owner.exact
        ? (ja ? `クラス「${owner.query}」を表示` : `View class “${owner.query}”`)
        : (ja ? `「${owner.query}」を型・クラスで検索` : `Search types and classes for “${owner.query}”`),
      subtitle: ja ? '関数の一致なし' : 'No matching function',
    });
  }
  if (!hasPrimaryAction) {
    // A bare mnemonic (`ret`) that names nothing: the instruction search first.
    if (codeSearch && !out.includes(codeSearch)
        && fnHits.length === 0 && extHits.length === 0 && dataHits.length === 0 && bookmarkHits.length === 0) {
      out.push(codeSearch);
    }
    // A partial name with one function hit, or one clearly best (prefix or
    // word match that beats the next): that function is the Enter default and
    // "Search all" comes second.
    if (!nonAscii && fnHits.length > 0) {
      const top = fnHits[0];
      const nextScore = fnHits.length > 1 ? (fnHits[1].score || 0) : -1;
      if (fnHits.length === 1 || ((top.score || 0) >= 200 && (top.score || 0) > nextScore)) {
        pushAddrItem(top);
      }
    } else if (!hasAnyHit && inferredHits.length === 1) pushAddrItem(inferredHits[0]);
    if (nonAscii) {
      if (!hasAnyHit && stringsIncomplete) {
        // The string index has not reached the end of the file yet, so a miss
        // is not final: open the Strings list, which keeps scanning.
        out.push({
          kind: 'search-strings',
          badge: 'Aa',
          title: ja ? `「${raw}」を文字列から検索（未読み込みの部分も探す）` : `Search strings for "${raw}" (keeps scanning)`,
          subtitle: ja ? '文字列' : 'Strings',
          query: raw,
        });
      } else if (!hasAnyHit) {
        out.push({
          kind: 'no-results-next',
          badge: '?',
          title: ja ? `「${raw}」は見つかりませんでした（次の行動を表示）` : `No hits for "${raw}" (show next actions)`,
          subtitle: ja ? '次の行動' : 'Next',
          query: raw,
        });
      } else if (stringHits.length > 0 && fnHits.length === 0 && extHits.length === 0 && dataHits.length === 0) {
        out.push({
          kind: 'search-strings',
          badge: 'Aa',
          title: ja ? `「${raw}」を文字列から検索（${stringHits.length} 件）` : `Search strings for "${raw}" (${stringHits.length})`,
          subtitle: ja ? '文字列' : 'Strings',
          query: raw,
        });
      } else {
        out.push({
          kind: 'search-all',
          badge: '⌕',
          title: ja ? `「${raw}」を全体検索` : `Search all for "${raw}"`,
          subtitle: ja ? '全体検索' : 'Search',
          query: raw,
          preferScope: dataHits.length > 0 && fnHits.length === 0
            ? 'data'
            : (stringHits.length > 0 && fnHits.length === 0 ? 'strings' : 'functions'),
        });
      }
    } else {
      const preferScope = (dataHits.length > 0 && fnHits.length === 0)
        ? 'data'
        : (extHits.length > 0 && fnHits.length === 0)
          ? 'external'
          : (fnHits.length === 0 && (stringHits.length > 0 || (stringsIncomplete && !inferredHits.length)) ? 'strings' : 'functions');
      out.push({
        kind: 'search-all',
        badge: '⌕',
        title: ja ? `「${raw}」を全体検索` : `Search all for "${raw}"`,
        subtitle: ja ? '全体検索' : 'Search',
        query: raw,
        preferScope,
      });
    }
  }

  if (onlyGoal && (stringHits.length || stringsIncomplete)) {
    const count = stringHits.length < 10 ? stringHits.length : '10+';
    out.push({
      kind: 'search-strings',
      badge: 'Aa',
      title: stringsIncomplete
        ? (ja ? `「${raw}」を文字列から検索（未読み込みの部分も探す）` : `Search strings for "${raw}" (keeps scanning)`)
        : (ja ? `「${raw}」を文字列から検索（${count} 件）` : `Search strings for "${raw}" (${count})`),
      subtitle: ja ? '文字列' : 'Strings',
      query: raw,
    });
  }
  for (const bm of bookmarkHits) {
    if (out.length >= 10) break;
    pushAddrItem(bm);
  }
  for (const fn of fnHits) {
    if (out.length >= 10) break;
    pushAddrItem(fn);
  }
  for (const d of dataHits) {
    if (out.length >= 10) break;
    pushAddrItem(d);
  }
  for (const fn of inferredHits.slice(0, 4)) {
    if (out.length >= 10) break;
    pushAddrItem(fn);
  }
  // Show the matching strings themselves, not only a "search all" row, so a
  // word that is only in a string (an error message, a key name) can be
  // picked straight from the list. Strings in sections that are not loaded
  // into memory (.shstrtab and similar) have no address to open, so skip them.
  let stringRows = 0;
  for (const row of stringHits) {
    if (out.length >= 10 || stringRows >= 3) break;
    const value = typeof row?.text === 'string' ? row.text : null;
    if (!value || row?.region?.read === false) continue;
    const big = safeBigInt(row.addr);
    out.push({
      kind: 'search-strings',
      badge: 'Aa',
      title: `"${value.length > 60 ? value.slice(0, 60) + '…' : value}"`,
      subtitle: (ja ? '文字列' : 'String') + (big != null ? ` · 0x${big.toString(16).toUpperCase()}` : ''),
      query: value,
    });
    stringRows++;
  }
  for (const ext of extHits) {
    if (out.length >= 10) break;
    if (ext.addr != null) {
      pushAddrItem(ext);
    } else if (!out.some((x) => x.kind === 'external' && x.title === ext.title)) {
      out.push(ext);
    }
  }

  // REG-COCOS-ENTRY (tests/ui/cocos-entry.test.mjs): the screen of the engine
  // that the word names, below the row that Enter opens.
  const engine = hasFile ? deps.engineEntry?.(app, raw) : null;
  if (engine) out.splice(Math.min(1, out.length), 0, { kind: 'panel', badge: '', title: engine.title, note: engine.subtitle, open: engine.open });

  // REG-COMMAND-WORDS (tests/ui/entry-points.test.mjs): 「設定」 typed without
  // the > found nothing, although >設定 opens it. The whole name of an action
  // offers that action: below the row Enter opens, or as that row when the
  // file has nothing of this name.
  const named = COMMANDS.find((command) => command.match.test(raw));
  if (named) {
    const nothing = !out.length || out[0].kind === 'no-results-next';
    out.splice(nothing ? 0 : 1, 0, { kind: 'command', badge: '>', title: ja ? named.ja : named.en, subtitle: '>' + named.id, command: named.id });
  }

  // Display-only matches must not displace existing results or win duplicate IDs.
  for (const bm of paddedBookmarkHits) {
    if (out.length >= 10) break;
    pushAddrItem(bm);
  }
  // A bare mnemonic that also matched names: offer the instruction search too.
  if (codeSearch && !out.includes(codeSearch)) {
    if (out.length >= 10) out.length = 9;
    out.push(codeSearch);
  }

  return { items: out.slice(0, 10), autoSelectFirst: true, intent, syncHandled: false };
}

/**
 * Single dispatch function for Enter, Go button, and dropdown item click.
 */
export function dispatchOmniboxItem(item, ctx) {
  if (!item || !ctx) return false;
  const { app, router } = ctx;
  const ja = ctx.ja ? Boolean(ctx.ja()) : true;

  switch (item.kind) {
    case 'command':
      return Boolean(ctx.runCommand?.({ kind: 'command', command: item.command, value: item.command }));
    case 'panel':
      if (typeof item.open !== 'function') return false;
      item.open();
      return true;
    case 'unknown-command':
      ctx.toast?.(ja ? `不明なコマンドです: >${item.value}` : `Unknown command: >${item.value}`);
      return true;
    case 'ai-ask': {
      const assistant = ctx.getAssistant?.();
      if (assistant) {
        assistant.ask(item.query);
        return true;
      }
      if (typeof router?.navigate !== 'function') return false;
      router.navigate('/investigate?q=' + encodeURIComponent(item.query));
      return true;
    }
    case 'investigate':
      ctx.rememberQuery?.(item.query, app);
      if (item.goal) {
        ctx.showGoalCandidates?.(app, item.goal);
      } else {
        ctx.runInvestigation?.(app, item.query);
      }
      return true;
    case 'search-code':
      if (typeof ctx.openCodeSearch !== 'function') return false;
      ctx.openCodeSearch(app, item.mode === 'hex' || item.mode === 'num' ? item.mode : 'asm', item.query);
      return true;
    case 'search-strings':
      if (typeof router?.navigate !== 'function') return false;
      router.navigate('/explorer/strings?q=' + encodeURIComponent(item.query));
      return true;
    case 'search-all': {
      if (typeof router?.navigate !== 'function') return false;
      const scope = item.preferScope || 'functions';
      router.navigate('/explorer/' + scope + '?q=' + encodeURIComponent(item.query));
      return true;
    }
    case 'no-results-next':
      if (typeof ctx.showNoResultsNextActions === 'function') {
        ctx.showNoResultsNextActions(item.query);
        return true;
      }
      if (typeof router?.navigate !== 'function') return false;
      router.navigate('/investigate?q=' + encodeURIComponent(item.query));
      return true;
    case 'address-error':
      ctx.toast?.(item.title || (ja ? '不正なアドレスです。' : 'Invalid address.'));
      return true;
    case 'file-offset':
    case 'address': {
      const addr = safeBigInt(item.addr);
      if (addr == null) {
        ctx?.toast?.(ja ? '不正なアドレスです。' : 'Invalid address.');
        return false;
      }
      if (typeof app?.goToAddress === 'function' && app.goToAddress(addr, { announce: true })) {
        if (typeof router?.navigate === 'function') router.navigate('/code/' + addr.toString());
        return true;
      }
      // App.goToAddress owns failure feedback (including unmapped ranges).
      if (typeof app?.goToAddress === 'function') return false;
      ctx.toast?.(ja ? `範囲外のアドレスです: 0x${addr.toString(16).toUpperCase()}` : `Address out of range: 0x${addr.toString(16).toUpperCase()}`);
      return false;
    }
    case 'recent': {
      const addr = safeBigInt(item.addr);
      if (addr == null || typeof router?.navigate !== 'function') return false;
      router.navigate('/code/' + addr.toString());
      return true;
    }
    case 'saved': {
      const addr = safeBigInt(item.addr);
      if (addr == null) return false;
      ctx.openAddressTarget?.(app, router, addr);
      return true;
    }
    case 'data': {
      const addr = safeBigInt(item.addr);
      if (addr == null) return false;
      if (typeof ctx.openDataTarget === 'function') {
        ctx.openDataTarget(app, router, addr, { label: item.title || '' });
        return true;
      }
      ctx.openAddressTarget?.(app, router, addr);
      return true;
    }
    case 'function':
    case 'external': {
      const addr = safeBigInt(item.addr);
      if (addr == null) {
        if (typeof router?.navigate !== 'function') return false;
        router.navigate('/explorer/external?q=' + encodeURIComponent(item.title || item.query || ''));
        return true;
      }
      if (ctx.toCode) {
        if (typeof app?.goToAddress === 'function' && app.goToAddress(addr, { announce: true })) {
          if (typeof router?.navigate === 'function') router.navigate('/code/' + addr.toString());
          return true;
        }
        return false;
      }
      ctx.openAddressTarget?.(app, router, addr, { preferTab: 'pseudocode' });
      return true;
    }
    default:
      return false;
  }
}
