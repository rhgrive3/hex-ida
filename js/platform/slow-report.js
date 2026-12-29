// @ts-check
/**
 * WO-4 Stage 0 (L1): Telemetry-only slow-operation reporter.
 *
 * Measures wall-clock duration solely for diagnostics and logging.
 * Never alters analysis control flow or results.
 */

function readClockMs() {
  // clock-ok: telemetry-only slow-operation reporter (never affects results)
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now(); // clock-ok: telemetry-only fallback clock
}

export function createSlowReporter({ thresholdMs = 50, maxEntries = 200, onSlow = null, onMeasure = null } = {}) {
  const reports = [];
  const limit = Number.isFinite(thresholdMs) && thresholdMs >= 0 ? thresholdMs : 50;
  const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 200;

  function record(label, durationMs, meta, completed) {
    // Quality telemetry needs failed and fast stages too. Keep observer
    // failures isolated from the measured operation and its original error.
    if (typeof onMeasure === 'function') {
      try { onMeasure({ label, durationMs, completed }); } catch (err) {
        console.warn('[slow-report] measurement observer error:', err);
      }
    }
    if (durationMs < limit) return null;
    const entry = {
      label: String(label || 'unnamed'),
      durationMs: Math.round(durationMs * 100) / 100,
      thresholdMs: limit,
      meta: meta || null,
    };
    reports.push(entry);
    if (reports.length > cap) reports.shift();
    if (typeof onSlow === 'function') {
      try { onSlow(entry); } catch (err) {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[slow-report] observer error:', err);
        }
      }
    }
    return entry;
  }

  return {
    measure(label, fn, meta = null) {
      const t0 = readClockMs();
      let completed = false;
      try {
        const result = fn();
        completed = true;
        return result;
      } finally {
        record(label, readClockMs() - t0, meta, completed);
      }
    },
    async measureAsync(label, fn, meta = null) {
      const t0 = readClockMs();
      let completed = false;
      try {
        const result = await fn();
        completed = true;
        return result;
      } finally {
        record(label, readClockMs() - t0, meta, completed);
      }
    },
    getReports() {
      return reports.slice();
    },
    clear() {
      reports.length = 0;
    },
  };
}
