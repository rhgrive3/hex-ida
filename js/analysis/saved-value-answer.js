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
const hex = value => `0x${value.toString(16).toUpperCase()}`;

// Whose value, which bound of it, or a value about it. A key such as "hp" does not say that it is the enemy's.
const OWNER = /敵|相手|味方|仲間|ボス|モンスター|フレンド|友達|他の|\bcpu\b|\b(?:enem(?:y|ies)|boss(?:es)?|opponents?|rivals?|all(?:y|ies)|monsters?|npcs?|teammates?|friends?|other)\b/iu;
const BOUND = /最大|最小|最高|最低|上限|下限|ハイスコア|ベスト|前回|累計|トップ|合計|次の|\b(?:max(?:imum)?|min(?:imum)?|limit|cap|high(?:est)?|low(?:est)?|best|previous|last|top|next|record)\b/iu;
const ABOUT = /価格|値段|費用|コスト|必要|倍率|確率|割合|報酬|単価|ボーナス|\b(?:costs?|prices?|required|needed|multiplier|rate|ratio|chance|rewards?|bonus)\b/iu;
const NUMBERED = /(?<![a-z_])(?:[b-z]\s*player|player(?:\s*[0-9]+|\s+[a-z])|[0-9]+\s*[pP]|[pP]\s*[0-9]+)(?![a-z])|プレイヤー\s*[a-z0-9]|[0-9]\s*人目|(?:level|lv\.?|レベル)\s*[0-9]+/iu;
/** Whether the question names more than the saved value. */
function asksForMore(goal, key) {
  let text = String(goal?.text ?? '').normalize('NFKC');
  // "player1" names the key itself, not somebody's value.
  if (key) text = text.split(new RegExp(`(?<![a-z0-9])${key.replace(/[^\p{L}\p{N}]/gu, '\\$&')}(?![a-z0-9])`, 'iu')).join(' ');
  return text.trim() !== '' && !presetLabelId(text) && [OWNER, BOUND, ABOUT, NUMBERED].some(re => re.test(text));
}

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
  return { goal, kind:'location', verdict:best.item.key != null && !rival && telling && !asksForMore(goal, best.item.key) ? VERDICT.LIKELY : VERDICT.AMBIGUOUS, top, runnerUp:null, missing:[],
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
