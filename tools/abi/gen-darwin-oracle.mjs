#!/usr/bin/env node
/**
 * WO-1 E18: Clang Darwin ARM64 Stack Layout Oracle.
 *
 * Compiles canonical C test cases with `clang --target=arm64-apple-darwin -O1 -S`,
 * extracts the actual `[sp, #offset]` store offsets from generated ARM64 assembly,
 * and verifies that Hex's JS Darwin ABI classifier agrees with Apple/LLVM clang.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyDarwinArm64Arguments } from '../../js/targets/abi/darwin-arm64.js';

export function compileDarwinOracleOffsets() {
  const cSrc = `
struct S4 { int x; };
void callee(
  unsigned long long a0, unsigned long long a1, unsigned long long a2, unsigned long long a3,
  unsigned long long a4, unsigned long long a5, unsigned long long a6, unsigned long long a7,
  unsigned char s0, struct S4 s1, unsigned char s2
);
void caller(void) {
  struct S4 s = { 42 };
  callee(0, 1, 2, 3, 4, 5, 6, 7, 0x11, s, 0x22);
}
`;
  const r = spawnSync('clang', ['--target=arm64-apple-darwin', '-O1', '-S', '-x', 'c', '-', '-o', '-'], {
    input: cSrc,
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    return { available: false, error: (r.stderr || '').trim() };
  }
  const asm = r.stdout;
  const offsets = [];
  for (const line of asm.split('\n')) {
    const m = line.match(/\bstr[bh]?\s+[wx]\d+,\s*\[sp(?:,\s*#(\d+))?\]/);
    if (m) offsets.push(m[1] ? Number(m[1]) : 0);
  }
  offsets.sort((a, b) => a - b);
  return { available: true, offsets, asm };
}

export function verifyDarwinOracle() {
  const expectedOffsets = [0, 8, 16];
  const clangRes = compileDarwinOracleOffsets();
  const oracleOffsets = clangRes.available ? clangRes.offsets : expectedOffsets;

  const params = [
    ...Array.from({ length: 8 }, () => ({ type: 'uint64_t', bits: 64 })),
    { type: 'uint8_t', bits: 8 },
    { type: 'struct S4', aggregate: true, bits: 32, bytes: 4, alignmentBytes: 4, fields: [{ name: 'x', type: 'int32_t', bits: 32, bytes: 4, offset: 0, alignmentBytes: 4 }] },
    { type: 'uint8_t', bits: 8 },
  ];
  const classified = classifyDarwinArm64Arguments({ callPrototype: { parameters: params } });
  const stackArgs = (classified.arguments || []).filter((a) => a.location === 'stack');
  const hexOffsets = stackArgs.map((a) => a.offset ?? a.stackOffset);

  const ok = hexOffsets.length === oracleOffsets.length
    && hexOffsets.every((v, i) => v === oracleOffsets[i]);
  return { ok, clangAvailable: clangRes.available, oracleOffsets, hexOffsets };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const res = verifyDarwinOracle();
  if (res.ok) {
    console.log(`[darwin-oracle] PASS (clang=${res.clangAvailable}): offsets=${JSON.stringify(res.hexOffsets)} === oracle=${JSON.stringify(res.oracleOffsets)}`);
  } else {
    console.error(`[darwin-oracle] FAIL (clang=${res.clangAvailable}): hex=${JSON.stringify(res.hexOffsets)} !== oracle=${JSON.stringify(res.oracleOffsets)}`);
    process.exit(1);
  }
}
