/*
 * Omnibox intent classification, relevance-ranked search scoring, and goal bridging.
 *
 * One field replaces the old search / jump / command / question split. The
 * rules stay small and predictable on purpose: a user must be able to guess
 * what pressing Enter will do before pressing it.
 *
 *   0x100458c00        -> address
 *   0x100458c00+0x10   -> address
 *   sub_100458C00      -> symbol
 *   "reward"           -> string
 *   > rename           -> command
 *   ? コインはどこで増える -> ai
 *   reward             -> search (symbol + string index)
 *
 * Pure module — no DOM. Tested by tests/ai-ui-mode.mjs and
 * tests/ux-review-55-search-relevance.test.mjs.
 */
import { parseGoal } from '../../goals.js';
import { isJa, pick } from '../../i18n.js';

export const KINDS = Object.freeze(['empty', 'address', 'file-offset', 'invalid-address', 'symbol', 'string', 'command', 'ai', 'search']);

export const SEARCH_CATEGORIES = Object.freeze({
  get function() { return pick('関数', 'Function'); },
  get string() { return pick('文字列', 'String'); },
  get class() { return pick('クラス', 'Class'); },
  get field() { return pick('フィールド', 'Field'); },
});

/**
 * Every action a reader can start by name. `home` is the one place in the
 * window where it stands besides the command search; the menus take their
 * label, icon and action from here, so the same action reads the same
 * everywhere (docs/ui-information-architecture.md,
 * tests/ui/entry-points.test.mjs).
 */
