/* Markdown summary renderer for probe.json. */

function fmtNum(v) {
  if (v == null) return 'null';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(1);
  return String(v);
}

function fmtMb(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return 'null';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB (${bytes.toLocaleString('en-US')} B)`;
}

function summarizeScenarioRow(name, data) {
  if (!data) return `| \`${name}\` | SKIP | — |`;
  if (data.error) return `| \`${name}\` | ERROR | ${String(data.error).replace(/\|/g, '\\|').slice(0, 120)} |`;
  switch (name) {
    case 'load-io':
      return `| \`load-io\` | OK | abortAdds=${fmtNum(data.abortListenerAdds)}, abortPeak=${fmtNum(data.abortListenerPeak)}, readAt=${fmtNum(data.readAtCalls)}, heapPeak=${fmtMb(data.heapPeakBytes)}, objcReadyMs=${fmtNum(data.objcReadyMs)} |`;
    case 'functions-search':
      return `| \`functions-search\` | OK | early=(${data.earlySearch?.hits ?? 0} hits, ${fmtNum(data.earlySearch?.ms)} ms, ${data.earlySearch?.uiState}), late=(${data.lateSearch?.hitsComplete === false ? 'at least ' : ''}${data.lateSearch?.hits ?? 0} hits, ${fmtNum(data.lateSearch?.ms)} ms) |`;
    case 'strings-scan':
      return `| \`strings-scan\` | OK | rounds=${data.rounds?.length ?? 0}, final=${fmtNum(data.finalCount)} (${fmtNum(data.finalScanned)}/${fmtNum(data.finalTotal)}), effective=${data.continueButtonEffective}, heapPeak=${fmtMb(data.heapPeakBytes)} |`;
    case 'xrefs-stress':
      return `| \`xrefs-stress\` | OK | trials=${fmtNum(data.trials)}, staleErrors=${fmtNum(data.staleErrors)}, empty=${fmtNum(data.emptyResults)}, nonEmpty=${fmtNum(data.nonEmptyResults)}, missed=${fmtNum(data.missedResults)}, medianMs=${fmtNum(data.medianMs)}, early=(${fmtNum(data.early?.nonEmptyResults)} filled, ${fmtNum(data.early?.unfinished)} unfinished) |`;
    case 'omnibox-matrix':
      return `| \`omnibox-matrix\` | OK | cases=${data.cases?.length ?? 0}, inconsistent=${fmtNum(data.inconsistentCount)}, zeroHitJa=${fmtNum(data.zeroHitJapaneseCount)} |`;
    case 'pinpoint': {
      const totalWrite = (data.goals || []).reduce((acc, g) => acc + (g.writeEvidenceCount || 0), 0);
      const maxHop = Math.max(0, ...(data.goals || []).map((g) => g.maxHop || 0));
      const dupAddrs = (data.goals || []).reduce((acc, g) => acc + (g.duplicateAddresses || 0), 0);
      return `| \`pinpoint\` | ${data.goalsFailed?.length ? 'ERROR' : 'OK'} | goals=${data.goals?.length ?? 0}, dupAddrs=${fmtNum(dupAddrs)}, dupCatLabels=${fmtNum(data.duplicateCategoryLabels)}, writeEvidence=${fmtNum(totalWrite)}, maxHop=${fmtNum(maxHop)}, answersWithWrite=${fmtNum(data.goalsWithWriteSite)}, failed=${fmtNum(data.goalsFailed?.length)} |`;
    }
    case 'evidence':
      return `| \`evidence\` | OK | addr=${data.opened?.address ?? 'null'}, evidenceRows=${fmtNum(data.evidenceRows)}, pinpointRows=${fmtNum(data.pinpointReasonRows)}, contradictory=${data.contradictory} |`;
    case 'counts':
      return `| \`counts\` | OK | observations=${data.observations?.length ?? 0}, conflicts=${data.conflicts?.length ?? 0}, unlabeledAmbiguous=${fmtNum(data.unlabeledAmbiguous)} |`;
    case 'decompile-sample':
      return `| \`decompile-sample\` | OK | sampled=${fmtNum(data.sampled)}, fallback=${fmtNum(data.fallbackCount)}, objcClassFallback=${fmtNum(data.objcClassMethodFallbackCount)}, preludeVisible=${fmtNum(data.preludeVisibleByDefault)}, timedOut=${fmtNum(data.timedOut)}, codes=${JSON.stringify(data.functionsByCode ?? {})} |`;
    default:
      return `| \`${name}\` | OK | — |`;
  }
}

