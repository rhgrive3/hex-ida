const labels = Object.freeze({
  crashRate: 'クラッシュ率 / Crash rate',
  completionRate: '解析完了率 / Completion rate',
  analysisDurationMs: '解析所要時間 / Analysis duration',
  memoryUsageBytes: 'メモリ使用量 / Memory usage',
  misjudgmentRate: '誤判定率 / Misjudgment rate',
});

export function formatJSON(report) {
  return JSON.stringify({ labels, ...report }, null, 2) + '\n';
}

const percent = value => value == null ? '—' : (100 * value).toFixed(2) + '%';
const ms = value => value == null ? '—' : value.toFixed(2) + ' ms';
const mib = value => value == null ? '—' : (value / 1048576).toFixed(2) + ' MiB';

export function formatMarkdown({ snapshot: s, thresholds: t, gates }) {
  const { valid } = s.durationByOutcomeMs;
  const memory = s.memoryUsageBytes;
  const timing = stats => `p50 ${ms(stats.p50)}, p95 ${ms(stats.p95)}`;
  const row = (key, value, target) => {
    const check = gates.checks[key];
    const status = check.pass ? 'PASS' : 'FAIL';
    return `| ${labels[key]} | ${value} | ${target} | ${status}${check.advisory ? ' (advisory)' : ''} |`;
  };
  return [
    `# 品質指標 / Quality — ${gates.pass ? 'PASS' : 'FAIL'}`, '',
    '| KPI | Measured | Target | Verdict |', '| --- | --- | --- | --- |',
    row('crashRate', `${percent(s.crashRate)} (${s.crashedRuns}/${s.totalRuns})`, `≤ ${percent(t.maxCrashRate)}`),
    row('completionRate', `${percent(s.completionRate)} (${s.completedRuns}/${s.validRuns} valid)`,
      `CI floor ${percent(t.minCompletionRate)}, overall target ${percent(t.targetCompletionRate)} (advisory)`),
    row('analysisDurationMs', `valid ${timing(valid)}`, `p95 ≤ ${ms(t.maxP95Ms)}`),
    row('memoryUsageBytes', `sampled peak ${mib(memory.peakBytes)}, retained ${mib(memory.postDisposeRetainedBytes)}`,
      `≤ ${mib(t.maxPeakBytes)}, ≤ ${mib(t.maxPostDisposeRetainedBytes)}`),
    row('misjudgmentRate', `${percent(s.misjudgmentRate)} (${s.falseJudgments}/${s.evaluatedAssertions})`, `≤ ${percent(t.maxMisjudgmentRate)}`),
    '', `不明 / Unknown ${s.unknownAbstentions}/${s.evaluatedAssertions} (${percent(s.unknownRate)}, limit ${percent(t.maxUnknownRate)}). Coverage ${percent(s.coverageRate)}.`,
    `Valid inputs — partial ${s.partialRuns}, aborted ${s.abortedRuns}, failed ${s.failedRuns}.`,
    `Supported ARM64 completion ${s.supportedCompletedRuns}/${s.supportedRuns} (${percent(s.supportedCompletionRate)}, required ${percent(t.minSupportedCompletionRate)}).`,
    `Expected rejections ${s.expectedRejectedRuns}/${s.rejectionCases} (${percent(s.expectedRejectionRate)}, required ${percent(t.minExpectedRejectionRate)}).`,
    `Recovered WASM traps ${s.recoveredWasmTraps}, fallback events ${s.fallbackCount}, engine verification failures ${s.enginePathFailures}.`,
    `Cache peak ${mib(memory.trackedCacheBytes)}, WASM peak ${mib(memory.wasmLinearMemoryBytes)}. Missing counters in ${memory.missingCounterRuns} runs. Retained includes the case process WASM arena after worker disposal.`,
    '', '| Outcome | Count | Min | p50 | p95 | Max | Mean |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...Object.entries({ overall: s.analysisDurationMs, ...s.durationByOutcomeMs }).map(([group, stats]) =>
      `| ${group} | ${stats.count} | ${ms(stats.min)} | ${ms(stats.p50)} | ${ms(stats.p95)} | ${ms(stats.max)} | ${ms(stats.mean)} |`),
    '', '| Case | Outcome | Duration | Incomplete stages or assertions |', '| --- | --- | --- | --- |',
    ...s.runs.map(run => {
      const details = run.assertions.filter(a => a.verdict !== 'correct').map(a => `${a.kind}/${a.id} (${a.verdict})`);
      details.push(...run.incompleteStages, ...run.engine.missingCalls, ...run.memoryUsageBytes.missingCounters);
      return `| ${run.id} | ${run.crashCategory ?? run.outcome} | ${ms(run.durationMs)} | ${details.join(', ') || '—'} |`;
    }), '',
  ].join('\n');
}
