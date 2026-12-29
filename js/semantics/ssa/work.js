// @ts-check
import { fail, positiveInteger } from '../../core/validation.js';

export const DEFAULT_MAX_WORK_ITEMS = 4194304;

export function assertNotAborted(options) {
  if (options?.signal?.aborted) {
    const error = new Error('semantic-ssa-cancelled');
    error.name = 'AbortError';
    throw error;
  }
}

export function limit(options, key, defaults) {
  if (options?.budget?.[key] == null) return defaults[key];
  return positiveInteger(options.budget[key], `semantic-ssa-invalid-budget-${key}`);
}

export function maxWorkItems(options) {
  return options?.budget?.maxWorkItems == null ? DEFAULT_MAX_WORK_ITEMS : positiveInteger(options.budget.maxWorkItems, 'semantic-ssa-invalid-budget-maxWorkItems');
}

export function makeWorkCounter(options) {
  let used = 0;
  const maximum = maxWorkItems(options);
  const tick = () => {
    assertNotAborted(options);
    if (++used > maximum) fail('semantic-ssa-budget-exceeded-maxWorkItems');
  };
  tick.remaining = () => maximum - used;
  return tick;
}
