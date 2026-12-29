// @ts-check
// REG-INFERRED-NAMES (tests/ui/inferred-names.test.mjs): the engine inferred
// getCoinField_Abstruct_v11 for sub_10044…, but the list, the search and the
// function screen kept only the symbol. These helpers read the engine's cards;
// they infer nothing. The symbol and the address always stay the real identity.
import { pick } from '../i18n.js';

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
