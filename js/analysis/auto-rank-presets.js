// @ts-check
import { GOALS, fieldVocab, goalFromPreset, presetRankLexicon } from '../goals.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { encodeLexicon, scanLexicon, scanLexiconSteps } from './auto-rank-text.js';

export function presetDictionary(rankChecks) {
  const rules = [];
  const roles = presetRankLexicon.roles;
  for (let i = 0; i < GOALS.length; ++i) {
    const g = goalFromPreset(GOALS[i].id);
    const vocab = fieldVocab(g.id);
    const preferences = roles.concat([{ role:'plain', re:/$/ }])
      .reduce((mask, r, j) => mask | (vocab?.prefer.includes(r.role) ? 1 << j : 0), 0);
    const flags = (g.expects.numeric ? 2 : 0) | (g.id === 'gacha' ? 4 : 0) |
      (presetScopeLexicon.values.has(g.id) || g.expects.store ? 8 : 0) |
      (presetScopeLexicon.currencies.has(g.id) ? 16 : 0) | preferences << 8;
    rules.push([0, i, g.text, flags]);
    for (const re of g.strong) rules.push([1, i, re]);
    for (const re of g.weak) rules.push([2, i, re]);
    for (const re of g.avoid || []) rules.push([3, i, re]);
    for (const re of vocab?.strong || []) rules.push([4, i, re]);
    for (const re of vocab?.weak || []) rules.push([13, i, re]);
  }
  roles.forEach((r, i) => rules.push([5, i, r.re]));
  const checks = [...presetRankLexicon.checks, ...presetScopeLexicon.checks, ...rankChecks];
  checks.forEach((re, i) => rules.push([6, i, re]));
  return encodeLexicon(rules);
}

export function matchPresets(dictionary, texts, mode = 0) {
  return groupPresets(scanLexicon(dictionary, texts, mode), mode);
}

export function* matchPresetsSteps(dictionary, texts, mode = 0) {
  return groupPresets(yield* scanLexiconSteps(dictionary, texts, mode), mode);
}

function groupPresets(rows, mode) {
  const matches = new Map(GOALS.map(g => [g.id, new Map()]));
  for (const row of rows) {
    // Class lookup masks are internal. Keep the public text result's
    // reserved flags at zero, as before the mode 2 wire extension.
    if (mode === 2) row.flags = 0;
    const output = mode === 11 ? {
      score:row.score, term:row.term, exact:!!row.length, role:presetRankLexicon.roles[row.flags]?.role || 'plain',
    } : row;
    matches.get(GOALS[row.id].id).set(row.index, output);
  }
  return matches;
}
