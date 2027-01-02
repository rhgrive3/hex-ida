// @ts-check
/*
 * What a result says, in words: its conclusion, and why.
 *
 * REG-RESULT-EVIDENCE-WALL (tests/ui/result-evidence.test.mjs): the HP result of
 * the sample printed nine full sentences under one heading, in the order of
 * their score. "The table calls this _hp", a guess from the class name and an
 * instruction that was read all looked alike. Here each clue is one short line
 * in the group that says how far it goes. Only the producer decides that group
 * (`kind` and `lr` of js/evidence.js); nothing here can promote a clue.
 */
import { evidenceInfo } from '../evidence.js';
import { missingText, proofText, reasonText } from '../narrate.js';
import { pick } from '../i18n.js';
import { clipAround, evidenceExcerpt } from '../format.js';
import { savedPlace, structuralReason } from './auto-report-view.js';

/** @typedef {'code' | 'clue' | 'against' | 'missing'} EvidenceGroup */
/** @typedef {{ group: EvidenceGroup, text: string, inferred: boolean, address: bigint | null, code: string }} EvidenceItem */

const clip = (value, max = 40) => clipAround(String(value ?? '').replace(/\s+/g, ' ').trim(), max);
const quote = (value, max) => pick(`「${clip(value, max)}」`, `“${clip(value, max)}”`);
// REG-SCORE-EXCERPT (tests/ui/result-evidence.test.mjs)
const quoteString = d => quote(evidenceExcerpt(d.text, 40, d.term));
const count = (n) => Number(n || 0).toLocaleString();

/** @param {unknown} value */
function toAddress(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value.trim())) return BigInt(value.trim());
  return null;
}

const named = (d) => pick(`名前が${quote(d.name)}`, `Named ${quote(d.name)}`);
/** The method that was read, else the class it was found in. */
const reader = (d) => d.sel || d.className || pick('このコード', 'This code');

/**
 * One line per clue. A code without an entry keeps the sentence of
 * js/narrate.js, so a new clue is never dropped.
 * @type {Record<string, (d: any) => string>}
 */
