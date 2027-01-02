// @ts-check
// REG-INFERRED-NAMES (tests/ui/inferred-names.test.mjs): the engine inferred
// getCoinField_Abstruct_v11 for sub_10044…, but the list, the search and the
// function screen kept only the symbol. These helpers read the engine's cards;
// they infer nothing. The symbol and the address always stay the real identity.
import { pick } from '../i18n.js';
import { evidenceExcerpt } from '../format.js';

const UNNAMED = /^(?:sub_|loc_|fun_)[0-9a-f]+$/i;
const YIELD_EVERY = 4096;

export const isUnnamed = name => UNNAMED.test(String(name ?? ''));

/**
 * The inferred name of one engine card. A low confidence card only repeats the
 * folder ("機能不明"), so it is not a name.
 * @returns {{ name: string, confidence: string, reasons: string[] } | null}
 */
export function readInferredName(card) {
  const naming = card?.naming ?? card;
  const name = naming?.nameEn;
  if (typeof name !== 'string' || !name || naming.confidence === 'low') return null;
  return { name, confidence:naming.confidence || '', reasons:Array.isArray(naming.reasons) ? naming.reasons.map(String) : [] };
}

export function inferredNameAt(app, address) {
  if (address == null) return null;
  try { return readInferredName(app?.v6Workbench?.getSemanticName?.(BigInt(address))); } catch { return null; }
}

/** A file symbol or an explicit user rename is stronger than a suggested label. */
export function workspaceInferredName(app, address) {
  if (address == null) return null;
  const symbols = app?.symbols;
  const declaredName = symbols?.originalExact?.(address)?.name;
  if ((declaredName && !isUnnamed(declaredName)) || symbols?.exact?.(address)?.mine) return null;
  return inferredNameAt(app, address);
}

/**
 * What a function row shows beside its symbol: always for a function without a
 * name, otherwise only when the search found it by the inferred name. A real
 * name is better evidence and does not need a second one next to it.
 */
export function inferredForRow(app, item) {
  if (item?.addr == null) return '';
  return item.inferred || (isUnnamed(item.name) ? inferredNameAt(app, item.addr)?.name ?? '' : '');
}

export const inferredText = name => pick('推定 ', 'Inferred ') + name;

/** Why the engine chose the name: its confidence, then what it saw. */
export const inferredGrounds = ({ confidence, reasons }) => [
  confidence === 'high' ? pick('確からしさ 高', 'High confidence')
    : confidence === 'medium' ? pick('確からしさ 中', 'Medium confidence') : '',
  ...reasons,
].filter(Boolean);

// REG-VSLOT-NAME (tests/ui/virtual-slot-names.test.mjs): the class page showed
// LayerSpriteInformation::vslot[1] although the engine has a card for each slot.
// Not every card is a name. cocos2d_CCNode_vfunc_25 repeats the class and the
// slot, methodOfCoin says no action, and saveLayerSpriteInformation came from a
// changed counter alone, in a destructor. Only an action that the body, a text
// or a call of the function itself shows is offered as an inferred name.
const SLOT_ONLY = /_vfunc_\d+$|^(?:process|methodOf|relatedTo)(?:[A-Z_]|$)/;
/** Does the inferred name say only where the function belongs, not what it does? */
export const saysNoAction = name => SLOT_ONLY.test(String(name ?? ''));
const BODY_ACTION = /_v\d+$/;
const SAVE_ACTION = /^save(?:[A-Z]|$)|AndSave/;
const SAVE_EVIDENCE = /save(?!r)|persist|fwrite|serializ|setobject|userdefaults|sqlite3_(?:exec|step)|keychain|secitem/i;
const RUNTIME_CALL = /^_*(?:Z(?:dl|da|nw|na)|free|malloc|calloc|cxa_|Unwind_|str(?:len|cmp)|mem(?:cpy|move|set))/;

/** What is known of the code in one vtable slot, without the slot itself. */
function virtualSlotEvidence(app, address) {
  const card = app?.v6Workbench?.getSemanticName?.(address) ?? null;
  const link = app?.v6Workbench?.getCxxRtti?.()?.byFunction?.get?.(address) ?? null;
  const strings = Array.isArray(card?.evidence?.ownStrings) ? card.evidence.ownStrings.map(String).filter(Boolean) : [];
  const calls = Array.isArray(card?.evidence?.apiCalls) ? card.evidence.apiCalls.map(String).filter(call => !RUNTIME_CALL.test(call)) : [];
  let inferred = readInferredName(card)?.name ?? null;
  if (inferred && (SLOT_ONLY.test(inferred) || (!BODY_ACTION.test(inferred)
      && !(SAVE_ACTION.test(inferred) ? [...strings, ...calls].some(text => SAVE_EVIDENCE.test(text)) : strings.length || calls.length)))) inferred = null;
  return { inferred, text:strings[0] ?? null, owner:link && !link.isShared && link.primaryOwner || null };
}

/**
 * The words of one row of virtual functions: the real name, or the number of
 * the slot, then what else identifies the code.
 * @param {any} app
 * @param {{ addr: bigint | null, slot: number | null, name?: string | null }} method
 * @param {string} className the class whose page this is
 */
export function virtualSlotWords(app, { addr, slot, name = null }, className) {
  const number = slot == null ? pick('仮想関数', 'Virtual function') : pick(`仮想関数 ${slot}番`, `Virtual function #${slot}`);
  const real = name && !isUnnamed(name) ? name : null;
  if (addr == null) return { number, real, details:[] };
  const { inferred, text, owner } = virtualSlotEvidence(app, addr);
  return { number, real, details:[
    !real && inferred && inferredText(inferred),
    owner && owner !== className && pick(`${owner} の実装`, `from ${owner}`),
    !real && !inferred && text && pick(`「${evidenceExcerpt(text, 36)}」を参照`, `refers to “${evidenceExcerpt(text, 36)}”`),
  ].filter(Boolean) };
}

/** @type {WeakMap<object, { source: any, lower: (string | null)[] }>} */
const searchCache = new WeakMap();

/**
 * Lower-case inferred names in the order of `entries`, for the function search.
 * Built on the first text search (about 180,000 cards in bainary-test), then
 * kept until the entries or the engine's name set change.
 * @param {any} app
 * @param {{ addr: bigint }[]} entries
 * @param {(signal?: AbortSignal) => Promise<void>} pause
 * @param {AbortSignal} [signal]
 * @returns {Promise<(string | null)[] | null>}
 */
export async function inferredSearchNames(app, entries, pause, signal) {
  const source = app?.v6Workbench?.getSemanticNames?.() ?? null;
  if (!source) return null;
  const cached = searchCache.get(entries);
  if (cached?.source === source) return cached.lower;
  const lower = new Array(entries.length).fill(null);
  for (let i = 0; i < entries.length; i++) {
    if (i && i % YIELD_EVERY === 0) {
      await pause(signal);
      // Another file or a newer analysis: these names are no longer its names.
      if ((app.v6Workbench?.getSemanticNames?.() ?? null) !== source) return inferredSearchNames(app, entries, pause, signal);
    }
    const found = inferredNameAt(app, entries[i].addr);
    if (found) lower[i] = found.name.toLowerCase();
  }
  searchCache.set(entries, { source, lower });
  return lower;
}
