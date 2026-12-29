/** Insertion-ordered LRU on top of Map. Bounded so memory cannot creep up. */
export class LRU {
  constructor(limit) {
    this.map = new Map();
    this.resize(limit);
  }
  resize(limit) {
    // Capacity is a resource authority: only a primitive non-negative safe
    // integer may define it. Coercing strings/arrays/booleans or flooring
    // fractions would silently redefine the bound the caller specified (#5363).
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError('LRU limit must be a finite non-negative safe integer');
    }
    this.limit = limit;
    this._trim();
  }
  keys() { return this.map.keys(); }
  _trim() {
    while (this.map.size > this.limit) {
      this.map.delete(this.map.keys().next().value);
    }
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const v = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }
  has(key) { return this.map.has(key); }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    this._trim();
  }
  delete(key) { return this.map.delete(key); }
  clear() { this.map.clear(); }
  get size() { return this.map.size; }
}
