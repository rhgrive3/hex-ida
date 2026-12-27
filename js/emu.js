/*
 * #8755 coexistence guard.
 *
 * Keep the reviewed emulator implementation byte-for-byte in emu-base.js and
 * compose configured heap authority into an already-loaded range-gated
 * synthetic page before the legacy ensure() early-return can fire. This is
 * additive authority only: existing backing is preserved, ungated real/stack/
 * file pages are untouched, and unrelated bytes stay outside the declared
 * synthetic ranges.
 */
import { Emulator } from './emu-base.js';
import { awaitCancellableProducer } from './cache/artifact-orchestration.js';

const PAGE_BYTES = 4096n;
const originalEnsure = Emulator.prototype.ensure;

Emulator.prototype.ensure = async function ensureWithHeapRangeComposition(addr, faultAddress = addr) {
  const address = BigInt(addr);
  const page = (address / PAGE_BYTES) * PAGE_BYTES;
  const key = page.toString();

  if ((this.mem.has(key) || this.loaded.has(key)) && this.syntheticRangeGated.has(key)) {
    this._syncHeapBase();
    const heapEnd = this.heapBase + this.heapSize;
    if (page < heapEnd && page + PAGE_BYTES > this.heapBase) {
      const lo = this.heapBase > page ? Number(this.heapBase - page) : 0;
      const hi = heapEnd - page >= PAGE_BYTES ? Number(PAGE_BYTES) : Number(heapEnd - page);
      let ranges = this.syntheticRanges.get(key);
      if (!ranges) {
        ranges = [];
        this.syntheticRanges.set(key, ranges);
      }
      if (!ranges.some((range) => range.lo === lo && range.hi === hi)) ranges.push({ lo, hi });
    }
  }

  return originalEnsure.call(this, addr, faultAddress);
};

export * from './emu-base.js';

