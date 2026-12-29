// @ts-check
// Coverage flags shared by product queries, report exports and presentation.
export function incompleteResult(result) {
  const incomplete = state => typeof state === 'string'
    ? /^(?:partial|truncated|unsupported|aborted|cancelled|failed|error|timeout|timed[-_]?out|unverified|unknown)$/i.test(state)
    : state?.complete === false;
  return result?.partial === true || result?.complete === false || result?.truncated === true
    || result?.timedOut === true || result?.failed === true || result?.unsupported === true
    || incomplete(result?.completeness) || incomplete(result?.status) || incomplete(result?.status?.completeness);
}
