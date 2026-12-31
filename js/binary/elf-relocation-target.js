const EM_X86_64 = 62;
const EM_AARCH64 = 183;

// x86-64 psABI relocation storage widths in bytes. A zero width denotes a
// relocation with no storage field. Relocations whose field is `wordclass`
// are kept separate because x86-64 ILP32 uses 4-byte words while LP64 uses
// 8-byte words. Missing entries are intentionally not guessed.
const X86_64_RELOCATION_FIELD_BYTES = new Map([
  [0, 0n], // R_X86_64_NONE
  [1, 8n], // R_X86_64_64
  [2, 4n], // R_X86_64_PC32
  [3, 4n], // R_X86_64_GOT32
  [4, 4n], // R_X86_64_PLT32
  [5, 0n], // R_X86_64_COPY
  [9, 4n], // R_X86_64_GOTPCREL
  [10, 4n], // R_X86_64_32
  [11, 4n], // R_X86_64_32S
  [12, 2n], // R_X86_64_16
  [13, 2n], // R_X86_64_PC16
  [14, 1n], // R_X86_64_8
  [15, 1n], // R_X86_64_PC8
  [16, 8n], // R_X86_64_DTPMOD64
  [17, 8n], // R_X86_64_DTPOFF64
  [18, 8n], // R_X86_64_TPOFF64
  [19, 4n], // R_X86_64_TLSGD
  [20, 4n], // R_X86_64_TLSLD
  [21, 4n], // R_X86_64_DTPOFF32
  [22, 4n], // R_X86_64_GOTTPOFF
  [23, 4n], // R_X86_64_TPOFF32
  [24, 8n], // R_X86_64_PC64
  [25, 8n], // R_X86_64_GOTOFF64
  [26, 4n], // R_X86_64_GOTPC32
  [27, 8n], // R_X86_64_GOT64
  [28, 8n], // R_X86_64_GOTPCREL64
  [29, 8n], // R_X86_64_GOTPC64
  [30, 8n], // R_X86_64_GOTPLT64
  [31, 8n], // R_X86_64_PLTOFF64
  [32, 4n], // R_X86_64_SIZE32
  [33, 8n], // R_X86_64_SIZE64
  [34, 4n], // R_X86_64_GOTPC32_TLSDESC
  [35, 0n], // R_X86_64_TLSDESC_CALL
  [36, 16n], // R_X86_64_TLSDESC (pair of word64 fields)
  [38, 8n], // R_X86_64_RELATIVE64
  [41, 4n], // R_X86_64_GOTPCRELX
  [42, 4n], // R_X86_64_REX_GOTPCRELX
  [43, 4n], // R_X86_64_CODE_4_GOTPCRELX
  [44, 4n], // R_X86_64_CODE_4_GOTTPOFF
  [45, 4n], // R_X86_64_CODE_4_GOTPC32_TLSDESC
  [46, 4n], // R_X86_64_CODE_5_GOTPCRELX
  [47, 4n], // R_X86_64_CODE_5_GOTTPOFF
  [48, 4n], // R_X86_64_CODE_5_GOTPC32_TLSDESC
  [49, 4n], // R_X86_64_CODE_6_GOTPCRELX
  [50, 4n], // R_X86_64_CODE_6_GOTTPOFF
  [51, 4n], // R_X86_64_CODE_6_GOTPC32_TLSDESC
]);