const LINES = {
  'field-name-asked':named, 'field-name-exact-spelling':named, 'field-name-exact-normalized':named,
  'field-name-exact':named, 'field-name-contains':named, 'field-name-words':named, 'field-name-strong':named,
  'field-name-weak':(d) => pick(`名前${quote(d.name)}がゆるく当てはまる`, `The name ${quote(d.name)} loosely matches`),
  'property-name':() => pick('プロパティの名前が一致', 'The declared property name matches'),
  'accessor-name':(d) => pick(`専用の読み書きメソッド ${[d.getter, d.setter].filter(Boolean).join('、')} がある`,
    `Has its own accessors: ${[d.getter, d.setter].filter(Boolean).join(', ')}`),
  'getter-verified':(d) => pick(`${reader(d)} がこの値を読み出して返す`, `${reader(d)} reads and returns this value`),
  'setter-verified':(d) => pick(`${reader(d)} がこの値へ書き込む`, `${reader(d)} writes this value`),
  'access-proven':(d) => pick(`${reader(d)} がこの値を読み書きする`, `${reader(d)} accesses this value`),
  'access-verified':(d) => d.loads && !d.stores ? pick(`${reader(d)} がこの値を読む`, `${reader(d)} reads this value`)
    : d.stores && !d.loads ? pick(`${reader(d)} がこの値へ書き込む`, `${reader(d)} writes this value`)
      : pick(`${reader(d)} がこの値を読み書きする`, `${reader(d)} reads and writes this value`),
  'rmw-verified':() => pick('読んで計算し、同じ場所へ書き戻す', 'Reads it, calculates and writes it back'),
  'guard-verified':(d) => d.value == null ? pick('定数と比べて分岐する', 'Compared with a constant')
    : pick(`${d.value} と比べて分岐する`, `Compared with ${d.value}`),
  'storage-consistent':(d) => pick(`大きさは ${d.size} バイト`, `${d.size} bytes wide`),
  'size-fits':(d) => pick(`大きさは ${d.size} バイト`, `${d.size} bytes wide`),
  'type-numeric':() => pick('型は数値', 'Declared as a number'),
  'type-declared':() => pick('宣言された型が合う', 'The declared type fits'),
  'class-category':(d) => pick(`クラス ${d.className} がこの目的に近い`, `The class ${d.className} is about this goal`),
  'class-name':(d) => pick(`クラス名が${quote(d.className)}`, `In the class ${quote(d.className)}`),
  'sibling-fields':(d) => pick(`同じクラスに関係する値が ${count(d.n)} 個`, `${count(d.n)} related values in the same class`),
  'class-string':(d) => pick(`クラスが関係する文字列を ${count(d.n)} 個使う`, `The class uses ${count(d.n)} related strings`),
  'selector-match':(d) => pick(`クラスに関係する名前のメソッドが ${count(d.n)} 個`, `The class has ${count(d.n)} methods with a related name`),
  'rmw-observed':() => pick('読んで計算し、書き戻す形がある', 'Has the form of a read, a calculation and a write'),
  'compare-observed':() => pick('定数と比べられている', 'Compared with a constant'),
  'written-in-class':(d) => pick(`クラス自身が ${count(d.n)} 回書き込む`, `Written ${count(d.n)} times by its own class`),
  'usage-balanced':() => pick('読み書きの両方がある', 'Both read and written'),
  'loc-rmw':() => pick('読んで計算し、同じ場所へ書き戻す', 'Reads it, calculates and writes it back'),
  'loc-arith':() => pick('書き戻す前に計算する', 'Calculates before writing it back'),
  'loc-guard':(d) => d.value == null ? pick('定数と比べて分岐する', 'Compared with a constant')
    : pick(`${d.value} と比べて分岐する`, `Compared with ${d.value}`),
  'loc-in-goal-fn':() => pick('関係する文字列を使う関数の中にある', 'Inside a function that uses related text'),
  'loc-shared':(d) => pick(`${count(d.n)} 個の関数が同じ場所を使う`, `${count(d.n)} functions use the same location`),
  'loc-size':(d) => pick(`大きさは ${d.size} バイト`, `${d.size} bytes wide`),
  'loc-not-stack':() => pick('一時的な場所ではなく、保持される', 'Kept in memory, not a temporary'),
  'fn-name-exact':(d) => pick(`関数名が${quote(d.name)}`, `The function is named ${quote(d.name)}`),
  'fn-name-match':(d) => pick(`関数名${quote(d.name)}に関係する言葉がある`, `The function name ${quote(d.name)} has a related word`),
  'fn-selector':(d) => pick(`メソッド名が${quote(d.sel)}`, `The method is named ${quote(d.sel)}`),
  'fn-string-ref':(d) => d.text ? pick(`文字列${quoteString(d)}を使う`, `Uses the string ${quoteString(d)}`)
    : pick('関係する文字列を使う', 'Uses related text'),
  'fn-string-exclusive':(d) => d.users === 1
    ? pick(`文字列${quoteString(d)}を使うのはこの関数だけ`, `The only function that uses the string ${quoteString(d)}`)
    : pick(`文字列${quoteString(d)}を使うのは ${count(d.users)} 個の関数だけ`, `One of only ${count(d.users)} functions that use the string ${quoteString(d)}`),
  'fn-numeric':() => pick('数値を計算する', 'Does arithmetic'),
  'fn-store-observed':() => pick('メモリへ書き込む', 'Writes to memory'),
  'fn-owner-class':(d) => pick(`クラス名が${quote(d.className ?? d.owner)}`, `In the class ${quote(d.className ?? d.owner)}`),
  'fn-field-rmw':() => pick('値を読んで計算し、書き戻す', 'Reads a value, calculates and writes it back'),
  'fn-field-rmw-clamped':() => pick('値を読んで計算し、下限か上限で止めて書き戻す', 'Reads a value, calculates, limits it and writes it back'),
};
const LINE_NEEDS = {
  'fn-name-exact':'name', 'fn-name-match':'name', 'fn-selector':'sel', 'fn-string-exclusive':'text', 'class-name':'className',
  'class-category':'className', 'storage-consistent':'size', 'size-fits':'size', 'loc-size':'size',
};

/** The instruction a clue names, so that its line can lead there. */
function clueAddress(code, d) {
  if (code === 'fn-string-exclusive' || code === 'fn-string-ref') return toAddress(d.site);
  if (/^(?:rmw-verified|loc-rmw|loc-amount-verified|loc-clamp-verified)$/.test(code)) return toAddress(d.address);
  if (/^fn-field-rmw/.test(code)) {
    const field = Array.isArray(d.fields) ? d.fields[0] : null;
    return toAddress(field?.storeAddr) ?? toAddress(field?.loadAddr);
  }
  return null;
}

