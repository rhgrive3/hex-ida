// PR #9993 lane C2 replay for ledger rows 21, 22, 23 (B4/B6/B8 til_engine.cpp).
//
// Blobs come from the production JS compiler (js/analysis/types/core/til-binary-compiler.js
// compileTil1); they are mounted and queried by the production native C++ TIL engine
// (cpp/src/analysis/til_engine.cpp linked with every native cpp/src unit, as the native runner does).
//   rows 21/22: ExtChunk struct/union sizes and member counts above the 8-bit `bits` field,
//               scalar kinds ignore layouts, kind >= 7 rejected, ExtChunk payload bounds and
//               names validated, pack tid_base upper bound;
//   row 23:     slot-first lookup with Darwin mangled-prefix normalization (__Z, ___Z, _$s).
//
// Usage: node docs/audit/repro-pr-9993-c2-til.mjs [--til-src <til_engine.cpp>]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileTil1, fnv1a32 } from '../../js/analysis/types/core/til-binary-compiler.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const ti = argv.indexOf('--til-src');
const TIL_SRC = ti >= 0 ? path.resolve(argv[ti + 1]) : path.join(ROOT, 'cpp/src/analysis/til_engine.cpp');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pr9993-c2-til-'));

const hexType = (tid, ptr = 0, cnst = 0, kind = 0) => ((tid & 0xffff) | ((ptr & 7) << 16) | ((cnst ? 1 : 0) << 19) | ((kind & 7) << 21)) >>> 0;
const I32 = hexType(0x0007), U64 = hexType(0x000a), PTR = hexType(0x0003, 1, 1);

const core = compileTil1({
  isCore: true,
  localTidRelative: false,
  functions: [
    { name: '_Z3fooi', retHexType: I32, paramHexTypes: [I32] },
    { name: '$s4Demo1fyyF', retHexType: I32, paramHexTypes: [] },
    { name: '_puts', retHexType: I32, paramHexTypes: [PTR] },
  ],
  types: [
    { tid: 0x0040, name: 'CGRect', kind: 1, bits: 256 },
    { tid: 0x0041, name: 'Pair', kind: 1, bits: 64 },
    { tid: 0x0042, name: 'Scalar32', kind: 0, bits: 32 },
    { tid: 0x0043, name: 'BigUnion', kind: 5, bits: 0, byteSize: 40 },
    { tid: 0x0044, name: 'Color', kind: 0, bits: 32, qualifiers: 4 },
  ],
  structLayouts: [
    { tid: 0x0041, totalSize: 8, members: [{ name: 'a', offset: 0, size: 4, hexType: I32 }, { name: 'b', offset: 4, size: 4, hexType: I32 }] },
    { tid: 0x0042, totalSize: 99, members: [{ name: 'x', offset: 0, size: 4, hexType: I32 }] },
  ],
  enums: [{ tid: 0x0044, items: [{ name: 'Red', value: 1 }, { name: 'Blue', value: 2 }] }],
});
const user = compileTil1({
  isCore: false,
  localTidRelative: true,
  functions: [
    { name: '_Z3fooi', retHexType: U64, paramHexTypes: [I32] },
    { name: 'puts', retHexType: U64, paramHexTypes: [PTR] },
  ],
  types: [{ tid: 0x6010, name: 'UserStruct', kind: 1, bits: 64 }],
});

const reseal = (b) => { const v = new DataView(b.buffer, b.byteOffset, b.byteLength); v.setUint32(0x20, fnv1a32(b, 0x20, 0x24), true); return b; };
const u32 = (b, o) => new DataView(b.buffer, b.byteOffset).getUint32(o, true);
const mutate = (src, fn) => { const b = Uint8Array.from(src); fn(new DataView(b.buffer), b); return reseal(b); };
const typeDescOff = (b) => 0x228 + u32(b, 8) * 12 + u32(b, 12) * 12;
const extOff = (b) => u32(b, 0x1c);
const malformed = {
  kind7: mutate(core, (v, b) => v.setUint16(typeDescOff(b) + 12, 7, true)),
  kind65535: mutate(core, (v, b) => v.setUint16(typeDescOff(b), 0xffff, true)),
  layoutMembersPastEnd: mutate(core, (v, b) => { const e = extOff(b); const enums = v.getUint32(e, true); v.setUint32(e + 8 + enums * 8 + 8, b.length, true); }),
  layoutMemberCountHuge: mutate(core, (v, b) => { const e = extOff(b); const enums = v.getUint32(e, true); v.setUint16(e + 8 + enums * 8 + 2, 0xffff, true); }),
  enumItemsPastEnd: mutate(core, (v, b) => { const e = extOff(b); v.setUint32(e + 8 + 4, 0xfffffff0, true); }),
  enumItemNameOutOfPool: mutate(core, (v, b) => { const e = extOff(b); const rel = v.getUint32(e + 8 + 4, true); v.setUint32(e + rel + 8, 0x7fffffff, true); }),
  layoutCountHuge: mutate(core, (v, b) => { const e = extOff(b); v.setUint32(e + 4, 0x40000000, true); }),
};