export const COMMANDS = Object.freeze([
  { id: 'code', home: 'places', icon: 'code', ja: 'コードを開く', en: 'Open code', match: /^(code|コード|コードを開く|asm|アセンブリ|open code)$/i },
  { id: 'explorer', home: 'places', icon: 'explorer', ja: '索引を開く', en: 'Open explorer', match: /^(index|explorer|索引|索引を開く|一覧|open explorer)$/i },
  { id: 'results', home: 'places', icon: 'results', ja: '結果を開く', en: 'Open results', match: /^(results?|結果|結果を開く|open results)$/i },
  { id: 'settings', home: 'app', icon: 'settings', ja: '設定', en: 'Settings', match: /^(settings?|setting|設定|環境設定)$/i },
  { id: 'help', home: 'app', icon: 'help', ja: 'ヘルプ', en: 'Help', match: /^(help|ヘルプ|使い方)$/i, kw: '使い方 ショートカット' },
  { id: 'learn', home: 'app', icon: 'learn', ja: '学ぶ', en: 'Learn', match: /^(learn|学ぶ|学習)$/i },
  { id: 'advanced', home: 'app', icon: 'advanced', ja: '高度な機能', en: 'Advanced / Lab', match: /^(advanced|lab|高度|高度な機能)$/i },
  { id: 'search', home: 'code', icon: 'investigate', ja: '命令・バイト列を検索', en: 'Search', match: /^(search|find|検索|探す)$/i },
  { id: 'jump', home: 'code', icon: 'forward', ja: 'アドレスへジャンプ', en: 'Jump', match: /^(jump|goto|go|ジャンプ|移動)$/i },
  { id: 'patch', home: 'function', icon: 'patch', ja: 'パッチ（命令の書き換え）', en: 'Patch instructions', match: /^(patch|patches|パッチ|書き換え)$/i, kw: 'パッチ一覧' },
  { id: 'export', home: 'file', icon: 'export', ja: 'プロジェクトを書き出す（.hexproj）', en: 'Export project (.hexproj)', match: /^(export|hexproj|save|書き出し|書き出す|保存)$/i },
  { id: 'import', home: 'file', icon: 'import', ja: 'プロジェクトを読み込む', en: 'Import project', match: /^(import|load|読み込み|読み込む|復元)$/i },
  { id: 'interop', home: 'file', icon: 'exchange', ja: 'ほかの解析ツールと交換', en: 'Exchange with other tools', match: /^(interop|frida|binexport|ida|ghidra|export\s*\/?\s*import\s*interop|相互運用)$/i, kw: 'IDA Ghidra Frida 相互運用 エクスポート インポート' },
  { id: 'type', home: 'function', icon: 'type', ja: '型・署名を編集', en: 'Edit type / signature', match: /^(type|edit\s*type|signature|型|型編集|署名)$/i },
  { id: 'slice', home: 'line', icon: 'tree', ja: 'データの流れをたどる', en: 'Data slice', match: /^(slice|data\s*slice|スライス|データの流れ|流れをたどる)$/i },
  { id: 'recover', home: 'function', icon: 'reset', ja: '手動で復元する', en: 'Manual recovery', match: /^(recover|recovery|manual\s*recovery|手動復元|手動で復元|復元する)$/i },
  { id: 'pseudocode', home: 'function', icon: 'code', ja: '疑似Cを開く', en: 'Pseudocode', match: /^(pseudo|pseudocode|decompile|疑似c|逆コンパイル)$/i },
  { id: 'diff', home: 'file', icon: 'diff', ja: '旧版と比較', en: 'Compare versions', match: /^(diff|差分|compare)$/i, kw: 'バイナリを比較' },
  { id: 'ai', home: 'toolbar', icon: 'assistant', ja: 'AI に聞く', en: 'Ask AI', match: /^(ai|ask|聞く|質問)$/i },
  { id: 'investigate', home: 'places', icon: 'investigate', ja: '目的から自動解析', en: 'Auto-investigate goal', match: /^(investigate|auto|調査|調べる|自動解析)$/i },
  { id: 'agent', home: 'toolbar', icon: 'assistant', ja: 'AIエージェントを開く', en: 'Open AI Agent', match: /^(agent|エージェント)$/i },
  // Everyday actions a reader looks for by their Japanese name.
  { id: 'bookmarks', home: 'places', icon: 'bookmark', ja: 'ブックマーク一覧', en: 'Bookmarks', match: /^(bookmarks?|ブックマーク|お気に入り|保存済み)$/i, kw: 'お気に入り 保存済み ★' },
  { id: 'open', home: 'file', icon: 'open', ja: 'ファイルを開く', en: 'Open file', match: /^(open|file|ファイル|開く)$/i, kw: 'ファイル 開く' },
  { id: 'sample', home: 'app', icon: 'sample', ja: 'サンプルを開く', en: 'Open sample', match: /^(sample|サンプル|練習)$/i, kw: '練習' },
  { id: 'rename', home: 'function', icon: 'patch', ja: '名前を付ける', en: 'Rename', match: /^(rename|名前|名前を付ける|改名)$/i, kw: '改名 名前を変える' },
  { id: 'strings', home: 'places', icon: 'report', ja: '文字列一覧', en: 'Strings', match: /^(strings?|文字列)$/i, kw: 'テキスト' },
  { id: 'functions', home: 'places', icon: 'explorer', ja: '関数一覧', en: 'Functions', match: /^(functions?|funcs?|関数)$/i, kw: 'シンボル' },
  { id: 'xrefs', home: 'line', icon: 'callers', ja: '参照元', en: 'Xrefs', match: /^(xrefs?|refs?|参照元|参照)$/i, kw: '呼び出し元 どこから' },
  // Actions that used to be in a menu only.
  { id: 'undo', home: 'toolbar', icon: 'undo', ja: '元に戻す', en: 'Undo', match: /^(undo|元に戻す|取り消す)$/i, kw: '取り消す' },
  { id: 'redo', home: 'toolbar', icon: 'redo', ja: 'やり直す', en: 'Redo', match: /^(redo|やり直す)$/i },
  { id: 'bytes', home: 'code', icon: 'structure', ja: 'バイト検索', en: 'Find bytes', match: /^(bytes?|hex|find\s*bytes|バイト|バイト検索|16進)$/i, kw: '16進' },
  { id: 'section', home: 'code', icon: 'sections', ja: '区画を切り替える', en: 'Switch section', match: /^(switch\s*section|区画|区画を切り替える)$/i, kw: 'セグメント' },
  { id: 'comment', home: 'function', icon: 'patch', ja: 'メモを書く', en: 'Comment', match: /^(comment|note|メモ|メモを書く|コメント)$/i, kw: 'コメント' },
  { id: 'bookmark', home: 'function', icon: 'bookmark', ja: 'ブックマークする・外す', en: 'Toggle bookmark', match: /^(toggle\s*bookmark|ブックマークする)$/i, kw: 'お気に入り' },
  { id: 'bookmark-note', home: 'function', icon: 'bookmark', ja: 'ブックマークメモを編集', en: 'Edit bookmark note', match: /^(edit\s*bookmark\s*note|ブックマークメモ)$/i },
  { id: 'overview', home: 'function', icon: 'report', ja: '概要を開く', en: 'Function overview', match: /^(overview|概要)$/i },
  { id: 'flow', home: 'function', icon: 'tree', ja: 'フローを開く', en: 'Flow graph', match: /^(flow|cfg|フロー)$/i, kw: 'グラフ' },
  { id: 'calls', home: 'function', icon: 'network', ja: '呼び出しを開く', en: 'Calls', match: /^(calls?|呼び出し)$/i, kw: '呼び出し元 呼び出し先' },
  { id: 'evidence', home: 'function', icon: 'results', ja: '根拠を開く', en: 'Evidence', match: /^(evidence|根拠)$/i },
  { id: 'run', home: 'function', icon: 'sample', ja: '関数を実行する', en: 'Run function', match: /^(run|runtime|debug|実行)$/i, kw: 'デバッグ' },
  { id: 'report-html', home: 'file', icon: 'report', ja: 'レポートを書き出す（HTML）', en: 'Export report (HTML)', match: /^(report|html|レポート)$/i, kw: '報告' },
  { id: 'report-md', home: 'file', icon: 'report', ja: 'レポートを書き出す（Markdown）', en: 'Export report (Markdown)', match: /^(markdown|md)$/i, kw: '報告' },
  { id: 'changes-export', home: 'advanced', icon: 'export', ja: '変更点を書き出す（.json）', en: 'Export changes (.json)', match: /^(export\s*changes|変更点を書き出す)$/i, kw: '差分 delta' },
  { id: 'changes-import', home: 'advanced', icon: 'import', ja: '変更点を読み込む（.json）', en: 'Import changes (.json)', match: /^(import\s*changes|変更点を読み込む)$/i, kw: '差分 delta' },
  { id: 'history', home: 'file', icon: 'history', ja: '保存世代と編集履歴', en: 'Snapshots & edit history', match: /^(history|snapshots?|履歴|編集履歴|保存世代)$/i },
  { id: 'changes-reset', home: 'advanced', icon: 'reset', ja: '自動保存した変更を削除', en: 'Clear auto-saved changes', match: /^(reset|clear|リセット)$/i },
  { id: 'sidebar', home: 'app', icon: 'sidebar', ja: 'サイドバーを表示・隠す', en: 'Show or hide sidebar', match: /^(sidebar|サイドバー)$/i },
  { id: 'sidebar-edit', home: 'app', icon: 'sidebar', ja: 'サイドバーを編集', en: 'Edit sidebar', match: /^(edit\s*sidebar|サイドバーを編集)$/i, kw: '並べ替え' },
  { id: 'diagnostics', home: 'app', icon: 'info', ja: 'エラー・警告一覧', en: 'Errors and warnings', match: /^(errors?|warnings?|diagnostics|エラー|警告)$/i },
  { id: 'file-info', home: 'advanced', icon: 'info', ja: 'ファイル情報', en: 'File information', match: /^(file\s*info(rmation)?|info|ファイル情報)$/i },
  { id: 'sections', home: 'advanced', icon: 'sections', ja: 'セクション詳細', en: 'Section details', match: /^(sections?|セクション)$/i },
  { id: 'structure', home: 'advanced', icon: 'structure', ja: '構造 / 生データ', en: 'Structure / raw data', match: /^(structure|raw|構造|生データ)$/i },
  { id: 'graphics', home: 'advanced', icon: 'goal-item', ja: '3D 関連の候補', en: '3D leads', match: /^(graphics|3d|camera|描画|カメラ)$/i, kw: '深度 ボーン カメラ 照準' },
  { id: 'tools', home: 'advanced', icon: 'tools', ja: '解析ツール', en: 'Analysis tools', match: /^(tools?|scripts?|plugins?|解析ツール|スクリプト|プラグイン)$/i, kw: 'スクリプト プラグイン' },
]);

