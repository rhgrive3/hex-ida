// Only a successful proof for the identical merged PR tree can replace measurement.
const WORKFLOW = '.github/workflows/cross-binary-accuracy.yml';
const sha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const id = (value) => Number.isSafeInteger(value) && value > 0;
function completeList(page, field) {
  const rows = page?.[field];
  if (!Array.isArray(rows) || !Number.isSafeInteger(page.total_count) ||
      rows.length !== page.total_count || rows.some((row) => !id(row?.id)) ||
      new Set(rows.map((row) => row.id)).size !== rows.length) return null;
  return rows;
}
const proofSteps = ['Require complete plan, prepare and measurement of every cache miss',
  'Verify source projection proof', 'Validate all 24 raw partition results', 'Recombine canonical pseudoc samples and merge targets',
  'Accuracy regression gate', 'Current-main baseline regression gate', 'Upload combined results'];
export async function findReuseCandidate(api, { mainSha, currentRunId }) {
  if (!sha(mainSha) || !id(currentRunId)) return null;
  const current = await api('actions/runs/' + currentRunId);
  const repoId = current?.repository?.id;
  if (!id(repoId) || !id(current?.workflow_id) || current.path !== WORKFLOW ||
      current.event !== 'push' || current.head_sha !== mainSha || current.head_branch !== 'main') return null;
  const pulls = await api('commits/' + mainSha + '/pulls?per_page=100');
  if (!Array.isArray(pulls) || pulls.length >= 100) return null;
  const merged = pulls.filter((p) => p?.merged_at && p.merge_commit_sha === mainSha &&
    p.base?.ref === 'main' && p.base.repo?.id === repoId && p.head?.repo?.id === repoId);
  if (merged.length !== 1 || !sha(merged[0].head?.sha) || typeof merged[0].head?.ref !== 'string') return null;
  const pr = merged[0];
  const [main, head] = await Promise.all([api('git/commits/' + mainSha), api('git/commits/' + pr.head.sha)]);
  if (main?.sha !== mainSha || head?.sha !== pr.head.sha || !sha(main.tree?.sha) ||
      main.tree.sha !== head.tree?.sha) return null;
  return { repoId, workflowId: current.workflow_id, headSha: pr.head.sha, branch: pr.head.ref };
}
export async function findReuseProof(api, candidate) {
  const { repoId, workflowId, headSha, branch } = candidate;
  const page = await api('actions/workflows/' + workflowId + '/runs?event=workflow_dispatch&head_sha=' + headSha + '&per_page=100');
  const all = completeList(page, 'workflow_runs');
  if (!all) return { state: 'unavailable' };
  const matches = all.filter((r) => r.workflow_id === workflowId && r.path === WORKFLOW &&
    r.head_sha === headSha && r.head_branch === branch && r.event === 'workflow_dispatch' &&
    r.repository?.id === repoId && r.head_repository?.id === repoId);
  if (!matches.length) return { state: 'missing' };
  const run = matches.sort((a,b) => b.id - a.id)[0];
  if (!id(run.run_attempt)) return { state: 'unavailable' };
  if (['queued','requested','waiting','pending','in_progress'].includes(run.status)) return { state: 'waiting' };
  if (run.status !== 'completed' || run.conclusion !== 'success') return { state: 'unavailable' };
  const jobs = completeList(await api('actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100'), 'jobs');
  const aggregate = jobs?.filter((j) => j.name === 'accuracy');
  if (aggregate?.length !== 1 || aggregate[0].status !== 'completed' ||
      aggregate[0].conclusion !== 'success' || !Array.isArray(aggregate[0].steps) ||
      proofSteps.some((name) => aggregate[0].steps.filter((s) => s.name === name).length !== 1 ||
        !aggregate[0].steps.some((s) => s.name === name && s.conclusion === 'success'))) return { state: 'unavailable' };
  const artifacts = completeList(await api('actions/runs/' + run.id + '/artifacts?per_page=100'), 'artifacts');
  const combined = artifacts?.filter((a) => a.name === 'accuracy-results');
  if (combined?.length !== 1 || combined[0].expired !== false || !(combined[0].size_in_bytes > 0) ||
      (combined[0].workflow_run?.head_sha && combined[0].workflow_run.head_sha !== headSha)) return { state: 'unavailable' };
  const latest = await api('actions/runs/' + run.id);
  if (latest?.id !== run.id || latest.run_attempt !== run.run_attempt || latest.head_sha !== headSha ||
      latest.status !== 'completed' || latest.conclusion !== 'success') return { state: 'unavailable' };
  return { state: 'success', runId: run.id };
}
export async function selectReuse(api, options, { now = Date.now, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log } = {}) {
  const candidate = await findReuseCandidate(api, options);
  if (!candidate) return null;
  const start = now();
  for (;;) {
    const result = await findReuseProof(api, candidate);
    if (result.state === 'success') return result.runId;
    const elapsed = now() - start;
    if ((result.state === 'missing' && elapsed < 120_000) ||
        (result.state === 'waiting' && elapsed < 3_600_000)) {
      log('Waiting for existing exact-tree PR accuracy evidence (' + result.state + ')');
      await pause(30_000);
      continue;
    }
    return null;
  }
}
async function main() {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: mainSha, GITHUB_RUN_ID: runId,
    GITHUB_TOKEN: token, GITHUB_OUTPUT: output } = process.env;
  if (!repo || !token || !output) throw new Error('accuracy reuse environment missing');
  const { appendFileSync } = await import('node:fs');
  const api = async (route) => {
    const res = await fetch('https://api.github.com/repos/' + repo + '/' + route, {
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error('GitHub evidence HTTP ' + res.status);
    return res.json();
  };
  let selected = null;
  try { selected = await selectReuse(api, { mainSha, currentRunId: Number(runId) }); }
  catch (error) { console.warn('Cannot establish reusable evidence; measure normally:', error.message); }
  console.log(selected ? 'Reusing exact-tree PR accuracy run ' + selected : 'No reusable proof; measure normally');
  appendFileSync(output, 'run-id=' + (selected ?? '') + '\n');
}
if (process.argv[1]?.endsWith('/accuracy-reuse.mjs') || process.argv[1] === 'scripts/accuracy-reuse.mjs') await main();
