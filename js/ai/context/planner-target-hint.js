import { compileGoal } from '../../goalc.js';

function ownString(value, key, max) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') return null;
  const text = descriptor.value.trim();
  return text ? text.slice(0, max) : null;
}

/*
 * Per target kind, the own string fields that may name the planner term, in
 * preference order, with the maximum length kept from each. The first
 * non-blank field wins and is reported as the hint's `source`. Null-prototype
 * so an attacker-chosen `kind` such as `constructor` never matches.
 */
const TARGET_HINT_FIELDS = Object.freeze(Object.assign(Object.create(null), {
  field: Object.freeze([['label', 1024]]),
  'binary-string': Object.freeze([['text', 2048], ['address', 128]]),
  function: Object.freeze([['name', 1024], ['address', 128]]),
  instruction: Object.freeze([['text', 2048], ['address', 128]]),
}));

export function normalizePlannerTargetHint(value) {
  const kind = ownString(value, 'kind', 64);
  const fields = kind ? TARGET_HINT_FIELDS[kind] : undefined;
  if (!fields) return null;
  for (const [source, max] of fields) {
    const term = ownString(value, source, max);
    if (term) return Object.freeze({ kind, source, term });
  }
  return null;
}

export function plannerGoalWithTargetHint(goal, value) {
  const targetHint = normalizePlannerTargetHint(value);
  if (!targetHint) return goal;
  const query = typeof goal === 'string' ? compileGoal(goal) : goal;
  if (!query || typeof query !== 'object' || Array.isArray(query)) return goal;
  const entity = query.entity && typeof query.entity === 'object' && !Array.isArray(query.entity) ? query.entity : {};
  const terms = Array.isArray(entity.terms) ? entity.terms : [];
  return {
    ...query,
    entity: { ...entity, terms: [targetHint.term, ...terms] },
    targetHint,
  };
}
