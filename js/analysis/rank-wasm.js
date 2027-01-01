// @ts-check
import { getEngineMode, recordFallback } from '../core/hex-engine-bridge.js';
import { runAutoBatch } from '../core/wasm-auto-batch.js';

const MAX_PATTERNS = 512;
const PATTERN_BYTES = 40;
const MAX_TEXT = 4096;
const MAX_BATCH = 8192;
const MAX_BYTES = 4 * 1024 * 1024;
const CHECK_JS = 0xffffffff;

// Compile the *same* ASCII branches that buildDualMatcher admits. Only a
// Boolean test is needed, so a trailing \w* may consume zero characters.
// A new, unsupported grammar disables this optimization for the dictionary.
export function compilePresetRules(branches) {
  const bytes = new Uint8Array(MAX_PATTERNS * PATTERN_BYTES);
  const words = new Uint32Array(bytes.buffer);
  let count = 0;
  function add(source, mask, boundary, depth) {
    if (depth > 8 || count === MAX_PATTERNS) return false;
    // Only non-optional groups of simple alternatives are distributive.
    const group = /\(\?:([^()]+)\)(?![?*+{])/.exec(source);
    if (group) {
      return group[1].split('|').every(part =>
        add(source.slice(0, group.index) + part + source.slice(group.index + group[0].length), mask, boundary, depth + 1));
    }
    const choice = /\[cs\]|\\d|[a-z_]\?/.exec(source);
    if (choice) {
      const options = choice[0] === '[cs]' ? ['c', 's']
        : choice[0] === '\\d' ? [...'0123456789'] : ['', choice[0][0]];
      return options.every(part => add(source.replace(choice[0], part), mask, boundary, depth + 1));
    }
    let flags = boundary ? 4 : 0;
    if (source.startsWith('\\b')) { flags |= 1; source = source.slice(2); }
    if (source.endsWith('\\b')) { flags |= 2; source = source.slice(0, -2); }
    else if (source.endsWith('\\w*')) source = source.slice(0, -3);
    let forbidden = 0;
    if (/\(\?![a-z]\)$/.test(source)) {
      forbidden = source.charCodeAt(source.length - 2);
      source = source.slice(0, -5);
    }
    // REG-RANK-MASK (tests/wasm-auto-rank.test.mjs): the dot in
    // GameState.Save is a literal byte. Never compile a wildcard as one.
    const term = /^((?:[a-z0-9_:/]|\\\.){2,})(?:\[\\s_-\]([*?])([a-z0-9]+))?$/.exec(source.replaceAll('\\/', '/'));
    if (!term || !mask || mask >>> 31) return false;
    const left = term[1].replaceAll('\\.', '.'), right = term[3] || '', literal = left + right;
    // The native matcher implements a boundary as an adjacent non-word.
    if (literal.length > 32 || (flags & 1 && !/^\w/.test(left)) || (flags & 2 && !/\w$/.test(literal))) return false;
    const offset = count++ * PATTERN_BYTES;
    words[offset / 4] = mask;
    bytes[offset + 4] = flags | (term[2] === '?' ? 8 : 0);
    bytes[offset + 5] = left.length;
    bytes[offset + 6] = right.length;
    bytes[offset + 7] = forbidden;
    for (let i = 0; i < literal.length; i++) bytes[offset + 8 + i] = literal.charCodeAt(i);
    return true;
  }
  for (const { source, mask, boundary } of branches) {
    if (!add(source, mask, boundary, 0)) return null;
  }
  return count ? bytes.slice(0, count * PATTERN_BYTES) : null;
}

// Return pairs [raw match, additional match] for all goals at once.
// Additional matches are conservative for callables (mode 0), exact for
// normalized boundary rules (1) and normalized full text (2).
export function scanPresetRules(rules, texts, mode) {
  if (getEngineMode() === 'js') return null;
  if (!rules || !rules.length || rules.length > MAX_PATTERNS * PATTERN_BYTES ||
      rules.length % PATTERN_BYTES || !Number.isInteger(mode) || mode < 0 || mode > 2) {
    recordFallback('auto_match_goals:unsupported_rules');
    return null;
  }
  if (!Array.isArray(texts) || texts.length > 1_000_000) {
    recordFallback('auto_match_goals:batch_domain');
    return null;
  }
  const total = texts.length;
  const all = new Uint32Array(total * 2);
  for (let base = 0; base < total;) {
    let count = 0, bytes = rules.length;
    const snapshot = [];
    while (base + count < total && count < MAX_BATCH) {
      const text = texts[base + count];
      const size = (typeof text === 'string' && text.length <= MAX_TEXT ? text.length : 0) + 8;
      if (bytes + size > MAX_BYTES) break;
      bytes += size;
      snapshot.push(text);
      count++;
    }
    const batch = runAutoBatch('auto_match_goals', 'hex_auto_match_goals', bytes, (match, buffer, ptr) => {
      const input = new Uint8Array(buffer, ptr, bytes);
      input.set(rules);
      const output = new Uint32Array(buffer, ptr + rules.length, 2 * count);
      let cursor = rules.length + output.byteLength;
      for (let i = 0; i < count; i++) {
        const text = snapshot[i];
        if (typeof text !== 'string' || text.length > MAX_TEXT) {
          output[i * 2] = 0;
          continue;
        }
        output[i * 2] = text.length;
        for (let j = 0; j < text.length; j++) {
          const code = text.charCodeAt(j);
          input[cursor++] = code > 127 ? 128 : code;
        }
      }
      if (match(ptr, bytes, rules.length / PATTERN_BYTES, count, mode) !== 0) return null;
      all.set(output, base * 2);
      return all;
    });
    if (!batch) return null;
    for (let i = 0; i < count; i++) {
      if (typeof snapshot[i] !== 'string' || snapshot[i].length > MAX_TEXT) all[(base + i) * 2] = CHECK_JS;
    }
    base += count;
  }
  return all;
}

// REG-RANK-ADDRESS (tests/wasm-auto-rank.test.mjs): 2**64 would truncate
// to zero in setBigUint64, changing the winner of a score tie. Preserve JS
// comparison semantics for mixed primitive types and out-of-range addresses.
function u64(n) {
  return typeof n === 'bigint' && n >= 0n && n <= 0xffffffffffffffffn;
}

// One batch of primitive records, with UTF-16 text for the final name tie.
// The caller has resolved addresses and feature roles before borrowing scratch.
export function rankNameBatch(entries, wantsMutation) {
  const count = entries.length;
  if (!count || getEngineMode() === 'js') return null;
  let bytes = count * 80;
  for (const row of entries) {
    if (typeof row?.name !== 'string' || !row.name || !u64(row.a) || !u64(row.candAddr) ||
        count > 16384 || bytes + row.name.length * 2 > MAX_BYTES || typeof wantsMutation !== 'boolean' ||
        !Number.isFinite(row.m?.score) || !Number.isFinite(row.directionMult) ||
        !Number.isInteger(row.leafLen) || row.leafLen < 1 || row.leafLen > 0xffffffff ||
        !Number.isInteger(row.roleRank) || row.roleRank < 0 || row.roleRank > 2 ||
        !Number.isInteger(row.mutatorRank) || row.mutatorRank < 0 || row.mutatorRank > 2 ||
        typeof row.isStub !== 'boolean' || typeof row.isVendor !== 'boolean' || typeof row.vendorConflict !== 'boolean') {
      recordFallback('auto_rank_names:batch_domain');
      return null;
    }
    bytes += row.name.length * 2;
  }
  return runAutoBatch('auto_rank_names', 'hex_auto_rank_names', bytes, (rank, buffer, ptr) => {
    const data = new DataView(buffer, ptr, bytes);
    const text = new Uint16Array(buffer, ptr + count * 80, (bytes - count * 80) / 2);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const row = entries[i];
      const at = i * 72;
      data.setFloat64(at, row.m.score, true);
      data.setFloat64(at + 8, row.directionMult, true);
      data.setBigUint64(at + 40, row.a, true);
      data.setBigUint64(at + 48, row.candAddr, true);
      data.setUint32(at + 56, row.roleRank | row.mutatorRank << 2 |
        (row.isStub ? 16 : 0) | (row.isVendor ? 32 : 0) | (row.vendorConflict ? 64 : 0), true);
      data.setUint32(at + 60, row.leafLen, true);
      data.setUint32(at + 64, offset, true);
      data.setUint32(at + 68, row.name.length, true);
      for (let j = 0; j < row.name.length; j++) text[offset++] = row.name.charCodeAt(j);
    }
    if (rank(ptr, bytes, count, +wantsMutation) !== 0) return null;
    const sorted = new Array(count);
    const seen = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const index = data.getUint32(count * 72 + 4 * i, true);
      if (index >= count || seen[index]) return null;
      seen[index] = 1;
      const row = entries[index], at = index * 72;
      row.effScore = data.getFloat64(at + 16, true);
      row.roleMult = data.getFloat64(at + 24, true);
      row.mutatorMult = data.getFloat64(at + 32, true);
      if (!Number.isFinite(row.effScore) || !Number.isFinite(row.roleMult) || !Number.isFinite(row.mutatorMult)) return null;
      sorted[i] = row;
    }
    return sorted;
  });
}

