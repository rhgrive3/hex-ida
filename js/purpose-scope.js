import { normalizeIdentifierBoundaries } from './goals.js';

// These are likely integration roles, not proof of SDK/vendor identity. Match a
// whole owner role, never a substring such as "ad" in "load" or "level" in a selector.
const VALUE_SCOPE_GOALS = new Set(['hp', 'attack', 'defense', 'damage', 'money', 'level', 'stamina', 'item', 'score', 'gacha', 'speed', 'cooldown']);
const EXTERNAL_VALUE_SCOPE_RE = /^(?:[a-z]{2,5} )?(?:(?:marketing ads?|ad network|advertising|ads?|billing|purchase|in app purchase|store kit) (?:(?:service|plugin|proxy|network|delegate|manager|adapter|bridge|helper|sdk)(?: |$))+(?:inventory|reward|manager|delegate|proxy)?|(?:purchase|billing|in app purchase) (?:result|product info))$/;
const UI_DIAGNOSTIC_SCOPE_RE = /(?:^| )(?:hud|ui|view|view model|view controller|panel|widget|label|dialog|logger|diagnostics|telemetry)$|^(?:layer )?(?:dialog|panel|widget|view model|view controller) /;
const EXTERNAL_ERROR_SCOPE_RE = /^(?:marketing ads?|ad network|advertising|ads?|billing|in app purchase) (?:error|exception|diagnostic)(?: |$)/;

export function createPeripheralOwnerCheck(goal) {
  const valueGoal = VALUE_SCOPE_GOALS.has(goal?.id) || goal?.expects?.store;
  // Respect requests specifically about integration/display layers.
  const asked = normalizeIdentifierBoundaries(typeof goal?.text === 'string' ? goal.text : '').toLowerCase();
  const explicitExternal = /\b(?:ads?|advertising|marketing|billing|purchase|iap|sdk)\b|広告|課金|購入/.test(asked);
  const explicitDisplay = /\b(?:ui|hud|view|panel|widget|label|dialog|logger|logging|diagnostics|telemetry)\b|表示|ログ/.test(asked);
  const owners = new Map();
  return (owner) => {
    if (!owner || !valueGoal) return false;
    let peripheral = owners.get(owner);
    if (peripheral === undefined) {
      const scope = owner.lastIndexOf('::');
      const leaf = owner.slice(scope < 0 ? 0 : scope + 2).replace(/\([^)]*\)$/, '');
      const norm = normalizeIdentifierBoundaries(leaf).toLowerCase().trim();
      peripheral = (!explicitExternal && (EXTERNAL_VALUE_SCOPE_RE.test(norm) || EXTERNAL_ERROR_SCOPE_RE.test(norm)))
        || (!explicitDisplay && UI_DIAGNOSTIC_SCOPE_RE.test(norm));
      owners.set(owner, peripheral);
    }
    return peripheral;
  };
}

// Demanglers expose closure identities with local scopes in their names. A
// term inside that scope names the context that created the callback, not what
// the callback writes. Keep it as weak ownership evidence; true symbol, body,
// and reference observations are independent. Do not damp a scoped callback
// investigation or ordinary class names with coincidental substrings.
const LEXICAL_CLOSURE_COMPONENT = /(?:^|::)(?:lambda|\{lambda[^}]*\}|[^:]*\$_\d+)(?=::|$)/;
export function createContextOnlyOwnerCheck(goal) {
  const valueGoal = VALUE_SCOPE_GOALS.has(goal?.id) || goal?.expects?.store;
  const query = normalizeIdentifierBoundaries(typeof goal?.text === 'string' ? goal.text : '');
  const explicitClosure = /\b(?:lambdas?|closures?|callbacks?)\b|ラムダ|クロージャ|コールバック/i.test(query);
  return (owner) => !!(valueGoal && !explicitClosure && typeof owner === 'string' && LEXICAL_CLOSURE_COMPONENT.test(owner));
}
