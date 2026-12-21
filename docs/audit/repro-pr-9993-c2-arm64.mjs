// PR #9993 lane C2 replay: ARM64 word decoder vs llvm-objdump-18 (ledger rows 96, 97, 98).
//
// Assembles docs/audit/fixtures/pr9993-c2-arm64-{corpus,raw}.s with llvm-mc-18, disassembles them
// with llvm-objdump-18 (the authoritative oracle), and runs every word through the production
// cpp/src/targets/arm64_decode.cpp (hex_arm64_decode_word / hex_arm64_is_pac_word) at its real PC.
// Checks: mnemonic (with LLVM 18 alias names), normalized operands and branch targets,
// unallocated words never get a mnemonic, and every return form is kind RET + is_end.
//
// Usage: node docs/audit/repro-pr-9993-c2-arm64.mjs [--decoder <path to arm64_decode.cpp>]
// (an alternate decoder directory must also hold the matching arm64_decode.hpp)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const di = argv.indexOf('--decoder');
const DECODER = di >= 0 ? path.resolve(argv[di + 1]) : path.join(ROOT, 'cpp/src/targets/arm64_decode.cpp');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pr9993-c2-arm64-'));
const ATTR = '+pauth,+pauth-lr,+bti,+sha3,+sm4,+sha2,+aes,+v8.5a';

const DRIVER = `#include "arm64_decode.hpp"
#include <cstdio>
int main() { unsigned w; unsigned long long pc;
  while (std::scanf("%x %llx", &w, &pc) == 2) { HexArm64Decoded d{}; hex_arm64_decode_word(w, pc, &d);
    std::printf("%08x\\t%s\\t%s\\t%s\\t%d\\t%llx\\t%d\\t%d\\t%d\\n", w, hex_arm64_kind_name(d.kind), d.mn, d.ops,
      d.has_target, (unsigned long long)d.target, hex_arm64_is_pac_word(w), d.is_end,
      hex_arm64_is_decompiler_supported(w)); } }
`;

function disasm(src) {
  const obj = path.join(TMP, path.basename(src) + '.o');
  execFileSync('llvm-mc-18', ['-triple=aarch64', `-mattr=${ATTR}`, '-filetype=obj', src, '-o', obj]);
  const out = execFileSync('llvm-objdump-18', ['-d', `--mattr=${ATTR}`, obj], { encoding: 'utf8' });
  const rows = [];
  for (const line of out.split('\n')) {
    const m = /^\s*([0-9a-f]+):\s+([0-9a-f]{8})\s+(.*)$/.exec(line);
    if (!m) continue;
    const [mn, ...rest] = m[3].trim().split(/\s+/);
    rows.push({ pc: parseInt(m[1], 16), word: m[2], mn, ops: rest.join(' ') });
  }
  return rows;
}

function normOps(s) {
  return s.replace(/<[^>]*>/g, '').replace(/\s+/g, '').toLowerCase()
    .replace(/#?(-?)(0x[0-9a-f]+|\d+\.\d+|\d+)(?![a-z0-9.])/g, (all, sign, num) => {
      if (num.includes('.')) return '#' + sign + String(Number(num));
      return '#' + sign + '0x' + BigInt(num).toString(16);
    });
}

const RET_FAMILY = new Set(['ret', 'retaa', 'retab', 'eretaa', 'eretab', 'retaasppc', 'retabsppc', 'retaasppcr', 'retabsppcr']);
let checks = 0;
const failures = [];
function check(ok, label) {
  checks++;
  if (!ok) failures.push(label);
}

try {
  const drv = path.join(TMP, 'drv');
  fs.writeFileSync(drv + '.cpp', DRIVER);
  execFileSync('clang++', ['-std=c++20', '-O1', `-I${path.dirname(DECODER)}`, `-I${path.join(ROOT, 'cpp/include')}`, `-I${path.join(ROOT, 'cpp/src')}`,
    drv + '.cpp', DECODER, '-o', drv]);
  const rows = [
    ...disasm(path.join(ROOT, 'docs/audit/fixtures/pr9993-c2-arm64-corpus.s')),
    ...disasm(path.join(ROOT, 'docs/audit/fixtures/pr9993-c2-arm64-raw.s')),
  ];
  assert.ok(rows.length >= 130, `oracle rows ${rows.length}`);
  const input = rows.map((r) => `${r.word} ${r.pc.toString(16)}`).join('\n') + '\n';
  const ours = execFileSync(drv, { input, encoding: 'utf8' }).trim().split('\n').map((l) => {
    const [word, kind, mn, ops, hasT, target, pac, end, sup] = l.split('\t');
    return { word, kind, mn, ops, hasT: hasT === '1', target: BigInt('0x' + target), pac: pac === '1', end: end === '1',
      sup: sup === '1' };
  });
  assert.equal(ours.length, rows.length);
  let compared = 0;
  for (let i = 0; i < rows.length; ++i) {
    const ref = rows[i], got = ours[i];
    const tag = `${ref.word} @${ref.pc.toString(16)} (${ref.mn} ${ref.ops})`;
    if (ref.mn === '<unknown>') {
      // Unallocated words get no mnemonic and stay fail-closed (never admitted to the decompiler);
      // the coarse AdvSIMD class (FALLBACK capability, like OTHER) may still label them SIMD.
      check(got.mn === '' && !got.sup && (got.kind === 'OTHER' || got.kind === 'SIMD'),
        `${tag}: unallocated word decoded as ${got.kind} ${got.mn} supported=${got.sup}`);
      continue;
    }
    // LLVM 18 prints the register forms RETAASPPCR/RETABSPPCR (Arm ARM names) as "retaasppc xN".
    let refMn = ref.mn;
    if ((refMn === 'retaasppc' || refMn === 'retabsppc') && /^x\d+|^sp$/.test(ref.ops)) refMn += 'r';
    if (RET_FAMILY.has(refMn)) {
      check(got.kind === 'RET' && got.end, `${tag}: return form classified ${got.kind} end=${got.end}`);
      if (refMn !== 'ret') check(got.pac, `${tag}: authenticated return not a PAC word`);
    }
    if (got.mn === '') continue;  // decoder leaves many valid classes unformatted by design
    compared++;
    check(got.mn === refMn || (refMn === 'lsl' && got.mn === 'lslv'), `${tag}: mnemonic ${got.mn}`);
    const refOps = normOps(ref.ops), gotOps = normOps(got.ops);
    check(refOps === gotOps, `${tag}: operands ${got.ops} (norm ${gotOps} vs ${refOps})`);
  }
  check(compared >= 80, `formatted comparisons ${compared}`);
  console.log(`oracle words=${rows.length}, formatted compared=${compared}`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
for (const f of failures) console.log('FAIL ' + f);
console.log(`repro-pr-9993-c2-arm64: ${checks - failures.length}/${checks} checks passed (decoder=${path.relative(ROOT, DECODER)})`);
if (failures.length) process.exit(1);
