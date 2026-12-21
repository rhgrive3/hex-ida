// @ts-check
// Display-only projections for linked, little-endian ARM64 ELF. Do not
// publish these inferred source types as re-executable prototypes.
import { scanLineCodeState } from './wasm-user-overlay.js';

// REG-ELF-O0-SLOTS (#10101). A single stack epoch can have both negative
// indexes from the top and positive indexes from an alias at the bottom.
// Scalarize all uses together or none: a pointer escape, partial overlap,
// or dynamic subscript requires the real byte backing.
export function displayStackSlots(code) {
  if (!code.includes('stack_frame[') || code.length > 65536) return code;
  const rows = code.split('\n');
  const decl = rows.findIndex(l => /^    uint8_t stack_frame\[\d{1,4}\];$/.test(l));
  if (decl < 0 || /\bframe_m\d+\b/.test(code)) return code;
  const size = Number(rows[decl].match(/\d+(?=\])/)[0]);
  const aliasRow = rows.findIndex(l => /^    v\d+ = stack_frame;$/.test(l));
  const alias = aliasRow > decl ? rows[aliasRow].trim().split(' ')[0] : null;
  const aliasDecl = alias && rows.indexOf('    void *' + alias + ';');
  if (alias && (aliasDecl < 0 || aliasDecl >= aliasRow)) return code;
  const leftover = new RegExp('\\b(?:stack_frame' + (alias ? '|' + alias : '') + ')\\b');
  const slots = new Map();
  let failed = false, comment = false;
  function slot(bits, offset, signed, pointer) {
    const width = Number(bits) / 8;
    if (offset < 0 || offset + width > size || offset % width || slots.size > 128) failed = true;
    const name = 'frame_m' + (size - offset);
    if (slots.has(offset) && slots.get(offset).width !== width) failed = true;
    slots.set(offset, { name, width });
    if (pointer) return '((uint' + pointer + '_t *)' + name + ')';
    return signed ? '((int' + bits + '_t)' + name + ')' : name;
  }
  for (let i = 0; i < rows.length; ++i) {
    const line = rows[i];
    const state = scanLineCodeState(line, comment);
    comment = state.nextInBlockComment;
    if (i === decl || (alias && (i === aliasRow || i === aliasDecl))) continue;
    if (!leftover.test(line)) continue;
    if (i < decl || line.includes('&stack_frame') || /["'\\]|\/\*/.test(line)) return code;
    const body = line.split('//')[0];
    if ([...body].some((ch, j) => !state.mask[j] && ch.trim())) return code;
    let out = body.replace(/\(\((u?)int(8|16|32|64)_t \*\)\(stack_frame \+ (\d+)\)\)\[(-?\d+)\]/g,
      (_, u, bits, top, index) => slot(bits, Number(top) + Number(index)*Number(bits)/8, !u));
    out = out.replace(/\*\(uint(8|16|32|64)_t \*\*\)\(\(uint64_t\)\(stack_frame \+ (\d+)\) - (\d+)\)/g,
      (_, ptr, top, off) => slot(64, Number(top)-Number(off), false, ptr));
    if (alias && i > aliasRow) {
      out = out.replace(/\(\((u?)int(8|16|32|64)_t \*\)(v\d+)\)\[(\d+)\]/g,
        (match, u, bits, base, index) => base === alias ? slot(bits, Number(index)*Number(bits)/8, !u) : match);
    }
    if (failed || leftover.test(out) || /&\s*frame_m|\(\(int\d+_t\)frame_m\d+\)\s*=(?!=)/.test(out)) return code;
    rows[i] = out + line.slice(body.length);
  }
  const sorted = [...slots].sort(([a],[b]) => a-b);
  if (!sorted.length || sorted.some(([off, s], i) => sorted[i+1] && off+s.width > sorted[i+1][0])) return code;
  if (alias) rows[aliasRow] = rows[aliasDecl] = '';
  rows[decl] = sorted.map(([, s]) => '    uint' + s.width*8 + '_t ' + s.name + ';').join('\n');
  return rows.join('\n');
}

// REG-ELF-RET-LOW (#10101). Only skip scalar FMOV immediates, which
// cannot clobber X0. The caller must bound word() to its own instructions.
export function signedLowReturnWidth(word) {
  let offset = 1;
  while (offset <= 2 && (word(offset) & 0xffe01fe0) === 0x1e201000) ++offset;
  const add = word(offset) & 0xfffffc00;
  return add === 0x0b20a000 ? 16 : add === 0x0b208000 ? 8 : 0;
}

// REG-ELF-RET-LOW (#10101). RET preserves X0. A signed low-byte or
// low-half use at *every indexed direct call* explains the observed ABI,
// but cannot establish a source prototype. Keep the full register value.
export function displayRetX0(code, addr, name, functions, sites, word, target, callers) {
  const empty = 'void ' + name + '(uint64_t a1)\n{\n}';
  if (!/^[A-Za-z_]\w*$/.test(name) || !code.endsWith('\n'+empty+'\n') ||
      word(addr) !== 0xd65f03c0 || functions.find(f => f.start === addr)?.size !== 4 ||
      !sites?.length || sites.length > 64) return code;
  let bits;
  for (const {site, caller} of sites) {
    // Stripped ARM64 (#10101): an indexed BL can have a null owner
    // even when the graph records its caller. Require an unambiguous
    // containing range and the graph edge before reading the next word.
    const owners = functions.filter(f => f.start <= site && site < f.end);
    const [fn] = owners;
    if (owners.length !== 1 || (caller == null
      ? !callers?.has(fn.start) : fn.start !== caller)) return code;
    if (word(site) >>> 26 !== 0x25 || target(site) !== addr) return code;
    const width = signedLowReturnWidth(offset => {
      const pc = site + BigInt(offset) * 4n;
      return pc + 4n <= fn.end ? word(pc) : null;
    });
    if (!width || (bits && bits !== width)) return code;
    bits = width;
  }
  return code.slice(0, -empty.length-1) + 'uint64_t ' + name + '(uint64_t a1)\n{\n' +
    '    return a1; // X0 preserved, caller reads signed low ' + bits + ' bits\n}\n';
}

// REG-ELF-O0-GLOBAL (#10101). Only fold generated uint32_t page arrays
// into an independently materialized, named scalar at the exact address.
export function displayGlobalSlots(code, image) {
  if (!code.includes('__hex_global_') || !code.includes('named global storage')) return code;
  const aliases = new Map();
  for (const [, name, hex] of code.matchAll(/^extern uint32 (\w+); \/\* hex: named global storage at 0x([a-fA-F\d]{1,16}) \*\/$/gm)) {
    if (aliases.size >= 32) return code;
    const addr = BigInt('0x' + hex);
    const symbols = image.symbols.filter(s => s.defined && s.address === addr && s.kind === 'object');
    const [s] = symbols;
    if (symbols.length !== 1 || s.name !== name || s.kind !== 'object' || s.size !== 4n || addr % 4n) continue;
    const base = (addr & ~4095n).toString(16).toUpperCase();
    const array = 'global_' + base;
    const buffer = '__hex_' + array + '_buf';
    if (!code.includes('\nstatic uint32_t ' + buffer + '[1024] = {0};\n#define ' + array + ' ' + buffer + '\n')) continue;
    aliases.set(array + '[' + ((addr & 4095n)/4n) + ']', name);
  }
  if (!aliases.size) return code;
  let comment = false;
  return code.split('\n').map(line => {
    const state = scanLineCodeState(line, comment);
    comment = state.nextInBlockComment;
    return line.replace(/\bglobal_[0-9A-F]+\[\d{1,4}\]/g, (key, at) =>
      state.mask[at] && aliases.has(key) ? aliases.get(key) : key);
  }).join('\n');
}

// REG-ELF-O0-SAVE (#10101). The fallback renderer may use two
// uninitialized W temporaries for STP X29,X30. Keep both stores and
// describe their actual register sources, including the stack offsets.
export function displayFrameSave(code, lines, word) {
  if (!code.includes('stack_buf[') || !Array.isArray(lines)) return code;
  const array = /^    uint64 stack_buf\[(\d+)\] = \{0\}; \/\/ \[sp\+0x([\dA-Fa-f]+)\]$/m.exec(code);
  const pair = /^    stack_buf\[(\d+)\] = (t\d+);\n    stack_buf\[(\d+)\] = (t\d+);$/m.exec(code);
  if (!array || !pair || +pair[3] !== +pair[1]+1 || +pair[3] >= +array[1] || pair[2] === pair[4]) return code;
  const index = lines.findIndex(l => l.kind === 'stmt' && l.text === pair[0].split('\n')[0].trim());
  const row = lines[index];
  if (!row || row.addr == null || lines[index+1]?.addr !== row.addr ||
      lines[index+1].text !== pair[0].split('\n')[1].trim()) return code;
  const op = word(row.addr);
  const displacement = (op << 10 >> 25) * 8;
  if (((op & 0xffc07fff) >>> 0) !== 0xa9007bfd ||
      displacement !== parseInt(array[2],16) + 8*Number(pair[1])) return code;
  const prefix = '    uint32_t ' + pair[2] + ', ' + pair[4] + ', ';
  if (!code.includes('\n'+prefix) || [pair[2], pair[4]].some(t =>
      code.match(new RegExp('\\b'+t+'\\b','g'))?.length !== 2)) return code;
  return code.replace(prefix, '    uint32_t ').replace(pair[0],
    '    stack_buf['+pair[1]+'] = X29; // saved frame pointer\n' +
    '    stack_buf['+pair[3]+'] = X30; // saved link register');
}

// REG-ELF-ENTRY-DATA (tests/hex-ida-mcp.test.mjs): stripping the C
// prelude removed the initializer of &global_2001A0 and the last word
// copied to stack_buf. Show the mapped words, never the 512-slot backing
// or its zero padding. These are storage units, not an inferred C type.
export function displayReadonlyWords(code, raw, { image, bytes }) {
  if (!code.includes('global_') || code.length > 65536 || raw.length > 131072 ||
      image?.format !== 'elf' || image.arch !== 'arm64' || image.bits !== 64 ||
      image.endian !== 'little' || image.metadata.type !== 2 || image.relocations.length ||
      image.metadata.programDynamicPartial || image.metadata.elfMetadata?.complete === false) return code;
  const sections = image.sections.filter(s => s.name === '.rodata');
  const [s] = sections;
  if (sections.length !== 1 || s.source !== 'section-header' || s.type !== 1 ||
      !s.perms.read || s.perms.write || s.perms.execute || s.fileSize !== s.size ||
      s.fileOffset + s.size > BigInt(bytes.length)) return code;
  const end = s.address + s.size;
  const overlap = r => r.address < end && s.address < r.address + r.size;
  if (image.sections.some(r => r !== s && r.perms.read && overlap(r))) return code;
  const loads = image.segments.filter(r => r.source === 'PT_LOAD' && overlap(r));
  const [seg] = loads;
  if (loads.length !== 1 || !seg.perms.read || seg.perms.write || seg.perms.execute ||
      s.address < seg.address || end > seg.address + seg.fileSize ||
      seg.fileOffset + s.address - seg.address !== s.fileOffset) return code;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const prelude = raw.split('\n{\n', 1)[0];
  const declarations = [];
  let inComment = false;
  const masked = code.split('\n').map(line => {
    const { mask, nextInBlockComment } = scanLineCodeState(line, inComment);
    inComment = nextInBlockComment;
    return line.split('').map((c, i) => mask[i] ? c : ' ').join('');
  }).join('\n');
  const offsets = [];
  const seen = new Set();
  const storage = /^static uint64 (__hex_)?(global_([A-F0-9]{1,16}))(_buf\[512\])? = (.+);$/gm;
  for (const [, prefix, name, hex, suffix, value] of prelude.matchAll(storage)) {
    const address = BigInt('0x' + hex);
    const span = end - address;
    if (prefix && !prelude.includes('\n#define ' + name + ' (__hex_' + name + '_buf[0])\n')) continue;
    if (!!prefix !== !!suffix || address < s.address || address % 4n || span < 4n || span > 64n ||
        span % 4n || (!prefix && span !== 4n) || !code.includes(name)) continue;
    if (seen.has(name) || seen.size >= 8) return code;
    seen.add(name);
    const words = [];
    for (let off = 0n; off < span; off += 4n) {
      words.push(view.getUint32(Number(s.fileOffset + address - s.address) + Number(off), true));
    }
    // Every emitted 64-bit slot must match, including the last padded half.
    const slots = prefix && value.startsWith('{ ') && value.endsWith(' }')
      ? value.slice(2, -2).split(', ') : [value];
    if (slots.length !== Math.ceil(words.length / 2) || slots.some((v, i) =>
      !/^0x[0-9a-fA-F]{1,16}ULL$/.test(v) ||
      BigInt(v.slice(0, -3)) !== (BigInt(words[i*2]) | (BigInt(words[i*2+1] ?? 0) << 32n)))) continue;
    const refs = [...code.matchAll(new RegExp('\\b' + name + '\\b', 'g'))];
    if (!refs.length || refs.some(m => {
      const at = m.index;
      if (!masked.startsWith(name, at)) return true;
      const before = masked.slice(Math.max(0, at - 80), at);
      return prefix ? !/\b[A-Za-z_]\w*\(&$/.test(before) || !/^[,)]/.test(masked.slice(at + name.length))
        : !/\(\(unsigned int \*\)stack_buf\)\[\d+\] = $/.test(before);
    })) continue;
    if (prefix) {
      for (const m of refs) offsets.push(m.index - 1);
      declarations.push('static const uint32_t ' + name + '[] = { ' + words.join(', ') + ' };');
    } else {
      declarations.push('static const uint32_t ' + name + ' = ' + words[0] + ';');
    }
  }
  for (const at of offsets.sort((a, b) => b - a)) code = code.slice(0, at) + code.slice(at + 1);
  return declarations.length ? declarations.join('\n') + '\n' + code : code;
}

// REG-ELF-O0-STACK-ADDRESS: t3 = (uintptr_t)stack_buf became an implicit
// pointer-to-integer assignment. Restore only a copy present in the original
// C with the same integer spill, within a single function and stack epoch.
// Regression in tests/hex-ida-mcp.test.mjs.
export function restoreStackAddress(code, raw) {
  if (!code.includes(' = stack_buf;') || !raw.includes(' = (uintptr_t)stack_buf;') ||
      code.length > 65536 || raw.length > 131072) return code;
  const copy = /^    ([vt]\d+) = stack_buf;$/m.exec(code);
  if (!copy || !raw.includes('\n    ' + copy[1] + ' = (uintptr_t)stack_buf;\n')) return code;
  const before = code.slice(0, copy.index);
  const start = before.indexOf('\n{\n');
  if (start < 0 || /[{}]/.test(before.slice(start + 3).replaceAll(' = {0};', ';')) ||
      !before.includes('\n    unsigned __int64 ' + copy[1] + ' = 0; // [sp+') ||
      !/^    unsigned __int64 stack_buf\[\d+\] = \{0\}; \/\/ \[sp\+/m.test(before) ||
      /\/\*|\\\n/.test(before.slice(start))) return code;
  return code.slice(0, copy.index) + copy[0].replace('stack_buf', '(uintptr_t)stack_buf') +
    code.slice(copy.index + copy[0].length);
}