const DRIVER = String.raw`
#include "hex_type_system.hpp"
#include "analysis/til_engine.hpp"
#include <cstdio>
#include <cstdlib>
#include <vector>
static std::vector<uint8_t> rd(const char* p) { FILE* f = std::fopen(p, "rb"); std::vector<uint8_t> v;
  int c; while ((c = std::fgetc(f)) != EOF) v.push_back(static_cast<uint8_t>(c)); std::fclose(f); return v; }
static void type_line(uint16_t tid) {
  HexTypeRecord r{}; HexTypeRecord q{};
  const int st = hex_til_lookup_type(tid, &r);
  const bool ok2 = hex::til::lookup_type(tid, &q);
  std::printf("type %04x %d %u %u %u %d %u %u\n", tid, st, r.byte_size, r.member_count, r.kind, ok2 ? 1 : 0, q.byte_size, q.member_count);
}
static void sym_line(const char* s, uint32_t mask, uint32_t flags) {
  HexTilSigRecord64 r{}; uint32_t n = 0; while (s[n]) ++n;
  const int st = hex_til_lookup_symbol(reinterpret_cast<const uint8_t*>(s), n, mask, flags, &r);
  HexTilSigRecord64 q{};
  const bool ok2 = hex::til::lookup_symbol(s, n, &q, mask, flags);
  std::printf("sym %s %u %u %d %u %u %d %u\n", s, mask, flags, st, r.matched_slot_id, r.ret_hex_type & 0xffffu, ok2 ? 1 : 0, q.matched_slot_id);
}
int main(int argc, char** argv) {
  hex_type_arena_init();
  std::vector<uint8_t> core = rd(argv[1]), user = rd(argv[2]);
  std::printf("mount core %d\n", hex_til_load(core.data(), static_cast<uint32_t>(core.size())));
  std::printf("mount user %d\n", hex_til_mount_pack(3, 0x6000, 0x1000, user.data(), static_cast<uint32_t>(user.size())));
  for (uint16_t t : {0x40, 0x41, 0x42, 0x43, 0x44}) type_line(t);
  for (const char* s : {"_Z3fooi", "__Z3fooi", "___Z3fooi", "_$s4Demo1fyyF", "$s4Demo1fyyF", "_puts", "puts", "__puts"}) {
    sym_line(s, 0u, 0u);
    sym_line(s, 1u, 0u);
    sym_line(s, 0u, HEX_TIL_LOOKUP_RAW_ONLY);
  }
  std::printf("tidbase pack1-local %d\n", hex_til_mount(1, user.data(), static_cast<uint32_t>(user.size()), 0x6000, 0x100));
  std::printf("tidbase pack2-max+1 %d\n", hex_til_mount(2, user.data(), static_cast<uint32_t>(user.size()), 0x6000, 0x100));
  std::printf("tidbase pack1-ok %d\n", hex_til_mount(1, user.data(), static_cast<uint32_t>(user.size()), 0x1800, 0x100));
  for (int i = 3; i + 1 < argc; i += 2) {
    std::vector<uint8_t> b = rd(argv[i + 1]);
    std::printf("bad %s %d\n", argv[i], hex_til_mount(2, b.data(), static_cast<uint32_t>(b.size()), 0x2000, 0x100));
  }
  return 0;
}
`;

