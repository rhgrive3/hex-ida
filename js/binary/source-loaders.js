import { detectBinary } from './detect.js';
import { parseELF } from './elf-loader.js';
import { prefetchELFRanges } from './elf-prefetch.js';
import { ByteView } from './reader.js';
import { asByteSource } from './source.js';
import { parseSourceRanges } from './source-reader.js';
import { scanSourceStrings } from '../bytesource/strings.js';
import { sliceArchName, selectDefaultFatSlice, validateFatSlice, validateFatContainer, probePastEndArm64SliceAsync, parseInnerMachOHeader } from './macho-fat.js';

const MAX_MANAGED_SOURCE_BYTES = 256 * 1024 * 1024;

// Format parsers other than ELF are imported when a file of that format is
// opened (after detectBinary), so opening an ELF does not fetch and parse the
// PE, Mach-O, dyld shared cache and managed (.NET/JVM/DEX/WASM) loaders. The
// parsers themselves are unchanged.
const loadMachO = () => import('./macho.js');
const loadPE = () => import('./pe.js');
const loadDyldSharedCache = () => import('./dyld-shared-cache.js');
const loadManaged = () => Promise.all([import('../managed/index.js'), import('../managed/adapter.js')]);

function detectManagedMagic(prefix) {
  if (!prefix || prefix.byteLength < 4) return null;
  if (prefix[0] === 0x00 && prefix[1] === 0x61 && prefix[2] === 0x73 && prefix[3] === 0x6d) {
    return 'wasm';
  }
  if (prefix[0] === 0x64 && prefix[1] === 0x65 && prefix[2] === 0x78 && prefix[3] === 0x0a) {
    return 'dex';
  }
  if (prefix.byteLength >= 8
    && prefix[0] === 0xca && prefix[1] === 0xfe && prefix[2] === 0xba && prefix[3] === 0xbe) {
    const major = (prefix[6] << 8) | prefix[7];
    if (major >= 45 && major <= 61) return 'jvm';
  }
  return null;
}

const FAT_KINDS = new Map([
  ['cafebabe', { bits: 32, littleEndian: false }],
  ['cafebabf', { bits: 64, littleEndian: false }],
  ['bebafeca', { bits: 32, littleEndian: true }],
  ['bfbafeca', { bits: 64, littleEndian: true }],
]);

