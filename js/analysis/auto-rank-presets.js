// @ts-check
import { BATTLE_FUNDS_CHECKS, GOALS, fieldVocab, goalFromPreset, isSegmentedLabel, presetRankLexicon, useTypedFieldWords } from '../goals.js';
import { presetScopeLexicon, requestedScopes } from '../purpose-scope.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { persistenceLexicon } from './persistence-intent.js';
import { encodeLexicon, scanLexicon, scanLexiconSteps } from './auto-rank-text.js';

export const PRESET_IDS = Object.freeze(GOALS.map(g => g.id));
const PLAIN_ROLE = { role:'plain', re:/$/ };

function column(rules, i, g) {
  const vocab = fieldVocab(g.id), prefer = vocab?.prefer ?? ['plain'];
  const preferences = presetRankLexicon.roles.concat([PLAIN_ROLE])
    .reduce((mask, r, j) => mask | (prefer.includes(r.role) ? 1 << j : 0), 0);
  const flags = (g.expects?.numeric ? 2 : 0) | (g.id === 'gacha' ? 4 : 0) |
    (presetScopeLexicon.values.has(g.id) || g.expects?.store ? 8 : 0) |
    (presetScopeLexicon.currencies.has(g.id) ? 16 : 0) | preferences << 8;
  rules.push([0, i, g.text ?? '', flags]);
  // A quoted label is compared by the engine itself (kind 20).
  for (const [kind, list] of g.literalLabel ? [] : [[1,g.strong],[2,g.weak],[3,g.avoid],[4,vocab?.strong],[13,vocab?.weak]]) {
    for (const re of list || []) rules.push([kind, i, re]);
  }
}

function shared(rules, rankChecks) {
  presetRankLexicon.roles.forEach((r, i) => rules.push([5, i, r.re]));
  const checks = [...presetRankLexicon.checks, ...presetScopeLexicon.checks, ...rankChecks];
  checks.forEach((re, i) => rules.push([6, i, re]));
  return rules;
}

export function presetDictionary(rankChecks) {
  const rules = [];
  GOALS.forEach((g, i) => column(rules, i, goalFromPreset(g.id)));
  return encodeLexicon(shared(rules, rankChecks));
}

// REG-QUERY-TERMS-LIMIT (tests/wasm-query-rank.test.mjs). A pasted description
// of 1,700 characters gave 193 words and ended in "reload the page". The engine
// holds 192, so the weakest ones are left out and the ranking says so.
export const QUERY_TERM_LIMIT = 192;
function strongestTerms(terms) {
  if (terms.length <= QUERY_TERM_LIMIT) return terms;
  const kept = new Set([...terms].sort((a, b) => (b.weight || 1) - (a.weight || 1)).slice(0, QUERY_TERM_LIMIT));
  return terms.filter(term => kept.has(term));
}

// REG-QUERY-DICTIONARY (tests/wasm-query-rank.test.mjs). Everything that a
// typed request adds to a preset, as kinds 17 to 21 of auto_rank_text.cpp.
// The option bits are those of `Request` there.
export function queryDictionary(goal, rankChecks, operationCheck = null) {
  const rules = [];
  column(rules, 0, goal);
  shared(rules, rankChecks);
  const text = typeof goal.text === 'string' ? goal.text : '';
  const restores = goal.persistenceDirection === 'input', battle = goal.id === 'battle-money';
  const options = +useTypedFieldWords(goal) | +!!fieldVocab(goal.id) << 1 | requestedScopes(text) << 2 |
    +restores << 7 | +battle << 8 | +!!operationCheck << 9 | +!!(goal.literalLabel && isSegmentedLabel(goal.literalLabel)) << 10;
  rules.push([18, 0, text, options]);
  if (goal.literalLabel) rules.push([20, 0, goal.literalLabel]);
  for (const { word, weight } of strongestTerms(goal.extraTerms || [])) {
    if (typeof word !== 'string' || !word) continue;
    const thousandths = Math.round((weight || 1) * 1000);
    if (Math.abs(thousandths - (weight || 1) * 1000) > 1e-6) autoWasmRequired('auto_rank_text', 'term_weight');
    rules.push([17, 0, word, thousandths]);
  }
  if (battle) BATTLE_FUNDS_CHECKS.forEach((re, i) => rules.push([21, i, re]));
  if (restores) {
    persistenceLexicon.forEach((re, i) => rules.push([21, 2 + i, re]));
    for (const subject of goal.persistenceSubject || []) rules.push([19, 0, subject]);
  }
  if (operationCheck) rules.push([21, 5, operationCheck]);
  return encodeLexicon(rules);
}

export function* matchGoalsSteps(dictionary, texts, mode = 0, ids = PRESET_IDS) {
  return groupGoals(yield* scanLexiconSteps(dictionary, texts, mode), mode, ids);
}

// A label's score under one typed request, with the same log-line and restore
// factors as the ranking itself. Null where the request does not match.
export function goalLabelledTexts(dictionary, texts) {
  const scores = new Array(texts.length).fill(null);
  for (const row of scanLexicon(dictionary, texts, 0)) scores[row.index] = row.score * row.diagFactor;
  return scores;
}

export function matchPresets(dictionary, texts, mode = 0) {
  return groupGoals(scanLexicon(dictionary, texts, mode), mode, PRESET_IDS);
}

function groupGoals(rows, mode, ids) {
  const matches = new Map(ids.map(id => [id, new Map()]));
  for (const row of rows) {
    // Class lookup masks are internal. Keep the public text result's
    // reserved flags at zero, as before the mode 2 wire extension.
    if (mode === 2) row.flags = 0;
    const output = mode === 11 ? {
      score:row.score, term:row.term, exact:!!row.length, role:presetRankLexicon.roles[row.flags & 7]?.role || 'plain',
    } : row;
    matches.get(ids[row.id]).set(row.index, output);
  }
  return matches;
}
