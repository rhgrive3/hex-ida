// @ts-check
export { isPlainObject as isPlainRecord } from '../core/validation.js';

export function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  return target;
}
