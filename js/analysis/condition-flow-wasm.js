// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

// The automatic structural pass supplies sorted, non-overlapping ARM64
// function ranges. Transfer bounded windows, never the entire text section.
const MAX_BODY = 4096;
const MAX_BATCH = 4096;
const MAX_PAYLOAD = 1024 * 1024;
const MAX_KEYS = 262144;

// REG-CONDITION-FLOW (tests/wasm-rtti-xref-pipeline.test.mjs). On
// Mach-O the common BL target can be in __stubs immediately after __text.
// Only extend the address comparison bound, never the readable code view.
function callSpan(code, hi, sections) {
  if (Array.isArray(sections)) {
    for (const s of sections) {
      if (!s?.perms?.execute || !['__stubs', '__objc_stubs', '.plt', '.plt.sec'].includes(s.name)) continue;
      if (s.address !== hi || typeof s.fileSize !== 'bigint' || typeof s.size !== 'bigint') continue;
      if (s.fileSize > 0n && s.fileSize <= s.size && s.fileSize <= BigInt(0xffffffff - code.length))
        return code.length + Number(s.fileSize);
    }
  }
  return code.length;
}

function scan(rows, length, code, keys, span) {
  const n = rows.length;
  const header = 4 * (keys.length + n * 3);
  const packet = new Uint8Array(header + length);
  const words = new Uint32Array(packet.buffer);
  words.set(keys);
  let cursor = header;
  for (let i = 0; i < n; i++) {
    const { offset, size } = rows[i];
    words[keys.length + 3*i] = offset;
    words[keys.length + 3*i + 1] = size;
    packet.set(code.subarray(offset, offset + size), cursor);
    cursor += size;
  }
  const pass = keys.length ? 6 : 5;
  return requireAutoBatch('auto_tiny.flow', 'hex_auto_tiny', packet.length, (run, buffer, ptr) => {
    new Uint8Array(buffer, ptr, packet.length).set(packet);
    if (run(ptr, packet.length, n, keys.length, span, 0n, pass)) return null;
    return new Uint32Array(buffer, ptr + keys.length*4, 3*n).slice();
  });
}

// REG-CONDITION-FLOW (tests/wasm-rtti-xref-pipeline.test.mjs). Callees
// may precede or follow the caller in different batches. Finish collecting
// native return summaries before resolving any caller. No live scratch at yields.
export function* conditionFlowSteps(functions, code, base, arch, sections = null) {
  const result = new Map();
  if (!['arm64', 'arm64e', 'aarch64'].includes(String(arch).trim().toLowerCase()) ||
      !(code instanceof Uint8Array) || code.length > 0xffffffff || typeof base !== 'bigint' || (base & 3n)) return result;
  const keys = [], candidates = [];
  const hi = base + BigInt(code.length);
  const span = callSpan(code, hi, sections);
  let previous = null;
  for (let pass = 0; pass < 2; pass++) {
    const source = pass ? candidates : functions;
    let i = 0;
    while (i < source.length) {
      const rows = [];
      let length = 0;
      const stop = Math.min(i + MAX_BATCH, source.length);
      while (i < stop && length <= MAX_PAYLOAD - MAX_BODY) {
        const row = source[i++];
        if (pass) {
          rows.push(row);
          length += row.size;
          continue;
        }
        const { start, end } = row;
        // Ambiguous extents would give two different summaries for a BL.
        if (typeof start !== 'bigint' || typeof end !== 'bigint' ||
            (previous != null && start < previous) || end <= start) return result;
        previous = end;
        if (start < base || end > hi || ((start | end) & 3n)) continue;
        const size = Number(end - start);
        if (size > MAX_BODY) continue;
        rows.push({ start, offset: Number(start - base), size });
        length += size;
      }
      if (rows.length) {
        const output = scan(rows, length, code, pass ? keys : [], span);
        for (let j = 0; j < rows.length; j++) {
          const flags = output[3*j + 2];
          if (!pass) {
            if (flags & 1) keys.push(rows[j].offset);
            if (flags & 2) candidates.push(rows[j]);
            if (keys.length > MAX_KEYS || candidates.length > MAX_KEYS) return result;
          } else if (flags) {
            result.set(rows[j].start, { kind: 'condition-check', predicates: flags >>> 16, sites: flags & 65535 });
          }
        }
      }
      yield;
    }
    if (!keys.length || !candidates.length) break;
  }
  return result;
}
