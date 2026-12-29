import { TieredBvBackend } from './tiered-backend.js';
import { createWorkerHandler } from './worker-handler.js';
import { WORKER_BACKEND_ID, WORKER_BACKEND_VERSION } from './worker-protocol.js';

const backend = new TieredBvBackend({
  maxBvWidth: 64,
  id: WORKER_BACKEND_ID,
  version: WORKER_BACKEND_VERSION,
});
self.onmessage = createWorkerHandler(backend);
