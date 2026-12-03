import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CRT_NAMES = new Set([
  '_start', '_init', '_fini', 'frame_dummy', 'register_tm_clones', 'deregister_tm_clones',
  '__do_global_dtors_aux', '__libc_csu_init', '__libc_csu_fini', 'call_weak_fn',
  'abort', 'exit', '__stack_chk_fail', '_dl_relocate_static_pie',
]);

export function isUserFunction(name) {
  if (!name) return false;
  const n = String(name).trim();
  if (!n) return false;
  if (n.startsWith('_') || n.startsWith('sub_') || n.startsWith('.')) return false;
  if (CRT_NAMES.has(n)) return false;
  if (/^crt/i.test(n)) return false;
  if (/^\$[xadtn](\.|$)/.test(n)) return false;
  return true;
}

export function normalizeAddress(addr) {
  if (addr === null || addr === undefined) {
    throw new TypeError('address-required');
  }
  return '0x' + BigInt(addr).toString(16);
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function rotl32(x, k) {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/**
 * Deterministic xoshiro128** PRNG seeded from SHA-256(seed).
 * Compatible across Node 18 and Node 22 with zero external dependencies.
 */
export function createPrng(seed) {
  const digest = crypto.createHash('sha256').update(String(seed), 'utf8').digest();
  let s0 = digest.readUInt32LE(0) || 0x9e3779b9;
  let s1 = digest.readUInt32LE(4) || 0x85ebca6b;
  let s2 = digest.readUInt32LE(8) || 0xc2b2ae35;
  let s3 = digest.readUInt32LE(12) || 0x27d4eb2f;

  function nextU32() {
    const result = (Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9)) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;
    s2 = (s2 ^ t) >>> 0;
    s3 = rotl32(s3, 11);
    return result;
  }

  function nextFloat() {
    return nextU32() / 4294967296;
  }

  function nextInt(max) {
    if (!Number.isSafeInteger(max) || max <= 0) {
      throw new RangeError(`Invalid max for nextInt: ${max}`);
    }
    const limit = 0x100000000 - (0x100000000 % max);
    let r;
    do {
      r = nextU32();
    } while (r >= limit);
    return r % max;
  }

  function shuffle(array) {
    const out = [...array];
    for (let i = out.length - 1; i > 0; i--) {
      const j = nextInt(i + 1);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  return { nextU32, nextFloat, nextInt, shuffle };
}

export function caseIdToHexFilename(caseId) {
  return `${Buffer.from(String(caseId), 'utf8').toString('hex')}.json`;
}

export function buildCaseFileIndex({ shardsRoot = null, casesDir = null } = {}) {
  const index = new Map();

  function addDir(dirPath) {
    if (!fs.existsSync(dirPath)) return;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'summary.json') {
        if (!index.has(entry.name)) {
          index.set(entry.name, path.join(dirPath, entry.name));
        }
      }
    }
  }

  if (casesDir) {
    addDir(path.resolve(casesDir));
  }
  if (shardsRoot) {
    const root = path.resolve(shardsRoot);
    if (!fs.existsSync(root)) {
      throw new Error(`shardsRoot not found: ${root}`);
    }
    addDir(root);
    const subdirs = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    for (const sub of subdirs) {
      addDir(path.join(root, sub));
    }
  }
  return index;
}

const TOOL_LEAK_RE = /\b(?:hex-?rays|ida\s*pro)\b|\/\*\s*hex:|__hex_|__HEX_/i;

export function findToolLeaks(code) {
  const text = String(code ?? '');
  const matches = [];
  for (const line of text.split('\n')) {
    const m = TOOL_LEAK_RE.exec(line);
    if (m) matches.push(m[0]);
  }
  return matches;
}

export function assertNoToolLeak(code, label = 'snippet') {
  const leaks = findToolLeaks(code);
  if (leaks.length > 0) {
    throw new Error(`Tool-identifying leak detected in ${label}: ${leaks.join(', ')}`);
  }
}

function stripPreambleLines(lines) {
  let idx = 0;
  let inIfBlock = 0;
  let inBraceDecl = 0;
  while (idx < lines.length) {
    const trimmed = lines[idx].trim();
    if (!trimmed) {
      idx++;
      continue;
    }
    if (inBraceDecl > 0) {
      for (const ch of trimmed) {
        if (ch === '{') inBraceDecl++;
        else if (ch === '}') inBraceDecl = Math.max(0, inBraceDecl - 1);
      }
      idx++;
      continue;
    }
    if (/^#\s*if/.test(trimmed)) {
      inIfBlock++;
      idx++;
      continue;
    }
    if (/^#\s*endif\b/.test(trimmed)) {
      inIfBlock = Math.max(0, inIfBlock - 1);
      idx++;
      continue;
    }
    if (inIfBlock > 0) {
      idx++;
      continue;
    }
    if (
      /^#/.test(trimmed)
      || /^\/\*/.test(trimmed)
      || /^\/\//.test(trimmed)
      || /^typedef\b/.test(trimmed)
      || /^extern\b/.test(trimmed)
      || (/^static\b/.test(trimmed) && !trimmed.includes('('))
      || /^struct\s+[A-Za-z_]\w*\s*\{/.test(trimmed)
      || /^union\s+[A-Za-z_]\w*\s*\{/.test(trimmed)
      || /^enum\s+[A-Za-z_]\w*\s*\{/.test(trimmed)
    ) {
      if (trimmed.includes('{') && !trimmed.includes('}') && !trimmed.includes('(')) {
        inBraceDecl = 1;
      }
      idx++;
      continue;
    }
    break;
  }
  return idx < lines.length ? lines.slice(idx) : lines;
}

export function sanitizeDecompiledCode(code, { mode = 'standard' } = {}) {
  if (mode !== 'standard' && mode !== 'strip-preamble') {
    throw new Error(`Invalid sanitize mode: ${mode}`);
  }
  const normalized = String(code ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const filtered = [];
  let commentBlock = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t]+$/g, '');
    const trimmed = line.trim();

    if (commentBlock !== null) {
      commentBlock.push(line);
      if (trimmed.includes('*/')) {
        const blockText = commentBlock.join('\n');
        commentBlock = null;
        if (/Decompiled by IDA Pro|Hex-Rays/i.test(blockText)) {
          continue;
        }
        for (const bl of blockText.split('\n')) {
          filtered.push(bl.replace(/\b__HEX_/g, '__DECOMP_').replace(/\b__hex_/g, '__decomp_'));
        }
      }
      continue;
    }

    if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
      commentBlock = [line];
      continue;
    }
    if (/^\/\*.*(?:Decompiled by IDA Pro|Hex-Rays).*\*\/$/i.test(trimmed)) {
      continue;
    }
    if (/^\/\*\s*Function:\s*.*@\s*0x[0-9A-Fa-f]+\s*\*\/$/.test(trimmed)) {
      continue;
    }
    if (/^\/\*\s*hex:/i.test(trimmed)) {
      continue;
    }

    const replaced = line
      .replace(/\b__HEX_/g, '__DECOMP_')
      .replace(/\b__hex_/g, '__decomp_');
    filtered.push(replaced);
  }

  if (commentBlock !== null && !/Decompiled by IDA Pro|Hex-Rays/i.test(commentBlock.join('\n'))) {
    filtered.push(...commentBlock);
  }

  const finalLines = mode === 'strip-preamble' ? stripPreambleLines(filtered) : filtered;
  const collapsed = finalLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return collapsed;
}
