// @ts-check
import { normalizeIdentifierBoundaries, lookupForAutoGoal, isGraphicsGoal, isRuntimeGoal } from './goals.js';
export { isGraphicsGoal, isRuntimeGoal };

// These are likely integration roles, not proof of SDK/vendor identity. Match a
// whole owner role, never a substring such as "ad" in "load" or "level" in a selector.
const VALUE_SCOPE_GOALS = new Set(['hp', 'attack', 'defense', 'damage', 'money', 'level', 'stamina', 'item', 'score', 'gacha', 'speed', 'cooldown', 'mp', 'ammo', 'lives', 'resource']);
// REG-QUERY-HOMONYM (tests/wasm-query-rank.test.mjs): DamageRequest
// tied DamageCalculator. A request names an interface to the operation.
const EXTERNAL_VALUE_SCOPE_RE = /^(?:[a-z]{2,5} )?(?:(?:marketing ads?|ad network|advertising|ads?|billing|purchase|in app purchase|store kit) (?:(?:service|plugin|proxy|network|delegate|manager|adapter|bridge|helper|sdk)(?: |$))+(?:inventory|reward|manager|delegate|proxy)?|(?:purchase|billing|in app purchase) (?:result|product info))$| request(?: dto)?$/;
// REG-QUERY-HOMONYM (tests/wasm-query-rank.test.mjs): DamageEffect
// and Combat can share a method name. Preserve explicitly requested effects.
const UI_DIAGNOSTIC_SCOPE_RE = /(?:^| )(?:hud|ui|view|view model|view controller|panel|widget|label|dialog|logger|diagnostics|telemetry|reports?|effects?|animations?|sprites?|particles?)$|^(?:layer )?(?:dialog|panel|widget|view model|view controller) /;
const AD_INVENTORY_SCOPE_RE = /^(?:marketing )?(?:ads?|advertising) inventory$/;
const TRANSPORT_FRAME_SCOPE_RE = /^(?:request|response) [a-z]| (?:request|response) dto$/;
const TRANSPORT_TAIL_RE = / (?:request|response)$/;
const TRANSPORT_VERB_RE = /^(?:get|set|update|fetch|post|send|receive|submit|delete|create) /;
const TRANSPORT_NAMESPACE_RE = /\b(?:api|network|protocol|transport|wire|rpc|http)\b/;
const DISPLAY_LAYER_SCOPE_RE = /^layer (?:list|menu|screen|popup) [a-z]|^layer .+ (?:shop|menu|screen|popup|hud|view)$/;
const CURRENCY_GOALS = new Set(['money', 'medal', 'battle-money']);
const STORAGE_SCOPE_RE = / (?:ledger|repository|storage|database)$/;
const EXTERNAL_ERROR_SCOPE_RE = /^(?:marketing ads?|ad network|advertising|ads?|billing|in app purchase) (?:error|exception|diagnostic)(?: |$)/;

// The layers which a request names itself, one bit each: SDK, display, closure,
// transport and presentation. The engine receives them as options of a query.
const REQUESTED_SCOPES = [
  /\b(?:ads?|advertising|marketing|billing|purchase|iap|sdk|requests?|dto)\b|広告|課金|購入|リクエスト/,
  /\b(?:ui|hud|view|panel|widget|label|dialog|logger|logging|diagnostics|telemetry|reports?|effects?|animations?|sprites?|particles?)\b|表示|ログ|レポート|演出|エフェクト|アニメーション/,
  /\b(?:lambdas?|closures?|callbacks?)\b|ラムダ|クロージャ|コールバック/,
  /\b(?:requests?|responses?|api|network|protocol|packets?|dto|seriali[sz](?:e|ation))\b|通信|リクエスト|レスポンス|応答|プロトコル|パケット|シリアライズ/,
  /\b(?:ui|hud|view|layer|list|menu|screen|shop|popup|display|render(?:ing)?)\b|表示|画面|一覧|ショップ|メニュー|ポップアップ/,
];
export function requestedScopes(text) {
  const asked = normalizeIdentifierBoundaries(typeof text === 'string' ? text : '').toLowerCase();
  return REQUESTED_SCOPES.reduce((bits, re, i) => bits | (re.test(asked) ? 1 << i : 0), 0);
}