// AArch64 AAELF64 relocation storage widths in bytes. Instruction relocations
// occupy one 32-bit A64 instruction. Null/relaxation-only relocations have no
// storage field. COPY is size-dependent, so it has no type-fixed width authority
// here; dynamic consumers prove it from symbol st_size. Unallocated/reserved codes
// are not present and therefore fail closed for this recognized machine.
const AARCH64_RELOCATION_FIELD_BYTES = new Map(/** @type {ReadonlyArray<[number, bigint]>} */ ([
  [0, 0n], [256, 0n], // R_AARCH64_NONE (both encodings are specified)
  [257, 8n], [258, 4n], [259, 2n], // ABS64/32/16
  [260, 8n], [261, 4n], [262, 2n], // PREL64/32/16
  ...Array.from({ length: 18 }, (_, i) => [263 + i, 4n]), // 263..280
  ...Array.from({ length: 12 }, (_, i) => [282 + i, 4n]), // 282..293; 281 reserved
  [299, 4n],
  ...Array.from({ length: 7 }, (_, i) => [300 + i, 4n]),
  [307, 8n], // GOTREL64
  [308, 4n], // GOTREL32
  ...Array.from({ length: 9 }, (_, i) => [309 + i, i === 8 ? 8n : 4n]), // 309..317; FUNCINIT64 is 8
  ...Array.from({ length: 48 }, (_, i) => [512 + i, 4n]), // TLS static instruction relocations 512..559
  ...Array.from({ length: 7 }, (_, i) => [560 + i, 4n]), // TLSDESC instruction relocations
  [567, 0n], [568, 0n], [569, 0n], // relaxation-only markers
  [570, 4n], [571, 4n], [572, 4n], [573, 4n],
  [580, 8n], // AUTH_ABS64
  ...Array.from({ length: 17 }, (_, i) => [581 + i, 4n]),
  [598, 0n], // AUTH_TLSDESC_CALL relaxation marker
  [1025, 8n], [1026, 8n], [1027, 8n], [1028, 8n], [1029, 8n], [1030, 8n],
  [1031, 16n], // TLSDESC is a consecutive pair of pointer-sized values
  [1032, 8n],
  [1041, 8n], [1042, 8n], [1043, 16n], [1044, 8n],
]));
const X86_64_WORDCLASS_RELOCATIONS = new Set([
  6, // R_X86_64_GLOB_DAT
  7, // R_X86_64_JUMP_SLOT
  8, // R_X86_64_RELATIVE
  37, // R_X86_64_IRELATIVE
]);

export function relocationFieldWidth(machine, type, bits) {
  if (machine === EM_X86_64) {
    if (X86_64_WORDCLASS_RELOCATIONS.has(type)) return BigInt(bits === 64 ? 8 : 4);
    return X86_64_RELOCATION_FIELD_BYTES.has(type)
      ? X86_64_RELOCATION_FIELD_BYTES.get(type)
      : null;
  }
  if (machine === EM_AARCH64) {
    // AAELF64 and the beta ELF32/P32 ABI use different relocation code spaces.
    // This table is intentionally ELF64-only; preserve the prior no-authority
    // behavior for P32 rather than misclassifying its valid codes as reserved.
    if (bits !== 64) return undefined;
    return AARCH64_RELOCATION_FIELD_BYTES.has(type)
      ? AARCH64_RELOCATION_FIELD_BYTES.get(type)
      : null;
  }
  return undefined;
}

// Pointer-sized dynamic relocations of every supported psABI. `relative` is
// B + A, `absolute` is S + A, `slot` is S (GLOB_DAT/JUMP_SLOT ignore A on the
// REL ABIs, where the in-place word is only the lazy-binding address).
const POINTER_RELOCATIONS = new Map([
  ['183:64', { relative:[1027], absolute:[257, 1025, 1026], slot:[] }],
  ['62:64', { relative:[8, 38], absolute:[1], slot:[6, 7] }],
  ['3:32', { relative:[8], absolute:[1], slot:[6, 7] }],
  ['40:32', { relative:[23], absolute:[2], slot:[21, 22] }],
  ['243:64', { relative:[3], absolute:[2], slot:[5] }],
  ['243:32', { relative:[3], absolute:[1], slot:[5] }],
].map(([key, kinds]) => [key, new Map([
  ...kinds.relative.map((type) => [type, 'relative']),
  ...kinds.absolute.map((type) => [type, 'absolute']),
  ...kinds.slot.map((type) => [type, 'slot']),
])]));

function relocationBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && value.trim() !== '') {
    try { return BigInt(value); } catch { return null; }
  }
  return null;
}

function relocationSymbolIndexes(symbols) {
  const byTableAndIndex = new Map();
  const dynamicByIndex = new Map();
  for (const symbol of symbols || []) {
    if (!symbol || symbol.index == null) continue;
    const index = Number(symbol.index);
    if (!Number.isSafeInteger(index) || index < 0) continue;
    if (symbol.tableIndex != null) byTableAndIndex.set(`${symbol.tableIndex}:${index}`, symbol);
    if (symbol.source === 'dynsym' || symbol.source === 'PT_DYNAMIC') dynamicByIndex.set(index, symbol);
  }
  return { byTableAndIndex, dynamicByIndex };
}

function symbolForRelocation(relocation, indexes) {
  const index = Number(relocation?.symbolIndex);
  if (!Number.isSafeInteger(index) || index < 0) return null;
  if (relocation?.symbolTableIndex != null) {
    return indexes.byTableAndIndex.get(`${relocation.symbolTableIndex}:${index}`) ?? null;
  }
  return indexes.dynamicByIndex.get(index) ?? null;
}

