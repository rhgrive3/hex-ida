#!/usr/bin/env node
/**
 * WO-1 E18: Clang Darwin ARM64 Stack Layout Oracle.
 *
 * Compiles canonical C test cases with `clang --target=arm64-apple-darwin -O1 -S`,
 * extracts the actual `[sp, #offset]` store offsets from generated ARM64 assembly
 * within `caller` before `bl _callee`, and verifies that Hex's JS Darwin ABI
 * classifier agrees with Apple/LLVM clang.
 *
 * Fails closed if `clang` is unavailable unless `--allow-no-clang` is explicitly passed.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyDarwinArm64Arguments } from '../../js/targets/abi/darwin-arm64.js';

const FRAME_REGS = new Set(['x29', 'x30', 'w29', 'w30', 'fp', 'lr']);

function regStrideBytes(reg) {
  const prefix = String(reg || '').toLowerCase()[0];
  if (prefix === 'q') return 16;
  if (prefix === 'w') return 4;
  return 8;
}

export function extractCallerStackStoreOffsets(asm, { callerSymbol = 'caller', calleeSymbol = 'callee' } = {}) {
  const lines = String(asm || '').split('\n');
  const callerLabelRe = new RegExp(`^\\s*_?${callerSymbol}:\\s*(?:;.*|//.*)?$`);
  const nextGlobalLabelRe = /^\s*[A-Za-z_][A-Za-z0-9_$.]*:\s*(?:;.*|\/\/.*)?$/;
  const calleeCallRe = new RegExp(`\\b(?:bl|b)\\s+_?${calleeSymbol}\\b`);
  const stpRe = /\bstn?p\s+([wxdq]\d+|wzr|xzr|fp|lr),\s*([wxdq]\d+|wzr|xzr|fp|lr),\s*\[sp(?:,\s*#(-?\d+))?\](?!\s*!)/i;
  const strRe = /\bst(?:r|ur)[bh]?\s+([wxdq]\d+|wzr|xzr|fp|lr),\s*\[sp(?:,\s*#(-?\d+))?\](?!\s*!)/i;

  let inCaller = false;
  const offsets = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!inCaller) {
      if (callerLabelRe.test(rawLine)) inCaller = true;
      continue;
    }
    if (line === '.cfi_endproc') break;
    if (nextGlobalLabelRe.test(rawLine) && !line.startsWith('L') && !line.startsWith('.L')) {
      break;
    }
    if (calleeCallRe.test(line)) break;

    const mStp = line.match(stpRe);
    if (mStp) {
      const r1 = mStp[1].toLowerCase();
      const r2 = mStp[2].toLowerCase();
      const base = mStp[3] !== undefined ? Number(mStp[3]) : 0;
      if (!FRAME_REGS.has(r1) && !FRAME_REGS.has(r2) && base >= 0) {
        const stride = regStrideBytes(r1);
        offsets.push(base, base + stride);
      }
      continue;
    }

    const mStr = line.match(strRe);
    if (mStr) {
      const r1 = mStr[1].toLowerCase();
      const base = mStr[2] !== undefined ? Number(mStr[2]) : 0;
      if (!FRAME_REGS.has(r1) && base >= 0) {
        offsets.push(base);
      }
    }
  }
  offsets.sort((a, b) => a - b);
  return offsets;
}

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
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || '').trim() || `clang exited with status ${r.status}`;
    return { available: false, error: detail };
  }
  const asm = r.stdout;
  const offsets = extractCallerStackStoreOffsets(asm);
  return { available: true, offsets, asm };
}

export function verifyDarwinOracle({ allowNoClang = false, compileFn = compileDarwinOracleOffsets } = {}) {
  const expectedOffsets = [0, 8, 16];
  const clangRes = compileFn();

  const params = [
    ...Array.from({ length: 8 }, () => ({ type: 'uint64_t', bits: 64 })),
    { type: 'uint8_t', bits: 8 },
    { type: 'struct S4', aggregate: true, bits: 32, bytes: 4, alignmentBytes: 4, fields: [{ name: 'x', type: 'int32_t', bits: 32, bytes: 4, offset: 0, alignmentBytes: 4 }] },
    { type: 'uint8_t', bits: 8 },
  ];
  const classified = classifyDarwinArm64Arguments({ callPrototype: { parameters: params } });
  const stackArgs = (classified.arguments || []).filter((a) => a.location === 'stack');
  const hexOffsets = stackArgs.map((a) => a.offset ?? a.stackOffset);

  if (!clangRes.available) {
    if (!allowNoClang) {
      return {
        ok: false,
        clangAvailable: false,
        error: clangRes.error || 'clang unavailable (pass --allow-no-clang to permit fallback)',
        oracleOffsets: null,
        hexOffsets,
      };
    }
    const ok = hexOffsets.length === expectedOffsets.length
      && hexOffsets.every((v, i) => v === expectedOffsets[i]);
    return { ok, clangAvailable: false, fallbackUsed: true, oracleOffsets: expectedOffsets, hexOffsets };
  }

  const oracleOffsets = clangRes.offsets;
  const ok = hexOffsets.length === oracleOffsets.length
    && hexOffsets.every((v, i) => v === oracleOffsets[i]);
  return { ok, clangAvailable: true, oracleOffsets, hexOffsets };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const allowNoClang = process.argv.includes('--allow-no-clang');
  const res = verifyDarwinOracle({ allowNoClang });
  if (res.ok) {
    console.log(`[darwin-oracle] PASS (clang=${res.clangAvailable}): offsets=${JSON.stringify(res.hexOffsets)} === oracle=${JSON.stringify(res.oracleOffsets)}`);
  } else {
    const detail = res.error ? ` (${res.error})` : '';
    console.error(`[darwin-oracle] FAIL (clang=${res.clangAvailable}): hex=${JSON.stringify(res.hexOffsets)} !== oracle=${JSON.stringify(res.oracleOffsets)}${detail}`);
    process.exit(1);
  }
}
