// @ts-check
import { recordFallback } from '../core/wasm-telemetry.js';
import { interpreterFilter, programStringWindow, scanStrings } from '../binary/strings.js';
import { restoreEvidenceWeight } from './persistence-intent.js';
import { matchText, normalizeIdentifierBoundaries } from '../goals.js';

const WINDOW = 64 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;
const MIN_TEXT = 4;
const MAX_TEXT = 512;
const OVERLAP = MAX_TEXT * 4 + 4;
const MAX_HITS = 384;
const MAX_READS = 128;
const MAX_SAME_TEXT = 4;
const MAX_WINDOW_RETRIES = 1;

function yieldToTask() {
  const scheduler = globalThis.scheduler;
  return typeof scheduler?.yield === 'function'
    ? scheduler.yield()
    : new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: cooperative UI yield, not elapsed-time evidence
}

function toInteger(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

function sameRegion(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return toInteger(a.vmAddr) === toInteger(b.vmAddr)
    && toInteger(a.fileOffset ?? a.foff) === toInteger(b.fileOffset ?? b.foff)
    && toInteger(a.size) === toInteger(b.size);
}

function scanOrder(region) {
  const section = String(region.section || region.name || '');
  if (region.cstrings || /cstring|ustring|string|objc_methname|swift5_reflstr/i.test(section)) return 0;
  if (/rodata|rdata|const/i.test(section)) return 1;
  return 2;
}

function manualScores(goal, texts) {
  return texts.map(text => {
    const match = matchText(goal, text);
    return match && match.score * (goal.persistenceDirection === 'input'
      ? restoreEvidenceWeight(goal, normalizeIdentifierBoundaries(text)) : 1);
  });
}

/** The parts of [from, to) of a region at file offset `base` that no metadata range covers. */
function withoutRanges(from, to, base, ranges) {
  const parts = [];
  for (const { start, end } of [...ranges].sort((a, b) => (a.start < b.start ? -1 : 1))) {
    const a = start - base, b = end - base;
    if (b <= from || a >= to) continue;
    if (a > from) parts.push([from, a]);
    from = b;
  }
  if (from < to) parts.push([from, to]);
  return parts;
}

// `scoreTexts` is the engine's matcher for an automatic request. Then the
// decoder has to be the engine's as well (REG-QUERY-STRICT).
// This is a query-local supplement, not a new canonical strings index. Existing
// strings coverage and the resumable UI cursor must not be changed by this scan.
export async function searchInvestigationStrings({ goal, rows, regions, read, checkCurrent, endian = 'little', covered = new Map(), yieldTask = yieldToTask, scoreTexts = null }) {
  if (!Array.isArray(rows) || Reflect.get(rows, 'complete') === true || typeof read !== 'function') return rows;
  const decodePrefix = bytes => scanStrings({ bytes, endian, offsetToAddress: off => off },
    { _engine: 'js', utf16: false, minLength: MIN_TEXT, maxLength: bytes.length, limit: bytes.length });
  const uncoveredIntervals = [];
  const targets = [];
  for (const region of regions ?? []) {
    if (!region || region.stringMetadata || region.exec || region.zerofill || region.nonAllocable || region.perms?.execute) continue;
    const start = toInteger(region.vmAddr);
    const offset = toInteger(region.fileOffset ?? region.foff);
    const size = toInteger(region.size);
    const pos = toInteger(covered.get(region)) ?? 0n;
    if (start != null && offset != null && size != null && size > pos) {
      // The engine has no filter for the rows of an ELF loader table. Leave the
      // table's own bytes out and read what lies between them.
      if (scoreTexts && region.stringMetadataRanges) {
        // The part before the cursor is needed as well: the index can have
        // stopped inside a text, and its row is replaced by the whole one.
        const back = pos > BigInt(OVERLAP) ? pos - BigInt(OVERLAP) : 0n;
        for (const [from, to] of withoutRanges(back, size, offset, region.stringMetadataRanges)) {
          if (to <= pos) continue;
          if (from < pos) {
            targets.push({ region, start:start + from, offset:offset + from, size:to - from, pos:pos - from, shift:from,
              initialPos:pos - from, resumed:true });
            continue;
          }
          targets.push({ region, start:start + from, offset:offset + from, size:to - from, pos:0n, shift:from,
            initialPos:null, resumed:false });
        }
        continue;
      }
      targets.push({ region, shift:0n, start, offset, size, pos, initialPos: pos > 0n ? pos : null, resumed: pos > 0n });
    }
  }
  targets.sort((a, b) => scanOrder(a.region) - scanOrder(b.region));
  // Retain bounded raw windows, not an unbounded collection of decoded hits.
  // Ranking starts after all asynchronous reads, against one canonical view.
  const windows = [];
  let ranked = [];
  let remaining = MAX_BYTES;
  let remainingReads = MAX_READS;
  let examinedBytes = 0;
  let hitsCapped = false;
  let readFailures = 0;
  const recordFailedWindow = (target, begin, end) => {
    uncoveredIntervals.push(Object.freeze({
      region: target.region,
      vmAddr: target.start + begin,
      fileOffset: target.offset + begin,
      begin: begin + target.shift,
      end: end + target.shift,
    }));
    target.pos = end;
    target.resumed = false;
    target.windowFailures = 0;
    target.failedWindow = null;
  };
  const retain = () => {
    ranked.sort((a, b) => b.score - a.score || a.row.text.length - b.row.text.length
      || (a.row.addr < b.row.addr ? -1 : a.row.addr > b.row.addr ? 1 : 0));
    const textCounts = new Map();
    const keys = new Set();
    ranked = ranked.filter(({ row }) => {
      const location = `${row.addr}:${row.text}`;
      if (keys.has(location)) return false;
      keys.add(location);
      const key = row.text;
      const count = textCounts.get(key) ?? 0;
      textCounts.set(key, count + 1);
      if (count >= MAX_SAME_TEXT) hitsCapped = true;
      return count < MAX_SAME_TEXT;
    });
    if (ranked.length > MAX_HITS) {
      ranked.length = MAX_HITS;
      hitsCapped = true;
    }
  };
  // Rotate regions so one dense early section does not own the byte budget.
  while (remaining > 0 && remainingReads > 0 && targets.some(target => target.pos < target.size)) {
    let advanced = false;
    for (const target of targets) {
      if (target.pos >= target.size || remaining <= 0 || remainingReads <= 0) continue;
      const left = target.pos > BigInt(OVERLAP) ? target.pos - BigInt(OVERLAP) : 0n;
      const end = target.pos + BigInt(WINDOW) < target.size ? target.pos + BigInt(WINDOW) : target.size;
      const right = end + BigInt(OVERLAP) < target.size ? end + BigInt(OVERLAP) : target.size;
      const length = Number(right - left);
      if (length > remaining) continue;
      checkCurrent();
      advanced = true;
      remaining -= length;
      remainingReads--;
      const begin = target.pos;
      const windowStart = target.resumed ? left : begin;
      let result;
      try { result = await read(target.start + left, length); }
      catch (error) {
        checkCurrent();
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        recordFallback('investigation-string-search:read-window', error);
      }
      checkCurrent();
      const bytes = result?.bytes;
      if (!(bytes instanceof Uint8Array) || bytes.length !== length
        || toInteger(result.fileOffset) !== target.offset + left) {
        readFailures++;
        target.windowFailures = (target.windowFailures || 0) + 1;
        target.failedWindow = { begin:windowStart, end };
        if (target.windowFailures > MAX_WINDOW_RETRIES || remaining < length || remainingReads <= 0) {
          recordFailedWindow(target, windowStart, end);
        }
        continue;
      }
      target.pos = end;
      target.resumed = false;
      target.windowFailures = 0;
      target.failedWindow = null;
      examinedBytes += length;
      if (!scoreTexts && target.region.stringMetadataRanges && target.filter === undefined) {
        target.filter = await interpreterFilter(target.region, decodePrefix);
        checkCurrent();
      }
      const window = programStringWindow(target.region, target.offset + left, bytes);
      windows.push({ target, left, end, right, length, windowStart, bytes:window === bytes ? bytes.slice() : window });
    }
    if (!advanced) break;
  }
  // Other regions may consume the retry budget after a failed read. Report
  // the known gap separately from any never-attempted tail.
  for (const target of targets) {
    if (target.failedWindow) {
      recordFailedWindow(target, target.failedWindow.begin, target.failedWindow.end);
    }
  }
  // Capture rows and metadata together after the reads. Continuation can
  // append rows and replace metadata while ranking yields to the UI.
  checkCurrent();
  const canonicalRows = rows.slice();
  const canonicalMetadata = Reflect.ownKeys(rows)
    .filter(key => key !== 'length' && !(typeof key === 'string' && /^\d+$/.test(key)))
    .map(key => ({ key, descriptor:Object.getOwnPropertyDescriptor(rows, key) }));
  // A canonical scan that finished during the reads now covers every region.
  // Use the same publication snapshot as the rows and metadata, not the live
  // array during ranking. Keep failed-read counters for supplemental diagnostics.
  const canonicalComplete = canonicalMetadata.some(({ key, descriptor }) =>
    key === 'complete' && descriptor?.value === true);
  const recorded = new Set(canonicalRows.map(row => `${row.addr}:${row.text}`));
  for (const [index, { target, left, end, right, length, windowStart, bytes }] of windows.entries()) {
    if (index > 0) await yieldTask();
    checkCurrent();
    const start = target.start + left;
    // The decoder uses the existing UTF-8/UTF-16 literal rules. The bound on
    // this temporary result allows every possible 4+-character run here.
    const filter = target.filter;
    // Only narrow runs overlapping the interpreter claim bytes here.
    // Other literals in this window retain the supplemental decoder's rules.
    const interpreter = filter && left < filter.end && right > filter.start ? filter : null;
    const decoded = scanStrings({ bytes, endian, offsetToAddress: off => start + off },
      { _engine:scoreTexts ? 'wasm' : 'js', autoWasm:!!scoreTexts, minLength:MIN_TEXT, maxLength:MAX_TEXT+1, limit:length, interpreter, base:left });
    const entries = [];
    for (const entry of decoded) {
      const off = left + entry.fileOffset;
      if (off < windowStart || off >= end || entry.text.length > MAX_TEXT) continue;
      if ((left > 0n && entry.fileOffset < 4n) || (right < target.size
        && entry.fileOffset + BigInt(entry.byteLength + 3) >= BigInt(length))) continue;
      // REG-ELF-LOAD-STRINGS: 512- and 513-character splits can leave
      // an isolated interpreter suffix. Keep wide rows crossing either edge.
      if (filter?.exclude(off, entry.byteLength, entry.encoding !== 'utf8')) continue;
      const key = `${entry.address}:${entry.text}`;
      if (recorded.has(key)) continue;
      entries.push({ entry, off });
    }
    const scores = scoreTexts ? scoreTexts(entries.map(({ entry }) => entry.text)) : manualScores(goal, entries.map(({ entry }) => entry.text));
    for (const [i, { entry, off }] of entries.entries()) {
      const score = scores[i];
      if (score == null) continue;
      const clippedByBoundary = target.initialPos != null
        && off < target.initialPos
        && off + BigInt(entry.byteLength) > target.initialPos;
      ranked.push({
        score,
        clippedByBoundary,
        row:{ addr:entry.address, text:entry.text, byteLength:entry.byteLength, region:target.region },
      });
    }
    retain();
  }
  const recoveredByAddr = new Map();
  for (const { row, clippedByBoundary } of ranked) {
    if (!clippedByBoundary || row.addr == null) continue;
    const list = recoveredByAddr.get(row.addr);
    if (list) list.push(row);
    else recoveredByAddr.set(row.addr, [row]);
  }
  checkCurrent();
  const baseRows = canonicalRows.filter((prev) => {
    if (!prev || prev.addr == null || typeof prev.text !== 'string') return true;
    const replacements = recoveredByAddr.get(prev.addr);
    if (!replacements) return true;
    return !replacements.some((full) =>
      sameRegion(prev.region, full.region)
      && full.text.length > prev.text.length
      && full.text.startsWith(prev.text));
  });
  const result = [...baseRows, ...ranked.map(x => x.row)];
  for (const { key, descriptor } of canonicalMetadata) {
    if (descriptor) Object.defineProperty(result, key, descriptor);
  }
  Object.defineProperty(result, 'queryCoverage', { value:Object.freeze({
    examinedBytes, matches:ranked.length, hitsCapped, readFailures,
    uncoveredIntervals: Object.freeze(canonicalComplete ? [] : uncoveredIntervals),
    budgetReached:targets.some(target => target.pos < target.size),
    readBudgetExhausted:remainingReads === 0,
  }), enumerable:false });
  return result;
}
