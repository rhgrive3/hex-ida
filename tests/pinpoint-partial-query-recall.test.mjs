/*
 * PINPOINT partial/remembered-query recall.
 *
 * Real-binary measurement (see the PR body) showed the dominant recall failure
 * was candidate narrowing, not ranking:
 *
 *   `pinpointField` kept only `askedByName` candidates whenever any field's
 *   normalized name equalled the query, and dropped every candidate that only
 *   matched by word sequence. So a remembered query like "wait time" lost the
 *   true field `_totalWaitTime` the moment some unrelated field `_waitTime`
 *   existed in the same image.
 *
 * The fix keeps the exact-name lane first and appends the word-sequence/word
 * matches, bounded, so the literal match still leads while the partial truth
 * stays reachable. These tests pin the recovery, the precision boundary
 * (token boundaries / vendor suppression), the candidate bound, and that the
 * exact-name lane's prior is preserved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { FieldIndex } from '../js/fields.js';
import { pinpointField } from '../js/pinpoint.js';
import { goalFromPreset, parseGoal } from '../js/goals.js';

const INT4 = { kind: 'int', bytes: 4, signed: true, enc: 'i' };
const INT8 = { kind: 'int', bytes: 8, signed: true, enc: 'i' };

function classTable(defs) {
  return new FieldIndex({
    classes: defs.map((d, i) => ({
      name: d.name,
      addr: BigInt(i + 1),
      superName: d.superName || null,
      instanceSize: d.size || 0x80,
      ivars: d.ivars || [],
      properties: d.properties || [],
      methods: d.methods || [],
      classMethods: [],
    })),
  });
}

const keyOf = (cls, ivar) => (c) => c.className === cls && c.field && c.field.name === ivar;

test('PINPOINT recall: a partial query keeps its word-sequence truth even when an exact-name field exists', async () => {
  const fields = classTable([
    {
      name: 'APMAppMetadata',
      ivars: [
        { name: '_waitTime', offset: 0x8, size: 8, type: INT8 },
        { name: '_totalWaitTime', offset: 0x10, size: 4, type: INT4 },
      ],
    },
  ]);
  const res = await pinpointField({ goal: parseGoal('wait time'), fields, limit: 400 });

  const truth = res.candidates.findIndex(keyOf('APMAppMetadata', '_totalWaitTime'));
  assert.ok(truth >= 0, 'the word-sequence truth must be a candidate (recall recovery)');

  // The exact literal name still leads: the new recall lane must not displace it.
  assert.equal(res.top && res.top.field && res.top.field.name, '_waitTime');
  assert.equal(res.priorCandidates, 1, 'exact-name lane prior is preserved, not widened to the universe');
});

test('PINPOINT recall: exact literal query is still top-1 when several fields share the tail', async () => {
  const fields = classTable([
    {
      name: 'APMAppMetadata',
      ivars: [
        { name: '_waitTime', offset: 0x8, size: 8, type: INT8 },
        { name: '_totalWaitTime', offset: 0x10, size: 4, type: INT4 },
        { name: '_maxWaitTime', offset: 0x14, size: 4, type: INT4 },
      ],
    },
  ]);
  const res = await pinpointField({ goal: parseGoal('wait time'), fields, limit: 400 });
  assert.equal(res.top && res.top.field && res.top.field.name, '_waitTime');
  assert.equal(res.top.fusion.items.some((it) => it.code === 'field-name-exact-spelling' || it.code === 'field-name-exact-normalized' || it.code === 'field-name-asked'), true,
    'the exact literal must carry the exact-name evidence');

  const full = await pinpointField({ goal: parseGoal('total wait time'), fields, limit: 400 });
  assert.equal(full.top && full.top.field && full.top.field.name, '_totalWaitTime',
    'a full literal name must resolve to that exact field');
});

test('PINPOINT recall: token boundaries are respected (no substring false positives)', async () => {
  const cases = [
    { query: 'count', truth: '_count', decoy: '_account', cls: 'Bank' },
    { query: 'load', truth: '_load', decoy: '_preload', cls: 'Assets' },
    { query: 'action', truth: '_action', decoy: '_transaction', cls: 'Ledger' },
    { query: 'close', truth: '_close', decoy: '_disclosure', cls: 'Policy' },
    { query: 'rate', truth: '_rate', decoy: '_accurate', cls: 'Sampling' },
    { query: 'ad', truth: '_ad', decoy: '_header', cls: 'Row' },
  ];
  for (const c of cases) {
    const fields = classTable([
      {
        name: c.cls,
        ivars: [
          { name: c.truth, offset: 0x8, size: 4, type: INT4 },
          { name: c.decoy, offset: 0xc, size: 4, type: INT4 },
        ],
      },
    ]);
    const res = await pinpointField({ goal: parseGoal(c.query), fields, limit: 400 });
    assert.ok(res.candidates.some(keyOf(c.cls, c.truth)),
      `${c.query}: the token-boundary truth ${c.truth} must be a candidate`);
    assert.ok(!res.candidates.some(keyOf(c.cls, c.decoy)),
      `${c.query}: ${c.decoy} must not match ${c.truth} by substring`);
  }
});

test('PINPOINT recall: existing avoid semantics still separate health from healthCheck', async () => {
  const fields = classTable([
    {
      name: 'BattleManager',
      ivars: [
        { name: '_health', offset: 0x8, size: 4, type: INT4 },
        { name: '_healthCheck', offset: 0xc, size: 4, type: INT4 },
      ],
    },
  ]);
  const res = await pinpointField({ goal: goalFromPreset('hp'), fields, limit: 400 });
  assert.ok(res.candidates.some(keyOf('BattleManager', '_health')));
  assert.ok(!res.candidates.some(keyOf('BattleManager', '_healthCheck')),
    'hp must keep avoiding healthCheck');
});

test('PINPOINT recall: vendor suppression keeps an SDK field below the game field, but an exact SDK name still resolves', async () => {
  const fields = classTable([
    {
      name: 'Wallet',
      ivars: [{ name: '_coin', offset: 0x8, size: 4, type: INT4 }],
    },
    // Three LPM classes so the prefix is learned as a high-confidence vendor.
    { name: 'LPMReward', ivars: [{ name: '_coin', offset: 0x8, size: 4, type: INT4 }] },
    { name: 'LPMAd', ivars: [] },
    { name: 'LPMWaterfall', ivars: [] },
  ]);
  const res = await pinpointField({ goal: goalFromPreset('money'), fields, limit: 400 });
  const game = res.candidates.findIndex(keyOf('Wallet', '_coin'));
  const sdk = res.candidates.findIndex(keyOf('LPMReward', '_coin'));
  assert.ok(game >= 0, 'the game field must be a candidate');
  assert.ok(sdk >= 0, 'the SDK field stays a candidate but must carry suppression');
  assert.ok(game < sdk, 'the SDK field must not outrank the game field for a game-value goal');

  // Asking for the SDK field by its exact literal name is still honoured.
  const exact = await pinpointField({ goal: parseGoal('coin'), fields, limit: 400 });
  const sdkExact = exact.candidates.findIndex(keyOf('LPMReward', '_coin'));
  assert.ok(sdkExact >= 0, 'exact literal query keeps the SDK field reachable');
});

test('PINPOINT recall: the lexical rescue lane is bounded', async () => {
  const ivars = [{ name: '_waitTime', offset: 0x8, size: 4, type: INT4 }];
  for (let i = 0; i < 200; i++) {
    ivars.push({ name: `_alpha${i}WaitTime`, offset: 0x10 + i * 4, size: 4, type: INT4 });
  }
  const fields = classTable([{ name: 'Bulk', ivars }]);
  const res = await pinpointField({ goal: parseGoal('wait time'), fields, limit: 400 });
  assert.ok(res.candidates.length <= 1 + 64,
    `rescue lane must stay bounded, got ${res.candidates.length}`);
  assert.ok(res.candidates.length > 1, 'the rescue lane must still contribute candidates');
});

test('PINPOINT recall: the recall lane adds no evidence codes and preserves verdict/confidence stability', async () => {
  const soloFields = classTable([
    {
      name: 'APMAppMetadata',
      ivars: [{ name: '_waitTime', offset: 0x8, size: 8, type: INT8 }],
    },
  ]);
  const combinedFields = classTable([
    {
      name: 'APMAppMetadata',
      ivars: [
        { name: '_waitTime', offset: 0x8, size: 8, type: INT8 },
        { name: '_totalWaitTime', offset: 0x10, size: 4, type: INT4 },
      ],
    },
  ]);
  const soloRes = await pinpointField({ goal: parseGoal('wait time'), fields: soloFields, limit: 400 });
  const combinedRes = await pinpointField({ goal: parseGoal('wait time'), fields: combinedFields, limit: 400 });

  const exact = combinedRes.candidates.find(keyOf('APMAppMetadata', '_waitTime'));
  const rescued = combinedRes.candidates.find(keyOf('APMAppMetadata', '_totalWaitTime'));
  const codes = (c) => c.evidence.map((e) => e.code).sort();
  assert.deepEqual(codes(exact), ['field-name-exact-normalized', 'sibling-fields', 'storage-consistent']);
  assert.deepEqual(codes(rescued), ['field-name-contains', 'sibling-fields', 'storage-consistent']);

  // Same candidate/evidence input under the preserved prior keeps exact candidate as top.
  assert.equal(combinedRes.priorCandidates, 1);
  assert.equal(combinedRes.top.field.name, '_waitTime');

  // Verdict and confidence stability: adding the recall lane never produces a false-strong
  // verdict (neither likely nor confirmed) without independent evidence groups.
  assert.equal(soloRes.verdict, combinedRes.verdict, 'verdict must remain stable when recall lane is appended');
  assert.equal(combinedRes.verdict, 'ambiguous');
  assert.equal(combinedRes.top.fusion.independentGroups, soloRes.top.fusion.independentGroups);
});


/*
 * Cross-binary accuracy `pinpoint-partial` (BattleCats 92.5%, TsumTsum 95%)
 * regressions, reproduced on the real BattleCats binary:
 * - the login goal's parser-token avoid rule had no word boundary, so
 *   `last token` (l-AST TOKEN in `_lastTokenResponse`) was hidden;
 * - the plural/singular stem match (2026-11-26) scored exactly like the typed
 *   words, so `_genericParams` tied with `_auctionResponseGenericParam`.
 */
