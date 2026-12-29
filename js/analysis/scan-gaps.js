// @ts-check
/** What a scan did not cover: extra-large functions, functions known in part,
 * bytes of code behind the window, and result rows over a table limit. */
export class ScanGaps {
  constructor() { /** @type {Set<bigint>} */ this.large = new Set(); this.partial = 0; this.bytes = 0; this.rows = 0; }
  /** @param {ScanGaps|null|undefined} other */
  add(other) {
    if (!other) return this;
    for (const addr of other.large) this.large.add(addr);
    // The engine counts functions but does not name them, so two scans may
    // mean the same ones. The larger count is a lower bound.
    this.partial = Math.max(this.partial, other.partial);
    this.bytes = Math.max(this.bytes, other.bytes);
    this.rows += other.rows;
    return this;
  }
}