// A valid ByteSource may cap every single read (maxReadLength). Fixed-size
// probes and variable-length container metadata (the FAT slice table, 20/32
// bytes per slice) must be materialized through bounded chunk reads instead of
// one readExactly that can exceed the declared per-read ceiling (#5896, #6129).
async function readBoundedRange(source, offset, length, signal) {
  const limit = Number(source.maxReadLength);
  if (!Number.isSafeInteger(limit) || limit <= 0 || length <= limit) {
    return source.readExactly(offset, length, { signal });
  }
  const chunks = [];
  let done = 0;
  while (done < length) {
    const take = Math.min(limit, length - done);
    chunks.push(await source.readExactly(offset + BigInt(done), take, { signal }));
    done += take;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}

export async function openBinarySource(input, opts = {}) {
  const sourceOptions = opts.source || {};
  const source = asByteSource(input, sourceOptions);
  // Format probes must respect the source's per-read ceiling (#5896): a valid
  // ByteSource may cap every read below the 16-byte probe, so assemble the
  // prefix through bounded chunk reads instead of one fixed readExactly.
  const prefixLength = Number(source.size < 16n ? source.size : 16n);
  const prefix = await readBoundedRange(source, 0n, prefixLength, opts.signal);
  const detected = detectBinary(prefix, { probeLength: BigInt(prefixLength), totalSize: source.size });
  const rangeOptions = withSignal(opts.ranges || {}, opts.signal);

  if (detected.format === 'ar') {
    throw new Error(detected.fat
      ? '静的ライブラリアーカイブ（macOS Universal FAT .a）は現在サポートされていません。オブジェクトファイルまたは実行ファイルを開いてください。'
      : '静的ライブラリアーカイブ（.a / ar）は現在サポートされていません。オブジェクトファイルまたは実行ファイルを開いてください。');
  }
  if (detected.format === 'dyld-shared-cache') {
    const { parseDyldSharedCacheSource } = await loadDyldSharedCache();
    const image = await parseDyldSharedCacheSource(source, opts);
    return withStrings(image, source, opts);
  }
  if (detected.format === 'elf') return parseELFSourceWithPrefix(source, opts, prefix, rangeOptions);
  // The source probe is intentionally small; parsePE performs bounded range reads for e_lfanew and PE\0\0.
  if (detected.format === 'pe' || (prefix.byteLength >= 2 && prefix[0] === 0x4d && prefix[1] === 0x5a)) {
    return parsePESourceWithPrefix(source, opts, prefix, rangeOptions);
  }
  if (detected.format === 'macho') return parseMachOSourceWithPrefix(source, opts, prefix, rangeOptions);
  const managedId = detectManagedMagic(prefix);
  if (managedId) {
    const maxBytes = Number.isSafeInteger(opts.maxManagedBytes) && opts.maxManagedBytes > 0
      ? opts.maxManagedBytes
      : MAX_MANAGED_SOURCE_BYTES;
    if (source.size > BigInt(maxBytes)) {
      throw new RangeError(`Managed binary size (${source.size} bytes) exceeds ${maxBytes}-byte limit.`);
    }
    const bytes = await readBoundedRange(source, 0n, Number(source.size), opts.signal);
    const [{ openManagedImage }, { adaptManagedImage }] = await loadManaged();
    const managed = await openManagedImage(bytes, opts);
    const image = adaptManagedImage(managed, { frontendId: managedId, bytes, source, fileSize: source.size });
    return withStrings(image, source, opts);
  }
  throw new Error('対応していない実行ファイル形式です（Mach-O / ELF / PE / WebAssembly / DEX を判定できませんでした）。対応形式のファイルを開いてください。');
}

export async function parseELFSource(input, opts = {}, _prefix = null, rangeOptions = opts.ranges || {}) {
  const source = asByteSource(input, opts.source || {});
  const prefix = await readPrefix(source, opts.signal);
  return parseELFSourceWithPrefix(source, opts, prefix, rangeOptions);
}

async function parseELFSourceWithPrefix(source, opts, prefix, rangeOptions) {
  const ranges = withSignal(rangeOptions, opts.signal);
  let initial = [{ offset: 0n, bytes: prefix }];
  if (rangeOptions.prefetch !== false && opts.prefetch !== false) {
    try {
      const prefetched = await prefetchELFRanges(source, prefix, ranges);
      if (prefetched.length > 0) initial = prefetched;
    } catch {
      // prefetch is best-effort optimization; fall back to normal miss/restart loop
    }
  }
  const rangesWithInitial = { ...ranges, initial };
  const image = await parseSourceRanges(source, parseELF, opts, rangesWithInitial);
  return withStrings(image, source, opts);
}

export async function parsePESource(input, opts = {}, _prefix = null, rangeOptions = opts.ranges || {}) {
  const source = asByteSource(input, opts.source || {});
  const prefix = await readPrefix(source, opts.signal);
  return parsePESourceWithPrefix(source, opts, prefix, rangeOptions);
}

async function parsePESourceWithPrefix(source, opts, prefix, rangeOptions) {
  const ranges = withSignal(rangeOptions, opts.signal);
  const { parsePE } = await loadPE();
  const image = await parseSourceRanges(source, parsePE, opts, withInitial(prefix, ranges));
  return withStrings(image, source, opts);
}

export async function parseMachOSource(input, opts = {}, _prefix = null, rangeOptions = opts.ranges || {}) {
  const source = asByteSource(input, opts.source || {});
  const prefix = await readPrefix(source, opts.signal);
  return parseMachOSourceWithPrefix(source, opts, prefix, rangeOptions);
}

async function parseMachOSourceWithPrefix(source, opts, prefix, rangeOptions) {
  const ranges = withSignal(rangeOptions, opts.signal);
  const { parseMachO } = await loadMachO();
  const magic = prefix;
  const fat = fatKind(magic);
  if (!fat) {
    const image = await parseSourceRanges(source, parseMachO, opts, withInitial(magic, ranges));
    return withStrings(image, source, opts);
  }

  if (source.size < 8n) throw new Error('Mach-O universal header is truncated');
  const head = magic.byteLength >= 8 ? magic.subarray(0, 8) : await readBoundedRange(source, 0n, 8, opts.signal);
  const hr = new ByteView(head, { littleEndian: fat.littleEndian });
  const count = hr.u32(4);
  if (count > 128) throw new Error(`unreasonable Mach-O slice count ${count}`);
  const entrySize = fat.bits === 64 ? 32 : 20;
  const tableSize = count * entrySize;
  const extraSize = (fat.bits === 32 && source.size >= 8n + BigInt(tableSize + 20)) ? 20 : 0;
  if (8n + BigInt(tableSize) > source.size) throw new Error('Mach-O universal slice table is truncated');
  const table = await readBoundedRange(source, 8n, tableSize + extraSize, opts.signal);
  const r = new ByteView(table, { littleEndian: fat.littleEndian, base: 8 });
  const all = [];
  for (let i = 0, p = 0; i < count; i++, p += entrySize) {
    const cpu = r.i32(p), subtype = r.i32(p + 4);
    const offset = fat.bits === 64 ? r.u64(p + 8) : BigInt(r.u32(p + 8));
    const size = fat.bits === 64 ? r.u64(p + 16) : BigInt(r.u32(p + 12));
    const align = r.u32(p + (fat.bits === 64 ? 24 : 16));
    all.push({ cpu, subtype, offset, size, align });
  }

  // #6317: probe past-end arm64 compatibility slice for FAT32
  if (fat.bits === 32 && extraSize === 20) {
    const compat = await probePastEndArm64SliceAsync(r, count, source.size, async (off, len) => {
      return readBoundedRange(source, off, len, opts.signal);
    }, all);
    if (compat) all.push(compat);
  }

  // #6316: validate each slice
  const tableEnd = 8n + BigInt(tableSize);
  const sliceOpts = { ...opts, tableEnd };
  for (const slice of all) {
    if (slice.offset < 0n || slice.size <= 0n || slice.offset + slice.size > source.size) {
      throw new Error('Mach-O universal binary slice is outside file bounds');
    }
    const headerBytes = await readBoundedRange(source, slice.offset, Math.min(32, Number(slice.size)), opts.signal);
    if (headerBytes.byteLength >= 8
      && headerBytes[0] === 0x21 && headerBytes[1] === 0x3c && headerBytes[2] === 0x61 && headerBytes[3] === 0x72
      && headerBytes[4] === 0x63 && headerBytes[5] === 0x68 && headerBytes[6] === 0x3e && headerBytes[7] === 0x0a) {
      throw new Error('静的ライブラリアーカイブ（macOS Universal FAT .a）は現在サポートされていません。オブジェクトファイルまたは実行ファイルを開いてください。');
    }
    const inner = parseInnerMachOHeader(headerBytes);
    validateFatSlice(slice, inner, source.size, sliceOpts);
  }

  // #6314: validate container (duplicate architectures and slice range overlap)
  validateFatContainer(all);

  const sliceIndex = opts.sliceIndex;
  const requestedIndex = sliceIndex == null ? null : ((typeof sliceIndex === 'number' || (typeof sliceIndex === 'string' && sliceIndex.trim() !== '')) ? Number(sliceIndex) : NaN);
  if (requestedIndex != null && (!Number.isSafeInteger(requestedIndex) || requestedIndex < 0 || requestedIndex >= all.length)) {
    throw new Error(`requested Mach-O slice index ${opts.sliceIndex} is not present in the universal binary`);
  }
  const indexed = requestedIndex == null ? null : all[requestedIndex];
  const requested = indexed || (opts.arch ? all.find((slice) => sliceArchName(slice) === opts.arch) : null);
  if (requestedIndex == null && opts.arch && !requested) throw new Error(`requested Mach-O architecture ${opts.arch} is not present in the universal binary`);
  const selected = requested || selectDefaultFatSlice(all);
  if (!selected) throw new Error('Mach-O universal binary has no readable slice');
  const sliceSource = source.subrange(selected.offset, selected.size);
  const slicePrefix = await readPrefix(sliceSource, opts.signal);
  const image = await parseSourceRanges(sliceSource, parseMachO, { ...opts, containerOffset: selected.offset }, withInitial(slicePrefix, ranges));
  image.metadata.fat = {
    slices: all.map((slice) => ({ arch: sliceArchName(slice), cpu: slice.cpu, subtype: slice.subtype, offset: slice.offset, size: slice.size })),
    selected: { arch: sliceArchName(selected), cpu: selected.cpu, subtype: selected.subtype, offset: selected.offset, size: selected.size },
  };
  return withStrings(image, sliceSource, opts);
}

async function withStrings(image, source, opts) {
  if (!opts.strings) return image;
  const scanOpts = typeof opts.strings === 'object' ? opts.strings : {};
  const result = await scanSourceStrings(image, source, { ...scanOpts, signal: scanOpts.signal ?? opts.signal });
  image.strings = result.results;
  image.metadata.sourceStrings = { cancelled: result.cancelled, capped: result.capped, count: result.results.length };
  return image;
}

function withSignal(options, signal) {
  if (!signal || options.signal) return options;
  return { ...options, signal };
}

function withInitial(prefix, options) {
  const ranges = { ...(options || {}) };
  delete ranges.initial;
  if (!prefix?.byteLength) return ranges;
  return { ...ranges, initial: [{ offset: 0n, bytes: prefix }] };
}

async function readPrefix(source, signal) {
  return readBoundedRange(source, 0n, Number(source.size < 16n ? source.size : 16n), signal);
}

function fatKind(bytes) {
  if (bytes.byteLength < 4) return null;
  let magic = '';
  for (let i = 0; i < 4; i++) magic += bytes[i].toString(16).padStart(2, '0');
  return FAT_KINDS.get(magic) || null;
}