/** @returns {EvidenceItem | null} */
export function evidenceItem(entry) {
  const code = String(entry?.code ?? '');
  const detail = entry?.detail ?? {};
  const need = LINE_NEEDS[code];
  const line = Object.hasOwn(LINES, code) && (!need || detail[need] != null) ? LINES[code](detail) : '';
  const text = line || proofText(entry);
  if (!text) return null;
  const info = evidenceInfo(code);
  const kind = entry?.kind ?? info?.kind ?? 'inference';
  const ratio = Number(entry?.lr ?? info?.lr ?? entry?.factor);
  // `why` rows carry the ratio that was applied, `evidence` rows the raw one.
  const weakens = Number.isFinite(ratio) && ratio < 1;
  return {
    code, text, address:clueAddress(code, detail),
    group:weakens ? 'against' : kind === 'verified' ? 'code' : 'clue',
    inferred:!weakens && kind !== 'verified' && kind !== 'fact',
  };
}

const said = (group, text, extra = {}) => text ? { group, text, inferred:false, address:null, code:'', ...extra } : null;

/**
 * Every reason recorded for a claim, strongest group first.
 * @param {any} claim @returns {EvidenceItem[]}
 */
export function claimEvidence(claim) {
  const item = claim?.source;
  const top = item?.top;
  /** @type {(EvidenceItem | null)[]} */
  const out = [];
  if (item?.structuralOnly && Array.isArray(item.reasons)) {
    for (const reason of item.reasons) {
      out.push(said('clue', reason?.detail?.delegated ? reasonText(reason) : structuralReason(reason?.code, pick), { inferred:true }));
    }
  }
  const place = savedPlace(top);
  if (place) {
    if (place.write) out.push(said('code', pick('この場所へ書き込む', 'Writes to this location'), { address:toAddress(place.write) }));
    if (place.storeCall) out.push(said('code', pick('保存する処理を呼ぶ', 'Calls the code that stores it'), { address:toAddress(place.storeCall) }));
    for (const entry of top.reasons || []) out.push(said('clue', reasonText(entry), { inferred:true }));
  }
  const why = top?.why?.length ? top.why : top?.evidence;
  if (Array.isArray(why)) {
    const codes = new Set(why.map((entry) => entry?.code));
    for (const entry of why) {
      // The exact name already says that the name matches.
      if (entry?.code === 'fn-name-match' && codes.has('fn-name-exact')) continue;
      out.push(evidenceItem(entry));
    }
  } else if (Array.isArray(item?.best?.reasons)) {
    for (const entry of item.best.reasons) out.push(said('clue', reasonText(entry), { inferred:true }));
  }
  for (const entry of claim?.contradictions ?? []) {
    out.push(said('against', evidenceItem(entry)?.text ?? (typeof entry === 'string' ? entry : entry?.text ?? entry?.summary)
      ?? pick('合わない記録がある', 'A record disagrees')));
  }
  if (Array.isArray(item?.missing)) {
    for (const code of item.missing) out.push(said('missing', missingText(code)));
  }
  if (Array.isArray(item?.users) && item.xrefsComplete === false) {
    out.push(said('missing', pick('参照の調査は一部だけです', 'The search for references is incomplete')));
  }
  const order = ['code', 'clue', 'against', 'missing'];
  const seen = new Set();
  return /** @type {EvidenceItem[]} */ (out.filter((entry) => entry && !seen.has(entry.text) && seen.add(entry.text)))
    .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
}

/** The first view: what was read in the code, two clues, and everything that speaks against. */
export function splitEvidence(items) {
  const room = { code:3, clue:2, against:Infinity, missing:1 };
  const shown = [], rest = [];
  // Without a line from the code the clues are all there is.
  if (!items.some((item) => item.group === 'code')) room.clue = 4;
  for (const item of items) (room[item.group]-- > 0 ? shown : rest).push(item);
  // Not worth a disclosure of its own.
  if (rest.length === 1) return { shown:items, rest:[] };
  return { shown, rest };
}

/** Name of the value or function a claim is about. `functionName` words an address. */
export function claimSubject(claim, functionName) {
  const top = claim?.source?.top;
  if (top?.className && top.field?.name) return `${top.className}.${top.field.name}`;
  const place = savedPlace(top);
  if (place) return place.label;
  // The address of a text is not a function.
  if (Array.isArray(claim?.source?.users)) return '';
  const address = top?.kind === 'field' || top?.kind === 'location' ? null : toAddress(claim?.address);
  return address == null ? '' : functionName(address);
}