export function rankCandidateBatch(entries, strings = false) {
  const count = entries.length;
  if (count < 2) return entries;
  if (getEngineMode() === 'js') return null;
  const bytes = count * (strings ? 40 : 24);
  if (bytes > MAX_BYTES || typeof strings !== 'boolean' || !entries.every(row => u64(row?.addr) &&
      (strings ? Number.isFinite(row.effectiveScore) && Number.isFinite(row.diagFactor) && typeof row.text === 'string'
        : Number.isFinite(row.score)))) {
    recordFallback('auto_rank_candidates:batch_domain');
    return null;
  }
  return runAutoBatch('auto_rank_candidates', 'hex_auto_rank_candidates', bytes, (rank, buffer, ptr) => {
    const data = new DataView(buffer, ptr, bytes);
    for (let i = 0; i < count; i++) {
      const row = entries[i], at = i * 16;
      data.setFloat64(at, strings ? row.effectiveScore : row.score, true);
      data.setBigUint64(at + 8, row.addr, true);
      if (strings) {
        data.setFloat64(at + count * 16, row.diagFactor, true);
        data.setBigUint64(at + count * 16 + 8, BigInt(row.text.length), true);
      }
    }
    if (rank(ptr, bytes, count, +strings) !== 0) return null;
    const sorted = new Array(count);
    const seen = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const index = data.getUint32(bytes - count * 8 + 4 * i, true);
      if (index >= count || seen[index]) return null;
      seen[index] = 1;
      sorted[i] = entries[index];
    }
    return sorted;
  });
}
