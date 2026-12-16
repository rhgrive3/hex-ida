const RULES = [
  ['runtime-verify', /(runtime|debug|実行時|動的|ブレークポイント|verify.*runtime)/i],
  ['compare', /(compare|difference|diff|比較|違い|差分)/i],
  ['project-query', /(project|annotation|comment|rename|プロジェクト|注釈|メモ)/i],
  ['trace-value', /(trace|data.?flow|value of|register|\bx\d+\b|\bw\d+\b|レジスタ|値.*どこ|由来|追跡)/i],
  ['explain-selection', /(selection|selected|this instruction|この命令|選択|選んだ|ハイライト)/i],
  // Regression P1-S10-009 (tests/review-923-shard-08.test.mjs): in Japanese SOV
  // order the searched-for object sits directly before the search verb, so
  // 'ダメージ計算の関数を探して' asks for a function (expected 'find-function'),
  // although its modifier '計算' made the find-behaviour rule below win.
  // Only an immediate 関数/メソッド (を|は) + 探/特定 object qualifies;
  // 'HPを増やす処理を特定して' still routes to find-behaviour.
  ['find-function', /(?:関数|メソッド)[をは]?\s*(?:探|特定)/],
  ['find-behaviour', /(?:(?:where|locate|find|how|探|特定|どこ|どれ).*(?:increase|decrease|write|update|set|add|sub|check|calc|behavio|coin|gold|hp|health|damage|score|exp|gacha|ad|iap|purchase|speed|cooldown|処理|増|減|書き|更新|変更|計算|判定|保存|課金|広告|ガチャ|無敵)|(?:処理|増|減|書き|更新|変更|計算|判定).*(?:探|特定|どこ|どれ))/i],
  ['find-function', /(?:(?:find|locate|search|探|特定).*(?:function|method|関数|メソッド)|(?:関数|メソッド).*(?:探|特定))/i],
  ['explain-current-function', /(this function|current function|この関数|今の関数|what does.*function|関数.*何|関数.*説明)/i],
];

// A bare question about whatever is on screen; resolved against the snapshot.
const CONTEXTUAL_QUESTION = /(what|why|how|意味|何|なぜ|どう)/i;

export function routeIntent(goal, snapshot = {}) {
  const text = String(goal || '').trim();
  for (const [intent, pattern] of RULES) if (pattern.test(text)) return intent;
  if (snapshot.selection && CONTEXTUAL_QUESTION.test(text)) return 'explain-selection';
  if (snapshot.currentFunction && CONTEXTUAL_QUESTION.test(text)) return 'explain-current-function';
  if (/^(what|why|how|is |are |can |does |explain|教えて|とは|なぜ|どう)/i.test(text)) return 'general-question';
  return 'unknown';
}

export function shouldRunPlanner(request = {}, snapshot = {}, intent = routeIntent(request.goal, snapshot)) {
  if (request.mode !== 'agent') return false;
  if (request.planner === false) return false;
  return intent === 'find-behaviour' || intent === 'find-function';
}