// REG-EMU-IMAGE-PAGE (runtime-app-io-alignment-4592.test.mjs): a 4 KiB
// read at 0x102924000 ends at __objc_classrefs + 0x648, before the LDR
// from __objc_superrefs at +0x708. Use the worker's file-backed sections,
// keeping holes inaccessible, and grant no instruction-fetch authority.
export function emulatorImage(app, isCurrent = () => true, overlay = null) {
  const regions = app?.store?.get?.('regions') || [];
  // REG-EMU-MIXED / REG-EMU-CFSTRING: a __TEXT literal may share a page
  // with data or be the target of a CFString's rebased bytes pointer.
  const data = regions.filter(r => /^__(?:TEXT|(?:DATA|AUTH)(?:_CONST|_DIRTY)?)$/.test(r.segment)
    && !r.zerofill && !r.truncated && r.read !== false && r.mapped !== false && !r.unmapped
    && typeof r.vmAddr === 'bigint' && r.vmAddr >= 0n && typeof r.size === 'bigint' && r.size > 0n);
  if (!data.length) return null;
  const backend = app.backend;
  const file = backend?.file ?? app.store.get('file');
  const slice = app.store.get('sliceIndex') ?? 0;
  const info = app.store.get('fileInfo')?.slices?.[slice]?.info;
  const chained = info?.commands?.some(c => c.cmd === 0x80000034);
  const current = () => isCurrent() && backend === app.backend && file === (backend?.file ?? app.store.get('file'))
    && slice === (app.store.get('sliceIndex') ?? 0);
  let slots;
  async function readSections(page, size, sections, signal) {
    const bytes = new Uint8Array(size);
    const mask = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    for (const r of sections) {
      if (!current() || signal?.aborted) return null;
      /** @type {bigint} */
      const start = r.vmAddr > page ? r.vmAddr : page;
      const lo = Number(start - page);
      const n = Math.min(size - lo, Number(r.vmAddr + r.size - start));
      // REG-EMU-CANCEL: the aggregate page promise hides readAt().cancel().
      const reply = await awaitCancellableProducer(backend.readAt(start, n, false, { signal }), signal);
      if (!current() || signal?.aborted) return null;
      if (!reply?.found || !(reply.bytes instanceof Uint8Array) || reply.bytes.length !== n) continue;
      if (reply.fileOffset != null && r.fileOffset != null && reply.fileOffset !== r.fileOffset + (start - r.vmAddr)) continue;
      if (mask.subarray(lo, lo + n).some(Boolean)) return null;
      bytes.set(reply.bytes, lo);
      mask.fill(1, lo, lo + n);
      if (!chained || r.exec) continue;
      // REG-EMU-FIXUP (patch-emulate-ux.test.mjs): a bind or an incomplete
      // chain is unknown, even when the encoded word is zero. Use the
      // existing bounded file reader's membership proof for each pointer.
      const stride = r.section === '__cfstring' ? 16 :
        /^__(?:auth_got|got|la_symbol_ptr|nl_symbol_ptr|objc_(?:classrefs|superrefs|selrefs|protorefs|classlist|nlclslist|catlist|nlcatlist|protolist))$/.test(r.section) ? 8 : 0;
      // REG-EMU-REBASE (runtime-app-io-alignment-4592.test.mjs):
      // __objc_data + 32 holds a rebase to 0x100004300 among scalar words.
      // In mixed records probe possible 4-byte chain positions. Only the
      // file reader can prove membership. Preserve unrelated scalar bytes.
      const step = stride || 4;
      slots ??= import('./chained.js').then(({ openMachOSlots }) => openMachOSlots(file, slice));
      const reader = await slots;
      // #10208 (patch-emulate-ux): when chain metadata exceeds the
      // reader's limits even mixed __objc_data can contain encoded binds.
      if (!reader?.hasChainMetadata) {
        mask.fill(2, lo, lo + n);
        continue;
      }
      reader.beginBatch();
      // #10208: a 16 KiB dyld page may contain a pointer at +0xffc.
      // Probe every section slot overlapping this slice, including a
      // preceding partial slot, and project only its intersecting bytes.
      const delta = start - r.vmAddr;
      const first = delta > 7n ? delta - 7n : 0n;
      const aligned = (first + BigInt(step - 1)) / BigInt(step) * BigInt(step);
      for (let off = lo + Number(aligned - delta); off < lo + n; off += step) {
        if (signal?.aborted) return null;
        const addr = page + BigInt(off);
        const pointer = addr + 8n <= r.vmAddr + r.size ? await reader.readSlot(addr, { rebaseOnly:true }) : null;
        if (!pointer && !stride) continue;
        const begin = Math.max(lo, off);
        const end = Math.min(off + 8, lo + n);
        // #10208 (malformed sibling chain): probes every four bytes
        // overlap. An unverified probe cannot obscure a proven rebase.
        // A proven bind (2) still wins over either temporary state.
        if (pointer?.kind === 'unverified') {
          for (let i = begin; i < end; i++) if (mask[i] === 1) mask[i] = 3;
          continue;
        }
        if (pointer?.kind !== 'rebase') {
          mask.fill(2, begin, end);
          continue;
        }
        for (let i = begin; i < end; i++) if (mask[i] !== 2) mask[i] = 4;
        if (end - begin === 8) view.setBigUint64(off, pointer.target, true);
        else {
          const partial = new DataView(new ArrayBuffer(8));
          partial.setBigUint64(0, pointer.target, true);
          bytes.set(new Uint8Array(partial.buffer, begin - off, end - begin), begin);
        }
      }
      for (let i = lo; i < lo + n; i++) {
        if (mask[i] === 3) mask[i] = 2;
        else if (mask[i] === 4) mask[i] = 1;
      }
    }
    if (!current() || signal?.aborted) return null;
    return { bytes: overlay ? overlay(page, bytes, mask) : bytes, mask };
  }
  return {
    // A section beyond the sandbox's per-region limit must not prevent
    // unrelated functions (such as _add) from launching.
    mappings: data.filter(r => !r.exec && r.size <= 64n * 1024n * 1024n)
      .map(r => ({ start: r.vmAddr, size: Number(r.size), permissions: 'r', name: r.name })),
    readPage(page, size, signal) {
      const end = page + BigInt(size);
      const sections = data.filter(r => r.vmAddr < end && r.vmAddr + r.size > page);
      return sections.some(r => !r.exec) ? readSections(page, size, sections, signal) : undefined;
    },
  };
}
