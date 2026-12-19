// PR #9993 lane J3 replay for ledger row 233 (js/binary/macho-core.js, batch 8).
// Crafted thin Mach-O files through macho-core parseMachO: B8 base 7fd4d3082 vs live.
//  H1 LC_UNIXTHREAD x86_THREAD_STATE32 (flavor 1, count 16) yields EIP (+40).
//  H2 machoInstructionUnit: an unsupported CPU must not mint exact function
//     starts from LC_FUNCTION_STARTS (base treated it as 1-byte units).
// Static only: duplicate LC_CODE_SIGNATURE handling, raw symbol-name budget accounting, chained binding sites without
//  chained imports, FAT tableEnd forwarding (executed for macho-fat in row 238).
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/macho-core.js';

const uleb = (v) => { let x = BigInt(v); const o = []; do { let b = Number(x & 0x7fn); x >>= 7n; if (x) b |= 0x80; o.push(b); } while (x); return o; };

function i386Thread(eip = 0x1100) {
  const segCmd = 56, threadCmd = 16 + 16 * 4, size = 0x2000;
  const b = new Uint8Array(size); const v = new DataView(b.buffer);
  const u32 = (o, x) => v.setUint32(o, x >>> 0, true);
  u32(0, 0xfeedface); u32(4, 7); u32(8, 3); u32(12, 2); u32(16, 2); u32(20, segCmd + threadCmd); u32(24, 0);
  let p = 28;
  u32(p, 0x1); u32(p + 4, segCmd); b.set(new TextEncoder().encode('__TEXT'), p + 8);
  u32(p + 24, 0x1000); u32(p + 28, 0x1000); u32(p + 32, 0); u32(p + 36, size); u32(p + 40, 5); u32(p + 44, 5);
  p += segCmd;
  u32(p, 0x5); u32(p + 4, threadCmd); u32(p + 8, 1); u32(p + 12, 16);
  u32(p + 16 + 40, eip);
  for (let i = 0x100; i < 0x200; i++) b[i] = 0x90;
  return b;
}

// 64-bit thin file with __TEXT (r-x) + __LINKEDIT and LC_FUNCTION_STARTS.
function functionStarts(cpu, starts = [0x1000, 0x1010]) {
  const size = 0x3000;
  const b = new Uint8Array(size); const v = new DataView(b.buffer);
  const u32 = (o, x) => v.setUint32(o, x >>> 0, true); const u64 = (o, x) => v.setBigUint64(o, BigInt(x), true);
  const seg = 72, fs = 16, ncmds = 3, sizeofcmds = seg * 2 + fs;
  u32(0, 0xfeedfacf); u32(4, cpu); u32(8, 0); u32(12, 2); u32(16, ncmds); u32(20, sizeofcmds);
  let p = 32;
  u32(p, 0x19); u32(p + 4, seg); b.set(new TextEncoder().encode('__TEXT'), p + 8);
  u64(p + 24, 0x100000000n); u64(p + 32, 0x2000n); u64(p + 40, 0n); u64(p + 48, 0x2000n); u32(p + 56, 5); u32(p + 60, 5);
  p += seg;
  u32(p, 0x19); u32(p + 4, seg); b.set(new TextEncoder().encode('__LINKEDIT'), p + 8);
  u64(p + 24, 0x100002000n); u64(p + 32, 0x1000n); u64(p + 40, 0x2000n); u64(p + 48, 0x1000n); u32(p + 56, 1); u32(p + 60, 1);
  p += seg;
  const data = []; let prev = 0;
  for (const s of starts) { data.push(...uleb(s - prev)); prev = s; }
  data.push(0);
  b.set(data, 0x2000);
  u32(p, 0x26); u32(p + 4, fs); u32(p + 8, 0x2000); u32(p + 12, 8);
  for (let i = 0x1000; i < 0x1100; i++) b[i] = 0xc3;
  return b;
}

function run(mod, bytes) {
  try {
    const image = mod.parseMachO(bytes);
    return {
      arch: image.arch,
      entry: image.entrypoint == null ? null : `0x${image.entrypoint.toString(16)}`,
      fsSeeds: image.functions.map((f) => `${f.source}@0x${f.address.toString(16)}`).join(','),
      fsPartial: image.metadata.functionStarts?.partialReason ?? null,
    };
  } catch (e) { return { throws: String(e?.message || e).slice(0, 80) }; }
}
function matrix(mod) {
  return {
    h1_i386_thread_state32: run(mod, i386Thread()),
    h2_unsupported_cpu_function_starts: run(mod, functionStarts(0x0100000e)),
    ctl_x86_64_function_starts: run(mod, functionStarts(0x01000007)),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(36), 'base', JSON.stringify(base[k]), 'head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
assert.equal(base.h1_i386_thread_state32.entry, null);
assert.equal(head.h1_i386_thread_state32.entry, '0x1100');
assert.equal(base.h2_unsupported_cpu_function_starts.fsSeeds, 'function_starts@0x100001000,function_starts@0x100001010');
assert.equal(head.h2_unsupported_cpu_function_starts.fsSeeds, '');
assert.equal(head.h2_unsupported_cpu_function_starts.fsPartial, 'unsupported-cpu-architecture');
assert.deepEqual(base.ctl_x86_64_function_starts, head.ctl_x86_64_function_starts);
console.log('PR9993 J3 row 233: i386 thread-state EIP and unsupported-CPU function-start fail-closed reproduced');
