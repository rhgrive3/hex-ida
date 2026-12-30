// @ts-check
import { verdictRank } from '../evidence.js';
import { savedValueDecision, savedValueRow } from './auto-fusion-wasm.js';
import { presetLabelId } from '../goals.js';

/* REG-SAVED-VALUE-ANSWER (tests/saved-value-answer.test.mjs).
 *
 * The program's own save code pairs a key such as "coin" with one place in
 * memory, and the engine lists each instruction that touches the place
 * (cpp/src/analysis/state_key_*.cpp). The ranking put that writer first, but the
 * answer above it was an unrelated field that merely had a matching name. These
 * rows name the place, its offset and the writing instruction, so they are the
 * answer. This module reads the question and turns the engine's rows and its
 * decision into that answer.
 *
 * The engine lets only a key count that names the subject of the question and
 * nothing longer (REG-STATE-KEY-SUBJECT in auto_rank_score.cpp). It is a name that
 * the program gave the value, not proof of what the value means on screen, so the verdict never says "confirmed". */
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
  if (key) text = text.split(new RegExp(`(?<![a-z0-9])${key.replace(/[\\^$.*+?()[\]{}|\/]/g, '\\$&')}(?![a-z0-9])`, 'iu')).join(' ');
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
    // REG-MEMBER-MASKED (tests/member-masked-value.test.mjs): a value kept XORed with a key has no
    // plain store, so the search for a place answered with an unrelated counter. Where both halves
    // are is known here, and a text beside the calls of its writer names it. That is no key: never "likely".
    // Whether the two halves are a place that can answer is the engine's word (member_scan.cpp).
    const mask = reason.code === 'value-form' && d?.text && !d.delegated && (d.adds || d.subtracts) ? d.masked : null;
    if (mask?.place) return { item:{ key:null, mask, place:{ base:0n, register:`x${mask.parameter - 1}`, offset:mask.offset, size:mask.size, indirect:false },
      uses:[{ addr:candidate.addr, site:d.site, points:reason.points, writes:true, setter:mask.setter, serializer:false }] }, reason };
    if (reason.code !== 'state-key' || !d?.writes || d.serializer) continue;
    const item = items.find(row => row.place && row.key === d.key && row.uses.some(use => use.site === d.site));
    if (item) return { item, reason };
  }
  return null;
}

/**
 * `pin`, or the saved value when that says more. A likely place without a name
 * (x19 + 416) gives way to one that the program itself saves as "score". A
 * likely field has a name of its own, and a likely function may be all that a
 * question about a routine asks for, so both stay. The engine decides that, the
 * verdict and which writes belong to the answer (`saved_value` in auto_fusion.cpp).
 */
export function preferSavedValue(pin, goal, ranked, { stateKeys = null, countdowns = null } = {}, symbols = null) {
  // Purchases and logins are routines. A saved "receipt" is not where they happen.
  if (goal?.expects?.call) return pin;
  const items = stateKeys?.items || [], timers = countdowns?.rows || [], places = (ranked || []).slice(0, 4096).map(c => savedPlace(c, items, timers)),
    from = savedValueRow(places.map((place, i) => ({ saved:!!place, form:!!ranked[i]?.reasons?.some(r => r.code === 'value-form') }))), best = places[from];
  if (!best) return pin;
  const cell = best.item.place, savedAs = best.item.key;
  // One row per write. The further writes of a function follow its listed one.
  const writes = [];
  for (const use of best.item.uses) if (use.writes) {
    const access = writes.length;
    for (const part of [null, ...use.parts || []]) writes.push({ ...use, ...part, access });
  }
  const placeId = i => {
    const other = places[i]?.item.place;
    return !other ? 0 : other.base === cell.base && other.register === cell.register && other.offset === cell.offset && other.indirect === cell.indirect ? 1 : 2;
  };
  const { answer, verdict, order } = savedValueDecision({
    others:!!best.reason.detail?.others?.length, points:best.reason.points, named:savedAs != null, asksForMore:asksForMore(goal, savedAs),
    known:pin?.top ? verdictRank(pin.verdict) : -1, knownPlace:pin?.kind === 'location',
  }, ranked.slice(from, 4096).map((candidate, i) => ({ score:candidate.score, place:placeId(from + i) })),
  writes.map(use => ({ ...use, first:use.addr === ranked[from].addr })));
  if (!answer) return pin;
  const writers = order.map(i => writes[i]);
  // earn() ends in `B set`: a call that gets the new value stored, not a store. A patch there would skip set().
  const sites = writers.map(use => ({ addr:use.addr, first:use.site, firstStore:use.setter ? null : use.site, addrs:[use.site], loads:0, stores:use.setter ? 0 : 1,
    ...(use.setter && { storeCall:use.site }),
    name:symbols?.nameAt?.(use.addr) ?? null }));
  // The instruction's own bytes: a value and its mask are one saved cell. An
  // address below its base is one address, so only an indirect one keeps a sign.
  const at = BigInt(cell.offset) + BigInt(writers[0].at ?? 0), fold = !cell.indirect && at < 0n;
  const place = { base:fold ? cell.base + at : cell.base, offset:fold ? 0n : at };
  const top = {
    key:`${cell.indirect ? '*' : ''}${cell.base}:${cell.offset}`, kind:'location', name:null,
    base:cell.register ? cell.register : cell.indirect ? `*(${hex(place.base)})` : hex(place.base), offset:place.offset, size:writers[0].width === undefined ? cell.size : writers[0].width,
    fromSave:!best.item.mask, savedAs, ...(best.item.mask && { masked:{ ...best.item.mask, callers:best.reason.detail.callers ?? [] } }), functions:sites.slice(0, 12).map(({ addr, name }) => ({ addr, name })), sites, siteCount:sites.length,
    updates:[], evidence:[], verifications:[], reasons:[best.reason],
  };
  return { goal, kind:'location', verdict, top, runnerUp:null, missing:[],
    candidates:[top], universe:1, checked:0, changeSites:sites.slice(0, 40) };
}