export function createPeripheralOwnerCheck(goal) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return owner => !!(lookup.scope(owner) & 32);
  const valueGoal = VALUE_SCOPE_GOALS.has(goal?.id) || goal?.expects?.store;
  // Respect requests specifically about integration/display/graphics layers.
  const asked = requestedScopes(goal?.text);
  const explicitExternal = asked & 1;
  const explicitDisplay = (asked & 2) || isGraphicsGoal(goal?.text, goal?.id);
  const owners = new Map();
  return (owner) => {
    if (!owner || !valueGoal) return false;
    let peripheral = owners.get(owner);
    if (peripheral === undefined) {
      const scope = owner.lastIndexOf('::');
      const leaf = owner.slice(scope < 0 ? 0 : scope + 2).replace(/\([^)]*\)$/, '');
      const norm = normalizeIdentifierBoundaries(leaf).toLowerCase().trim();
      peripheral = (!explicitExternal && (EXTERNAL_VALUE_SCOPE_RE.test(norm) || (CURRENCY_GOALS.has(goal?.id) && AD_INVENTORY_SCOPE_RE.test(norm)) || EXTERNAL_ERROR_SCOPE_RE.test(norm)))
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
// The engine numbers the second and later closures of a scope: lambda#2.
const LEXICAL_CLOSURE_COMPONENT = /(?:^|::)(?:lambda(?:#\d+)?|\{lambda[^}]*\}|[^:]*\$_\d+)(?=::|$)/;
export function createContextOnlyOwnerCheck(goal) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return owner => !!(lookup.scope(owner) & 64);
  const valueGoal = VALUE_SCOPE_GOALS.has(goal?.id) || goal?.expects?.store;
  const asked = requestedScopes(goal?.text), explicitClosure = asked & 4;
  const currencyGoal = CURRENCY_GOALS.has(goal?.id);
  const explicitTransport = asked & 8, explicitPresentation = asked & 16;
  const cached = new Map();
  return (owner) => {
    if (!valueGoal || typeof owner !== 'string' || !owner) return false;
    if (cached.has(owner)) return cached.get(owner);
    const closure = !explicitClosure && LEXICAL_CLOSURE_COMPONENT.test(owner);
    if (!currencyGoal || closure) return closure;
    const split = owner.lastIndexOf('::');
    const scope = normalizeIdentifierBoundaries(owner.slice(split < 0 ? 0 : split + 2)).toLowerCase().trim();
    const namespace = split < 0 ? '' : normalizeIdentifierBoundaries(owner.slice(0, split)).toLowerCase();
    const transport = TRANSPORT_FRAME_SCOPE_RE.test(scope)
      || (TRANSPORT_TAIL_RE.test(scope) && (TRANSPORT_VERB_RE.test(scope) || TRANSPORT_NAMESPACE_RE.test(namespace)));
    // A transport frame or presentation layer may still call or implement
    // business logic. Discount only the enclosing class name, not body evidence.
    const result = (!explicitTransport && !STORAGE_SCOPE_RE.test(scope) && transport)
      || (!explicitPresentation && !STORAGE_SCOPE_RE.test(scope) && DISPLAY_LAYER_SCOPE_RE.test(scope));
    cached.set(owner, result);
    return result;
  };
}

// Shared expression data for the automatic engine's owner classification.
export const presetScopeLexicon = {
  values: VALUE_SCOPE_GOALS,
  currencies: CURRENCY_GOALS,
  checks: [
    EXTERNAL_VALUE_SCOPE_RE, UI_DIAGNOSTIC_SCOPE_RE, AD_INVENTORY_SCOPE_RE, EXTERNAL_ERROR_SCOPE_RE,
    TRANSPORT_FRAME_SCOPE_RE, TRANSPORT_TAIL_RE, TRANSPORT_VERB_RE, TRANSPORT_NAMESPACE_RE,
    DISPLAY_LAYER_SCOPE_RE, STORAGE_SCOPE_RE, LEXICAL_CLOSURE_COMPONENT,
  ],
};
