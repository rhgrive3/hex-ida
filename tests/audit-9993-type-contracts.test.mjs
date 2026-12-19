// #9993: keep the audit replays executable at their documented paths and
// exercise them in the registered pr-fast lane, not just on a manual replay.
import test from 'node:test';
import '../docs/audit/repro-pr-9993-b-safe-width.mjs';
import '../docs/audit/repro-pr-9993-b-sdk-shape.mjs';
import '../docs/audit/repro-pr-9993-b-til-compile.mjs';
import '../docs/audit/repro-pr-9993-b-til-storage.mjs';
import '../docs/audit/repro-pr-9993-b-tx-demangle.mjs';

test('#9993 Swift batch 4 parser and SDK type IR replay', async () => {
  // Unlike the other replays, this module uses top-level assertions.
  await import('../docs/audit/repro-pr-9993-b-swift4.mjs');
});

import '../docs/audit/repro-pr-9993-dirty-cone.mjs';