export function renderProbeSummaryMarkdown(report) {
  const lines = [];
  lines.push('# bainary UX Probe Summary');
  lines.push('');
  lines.push(`- **Timestamp**: ${report.meta?.timestamp || ''}`);
  lines.push(`- **Git SHA**: ${report.meta?.gitSha || 'unknown'}`);
  lines.push(`- **Binary**: \`${report.meta?.binary || ''}\` (${fmtMb(report.meta?.binarySizeBytes)})`);
  lines.push(`- **Seed**: ${report.meta?.seed}`);
  lines.push(`- **Duration (load-io)**: ${report.meta?.durationMs} ms`);
  lines.push('');
  lines.push('## Scenario Overview');
  lines.push('');
  lines.push('| Scenario | Status | Key Metrics |');
  lines.push('|---|---|---|');
  for (const [name, data] of Object.entries(report.scenarios || {})) {
    lines.push(summarizeScenarioRow(name, data));
  }

  lines.push('');
  lines.push(`JavaScript fallback: ${report.meta?.noJsFallback ? 'forbidden' : 'allowed'}`);
  lines.push('');
  lines.push('| Scenario | Engine fallbacks | Functions the engine rejected | Other recovered errors | Browser private peak |');
  lines.push('|---|---|---|---|---|');
  for (const [name, data] of Object.entries(report.scenarios || {})) {
    if (!data?.engineFallbacks) continue;
    const cell = (record) => (Object.keys(record).length ? `\`${JSON.stringify(record).replace(/\|/g, '\\|')}\`` : '0');
    lines.push(`| \`${name}\` | ${cell(data.engineFallbacks.engine)} | ${cell(data.engineFallbacks.refusals)} | ${cell(data.engineFallbacks.other)} | ${fmtMb(data.browserPeakBytes)} |`);
  }

  const loadIo = report.scenarios?.['load-io'];
  if (loadIo && !loadIo.error) {
    lines.push('');
    lines.push('## load-io Details');
    lines.push('');
    lines.push('Top `abort` listener stacks:');
    for (const item of loadIo.abortListenerTopStacks || []) {
      lines.push(`- \`${item.count}\` × \`${item.frame}\``);
    }
    lines.push('');
    lines.push('Worker ops:');
    for (const [op, count] of Object.entries(loadIo.workerOps || {})) {
      lines.push(`- \`${op}\`: ${fmtNum(count)}`);
    }
  }

  const omni = report.scenarios?.['omnibox-matrix'];
  if (omni && !omni.error && Array.isArray(omni.cases)) {
    lines.push('');
    lines.push('## omnibox-matrix Details');
    lines.push('');
    lines.push('| Kind | Query | Top Item | Enter | Go | Consistent |');
    lines.push('|---|---|---|---|---|---|');
    for (const c of omni.cases) {
      const top = c.topItem ? `${c.topItem.title || ''} (${c.topItem.kind || ''})` : 'none';
      const ent = c.enter ? `${c.enter.route || ''} [${c.enter.screenKind || ''}]` : 'none';
      const go = c.go ? `${c.go.route || ''} [${c.go.screenKind || ''}]` : 'none';
      lines.push(`| \`${c.kind}\` | \`${String(c.query).replace(/\|/g, '\\|')}\` | ${top.replace(/\|/g, '\\|')} | ${ent} | ${go} | ${c.consistent} |`);
    }
  }

  const counts = report.scenarios?.counts;
  if (counts && !counts.error && Array.isArray(counts.conflicts) && counts.conflicts.length) {
    lines.push('');
    lines.push('## counts Conflicts');
    lines.push('');
    for (const c of counts.conflicts) {
      lines.push(`- **${c.label}**: ${c.values.join(' vs ')}`);
    }
  }

  const dec = report.scenarios?.['decompile-sample'];
  if (dec && !dec.error && dec.fallbackByReason) {
    lines.push('');
    lines.push('## decompile-sample Fallback Reasons');
    lines.push('');
    for (const [reason, count] of Object.entries(dec.fallbackByReason)) {
      lines.push(`- \`${reason}\`: ${fmtNum(count)}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}
