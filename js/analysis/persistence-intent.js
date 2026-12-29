// @ts-check
// Lexical evidence about data direction, not a claim about runtime effects.
// Restrict this to requests that explicitly mention a persisted representation.
const INPUT = /\b(?:(?:re)?load(?:s|ed|ing)?|restor(?:e|es|ed|ing)|resum(?:e|es|ed|ing)|rehydrat(?:e|es|ed|ing)|deseriali[sz](?:e|es|ed|ing)|unmarshal(?:s|led|ling)?)\b|復元|復旧|読み込|ロード/i;
const OUTPUT = /\b(?:sav(?:e|es|ing)|seriali[sz](?:e|es|ing)|persist(?:s|ing)?|writ(?:e|es|ing))\b|保存|書き込|セーブ/i;
const ARTIFACT = /\b(?:saved|save[ -]?(?:file|data|state|game)|serialized|serialised|snapshot|checkpoint|archive(?:d)?|backup|backed up|on[ -]disk|from disk|from (?:a |the )?file)\b|保存済|保存データ|セーブ|スナップショット|バックアップ|ファイルから/i;
const SURFACE = /\b(?:dialog|modal|menu|button|widget|screen|status|label|tooltip|caption|viewport|preview|validat(?:e|es|ed|ion|ing)|error|debug|report|log|format|printer)\b|ダイアログ|ボタン|プレビュー|検証|エラー|ログ/i;
const NON_SUBJECT = /^(?:a|an|the|and|or|of|to|from|in|on|at|for|with|without|when|where|what|how|into|not|exclude|save|saved|store|persist|resume|restore|restores|loading|load|read|decode|apply|disk|file|files|セーブ)$/i;
const PRESENTATION_REQUEST = /\b(?:show|display|report|list|preview|check|validate|verify|explain)\b|表示|一覧|プレビュー|検証|説明/i;
const NEGATED_AUX = /(?:(?:do|does|did|is|are|was|were|has|have|had|can|could|will|would|shall|should|may|might|must|need)\s+not|cannot|(?:do|does|did|is|are|was|were|has|have|had|could|would|should|might|must|need)n't|(?:can|won|shan)'t|never|avoid|without)/i;
const INPUT_ACTION_WORD = /(?:(?:re)?load(?:ed|ing)?|restor(?:e|ed|ing)|resum(?:e|ed|ing)|rehydrat(?:e|ed|ing)|deseriali[sz](?:e|ed|ing)|unmarshal(?:led|ling)?)/i;
const NEGATED_INPUT = new RegExp(
  `\\b${NEGATED_AUX.source}\\s+(?:[a-z]+\\s+){0,4}${INPUT_ACTION_WORD.source}\\b|(?:復元|ロード)(?:しない|せず)`,
  'i',
);
const TAIL_EXCLUSION = new RegExp(
  `(?:[,;.!?–—]\\s*|\\s+(?:and|but)\\s+)(?:not\\b|exclud(?:e|es|ing)\\b|rather than\\b|(?:${NEGATED_AUX.source})\\b)|\\s+(?:not\\b|without\\b|exclud(?:e|es|ing)\\b|rather than\\b)|(?:、|。|\\s)(?:ただし|除く)`,
  'gi',
);
const CONDITIONAL_START = /^\s*(?:if\b|unless\b|provided that\b|in case\b)/i;

export const PERSISTENCE_INPUT_TERMS = Object.freeze([INPUT]);
// Shared with auto_rank_text.cpp, which weighs the direction of each text.
export const persistenceLexicon = Object.freeze([INPUT, OUTPUT, SURFACE]);

/** @param {string} text */
function maskQuotedNames(text) {
  return text.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」/gu, match => '\uFFFC'.repeat(match.length));
}

/** @param {string} text */
function normalizeStructuralText(text) {
  return maskQuotedNames(text).replace(/\u2019/g, "'");
}