test('partial query: typed words beat a plural variant and are not hidden inside a longer word', async () => {
  const { parseGoal, matchField } = await import('../js/goals.js');
  const score = (q, name) => matchField(parseGoal(q), name)?.score ?? 0;
  assert.ok(score('token response', '_lastTokenResponse') > score('token response', '_refreshToken'));
  assert.equal(matchField(parseGoal('token response'), '_lastTokenResponse')?.sequence, true);
  assert.ok(score('generic param', '_auctionResponseGenericParam') > score('generic param', '_genericParams'));
  assert.ok(score('video event', '_hasHandledVideoEvent') > score('video event', '_rewardedVideoEvents'));
  // Reordered words found only through a plural variant stay below the typed
  // sequence (TsumTsum: `session tasks` must pick `assetUrlSessionTasks`).
  assert.ok(score('session tasks', 'assetUrlSessionTasks') > score('session tasks', 'downloadTaskSession'));
  assert.notEqual(matchField(parseGoal('session tasks'), 'downloadTaskSession')?.literal, true);
  // A stem-only match still finds the field when nothing exact exists.
  assert.ok(score('generic param', '_genericParams') > 0);
  // The parser-token avoid rule still applies at a real word/camel start.
  const login = parseGoal('login');
  assert.equal(matchField(login, 'parserToken'), null);
  assert.equal(matchField(login, 'parseJsonToken'), null);
  assert.ok(matchField(login, '_lastToken'));
});

