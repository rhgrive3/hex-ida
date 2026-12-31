/*
 * Minimal Mach-O reader — header, load commands, segments/sections.
 * Deliberately NOT a full Mach-O implementation: it extracts exactly what the
 * viewer needs to name regions and find code. Loaded via importScripts() from
 * the worker, so it defines a global instead of using ESM exports.
 *
 * All file offsets / VM addresses are BigInt.
 */
(function (root) {
  'use strict';

  const MH_MAGIC_64    = 0xfeedfacf;
  const MH_CIGAM_64    = 0xcffaedfe;
  const MH_MAGIC_32    = 0xfeedface;
  const MH_CIGAM_32    = 0xcefaedfe;
  const FAT_MAGIC      = 0xcafebabe;
  const FAT_MAGIC_64   = 0xcafebabf;

  const CPU_ARCH_ABI64    = 0x01000000;
  const CPU_ARCH_ABI64_32 = 0x02000000;
  const CPU_TYPE_ARM      = 12;
  const CPU_TYPE_X86      = 7;
  const CPU_TYPE_ARM64    = CPU_TYPE_ARM | CPU_ARCH_ABI64;      // 0x0100000C
  const CPU_TYPE_ARM64_32 = CPU_TYPE_ARM | CPU_ARCH_ABI64_32;   // 0x0200000C
  const CPU_TYPE_X86_64   = CPU_TYPE_X86 | CPU_ARCH_ABI64;      // 0x01000007
  const CPU_TYPE_PPC      = 18;

  /*
   * LC_REQ_DYLD 付きのコマンド番号は 0x80000000 を立てる。
   * `|` は符号つき 32 ビットを返す（0x28|0x80000000 → 負の数）ので、
   * ファイルから getUint32 で読んだ値と一致しなくなる。必ず >>> 0 で戻すこと。
   */
  const LC_REQ_DYLD = 0x80000000;
  const req = (n) => (n | LC_REQ_DYLD) >>> 0;
  const LC = {
    SEGMENT: 0x1, SYMTAB: 0x2, THREAD: 0x4, UNIXTHREAD: 0x5, DYSYMTAB: 0xb, LOAD_DYLIB: 0xc, ID_DYLIB: 0xd,
    LOAD_DYLINKER: 0xe, SEGMENT_64: 0x19, UUID: 0x1b, CODE_SIGNATURE: 0x1d,
    SUB_FRAMEWORK: 0x12, TWOLEVEL_HINTS: 0x16, LOAD_WEAK_DYLIB: req(0x18),
    ENCRYPTION_INFO: 0x21, DYLD_INFO: 0x22, DYLD_INFO_ONLY: req(0x22),
    VERSION_MIN_MACOSX: 0x24,
    VERSION_MIN_IPHONEOS: 0x25, FUNCTION_STARTS: 0x26, DATA_IN_CODE: 0x29,
    SOURCE_VERSION: 0x2a, ENCRYPTION_INFO_64: 0x2c,
    REEXPORT_DYLIB: req(0x1f),
    MAIN: req(0x28), BUILD_VERSION: 0x32, DYLD_CHAINED_FIXUPS: req(0x34),
    DYLD_EXPORTS_TRIE: req(0x33), RPATH: req(0x1c),
  };
  const LC_NAMES = {};
  for (const k in LC) LC_NAMES[LC[k]] = 'LC_' + k;

  const FILETYPES = {
    1: 'MH_OBJECT', 2: 'MH_EXECUTE', 3: 'MH_FVMLIB', 4: 'MH_CORE', 5: 'MH_PRELOAD',
    6: 'MH_DYLIB', 7: 'MH_DYLINKER', 8: 'MH_BUNDLE', 9: 'MH_DYLIB_STUB',
    10: 'MH_DSYM', 11: 'MH_KEXT_BUNDLE', 12: 'MH_FILESET',
  };

  const PLATFORMS = {
    1: 'macOS', 2: 'iOS', 3: 'tvOS', 4: 'watchOS', 5: 'bridgeOS',
    6: 'Mac Catalyst', 7: 'iOS Simulator', 8: 'tvOS Simulator',
    9: 'watchOS Simulator', 10: 'DriverKit', 11: 'visionOS', 12: 'visionOS Simulator',
  };

  const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;
  const S_ATTR_SOME_INSTRUCTIONS = 0x00000400;
  // section type lives in the low byte of sect.flags (S_REGULAR is 0x0)
  const S_ZEROFILL = 0x1, S_GB_ZEROFILL = 0xc, S_THREAD_LOCAL_ZEROFILL = 0x12;
  const S_CSTRING_LITERALS = 0x2;
  const S_NON_LAZY_SYMBOL_POINTERS = 0x6;
  const S_LAZY_SYMBOL_POINTERS = 0x7;
  const S_SYMBOL_STUBS = 0x8;

  // nlist n_type bits
  const N_STAB = 0xe0, N_TYPE = 0x0e, N_SECT = 0x0e, N_UNDF = 0x00;
  const N_EXT = 0x01;   // 外へ公開されている名前（エクスポート）の印
  const INDIRECT_SYMBOL_LOCAL = 0x80000000, INDIRECT_SYMBOL_ABS = 0x40000000;

  /*
   * Aggregate output ceilings for the legacy __unwind_info / indirect-symbol
   * expansion helpers. These helpers build their full result *inside*
   * js/macho.js, before worker-legacy.js / worker-fixes.js can apply their own
   * SYMBOL_MAX / candidate-cap / Set-dedup bounds. A small, structurally-valid
   * input (first-level index aliases of one page, a wide LSDA interval, or many
   * pointer/stub sections reusing one indirect table) therefore multiplied into
   * millions of BigInts/objects and OOM-killed the analysis worker
   * (#8789, #8816, #8800). Charging this budget before each allocation keeps the
   * peak heap bounded; on exhaustion the returned array carries an explicit
   * `truncated` marker so a reduced result is never silently blessed as complete
   * (same authority discipline as parseFunctionStarts' `complete`/`rejected`).
   */
  const UNWIND_STARTS_MAX = 200_000;   // #8789 decoded compact-unwind function starts
  const UNWIND_LSDA_MAX   = 200_000;   // #8816 deduplicated LSDA (functionStart, lsda) pairs
  const STUB_SYMBOLS_MAX  = 200_000;   // #8800 indirect stub/GOT symbol mappings
  const OBJC_METHOD_STARTS_MAX = 200_000;  // #8811 validated ObjC method entries / unique starts
  const MAX_SECTION_RELOCS = 200_000;

  // Attach the truncation signal as a NON-enumerable property so the returned
  // value stays a plain array for deep-equality callers/tests (#5371 asserts
  // deepEqual(result, [...])) while `result.truncated` remains readable.
  function attachTruncatedFlag(out) {
    Object.defineProperty(out, 'truncated', { value: false, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(out, 'truncationReason', { value: null, writable: true, enumerable: false, configurable: true });
    return out;
  }

  function markTruncated(out, reason) {
    out.truncated = true;
    if (!out.truncationReason) out.truncationReason = reason || 'budget';
    return out;
  }

  function boundedExpansionBudget(value, fallback, maximum) {
    if (value == null) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return 0;
    return Math.min(value, maximum);
  }

  // Keep per-scan accounting separate. LSDA needs the exact count to
  // publish only the completed prefix of a cancelled batch (#8816).
  function unwindBudget(out, workLimit, options) {
    const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
    let work = 0;
    const chargeWork = () => {
      if (work >= workLimit) { markTruncated(out, 'work-limit'); return false; }
      work++;
      if (shouldCancel && ((work & 63) === 1) && shouldCancel()) { markTruncated(out, 'cancelled'); return false; }
      return true;
    };
    return { chargeWork, workUsed: () => work };
  }

  // #8745/#8776: bound decoded-name materialization, not only input bytes.
  const STRING_DECODE_CHUNK = 8192;
  const SYMBOL_NAMES_MAX_BYTES = 48 * 1024 * 1024;
  const SYMBOL_NAME_ROW_OVERHEAD = 64;

  function decodeLatin1(u8, start, end) {
    if (end - start <= STRING_DECODE_CHUNK) {
      return String.fromCharCode.apply(null, u8.subarray(start, end));
    }
    const parts = [];
    for (let i = start; i < end; i += STRING_DECODE_CHUNK) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + STRING_DECODE_CHUNK, end))));
    }
    return parts.join('');
  }

  function createStringDecodingBudget(maxBytes) {
    return { retained: 0, limit: maxBytes, capped: false, reason: null };
  }

  function budgetedDecodeLatin1(u8, start, end, budget) {
    const retained = end - start + SYMBOL_NAME_ROW_OVERHEAD;
    if (budget.retained + retained > budget.limit) {
      budget.capped = true;
      if (!budget.reason) budget.reason = 'decoded-name-budget';
      return null;
    }
    budget.retained += retained;
    return decodeLatin1(u8, start, end);
  }

  const LC_NAME_MAX = 256 * 1024;
  const LC_STRINGS_MAX = 1024 * 1024;

  function lcName(u8, off, end, budget) {
    let p = off;
    while (p < end && u8[p] !== 0) p++;
    if (p >= end) return null;
    if (p - off > LC_NAME_MAX) {
      budget.capped = true;
      if (!budget.reason) budget.reason = 'lc-name-budget';
      return null;
    }
    return budgetedDecodeLatin1(u8, off, p, budget);
  }

  function cpuName(type, sub) {
    const s = sub & 0x00ffffff;
    switch (type) {
      case CPU_TYPE_ARM64:    return { cpu: 'ARM64', sub: s === 2 ? 'arm64e' : s === 1 ? 'arm64v8' : 'all', arm64: true };
      case CPU_TYPE_ARM64_32: return { cpu: 'ARM64_32', sub: s === 1 ? 'arm64_32 v8' : 'all', arm64: true, ilp32: true };
      case CPU_TYPE_ARM:      return { cpu: 'ARM (32-bit)', sub: 'v' + s, arm64: false };
      case CPU_TYPE_X86_64:   return { cpu: 'x86_64', sub: s === 8 ? 'h' : 'all', arm64: false };
      case CPU_TYPE_X86:      return { cpu: 'i386', sub: 'all', arm64: false };
      case CPU_TYPE_PPC:      return { cpu: 'PowerPC', sub: 'all', arm64: false };
      default:                return { cpu: '0x' + (type >>> 0).toString(16), sub: String(s), arm64: false };
    }
  }

  /* Canonical architecture identity for duplicate fat slices (#8840). */
  function canonicalFatArchKey(cputype, cpusubtype) {
    const cpu = cputype >>> 0;
    const sub = cpusubtype >>> 0;
    const id = cpu === CPU_TYPE_ARM64 ? (sub === 2 ? 0x80000002 : sub) : (sub & 0x00ffffff);
    return cpu + ':' + id;
  }

  function cstr(u8, off, max) {
    let end = off;
    const lim = Math.min(off + max, u8.length);
    while (end < lim && u8[end] !== 0) end++;
    let s = '';
    for (let i = off; i < end; i++) s += String.fromCharCode(u8[i]);
    return s;
  }

  // Mach-O string-table entries are NUL-terminated and are bounded only by the
  // string table itself: the format has no 1024-byte symbol-name cap. Read to
  // the first NUL inside the table and fail closed when the entry is not
  // terminated, instead of laundering a fixed-length prefix as a complete name
  // (#3806).
  const MAX_U64 = 0xffffffffffffffffn;
  const MAX_UNTERMINATED_SCAN = 64 * 1024;

  function cstrNul(u8, off, budget) {
    if (off < 0 || off >= u8.length) return null;
    let end = off;
    const scanCap = budget ? Math.min(u8.length, off + Math.max(1, budget.limit - budget.retained)) : Math.min(u8.length, off + MAX_UNTERMINATED_SCAN);
    while (end < scanCap && u8[end] !== 0) end++;
    if (end >= u8.length || u8[end] !== 0) {
      if (budget) {
        const scanned = end - off + SYMBOL_NAME_ROW_OVERHEAD;
        if (budget.retained + scanned > budget.limit) {
          budget.capped = true;
          if (!budget.reason) budget.reason = 'decoded-name-budget';
        }
        budget.retained += scanned;
      }
      return null;
    }
    return budget ? budgetedDecodeLatin1(u8, off, end, budget) : decodeLatin1(u8, off, end);
  }

  function ver32(v) {
    return ((v >>> 16) & 0xffff) + '.' + ((v >>> 8) & 0xff) + '.' + (v & 0xff);
  }

  /** Detect container type from the first bytes. */
  function detect(buf) {
    if (buf.byteLength < 4) return { kind: 'unknown' };
    const dv = new DataView(buf);
    const be = dv.getUint32(0, false);
    if (be === FAT_MAGIC || be === FAT_MAGIC_64) return { kind: 'fat', is64: be === FAT_MAGIC_64 };
    const le = dv.getUint32(0, true);
    if (le === MH_MAGIC_64) return { kind: 'macho', is64: true, bigEndian: false };
    if (le === MH_MAGIC_32) return { kind: 'macho', is64: false, bigEndian: false };
    if (le === MH_CIGAM_64) return { kind: 'macho', is64: true, bigEndian: true };
    if (le === MH_CIGAM_32) return { kind: 'macho', is64: false, bigEndian: true };
    return { kind: 'unknown' };
  }

  /**
   * Parse a fat header. `buf` must cover at least 8 + 32*nfat bytes.
   * Returns [{offset, size, cputype, cpusubtype, name}] or null when the
   * CAFEBABE turns out to be something else (e.g. a Java class file).
   */
  function parseFatDetailed(buf, fileSize) {
    if (!buf || buf.byteLength < 8) return { arches: null, truncated: false, warnings: [] };
    const dv = new DataView(buf);
    const magic = dv.getUint32(0, false);
    if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return { arches: null, truncated: false, warnings: [] };
    const is64 = magic === FAT_MAGIC_64;
    const n = dv.getUint32(4, false);
    if (n === 0 || n > 32) return { arches: null, truncated: false, warnings: [] };
    const entry = is64 ? 32 : 20;
    if (8 + n * entry > buf.byteLength) {
      return {
        arches: null,
        truncated: true,
        warnings: ['Mach-O universal (fat) header table is truncated.'],
      };
    }
    const headerEnd = BigInt(8 + n * entry);
    const staged = [];
    const warnings = [];
    let truncated = false;
    for (let i = 0; i < n; i++) {
      const o = 8 + i * entry;
      const cputype = dv.getInt32(o, false);
      const cpusubtype = dv.getInt32(o + 4, false);
      const offset = is64 ? dv.getBigUint64(o + 8, false) : BigInt(dv.getUint32(o + 8, false));
      const size = is64 ? dv.getBigUint64(o + 16, false) : BigInt(dv.getUint32(o + 12, false));
      if (offset < headerEnd || size <= 0n) return { arches: null, truncated: false, warnings: [] };
      if (offset + size > fileSize) {
        truncated = true;
        const cn = cpuName(cputype, cpusubtype);
        const label = cn.cpu + (cn.sub && cn.sub !== 'all' ? ' (' + cn.sub + ')' : '');
        warnings.push('Mach-O universal (fat) slice ' + label + ' exceeds file size (file is truncated).');
        continue;
      }
      staged.push({ cputype, cpusubtype, offset, size });
    }
    if (truncated) {
      return { arches: null, truncated: true, warnings };
    }
    const seen = new Set();
    for (const e of staged) {
      const key = canonicalFatArchKey(e.cputype, e.cpusubtype);
      if (seen.has(key)) return { arches: null, truncated: false, warnings: [] };
      seen.add(key);
    }
    for (let i = 0; i < staged.length; i++) {
      const a = staged[i];
      for (let j = i + 1; j < staged.length; j++) {
        const b = staged[j];
        if (a.offset < b.offset + b.size && b.offset < a.offset + a.size) {
          return { arches: null, truncated: false, warnings: [] };
        }
      }
    }
    const arches = staged.map((e) => {
      const cn = cpuName(e.cputype, e.cpusubtype);
      return { offset:e.offset, size:e.size, cputype:e.cputype, cpusubtype:e.cpusubtype,
        name:cn.cpu + (cn.sub && cn.sub !== 'all' ? ' (' + cn.sub + ')' : '') };
    });
    return { arches, truncated: false, warnings: [] };
  }

  function parseFat(buf, fileSize) {
    const res = parseFatDetailed(buf, fileSize);
    return res.arches;
  }

  /**
   * Parse one Mach-O slice.
   * @param {ArrayBuffer} buf   header + load commands (starting at the slice)
   * @param {BigInt} sliceOff   offset of the slice inside the file
   * @param {BigInt} sliceSize  size of the slice
   */
  function commandMinSize(cmd) {
    switch (cmd) {
      case LC.SEGMENT: return 56;
      case LC.SEGMENT_64: return 72;
      case LC.SYMTAB: return 24;
      case LC.DYSYMTAB: return 80;
      case LC.UUID: return 24;
      case LC.MAIN: return 24;
      case LC.BUILD_VERSION: return 24;
      case LC.VERSION_MIN_IPHONEOS:
      case LC.VERSION_MIN_MACOSX: return 16;
      case LC.FUNCTION_STARTS:
      case LC.CODE_SIGNATURE:
      case LC.DYLD_CHAINED_FIXUPS:
      case LC.DYLD_EXPORTS_TRIE:
      case LC.DATA_IN_CODE: return 16;
      case LC.ENCRYPTION_INFO: return 20;
      case LC.ENCRYPTION_INFO_64: return 24;
      case LC.LOAD_DYLIB:
      case LC.LOAD_WEAK_DYLIB:
      case LC.REEXPORT_DYLIB:
      case LC.ID_DYLIB: return 24;
      case LC.RPATH: return 12;
      case LC.THREAD:
      case LC.UNIXTHREAD: return 16;
      default: return 8;
    }
  }

  function architectureOf(cn) {
    if (cn.ilp32) return 'arm64_32';
    if (cn.arm64 && cn.sub === 'arm64e') return 'arm64e';
    if (cn.arm64) return 'arm64';
    if (cn.cpu === 'ARM (32-bit)') return 'arm';
    return String(cn.cpu || 'unknown').toLowerCase();
  }

  function isArm32Architecture(arch) {
    return arch === 'arm' || arch === 'armv7' || arch === 'armv7s' || arch === 'armv7k';
  }

  function instructionAlignment(arch) {
    return arch === 'arm64' || arch === 'arm64e' || arch === 'arm64_32' ? 4n : isArm32Architecture(arch) ? 2n : 1n;
  }

  function inRange(value, start, size) {
    return size > 0n && value >= start && value - start < size;
  }

  function parseThreadEntrypoint(dv, off, commandEnd, cputype) {
    let p = off + 8;
    while (p + 8 <= commandEnd) {
      const flavor = dv.getUint32(p, true);
      const count = dv.getUint32(p + 4, true);
      const state = p + 8;
      const bytes = count * 4;
      if (!Number.isSafeInteger(bytes) || state + bytes > commandEnd) return null;
      if (cputype === CPU_TYPE_ARM64 || cputype === CPU_TYPE_ARM64_32) {
        if (flavor === 6 && count >= 68 && state + 264 <= commandEnd) return dv.getBigUint64(state + 256, true);
      } else if (cputype === CPU_TYPE_ARM) {
        if (flavor === 1 && count >= 17 && state + 64 <= commandEnd) return BigInt(dv.getUint32(state + 60, true));
      } else if (cputype === CPU_TYPE_X86_64) {
        if (flavor === 4 && count >= 42 && state + 136 <= commandEnd) return dv.getBigUint64(state + 128, true);
      }
      p = state + bytes;
    }
    return null;
  }

  /**
   * Slice-relative load-command ranges name bytes inside the *selected* embedded
   * Mach-O image, not inside the outer container. Prove a declared
   * `(offset, length)` fits within the slice with overflow-safe subtraction, so
   * a wrapped `offset + length` cannot smuggle a range past the bound and read
   * another slice's bytes as this slice's metadata authority (#8835).
   */
  function selectedSliceContainsRange(offset, length, sliceSize) {
    let size;
    try { size = BigInt(sliceSize); } catch { return false; }
    const start = BigInt(offset);
    const len = BigInt(length);
    if (start < 0n || len < 0n || size < 0n) return false;
    if (start > size) return false;
    return len <= size - start;
  }

  function parseSlice(buf, sliceOff, sliceSize) {
    const det = detect(buf);
    if (det.kind !== 'macho') throw new Error('Not a Mach-O image.');
    if (det.bigEndian) throw new Error('Big-endian Mach-O images are not supported.');
    const is64 = det.is64;
    const hdrSize = is64 ? 32 : 28;
    if (buf.byteLength < hdrSize) throw new Error('Truncated Mach-O header');
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    const cputype = dv.getInt32(4, true);
    const cpusubtype = dv.getInt32(8, true);
    const filetype = dv.getUint32(12, true);
    const ncmds = dv.getUint32(16, true);
    const sizeofcmds = dv.getUint32(20, true);
    const flags = dv.getUint32(24, true);
    if (ncmds > 10000 || sizeofcmds > 64 * 1024 * 1024) throw new Error('Mach-O header looks corrupt (bad load command count).');
    if (hdrSize + sizeofcmds > buf.byteLength) throw new Error('Mach-O load command area is truncated.');

    const cn = cpuName(cputype, cpusubtype);
    const architecture = architectureOf(cn);
    const info = {
      magic: is64 ? 'MH_MAGIC_64' : 'MH_MAGIC', is64, cputype, cpusubtype,
      cpu: cn.cpu, cpuSub: cn.sub, isArm64: !!cn.arm64, ilp32: !!cn.ilp32,
      architecture, pointerBits: cn.ilp32 ? 32 : (is64 ? 64 : 32),
      instructionAlignment: Number(instructionAlignment(architecture)),
      filetype, filetypeName: FILETYPES[filetype] || ('0x' + filetype.toString(16)),
      ncmds, sizeofcmds, flags, uuid: null, entry: null, entryFileOff: null, entrySource: null,
      platform: null, minos: null, sdk: null, dylibCount: 0, encrypted: false, encryption: null,
      hasCodeSignature: false, commands: [], segments: [], dylibs: [], symtab: null, dysymtab: null,
      functionStarts: null, textVM: null, textFileOff: null, diagnostics: [], truncated: false, relocations: [],
    };
    let off = hdrSize;
    const end = hdrSize + sizeofcmds;
    let textVM = null, textFileOff = null;
    const threadEntries = [];
    const lcStrings = createStringDecodingBudget(LC_STRINGS_MAX);

    for (let i = 0; i < ncmds; i++) {
      if (off + 8 > end) { info.truncated = true; info.diagnostics.push('truncated load-command header'); break; }
      const cmd = dv.getUint32(off, true);
      const cmdsize = dv.getUint32(off + 4, true);
      // mach-o/loader.h requires cmdsize to be a multiple of 4 for 32-bit and
      // 8 for 64-bit images. Without this the next command offset becomes
      // unaligned and arbitrary trailing bytes can be re-read as commands, so a
      // violation stops the stream instead of publishing a clean parse (#3849).
      const cmdAlign = is64 ? 8 : 4;
      if (cmdsize < 8 || (cmdsize % cmdAlign) !== 0 || off + cmdsize > end) {
        info.truncated = true;
        info.diagnostics.push('invalid load-command size/alignment');
        break;
      }
      const commandEnd = off + cmdsize;
      info.commands.push({ cmd, name: LC_NAMES[cmd] || ('0x' + (cmd >>> 0).toString(16)), size: cmdsize });
      const minimum = commandMinSize(cmd);
      if (cmdsize < minimum) {
        info.truncated = true;
        info.diagnostics.push((LC_NAMES[cmd] || 'load command') + ' shorter than ABI minimum');
        off = commandEnd;
        continue;
      }

      switch (cmd) {
        case LC.SEGMENT_64:
        case LC.SEGMENT: {
          const wide = cmd === LC.SEGMENT_64;
          const baseSize = wide ? 72 : 56;
          const secSize = wide ? 80 : 68;
          const segname = cstr(u8, off + 8, Math.min(16, commandEnd - (off + 8)));
          let p = off + 24;
          const rd = () => { if (wide) { const v=dv.getBigUint64(p,true); p+=8; return v; } const v=BigInt(dv.getUint32(p,true)); p+=4; return v; };
          const vmaddr=rd(), vmsize=rd(), fileoff=rd(), filesize=rd();
          const maxprot=dv.getInt32(p,true); p+=4;
          const initprot=dv.getInt32(p,true); p+=4;
          const nsects=dv.getUint32(p,true); p+=4;
          const segflags=dv.getUint32(p,true); p+=4;
          const sectionBytes = BigInt(nsects) * BigInt(secSize);
          if (sectionBytes > BigInt(Number.MAX_SAFE_INTEGER) || BigInt(baseSize) + sectionBytes > BigInt(cmdsize)) {
            info.truncated = true;
            info.diagnostics.push(segname + ': section table exceeds command');
            break;
          }
          const maxDomain = wide ? MAX_U64 : 0x100000000n;
          const effectiveSliceLimit = (!is64 && sliceSize > 0x100000000n) ? 0x100000000n : sliceSize;
          if (!is64 && sliceSize > 0x100000000n) { info.truncated = true; info.diagnostics.push('32-bit Mach-O slice exceeds 4 GiB'); }
          const fileEnd=fileoff+filesize, vmEnd=vmaddr+vmsize;
          const validMapping = (wide === is64) && filesize <= vmsize && fileoff <= effectiveSliceLimit && fileEnd >= fileoff && fileEnd <= maxDomain && fileEnd <= effectiveSliceLimit && vmEnd >= vmaddr && vmEnd <= maxDomain;
          if (!validMapping) { info.truncated = true; info.diagnostics.push(segname + ': invalid segment file/VM range'); }
          const seg={name:segname,vmaddr,vmsize,fileoff,filesize,maxprot,initprot,nsects,flags:segflags,sections:[],validMapping};
          for (let si=0; si<nsects; si++) {
            const so=off+baseSize+si*secSize;
            if (so+secSize > commandEnd) break;
            const sectname=cstr(u8,so,16), ssegname=cstr(u8,so+16,16);
            let q=so+32; let addr,size;
            if (wide) { addr=dv.getBigUint64(q,true); q+=8; size=dv.getBigUint64(q,true); q+=8; }
            else { addr=BigInt(dv.getUint32(q,true)); q+=4; size=BigInt(dv.getUint32(q,true)); q+=4; }
            const offset=BigInt(dv.getUint32(q,true)); q+=4;
            const align=dv.getUint32(q,true); q+=4;
            const reloff=dv.getUint32(q,true); q+=4;
            const nreloc=dv.getUint32(q,true); q+=4;
            const sflags=dv.getUint32(q,true); q+=4;
            const reserved1=dv.getUint32(q,true); q+=4;
            const reserved2=dv.getUint32(q,true);
            const type=sflags&0xff;
            const zerofill=type===S_ZEROFILL||type===S_GB_ZEROFILL||type===S_THREAD_LOCAL_ZEROFILL;
            // A section inside an RX segment is VM-executable, but that alone does
            // not make it an instruction/code section. Keep the two authorities
            // separate so a data section in __TEXT (__cstring, __const, ...) is not
            // handed to the function/instruction scanners as code (#3795).
            const vmExec=!!(initprot&4);
            const codeSection=!!(sflags&(S_ATTR_PURE_INSTRUCTIONS|S_ATTR_SOME_INSTRUCTIONS))||type===S_SYMBOL_STUBS;
            const secEnd=addr+size, secFileEnd=offset+size;
            const vmInside=addr>=vmaddr && secEnd>=addr && secEnd<=maxDomain && secEnd<=vmEnd;
            const fileInside=zerofill || (offset>=fileoff && secFileEnd>=offset && secFileEnd<=maxDomain && secFileEnd<=fileEnd && secFileEnd<=effectiveSliceLimit);
            const valid=validMapping && vmInside && fileInside;
            if (!valid) { info.truncated = true; info.diagnostics.push((ssegname||segname)+','+sectname+': section outside parent/slice range'); }
            seg.sections.push({name:sectname,segment:ssegname||segname,addr,size,offset,align,reloff,nreloc,flags:sflags,type,reserved1,reserved2,
              zerofill,exec:vmExec&&codeSection,vmExec,code:codeSection,cstrings:type===S_CSTRING_LITERALS,
              stubs:type===S_SYMBOL_STUBS,pointers:type===S_LAZY_SYMBOL_POINTERS||type===S_NON_LAZY_SYMBOL_POINTERS,validMapping:valid});
          }
          if (segname==='__TEXT' && validMapping) { textVM=vmaddr; textFileOff=fileoff; }
          info.segments.push(seg);
          break;
        }
        case LC.UUID: {
          let value=''; for(let bi=0;bi<16;bi++){value+=u8[off+8+bi].toString(16).padStart(2,'0'); if(bi===3||bi===5||bi===7||bi===9)value+='-';}
          info.uuid=value.toUpperCase(); break;
        }
        case LC.MAIN: info.entryOff=dv.getBigUint64(off+8,true); break;
        case LC.THREAD:
        case LC.UNIXTHREAD: {
          const pc=parseThreadEntrypoint(dv,off,commandEnd,cputype); if(pc!=null) threadEntries.push(pc); else info.diagnostics.push('malformed/unsupported thread state'); break;
        }
        case LC.BUILD_VERSION: {
          const platform=dv.getUint32(off+8,true); info.platform=PLATFORMS[platform]||('platform '+platform);
          info.minos=ver32(dv.getUint32(off+12,true)); info.sdk=ver32(dv.getUint32(off+16,true)); break;
        }
        case LC.VERSION_MIN_IPHONEOS: info.platform=info.platform||'iOS'; info.minos=info.minos||ver32(dv.getUint32(off+8,true)); info.sdk=info.sdk||ver32(dv.getUint32(off+12,true)); break;
        case LC.VERSION_MIN_MACOSX: info.platform=info.platform||'macOS'; info.minos=info.minos||ver32(dv.getUint32(off+8,true)); info.sdk=info.sdk||ver32(dv.getUint32(off+12,true)); break;
        case LC.LOAD_DYLIB:
        case LC.LOAD_WEAK_DYLIB:
        case LC.REEXPORT_DYLIB: {
          info.dylibCount++; const nameOff=dv.getUint32(off+8,true);
          if(nameOff>=24&&off+nameOff<commandEnd){
            const value=lcName(u8,off+nameOff,commandEnd,lcStrings);
            if(value==null) info.diagnostics.push(lcStrings.capped
              ? 'dylib install name exceeds the decoded-name budget'
              : 'unterminated dylib install name');
            else if(value) info.dylibs.push(value);
          }
          break;
        }
        case LC.SYMTAB: {
          const symoff=dv.getUint32(off+8,true),nsyms=dv.getUint32(off+12,true);
          const stroff=dv.getUint32(off+16,true),strsize=dv.getUint32(off+20,true);
          // Symbol entries and the string bytes they name are both slice-relative.
          const symValid=selectedSliceContainsRange(symoff,BigInt(nsyms)*BigInt(is64?16:12),sliceSize);
          const strValid=selectedSliceContainsRange(stroff,strsize,sliceSize);
          const valid=symValid&&strValid;
          info.symtab={symoff,nsyms,stroff,strsize,valid};
          if(!valid) { info.truncated = true; info.diagnostics.push('LC_SYMTAB tables are outside the selected slice'); }
          break;
        }
        case LC.DYSYMTAB: {
          const indirectsymoff=dv.getUint32(off+56,true),nindirectsyms=dv.getUint32(off+60,true);
          const valid=selectedSliceContainsRange(indirectsymoff,BigInt(nindirectsyms)*4n,sliceSize);
          info.dysymtab={indirectsymoff,nindirectsyms,valid};
          if(!valid) { info.truncated = true; info.diagnostics.push('LC_DYSYMTAB indirect symbol table is outside the selected slice'); }
          break;
        }
        case LC.FUNCTION_STARTS: {
          const dataoff=dv.getUint32(off+8,true),datasize=dv.getUint32(off+12,true);
          const valid=selectedSliceContainsRange(dataoff,datasize,sliceSize);
          info.functionStarts={dataoff,datasize,valid};
          if(!valid) { info.truncated = true; info.diagnostics.push('LC_FUNCTION_STARTS is outside the selected slice'); }
          break;
        }
        case LC.DATA_IN_CODE: {
          const dataoff=dv.getUint32(off+8,true),datasize=dv.getUint32(off+12,true);
          const valid=selectedSliceContainsRange(dataoff,datasize,sliceSize);
          info.dataInCode={dataoff,datasize,valid};
          if(!valid) { info.truncated = true; info.diagnostics.push('LC_DATA_IN_CODE is outside the selected slice'); }
          break;
        }
        case LC.CODE_SIGNATURE: {
          const dataoff = dv.getUint32(off + 8, true), datasize = dv.getUint32(off + 12, true);
          info.hasCodeSignature = true;
          info.codeSignature = { dataoff, datasize, commandOffset: off,
            valid: cmdsize === 16 && datasize > 0 && selectedSliceContainsRange(dataoff, datasize, sliceSize) };
          break;
        }
        case LC.ENCRYPTION_INFO_64:
        case LC.ENCRYPTION_INFO: {
          const cryptoff=dv.getUint32(off+8,true),cryptsize=dv.getUint32(off+12,true),cryptid=dv.getUint32(off+16,true);
          const valid=selectedSliceContainsRange(cryptoff,cryptsize,sliceSize);
          info.encryption={cryptoff:BigInt(cryptoff),cryptsize:BigInt(cryptsize),cryptid,valid};
          // An out-of-slice crypt range must not mint encryption evidence, even
          // when cryptid is nonzero: the bytes it names are not this slice's (#8835).
          info.encrypted=cryptid!==0&&valid;
          if(!valid) { info.truncated = true; info.diagnostics.push('LC_ENCRYPTION_INFO crypt range is outside the selected slice'); }
          break;
        }
        default: break;
      }
      off=commandEnd;
    }

    // ENT-SLICE (tests/metadata-entitlements-unreal.test.mjs): even a valid
    // second LC_CODE_SIGNATURE cannot resolve a duplicate or incomplete table.
    if (info.codeSignature && (off !== end || info.commands.length !== ncmds
      || info.commands.filter(c => c.cmd === LC.CODE_SIGNATURE).length !== 1)) {
      info.codeSignature.valid = false;
    }
    info.textVM=textVM; info.textFileOff=textFileOff;
    info.loadCommandStringsCapped=lcStrings.capped;
    info.loadCommandStringsReason=lcStrings.reason||null;
    rejectAmbiguousSegmentOwnership(info);
    const align=instructionAlignment(architecture);
    const execSegments=info.segments.filter((seg)=>seg.validMapping && !!(seg.initprot&4) && seg.vmsize>0n);
    // A PC must be inside the segment's *file-backed* VM span, not merely inside
    // the segment's vmsize: the tail past `filesize` is loader zero-fill and has
    // no instruction bytes to seed. #5551/#5555 enforced this on the canonical
    // side (`image.addressToOffset(addr) != null`); the legacy path must agree.
    const validPc=(pc)=>pc!=null && pc%align===0n && execSegments.some((seg)=>inRange(pc,seg.vmaddr,seg.filesize));
    if (info.entryOff != null) {
      const seg=execSegments.find((candidate)=>inRange(info.entryOff,candidate.fileoff,candidate.filesize));
      if (seg) {
        const pc=seg.vmaddr+(info.entryOff-seg.fileoff);
        if (validPc(pc)) { info.entryFileOff=info.entryOff; info.entry=pc; info.entrySource='LC_MAIN'; }
      }
      if (info.entry==null) info.diagnostics.push('LC_MAIN entryoff is outside executable mapping/alignment');
    }
    if (info.entry==null) {
      for (const pc0 of threadEntries) {
        const pc=isArm32Architecture(architecture) ? (pc0 & ~1n) : pc0;
        if (validPc(pc)) { info.entry=pc; info.entrySource='LC_THREAD'; break; }
      }
      if (threadEntries.length && info.entry==null) info.diagnostics.push('thread entrypoint is outside executable mapping/alignment');
    }
    info.sliceOffset=sliceOff; info.sliceSize=sliceSize;
    return info;
  }

  function classicOwnershipAmbiguous(a, b) {
    const aVmEnd = a.vmaddr + a.vmsize, bVmEnd = b.vmaddr + b.vmsize;
    const overlapStart = a.vmaddr > b.vmaddr ? a.vmaddr : b.vmaddr;
    const overlapEnd = aVmEnd < bVmEnd ? aVmEnd : bVmEnd;
    if (overlapStart >= overlapEnd) return false;
    const aFileEnd = a.vmaddr + a.filesize, bFileEnd = b.vmaddr + b.filesize;
    const boundaries = [...new Set([overlapStart, overlapEnd, aFileEnd, bFileEnd]
      .filter((point) => point > overlapStart && point < overlapEnd))]
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    const points = [overlapStart, ...boundaries, overlapEnd];
    for (let i = 0; i + 1 < points.length; i++) {
      const point = points[i];
      const aBacked = point >= a.vmaddr && point < aFileEnd;
      const bBacked = point >= b.vmaddr && point < bFileEnd;
      if (!aBacked && !bBacked) continue;
      if (aBacked !== bBacked) return true;
      if (a.fileoff + (point - a.vmaddr) !== b.fileoff + (point - b.vmaddr)) return true;
    }
    return false;
  }

  function rejectAmbiguousSegmentOwnership(info) {
    const owned = (info.segments || []).filter((segment) => segment.validMapping && segment.vmsize > 0n);
    if (owned.length < 2) return;
    const sorted = owned.slice().sort((a, b) => (a.vmaddr < b.vmaddr ? -1 : a.vmaddr > b.vmaddr ? 1 : 0));
    const MAX_CONFLICT_DIAGS = 64;
    let conflictDiags = 0;
    let suppressedDiags = 0;
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      const aEnd = a.vmaddr + a.vmsize;
      for (let j = i + 1; j < sorted.length; j++) {
        const b = sorted[j];
        if (b.vmaddr >= aEnd) break;
        if (!classicOwnershipAmbiguous(a, b)) continue;
        a.validMapping = false; b.validMapping = false;
        a.mappingConflict = true; b.mappingConflict = true;
        info.segmentOwnershipConflict = true;
        if (conflictDiags < MAX_CONFLICT_DIAGS) {
          info.diagnostics.push(`${b.name}: VM range overlaps segment ${a.name} with a conflicting file mapping (ambiguous ownership)`);
          conflictDiags++;
        } else {
          suppressedDiags++;
        }
      }
    }
    if (suppressedDiags > 0) {
      info.diagnostics.push(`segment ownership: ${suppressedDiags} additional overlap diagnostics suppressed`);
    }
  }

  function regionsFrom(info, sliceOff, sliceSize, fileSize) {
    const regions=[]; let id=0;
    const sliceEnd=sliceOff+sliceSize;
    if (sliceEnd<sliceOff || sliceEnd>fileSize) return regions;
    for(const seg of info.segments||[]){
      if(!seg.validMapping || seg.mappingConflict) continue;
      const sections=seg.sections||[];
      for(const sec of sections){
        if(!sec.validMapping) continue;
        const fileOffset=sliceOff+sec.offset;
        let avail=0n;
        if(!sec.zerofill){
          const end=fileOffset+sec.size;
          if(end<fileOffset||fileOffset<sliceOff||end>sliceEnd||end>fileSize) continue;
          avail=sec.size;
        }
        regions.push({id:'sec'+(id++),kind:'section',name:sec.segment+','+sec.name,segment:sec.segment,section:sec.name,
          fileOffset,vmAddr:sec.addr,size:avail,declaredSize:sec.size,exec:sec.exec,zerofill:sec.zerofill,cstrings:!!sec.cstrings,truncated:false,...(sec.stubs?{stubs:true}:{})});
      }
      // Some valid legacy Mach-O images intentionally have an executable
      // segment with nsects=0. In that case section-derived authority is absent,
      // but the segment's validated *file-backed* bytes are still executable
      // mapping authority. Expose only filesize (never the zero-fill vmsize tail)
      // as a segment fallback; if sections exist, keep the stricter section
      // semantics so data sections inside __TEXT are not promoted to code.
      if(sections.length===0 && !!(seg.initprot&4) && seg.filesize>0n){
        const fileOffset=sliceOff+seg.fileoff;
        const end=fileOffset+seg.filesize;
        if(end>=fileOffset&&fileOffset>=sliceOff&&end<=sliceEnd&&end<=fileSize){
          regions.push({id:'seg'+(id++),kind:'segment',name:seg.name,segment:seg.name,section:null,
            fileOffset,vmAddr:seg.vmaddr,size:seg.filesize,declaredSize:seg.vmsize,exec:true,zerofill:false,cstrings:false,truncated:false});
        }
      }
    }
    return regions;
  }


  function bigMin(a, b) { return a < b ? a : b; }

  /* ── シンボルテーブル ─────────────────────────────────── */

  /**
   * nlist の配列を読む。
   * @param {Uint8Array} symBuf  シンボルテーブル本体
   * @param {Uint8Array} strBuf  文字列テーブル
   * @param {boolean} is64
   * @returns {{names: string[], values: BigUint64Array, types: Uint8Array, sects: Uint8Array}}
   *          添字はシンボル番号。間接シンボルの解決にそのまま使える。
   */
  function parseSymbols(symBuf, strBuf, is64, options = {}) {
    const entry = is64 ? 16 : 12;
    const n = Math.floor(symBuf.length / entry);
    const dv = new DataView(symBuf.buffer, symBuf.byteOffset, symBuf.byteLength);
    const names = new Array(n);
    const values = new BigUint64Array(n);
    const types = new Uint8Array(n);
    const sects = new Uint8Array(n);
    const budgetLimit = boundedExpansionBudget(
      options.maxDecodedBytes, SYMBOL_NAMES_MAX_BYTES, SYMBOL_NAMES_MAX_BYTES);
    const budget = createStringDecodingBudget(budgetLimit);
    const decoded = new Map();
    for (let i = 0; i < n; i++) {
      const o = i * entry;
      const strx = dv.getUint32(o, true);
      types[i] = symBuf[o + 4];
      sects[i] = symBuf[o + 5];
      values[i] = is64 ? dv.getBigUint64(o + 8, true) : BigInt(dv.getUint32(o + 8, true));
      if (!(strx > 0 && strx < strBuf.length)) { names[i] = ''; continue; }
      let name = decoded.get(strx);
      if (name === undefined) {
        name = cstrNul(strBuf, strx, budget);
        decoded.set(strx, name);
      }
      names[i] = name == null ? '' : name;
    }
    const out = { names, values, types, sects };
    Object.defineProperty(out, 'capped', { value: budget.capped, enumerable: false, writable: true, configurable: true });
    Object.defineProperty(out, 'truncationReason', { value: budget.reason, enumerable: false, writable: true, configurable: true });
    return out;
  }

  /** セクションに定義されている（＝アドレスを持つ）シンボルだけを取り出す。 */
  // REG-MACHO-NAME-CUT (tests/phase4/binary/issue-8745-legacy-macho-symbol-alias-budget.test.mjs):
  // a one-byte name budget omits _name. Both projections must retain that gap.
  function symbolRows(sym) {
    const rows = attachTruncatedFlag([]);
    return sym?.capped ? markTruncated(rows, sym.truncationReason) : rows;
  }

  function definedSymbols(sym, opts = {}) {
    const allowZero = !!opts?.allowZero;
    const out = symbolRows(sym);
    for (let i = 0; i < sym.names.length; i++) {
      const t = sym.types[i];
      if (t & N_STAB) continue;                   // デバッグ情報
      if ((t & N_TYPE) !== N_SECT) continue;      // セクション内でないものは飛ばす
      const v = sym.values[i];
      if (v === 0n && !allowZero) continue;
      const name = sym.names[i];
      if (!name) continue;
      // N_EXT が立っていれば、外のライブラリからも呼べる名前（エクスポート）の印
      out.push({ addr: v, name, ext: !!(t & N_EXT) });
    }
    out.sort((a, b) => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
    return out;
  }

  /* ── LC_FUNCTION_STARTS ───────────────────────────────── */

  const FUNCTION_STARTS_MAX = 400_000;

  /** ULEB128 の差分列を、絶対アドレスの配列にほどく。 */
  function parseFunctionStarts(buf, base, options = {}) {
    const out=attachTruncatedFlag([]); let addr=base; let i=0; let malformed=false; let rejected=0;
    let terminated=false; let partialReason=null;
    const regions=Array.isArray(options.regions)?options.regions:[];
    const alignment=instructionAlignment(options.architecture||'arm64');
    const resultLimit=boundedExpansionBudget(options.maxStarts, FUNCTION_STARTS_MAX, FUNCTION_STARTS_MAX);
    const shouldCancel=typeof options.shouldCancel==='function'?options.shouldCancel:null;
    // #8838: LC_DATA_IN_CODE declares ranges inside __text that are physically
    // data. Preserve that exclusion while applying the #8805 retention cap.
    const dataInCode=Array.isArray(options.dataInCode)?options.dataInCode:[];
    const mergeBigIntervals=(raw)=>{
      if(raw.length<=1) return raw;
      raw.sort((a,b)=>(a.start<b.start?-1:a.start>b.start?1:a.end<b.end?-1:a.end>b.end?1:0));
      const merged=[raw[0]];
      for(let k=1;k<raw.length;k++){
        const prev=merged[merged.length-1],cur=raw[k];
        if(cur.start<=prev.end){ if(cur.end>prev.end) prev.end=cur.end; }
        else merged.push(cur);
      }
      return merged;
    };
    const execRaw=[];
    for(let k=0;k<regions.length;k++){
      const r=regions[k];
      if(r&&r.exec&&r.size>0n) execRaw.push({start:r.vmAddr,end:r.vmAddr+r.size});
    }
    const execIntervals=mergeBigIntervals(execRaw);
    let dicIntervals=null;
    const ensureDicIntervals=()=>{
      if(dicIntervals!==null) return dicIntervals;
      const dicRaw=[];
      for(let k=0;k<dataInCode.length;k++){
        const range=dataInCode[k];
        if(!Array.isArray(range)||range.length<2) continue;
        const lo=BigInt(range[0]),hi=BigInt(range[1]);
        if(hi>lo) dicRaw.push({start:lo,end:hi});
      }
      dicIntervals=mergeBigIntervals(dicRaw);
      return dicIntervals;
    };
    let execCursor=0,dicCursor=0;
    const valid=(value)=>{
      if(value%alignment!==0n||execIntervals.length===0) return false;
      while(execCursor<execIntervals.length&&execIntervals[execCursor].end<=value) execCursor++;
      if(execCursor>=execIntervals.length||execIntervals[execCursor].start>value) return false;
      if(dataInCode.length===0) return true;
      const dic=ensureDicIntervals();
      const end=value+alignment;
      while(dicCursor<dic.length&&dic[dicCursor].end<=value) dicCursor++;
      return !(dicCursor<dic.length&&dic[dicCursor].start<end);
    };
    const maxSteps=Math.max(resultLimit*4, 2_000_000);
    let steps=0;
    while(i<buf.length){
      steps++;
      if(shouldCancel&&((steps&63)===0)&&shouldCancel()){markTruncated(out,'cancelled');partialReason='cancelled';break;}
      if(steps>maxSteps){markTruncated(out,'work-limit');partialReason='work-limit';break;}
      let delta=0n,shift=0n,byte=0;
      do {
        if(i>=buf.length){malformed=true;partialReason='truncated-leb';break;}
        byte=buf[i++]; delta|=BigInt(byte&0x7f)<<shift; shift+=7n;
        if(shift>70n){malformed=true;partialReason='truncated-leb';break;}
      } while(byte&0x80);
      if(malformed) break;
      if(delta===0n){terminated=true;break;}
      const next=addr+delta;
      if(next<addr||next>MAX_U64){malformed=true;partialReason='address-overflow';break;}
      addr=next;
      if(!valid(addr)){rejected++;continue;}
      if(out.length>=resultLimit){markTruncated(out,'result-limit');partialReason='result-limit';break;}
      out.push(addr);
    }
    // #8822: only a fully read stream with an explicit zero terminator can be exact.
    // A result/cancel cap is already explicitly partial and must not be rewritten
    // into the less precise missing-terminator failure.
    if(!terminated&&!malformed&&!out.truncated){malformed=true;partialReason='missing-terminator';}
    if(malformed&&!out.truncated){markTruncated(out,'malformed');}
    out.rejected=rejected; out.complete=!malformed&&rejected===0&&!out.truncated; out.malformed=malformed;
    out.partialReason=partialReason;
    return out;
  }

  /* ── LC_DATA_IN_CODE (#8838) ──────────────────────────── */

  /**
   * `data_in_code_entry` (Mach-O): eight bytes per record —
   *   uint32 offset (file offset within the slice), uint16 length, uint16 kind.
   * The canonical parser (`js/binary/macho-core.js`) converts each entry's file
   * offset to a VM address via `image.offsetToAddress()` and refuses any
   * `LC_FUNCTION_STARTS` delta whose address falls inside a declared range.
   * The legacy parser must not promote declared data bytes to exact function
   * starts. This helper accepts the raw `data_in_code_entry[]` payload and the
   * already-parsed `info` (which carries the executable segments and their
   * fileoff/filesize mapping), returning a list of `[lo, hi]` VM ranges plus
   * an explicit `truncated`/`partialReason` when the payload cannot be fully
   * trusted so the caller can decline to bless function starts as complete.
   *
   * @param {Uint8Array} buf  raw data_in_code_entry[] payload
   * @param {object} info     result of `parseSlice()`
   * @returns {Array<[BigInt,BigInt,Number]> & { truncated:boolean, partialReason:string|null }}
   */
  function parseDataInCode(buf, info) {
    const out = [];
    out.truncated = false;
    out.partialReason = null;
    if (!buf || buf.length === 0) return out;
    if (buf.length % 8 !== 0) {
      out.truncated = true;
      out.partialReason = 'size-not-multiple-of-entry';
    }
    const count = Math.floor(buf.length / 8);
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const segments = Array.isArray(info && info.segments) ? info.segments : [];
    for (let i = 0; i < count; i++) {
      const pos = i * 8;
      const offset = BigInt(dv.getUint32(pos, true));
      const length = BigInt(dv.getUint16(pos + 4, true));
      const kind = dv.getUint16(pos + 6, true);
      const fileHi = offset + length;
      let address = null;
      for (const seg of segments) {
        if (!seg.validMapping || !(seg.filesize > 0n)) continue;
        const segFileHi = seg.fileoff + seg.filesize;
        if (segFileHi < seg.fileoff) continue;
        // The *entire* DICE source span must belong to one proven file mapping.
        // Accepting only the first byte lets an entry at the end of one segment
        // extend into an unmapped gap or a different segment while still being
        // treated as a complete exclusion range.
        if (offset >= seg.fileoff && offset < segFileHi && fileHi >= offset && fileHi <= segFileHi) {
          address = seg.vmaddr + (offset - seg.fileoff);
          break;
        }
      }
      if (address === null) {
        // Entry spans outside any one file-mapped segment. The canonical parser
        // marks the whole table partial; the legacy worker must do the same so
        // it cannot silently bless the remaining entries as an exact exclusion set.
        out.truncated = true;
        if (!out.partialReason) out.partialReason = 'entry-out-of-range';
        continue;
      }
      const hi = address + length;
      if (hi < address || hi > MAX_U64) {
        out.truncated = true;
        if (!out.partialReason) out.partialReason = 'address-overflow';
        continue;
      }
      out.push([address, hi, kind]);
    }
    return out;
  }

  /* ── __unwind_info（関数の切れ目のもう 1 つの出どころ） ── */

  /**
   * compact unwind の索引から、関数の先頭を全部取り出す。
   *
   * LC_FUNCTION_STARTS を削ったバイナリでも、例外処理のために
   * `__TEXT,__unwind_info` はほぼ必ず残っている。ここには関数ごとに 1 行あり、
   * その行の先頭アドレスがそのまま関数の先頭になる。
   * 命令の並びから推測するのと違って**当てずっぽうが 1 件も混ざらない**ので、
   * 推測に頼る前に必ずこちらを見る。
   *
   * @param {Uint8Array} buf  __unwind_info の中身
   * @param {BigInt} imageBase  マッハヘッダのアドレス（関数の位置はここからの差）
   */
  function parseUnwindStarts(buf, imageBase, options = {}) {
    const out = attachTruncatedFlag([]);
    if (!buf || buf.length < 28) return out;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (dv.getUint32(0, true) !== 1) return out;               // 知らない版は読まない
    const commonOff = dv.getUint32(4, true);
    const commonCount = dv.getUint32(8, true);
    const indexOff = dv.getUint32(20, true);
    const indexCount = dv.getUint32(24, true);
    if (!indexCount || indexOff + indexCount * 12 > buf.length) return out;
    const resultLimit = boundedExpansionBudget(options.maxResults, UNWIND_STARTS_MAX, UNWIND_STARTS_MAX);
    const workLimit = boundedExpansionBudget(options.maxWork, UNWIND_STARTS_MAX, UNWIND_STARTS_MAX);
    const { chargeWork } = unwindBudget(out, workLimit, options);
    if (resultLimit === 0) return markTruncated(out, 'result-limit');
    if (workLimit === 0) return markTruncated(out, 'work-limit');

    /*
     * A first-level index row may alias a second-level page, and many rows may
     * share one page, so decoding independently per row multiplied a single
     * 4 KiB page into 1.5M BigInts and OOMed the worker (#8789). Decode each
     * physical page once (keyed by its offset) and apply the row's own
     * funcOffset base when emitting compressed entries. The #5371 per-page
     * 4 KiB bound stays intact; the shared UNWIND_STARTS_MAX caps aggregate
     * expansion across distinct pages, and function starts are deduplicated as
     * they are emitted so aliases do not grow the result.
     */
    // REG-DISCOVERY-RECORDS: an encoding index is eight bits. Copy
    // only complete common entries, preserving the zero for a short table.
    const records = typeof options.records === 'function' ? options.records : null;
    const common = new Uint8Array(records ? 4*Math.min(256,commonCount) : 0);
    if (records && commonOff<buf.length) {
      const len=Math.min(common.length,Math.floor((buf.length-commonOff)/4)*4);
      common.set(buf.subarray(commonOff,commonOff+len));
    }
    const pageCache = new Map();
    const decodePage = (pageOff) => {
      const cached = pageCache.get(pageOff);
      if (cached) return cached;
      const rec = { kind: dv.getUint32(pageOff, true), rel: [] };
      const pageEnd = Math.min(buf.length, pageOff + 0x1000);
      if (records) {
        const page=buf.subarray(pageOff,pageEnd);
        const bytes=new Uint8Array(page.length+common.length);
        bytes.set(page);
        bytes.set(common,page.length);
        const batch=records(bytes,2,page.length,common.length/4);
        for (let k=0; k<batch.charged; ++k) if (!chargeWork()) return rec;
        rec.kind=batch.status;
        rec.rel=batch.values;
        pageCache.set(pageOff,rec);
        return rec;
      }
      let pageComplete = true;
      if (rec.kind === 2) {                                    // そのまま並んでいる形
        const entryOff = dv.getUint16(pageOff + 4, true);
        const count = dv.getUint16(pageOff + 6, true);
        for (let k = 0; k < count; k++) {
          const p = pageOff + entryOff + k * 8;
          if (p + 8 > pageEnd) break;
          if ((dv.getUint32(p + 4, true) & 0x80000000) !== 0) {
            if (!chargeWork()) { pageComplete = false; break; }
            continue; // UNWIND_IS_NOT_FUNCTION_START
          }
          rec.rel.push(BigInt(dv.getUint32(p, true)));         // 画像相対、行 base 不要
        }
      } else if (rec.kind === 3) {                             // 圧縮された形
        const entryOff = dv.getUint16(pageOff + 4, true);
        const count = dv.getUint16(pageOff + 6, true);
        const encodingsOff = pageOff + 12 <= pageEnd ? dv.getUint16(pageOff + 8, true) : 0;
        const encodingsCount = pageOff + 12 <= pageEnd ? dv.getUint16(pageOff + 10, true) : 0;
        for (let k = 0; k < count; k++) {
          const p = pageOff + entryOff + k * 4;
          if (p + 4 > pageEnd) break;
          const entry = dv.getUint32(p, true);
          const encIdx = entry >>> 24;
          let enc = 0;
          if (encIdx < commonCount) {
            const ep = commonOff + encIdx * 4;
            if (ep + 4 <= buf.length) enc = dv.getUint32(ep, true);
          } else if (encIdx - commonCount < encodingsCount) {
            const ep = pageOff + encodingsOff + (encIdx - commonCount) * 4;
            if (ep + 4 <= pageEnd) enc = dv.getUint32(ep, true);
          }
          if ((enc & 0x80000000) !== 0) {
            if (!chargeWork()) { pageComplete = false; break; }
            continue;              // UNWIND_IS_NOT_FUNCTION_START
          }
          rec.rel.push(BigInt(entry & 0x00ffffff));            // 行 funcOffset を後で加算
        }
      }
      if (pageComplete) pageCache.set(pageOff, rec);
      return rec;
    };

    const maxUnwindAddr = options.bits === 32 ? 0xffffffffn : MAX_U64;
    const seen = new Set();
    for (let i = 0; i < indexCount; i++) {
      const e = indexOff + i * 12;
      const funcOffset = dv.getUint32(e, true);
      const pageOff = dv.getUint32(e + 4, true);
      if (!pageOff || pageOff + 8 > buf.length) { if (!chargeWork()) break; continue; }      // 最後の番人の行
      const rec = decodePage(pageOff);
      if (out.truncated) break;
      if (rec.rel.length === 0) { if (!chargeWork()) break; continue; }
      const base = rec.kind === 3 ? BigInt(funcOffset) : 0n;
      for (const rel of rec.rel) {
        if (out.length >= resultLimit) { markTruncated(out, 'result-limit'); break; }
        if (!chargeWork()) break;
        const value = imageBase + base + rel;
        if (value < 0n || value > maxUnwindAddr) continue;
        if (seen.has(value)) continue;                         // 関数先頭は一意
        seen.add(value);
        out.push(value);
      }
      if (out.truncated) break;
    }
    out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return out;
  }


  /* ── Compact-unwind LSDA / exception landing pads ── */

  /**
   * Read the linker-defined LSDA index arrays embedded in `__unwind_info`.
   * Each pair associates an exact function start with one `__gcc_except_tab`
   * record. Values are image-relative 32-bit offsets by Mach-O ABI.
   */
  function parseUnwindLsdaEntries(buf, imageBase, options = {}) {
    const out = attachTruncatedFlag([]);
    if (!buf || buf.length < 28 || imageBase == null) return out;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (dv.getUint32(0, true) !== 1) return out;
    const indexOff = dv.getUint32(20, true);
    const indexCount = dv.getUint32(24, true);
    if (indexCount < 2 || indexOff + indexCount * 12 > buf.length) return out;
    const base = BigInt(imageBase);
    const resultLimit = boundedExpansionBudget(options.maxResults, UNWIND_LSDA_MAX, UNWIND_LSDA_MAX);
    const workLimit = boundedExpansionBudget(options.maxWork, UNWIND_LSDA_MAX, UNWIND_LSDA_MAX);
    const { chargeWork, workUsed } = unwindBudget(out, workLimit, options);
    if (resultLimit === 0) return markTruncated(out, 'result-limit');
    if (workLimit === 0) return markTruncated(out, 'work-limit');
    /*
     * Eagerly materializing one `fnOff + ':' + tableOff` string key per pair on
     * top of a BigInt-object output let a ~5.2 MiB __unwind_info retain enough
     * JS state to OOM a 128 MiB heap (#8816). Drop the string Set entirely:
     * charge the shared UNWIND_LSDA_MAX budget before each output object, then
     * sort the bounded set and collapse exact adjacent duplicates. (fnOff,
     * tableOff) map injectively onto (functionStart, lsda) for a fixed base, so
     * adjacent-after-sort dedup is equivalent to the old global key Set.
     */
    const maxLsdaAddr = options.bits === 32 ? 0xffffffffn : MAX_U64;
    for (let i = 0; i + 1 < indexCount; i++) {
      const p = indexOff + i * 12;
      const q = p + 12;
      const lsdaOff = dv.getUint32(p + 8, true);
      const nextLsdaOff = dv.getUint32(q + 8, true);
      if (!lsdaOff || !nextLsdaOff || nextLsdaOff < lsdaOff || nextLsdaOff > buf.length || lsdaOff + 8 > nextLsdaOff) {
        if (!chargeWork()) break;
        continue;
      }
      if (typeof options.records==='function' && options.bits!==32) {
        // #8816: every pair consumes work, even if its table is null.
        for (let x=lsdaOff; x+8<=nextLsdaOff; x+=65536) {
          const block=buf.subarray(x,Math.min(x+65536,nextLsdaOff));
          const batch=options.records(block,3,resultLimit-out.length,workLimit-workUsed(),0n,base);
          const before=workUsed();
          for (let k=0; k<batch.charged; ++k) if (!chargeWork()) break;
          if (out.truncated) {
            // A cancellation can stop within a decoded window. Replay the
            // accepted prefix through the same native operation.
            const count=Math.max(0,workUsed()-before-1);
            const prefix=options.records(block.subarray(0,count*8),3,resultLimit-out.length,count,0n,base);
            for (const pair of prefix.values) out.push({functionStart:base+(pair&0xffffffffn),lsda:base+(pair>>32n)});
            break;
          }
          for (const pair of batch.values) out.push({functionStart:base+(pair&0xffffffffn),lsda:base+(pair>>32n)});
          if (batch.status) { markTruncated(out,batch.status===1 ? 'result-limit':'work-limit'); break; }
        }
        if (out.truncated) break;
        continue;
      }
      for (let x = lsdaOff; x + 8 <= nextLsdaOff; x += 8) {
        if (out.length >= resultLimit) { markTruncated(out, 'result-limit'); break; }
        if (!chargeWork()) break;
        const fnOff = dv.getUint32(x, true);
        const tableOff = dv.getUint32(x + 4, true);
        if (!tableOff) continue;
        const functionStart = base + BigInt(fnOff);
        const lsda = base + BigInt(tableOff);
        if (functionStart < 0n || functionStart > maxLsdaAddr || lsda < 0n || lsda > maxLsdaAddr) continue;
        out.push({ functionStart, lsda });
      }
      if (out.truncated) break;
    }
    out.sort((a, b) => (a.lsda < b.lsda ? -1 : a.lsda > b.lsda ? 1 : a.functionStart < b.functionStart ? -1 : a.functionStart > b.functionStart ? 1 : 0));
    const uniq = attachTruncatedFlag([]);
    uniq.truncated = out.truncated;
    uniq.truncationReason = out.truncationReason;
    let prev = null;
    for (const e of out) {
      if (prev && prev.lsda === e.lsda && prev.functionStart === e.functionStart) continue;
      uniq.push(e); prev = e;
    }
    return uniq;
  }

  /**
   * Parse Itanium/DWARF LSDA call-site tables and return exact landing-pad
   * addresses. Landing pads are intra-function exception CFG entries, so they
   * are authoritative negative evidence for function-boundary guessing.
   */
  function parseLsdaLandingPads(buf, sectionVM, entries, options = {}) {
    const out = new Set();
    if (!buf || !entries || !entries.length || sectionVM == null) return [];
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const vm = BigInt(sectionVM), secEnd = vm + BigInt(buf.length);
    const local = entries.filter((e) => e && e.lsda >= vm && e.lsda < secEnd)
      .slice().sort((a, b) => (a.lsda < b.lsda ? -1 : a.lsda > b.lsda ? 1 : 0));

    const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
    const maxLandingPads = boundedExpansionBudget(options.maxLandingPads, 400_000, 400_000);
    const maxWork = 2_000_000;
    let workUnits = 0;
    const lsdaCache = new Map();
    let groupEndIdx = 0;
    for (let i = 0; i < local.length; i++) {
      if (out.size >= maxLandingPads || workUnits >= maxWork) break;
      if (shouldCancel && ((i & 63) === 0) && shouldCancel()) break;
      const e = local[i];
      if (groupEndIdx <= i) {
        groupEndIdx = i + 1;
        while (groupEndIdx < local.length && local[groupEndIdx].lsda === e.lsda) groupEndIdx++;
      }
      const pStart = Number(e.lsda - vm);
      const end = groupEndIdx < local.length ? Number(local[groupEndIdx].lsda - vm) : buf.length;
      if (pStart < 0 || pStart + 3 > end || end > buf.length) continue;
      let parsed = lsdaCache.get(e.lsda);
      if (parsed === undefined) {
        parsed = null;
        if (typeof options.records==='function') {
          const width=options.pointerSize===4 ? 4:8;
          const header=options.records(buf.subarray(pStart,Math.min(pStart+64,end)),
            7,0,width,e.lsda,options.textBase,0n,BigInt(pStart));
          if (header.values.length===2) {
            let p=pStart+header.status;
            const limit=p+Number(header.values[1]);
            if (limit<=end) {
              const offsets=[];
              while (p<limit) {
                // Four LEB fields take at most 40 bytes. Leave the last
                // partial record for the following window.
                const block=buf.subarray(p,Math.min(limit,p+65536));
                const size=p+block.length===limit ? block.length:block.length-40;
                const batch=options.records(block,8,header.charged&15,width,0n,0n,
                  BigInt(Math.max(0,maxWork-workUnits)),BigInt(size));
                workUnits+=batch.charged;
                for (const value of batch.values) offsets.push(value || -1n);
                if (batch.status===0xffffffff || !batch.status) break;
                p+=batch.status;
              }
              parsed={explicitLpBase:header.charged&16 ? header.values[0]:null,offsets};
            }
          }
        } else try {
          let p = pStart;
          const lpEncoding = u8[p++];
          let explicitLpBase = null;
          if (lpEncoding !== 0xff) {
            const x = ehEncodedValue(dv, u8, p, end, lpEncoding, vm, options);
            if (!x || x.value == null) { lsdaCache.set(e.lsda, null); continue; }
            explicitLpBase = x.value; p = x.next;
          }
          if (p >= end) { lsdaCache.set(e.lsda, null); continue; }
          const typeEncoding = u8[p++];
          if (typeEncoding !== 0xff) {
            const typeOffset = ehReadULEB(u8, p, end);
            if (!typeOffset) { lsdaCache.set(e.lsda, null); continue; }
            p = typeOffset.next;
          }
          if (p >= end) { lsdaCache.set(e.lsda, null); continue; }
          const callSiteEncoding = u8[p++];
          const tableLen = ehReadULEB(u8, p, end);
          if (!tableLen || tableLen.value > BigInt(Number.MAX_SAFE_INTEGER)) { lsdaCache.set(e.lsda, null); continue; }
          p = tableLen.next;
          const tableEnd = p + Number(tableLen.value);
          if (tableEnd > end) { lsdaCache.set(e.lsda, null); continue; }
          const offsetEncoding = callSiteEncoding & 0x0f;
          const offsets = [];
          while (p < tableEnd) {
            workUnits++;
            if (workUnits >= maxWork) break;
            const startX = ehEncodedValue(dv, u8, p, tableEnd, offsetEncoding, vm, options);
            if (!startX) break; p = startX.next;
            const lengthX = ehEncodedValue(dv, u8, p, tableEnd, offsetEncoding, vm, options);
            if (!lengthX) break; p = lengthX.next;
            const landingX = ehEncodedValue(dv, u8, p, tableEnd, offsetEncoding, vm, options);
            if (!landingX) break; p = landingX.next;
            const action = ehReadULEB(u8, p, tableEnd);
            if (!action) break; p = action.next;
            if (landingX.raw !== 0n) offsets.push(landingX.raw);
            void startX; void lengthX;
          }
          parsed = { explicitLpBase, offsets };
        } catch { parsed = null; }
        lsdaCache.set(e.lsda, parsed);
      }
      if (!parsed) continue;
      const lpBase = parsed.explicitLpBase != null ? parsed.explicitLpBase : e.functionStart;
      if (lpBase == null || lpBase < 0n || lpBase > MAX_U64) continue;
      for (const rawOffset of parsed.offsets) {
        workUnits++;
        if (out.size >= maxLandingPads || workUnits >= maxWork) break;
        if (rawOffset < 0n) continue;
        const lpAddr = lpBase + rawOffset;
        if (lpAddr < 0n || lpAddr > MAX_U64) continue;
        out.add(lpAddr);
      }
    }
    return Array.from(out).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /* ── DWARF .eh_frame ranges (authoritative function extents) ── */

  function ehReadULEB(u8, p, end) {
    let value = 0n, shift = 0n;
    for (let i = 0; i < 10 && p < end; i++, p++) {
      const b = u8[p];
      value |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return { value, next: p + 1 };
      shift += 7n;
    }
    return null;
  }

  function ehReadSLEB(u8, p, end) {
    let value = 0n, shift = 0n, b = 0;
    for (let i = 0; i < 10 && p < end; i++, p++) {
      b = u8[p];
      value |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if (!(b & 0x80)) {
        if (b & 0x40) value |= (-1n) << shift;
        if (value < -(1n << 63n) || value > (1n << 63n) - 1n) return null;
        return { value, next: p + 1 };
      }
    }
    return null;
  }

  function ehEncodedValue(dv, u8, p, end, encoding, sectionVM, options = {}) {
    if (encoding === 0xff) return { value: null, raw: 0n, next: p };
    const format = encoding & 0x0f;
    const application = encoding & 0x70;
    const indirect = !!(encoding & 0x80);
    const ptrBytes = options.pointerSize === 4 ? 4 : 8;
    if (application === 0x50) p = Math.ceil(p / ptrBytes) * ptrBytes;
    const field = sectionVM + BigInt(p);
    const span = (n) => p >= 0 && p + n <= end;
    let raw, next;
    if (format === 0x00) {
      if (!span(ptrBytes)) return null;
      // Darwin commonly uses DW_EH_PE_pcrel|DW_EH_PE_absptr.  In that
      // combination the pointer-width payload is a signed displacement.
      const signed = application !== 0;
      if (ptrBytes === 8) raw = signed ? dv.getBigInt64(p, true) : dv.getBigUint64(p, true);
      else raw = BigInt(signed ? dv.getInt32(p, true) : dv.getUint32(p, true));
      next = p + ptrBytes;
    } else if (format === 0x01) {
      const x = ehReadULEB(u8, p, end); if (!x) return null; raw = x.value; next = x.next;
    } else if (format === 0x02 || format === 0x0a) {
      if (!span(2)) return null;
      raw = BigInt(format === 0x0a ? dv.getInt16(p, true) : dv.getUint16(p, true)); next = p + 2;
    } else if (format === 0x03 || format === 0x0b) {
      if (!span(4)) return null;
      raw = BigInt(format === 0x0b ? dv.getInt32(p, true) : dv.getUint32(p, true)); next = p + 4;
    } else if (format === 0x04 || format === 0x0c) {
      if (!span(8)) return null;
      raw = format === 0x0c ? dv.getBigInt64(p, true) : dv.getBigUint64(p, true); next = p + 8;
    } else if (format === 0x09) {
      const x = ehReadSLEB(u8, p, end); if (!x) return null; raw = x.value; next = x.next;
    } else return null;

    let value = raw;
    if (application === 0x10) value += field;
    else if (application === 0x20) {
      if (options.textBase == null) return null;
      value += BigInt(options.textBase);
    } else if (application === 0x30) {
      if (options.dataBase == null) return null;
      value += BigInt(options.dataBase);
    } else if (application === 0x40) {
      if (options.functionBase == null) return null;
      value += BigInt(options.functionBase);
    } else if (application !== 0 && application !== 0x50) return null;
    // Resolving DW_EH_PE_indirect would require reading another Mach-O region.
    // A section-local parser must fail closed rather than invent a target.
    if (indirect) return null;
    return { value, raw, next };
  }

  function ehEncodedAdvance(u8, p, end, encoding, options = {}) {
    if (encoding === 0xff) return p;
    const format = encoding & 0x0f;
    const application = encoding & 0x70;
    if (application !== 0 && application !== 0x10 && application !== 0x20 &&
        application !== 0x30 && application !== 0x40 && application !== 0x50) return null;
    const ptrBytes = options.pointerSize === 4 ? 4 : 8;
    if (application === 0x50) p = Math.ceil(p / ptrBytes) * ptrBytes;
    if (format === 0x00) return p >= 0 && p + ptrBytes <= end ? p + ptrBytes : null;
    if (format === 0x01) { const x = ehReadULEB(u8, p, end); return x ? x.next : null; }
    if (format === 0x02 || format === 0x0a) return p >= 0 && p + 2 <= end ? p + 2 : null;
    if (format === 0x03 || format === 0x0b) return p >= 0 && p + 4 <= end ? p + 4 : null;
    if (format === 0x04 || format === 0x0c) return p >= 0 && p + 8 <= end ? p + 8 : null;
    if (format === 0x09) { const x = ehReadSLEB(u8, p, end); return x ? x.next : null; }
    return null;
  }

  function buildEhExecRangeIndex(ranges) {
    if (!Array.isArray(ranges) || ranges.length < 4) return null;
    const sorted = ranges.slice().sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
    const starts = new Array(sorted.length);
    const prefixMaxEnd = new Array(sorted.length);
    let maxEnd = null;
    for (let i = 0; i < sorted.length; i++) {
      starts[i] = sorted[i].start;
      if (maxEnd === null || sorted[i].end > maxEnd) maxEnd = sorted[i].end;
      prefixMaxEnd[i] = maxEnd;
    }
    return { sorted, starts, prefixMaxEnd };
  }

  function fdeInExecutableMapping(start, end, options, execIndex = null) {
    const align = options && options.align;
    if (align && align > 1n && (start % align) !== 0n) return false;
    const ranges = options && options.execRanges;
    if (!Array.isArray(ranges)) return true;
    if (execIndex) {
      const { sorted, starts, prefixMaxEnd } = execIndex;
      let lo = 0, hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (starts[mid] <= start) lo = mid + 1;
        else hi = mid;
      }
      const upper = lo;
      if (upper === 0) return false;
      lo = 0;
      hi = upper;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (prefixMaxEnd[mid] >= end) hi = mid;
        else lo = mid + 1;
      }
      for (let i = lo; i < upper; i++) {
        if (end <= sorted[i].end) return true;
      }
      return false;
    }
    return ranges.some((range) => range.start <= start && end <= range.end);
  }

  /**
   * Parse DWARF `.eh_frame` and return exact FDE [start,end) ranges.
   *
   * The FDE is link/runtime metadata: unlike a prologue signature its start and
   * extent are not guesses.  Malformed/unsupported CIEs are skipped locally so
   * one vendor-specific record cannot poison the rest of the section.
   */
  // REG-DISCOVERY-EH (tests/wasm-function-discovery.test.mjs): record
  // offsets belong to the whole section. CIE identities must survive a
  // window change. A full FDE can be arbitrarily long, but its two encoded
  // address fields occupy at most 27 bytes including pointer alignment.
  function frameRangesFromRecords(buf, vm, options, execIndex) {
    const records=options.records, width=options.pointerSize===4 ? 4:8;
    const cies=new Map(), out=[];
    const input=new Uint8Array(40*4096), view=new DataView(input.buffer);
    let count=0;
    function flush() {
      if (!count) return;
      const {values}=records(input.subarray(0,count*40),6,0,width,vm,options.textBase);
      for (let i=0;i<values.length;i+=2) {
        const start=values[i], end=values[i+1];
        if (fdeInExecutableMapping(start,end,options,execIndex)) out.push({start,end});
      }
      count=0;
    }
    for (let pos=0;pos+4<=buf.length;) {
      const size=Math.min(262144,buf.length-pos);
      const block=buf.subarray(pos,pos+size+2048);
      const {values,status}=records(block,5,size,width,vm+BigInt(pos),options.textBase,
        BigInt(buf.length-pos),BigInt(pos));
      for (let i=0;i<values.length;i+=2) {
        const descriptor=values[i+1];
        const offset=pos+Number(values[i]>>32n);
        if (descriptor<=255n) { cies.set(offset,Number(descriptor)); continue; }
        const cie=pos+Number(descriptor>>32n)-Number(descriptor&0xffffffffn);
        const enc=cies.get(cie);
        if (enc==null) continue;
        const len=Math.min(32,Number(values[i]&0xffffffffn)), k=count*40;
        view.setUint32(k,offset,true);
        input[k+4]=enc;
        input[k+5]=len;
        input.set(buf.subarray(offset,offset+len),k+8);
        if (++count===4096) flush();
      }
      if (!status) throw Object.assign(new Error('AUTO_WASM_REQUIRED: frame cursor'),{code:'AUTO_WASM_REQUIRED'});
      pos+=status;
    }
    flush();
    out.sort((a,b)=>a.start<b.start ? -1:a.start>b.start ? 1:a.end<b.end ? -1:a.end>b.end ? 1:0);
    return out;
  }

  function parseEhFrameRanges(buf, sectionVM, options = {}) {
    const out = [];
    if (!buf || buf.length < 8 || sectionVM == null) return out;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const cies = new Map();
    const vm = BigInt(sectionVM);
    const execIndex = buildEhExecRangeIndex(options && options.execRanges);
    if (typeof options.records==='function') return frameRangesFromRecords(buf,vm,options,execIndex);
    let p = 0;

    while (p + 4 <= buf.length) {
      const recordStart = p;
      let length = BigInt(dv.getUint32(p, true)); p += 4;
      if (length === 0n) continue;
      let dwarf64 = false, headerBytes = 4;
      if (length === 0xffffffffn) {
        if (p + 8 > buf.length) break;
        length = dv.getBigUint64(p, true); p += 8; dwarf64 = true; headerBytes = 12;
      }
      if (length <= 0n || length > BigInt(buf.length) || length > BigInt(Number.MAX_SAFE_INTEGER)) break;
      const bodyStart = recordStart + headerBytes;
      const recordEnd = bodyStart + Number(length);
      const idBytes = dwarf64 ? 8 : 4;
      if (bodyStart + idBytes > recordEnd || recordEnd > buf.length) break;
      const idField = bodyStart;
      const cieId = dwarf64 ? dv.getBigUint64(idField, true) : BigInt(dv.getUint32(idField, true));
      const content = idField + idBytes;

      if (cieId === 0n) {
        try {
          let q = content;
          if (q >= recordEnd) { p = recordEnd; continue; }
          const version = u8[q++];
          let augmentation = '';
          while (q < recordEnd && u8[q] !== 0 && augmentation.length < 64) augmentation += String.fromCharCode(u8[q++]);
          if (q >= recordEnd || u8[q] !== 0) { p = recordEnd; continue; }
          q++; // NUL
          // CIE version 4 inserts address_size and segment_selector_size
          // between the augmentation string and code_alignment_factor; in the
          // 32-bit format those two ubytes would otherwise be misread as the
          // code-align ULEB, derailing every FDE that references this CIE
          // (#5519).
          if (version >= 4) {
            if (q + 2 > recordEnd) { p = recordEnd; continue; }
            q += 2;
          }
          const codeAlign = ehReadULEB(u8, q, recordEnd); if (!codeAlign) { p = recordEnd; continue; } q = codeAlign.next;
          const dataAlign = ehReadSLEB(u8, q, recordEnd); if (!dataAlign) { p = recordEnd; continue; } q = dataAlign.next;
          if (version === 1) q++;
          else { const ra = ehReadULEB(u8, q, recordEnd); if (!ra) { p = recordEnd; continue; } q = ra.next; }
          let fdeEncoding = 0x00;
          if (augmentation.startsWith('z')) {
            const augLen = ehReadULEB(u8, q, recordEnd); if (!augLen) { p = recordEnd; continue; }
            q = augLen.next;
            const augEnd = q + Number(augLen.value);
            if (!Number.isSafeInteger(augEnd) || augEnd > recordEnd) { p = recordEnd; continue; }
            for (const ch of augmentation.slice(1)) {
              if (ch === 'L') { if (q >= augEnd) { fdeEncoding = null; break; } q++; }
              else if (ch === 'R') { if (q >= augEnd) { fdeEncoding = null; break; } fdeEncoding = u8[q++]; }
              else if (ch === 'P') {
                if (q >= augEnd) { fdeEncoding = null; break; }
                const enc = u8[q++];
                const nextQ = ehEncodedAdvance(u8, q, augEnd, enc, options);
                if (nextQ == null) { fdeEncoding = null; q = augEnd; break; }
                q = nextQ;
              } else if (ch !== 'S' && ch !== 'B') {
                // Unknown augmentation data has no self-describing size. The
                // outer z-length still lets us skip this CIE safely.
                fdeEncoding = null; q = augEnd; break;
              }
            }
          }
          if (fdeEncoding != null) cies.set(recordStart, { fdeEncoding });
        } catch { /* malformed CIE: keep scanning the next bounded record */ }
      } else {
        try {
          // In `.eh_frame`, the FDE CIE pointer is a backwards section offset
          // from the address of the CIE-pointer field itself.
          const cieOffset = Number(cieId);
          if (!Number.isSafeInteger(cieOffset) || cieOffset <= 0) { p = recordEnd; continue; }
          const cieStart = idField - cieOffset;
          const cie = cies.get(cieStart);
          if (!cie) { p = recordEnd; continue; }
          const startX = ehEncodedValue(dv, u8, content, recordEnd, cie.fdeEncoding, vm, options);
          if (!startX || startX.value == null) { p = recordEnd; continue; }
          // The address-range field uses the FDE encoding's representation but
          // not its relative/indirect application bits.
          const rangeEncoding = cie.fdeEncoding & 0x0f;
          const rangeX = ehEncodedValue(dv, u8, startX.next, recordEnd, rangeEncoding, vm, options);
          if (!rangeX || rangeX.raw <= 0n) { p = recordEnd; continue; }
          const start = startX.value, end = start + rangeX.raw;
          if (start >= 0n && end > start) {
            if (!fdeInExecutableMapping(start, end, options, execIndex)) { p = recordEnd; continue; }
            out.push({ start, end });
          }
        } catch { /* malformed FDE: fail closed */ }
      }
      p = recordEnd;
    }
    out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
    return out;
  }

  /* ── Objective-C method lists (authoritative function starts) ── */

  function objcMethodPointer(v, imageBase, arch = null, pointerFormat = null) {
    if (v === 0n) return null;
    const fmt = pointerFormat == null ? null : Number(pointerFormat);
    const isArm64eFmt = fmt === 1 || fmt === 7 || fmt === 9 || fmt === 10 || fmt === 12
      || (fmt == null && arch === 'arm64e');
    if (isArm64eFmt && v >= 0x0001000000000000n) {
      const auth = ((v >> 63n) & 1n) !== 0n;
      const bind = ((v >> 62n) & 1n) !== 0n;
      if (bind) return null;
      if (auth) return imageBase == null ? null : imageBase + (v & 0xffffffffn);
      const target = v & 0x7ffffffffffn;
      if (target === 0n) return null;
      if (fmt === 7 || fmt === 9 || fmt === 12) return imageBase == null ? null : imageBase + target;
      if (fmt === 1 || fmt === 10) return target;
      return (imageBase != null && target < imageBase) ? imageBase + target : target;
    }
    if (fmt === 2 || fmt === 6) {
      if (((v >> 63n) & 1n) !== 0n) return null;
      const target = v & 0xfffffffffn;
      if (target === 0n) return null;
      if (fmt === 6) return imageBase == null ? null : imageBase + target;
      return target;
    }
    if (imageBase != null && v < imageBase) return imageBase + v;
    if (v < 0x0001000000000000n) return v;
    const low = v & 0x0000000fffffffffn;
    if (low === 0n) return null;
    if (v & 0x8000000000000000n) return (imageBase == null || low >= imageBase) ? low : null;
    if (imageBase != null && low < imageBase) return imageBase + low;
    return low;
  }

  /*
   * Immutable per-authority-category interval indexes for
   * parseObjcMethodStarts() (#8798). Method validation checked selector/type/
   * IMP membership with a linear `some()` over every section for every field,
   * making exact Objective-C metadata recovery O(methods x regions) (a
   * structurally valid 16k-method / 48k-region shape stalled ~8.5s). Sorting
   * and merging each category into disjoint [lo,hi) intervals preserves the
   * exact union membership semantics (overlapping or touching regions merge;
   * membership never depends on enumeration order) while allowing binary
   * search. Built once per regions array and reused through a WeakMap so many
   * __objc_methlist sections inside one slice share one immutable index.
   */
  const OBJC_REGION_INDEX_CACHE = new WeakMap();

  function objcRegionIndex(regions) {
    if (regions && typeof regions === 'object' && !Array.isArray(regions)
      && Array.isArray(regions.exec) && Array.isArray(regions.selrefs)
      && Array.isArray(regions.selectorText) && Array.isArray(regions.typeText)) {
      return regions;
    }
    if (!Array.isArray(regions)) regions = [];
    const cached = OBJC_REGION_INDEX_CACHE.get(regions);
    if (cached) return cached;
    const build = (pred) => {
      const spans = [];
      for (const r of regions) {
        if (r && r.size > 0n && pred(r)) spans.push([BigInt(r.vmAddr), BigInt(r.vmAddr) + BigInt(r.size)]);
      }
      spans.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      const merged = [];
      for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last && span[0] <= last[1]) { if (span[1] > last[1]) last[1] = span[1]; continue; }
        merged.push(span);
      }
      return merged;
    };
    const index = {
      exec: build((r) => !!r.exec),
      selrefs: build((r) => r.section === '__objc_selrefs'),
      selectorText: build((r) => r.section === '__objc_methname' || r.section === '__cstring'),
      typeText: build((r) => r.section === '__objc_methtype' || r.section === '__cstring'),
    };
    if (regions.length) OBJC_REGION_INDEX_CACHE.set(regions, index);
    return index;
  }

  /**
   * Parse `__TEXT,__objc_methlist` and return implementation addresses.
   *
   * Unlike pointer-table guessing, a method-list entry has a runtime-defined
   * structure: selector, type encoding, and IMP.  We only accept a whole list
   * when every sampled address lands in the corresponding Mach-O section and
   * every IMP lands in executable code.  This makes the result authoritative
   * metadata evidence rather than a heuristic code pointer.
   */
   function parseObjcMethodStarts(buf, sectionVM, options = {}) {
     const out = new Set();
     if (!buf || buf.length < 20 || sectionVM == null) return attachTruncatedFlag([]);
     const resultLimit = boundedExpansionBudget(options.maxResults, OBJC_METHOD_STARTS_MAX, OBJC_METHOD_STARTS_MAX);
     const workLimit = boundedExpansionBudget(options.maxWork, OBJC_METHOD_STARTS_MAX, OBJC_METHOD_STARTS_MAX);
     const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
     const finish = (truncationReason) => {
       const list = Array.from(out).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
       const arr = attachTruncatedFlag(list);
       if (truncationReason) markTruncated(arr, truncationReason);
       return arr;
     };
     let work = 0;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const regions = Array.isArray(options.regions) ? options.regions : [];
    const index = objcRegionIndex(options.regionIndex || regions);
    const imageBase = options.imageBase == null ? null : BigInt(options.imageBase);
    const arch = options.architecture || 'arm64';
    const is32 = options.pointerBits === 32 || options.bits === 32
      || arch === 'arm64_32' || arch === 'arm' || arch === 'armv7' || arch === 'armv7s' || arch === 'armv7k'
      || arch === 'x86' || arch === 'i386' || arch === 'ppc';
    const ptrSize = is32 ? 4 : 8;
    const minNonRelativeStride = ptrSize * 3;
    const isArm32 = isArm32Architecture(arch);
    const align = instructionAlignment(arch);
    const inside = (addr, rs) => {
      /* #8798: the authority sets are sorted disjoint interval lists, so an
       * address membership check is a binary search instead of a linear
       * `some()` over every section. Validation is O(methods x log regions)
       * rather than O(methods x regions). */
      if (addr == null || rs.length === 0) return false;
      let lo = 0, hi = rs.length - 1, found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (rs[mid][0] <= addr) { found = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return found >= 0 && addr < rs[found][1];
    };
     const i32 = (p) => BigInt(dv.getInt32(p, true));
     const u32 = (p) => BigInt(dv.getUint32(p, true));
     const u64 = (p) => dv.getBigUint64(p, true);
     const vm = BigInt(sectionVM);

     if (typeof options.records==='function') {
       // #8798, #8811: keep typed regions distinct from the looser exact
       // list collector. A header may consume 20,000 entries of 256 bytes.
       const lists=[index.selectorText,index.selrefs,index.typeText,index.exec];
       const total=lists.reduce((sum,list)=>sum+list.length,0);
       if (total>150000) throw Object.assign(new Error('AUTO_WASM_REQUIRED: objc regions'),{code:'AUTO_WASM_REQUIRED'});
       const table=new Uint8Array(24+16*total), view=new DataView(table.buffer);
       view.setUint32(0,(is32?1:0)|(align===4n?2:0)|(isArm32?4:0)|(arch==='arm64e'?8:0),true);
       let k=24;
       for (const [i,list] of lists.entries()) {
         view.setUint32(8+4*i,list.length,true);
         for (const [lo,hi] of list) {
           if (lo<0n || hi>1n<<64n || lo>=hi) throw Object.assign(new Error('AUTO_WASM_REQUIRED: objc span'),{code:'AUTO_WASM_REQUIRED'});
           view.setBigUint64(k,lo,true);
           view.setBigUint64(k+8,hi-1n,true);
           k+=16;
         }
       }
       for (let p=0;p+8<=buf.length;) {
         if (shouldCancel && shouldCancel()) return finish('cancelled');
         const size=Math.min(262144,buf.length-p);
         const block=buf.subarray(p,p+size+8+20000*256);
         const bytes=new Uint8Array(block.length+table.length);
         view.setUint32(4,size,true);
         bytes.set(block);
         bytes.set(table,block.length);
         const batch=options.records(bytes,4,block.length,workLimit-work,vm+BigInt(p),imageBase);
         for (const address of batch.values) {
           if (out.size>=resultLimit) return finish('result-limit');
           out.add(address);
         }
         if (batch.status===0xffffffff) return finish('work-limit');
         if (!batch.status) throw Object.assign(new Error('AUTO_WASM_REQUIRED: objc cursor'),{code:'AUTO_WASM_REQUIRED'});
         work+=batch.charged;
         p+=batch.status;
       }
       return finish(null);
     }
     for (let p = 0; p + 8 <= buf.length; p += 4) {
       if (shouldCancel && shouldCancel()) return finish('cancelled');
       if (++work > workLimit) return finish('work-limit');
       const raw = dv.getUint32(p, true);
       const count = dv.getUint32(p + 4, true);
       if (!count || count > 20000) continue;
       const relative = !!(raw & 0x80000000);
       const directSelector = !!(raw & 0x40000000);
       const stride = raw & 0xfffc;
       if (relative ? (stride < 12 || stride > 256) : (stride < minNonRelativeStride || stride > 256)) continue;
       const bytes = 8 + count * stride;
       if (!Number.isSafeInteger(bytes) || p + bytes > buf.length) continue;

       const imps = [];
       let valid = true;
       for (let i = 0; i < count; i++) {
         work++;
         if (work > workLimit || (shouldCancel && shouldCancel())) {
           return finish(work > workLimit ? 'work-limit' : 'cancelled');
         }
         const q = p + 8 + i * stride;
         const entry = vm + BigInt(q);
         let nameAddr, typeAddr, imp;
         if (relative) {
           nameAddr = entry + i32(q);
           typeAddr = entry + 4n + i32(q + 4);
           imp = entry + 8n + i32(q + 8);
           const nameRanges = directSelector ? index.selectorText : index.selrefs;
           if (!inside(nameAddr, nameRanges)) { valid = false; break; }
         } else {
           const readPtr = is32 ? u32 : u64;
           const pointerFormat = options.pointerFormat ?? options.pointer_format ?? null;
           nameAddr = objcMethodPointer(readPtr(q), imageBase, arch, pointerFormat);
           typeAddr = objcMethodPointer(readPtr(q + ptrSize), imageBase, arch, pointerFormat);
           imp = objcMethodPointer(readPtr(q + ptrSize * 2), imageBase, arch, pointerFormat);
           if (!inside(nameAddr, index.selectorText)) { valid = false; break; }
         }
         const normalizedImp = isArm32 && imp != null ? (imp & ~1n) : imp;
         if (!inside(typeAddr, index.typeText) || !inside(normalizedImp, index.exec) || (normalizedImp % align) !== 0n) {
           valid = false; break;
         }
         imps.push(normalizedImp);
       }
       if (valid) {
         for (const imp of imps) {
           if (out.size >= resultLimit) return finish('result-limit');
           out.add(imp);
         }
         /* Dedicated method lists are packed consecutively/aligned. Skip past the
          * body we just validated so entry payload cannot be reinterpreted as
          * fresh overlapping list headers — the same invariant
          * worker-legacy.js::objcMethodImplementationStarts() enforces (#8811).
          * Without the skip a periodic byte pattern forged thousands of extra
          * exact IMPs and made the walk quadratic in the accepted payload. */
         p += bytes - 4;
       }
     }
     return finish(null);
   }

  /* ── 間接シンボル（__stubs / __got の名前） ───────────── */

  /**
   * スタブや GOT の各エントリに、参照している関数名を割り当てる。
   * これがあると「_printf を呼んでいる」と読めるようになる。
   */
  function stubSymbols(info, indirectBuf, sym) {
    const out = symbolRows(sym);
    if (!indirectBuf || !indirectBuf.length || !sym) return out;
    const dv = new DataView(indirectBuf.buffer, indirectBuf.byteOffset, indirectBuf.byteLength);
    const total = Math.floor(indirectBuf.length / 4);
    const pointerSize = info.pointerBits === 32 ? 4 : 8;
    /*
     * Several stub/pointer sections may reuse the same reserved1 indirect-symbol
     * window (or describe overlapping ranges), and each section expanded that
     * window independently with only a per-section bound, so a small indirect
     * table multiplied by section count into millions of objects before
     * analyzeSlice() could sort/dedup them (#8800). Validate each section's
     * indirect interval against the loaded table and charge one shared
     * STUB_SYMBOLS_MAX budget across all sections before materializing a
     * mapping, marking the result truncated rather than over-allocating.
     */
    for (const seg of info.segments) {
      if (seg.validMapping === false) continue;
      for (const sec of seg.sections) {
        if (sec.validMapping === false) continue;
        if (!sec.stubs && !sec.pointers) continue;
        const entSize = sec.stubs ? sec.reserved2 : pointerSize;
        if (!Number.isSafeInteger(entSize) || entSize <= 0) continue;
        if (!Number.isSafeInteger(sec.reserved1) || sec.reserved1 < 0 || sec.reserved1 >= total) continue;
        const remaining = total - sec.reserved1;
        const maxEntriesBig = sec.size > 0n ? (sec.size / BigInt(entSize)) : 0n;
        const count = maxEntriesBig >= BigInt(remaining) ? remaining : Number(maxEntriesBig);
        const entSizeBig = BigInt(entSize);
        for (let i = 0; i < count; i++) {
          const idx = sec.reserved1 + i;
          if (idx >= total) break;
          const symIdx = dv.getUint32(idx * 4, true);
          if (symIdx & (INDIRECT_SYMBOL_LOCAL | INDIRECT_SYMBOL_ABS)) continue;
          const name = sym.names[symIdx];
          if (!name) continue;
          if (out.length >= STUB_SYMBOLS_MAX) return markTruncated(out, 'result-limit');
          out.push({ addr: sec.addr + BigInt(i) * entSizeBig, name, stub: !!sec.stubs });
        }
      }
    }
    return out;
  }

  /**
   * Parse Mach-O section relocation entries (8 bytes each).
   * Resolves r_extern === 1 via rawSymbolNames[r_symbolnum] (including N_UNDF)
   * and r_extern === 0 via 1-based sections[r_symbolnum - 1].name.
   */
  function isArm64RelocArchitecture(archOrOpts, is64) {
    if (typeof archOrOpts === 'number') {
      return archOrOpts === CPU_TYPE_ARM64 || archOrOpts === CPU_TYPE_ARM64_32;
    }
    if (typeof archOrOpts === 'string') {
      const a = archOrOpts.toLowerCase();
      return a === 'arm64' || a === 'arm64e' || a === 'arm64_32';
    }
    if (archOrOpts && typeof archOrOpts === 'object') {
      if (typeof archOrOpts.isArm64 === 'boolean') return archOrOpts.isArm64;
      if (archOrOpts.cputype != null) {
        return archOrOpts.cputype === CPU_TYPE_ARM64 || archOrOpts.cputype === CPU_TYPE_ARM64_32;
      }
      if (typeof archOrOpts.architecture === 'string' && archOrOpts.architecture.length > 0) {
        const a = archOrOpts.architecture.toLowerCase();
        return a === 'arm64' || a === 'arm64e' || a === 'arm64_32';
      }
    }
    return Boolean(is64);
  }

  function parseSectionRelocations(relocBytes, section, rawSymbolNames = [], sections = [], is64 = true, archOrOpts = null) {
    const out = attachTruncatedFlag([]);
    if (!relocBytes || !section) return out;
    const u8 = relocBytes instanceof Uint8Array
      ? relocBytes
      : (relocBytes instanceof ArrayBuffer ? new Uint8Array(relocBytes) : null);
    if (!u8 || u8.byteLength < 8) return out;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const totalEntries = Math.floor(u8.byteLength / 8);
    const count = Math.min(totalEntries, MAX_SECTION_RELOCS);
    if (totalEntries > MAX_SECTION_RELOCS) markTruncated(out, 'relocation-budget');
    const baseAddr = typeof section.addr === 'bigint' ? section.addr : BigInt(section.addr ?? section.address ?? 0);
    const secName = section.name || '';
    const secSeg = section.segment || '';
    const isArm64 = isArm64RelocArchitecture(archOrOpts, is64);
    for (let i = 0; i < count; i++) {
      const p = i * 8;
      const rawAddrU32 = dv.getUint32(p, true);
      // 32-bit scattered relocation entries set bit 31 (R_SCATTERED).
      if (!is64 && (rawAddrU32 & 0x80000000) !== 0) continue;
      const rAddress = dv.getInt32(p, true);
      if (rAddress < 0) continue;
      const rInfo = dv.getUint32(p + 4, true);
      const symbolIndex = rInfo & 0xffffff;
      const pcrel = !!((rInfo >>> 24) & 1);
      const length = (rInfo >>> 25) & 3;
      const extern = !!((rInfo >>> 27) & 1);
      const type = (rInfo >>> 28) & 0xf;
      const isAddend = isArm64 && type === 10 && !extern;
      const addend = isAddend
        ? ((symbolIndex & 0x800000) ? (symbolIndex - 0x1000000) : symbolIndex)
        : 0;
      let symbol = null;
      if (isAddend) {
        symbol = null;
      } else if (extern) {
        const name = Array.isArray(rawSymbolNames) ? rawSymbolNames[symbolIndex] : null;
        symbol = typeof name === 'string' && name.length > 0 ? name : null;
      } else if (symbolIndex >= 1 && Array.isArray(sections)) {
        const target = sections[symbolIndex - 1];
        if (target) {
          const tName = target.name || '';
          const tSeg = target.segment || '';
          symbol = tSeg && tName ? `${tSeg},${tName}` : (tName || null);
        }
      }
      out.push({
        address: baseAddr + BigInt(rAddress),
        section: secName,
        segment: secSeg,
        type,
        extern,
        symbolIndex,
        symbol,
        ...(isAddend ? { isAddend: true, addend } : {}),
        pcrel,
        length,
      });
    }
    return out;
  }

  root.MachO = {
    detect, parseFat, parseFatDetailed, parseSlice, regionsFrom, cpuName,
    parseSymbols, definedSymbols, parseSectionRelocations, parseFunctionStarts, parseDataInCode, parseUnwindStarts, parseUnwindLsdaEntries, parseLsdaLandingPads, parseEhFrameRanges, parseObjcMethodStarts, stubSymbols,
    CPU_TYPE_ARM64, CPU_TYPE_ARM64_32,
  };
})(typeof self !== 'undefined' ? self : globalThis);