function mappedRelocationTarget(image, address) {
  if (address == null || address < 0n) return false;
  if (image?.segmentAt?.(address) != null) return true;
  const sec = image?.sectionAt?.(address) ?? null;
  if (!sec || sec.alloc === false) return false;
  if (image?.format === 'elf' && sec.flags != null && (BigInt(sec.flags) & 2n) === 0n && !(sec.perms?.read || sec.perms?.write || sec.perms?.execute)) return false;
  return true;
}

/**
 * Publish statically-resolved ELF relocation *reference targets* for generic
 * discovery. These are evidence only: this function never creates a function
 * seed and callers must not treat an entry as start authority.
 *
 * RELATIVE records expose B + A; in the BinaryImage address domain B is the
 * image load bias, so A is the canonical target VA. Symbol-bound records are
 * published only when their symbol is already defined in this image.
 * Runtime-resolved IFUNC/IRELATIVE, TLS and instruction relocations are not
 * guessed here. REL and RELR records without an explicit addend keep it in the
 * file word itself, so that word is already the canonical target and needs no
 * published correction.
 */
export function publishELFRelocationTargets(image) {
  if (!image) return [];
  if (!Array.isArray(image.relocationTargets)) image.relocationTargets = [];
  // Function discovery consumes these records on AArch64 only. Other machines
  // read the same facts as columns: 500k records cost 270 MB for one library.
  const kinds = POINTER_RELOCATIONS.get(`${Number(image.metadata?.machine)}:${image.bits}`);
  if (Number(image.metadata?.machine) !== EM_AARCH64 || !kinds) return image.relocationTargets;
  const relocations = Array.isArray(image.relocations) ? image.relocations : [];
  const indexes = relocationSymbolIndexes(image.symbols);
  const out = [];
  for (let index = 0; index < relocations.length; index += 1) {
    const relocation = relocations[index];
    const type = Number(relocation?.type);
    const resolved = pointerTarget(image, relocation, kinds, indexes);
    if (!resolved || resolved.inPlace) continue;
    const { target, sourceAddress, symbol, addend } = resolved;
    out.push({
      address: target,
      sourceAddress,
      id: `elf-relocation:${relocation.source ?? 'unknown'}:${index}:${sourceAddress.toString(16)}`,
      provenance: 'elf-relocation-target',
      relocationType: type,
      relocationSource: relocation.source ?? null,
      symbol: symbol?.name ?? relocation?.symbol ?? null,
      addend,
    });
  }
  out.sort((left, right) => left.sourceAddress < right.sourceAddress ? -1
    : left.sourceAddress > right.sourceAddress ? 1
      : left.address < right.address ? -1 : left.address > right.address ? 1 : left.relocationType - right.relocationType);
  image.relocationTargets = out;
  return out;
}

/** The address one record leaves in its word, or null when this image alone does not decide it. */
function pointerTarget(image, relocation, kinds, indexes) {
  const kind = relocation?.type == null ? undefined : kinds.get(Number(relocation.type));
  if (kind === undefined) return null;
  const symbolIndex = Number(relocation.symbolIndex ?? 0);
  const addend = relocationBigInt(relocation.addend);
  let target = null, symbol = null, inPlace = false;
  if (kind === 'relative' && symbolIndex === 0 && addend != null) {
    target = BigInt.asUintN(image.bits, addend);
  } else if (kind !== 'relative' && symbolIndex > 0) {
    symbol = symbolForRelocation(relocation, indexes);
    const symbolAddress = relocationBigInt(symbol?.address);
    if (symbol?.defined !== true || symbolAddress == null) return null;
    if (symbol.kind === 'indirect-function' || symbol.type === 10 || symbol.kind === 'tls' || symbol.type === 6) return null;
    if (symbol.sectionIndex === 0xfff2) return null;
    // A REL absolute word holds its addend in the file, so S alone is not the
    // target; readers of the slot add the word.
    inPlace = kind === 'absolute' && addend == null && image.bits === 32;
    target = BigInt.asUintN(image.bits, symbolAddress + (kind === 'slot' ? 0n : (addend ?? 0n)));
  } else return null;
  if (!mappedRelocationTarget(image, target)) return null;
  const sourceAddress = relocationBigInt(relocation.address);
  if (sourceAddress == null || sourceAddress < 0n) return null;
  return { target, sourceAddress, symbol, addend, inPlace };
}