/** What happens at the instruction of a claim, as far as the record says so. */
export function siteRole(claim, site) {
  if (!site) return '';
  const top = claim?.source?.top;
  const at = site.address;
  const same = (value) => toAddress(value) === at;
  if (at !== site.functionStart) {
    if ((top?.sites ?? []).some((entry) => (entry?.rmw ?? []).some((rmw) => same(rmw?.store?.address)))
        || (top?.why ?? top?.evidence ?? []).some((entry) => entry?.code === 'rmw-verified' && same(entry.detail?.address))
        || (top?.updates ?? []).some((entry) => same(entry?.store?.address))
        || (top?.evidence ?? []).some((entry) => /^fn-field-rmw/.test(entry?.code || '') && (entry.detail?.fields ?? []).some((field) => same(field?.storeAddr)))) return 'update';
    if ((top?.sites ?? []).some((entry) => same(entry?.firstStore))) return 'write';
    if ((top?.sites ?? []).some((entry) => same(entry?.storeCall))) return 'store-call';
  }
  return top?.kind === 'field' || top?.kind === 'location' ? 'use' : '';
}

/**
 * The conclusion in one or two short sentences. How sure it sounds follows the
 * verdict of the producer.
 * @param {any} claim
 * @param {{ goal: string, subject: string, role: string, functionName: string }} words
 * @returns {string}
 */
export function claimConclusion(claim, { goal, subject, role, functionName }) {
  const item = claim?.source;
  if (claim?.summary) return String(claim.summary);
  const verdict = claim?.verdict;
  if (item?.structuralOnly) {
    return pick('値の扱い方の形から選んだ関数です。何のための処理かは、まだ分かっていません。',
      'Chosen for how it handles a value. What it is for is not known yet.');
  }
  if (Array.isArray(item?.users) && !item?.goal) {
    const n = item.users.length;
    if (n) return pick(`この文字列を使うコードが ${count(n)} か所あります。`, n === 1 ? 'One place in the code uses this text.' : `${count(n)} places in the code use this text.`);
    return item.xrefsComplete === false
      ? pick('この文字列を使うコードは、調べた範囲では見つかっていません。', 'No code that uses this text was found in the part that was checked.')
      : pick('この文字列を直接使うコードは見つかっていません。', 'No code uses this text directly.');
  }
  if (!subject) return '';
  const value = !!savedPlace(item?.top) || (item?.top?.kind === 'field' && !!item.top.className);
  const first = verdict === 'contradicted'
    ? pick(`${subject} が候補ですが、合わない記録があります。`, `${subject} is a candidate, but a record disagrees.`)
    : verdict === 'confirmed'
      ? value ? pick(`「${goal}」は ${subject} に入っています。`, `“${goal}” is kept in ${subject}.`)
        : pick(`「${goal}」を扱うのは ${subject} です。`, `${subject} handles “${goal}”.`)
      : verdict === 'supported' || verdict === 'likely'
        ? value ? pick(`「${goal}」は ${subject} に入っている可能性が高いです。`, `“${goal}” is probably kept in ${subject}.`)
          : pick(`「${goal}」を扱うのは ${subject} の可能性が高いです。`, `${subject} probably handles “${goal}”.`)
        : pick(`${subject} が候補です。「${goal}」かどうかは、まだ確かめられていません。`, `${subject} is a candidate. Whether it is “${goal}” is not established.`);
  const second = role === 'update' ? pick(value ? `${functionName} が、下の行で書き換えます。` : '下の行で値を書き換えます。',
    value ? `${functionName} changes it on the marked line.` : 'It changes a value on the marked line.')
    : role === 'write' ? pick('下の行で値を書き込みます。', 'The marked line writes it.')
      : role === 'store-call' ? pick('下の行で、保存する処理を呼びます。', 'The marked line calls the code that stores it.')
        : role === 'use' && functionName ? pick(`${functionName} がこの値を使います。`, `${functionName} uses it.`) : '';
  return [first, second].filter(Boolean).join(pick('', ' '));
}

/** Second line of a row in the list: what this one is, and its best clue. */
export function claimLine(claim, functionName) {
  const subject = claimSubject(claim, functionName);
  if (subject) return subject;
  const users = claim?.source?.users;
  if (Array.isArray(users)) {
    return users.length ? pick(`${count(users.length)} か所で使われる文字列`, users.length === 1 ? 'Text used in 1 place' : `Text used in ${count(users.length)} places`)
      : pick('使う場所は未確認', 'No known use');
  }
  return claimEvidence(claim)[0]?.text ?? '';
}

