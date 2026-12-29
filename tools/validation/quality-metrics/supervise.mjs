import { fork } from 'node:child_process';
import { classifyQualityCrash } from '../../../js/platform/quality-metrics.js';

// REG-QUALITY-EXIT: commit a result only after a clean exit. Fatal signals,
// OOM aborts and missing replies all leave the original denominator intact.
export async function superviseCase(fixture, extraArgs = []) {
  const child = fork(new URL('./case.mjs', import.meta.url), [], {
    execArgv: ['--import', new URL('./worker-observer.mjs', import.meta.url).href, ...extraArgs],
    serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const started = performance.now();
  let reply, failure;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16384); });
  child.on('error', error => { failure = error; });
  child.once('message', message => { reply = message; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.send(fixture);
  const { code, signal } = await closed;
  if (failure || code !== 0 || signal || !reply) {
    const category = classifyQualityCrash(failure ?? { message: stderr });
    reply = { outcome: 'failed', durationMs: performance.now() - started,
      crashCategory: category === 'uncaught_error' ? 'worker_crash' : category,
      stages: [{ label: 'subprocess', completed: false }] };
  }
  const assertions = Object.entries(fixture.expected).map(([key, expected]) => {
    const [kind, id] = key.split(':');
    return { kind, id, expected, actual: reply.actual?.[key], certainty: reply.certainty?.[key] };
  });
  const { actual, certainty, ...run } = reply;
  return { ...run, id: fixture.id, supported: fixture.supported === true,
    expectRejection: Object.hasOwn(fixture.expected, 'input:rejection'), assertions };
}