test('narrowFieldCandidates: unverified third-party SDK spelling match must not demote clean app-owned normalized match into recallLane', async () => {
  const { narrowFieldCandidates } = await import('../js/pinpoint/candidates.js');
  const { rankAndDecideFieldCandidates } = await import('../js/pinpoint/rank-core.js');
  const { evidence } = await import('../js/evidence.js');

  const sdkSpelling = {
    key: 'FIRAnalytics._coin',
    cls: 'FIRAnalytics',
    askedByName: true,
    askedBySpelling: true,
    askedByIvarSpelling: true,
    askedBySequence: false,
    askedByWords: false,
    askedByPlural: false,
    recallLane: false,
    verified: false,
    evidence: [
      evidence('field-name-exact-spelling', 1),
      evidence('third-party-class', 1, { vendor: 'Firebase' }),
    ],
  };
  const appNormalized = {
    key: 'PlayerWallet.m_coin',
    cls: 'PlayerWallet',
    askedByName: true,
    askedBySpelling: false,
    askedByIvarSpelling: false,
    askedBySequence: false,
    askedByWords: false,
    askedByPlural: false,
    recallLane: false,
    verified: true,
    evidence: [
      evidence('field-name-exact-normalized', 1),
      evidence('access-verified', 1),
    ],
  };

  const narrowed = narrowFieldCandidates([sdkSpelling, appNormalized], 500);
  const appAfter = narrowed.candidates.find((c) => c.key === 'PlayerWallet.m_coin');
  assert.equal(appAfter?.recallLane, false, 'clean app normalized match must stay out of recallLane');

  const ranked = rankAndDecideFieldCandidates(narrowed.candidates, 500, {});
  assert.equal(ranked.candidates[0]?.key, 'PlayerWallet.m_coin', 'verified app candidate must win rank 1 over unverified SDK spelling match');
  assert.ok(ranked.margin > 0, `expected positive margin, got ${ranked.margin}`);
});

