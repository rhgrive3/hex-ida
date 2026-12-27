// @ts-check
// The installed demand adapter and the staged producer share one backend.
// Never wait on a whole-program promise here: a foreground region request
// must be able to use the same worker pool while the index is paused.
import { waitForAppDependency } from './producer-wait.js';

const gates = new WeakMap();

export async function interactiveQuery(app, options, operation) {
  const backend = app.backend;
  if (!backend || options?.priority === 'background') return operation();
  let gate = gates.get(backend);
  if (!gate || gate.epoch !== backend.gen) {
    gate?.resolve();
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    gate = { epoch:backend.gen, count:0, promise, resolve };
    gates.set(backend, gate);
  }
  // REG-INTERACTIVE-GRAPH (tests/interactive-graph.test.mjs): simultaneous
  // xrefs and decompile must resume indexing only after the last consumer.
  // Reserve synchronously, including when the operation throws or aborts.
  ++gate.count;
  try {
    if (gate.count === 1) backend.setIndexPriority?.(true);
    return await waitForAppDependency(operation(), options?.signal);
  } finally {
    if (--gate.count === 0) {
      gate.resolve();
      if (gates.get(backend) === gate) {
        gates.delete(backend);
        backend.setIndexPriority?.(false);
      }
    }
  }
}

export async function waitForInteractive(app, signal) {
  for (;;) {
    const gate = gates.get(app.backend);
    if (!gate || gate.epoch !== app.backend.gen) return;
    await waitForAppDependency(gate.promise, signal);
  }
}
