export const FINAL_HEAD_ADMISSION_CONTEXT = 'hex/final-head-admission';
export const FINAL_HEAD_ADMISSION_CHECK_NAME = 'exact-head-admission-controller';
export const FINAL_HEAD_ADMISSION_SWEEP_CHECK_NAME = 'exact-head-admission-sweep';
// GitHub.com integration ID of GitHub Actions. App slugs and check names are
// not an authoritative provider identity (same rule as G-RED-FREEZE).
export const GITHUB_ACTIONS_APP_ID = 15368;
// Ruleset-required check runs on main (rules/branches/main). These must be an
// exact `success` on the head; skipped/neutral/missing never admit.
export const REQUIRED_CHECK_RUN_NAMES = Object.freeze([
  'fast',
  'Run C++20 native unit tests',
]);
// Emitted for every PR by the CircleCI admission surface.
export const REQUIRED_STATUS_CONTEXTS = Object.freeze([
  'ci/circleci: migration-guardrails',
  'ci/circleci: agent-loop-resilience',
  'ci/circleci: issue-2528-canonical-claims',
  'ci/circleci: ai-eval-contract',
  // 'ci/circleci: phase7-ownership' is no longer required: the CircleCI job is
  // manual only and does not run automatically on each push.
]);

const PASSING_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const FAILING_CHECK_CONCLUSIONS = new Set([
  'failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure',
]);
const CODERABBIT_STATUS_CONTEXT = 'coderabbit';
const CODERABBIT_CHECK_APP_SLUG = 'coderabbitai';

function string(value) {
  return typeof value === 'string' ? value : '';
}

