// @ts-check
import { getEngineMode, wasmDiscoveryRecords } from '../core/hex-engine-bridge.js';
import { executableELFRange, mappedELFFileSpanForVa } from './elf-mapping.js';
import { functionSeed } from './model.js';

// REG-ELF-A64-STARTUP (tests/binary/aarch64-plt-thunk-symbols.test.mjs).
// Marshal only loader-owned mappings and unambiguous metadata. The engine
// requests two addresses and returns the names in fixed order. Never fetch
// the full executable segment or expose a borrowed view across engine calls.
function unique(rows, matches) {
  let found = null;
  for (const row of rows) {
    if (!matches(row)) continue;
    if (found) return null;
    found = row;
  }
  return found;
}

// REG-ELF-A64-STARTUP (aarch64-plt-thunk-symbols.test.mjs, redirected RELA).
// A second, equally large SHT_RELA in .rodata named register_tm_clones as
// main. Only use section records if the loader decoded the very same bytes
// with the same strides and links as PT_DYNAMIC. Keep no tables after open.
const startupTables = new WeakSet();
const DT_PLTRELSZ = 2n, DT_STRTAB = 5n, DT_SYMTAB = 6n, DT_RELA = 7n;
const DT_RELASZ = 8n, DT_RELAENT = 9n, DT_STRSZ = 10n, DT_SYMENT = 11n;
const DT_PLTREL = 20n, DT_JMPREL = 23n;

export function recordAarch64StartupTables(r, image, tags) {
  if (image.symbols.some(s => s.source === 'symtab')) return;
  const tag = key => tags.get(key)?.length === 1 ? tags.get(key)[0] : null;
  if (tag(DT_PLTREL) !== DT_RELA || tag(DT_RELAENT) !== 24n || tag(DT_SYMENT) !== 24n) return;
  const shoff = Number(r.u64(40)), stride = r.u16(58);
  if (!Number.isSafeInteger(shoff) || !shoff || stride < 64) return;
  const sectionHeader = section => shoff + stride * section.index;
  const matches = (section, address, size) => {
    if (!section || section.source !== 'section-header' || !section.perms.read ||
        section.address !== address || section.fileSize !== size || !size ||
        sectionHeader(section) > r.length - 64) return false;
    const span = mappedELFFileSpanForVa(image, address, size);
    return span && BigInt(span.start) === section.fileOffset;
  };
  const sym = unique(image.sections, s => s.type === 11);
  if (!matches(sym, tag(DT_SYMTAB), sym?.size) || r.u64(sectionHeader(sym) + 56) !== 24n) return;
  const link = r.u32(sectionHeader(sym) + 40);
  const str = image.sections.find(s => s.index === link && s.type === 3);
  if (!matches(str, tag(DT_STRTAB), tag(DT_STRSZ))) return;

  let rela = false, plt = false;
  for (const s of image.sections) {
    if (!s.size || (s.type !== 4 && s.type !== 9)) continue;
    if (s.type !== 4) return;
    if (!rela && matches(s, tag(DT_RELA), tag(DT_RELASZ))) rela = true;
    else if (!plt && matches(s, tag(DT_JMPREL), tag(DT_PLTRELSZ))) plt = true;
    else return;
    if (r.u64(sectionHeader(s) + 56) !== 24n || r.u32(sectionHeader(s) + 40) !== sym.index) return;
  }
  if (rela && plt && image.relocations.every(r => r.source === 'RELA')) startupTables.add(image);
}

function importedStub(image, name) {
  const stub = unique(image.symbols, s => s.source === 'elf-plt-structure' && s.name === name);
  if (!stub) return null;
  const imp = unique(image.imports, i => i.name === name && i.symbolIndex === stub.symbolIndex);
  const slot = unique(image.relocations, r => r.address === stub.gotAddress);
  if (!imp || !slot || slot.symbol !== name || slot.symbolIndex !== imp.symbolIndex ||
      slot.symbolTableIndex !== imp.tableIndex || slot.type !== 1026 || slot.addend !== 0n) return null;
  return { address:stub.address, gotAddress:stub.gotAddress, imp };
}

function readCode(image, packet, offset, address, length) {
  if (!address || !executableELFRange(image, address, BigInt(length))) return;
  const span = mappedELFFileSpanForVa(image, address, length);
  if (!span?.segment?.perms?.execute) return;
  const end = address + BigInt(length);
  if (image.functions.some(f => (f.address > address && f.address < end) ||
      (f.address < address && f.end > address) ||
      (f.address === address && f.end != null && f.end !== end))) return;
  for (let pc = address; pc < end; pc += 4n) if (!image.isInstructionAllowed(pc)) return;
  packet.set(image.bytes.subarray(span.start, span.spanEnd), offset);
}

