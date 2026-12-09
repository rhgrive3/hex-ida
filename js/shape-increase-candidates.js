// @ts-check
import { SHAPE } from './shapes.js';

export const MAX_FIELDS = 8;
export const MAX_SITES_PER_FIELD = 8;

function contains(region, addr) {
  if (region?.vmAddr == null || region?.size == null) return false;
  const start = BigInt(region.vmAddr);
  return addr >= start && addr < start + BigInt(region.size);
}

/**
 * A bounded supplement to semantic ranking for explicitly increasing values.
 * Derive leads only from already collected RMW events, never from a plain
 * store or from the address of a queried field. Function ownership is separate
 * from knowing the end of the body, and neither proves the value's purpose.
 *
 * The sample is deliberately bounded (MAX_FIELDS x MAX_SITES_PER_FIELD) and
 * `limited` reports when it dropped eligible sites. That is a property of the
 * lead sample only: it never makes the semantic scan incomplete, and no
 * further scanning can lift it.
 */
export function collectIncreaseCandidates(shapes, program) {
  const candidates = new Map();
  if (!shapes?.size || typeof program?.functionStartOf !== 'function'
    || typeof program.functionRange !== 'function' || !Array.isArray(program.regions)) {
    return { candidates: [], limited:false };
  }

  const top = [];
  let eligible = 0;
  let siteSampleCapped = false;
  for (const shape of shapes.values()) {
    if (!shape.increases || ![1, 2, 4, 8].includes(shape.size)) continue;
    const dedicated = Array.isArray(shape.increaseSites);
    const samples = dedicated ? shape.increaseSites : (shape.sites || []);
    const sites = samples.slice(0, MAX_SITES_PER_FIELD).filter((site) =>
      typeof site?.addr === 'bigint' && (dedicated
        || ((site.flags & SHAPE.INCREASE) !== 0 && (site.flags & SHAPE.CROSS) === 0)));
    siteSampleCapped ||= shape.increaseSitesCapped === true;

    if (!sites.length) continue;
    eligible++;
    const weight = (shape.identityKnown ? MAX_SITES_PER_FIELD + 1 : 0)
      + new Set(sites.map((site) => site.addr)).size;
    const first = sites.reduce((lo, {addr}) => addr < lo ? addr : lo, sites[0].addr);
    const sample = { shape, sites, weight, first };
    const pos = top.findIndex((row) => weight > row.weight
      || (weight === row.weight && (first < row.first
        || (first === row.first && String(shape.key) < String(row.shape.key)))));
    if (pos >= 0) top.splice(pos, 0, sample);
    else if (top.length < MAX_FIELDS) top.push(sample);
    if (top.length > MAX_FIELDS) top.pop();
  }
  for (const { shape, sites } of top) {
    for (const { addr:site } of sites) {
      const addr = program.functionStartOf(site);
      if (typeof addr !== 'bigint' || addr > site) continue;
      if (!program.regions.some((region) => contains(region, addr) && contains(region, site))) continue;
      const range = program.functionRange(addr);
      if (!range || range.start !== addr || (range.end != null && site >= range.end)) continue;
      if (!candidates.has(addr)) {
        candidates.set(addr, {
          addr, site, offset:shape.offset,
          identityKnown:shape.identityKnown === true,
          rangeKnown:range.end != null,
          complete:shapes.complete === true,
        });
      }
    }
  }
  return { candidates:[...candidates.values()], limited:siteSampleCapped || eligible > MAX_FIELDS };
}