const NEGATED_PARENTHETICAL_RE = new RegExp(`(\\b${NEGATED_AUX.source})\\s*,[^,;\\n]{1,40},`, 'gi');

/** @param {string} text */
function hasAffirmativeRestore(text) {
  if (!ARTIFACT.test(text)) return false;
  const structural = normalizeStructuralText(text);
  // A conditional preamble is not itself a request. Look for the action
  // in the main clause; an artifact may be named in either clause.
  let main = structural;
  if (CONDITIONAL_START.test(structural)) {
    // An explicit clause delimiter wins over a temporal "then" in the condition.
    const boundary = /[,;]\s*(?:then\b\s*)?/i.exec(structural) ?? /\bthen\b/i.exec(structural);
    if (!boundary) return false;
    main = structural.slice(boundary.index + boundary[0].length);
  } else {
    const trailingConditional = /(?:[,;]\s*|\s+)(?:if|unless|provided that|in case)\b/i.exec(main);
    if (trailingConditional && trailingConditional.index > 0) {
      main = main.slice(0, trailingConditional.index);
    }
  }
  const normalizedNegations = main.replace(NEGATED_PARENTHETICAL_RE, '$1 ');
  const majorClauses = normalizedNegations.split(/;+|\b(?:but|yet|however|whereas)\b/i);
  for (const major of majorClauses) {
    // A presentation request with an embedded question owns its subordinate
    // clauses, including comma-separated actions and parenthetical modifiers.
    // A comma alone is not evidence of a new imperative in that scope.
    const embeddedQuestion = /\b(?:show|display|report|list|preview|check|validate|verify|explain)\s+(?:me\s+)?(?:where|which|what|how|when|why|whether|who)\b/i;
    // Inside an indirect question, only an explicitly independent request
    // (e.g. ", please restore ...") starts a new imperative clause.
    const subClauses = embeddedQuestion.test(major.split(',')[0])
      ? major.split(/,\s*(?=(?:(?:and|then)\s+)?please\s+\b)/i)
      : major.split(/,(?!\s*(?:or|and|then)\b)/i);
    for (const clause of subClauses) {
      if (NEGATED_INPUT.test(clause.replace(/\uFFFC/g, ' '))) continue;
      const action = INPUT.exec(clause);
      if (!action) continue;
      const presentation = PRESENTATION_REQUEST.exec(clause);
      if (!presentation || presentation.index > action.index) return true;
    }
  }
  return false;
}

/** @param {string} text */
export function affirmativeRestorePhrase(text) {
  // Only remove an exclusion after a complete affirmative request.
  // In particular, bare "never"/"do not" inside a name are not delimiters.
  for (const match of normalizeStructuralText(text).matchAll(TAIL_EXCLUSION)) {
    const prefix = text.slice(0, match.index);
    if (hasAffirmativeRestore(prefix)) return prefix;
  }
  return text;
}

/** @param {string} text */
export function asksToRestore(text) {
  return hasAffirmativeRestore(affirmativeRestorePhrase(text));
}

export function restoreQueryTerm(term) {
  return !NON_SUBJECT.test(term?.word ?? '');
}

export function restoreEvidenceWeight(goal, normalizedText) {
  if (goal?.persistenceDirection !== 'input') return 1;
  const input = INPUT.test(normalizedText);
  if (SURFACE.test(normalizedText)) return 0.32;
  if (OUTPUT.test(normalizedText)) return input ? 0.65 : 0.18;
  if (!input) return 0.38;
  const terms = goal.persistenceSubject ?? [];
  if (terms.length === 0) return 1;
  const lowered = normalizedText.toLowerCase();
  const words = lowered.split(/[^\p{L}\p{N}]+/u);
  const hasSubject = terms.some(term => {
    if (/[^\x00-\x7f]/.test(term) || term.includes(' ')) return lowered.includes(term);
    return words.some(word => word === term || word === term + 's' || word === 'save' + term || word === 'saved' + term);
  });
  return hasSubject ? 1 : 0.42;
}