function evidenceTime(value) {
  const parsed = Date.parse(value?.updated_at || value?.submitted_at || value?.created_at || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function newestFirst(left, right) {
  return evidenceTime(right) - evidenceTime(left);
}

export function latestStatuses(statuses = []) {
  const result = new Map();
  for (const status of [...statuses].sort(newestFirst)) {
    const context = string(status?.context);
    if (!context) continue;
    const timestamp = evidenceTime(status);
    const current = result.get(context);
    if (!current || timestamp > current.timestamp) {
      result.set(context, { timestamp, items: [status] });
    } else if (timestamp === current.timestamp) {
      // Preserve every equally-new record so conflicting status states are
      // aggregated fail-closed instead of being selected by input order.
      current.items.push(status);
    }
  }
  return [...result.values()].flatMap((entry) => entry.items);
}

function reviewAuthor(review) {
  return string(review?.author?.login || review?.user?.login).trim().toLowerCase();
}

export function latestReviewsByAuthor(reviews = []) {
  const result = new Map();
  let anonymous = 0;
  for (const review of [...reviews].sort(newestFirst)) {
    const author = reviewAuthor(review) || `__anonymous_${anonymous++}`;
    const timestamp = evidenceTime(review);
    const current = result.get(author);
    if (!current || timestamp > current.timestamp) {
      result.set(author, { timestamp, items: [review] });
    } else if (timestamp === current.timestamp) {
      current.items.push(review);
    }
  }
  return [...result.values()].flatMap((entry) => entry.items);
}

function normalizedContextList(values = []) {
  return [...new Set(values.map((value) => string(value).trim()).filter(Boolean))];
}

function isAdmissionStatus(status) {
  return string(status?.context) === FINAL_HEAD_ADMISSION_CONTEXT;
}

// Only an identical current result already published by this controller is a
// no-op. Conflicting records, untrusted publishers, or a changed decision
// must not suppress publication of authoritative admission evidence.
export function shouldPublishFinalHeadAdmission({ result, statuses = [] }) {
  const candidates = latestStatuses(statuses.filter(isAdmissionStatus));
  const description = result.description.slice(0, 140);
  return candidates.length === 0 || candidates.some((status) => (
    status.state !== result.state || status.description !== description
    || status.creator?.login !== 'github-actions[bot]'
  ));
}

function isCodeRabbitStatus(status) {
  return string(status?.context).trim().toLowerCase() === CODERABBIT_STATUS_CONTEXT;
}

function isAdmissionCheck(check) {
  return string(check?.name) === FINAL_HEAD_ADMISSION_CHECK_NAME
    || string(check?.name) === FINAL_HEAD_ADMISSION_SWEEP_CHECK_NAME
    || /final[- ]head admission/i.test(string(check?.name));
}

function isCodeRabbitCheck(check) {
  return string(check?.name).trim().toLowerCase() === CODERABBIT_STATUS_CONTEXT
    || string(check?.app?.slug).trim().toLowerCase() === CODERABBIT_CHECK_APP_SLUG;
}

function checkState(check) {
  if (string(check?.status) !== 'completed') return 'pending';
  const conclusion = string(check?.conclusion).toLowerCase();
  if (PASSING_CHECK_CONCLUSIONS.has(conclusion)) return 'success';
  if (FAILING_CHECK_CONCLUSIONS.has(conclusion) || conclusion) return 'failure';
  return 'pending';
}

function statusState(status) {
  const state = string(status?.state).toLowerCase();
  if (state === 'success') return 'success';
  if (state === 'failure' || state === 'error') return 'failure';
  return 'pending';
}

const FORMAL_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
const NON_FORMAL_REVIEW_STATES = new Set(['COMMENTED', 'PENDING']);

function formalReviewTime(review, state) {
  const raw = state === 'DISMISSED'
    ? review?.dismissed_at || review?.updated_at || review?.submitted_at || review?.created_at
    : review?.submitted_at || review?.created_at;
  const timestamp = Date.parse(string(raw));
  return Number.isFinite(timestamp) ? timestamp : null;
}

function activeFormalChangesRequested(reviews = []) {
  const decisionsByAuthor = new Map();
  let anonymous = 0;

  for (const review of reviews) {
    const state = string(review?.state).trim().toUpperCase();
    if (NON_FORMAL_REVIEW_STATES.has(state)) continue;
    if (!FORMAL_REVIEW_STATES.has(state)) return true;

    const author = reviewAuthor(review);
    const key = author || `__anonymous_formal_${anonymous++}`;
    const decisions = decisionsByAuthor.get(key) ?? [];
    decisions.push({ state, timestamp: formalReviewTime(review, state) });
    decisionsByAuthor.set(key, decisions);
  }

  for (const decisions of decisionsByAuthor.values()) {
    if (!decisions.some((decision) => decision.state === 'CHANGES_REQUESTED')) continue;
    if (decisions.some((decision) => decision.timestamp == null)) return true;
    const newest = Math.max(...decisions.map((decision) => decision.timestamp));
    if (decisions.some((decision) => (
      decision.timestamp === newest && decision.state === 'CHANGES_REQUESTED'
    ))) return true;
  }
  return false;
}

function checkRunId(check) {
  const id = Number(check?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function workflowInvocationScope(run, suiteChecks) {
  // The workflow-run list does not expose pull_request.action. A workflow ID
  // or the default display_title (which is user-controlled) is not role proof.
  if (run?.event !== 'pull_request' || !['.github/workflows/pr-fast-gate.yml', '.github/workflows/test-registry.yml'].includes(run.path)) return null;
  const prs = run.pull_requests;
  if (!Array.isArray(prs) || prs.length !== 1) return null;
  const pr = prs[0];
  const ids = [run.workflow_id, run.id, run.run_number, run.run_attempt, pr?.number,
    run.head_repository?.id, run.repository?.id, pr?.head?.repo?.id, pr?.base?.repo?.id].map(positiveInteger);
  if (ids.some(id => id === null)) return null;
  const [workflow, invocation, generation, attempt, number, headRepo, baseRepo, prHeadRepo, prBaseRepo] = ids;
  if (headRepo !== prHeadRepo || baseRepo !== prBaseRepo
    || !string(pr.head?.ref) || run.head_branch !== pr.head.ref || !string(pr.base?.ref)
    || !/^[0-9a-f]{40}$/i.test(string(run.head_sha)) || run.head_sha !== pr.head?.sha
    || !/^[0-9a-f]{40}$/i.test(string(pr.base?.sha))) return null;
  const codeName = 'registry current-source WASM (substantive)';
  const metadataName = 'registry current-source WASM (metadata only)';
  const legacyName = 'registry current-source WASM';
  const names = new Set(suiteChecks.map(check => check.name));
  const codeMarker = names.has(codeName);
  const metadataMarker = names.has(metadataName);
  const legacy = suiteChecks.filter(check => check.name === legacyName);
  // Legacy executions can prove substantive work by a terminal executed
  // root job. A skipped legacy root cannot prove metadata rather than abort.
  const legacyCode = legacy.some(check => check.status === 'completed'
    && ['success', 'failure', 'timed_out'].includes(check.conclusion));
  if ((codeMarker && metadataMarker) || ((codeMarker || metadataMarker) && legacy.length)) return null;
  // Test registry has no metadata-only PR trigger; all of its PR events repeat the same lanes.
  const role = run.path === '.github/workflows/test-registry.yml' ? 'substantive'
    : codeMarker || legacyCode ? 'substantive' : metadataMarker ? 'metadata' : null;
  if (!role) return null;
  // Keep different bases, PRs, source refs, repositories, and roles separate,
  // even when they happen to share an exact source SHA and workflow definition.
  const key = JSON.stringify([workflow, run.path, run.event, number, headRepo,
    pr.head.ref, pr.head.sha, baseRepo, pr.base.ref, pr.base.sha]);
  return { key, invocation, generation, attempt, role, path: run.path };
}

function skippedWithoutExecution(check) {
  return check.status === 'completed' && ['skipped', 'neutral'].includes(check.conclusion);
}

function retainOlderUnexecutedBlocker(check, role) {
  if (checkState(check) === 'success') return false;
  // These jobs cannot execute for metadata-only PR events. A cancelled
  // placeholder may be retired by an equivalent, definitively skipped
  // metadata invocation, but never a substantive failure or cancellation.
  if (role === 'metadata' && check.conclusion === 'cancelled'
    && (check.name === 'registry current-source WASM (metadata only)'
      || /^registry pr-fast \(/.test(check.name) || check.name === 'cross-binary accuracy dispatch')) return false;
  return true;
}

// Check suites remain independent unless their full job obligation and PR invocation
// scope are proven equivalent. Only fast runs the same checks on both event roles.
// Use run_number/run_attempt across
// suites, never check-run ID magnitude. Unknown evidence is kept fail-closed.
export function latestCheckRuns(checkRuns = [], { workflowRunBySuite = null } = {}) {
  const suiteChecks = new Map();
  for (const check of checkRuns) {
    const suite = checkRunId(check?.check_suite);
    if (suite === null || Number(check?.app?.id) !== GITHUB_ACTIONS_APP_ID) continue;
    const checks = suiteChecks.get(suite) ?? [];
    checks.push(check);
    suiteChecks.set(suite, checks);
  }
  const scopes = new Map();
  if (workflowRunBySuite instanceof Map) {
    for (const [suite, checks] of suiteChecks) {
      const scope = workflowInvocationScope(workflowRunBySuite.get(suite), checks);
      if (scope) scopes.set(suite, scope);
    }
  }
  // First choose the latest attempt's check records within each suite; only
  // then compare verified invocation generations across equivalent suites.
  const bySuite = new Map();
  const unordered = [];
  for (const check of checkRuns) {
    const id = checkRunId(check), suite = checkRunId(check?.check_suite);
    const app = check?.app?.id ?? check?.app?.slug;
    const name = string(check?.name);
    if (id === null || suite === null || !app || !name) { unordered.push(check); continue; }
    const key = JSON.stringify([app, suite, name]);
    const scope = Number(check?.app?.id) === GITHUB_ACTIONS_APP_ID ? scopes.get(suite) : null;
    const entry = bySuite.get(key) ?? { suite, scope, name, records: [] };
    entry.records.push(check);
    bySuite.set(key, entry);
  }
  const groups = new Map();
  for (const entry of bySuite.values()) {
    const newestId = Math.max(...entry.records.map(checkRunId));
    const newest = entry.records.filter(check => checkRunId(check) === newestId);
    if (newest.every(skippedWithoutExecution)) {
      newest.push(...entry.records.filter(check => checkRunId(check) !== newestId
        && retainOlderUnexecutedBlocker(check, entry.scope?.role)));
    }
    if (!entry.scope) { unordered.push(...newest); continue; }
    // The fast job actually executes on both metadata and substantive events;
    // all other jobs retain independent role obligations. Skips never erase failures.
    const role = entry.scope.path === '.github/workflows/pr-fast-gate.yml' && entry.name === 'fast'
      ? 'always-executed-fast' : entry.scope.role;
    const key = JSON.stringify([entry.scope.key, role, entry.name]);
    const group = groups.get(key) ?? [];
    group.push({ ...entry.scope, records: newest });
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const generation = Math.max(...group.map(entry => entry.generation));
    const newestGeneration = group.filter(entry => entry.generation === generation);
    // Distinct invocation IDs claiming the same workflow run_number cannot
    // establish ordering. Retain all candidates rather than guess.
    if (new Set(newestGeneration.map(entry => entry.invocation)).size !== 1) {
      unordered.push(...group.flatMap(entry => entry.records));
      continue;
    }
    const attempt = Math.max(...newestGeneration.map(entry => entry.attempt));
    const newest = newestGeneration.filter(entry => entry.attempt === attempt);
    const newestRecords = newest.flatMap(entry => entry.records);
    unordered.push(...newestRecords);
    if (newestRecords.every(skippedWithoutExecution)) {
      unordered.push(...group.filter(entry => !newest.includes(entry))
        .flatMap(entry => entry.records.filter(check => retainOlderUnexecutedBlocker(check, entry.role))));
    }
  }
  return unordered;
}

function requiredCheckState(check) {
  if (string(check?.status) !== 'completed') return 'pending';
  return string(check?.conclusion).toLowerCase() === 'success' ? 'success' : 'failure';
}

function reasonList(values) {
  return [...new Set(values.filter(Boolean))];
}

export function evaluateFinalHeadAdmission({
  headSha,
  reviews = [],
  statuses = [],
  checkRuns = [],
  unresolvedReviewThreads = 0,
  trustedAutoReviewers = [],
  requiredStatusContexts = [],
  requiredCheckRuns = [],
  workflowRunBySuite = null,
} = {}) {
  if (!/^[0-9a-f]{40}$/i.test(string(headSha))) {
    throw new TypeError('final-head-admission-invalid-head-sha');
  }

  const blockers = [];
  const pending = [];
  const latest = latestStatuses(statuses);
  const statusSeverity = { success: 0, pending: 1, failure: 2 };
  const latestStatusByContext = new Map();
  for (const status of latest) {
    const context = string(status?.context);
    if (!context) continue;
    const existing = latestStatusByContext.get(context);
    if (!existing || statusSeverity[statusState(status)] > statusSeverity[statusState(existing)]) {
      latestStatusByContext.set(context, status);
    }
  }

  // Campaign-only Draft and exact-head AUTO-approval requirements were
  // intentionally removed. Admission now follows ordinary PR safety signals:
  // real GitHub review blockers plus exact-head CI evidence.
  if (activeFormalChangesRequested(reviews)) blockers.push('active GitHub changes-requested review');
  if (Number(unresolvedReviewThreads) > 0) blockers.push(`${Number(unresolvedReviewThreads)} unresolved review thread(s)`);

  // External review providers remain advisory. Their absence, pending state,
  // skipped/rate-limited result, or failure does not affect admission.
  const advisoryReviewEvidence = [
    ...latest.filter(isCodeRabbitStatus).map((item) => ({ kind: 'status', item })),
    ...checkRuns.filter(isCodeRabbitCheck).map((item) => ({ kind: 'check', item })),
  ];

  const requiredContexts = normalizedContextList(requiredStatusContexts)
    .filter((context) => !isCodeRabbitStatus({ context }));
  if (requiredContexts.length === 0) {
    pending.push('no required CI status contexts configured');
  }

  let missingRequiredStatusCount = 0;
  for (const context of requiredContexts) {
    const required = latestStatusByContext.get(context);
    if (!required) {
      missingRequiredStatusCount += 1;
      pending.push(`required CI status missing: ${context}`);
      continue;
    }
    const state = statusState(required);
    if (state === 'failure') blockers.push(`CI status failed: ${context}`);
    else if (state === 'pending') pending.push(`CI status pending: ${context}`);
  }

  const currentChecks = latestCheckRuns(Array.isArray(checkRuns) ? checkRuns : [], { workflowRunBySuite });
  const requiredCheckNames = normalizedContextList(requiredCheckRuns);
  let missingRequiredCheckCount = 0;
  for (const name of requiredCheckNames) {
    // Only GitHub Actions may satisfy a ruleset-required check: a third-party
    // app (or a status) publishing the same name is not evidence.
    const matches = currentChecks.filter((check) => (
      string(check?.name) === name && Number(check?.app?.id) === GITHUB_ACTIONS_APP_ID
    ));
    if (matches.length === 0) {
      missingRequiredCheckCount += 1;
      pending.push(`required check missing: ${name}`);
      continue;
    }
    for (const check of matches) {
      const state = requiredCheckState(check);
      if (state === 'pending') pending.push(`required check pending: ${name}`);
      else if (state === 'failure') {
        blockers.push(`required check did not succeed: ${name}=${string(check?.conclusion) || 'unknown'}`);
      }
    }
  }

  const ciStatuses = latest.filter((status) => !isAdmissionStatus(status) && !isCodeRabbitStatus(status));
  const ciChecks = currentChecks.filter((check) => !isAdmissionCheck(check) && !isCodeRabbitCheck(check));
  if (ciStatuses.length + ciChecks.length === 0) {
    pending.push('missing exact-head CI evidence');
  }

  // Required contexts prevent early success while slower CI contexts have not
  // appeared. Once present, every additional observed CI failure still blocks.
  for (const status of ciStatuses) {
    const state = statusState(status);
    const context = string(status?.context) || 'unnamed-status';
    if (state === 'failure') blockers.push(`CI status failed: ${context}`);
    else if (state === 'pending') pending.push(`CI status pending: ${context}`);
  }
  for (const check of ciChecks) {
    const state = checkState(check);
    const name = string(check?.name) || 'unnamed-check';
    if (state === 'failure') blockers.push(`CI check failed: ${name}`);
    else if (state === 'pending') pending.push(`CI check pending: ${name}`);
  }

  const uniqueBlockers = reasonList(blockers);
  const uniquePending = reasonList(pending);
  const state = uniqueBlockers.length > 0 ? 'failure' : uniquePending.length > 0 ? 'pending' : 'success';
  const description = state === 'success'
    ? 'Required CI and review gates are clear'
    : state === 'failure'
      ? uniqueBlockers[0]
      : uniquePending[0];

  return Object.freeze({
    state,
    description,
    headSha,
    blockers: Object.freeze(uniqueBlockers),
    pending: Object.freeze(uniquePending),
    evidence: Object.freeze({
      // Kept for workflow-summary compatibility while AUTO review authority is
      // retired. These fields are diagnostic only and never gate admission.
      exactAutoApprovalCount: 0,
      exactAutoChangesRequestedCount: 0,
      trustedAutoReviewerCount: normalizedContextList(trustedAutoReviewers).length,
      requiredStatusContextCount: requiredContexts.length,
      missingRequiredStatusCount,
      requiredCheckRunCount: requiredCheckNames.length,
      missingRequiredCheckCount,
      unresolvedReviewThreads: Number(unresolvedReviewThreads) || 0,
      codeRabbitEvidenceCount: advisoryReviewEvidence.length,
      ciStatusCount: ciStatuses.length,
      ciCheckCount: ciChecks.length,
    }),
  });
}

// ---------------------------------------------------------------------------
// Controller (runs inside actions/github-script, loaded from the default
// branch only). Kept in this module so the GitHub API handling is unit-tested
// with a fake client instead of being pinned only by workflow-source regexes.
// ---------------------------------------------------------------------------

const MAX_CHECK_RUN_PAGES = 50;
const SWEEP_MAX_PULLS = 256;
// A sweep re-evaluates a PR only when CI evidence changed after the last
// published admission (plus this margin for clock skew between GitHub
// subsystems). Event-driven runs always evaluate.
const SWEEP_FRESHNESS_MARGIN_MS = 120_000;

function positiveInteger(value) {
  const parsed = Number(String(value ?? '').trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

// Reads every check run of one ref without github.paginate: paginate
// normalises namespaced list responses to a bare array before a map function
// runs, so reading `.check_runs` inside that map function silently gave [] and every
// GitHub Actions failure was invisible to admission. Here each page is read
// explicitly and the union is proven complete against total_count.
export async function listAllCheckRuns(github, { owner, repo, ref }) {
  const byId = new Map();
  let total = null;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page += 1) {
    const response = await github.rest.checks.listForRef({
      owner, repo, ref, per_page: 100, page, filter: 'all',
    });
    const data = response?.data;
    const runs = Array.isArray(data?.check_runs) ? data.check_runs : null;
    const pageTotal = Number(data?.total_count);
    if (!runs || !Number.isSafeInteger(pageTotal) || pageTotal < 0) {
      throw new Error('final-head-admission-check-runs-page-malformed');
    }
    if (total === null) total = pageTotal;
    else if (pageTotal !== total) throw new Error('final-head-admission-check-runs-changed-while-reading');
    for (const run of runs) {
      const id = checkRunId(run);
      if (id === null) throw new Error('final-head-admission-check-run-without-id');
      byId.set(id, run);
    }
    if (runs.length < 100 || byId.size >= total) break;
  }
  if (total === null || byId.size !== total) {
    throw new Error(`final-head-admission-check-runs-incomplete:${byId.size}/${total}`);
  }
  return [...byId.values()];
}

export function evidenceWatermark({ statuses = [], checkRuns = [] } = {}) {
  let newest = 0;
  for (const status of statuses) {
    if (isAdmissionStatus(status)) continue;
    newest = Math.max(newest, evidenceTime(status));
  }
  for (const check of checkRuns) {
    if (isAdmissionCheck(check)) continue;
    for (const key of ['completed_at', 'started_at', 'created_at']) {
      const parsed = Date.parse(string(check?.[key]));
      if (Number.isFinite(parsed)) newest = Math.max(newest, parsed);
    }
  }
  return newest;
}

// True when no admission status exists, or CI evidence moved after it.
export function sweepNeedsEvaluation({ statuses = [], checkRuns = [], marginMs = SWEEP_FRESHNESS_MARGIN_MS } = {}) {
  const published = latestStatuses(statuses.filter(isAdmissionStatus));
  if (published.length !== 1) return true;
  const [current] = published;
  if (string(current?.creator?.login) !== 'github-actions[bot]') return true;
  if (statusState(current) === 'pending') return true;
  return evidenceTime(current) <= evidenceWatermark({ statuses, checkRuns }) + marginMs;
}

export async function listWorkflowRunsBySuite(github, { owner, repo, headSha }) {
  const listRuns = github?.rest?.actions?.listWorkflowRunsForRepo;
  if (typeof listRuns !== 'function') return null;
  const byRunId = new Map();
  let total = null;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page += 1) {
    const response = await listRuns({ owner, repo, head_sha: headSha, per_page: 100, page });
    const data = response?.data;
    const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : null;
    const pageTotal = data?.total_count;
    if (!runs || !Number.isSafeInteger(pageTotal) || pageTotal < 0 || runs.length > 100) {
      throw new Error('final-head-admission-workflow-runs-page-malformed');
    }
    if (total === null) total = pageTotal;
    else if (pageTotal !== total) throw new Error('final-head-admission-workflow-runs-changed-while-reading');
    for (const run of runs) {
      const id = checkRunId(run);
      if (id === null) throw new Error('final-head-admission-workflow-run-without-id');
      if (byRunId.has(id)) throw new Error('final-head-admission-workflow-run-duplicate-id');
      byRunId.set(id, run);
    }
    if (runs.length < 100 || byRunId.size >= total) break;
  }
  if (total === null || byRunId.size !== total) {
    throw new Error(`final-head-admission-workflow-runs-incomplete:${byRunId.size}/${total}`);
  }
  const workflowRunBySuite = new Map();
  const ambiguousSuites = new Set();
  for (const run of byRunId.values()) {
    const suite = positiveInteger(run?.check_suite_id);
    if (suite === null || ambiguousSuites.has(suite)) continue;
    // Even two invocations of the same workflow claiming a suite are
    // ambiguous. Do not accept a partially identified or different-head run.
    if (workflowRunBySuite.has(suite) || run.head_sha !== headSha) {
      workflowRunBySuite.delete(suite);
      ambiguousSuites.add(suite);
    } else {
      workflowRunBySuite.set(suite, run);
    }
  }
  return workflowRunBySuite;
}

function workflowScopeFingerprint({ checkRuns = [], workflowRunBySuite = null }) {
  if (!(workflowRunBySuite instanceof Map)) return '';
  const scopes = new Map();
  for (const check of checkRuns) {
    const suite = checkRunId(check?.check_suite);
    if (suite === null || Number(check?.app?.id) !== GITHUB_ACTIONS_APP_ID) continue;
    const group = scopes.get(suite) ?? [];
    group.push(check);
    scopes.set(suite, group);
  }
  return JSON.stringify([...scopes.entries()].sort(([a], [b]) => a - b)
    .map(([suite, checks]) => [suite, workflowInvocationScope(workflowRunBySuite.get(suite), checks)]));
}

async function readCiEvidence(github, { owner, repo, headSha }) {
  const statuses = await github.paginate(github.rest.repos.listCommitStatusesForRef, {
    owner, repo, ref: headSha, per_page: 100,
  });
  if (!Array.isArray(statuses)) throw new Error('final-head-admission-statuses-malformed');
  const checkRuns = await listAllCheckRuns(github, { owner, repo, ref: headSha });
  let workflowRunBySuite = null;
  try {
    workflowRunBySuite = await listWorkflowRunsBySuite(github, { owner, repo, headSha });
  } catch (error) {
    // Optional provenance is needed only to supersede independent suites.
    // Discard it in full on any read error; authoritative checks/statuses still apply.
    console.warn('final-head-admission-workflow-provenance-unavailable', String(error?.message ?? error));
  }
  return { statuses, checkRuns, workflowRunBySuite };
}

async function countUnresolvedReviewThreads(github, { owner, repo, number }) {
  let unresolved = 0;
  let cursor = null;
  const seenCursors = new Set();
  for (let pageNumber = 0; pageNumber < MAX_CHECK_RUN_PAGES; pageNumber += 1) {
    const page = await github.graphql(`
      query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $cursor) {
              nodes { isResolved }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }
    `, { owner, repo, number, cursor });
    const threads = page?.repository?.pullRequest?.reviewThreads;
    if (!threads || !Array.isArray(threads.nodes) || typeof threads.pageInfo?.hasNextPage !== 'boolean'
      || threads.nodes.some((thread) => typeof thread?.isResolved !== 'boolean')) {
      throw new Error('final-head-admission-review-threads-unavailable');
    }
    unresolved += threads.nodes.filter((thread) => !thread.isResolved).length;
    if (!threads.pageInfo.hasNextPage) return unresolved;
    const nextCursor = threads.pageInfo.endCursor;
    if (typeof nextCursor !== 'string' || !nextCursor || seenCursors.has(nextCursor) || threads.nodes.length === 0) {
      throw new Error('final-head-admission-review-threads-cursor-invalid');
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error('final-head-admission-review-threads-page-limit');
}

function admissionConfig(owner, overrides = {}) {
  return {
    // AUTO markers are review evidence, not authentication. Only the
    // repository owner is trusted to mint them in this repository.
    trustedAutoReviewers: [owner],
    requiredStatusContexts: [...REQUIRED_STATUS_CONTEXTS],
    requiredCheckRuns: [...REQUIRED_CHECK_RUN_NAMES],
    ...overrides,
  };
}

function writeSummary(core, pr, headSha, result) {
  if (!core?.summary) return;
  core.summary
    .addHeading(`Final-head admission: ${result.state}`, 3)
    .addRaw(`PR: #${pr.number}\n`)
    .addRaw(`Head: ${headSha}\n`)
    .addRaw(`Trusted AUTO reviewers: ${result.evidence.trustedAutoReviewerCount}\n`)
    .addRaw(`AUTO approvals on head: ${result.evidence.exactAutoApprovalCount}\n`)
    .addRaw(`Required CI contexts: ${result.evidence.requiredStatusContextCount}\n`)
    .addRaw(`Missing required CI contexts: ${result.evidence.missingRequiredStatusCount}\n`)
    .addRaw(`Required check runs: ${result.evidence.requiredCheckRunCount}\n`)
    .addRaw(`Missing required check runs: ${result.evidence.missingRequiredCheckCount}\n`)
    .addRaw(`Unresolved review threads: ${result.evidence.unresolvedReviewThreads}\n`)
    .addRaw(`CodeRabbit evidence: ${result.evidence.codeRabbitEvidenceCount}\n`)
    .addRaw(`CI statuses/checks: ${result.evidence.ciStatusCount}/${result.evidence.ciCheckCount}\n`)
    .addRaw(`Blockers: ${result.blockers.join(' | ') || '(none)'}\n`)
    .addRaw(`Pending: ${result.pending.join(' | ') || '(none)'}\n`);
}

async function publish(github, { owner, repo, headSha, state, description, targetUrl }) {
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: headSha,
    state,
    context: FINAL_HEAD_ADMISSION_CONTEXT,
    description: description.slice(0, 140),
    target_url: targetUrl,
  });
}

// The caller must hold the exact-head writer lock and have a validated SHA.
// Never replace the original evidence error with a secondary publication error.
async function revokeAdmissionOnEvidenceError(github, { owner, repo, headSha, targetUrl }) {
  if (!/^[0-9a-f]{40}$/i.test(string(headSha))) return;
  try {
    // Avoid repeated status events during persistent API outages. Only skip
    // an identical authoritative pending status; if statuses cannot be read,
    // still attempt to revoke any previous success.
    const pendingResult = { state: 'pending', description: 'Admission evidence unavailable; fail-closed until re-evaluated' };
    let statuses = [];
    try {
      const currentStatuses = await github.paginate(github.rest.repos.listCommitStatusesForRef, {
        owner, repo, ref: headSha, per_page: 100,
      });
      if (Array.isArray(currentStatuses)) statuses = currentStatuses;
    } catch { /* Cannot prove unchanged; publish pending. */ }
    if (shouldPublishFinalHeadAdmission({ result: pendingResult, statuses })) {
      await publish(github, { owner, repo, headSha, ...pendingResult, targetUrl });
    }
  } catch {
    // A publication outage is not a success; the caller rethrows the original
    // evidence error. The next event/sweep must retry.
  }
}

// Evaluates one open PR and publishes hex/final-head-admission on its exact
// head. Any failure to read evidence publishes `pending` (never leaves an
// older success standing) and rethrows so the run is visibly red.
export async function admitPullRequest({
  github, core, owner, repo, defaultBranch, pr, triggeringHead = null, targetUrl,
  config = admissionConfig(owner), planOnly = false,
}) {
  if (!pr || pr.state !== 'open') {
    core?.info?.('No open pull request is bound to this event; nothing to admit.');
    return { outcome: 'ignored' };
  }
  if (!defaultBranch || pr.base?.ref !== defaultBranch) {
    core?.info?.(`PR #${pr.number} targets ${pr.base?.ref ?? '(unknown)'}, not the default branch ${defaultBranch ?? '(unknown)'}; nothing to admit.`);
    return { outcome: 'ignored' };
  }
  const headSha = pr.head?.sha;
  if (!/^[0-9a-f]{40}$/i.test(string(headSha))) throw new Error('final-head-admission-invalid-head-sha');
  if (triggeringHead && triggeringHead !== headSha) {
    core?.info?.(`Ignoring stale event head ${triggeringHead}; PR #${pr.number} is now ${headSha}.`);
    return { outcome: 'stale-event' };
  }

  try {
    // A CI watermark cannot prove that review threads or formal reviews stayed
    // unchanged. Sweeps must read review evidence even when CI is fresh.
    const readReviewEvidence = async () => {
      const reviews = await github.paginate(github.rest.pulls.listReviews, {
        owner, repo, pull_number: pr.number, per_page: 100,
      });
      if (!Array.isArray(reviews)) throw new Error('final-head-admission-reviews-malformed');
      const unresolvedReviewThreads = await countUnresolvedReviewThreads(github, { owner, repo, number: pr.number });
      return { reviews, unresolvedReviewThreads };
    };
    let reviewEvidence = await readReviewEvidence();

    // Refresh the PR and read CI evidence last. Guard against an obsolete
    // head and use the same current status snapshot for evaluation and
    // idempotent publication.
    const { data: currentPr } = await github.rest.pulls.get({ owner, repo, pull_number: pr.number });
    if (currentPr.state !== 'open' || currentPr.head?.sha !== headSha || currentPr.base?.ref !== defaultBranch) {
      core?.info?.(`PR #${pr.number} moved during evaluation; not publishing stale admission.`);
      return { outcome: 'moved' };
    }
    let evidence = await readCiEvidence(github, { owner, repo, headSha });
    const evaluate = (snapshot) => evaluateFinalHeadAdmission({
      headSha, ...reviewEvidence, ...config, ...snapshot,
    });
    let result = evaluate(evidence);
    // Success is published only when two consecutive independent reads agree
    // (same verdict, same evidence watermark). A run that started, re-ran or
    // failed while a snapshot was taken therefore cannot be outrun by a
    // stale success. Non-success verdicts are already fail-closed.
    for (let attempt = 0; result.state === 'success'; attempt += 1) {
      reviewEvidence = await readReviewEvidence();
      const confirmation = await readCiEvidence(github, { owner, repo, headSha });
      const confirmed = evaluate(confirmation);
      const stable = confirmed.state === 'success'
        && evidenceWatermark(confirmation) === evidenceWatermark(evidence)
        && workflowScopeFingerprint(confirmation) === workflowScopeFingerprint(evidence);
      evidence = confirmation;
      result = confirmed;
      if (stable) break;
      if (confirmed.state === 'success' && attempt >= 2) {
        result = Object.freeze({
          ...confirmed,
          state: 'pending',
          description: 'CI evidence kept changing during admission; awaiting re-evaluation',
        });
      }
    }
    const { data: finalPr } = await github.rest.pulls.get({ owner, repo, pull_number: pr.number });
    if (finalPr.state !== 'open' || finalPr.head?.sha !== headSha || finalPr.base?.ref !== defaultBranch) return { outcome: 'moved' };
    const needsPublication = shouldPublishFinalHeadAdmission({ result, statuses: evidence.statuses });
    if (planOnly) return { outcome: needsPublication ? 'planned' : 'unchanged', result };
    if (needsPublication) {
      await publish(github, { owner, repo, headSha, state: result.state, description: result.description, targetUrl });
    } else {
      core?.info?.('Identical authoritative admission status already exists for this exact head.');
    }
    writeSummary(core, pr, headSha, result);
    return { outcome: needsPublication ? 'published' : 'unchanged', result };
  } catch (error) {
    if (planOnly) throw error;
    await revokeAdmissionOnEvidenceError(github, { owner, repo, headSha, targetUrl });
    throw error;
  }
}

export async function runFinalHeadAdmissionController({ github, context, core, dispatchPrNumber = '', targetHead = null }) {
  const owner = context.repo.owner;
  const repo = context.repo.repo;
  const defaultBranch = context.payload.repository?.default_branch ?? null;
  const targetUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
  const config = admissionConfig(owner);
  const eventName = context.eventName;
  const dispatchNumber = positiveInteger(dispatchPrNumber);

  if (!targetHead && (eventName === 'schedule' || eventName === 'workflow_dispatch')) {
    throw new Error('final-head-admission-requires-planned-exact-head');
  }

  let prNumber = null;
  let triggeringHead = null;
  if (targetHead !== null) {
    if (!dispatchNumber || !/^[0-9a-f]{40}$/i.test(targetHead)) throw new Error('invalid planned admission target');
    prNumber = dispatchNumber;
    triggeringHead = targetHead;
  } else if (eventName === 'pull_request_review' || eventName === 'pull_request_review_comment') {
    prNumber = context.payload.pull_request?.number ?? null;
    triggeringHead = context.payload.pull_request?.head?.sha ?? null;
  } else if (eventName === 'workflow_run') {
    triggeringHead = context.payload.workflow_run?.head_sha ?? null;
    prNumber = context.payload.workflow_run?.pull_requests?.[0]?.number ?? null;
  } else if (eventName === 'status') {
    if (isAdmissionStatus(context.payload) || isCodeRabbitStatus(context.payload)) return { outcome: 'ignored' };
    triggeringHead = context.payload.sha ?? null;
  }

  async function findOpenPrByHeadSha(sha) {
    if (!sha || !defaultBranch) return null;
    const pulls = await github.paginate(github.rest.pulls.list, {
      owner, repo, state: 'open', per_page: 100,
    });
    return pulls.find((candidate) => (
      candidate.head?.sha === sha
      && candidate.base?.ref === defaultBranch
    )) ?? null;
  }

  let pr;
  if (prNumber != null) {
    try {
      ({ data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: prNumber }));
      if (!pr || positiveInteger(pr.number) !== positiveInteger(prNumber)
        || !['open', 'closed'].includes(pr.state)
        || !/^[0-9a-f]{40}$/i.test(string(pr.head?.sha))
        || !string(pr.base?.ref)) {
        throw new Error('final-head-admission-pr-detail-malformed');
      }
    } catch (error) {
      // The planned/event SHA is already the writer's concurrency key. On a
      // detail-read failure revoke only that SHA, never a guessed current head.
      // A successfully read closed/moved/retargeted PR follows the normal
      // ignore/stale path below without writing any status.
      if (defaultBranch && positiveInteger(prNumber) !== null) {
        await revokeAdmissionOnEvidenceError(github, { owner, repo, headSha: triggeringHead, targetUrl });
      }
      throw error;
    }
  } else {
    pr = await findOpenPrByHeadSha(triggeringHead);
  }
  const outcome = await admitPullRequest({
    github, core, owner, repo, defaultBranch, pr, triggeringHead, targetUrl, config,
  });
  await core?.summary?.write?.();
  if (outcome.result?.state === 'failure') core?.setFailed?.(outcome.result.description);
  else if (outcome.result?.state === 'pending') core?.notice?.(outcome.result.description);
  return outcome;
}


// Planning never writes statuses. Each selected head is re-evaluated by a
// matrix writer holding the same concurrency group as event-driven writers.
export async function planFinalHeadAdmissionTargets({ github, context, core, dispatchPrNumber = '' }) {
  const { owner, repo } = context.repo;
  const defaultBranch = context.payload.repository?.default_branch;
  if (!defaultBranch) throw new Error('final-head-admission-default-branch-unknown');
  const number = positiveInteger(dispatchPrNumber);
  if (String(dispatchPrNumber).trim() && number === null) throw new Error('invalid admission PR number');
  const listOpenPulls = () => github.paginate(github.rest.pulls.list, {
    owner, repo, state: 'open', base: defaultBranch, per_page: 100,
  });
  let pulls;
  if (number === null) {
    pulls = await listOpenPulls();
  } else {
    try {
      const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number });
      if (!pr || positiveInteger(pr.number) !== number
        || !['open', 'closed'].includes(pr.state)
        || !/^[0-9a-f]{40}$/i.test(string(pr.head?.sha)) || !string(pr.base?.ref)) {
        throw new Error('final-head-admission-pr-detail-malformed');
      }
      pulls = [pr];
    } catch (error) {
      // Manual dispatch has no SHA until planning. Recover it only from the
      // authoritative open-PR list; never publish from this read-only job.
      const openPulls = await listOpenPulls();
      if (!Array.isArray(openPulls)) throw error;
      pulls = openPulls.filter(pr => positiveInteger(pr?.number) === number);
      if (pulls.length !== 1) throw error;
    }
  }
  if (!Array.isArray(pulls) || pulls.length > SWEEP_MAX_PULLS) throw new Error('admission planner exceeded matrix limit');
  const targets = [];
  const blocked = [];
  for (const pr of pulls) {
    if (pr.state !== 'open' || pr.base?.ref !== defaultBranch) continue;
    const sha = pr.head?.sha;
    if (!/^[0-9a-f]{40}$/i.test(string(sha)) || !positiveInteger(pr.number)) throw new Error('invalid admission planner head');
    const target = { number: pr.number, sha };
    if (number !== null) { targets.push(target); continue; }
    try {
      const { outcome, result } = await admitPullRequest({
        github, owner, repo, defaultBranch, pr, planOnly: true,
      });
      if (result?.state === 'failure') blocked.push(pr.number);
      if (outcome === 'planned') targets.push(target);
    } catch (error) {
      // Let the locked writer retry and fail closed if the API still fails.
      core?.warning?.(`Admission evidence unavailable for #${pr.number}: ${error?.message ?? error}`);
      targets.push(target);
    }
  }
  core?.info?.(`Admission planner: ${targets.length} changed head(s); blocked PRs: ${blocked.join(', ') || '(none)'}`);
  return targets;
}