test('narrowFieldCandidates: stronger tier with heavier negative evidence (type-conflict + third-party) must not demote lighter library-prefix weaker tier', async () => {
  const { narrowFieldCandidates } = await import('../js/pinpoint/candidates.js');
  const { rankAndDecideFieldCandidates } = await import('../js/pinpoint/rank-core.js');
  const { evidence } = await import('../js/evidence.js');

  const terrible = {
    key: 'Terrible#0#_retryCount',
    cls: 'Terrible',
    askedByName: true,
    askedBySpelling: true,
    askedByIvarSpelling: true,
    askedBySequence: false,
    askedByWords: false,
    askedByPlural: false,
    askedByPluralSequence: false,
    recallLane: false,
    verified: false,
    evidence: [
      evidence('field-name-exact-spelling', 1),
      evidence('type-conflict', 1),
      evidence('third-party-class', 1),
    ],
  };
  const lib = {
    key: 'Lib#0#_RetryCount',
    cls: 'Lib',
    askedByName: true,
    askedBySpelling: false,
    askedByIvarSpelling: false,
    askedBySequence: false,
    askedByWords: false,
    askedByPlural: false,
    askedByPluralSequence: false,
    recallLane: false,
    verified: true,
    evidence: [
      evidence('field-name-exact-normalized', 1),
      evidence('library-prefix-class', 1),
      evidence('getter-verified', 1),
      evidence('setter-verified', 1),
    ],
  };

  const narrowed = narrowFieldCandidates([terrible, lib], 500);
  const libAfter = narrowed.candidates.find((c) => c.key === 'Lib#0#_RetryCount');
  assert.equal(libAfter?.recallLane, false, 'lighter-penalty weaker tier must not be demoted by heavier-penalty stronger tier');

  const ranked = rankAndDecideFieldCandidates(narrowed.candidates, 500, {});
  assert.equal(ranked.candidates[0]?.key, 'Lib#0#_RetryCount');
  assert.ok(ranked.margin > 0, `expected positive margin, got ${ranked.margin}`);
});

test('rankAndDecideFieldCandidates: margin uses highest logOdds rival even when placed in recallLane (no false confirmed)', async () => {
  const { rankAndDecideFieldCandidates } = await import('../js/pinpoint/rank-core.js');
  const { evidence } = await import('../js/evidence.js');

  const top = {
    key: 'App._top',
    cls: 'App',
    askedByName: false,
    askedBySequence: false,
    askedByWords: true,
    recallLane: false,
    verified: true,
    evidence: [
      evidence('field-name-words', 1),
      evidence('storage-consistent', 1),
      evidence('selector-match', 0.67),
      evidence('accessor-name', 1),
      evidence('getter-verified', 1),
      evidence('setter-verified', 1),
    ],
  };
  const weakPrimary = {
    key: 'Sdk._weakPrimary',
    cls: 'Sdk',
    askedByName: false,
    askedBySequence: true,
    askedByWords: false,
    recallLane: false,
    verified: true,
    evidence: [
      evidence('field-name-contains', 1),
      evidence('third-party-class', 1),
      evidence('storage-consistent', 1),
      evidence('getter-verified', 1),
    ],
  };
  const strongRecall = {
    key: 'Sdk._strongRecall',
    cls: 'Sdk',
    askedByName: false,
    askedBySequence: false,
    askedByWords: true,
    recallLane: true,
    verified: true,
    evidence: [
      evidence('field-name-words', 1),
      evidence('storage-consistent', 1),
      evidence('selector-match', 1),
      evidence('accessor-name', 1),
      evidence('getter-verified', 1),
      evidence('setter-verified', 1),
    ],
  };

  const ranked = rankAndDecideFieldCandidates([top, weakPrimary, strongRecall], 500, {});
  assert.equal(ranked.candidates[0]?.key, 'App._top');
  assert.notEqual(ranked.verdict, 'confirmed', 'strong rival in recallLane must prevent false confirmed');
});
