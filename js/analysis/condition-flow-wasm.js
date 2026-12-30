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

// REG-DEEP-CONDITION (wasm-rtti-xref-pipeline.test.mjs). Only supply
// address points with pointer-sized slots. Never reinterpret relative32
// tables as LDR Xn slots. Conflicts are resolved in the native lookup.
// REG-VTABLE-ROW-LIMIT (wasm-rtti-xref-pipeline.test.mjs), found in the review
// of PR #10230: 131073 rows returned the empty array that also means "no RTTI",
// and the result said that 0 of the indirect calls matched. null is undecided.
function* slotRows(classes, base, hi) {
  const rows = [];
  let count = 0;
  for (const cls of classes) {
    const tables = new Set();
    for (const t of cls.vtableVas ?? []) {
      if (t.slotStride === 8 && typeof t.va === 'bigint' && t.va > 0n &&
          t.va <= 0xffffffffffffffffn && !(t.va & 7n)) tables.add(t.va);
    }
    if (!tables.size) continue;
    for (const m of cls.methods ?? []) {
      if (++count % MAX_BATCH === 0) yield;
      if (!tables.has(m.vtableVa) || !Number.isInteger(m.slotIndex) || m.slotIndex < 0 || m.slotIndex > 4095) continue;
      if (rows.length >= 4 * 131072) return null;
      const off = typeof m.fnVa === 'bigint' && m.fnVa >= base && m.fnVa < hi ? Number(m.fnVa - base) : 0xffffffff;
      rows.push(Number(m.vtableVa & 0xffffffffn), Number(m.vtableVa >> 32n), m.slotIndex, off);
    }
  }
  return Uint32Array.from(rows);
}

function scan(rows, length, code, keys, span, base, slots) {
  const n = rows.length;
  const slotCount = slots.length / 4;
  const index = 1 + keys.length + slotCount * 6;
  const header = 4 * (index + n * 4);
  const packet = new Uint8Array(header + length);
  const words = new Uint32Array(packet.buffer);
  words[0] = slotCount;
  words.set(keys, 1);
  words.set(slots, 1 + keys.length);
  let cursor = header;
  for (let i = 0; i < n; i++) {
    const { offset, size } = rows[i];
    words[index + 4*i] = offset;
    words[index + 4*i + 1] = size;
    packet.set(code.subarray(offset, offset + size), cursor);
    cursor += size;
  }
  const pass = keys.length ? 8 : 7;
  return requireAutoBatch('auto_tiny.flow', 'hex_auto_tiny', packet.length, (run, buffer, ptr) => {
    new Uint8Array(buffer, ptr, packet.length).set(packet);
    if (run(ptr, packet.length, n, keys.length/3, span, base, pass)) return null;
    const status = new Uint32Array(buffer, ptr, 1)[0];
    return {
      revised: Boolean(status & 0x40000000),
      output: new Uint32Array(buffer, ptr + index*4, 4*n).slice(),
      probeLimit: Boolean(status >>> 31),
    };
  });
}

// REG-CONDITION-FLOW (tests/wasm-rtti-xref-pipeline.test.mjs). Callees
// may precede or follow the caller in different batches. Finish collecting
// native return summaries before resolving any caller. No live scratch at yields.
export function* conditionFlowSteps(functions, code, base, arch, sections = null, rtti = null) {
  const result = new Map();
  // REG-FLOW-LIMIT (tests/wasm-rtti-xref-pipeline.test.mjs): even a
  // scan with no winning caller must distinguish omitted evidence from a miss.
  const reasons = new Set(), warnings = new Map();
  const incomplete = (reason, start = null) => {
    // REG-FLOW-WARNING (wasm-rtti-xref-pipeline.test.mjs): a failed
    // 65th probe may leave no scored group. Keep its caller separately.
    if (start != null) {
      warnings.set(start, reason);
      Object.assign(result, { warnings });
    }
    if (!reasons.has(reason)) {
      reasons.add(reason);
      Object.assign(result, { partial: true, undecided: reason, reasons: [...reasons] });
    }
    return result;
  };
  if (!['arm64', 'arm64e', 'aarch64'].includes(String(arch).trim().toLowerCase()) ||
      !(code instanceof Uint8Array) || code.length > 0xffffffff || typeof base !== 'bigint' || (base & 3n)) return result;
  const keys = [], candidates = [];
  const hi = base + BigInt(code.length);
  const span = callSpan(code, hi, sections);
  let previous = null, needsSlots = false, slotLimit = false;
  let slots = new Uint32Array();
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
            (previous != null && start < previous) || end <= start) return incomplete('invalid-function-ranges');
        previous = end;
        if (start < base || end > hi || ((start | end) & 3n)) continue;
        const size = Number(end - start);
        // REG-FLOW-WARNING: a valid 28-byte check padded to 4100 bytes
        // exceeds native scratch. Report the omission without scoring it.
        if (size > MAX_BODY) { incomplete('body-size-limit', start); continue; }
        rows.push({ start, offset: Number(start - base), size });
        length += size;
      }
      if (rows.length) {
        const { output, probeLimit, revised } = scan(rows, length, code, pass ? keys : [], span, base, slots);
        // REG-FLOW-PROTOCOL (wasm-rtti-xref-pipeline.test.mjs): a pre-train
        // pass 7 returns success but header 0. Its tied detail can be empty.
        if (!pass && !revised) incomplete('legacy-condition-flow');
        if (probeLimit) incomplete('vtable-probe-limit');
        for (let j = 0; j < rows.length; j++) {
          const flags = output[4*j + 2], detail = output[4*j + 3];
          if (!pass) {
            if (flags & 64) incomplete('guarded-site-limit', rows[j].start);
            // Predicate summaries must cover all batches before a polarity
            // can be inferred. Never resolve against a truncated key set.
            if (flags & 5) {
              if (keys.length >= MAX_KEYS * 3) return incomplete('predicate-key-limit');
              keys.push(rows[j].offset, flags, detail);
            }
            if (flags & 32) {
              needsSlots = true;
              rows[j].virtual = true;
            }
            if (flags & 2) {
              if (candidates.length >= MAX_KEYS) incomplete('candidate-limit', rows[j].start);
              else candidates.push(rows[j]);
            }
          } else {
            // REG-FLOW-PROBE: bit 31 is a failed lookup, never 524288
            // extra calls. Preserve the warning even if no group survived.
            const undecided = detail >>> 31 ? 'vtable-probe-limit' : slotLimit && rows[j].virtual ? 'vtable-row-limit' : null;
            if (undecided) incomplete(undecided, rows[j].start);
            if (!flags) continue;
            const depth = (detail >>> 2) & 7, indirect = (detail >>> 12) & 2047;
            result.set(rows[j].start, {
              kind: 'condition-check', predicates: flags >>> 16, sites: flags & 65535,
              ...(!undecided && (detail & 3) ? { callWhen: (detail & 3) === 1 ? 'equal' : 'unequal' } : {}),
              ...(depth > 1 ? { depth } : {}),
              ...(!indirect ? {} : undecided ? { indirect, virtualSites: null, partial: true, undecided }
                : { indirect, virtualSites: (detail >>> 5) & 127 }),
            });
          }
        }
      }
      yield;
    }
    if (!keys.length || !candidates.length) break;
    if (!pass && needsSlots && Array.isArray(rtti?.classes)) {
      const rows = yield* slotRows(rtti.classes, base, hi);
      slotLimit = rows == null;
      slots = rows ?? slots;
    }
  }
  return result;
}
