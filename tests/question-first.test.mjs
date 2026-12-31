/**
 * REG-QUESTION-FIRST: a question that a person waits for runs before the rest of
 * the automatic overview, and neither changes the result of the other.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { autoAnalyze } from '../js/auto.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { QuestionGate } from '../js/analysis/producer-wait.js';
import { compileGoal } from '../js/goalc.js';
import { nextTurn, paceSteps } from '../js/core/steps.js';

const turns = async n => { for (let i = 0; i < n; ++i) await nextTurn(); };
function held() {
  let release;
  const done = new Promise(resolve => { release = resolve; });
  return { done, release };
}

test('REG-QUESTION-FIRST: the gate opens after the last question, also when one fails or is cancelled', async () => {
  const gate = new QuestionGate(), a = held(), b = held();
  await gate.idle();
  const first = gate.run(() => a.done), second = gate.run(async () => { await b.done; throw new Error('failed'); });
  let open = false;
  const waiting = gate.idle().then(() => { open = true; });
  a.release();
  await first;
  await turns(3);
  assert.equal(open, false, 'one question still runs');
  const controller = new AbortController(), cancelled = gate.idle(controller.signal);
  controller.abort();
  await cancelled;                       // the caller sees its own signal
  b.release();
  await assert.rejects(second, /failed/);
  await waiting;
  assert.equal(open, true);
  await assert.rejects(gate.run(() => { throw new Error('at once'); }), /at once/);
  await gate.idle();
});

test('REG-QUESTION-FIRST: a paced pass stops between two steps and gives the same value', async () => {
  const gate = new QuestionGate(), question = held();
  let steps = 0;
  function* pass() { for (let i = 0; i < 20; ++i) { ++steps; yield; } return steps; }
  const asked = gate.run(() => question.done);
  const run = paceSteps(pass(), { budgetMs:0, turn:() => gate.idle() });
  await turns(10);
  assert.equal(steps, 1);
  question.release();
  await asked;
  assert.deepEqual(await run, { cancelled:false, value:20 });
});

const strings = Array.from({ length:40 }, (_, i) => ({ addr:0x1000n + BigInt(i) * 16n, text:`coin_total_${i}` }));
const plain = report => JSON.stringify(report, (key, value) => typeof value === 'bigint' ? String(value) : key === 'elapsedMs' ? 0 : value);

test('REG-QUESTION-FIRST: the overview makes no progress while a question runs', async () => {
  const expected = plain(await autoAnalyze({ strings }));
  const gate = new QuestionGate(), question = held();
  const phases = [];
  let asked = null;
  const run = autoAnalyze({ strings, turn:() => gate.idle(), onProgress:({ phase, done }) => {
    phases.push(phase + done);
    if (phase === 'goals' && done === 3) asked = gate.run(() => question.done);
  } });
  while (!asked) await nextTurn();
  await turns(60);
  const paused = phases.length;
  assert.equal(phases.at(-1), 'goals3', phases.join());
  question.release();
  await asked;
  assert.equal(plain(await run), expected);
  assert.ok(phases.length > paused);
});

test('REG-QUESTION-FIRST: the service holds the gate for a question, not for background work', async () => {
  const probe = priority => {
    const app = { backend:{ gen:1 }, store:{ get:key => key === 'architecture' ? 'x86_64' : null },
      analysisQueries:{}, ensureRecognition:async () => null };
    const service = new InvestigationService(app), question = held();
    service.prepareGoal = () => question.done.then(() => { throw new Error('answered'); });
    const asked = service.investigate(compileGoal('coin').goal, { priority });
    return { service, question, asked };
  };
  // The overview reads the gate through the same service, so ask it here too.
  for (const [priority, waits] of [[undefined, true], ['background', false]]) {
    const { service, question, asked } = probe(priority);
    let idle = false;
    void service.questionsIdle().then(() => { idle = true; });
    await turns(3);
    assert.equal(idle, !waits, String(priority));
    question.release();
    await assert.rejects(asked, /answered/);
    await turns(3);
    assert.equal(idle, true);
  }
});

test('REG-INDEX-PAINT: the overview waits for a visible search result without blocking other apps', async () => {
  const { prioritizeIndexPaint } = await import('../js/ui/explorer-index.js');
  const app = {}, service = new InvestigationService(app);
  const doc = new EventTarget();
  const frames = new Map();
  let serial = 0;
  doc.defaultView = {
    requestAnimationFrame(callback) { frames.set(++serial, callback); return serial; },
    cancelAnimationFrame(id) { frames.delete(id); },
  };
  const paint = () => {
    const batch = [...frames.values()];
    frames.clear();
    for (const callback of batch) callback();
  };
  const signal = new AbortController().signal;
  prioritizeIndexPaint(app, signal, doc);
  let idle = false;
  const waiting = service.questionsIdle().then(() => { idle = true; });
  await new InvestigationService({}).questionsIdle();
  await turns(2);
  assert.equal(idle, false);
  paint();
  await turns(2);
  assert.equal(idle, false, 'no expensive step inside the first paint');
  paint();
  await waiting;
  assert.equal(frames.size, 0);

  const controller = new AbortController();
  prioritizeIndexPaint(app, controller.signal, doc);
  prioritizeIndexPaint(app, signal, doc);
  controller.abort();
  assert.equal(frames.size, 1);
  const stopped = new AbortController();
  const cancelled = service.questionsIdle(stopped.signal);
  stopped.abort();
  await cancelled;
  assert.equal(frames.size, 1);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  await service.questionsIdle();
  prioritizeIndexPaint(app, signal, doc);
  assert.equal(frames.size, 0);
  doc.hidden = false;
  prioritizeIndexPaint(app, controller.signal, doc);
  assert.equal(frames.size, 0);
});

test('REG-INDEX-PAINT: a suspended animation frame cannot strand background analysis', async t => {
  const { prioritizeIndexPaint } = await import('../js/ui/explorer-index.js');
  const app = {}, service = new InvestigationService(app);
  t.mock.timers.enable({ apis:['setTimeout'] });
  const doc = new EventTarget();
  let cancelled = null;
  doc.defaultView = { requestAnimationFrame:() => 42, cancelAnimationFrame:id => { cancelled = id; } };
  prioritizeIndexPaint(app, new AbortController().signal, doc);
  t.mock.timers.tick(250);
  await service.questionsIdle();
  assert.equal(cancelled, 42);
});
