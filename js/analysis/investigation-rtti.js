// @ts-check
import { resolveStrippedCxxRtti } from './cxx/stripped-rtti-resolver.js';
import { buildWasmAnalysisInputs, MAX_SECTION_BYTES, MAX_TOTAL_IMAGE_BYTES } from './wasm-input-builder.js';
import { scanVtables } from './wasm-vtable-scanner.js';

const MAX_VTABLES = 32768;
const MAX_CLASSES = 16384;
const MAX_SLOTS_PER_VTABLE = 256;

// The goal button only needs class/virtual-slot evidence. Don't run the
// whole overview or read executable bytes to discover these data pointers.
/**
 * @param {any} app
 * @param {{signal?: AbortSignal, symbols?: object, autoWasm?: boolean}} [options]
 */
export async function collectInvestigationRtti(app, { signal, symbols, autoWasm = false } = {}) {
  signal?.throwIfAborted();
  const input = await buildWasmAnalysisInputs(app, { rttiOnly:true, signal, autoWasm });
  signal?.throwIfAborted();
  /**
   * @type {Array<NonNullable<typeof input.dataSections>[number] & {
   *   relocatedSlots?: ReturnType<typeof import('../binary/elf-relocation-target.js').relocatedPointerSlots>,
   *   cxxRuntimeSlots?: ReturnType<typeof import('../binary/cxx-runtime-slots.js').cxxRuntimeSlots>
   * }>}
   */
  const sections = input.dataSections ?? [
    { name:'data', bytes:app.dataBytes, va:app.dataVa, scanVtables:true },
    { name:'text-const', bytes:app.textConstBytes, va:app.textConstVa, scanVtables:true },
  ];
  const textLo = input.textLo;
  const textHi = input.textHi;
  const ptrSize = /^(?:arm|armv[5-8](?:l)?|arm64_32|x86|i[3-6]86)$/i.test(input.architecture ?? '') ? 4 : 8;
  let truncated = input.dataSectionsTruncated === true;
  const vtables = [];
  const scannedSections = [];
  let bytesLeft = MAX_TOTAL_IMAGE_BYTES;
  if (textLo != null && textHi != null && textHi > textLo) {
    for (const section of sections) {
      if (!(section?.bytes instanceof Uint8Array) || section.bytes.length < 12 || section.scanVtables === false) continue;
      const take = Math.min(section.bytes.length, MAX_SECTION_BYTES, bytesLeft);
      if (take < section.bytes.length) truncated = true;
      if (take < 12 || vtables.length >= MAX_VTABLES) { truncated = true; break; }
      // Keep the UI/cancel queue moving between bounded synchronous scans.
      await new Promise((resolve) => setTimeout(resolve, 0)); // clock-ok: yield to the UI and cancellation queue, not elapsed-time logic
      signal?.throwIfAborted();
      const bytes = section.bytes.subarray(0, take);
      const va = section.va == null ? null : BigInt(section.va);
      const result = scanVtables(bytes, {
        textLo, textHi, ptrSize, imageBase:input.imageBase, dataVa:va,
        maxOut:MAX_VTABLES - vtables.length, autoWasm,
        relocatedSlots:section.relocatedSlots, cxxRuntimeSlots:section.cxxRuntimeSlots,
      });
      truncated ||= result.truncated;
      scannedSections.push({ ...section, bytes, va });
      for (const table of result.vtables) {
        table.section = section.name || 'data';
        table.va = va == null ? null : va + BigInt(table.vtableOff);
        vtables.push(table);
      }
      bytesLeft -= take;
    }
  }
  signal?.throwIfAborted();
  const rtti = vtables.length ? /** @type {any} */ (resolveStrippedCxxRtti({
    vtables, image:/** @type {{rttiImage?: object|null}} */ (input).rttiImage ?? input.image, sections:scannedSections, symbols,
    imageBase:input.imageBase, pointerFormat:input.pointerFormat, textLo, textHi, ptrSize,
    maxClasses:MAX_CLASSES, maxSlotsPerVtable:MAX_SLOTS_PER_VTABLE, autoWasm,
  })) : null;
  signal?.throwIfAborted();
  return { rtti, unavailable:scannedSections.length === 0, truncated:truncated || rtti?.truncated === true };
}
