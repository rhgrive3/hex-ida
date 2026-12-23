// @ts-check
import { apiDictionarySnapshot } from '../blocks-base.js';
import { extraApiDictionarySnapshot } from '../api-cross-binary-families.js';
import { encodeLexicon, scanLexicon } from './auto-rank-text.js';

let entries, dictionary;

// The first matching entry wins. Keep the precise ABI table ahead of
// family rules, including entries that do not contribute a map category.
export function autoApiBatch(names) {
  if (!dictionary) {
    entries = [...apiDictionarySnapshot(), ...extraApiDictionarySnapshot()];
    dictionary = encodeLexicon(entries.map(({ re }, i) => [7, i, re]));
  }
  const texts = names.map(name => typeof name === 'string' ? name : '');
  const result = new Array(names.length).fill(null);
  for (const hit of scanLexicon(dictionary, texts, 9)) {
    const a = entries[hit.id];
    // #4625: RegExp.compile can mutate a frozen RegExp. Never expose the
    // cached regex or share one record across calls.
    const re = new RegExp(a.re.source, a.re.flags);
    if (Object.isFrozen(a.re)) Object.freeze(re);
    result[hit.index] = Object.freeze({ ...a, re });
  }
  return result;
}
