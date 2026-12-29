import { TieredBvBackend } from './tiered-backend.js';
import { createWorkerHandler } from './worker-handler.js';
import { TIERED_WORKER_BACKEND_ID, TIERED_WORKER_BACKEND_VERSION } from './worker-protocol.js';

const backend = new TieredBvBackend({
  id: TIERED_WORKER_BACKEND_ID,
  version: TIERED_WORKER_BACKEND_VERSION,
});
self.onmessage = createWorkerHandler(backend);