const HAS_JA = /[぀-ヿ㐀-鿿]/;
const QUESTION_TAIL = /[?？]\s*$/;
const JA_QUESTION = /(どこ|どれ|なに|何|なぜ|どうやって|教えて|ですか|でしょうか|してる|している|したい|探して|調べて)/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:(?:::|\.|->)[\w$]+)*$/;
const OBJC_METHOD = /^[+-]\s*\[[^\]]+\]$/;
const ADDR_EXPR = /^(?:(?:0[xX][0-9a-fA-F]+|(?=[0-9a-fA-F]{6,16}\b)(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{6,16})\s*[+-]\s*(?:0[xX][0-9a-fA-F]+|\d+)|[A-Za-z_$][\w$]*(?:(?:::|\.|->)[\w$]+)*\s*(?:\+\s*(?:0[xX][0-9a-fA-F]+|\d+)|-\s*0[xX][0-9a-fA-F]+))$/;
const WORD_SEP_RE = /[\s_\-:[\]/.(),<>*&+?!@#$%^=\\|;'"`~・、。]/;

function isLower(ch) { return ch >= 'a' && ch <= 'z'; }
function isUpper(ch) { return ch >= 'A' && ch <= 'Z'; }
function isDigit(ch) { return ch >= '0' && ch <= '9'; }
function isWordSep(ch) { return !ch || WORD_SEP_RE.test(ch); }

function isWordStartBoundary(str, idx) {
  if (idx <= 0) return true;
  const prev = str[idx - 1];
  const curr = str[idx];
  if (isWordSep(prev)) return true;
  if (isLower(prev) && isUpper(curr)) return true;
  if (isDigit(prev) && (isLower(curr) || isUpper(curr))) return true;
  if (isUpper(prev) && isUpper(curr) && idx + 1 < str.length && isLower(str[idx + 1])) return true;
  return false;
}

function isWordEndBoundary(str, end) {
  if (end >= str.length) return true;
  const prev = str[end - 1];
  const next = str[end];
  if (isWordSep(next)) return true;
  if (isLower(prev) && isUpper(next)) return true;
  if ((isLower(prev) || isUpper(prev)) && isDigit(next)) return true;
  if (isUpper(prev) && isUpper(next) && end + 1 < str.length && isLower(str[end + 1])) return true;
  return false;
}

/**
 * Relevance-ranked search match scorer (word boundary first):
 *   Tier 1 (400): Exact match (case-insensitive)
 *   Tier 2 (300-310): Word-boundary token match (separator or camelCase boundary)
 *   Tier 3 (200): Prefix match
 *   Tier 4 (100): Substring match (e.g., "flushPlayer" matching "HP" across "hP")
 *   0: No match
 *
 * @param {string} name
 * @param {string} query
 * @returns {number}
 */
export function scoreSearchMatch(name, query) {
  if (typeof name !== 'string' || typeof query !== 'string') return 0;
  const rawQuery = query.trim();
  if (!name || !rawQuery) return 0;

  const lowerName = name.toLowerCase();
  const lowerQuery = rawQuery.toLowerCase();
  if (lowerName === lowerQuery) return 400;

  let pos = lowerName.indexOf(lowerQuery);
  if (pos < 0) return 0;

  let lowerToOrig = null;
  if (lowerName.length !== name.length) {
    lowerToOrig = new Int32Array(lowerName.length + 1);
    let li = 0;
    for (let oi = 0; oi < name.length; oi++) {
      const lowered = name[oi].toLowerCase();
      for (let k = 0; k < lowered.length && li < lowerName.length; k++) {
        lowerToOrig[li++] = oi;
      }
    }
    while (li <= lowerName.length) lowerToOrig[li++] = name.length;
  }

  let best = 100;
  while (pos >= 0) {
    const end = pos + lowerQuery.length;
    const origPos = lowerToOrig ? lowerToOrig[pos] : pos;
    const origEnd = lowerToOrig ? lowerToOrig[end] : end;
    if (isWordStartBoundary(name, origPos) && isWordEndBoundary(name, origEnd)) {
      const boundaryScore = pos === 0 ? 310 : 300;
      if (boundaryScore > best) best = boundaryScore;
    } else if (pos === 0 && best < 200) {
      best = 200;
    }
    pos = lowerName.indexOf(lowerQuery, pos + 1);
  }
  return best;
}

function toComparableAddr(addr) {
  if (addr == null) return null;
  if (typeof addr === 'bigint') return addr;
  if (typeof addr === 'number' && Number.isSafeInteger(addr)) return BigInt(addr);
  if (typeof addr === 'string' && addr.trim()) {
    try { return BigInt(addr.trim()); } catch { return null; }
  }
  return null;
}

/**
 * Sort comparator: relevance score descending, then shorter name, then address ascending.
 */
export function compareSearchResults(a, b) {
  const scoreDiff = (b?.score ?? 0) - (a?.score ?? 0);
  if (scoreDiff !== 0) return scoreDiff;

  const nameA = String(a?.name ?? a?.text ?? '');
  const nameB = String(b?.name ?? b?.text ?? '');
  const lenDiff = nameA.length - nameB.length;
  if (lenDiff !== 0) return lenDiff;

  const addrA = toComparableAddr(a?.addr);
  const addrB = toComparableAddr(b?.addr);
  if (addrA != null && addrB != null) {
    if (addrA < addrB) return -1;
    if (addrA > addrB) return 1;
  } else if (addrA != null) {
    return -1;
  } else if (addrB != null) {
    return 1;
  }

  return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
}

/**
 * Score, filter, and sort search candidates by relevance.
 *
 * @template T
 * @param {T[]} items
 * @param {string} query
 * @param {(item: T) => string} [getName]
 * @returns {Array<T & { score: number }>}
 */
export function rankSearchResults(items, query, getName = (item) => String(item?.name ?? item?.text ?? '')) {
  if (!Array.isArray(items) || !items.length) return [];
  const ranked = [];
  for (const item of items) {
    const score = scoreSearchMatch(getName(item), query);
    if (score > 0) ranked.push({ ...item, score });
  }
  ranked.sort(compareSearchResults);
  return ranked;
}

/**
 * Match a search query against preset goals in js/goals.js.
 * Returns a goal-bridge action descriptor or null when no preset goal matches.
 *
 * @param {string} query
 * @param {boolean} [ja]
 * @returns {{ goal: object, id: string, label: string, actionLabel: string } | null}
 */
export function matchGoalForQuery(query, ja = isJa()) {
  const raw = String(query ?? '').trim();
  if (!raw) return null;
  const goal = parseGoal(raw);
  if (!goal || goal.free || goal.id === 'free') return null;
  const label = ja ? goal.ja : goal.en;
  return {
    goal,
    id: goal.id,
    label,
    actionLabel: ja ? `目的として調べる: ${label}` : `Investigate ${label}`,
  };
}

/**
 * Build unified omnibox/search items from categorized candidates and prepend
 * the goal-investigation bridge row when the query matches a preset goal.
 *
 * @param {string} query
 * @param {Array<{category?:string, kind?:string, name?:string, text?:string, addr?:bigint|number|null, sub?:string}>} candidates
 * @returns {Array<object>}
 */
export function buildOmniboxSearchItems(query, candidates = []) {
  const ranked = [];
  for (const item of candidates || []) {
    if (!item) continue;
    const category = item.category || item.kind || 'function';
    const badge = item.badge || SEARCH_CATEGORIES[category] || SEARCH_CATEGORIES.function;
    const primaryName = String(item.name ?? item.text ?? '');
    let score = scoreSearchMatch(primaryName, query);
    if (item.altName) {
      const altScore = scoreSearchMatch(String(item.altName), query);
      if (altScore > score) score = altScore;
    }
    if (score <= 0) continue;
    ranked.push({
      ...item,
      kind: item.kind || category,
      category,
      badge,
      name: primaryName,
      score,
    });
  }
  ranked.sort(compareSearchResults);

  const goalMatch = matchGoalForQuery(query);
  if (!goalMatch) return ranked;
  return [
    {
      kind: 'goal',
      category: 'goal',
      badge: pick('目的', 'Goal'),
      name: goalMatch.actionLabel,
      label: goalMatch.actionLabel,
      goal: goalMatch.goal,
      goalId: goalMatch.id,
      goalLabel: goalMatch.label,
      score: Infinity,
    },
    ...ranked,
  ];
}

function stripPrefix(value, re) {
  return value.replace(re, '').trim();
}

/**
 * @param {string} input raw omnibox text
 * @returns {{kind:string, value:string, raw:string, command?:string, explicit?:boolean, reason?:string}}
 */
export function classifyOmnibox(input) {
  const raw = String(input == null ? '' : input);
  const value = raw.trim();
  if (!value) return { kind: 'empty', value: '', raw };

  if (/^[?？]/.test(value)) {
    const q = stripPrefix(value, /^[?？]+\s*/);
    return q ? { kind: 'ai', value: q, raw, explicit: true } : { kind: 'empty', value: '', raw };
  }
  if (/^[>＞]/.test(value)) {
    const body = stripPrefix(value, /^[>＞]+\s*/);
    const hit = COMMANDS.find((command) => command.match.test(body));
    return { kind: 'command', value: body, command: hit ? hit.id : null, raw };
  }
  const QUOTE_PAIRS = { '"': '"', "'": "'", '“': '”', '”': '”', '「': '」' };
  if (value.length >= 2 && Object.hasOwn(QUOTE_PAIRS, value[0]) && QUOTE_PAIRS[value[0]] === value[value.length - 1]) {
    return { kind: 'string', value: value.slice(1, -1), raw };
  }

  const foMatch = /^(?:fo|file)\s*:\s*(.*)$/i.exec(value);
  if (foMatch) {
    const body = foMatch[1].trim();
    if (/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(body)) {
      return { kind: 'file-offset', value: body, raw };
    }
    return { kind: 'invalid-address', value, raw, reason: 'invalid-file-offset' };
  }

  if (/^(?:#\d+|\d+d)$/i.test(value) || /^0[xX][0-9a-fA-F]+$/.test(value) || (/^[0-9a-fA-F]{6,16}$/.test(value) && /[0-9]/.test(value)) || ADDR_EXPR.test(value)) {
    return { kind: 'address', value, raw };
  }
  if (/^0[xX]/.test(value)) {
    return { kind: 'invalid-address', value, raw, reason: 'invalid-hex' };
  }
  if (/^sub_[0-9a-fA-F]+$/i.test(value) || OBJC_METHOD.test(value)) {
    return { kind: 'symbol', value, raw };
  }

  const words = value.split(/\s+/);
  const naturalLanguage = QUESTION_TAIL.test(value)
    || (HAS_JA.test(value) && (JA_QUESTION.test(value) || value.length >= 8))
    || words.length >= 4;
  if (naturalLanguage) return { kind: 'ai', value, raw, explicit: false };

  if (words.length === 1 && IDENTIFIER.test(value) && (/[_$]|::|\./.test(value) || value.length >= 12)) {
    return { kind: 'symbol', value, raw };
  }
  return { kind: 'search', value, raw };
}

/** Short label describing what Enter will do. Used by the omnibox hint chip. */
export function intentLabel(kind, ja = true) {
  switch (kind) {
    case 'address': return ja ? 'アドレスへ移動' : 'Go to address';
    case 'file-offset': return ja ? 'ファイルオフセットへ移動' : 'Go to file offset';
    case 'invalid-address': return ja ? '不正なアドレス形式' : 'Invalid address format';
    case 'symbol': return ja ? 'シンボルを開く' : 'Open symbol';
    case 'string': return ja ? '文字列を探す' : 'Find string';
    case 'command': return ja ? 'コマンド' : 'Command';
    case 'ai': return ja ? 'AI に聞く' : 'Ask AI';
    case 'search': return ja ? '検索' : 'Search';
    default: return '';
  }
}

/**
 * True when the user wrote an explicit symbol-jump prefix (e.g. sub_, imp_, j_, -[...], +[...]).
 * External symbols without an explicit prefix are shown as candidates instead of auto-jumping.
 */
export function hasExplicitSymbolPrefix(value) {
  const v = String(value ?? '').trim();
  return /^(?:imp_|j_|sub_)/i.test(v) || OBJC_METHOD.test(v);
}

/** True when the input contains non-ASCII characters (e.g. Japanese free text). */
export function hasNonAsciiText(value) {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7F]/.test(String(value ?? ''));
}

export default classifyOmnibox;
