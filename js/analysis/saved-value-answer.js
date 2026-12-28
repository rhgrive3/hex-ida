// @ts-check
import { VERDICT, verdictRank } from '../evidence.js';
import { presetLabelId } from '../goals.js';

/* REG-SAVED-VALUE-ANSWER (tests/saved-value-answer.test.mjs).
 *
 * The program's own save code pairs a key such as "coin" with one place in
 * memory, and the engine lists each instruction that touches the place
 * (cpp/src/analysis/state_key_*.cpp). The ranking put that writer first, but the
 * answer above it was an unrelated field that merely had a matching name. These
 * rows name the place, its offset and the writing instruction, so they are the
 * answer. This module only turns the engine's rows into that answer.
 *
 * The engine lets only a key count that names the subject of the question and
 * nothing longer (REG-STATE-KEY-SUBJECT in auto_rank_score.cpp). It is a name that
 * the program gave the value, not proof of what the value means on screen, so the verdict never says "confirmed". */
const RIVAL = 0.85;
// Points of a plain reset in state_key_rank.cpp. A place that dozens of
// functions write gets less, because it singles out nobody.
const TELLING = 18;
const REQUEST = /増(?:える|えた|やす|やし|や|加)|減(?:る|った|らす|らし|ら|少)|加算|減算|獲得|取得|入手|上が[るり]|上昇|変わ[るり]|変化|変更|更新|変え[るた]?|保存|書き?換え[るた]?|場所|処理|関数|メソッド|命令|コード|アドレス|メモリ|変数|フィールド|所持|残高|金額|現在|自分|数値|数|値|量|所|どこ|探す|する|される|され|した|して|いる|たい|こと|とき|時|の|が|を|は|に|へ|で|と|も|や|な|[\s・、。?？!！]+/gu;
const REQUEST_WORDS = new Set(('a an the is are was be of for in at to by on and or my me i where which what when how does do find show get gets set sets add adds added '
  + 'increase increases increased decrease decreases gain gains gained earn earns earned change changes changed update updates save saved store stored write writes '
  + 'value values amount balance number count counter total place location function method code address memory field variable current player user').split(' '));

/** Whether the question names more than the goal, like the enemy's HP or a maximum. A key such as "hp" does not answer that part. */
function asksForMore(goal) {
  const text = String(goal?.text ?? '');
  if (!text || presetLabelId(text)) return false;
  let rest = text.normalize('NFKC');
  for (const re of goal.strong || []) rest = rest.replace(new RegExp(re.source, re.flags.replace(/[gy]/g, '') + 'g'), ' ');
  rest = rest.replace(REQUEST, ' ');
  return (rest.match(/[a-z]{2,}|[^\s\x00-\x7f]/giu) || []).some(word => !REQUEST_WORDS.has(word.toLowerCase()) && word !== 's');
}
const hex = value => `0x${value.toString(16).toUpperCase()}`;

function savedPlace(candidate, items, timers) {
  for (const reason of candidate?.reasons || []) {
    const d = reason.detail;
    // A timer that the whole program shares has a place and a write, but no name.
    if (reason.code === 'countdown' && d?.shared) {
      const timer = timers.find(row => row.site === d.site && row.writes && row.place);
      if (timer) return { item:{ key:null, place:timer.place, uses:[{ ...timer, points:reason.points, serializer:false }] }, reason };
    }
    if (reason.code !== 'state-key' || !d?.writes || d.serializer) continue;
    const item = items.find(row => row.place && row.key === d.key && row.uses.some(use => use.site === d.site));
    if (item) return { item, reason };
  }
  return null;
}

/** The place that the best ranked function writes, or null when it is not a saved value. */
function savedValueAnswer(goal, ranked, { stateKeys = null, countdowns = null } = {}, symbols = null) {
  // Purchases and logins are routines. A saved "receipt" is not where they happen.
  if (goal?.expects?.call) return null;
  const items = stateKeys?.items || [], timers = countdowns?.rows || [], best = savedPlace(ranked?.[0], items, timers);
  if (!best) return null;
  const { uses } = best.item, cell = best.item.place, key = `${cell.indirect ? '*' : ''}${cell.base}:${cell.offset}`;
  const rival = ranked.slice(1).some(candidate => {
    const other = candidate.score >= RIVAL * ranked[0].score ? savedPlace(candidate, items, timers)?.item.place : null;
    return other && (other.base !== cell.base || other.offset !== cell.offset || other.indirect !== cell.indirect);
  }) || !!best.reason.detail?.others?.length;
  // The best function first, then every other writer of the same place.
  const writers = uses.filter(use => use.writes).sort((a, b) =>
    Number(b.addr === ranked[0].addr) - Number(a.addr === ranked[0].addr) || Number(a.serializer) - Number(b.serializer) || b.points - a.points);
  const sites = writers.map(use => ({ addr:use.addr, first:use.site, firstStore:use.site, addrs:[use.site], loads:0, stores:1,
    name:symbols?.nameAt?.(use.addr) ?? null }));
  // The instruction's own bytes: a value and its mask are one saved cell. An
  // address below its base is one address, so only an indirect one keeps a sign.
  const at = BigInt(cell.offset) + BigInt(writers[0].at ?? 0), fold = !cell.indirect && at < 0n;
  const place = { base:fold ? cell.base + at : cell.base, offset:fold ? 0n : at };
  const telling = best.reason.points == null || best.reason.points >= TELLING;
  const top = {
    key, kind:'location', name:null, base:cell.indirect ? `*(${hex(place.base)})` : hex(place.base), offset:place.offset, size:writers[0].width === undefined ? cell.size : writers[0].width,
    fromSave:true, savedAs:best.item.key, functions:sites.slice(0, 12).map(({ addr, name }) => ({ addr, name })), sites, siteCount:sites.length,
    updates:[], evidence:[], verifications:[], reasons:[best.reason],
  };
  return { goal, kind:'location', verdict:best.item.key != null && !rival && telling && !asksForMore(goal) ? VERDICT.LIKELY : VERDICT.AMBIGUOUS, top, runnerUp:null, missing:[],
    candidates:[top], universe:1, checked:0, changeSites:sites.slice(0, 40) };
}

/**
 * `pin`, or the saved value when that says more. A likely place without a name
 * (x19 + 416) gives way to one that the program itself saves as "score". A
 * likely field has a name of its own, and a likely function may be all that a
 * question about a routine asks for, so both stay.
 */
export function preferSavedValue(pin, goal, ranked, evidence, symbols = null) {
  const known = pin?.top ? verdictRank(pin.verdict) : -1;
  if (known > verdictRank(VERDICT.LIKELY)) return pin;
  const saved = savedValueAnswer(goal, ranked, evidence, symbols);
  if (!saved) return pin;
  return known <= verdictRank(VERDICT.AMBIGUOUS) || (pin.kind === 'location' && saved.verdict === VERDICT.LIKELY) ? saved : pin;
}
