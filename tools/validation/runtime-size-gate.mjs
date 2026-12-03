#!/usr/bin/env node
/**
 * WO-2 L3 Gate: Protected runtime size ceiling (95% of cap).
 *
 * Verifies:
 *  1. Committed ciphertext runtime byte length in userscript/hex.user.template.js
 *     stays <= 95% of RUNTIME_MAX_CIPHERTEXT_BYTES (js/userscript/loader.js).
 *  2. Plaintext runtime byte length (when provided via --runtime-bytes <n>)
 *     stays <= 95% of MAX_RUNTIME_BYTES (js/userscript/chatgpt-sandbox-host.js).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CEILING_RATIO = 0.95;

export function parseByteConstant(source, constantName) {
  const re = new RegExp(`const\\s+${constantName}\\s*=\\s*([^;]+);`);
  const m = String(source).match(re);
  if (!m) throw new Error(`${constantName} constant not found`);
  const expr = m[1].trim();
  if (!/^[0-9\s*_]+$/.test(expr)) {
    throw new Error(`Unsupported ${constantName} expression: ${expr}`);
  }
  const value = expr.split('*').reduce((acc, part) => acc * Number(part.replaceAll('_', '').trim()), 1);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${constantName} value: ${value}`);
  }
  return value;
}

export function parseMaxRuntimeBytes(hostSource) {
  return parseByteConstant(hostSource, 'MAX_RUNTIME_BYTES');
}

export function parseTemplateCiphertextBytes(templateSource) {
  const m = String(templateSource).match(/"(\d+)"\s*,\s*[A-Za-z_$][\w$]*="\/_runtime\/[0-9a-f]{24}"/);
  if (!m) throw new Error('Pinned runtime byte length not found in userscript/hex.user.template.js');
  const value = Number(m[1]);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid pinned runtime byte length: ${m[1]}`);
  }
  return value;
}

export function checkRuntimeSizeGate({
  repoRoot = DEFAULT_ROOT,
  ceilingRatio = DEFAULT_CEILING_RATIO,
  runtimeBytesOverride = null,
} = {}) {
  const hostPath = path.join(repoRoot, 'js/userscript/chatgpt-sandbox-host.js');
  const loaderPath = path.join(repoRoot, 'js/userscript/loader.js');
  const templatePath = path.join(repoRoot, 'userscript/hex.user.template.js');

  const maxPlaintextBytes = parseByteConstant(fs.readFileSync(hostPath, 'utf8'), 'MAX_RUNTIME_BYTES');
  const maxCiphertextBytes = parseByteConstant(fs.readFileSync(loaderPath, 'utf8'), 'RUNTIME_MAX_CIPHERTEXT_BYTES');
  const ciphertextBytes = parseTemplateCiphertextBytes(fs.readFileSync(templatePath, 'utf8'));

  const ciphertextCeiling = Math.floor(maxCiphertextBytes * ceilingRatio);
  const ciphertextRatio = ciphertextBytes / maxCiphertextBytes;
  if (ciphertextBytes > ciphertextCeiling) {
    return {
      ok: false,
      maxBytes: maxCiphertextBytes,
      ceilingBytes: ciphertextCeiling,
      runtimeBytes: ciphertextBytes,
      ratio: ciphertextRatio,
      maxPlaintextBytes,
      reason: `ciphertext runtime ${ciphertextBytes} B (${(ciphertextRatio * 100).toFixed(2)}%) exceeds ${(ceilingRatio * 100).toFixed(0)}% ceiling (${ciphertextCeiling} B of ${maxCiphertextBytes} B)`,
    };
  }

  if (runtimeBytesOverride != null) {
    const plaintextCeiling = Math.floor(maxPlaintextBytes * ceilingRatio);
    if (!Number.isSafeInteger(runtimeBytesOverride) || runtimeBytesOverride <= 0) {
      return {
        ok: false,
        maxBytes: maxPlaintextBytes,
        ceilingBytes: plaintextCeiling,
        runtimeBytes: runtimeBytesOverride,
        ratio: 0,
        maxPlaintextBytes,
        reason: `invalid runtime byte length (${runtimeBytesOverride})`,
      };
    }
    const ratio = runtimeBytesOverride / maxPlaintextBytes;
    const ok = runtimeBytesOverride <= plaintextCeiling;
    return {
      ok,
      maxBytes: maxPlaintextBytes,
      ceilingBytes: plaintextCeiling,
      runtimeBytes: runtimeBytesOverride,
      ratio,
      maxPlaintextBytes,
      reason: ok
        ? 'within ceiling'
        : `runtime ${runtimeBytesOverride} B (${(ratio * 100).toFixed(2)}%) exceeds ${(ceilingRatio * 100).toFixed(0)}% ceiling (${plaintextCeiling} B of ${maxPlaintextBytes} B)`,
    };
  }

  return {
    ok: true,
    maxBytes: maxCiphertextBytes,
    ceilingBytes: ciphertextCeiling,
    runtimeBytes: ciphertextBytes,
    ratio: ciphertextRatio,
    maxPlaintextBytes,
    reason: 'within ceiling',
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const idx = process.argv.indexOf('--runtime-bytes');
  const override = idx >= 0 ? Number(process.argv[idx + 1]) : null;
  const res = checkRuntimeSizeGate({ runtimeBytesOverride: override });
  const pct = (res.ratio * 100).toFixed(2);
  if (res.ok) {
    console.log(`[runtime-size-gate] PASS: runtime=${res.runtimeBytes} B (${pct}% of ${res.maxBytes} B, ceiling=${res.ceilingBytes} B)`);
  } else {
    console.error(`[runtime-size-gate] FAIL: ${res.reason}`);
    process.exit(1);
  }
}
