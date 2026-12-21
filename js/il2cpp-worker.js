import { parseMetadataAutoAsync, MAX_IL2CPP_METADATA_BYTES } from './il2cpp.js';

function declaredSize(file) {
  const size = file?.size ?? file?.byteLength;
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

self.onmessage = async (event) => {
  const message = event.data || {};
  if (message.id == null) return;
  if (message.t !== 'parse') {
    self.postMessage({
      id: message.id,
      ok: false,
      error: { name: 'Error', code: 'UNKNOWN_COMMAND', message: `Unknown il2cpp-worker command: ${String(message.t)}` },
    });
    return;
  }
  try {
    const file = message.file;
    if (!file || typeof file.arrayBuffer !== 'function') throw new Error('IL2CPP metadata file is unavailable.');
    // Pre-admission resource boundary (#8782): the parser's 64 MiB input budget
    // only ran *after* this worker materialized the whole user-selected file, so
    // a File that already declared an oversize length could exhaust the worker
    // heap before any bounded resource-limit error could be returned. Reject
    // provably oversize declared sizes without invoking arrayBuffer() at all;
    // the error keeps the parser's IL2CPP_METADATA_BUDGET class so callers see
    // the same bounded resource-limit code they would have from assertMetadataPreflight.
    let maxBytes = MAX_IL2CPP_METADATA_BYTES;
    if (message.maxInputBytes !== undefined && message.maxInputBytes !== null) {
      if (!Number.isSafeInteger(message.maxInputBytes) || message.maxInputBytes < 0 || message.maxInputBytes > MAX_IL2CPP_METADATA_BYTES) {
        const error = /** @type {Error & { code: string }} */ (new Error(`Invalid maxInputBytes budget: ${String(message.maxInputBytes)}`));
        error.code = 'IL2CPP_METADATA_BUDGET';
        throw error;
      }
      maxBytes = message.maxInputBytes;
    }
    const size = declaredSize(file);
    if (size != null && size > maxBytes) {
      const error = /** @type {Error & { code: string }} */ (new Error(`global-metadata.dat is too large (${size} bytes).`));
      error.code = 'IL2CPP_METADATA_BUDGET';
      throw error;
    }
    const buffer = await file.arrayBuffer();
    if (buffer && buffer.byteLength > maxBytes) {
      const error = /** @type {Error & { code: string }} */ (new Error(`global-metadata.dat is too large (${buffer.byteLength} bytes).`));
      error.code = 'IL2CPP_METADATA_BUDGET';
      throw error;
    }
    const result = await parseMetadataAutoAsync(buffer, { yield:true, budget:{ maxInputBytes:maxBytes } });
    self.postMessage({ id:message.id, ok:true, result });
  } catch (error) {
    self.postMessage({
      id:message.id,
      ok:false,
      error:{ name:error?.name || 'Error', code:error?.code || null, message:error?.message || String(error) },
    });
  }
};