const out = (() => {
  try {
    const files = { core: path.join(TMP, 'core.til1'), user: path.join(TMP, 'user.til1') };
    fs.writeFileSync(files.core, core);
    fs.writeFileSync(files.user, user);
    const badArgs = [];
    for (const [k, b] of Object.entries(malformed)) { const p = path.join(TMP, `${k}.til1`); fs.writeFileSync(p, b); badArgs.push(k, p); }
    fs.writeFileSync(path.join(TMP, 'drv.cpp'), DRIVER);
    const srcDir = path.join(ROOT, 'cpp/src');
    const srcs = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.cpp') && !e.name.endsWith('_wasm.cpp') && !e.name.startsWith('ida_')) srcs.push(f); } };
    walk(srcDir);
    const flags = ['-std=c++20', '-O1', `-I${path.join(ROOT, 'cpp/include')}`, `-I${srcDir}`];
    const objs = [];
    const jobs = srcs.map((s, i) => {
      const real = s === path.join(srcDir, 'analysis/til_engine.cpp') ? TIL_SRC : s;
      const o = path.join(TMP, `${i}.o`); objs.push(o);
      return [real, o];
    });
    const sh = jobs.map(([s, o]) => `clang++ ${flags.join(' ')} -I${path.dirname(path.join(srcDir, 'analysis/x'))} -c '${s}' -o '${o}'`).join('\n');
    fs.writeFileSync(path.join(TMP, 'jobs.txt'), sh + '\n');
    execFileSync('bash', ['-c', `xargs -P2 -d '\\n' -I{} bash -c '{}' < '${path.join(TMP, 'jobs.txt')}'`], { stdio: 'inherit' });
    execFileSync('clang++', [...flags, path.join(TMP, 'drv.cpp'), ...objs, '-o', path.join(TMP, 'drv'), '-lpthread']);
    return execFileSync(path.join(TMP, 'drv'), [files.core, files.user, ...badArgs], { encoding: 'utf8' });
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
})();

const lines = out.trim().split('\n');
const get = (prefix) => lines.find((l) => l.startsWith(prefix + ' ') || l === prefix)?.slice(prefix.length + 1).split(' ').map(Number);
let checks = 0;
const failures = [];
const check = (ok, label) => { checks++; if (!ok) failures.push(label); };

check(get('mount core')?.[0] === 0 && get('mount user')?.[0] === 0, 'valid blobs mount');
const type = (tid) => get(`type ${tid}`);
// [status, byte_size, member_count, kind, internalOk, internalSize, internalMembers]
check(String(type('0040')) === '0,32,0,1,1,32,0', `CGRect 256-bit struct size from ExtChunk: ${type('0040')}`);
check(String(type('0041')) === '0,8,2,1,1,8,2', `Pair layout size/member count: ${type('0041')}`);
check(String(type('0042')) === '0,4,0,0,1,4,0', `scalar ignores ExtChunk layout: ${type('0042')}`);
check(String(type('0043')) === '0,40,0,5,1,40,0', `union 40-byte size from ExtChunk: ${type('0043')}`);
check(String(type('0044')) === '0,4,0,0,1,4,0', `enum scalar: ${type('0044')}`);
const sym = (s, mask, flags) => get(`sym ${s} ${mask} ${flags}`);
// [status, slot, retTid, internalOk, internalSlot]
const expectSym = (s, mask, flags, want, label) => check(String(sym(s, mask, flags)) === want, `${label}: ${s} mask=${mask} flags=${flags} -> ${sym(s, mask, flags)}`);
expectSym('_Z3fooi', 0, 0, '0,3,10,1,3', 'raw match prefers user slot');
expectSym('__Z3fooi', 0, 0, '0,3,10,1,3', 'Darwin __Z normalizes slot-first');
expectSym('___Z3fooi', 0, 0, '0,3,10,1,3', 'Darwin ___Z normalizes slot-first');
expectSym('__Z3fooi', 1, 0, '0,0,7,1,0', 'Darwin __Z in core only');
expectSym('_$s4Demo1fyyF', 0, 0, '0,0,7,1,0', 'Darwin _$s normalizes');
expectSym('_puts', 0, 0, '0,3,10,1,3', 'slot-first strip1 beats lower-slot raw match');
expectSym('_puts', 1, 0, '0,0,7,1,0', 'core raw _puts');
expectSym('__Z3fooi', 0, 1, '3,0,0,0,0', 'RAW_ONLY never normalizes');
expectSym('__puts', 0, 0, '0,3,10,1,3', 'strip-all in user slot');
check(get('tidbase pack1-local')?.[0] === 1, 'pack slot rejects tid_base above TIL_PACK_MAX');
check(get('tidbase pack2-max+1')?.[0] === 1, 'pack slot 2 rejects local-range tid_base');
check(get('tidbase pack1-ok')?.[0] === 0, 'pack slot accepts pack-range tid_base');
for (const k of Object.keys(malformed)) check(get(`bad ${k}`)?.[0] === 1, `malformed ${k} rejected: ${get(`bad ${k}`)}`);

for (const f of failures) console.log('FAIL ' + f);
console.log(`repro-pr-9993-c2-til: ${checks - failures.length}/${checks} checks passed (til=${path.relative(ROOT, TIL_SRC)})`);
if (failures.length) process.exit(1);