/**
 * The pointer-sized words whose file bytes differ from what the loader leaves
 * in memory, as two parallel address-ordered columns that cross the worker
 * boundary cheaply.
 *
 * REG-ELF-RELOCATED-DATA (tests/loader-elf-relocated-data.test.mjs): every
 * vtable, typeinfo and function table of a RELA PIE or shared library is zero
 * in the file, so C++ class recovery found nothing in Android/Linux libraries.
 *
 * `inPlace[i]` marks a REL absolute word: the value is S plus the file word.
 * @returns {{addresses:BigUint64Array, values:BigUint64Array, inPlace:Uint8Array, bytes:number, littleEndian:boolean, imported:BigUint64Array}|null}
 */
export function relocatedPointerSlots(image) {
  if (image?.format !== 'elf') return null;
  const kinds = POINTER_RELOCATIONS.get(`${Number(image.metadata?.machine)}:${image.bits}`);
  const relocations = kinds ? image.relocations || [] : [];
  if (!relocations.length) return null;
  const indexes = relocationSymbolIndexes(image.symbols);
  let addresses = new BigUint64Array(relocations.length), values = new BigUint64Array(relocations.length);
  let inPlace = new Uint8Array(relocations.length), count = 0, sorted = true;
  for (const relocation of relocations) {
    const resolved = pointerTarget(image, relocation, kinds, indexes);
    if (!resolved) continue;
    if (count && addresses[count - 1] > resolved.sourceAddress) sorted = false;
    addresses[count] = resolved.sourceAddress; values[count] = resolved.target; inPlace[count] = +resolved.inPlace;
    count += 1;
  }
  if (!count) return null;
  if (!sorted) {
    const order = Uint32Array.from({ length:count }, (_, i) => i)
      .sort((a, b) => (addresses[a] < addresses[b] ? -1 : addresses[a] > addresses[b] ? 1 : a - b));
    addresses = BigUint64Array.from(order, (i) => addresses[i]);
    const unsortedValues = values, unsortedPlace = inPlace;
    values = BigUint64Array.from(order, (i) => unsortedValues[i]);
    inPlace = Uint8Array.from(order, (i) => unsortedPlace[i]);
  }
  // Records from section headers and PT_DYNAMIC describe the same word twice.
  // When two records disagree the later one is what the loader leaves.
  let kept = 0;
  for (let i = 0; i < count; i += 1) {
    if (kept && addresses[kept - 1] === addresses[i]) kept -= 1;
    addresses[kept] = addresses[i]; values[kept] = values[i]; inPlace[kept] = inPlace[i];
    kept += 1;
  }
  return {
    addresses:addresses.slice(0, kept), values:values.slice(0, kept), inPlace:inPlace.slice(0, kept),
    bytes:image.bits / 8, littleEndian:image.endian !== 'big',
    // Words bound to another library, such as __cxa_pure_virtual in a vtable.
    imported:BigUint64Array.from(boundPointerAddresses(image)).sort(),
  };
}

/** Data words bound to another library, also inside one of its objects (`sym + 16`, a C++ vptr). */
function boundPointerAddresses(image) {
  const out = [];
  const kinds = POINTER_RELOCATIONS.get(`${Number(image.metadata?.machine)}:${image.bits}`);
  if (!kinds) return out;
  const imported = new Set((image.imports || []).map((entry) => entry?.name));
  for (const relocation of image.relocations || []) {
    if (relocation?.type == null || !relocation.symbol || typeof relocation.address !== 'bigint') continue;
    if (kinds.get(Number(relocation.type)) === 'absolute' && imported.has(relocation.symbol)) out.push(relocation.address);
  }
  return out;
}

/** Data words the dynamic linker binds to a symbol of another library, by address. */
export function undefinedPointerSymbols(image) {
  const out = new Map();
  const kinds = POINTER_RELOCATIONS.get(`${Number(image?.metadata?.machine)}:${image?.bits}`);
  if (image?.format !== 'elf' || !kinds) return out;
  const imported = new Set((image.imports || []).map((entry) => entry?.name));
  for (const relocation of image.relocations || []) {
    if (relocation?.type == null || !relocation.symbol || typeof relocation.address !== 'bigint') continue;
    const kind = kinds.get(Number(relocation.type));
    if (kind === undefined || kind === 'relative' || !imported.has(relocation.symbol)) continue;
    // `sym + 16` (a C++ vptr) is an address inside the object, not its name.
    if (kind === 'absolute' && relocation.addend) continue;
    out.set(relocation.address, relocation.symbol);
  }
  return out;
}