function insertByAddress(rows, record) {
  const pos = rows.findIndex(row => row.address == null || row.address > record.address);
  rows.splice(pos < 0 ? rows.length : pos, 0, record);
}

const startupNames = ['_start', 'main', '_init', 'call_weak_fn', '_fini'];
const source = 'elf-aarch64-startup';

export function attachAarch64Startup(image, options) {
  const meta = image.metadata;
  if (image.arch !== 'arm64' || image.bits !== 64 || image.endian !== 'little' ||
      ![2, 3].includes(meta.type) || !meta.aarch64PltResolver || !meta.elfMetadata?.complete ||
      meta.programDynamicPartial || !meta.programDynamic?.terminated ||
      !startupTables.has(image) || meta.programDynamic.relocations !== image.relocations.length ||
      !image.bytes || options.cacheBudgetExhausted || options.signal?.aborted ||
      getEngineMode(options) === 'js') return image;

  const libc = importedStub(image, '__libc_start_main');
  if (!libc) return image;
  const at = address => image.functions.find(f => f.address === address);
  const entry = image.entrypoint;
  const init = meta.dtInit?.source === 'PT_DYNAMIC' ? meta.dtInit.address : 0n;
  const fini = meta.dtFini?.source === 'PT_DYNAMIC' ? meta.dtFini.address : 0n;
  const packet = new Uint8Array(200);
  if (at(entry)?.exactFunctionStart) readCode(image, packet, 0, entry, 52);
  if (at(init)?.loaderEntryContracts.includes('DT_INIT')) readCode(image, packet, 52, init, 24);
  if (at(fini)?.loaderEntryContracts.includes('DT_FINI')) readCode(image, packet, 76, fini, 20);

  const run = (bytes, helper, count) => {
    const result = wasmDiscoveryRecords(bytes, 11, 0, 0, entry, init, fini, helper);
    if (result?.values.length === count) return result.values;
    if (options.autoWasm) throw Object.assign(new Error('AUTO_WASM_REQUIRED: elf-aarch64-startup'), { code:'AUTO_WASM_REQUIRED' });
    return null;
  };
  const requests = run(packet.subarray(0, 96), 0n, 2);
  if (!requests) return image;
  const [slot, helper] = requests;
  if (!slot && !helper) return image;
  readCode(image, packet, 96, helper, 20);

  const rel = unique(image.relocations, r => r.address === slot);
  const target = rel?.source === 'RELA' ? rel.addend : null;
  const fn = at(target);
  const gmon = importedStub(image, '__gmon_start__');
  const weak = gmon?.imp.weak && unique(image.relocations, r => r.symbol === gmon.imp.name &&
    r.symbolIndex === gmon.imp.symbolIndex && r.symbolTableIndex === gmon.imp.tableIndex &&
    r.address !== gmon.gotAddress);
  const weakRel = weak && unique(image.relocations, r => r.address === weak.address);
  const fields = new DataView(packet.buffer);
  [
    libc.address, importedStub(image, 'abort')?.address, gmon?.address,
    rel?.address, rel?.type, rel?.symbolIndex, target,
    fn?.exactFunctionStart && fn.kind === 'function' && image.isInstructionAllowed(target) ? target : 0n,
    weakRel?.addend === 0n ? weakRel.address : 0n, weakRel?.type,
  ].forEach((value, i) => fields.setBigUint64(120 + i * 8, BigInt(value ?? 0), true));

  const recovered = run(packet, helper, startupNames.length);
  if (!recovered || options.signal?.aborted) return image;
  for (const [i, address] of recovered.entries()) {
    if (!address) continue;
    const name = startupNames[i];
    const seed = at(address);
    // A nameless STT_SECTION at DT_INIT is not an existing name. Preserve
    // real names and decline a duplicate identity at a different address.
    if (seed?.name || image.symbols.some(s => s.defined && s.name && (s.name === name || s.address === address))) continue;
    if (seed) seed.name = name;
    else {
      // Only the proved BL target lacks a seed. Keep the validated FDE
      // evidence and loader contracts intact on all other entries.
      if (name !== 'call_weak_fn') continue;
      const added = functionSeed(address, { name, size:20n, source, confidence:0.98,
        exactFunctionStart:true, functionStartEvidence:'DT_INIT direct BL to guarded weak __gmon_start__ GOT load and PLT tail branch' });
      insertByAddress(image.functions, added);
    }
    insertByAddress(image.symbols, { name, address, kind:'function', defined:true, source, addressDomain:'virtual' });
  }
  return image;
}
