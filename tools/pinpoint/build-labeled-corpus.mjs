#!/usr/bin/env node
/*
 * Deterministic labeled corpus generator for Pinpoint (Lane L8, design §3.4 / P0).
 *
 * Generates ground-truth field queries from real binaries + oracles across 8 query kinds:
 *   exact, tail2, head2, rev2, plural, property, cxx, swift
 *
 * Runs the production Pinpoint field pipeline for every query and emits:
 *   - JSONL corpus (no binary bytes): one canonical JSON record per query with
 *     candidate evidence vectors, type classes, truth labels, verdicts, and verification state.
 *   - Summary JSON: corpus SHA-256, per-binary & per-kind counts/accuracy, and
 *     D1 / D2 / D6 / D11 / D12 quantitative diagnostics.
 *
 * Memory & Isolation:
 *   Each real binary is processed in an isolated child process when running multiple
 *   targets so OS memory is fully reclaimed between binaries and no worker-level state
 *   leaks across binaries.
 *
 * Determinism contract:
 *   Identical inputs -> identical JSONL bytes -> identical SHA-256.
 *   Use `--check` to verify determinism (compares against existing summary SHA-256 when
 *   config matches, or executes two independent passes and verifies SHA-256 equality).
 *
 * Usage:
 *   node tools/pinpoint/build-labeled-corpus.mjs [--sample=N|all] [--targets=battlecats,TsumTsum,YWP]
 *     [--out-dir=.cache/pinpoint-corpus] [--max-candidates=64] [--check] [--double-run] [--json]
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { openBinary } from '../../tests/harness.mjs';
import { pinpointField } from '../../js/pinpoint.js';
import { buildFieldEvidence } from '../../js/pinpoint/evidence-build.js';
import { fuse } from '../../js/evidence.js';
import { parseGoal, normalizeFieldName } from '../../js/goals.js';
import { buildSwiftMetadataModel } from '../../js/swift.js';
import { scanVtables } from '../../js/analysis/wasm-vtable-scanner.js';
import { resolveStrippedCxxRtti } from '../../js/analysis/cxx/stripped-rtti-resolver.js';
import { demangleSymbol } from '../../js/analysis/types/core/symbol-demangler.js';

const THIS_FILE = fileURLToPath(import.meta.url);
const HERE = path.dirname(THIS_FILE);
const ROOT = path.resolve(HERE, '..', '..');

export const CORPUS_SCHEMA_VERSION = 'pinpoint-labeled-corpus/v1';
export const DEFAULT_STRATIFIED_SAMPLE = 5;

export const QUERY_KINDS = Object.freeze([
  'exact',
  'tail2',
  'head2',
  'rev2',
  'plural',
  'property',
  'cxx',
  'swift',
]);

export const TYPE_CLASSES = Object.freeze([
  'primitive',
  'pointer',
  'objc-object',
  'struct',
  'unknown',
]);

export const TRACKED_NEW_EVIDENCE_CODES = Object.freeze([
  'field-name-exact-spelling',
  'field-name-exact-normalized',
  'storage-consistent',
  'access-proven',
]);

const EXACT_NAME_EVIDENCE_CODES = new Set([
  'field-name-exact-spelling',
  'field-name-exact-normalized',
  'field-name-asked',
]);

const VERIFIED_EVIDENCE_CODES = new Set([
  'access-proven',
  'getter-verified',
  'setter-verified',
  'access-verified',
  'rmw-verified',
  'guard-verified',
]);

const DEFAULT_TARGETS = Object.freeze([
  {
    id: 'battlecats',
    binaryPath: 'tests/.real-fixtures/battlecats',
    oraclePath: 'tests/oracle.battlecats.json.gz',
  },
  {
    id: 'TsumTsum',
    binaryPath: 'tests/.real-fixtures/bainary-test',
    oraclePath: 'tests/oracle.TsumTsum.json.gz',
  },
  {
    id: 'YWP',
    binaryPath: 'tests/.real-fixtures/YWP',
    oraclePath: 'tests/oracle.YWP.json.gz',
  },
]);

/* ── Deterministic utilities ──────────────────────────────────── */

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic evenly-spaced subsampling (identical to tests/accuracy-base.mjs). */
export function stride(list, n) {
  if (!n || n <= 0 || list.length <= n) return list.slice();
  const step = list.length / n;
  const out = [];
  for (let i = 0; i < n; i++) out.push(list[Math.floor(i * step)]);
  return out;
}

/** Canonical JSON serialization with sorted object keys and finite numbers only. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (t === 'bigint') return JSON.stringify(value.toString());
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort(cmpStr);
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(JSON.stringify(k) + ':' + canonicalJson(value[k]));
    }
    return '{' + parts.join(',') + '}';
  }
  return 'null';
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function round6(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.round(n * 1e6) / 1e6;
}

/* ── Type-class classification (purely metadata-driven) ───────── */

export function classifyTypeClass(typeObj, rawEncoding = null) {
  const kind = typeof typeObj?.kind === 'string' ? typeObj.kind.toLowerCase() : null;
  if (kind === 'object' || kind === 'objc-object' || kind === 'id') return 'objc-object';
  if (kind === 'pointer' || kind === 'ptr' || kind === 'block' || kind === 'selector' || kind === 'class' || kind === 'cstring') {
    return 'pointer';
  }
  if (kind === 'struct' || kind === 'union' || kind === 'array') return 'struct';
  if (kind === 'int' || kind === 'uint' || kind === 'float' || kind === 'double' || kind === 'bool' || kind === 'char' || kind === 'scalar' || kind === 'number') {
    return 'primitive';
  }

  const enc = String(rawEncoding || typeObj?.raw || typeObj?.encoding || '').trim();
  if (enc) {
    if (enc === '@?' || enc.startsWith('^') || enc.startsWith('*') || enc === ':' || enc === '#') return 'pointer';
    if (enc.startsWith('@')) return 'objc-object';
    if (enc.startsWith('{') || enc.startsWith('(') || enc.startsWith('[')) return 'struct';
    if (/^[rnNoORV]*[cCiIsSlLqQfdBv]$/.test(enc)) return 'primitive';
    if (/^So\d+.*C$/.test(enc) || enc === 'SS' || enc === 'yXl') return 'objc-object';
    if (/^(?:Si|Su|Sb|Sf|Sd|s\d*Int\d*|s\d*UInt\d*|s\d*Float\d*|s\d*Double|s\d*Bool)/.test(enc)) return 'primitive';
    if (/^Sp|^SV|^SR|^Sr/.test(enc)) return 'pointer';
    if (/V$/.test(enc)) return 'struct';
  }
  return 'unknown';
}

/* ── English singular/plural toggle (deterministic morphology) ── */

function togglePluralWord(word) {
  if (!word || word.length < 4 || !/^[a-z]+$/.test(word)) return null;
  if (/(?:ss|us|is)$/.test(word)) return null;
  if (word.endsWith('ies') && word.length >= 5) return word.slice(0, -3) + 'y';
  if (/(?:ch|sh|x|z)es$/.test(word) && word.length >= 5) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  if (word.endsWith('y') && !/[aeiou]y$/.test(word)) return word.slice(0, -1) + 'ies';
  if (/(?:ch|sh|x|z)$/.test(word)) return word + 'es';
  return word + 's';
}

/* ── Mach-O 64-bit section parser for C++ RTTI / vtable scan ──── */

function parseMachO64Sections(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 32) return null;
  const magic = dv.getUint32(0, true);
  if (magic !== 0xfeedfacf) return null;
  const ncmds = dv.getUint32(16, true);
  let off = 32;
  const sections = [];
  let imageBase = 0x100000000n;
  let textLo = 0n;
  let textHi = 0n;
  for (let i = 0; i < ncmds; i++) {
    if (off + 8 > bytes.length) break;
    const cmd = dv.getUint32(off, true);
    const cmdsize = dv.getUint32(off + 4, true);
    if (cmdsize < 8 || off + cmdsize > bytes.length) break;
    if (cmd === 0x19) {
      const segname = Buffer.from(bytes.subarray(off + 8, off + 24)).toString('ascii').replace(/\0.*$/, '');
      const vmaddr = dv.getBigUint64(off + 24, true);
      if (segname === '__TEXT') imageBase = vmaddr;
      const nsects = dv.getUint32(off + 64, true);
      let soff = off + 72;
      for (let j = 0; j < nsects; j++) {
        if (soff + 80 > off + cmdsize) break;
        const sectname = Buffer.from(bytes.subarray(soff, soff + 16)).toString('ascii').replace(/\0.*$/, '');
        const sseg = Buffer.from(bytes.subarray(soff + 16, soff + 32)).toString('ascii').replace(/\0.*$/, '');
        const addr = dv.getBigUint64(soff + 32, true);
        const size = dv.getBigUint64(soff + 40, true);
        const fileOffset = dv.getUint32(soff + 48, true);
        sections.push({ segment: sseg, name: sectname, address: addr, size, fileOffset, fileSize: Number(size) });
        if (sseg === '__TEXT' && sectname === '__text') {
          textLo = addr;
          textHi = addr + size;
        }
        soff += 80;
      }
    }
    off += cmdsize;
  }
  return { sections, imageBase, textLo, textHi };
}

function extractCxxRttiStats(binaryAbsPath) {
  const bytes = new Uint8Array(fs.readFileSync(binaryAbsPath));
  const binarySha256 = sha256Hex(bytes);
  const parsed = parseMachO64Sections(bytes);
  if (!parsed) {
    return { binarySha256, vtables: 0, uniqueClasses: 0, linkedFunctions: 0, namedVtables: 0 };
  }
  const aggVtables = [];
  for (const s of parsed.sections) {
    if ((s.segment === '__DATA_CONST' || s.segment === '__DATA' || s.segment === '__TEXT')
      && s.name === '__const' && s.fileSize >= 16 && s.fileOffset + s.fileSize <= bytes.length) {
      const vt = scanVtables(bytes.subarray(s.fileOffset, s.fileOffset + s.fileSize), {
        textLo: parsed.textLo,
        textHi: parsed.textHi,
        imageBase: parsed.imageBase,
        dataVa: s.address,
        ptrSize: 8,
        stripPac: true,
      });
      for (const v of vt.vtables) {
        aggVtables.push({ ...v, section: `${s.segment}.${s.name}`, va: s.address + BigInt(v.vtableOff) });
      }
    }
  }
  const cxxRtti = resolveStrippedCxxRtti({
    vtables: aggVtables,
    image: { bytes, sections: parsed.sections, imageBase: parsed.imageBase },
    imageBase: parsed.imageBase,
    textLo: parsed.textLo,
    textHi: parsed.textHi,
    ptrSize: 8,
  });
  return {
    binarySha256,
    vtables: aggVtables.length,
    namedVtables: cxxRtti.stats?.namedVtables ?? 0,
    uniqueClasses: cxxRtti.stats?.uniqueClasses ?? 0,
    linkedFunctions: cxxRtti.stats?.linkedFunctions ?? 0,
  };
}

function extractCxxNamedMembers(oracle, world) {
  const rawNames = new Set();
  if (oracle?.symbols && typeof oracle.symbols === 'object') {
    for (const v of Object.values(oracle.symbols)) {
      if (typeof v === 'string' && /^_?_Z/.test(v)) rawNames.add(v);
    }
  }
  if (Array.isArray(world?.symbols?.names)) {
    for (const n of world.symbols.names) {
      if (typeof n === 'string' && /^_?_Z/.test(n)) rawNames.add(n);
    }
  }

  const sortedRaw = [...rawNames].sort(cmpStr);
  const memberCandidates = new Map();

  for (const sym of sortedRaw) {
    const demangled = demangleSymbol(sym);
    if (!demangled || typeof demangled !== 'string') continue;
    const parenIdx = demangled.indexOf('(');
    const head = (parenIdx >= 0 ? demangled.slice(0, parenIdx) : demangled).trim();
    const sepIdx = head.lastIndexOf('::');
    if (sepIdx <= 0) continue;
    const className = head.slice(0, sepIdx).trim();
    const method = head.slice(sepIdx + 2).trim();
    if (!className || !method || method.startsWith('~') || method.startsWith('operator')) continue;

    let fieldName = null;
    const snakeMatch = /^(?:get|set|is|has)_([a-zA-Z][a-zA-Z0-9_]{3,})$/.exec(method);
    const camelMatch = /^(?:get|set|is|has)([A-Z][a-zA-Z0-9_]{3,})$/.exec(method);
    if (snakeMatch) fieldName = snakeMatch[1];
    else if (camelMatch) fieldName = camelMatch[1][0].toLowerCase() + camelMatch[1].slice(1);
    if (!fieldName || fieldName.length < 4) continue;

    const argsStr = parenIdx >= 0 ? demangled.slice(parenIdx + 1, demangled.lastIndexOf(')')) : '';
    let typeClass = 'unknown';
    if (/\b(?:bool|int|uint|short|long|float|double|char|size_t|u?int\d+_t)\b/.test(argsStr) && !/\*/.test(argsStr)) {
      typeClass = 'primitive';
    } else if (/\*/.test(argsStr)) {
      typeClass = 'pointer';
    }
    if (!memberCandidates.has(fieldName)) memberCandidates.set(fieldName, new Map());
    const byClass = memberCandidates.get(fieldName);
    if (!byClass.has(className)) {
      byClass.set(className, {
        className,
        fieldName,
        propertyName: null,
        offset: null,
        size: null,
        typeClass,
        rawType: argsStr || null,
        language: 'cxx',
      });
    }
  }

  const unique = [];
  const allCxxMembers = [];
  for (const fieldName of [...memberCandidates.keys()].sort(cmpStr)) {
    const byClass = memberCandidates.get(fieldName);
    for (const entry of byClass.values()) {
      allCxxMembers.push({
        className: entry.className,
        name: entry.fieldName,
        offset: null,
        size: null,
        rawType: entry.rawType || null,
        source: 'cxx',
      });
    }
    if (byClass.size !== 1) continue;
    const entry = [...byClass.values()][0];
    unique.push({
      kind: 'cxx',
      query: fieldName,
      truth: entry,
    });
  }
  return {
    totalCxxSymbols: sortedRaw.length,
    uniqueMembers: unique,
    cxxMembers: allCxxMembers,
  };
}

/* ── Extract Swift stored properties ──────────────────────────── */

async function extractSwiftStoredProperties(world) {
  const read = (addr, len, text) => world.backend.readAt(addr, len, text)
    .then((r) => (r && r.found ? r.bytes : null))
    .catch(() => null);
  const swiftModel = await buildSwiftMetadataModel(read, world.regions, {
    architecture: world.slice?.info?.arch || 'arm64',
    pointerBytes: 8,
  });
  const types = Array.isArray(swiftModel?.types) ? swiftModel.types : [];
  const allFields = [];
  const countByName = new Map();
  const ownerByName = new Map();

  for (const t of types) {
    if (!t || (t.kind !== 'class' && t.kind !== 'struct')) continue;
    const className = t.qualifiedName || t.name;
    if (!className) continue;
    for (const f of t.fields || []) {
      if (!f || f.indirect || typeof f.name !== 'string') continue;
      const cleanName = f.name.replace(/^_+/, '');
      if (cleanName.length < 4 || !/[a-zA-Z]/.test(cleanName)) continue;
      allFields.push({ className, fieldName: f.name, cleanName, mangledType: f.mangledType || null, kind: t.kind });
      countByName.set(cleanName, (countByName.get(cleanName) || 0) + 1);
      ownerByName.set(cleanName, {
        className,
        fieldName: f.name,
        propertyName: null,
        offset: null,
        size: null,
        typeClass: classifyTypeClass(null, f.mangledType || null),
        rawType: f.mangledType || null,
        language: 'swift',
      });
    }
  }

  const unique = [];
  for (const name of [...countByName.keys()].sort(cmpStr)) {
    if (countByName.get(name) !== 1) continue;
    unique.push({
      kind: 'swift',
      query: name,
      truth: ownerByName.get(name),
    });
  }
  return {
    swiftModel,
    totalTypes: types.length,
    totalStoredProperties: allFields.length,
    uniqueStoredProperties: unique,
  };
}

/* ── Extract ObjC queries (exact, tail2, head2, rev2, plural, property) ── */

function buildObjcTruthRecords(oracle, world) {
  const fieldLookup = new Map();
  for (const cls of world.fields.classes.values()) {
    for (const iv of cls.ivars || []) {
      fieldLookup.set(cls.name + '#' + iv.name, { cls, iv });
    }
  }

  const records = [];
  const oracleClasses = Array.isArray(oracle?.objcClasses) && oracle.objcClasses.length > 0
    ? oracle.objcClasses
    : null;

  if (oracleClasses) {
    for (const c of oracleClasses) {
      for (const iv of c.ivars || []) {
        if (!iv?.name) continue;
        const hit = fieldLookup.get(c.name + '#' + iv.name) || null;
        const typeObj = hit?.iv?.type || hit?.iv?.declaredType || null;
        const rawType = iv.type || hit?.iv?.type?.raw || null;
        records.push({
          className: c.name,
          fieldName: iv.name,
          propertyName: hit?.iv?.property?.name || null,
          offset: iv.offset ?? hit?.iv?.offset ?? null,
          size: iv.size ?? hit?.iv?.size ?? null,
          typeClass: classifyTypeClass(typeObj, rawType),
          rawType,
          language: 'objc',
        });
      }
    }
  } else {
    const sortedClasses = [...world.fields.classes.values()].sort((a, b) => cmpStr(a.name, b.name));
    for (const cls of sortedClasses) {
      for (const iv of cls.ivars || []) {
        if (!iv?.name) continue;
        const typeObj = iv.type || iv.declaredType || null;
        const rawType = iv.type?.raw || null;
        records.push({
          className: cls.name,
          fieldName: iv.name,
          propertyName: iv.property?.name || null,
          offset: iv.offset ?? null,
          size: iv.size ?? null,
          typeClass: classifyTypeClass(typeObj, rawType),
          rawType,
          language: 'objc',
        });
      }
    }
  }

  records.sort((a, b) => cmpStr(a.className, b.className) || cmpStr(a.fieldName, b.fieldName));
  return records;
}

function generateObjcQueries(records) {
  const allNorm = records.map((r) => {
    const norm = normalizeFieldName(r.fieldName);
    return { norm, padded: ' ' + norm + ' ', words: norm.split(' ').filter(Boolean), rec: r };
  });

  const truthView = (r) => ({
    className: r.className,
    fieldName: r.fieldName,
    propertyName: r.propertyName,
    offset: r.offset,
    size: r.size,
    typeClass: r.typeClass,
    rawType: r.rawType,
    language: r.language,
  });

  // 1. exact
  const exactCount = new Map();
  const exactOwner = new Map();
  for (const r of records) {
    const plain = r.fieldName.replace(/^_+/, '');
    if (plain.length < 4) continue;
    exactCount.set(plain, (exactCount.get(plain) || 0) + 1);
    exactOwner.set(plain, r);
  }
  const exactQueries = [...exactCount.entries()]
    .filter(([, n]) => n === 1)
    .map(([plain]) => ({ kind: 'exact', query: plain, truth: truthView(exactOwner.get(plain)) }))
    .sort((a, b) => cmpStr(a.query, b.query));

  const phraseCount = new Map();
  const uniquePhraseCheck = (phrase) => {
    if (phraseCount.has(phrase)) return phraseCount.get(phrase);
    const needle = ' ' + phrase + ' ';
    let n = 0;
    for (let i = 0; i < allNorm.length; i++) {
      if (allNorm[i].padded.includes(needle) && ++n > 1) break;
    }
    phraseCount.set(phrase, n);
    return n;
  };

  // 2. tail2
  const tailMap = new Map();
  for (const item of allNorm) {
    if (item.words.length < 3) continue;
    const last = item.words.slice(-2);
    if (last.some((w) => w.length < 3)) continue;
    const phrase = last.join(' ');
    if (!tailMap.has(phrase)) tailMap.set(phrase, item.rec);
  }
  const tail2Queries = [];
  for (const phrase of [...tailMap.keys()].sort(cmpStr)) {
    if (uniquePhraseCheck(phrase) === 1) {
      tail2Queries.push({ kind: 'tail2', query: phrase, truth: truthView(tailMap.get(phrase)) });
    }
  }

  // 3. head2
  const headMap = new Map();
  for (const item of allNorm) {
    if (item.words.length < 3) continue;
    const first = item.words.slice(0, 2);
    if (first.some((w) => w.length < 3)) continue;
    const phrase = first.join(' ');
    if (!headMap.has(phrase)) headMap.set(phrase, item.rec);
  }
  const head2Queries = [];
  for (const phrase of [...headMap.keys()].sort(cmpStr)) {
    if (uniquePhraseCheck(phrase) === 1) {
      head2Queries.push({ kind: 'head2', query: phrase, truth: truthView(headMap.get(phrase)) });
    }
  }

  // 4. rev2
  const rev2Queries = [];
  const seenRev = new Set();
  for (const q of tail2Queries) {
    const parts = q.query.split(' ');
    if (parts.length !== 2 || parts[0] === parts[1]) continue;
    const rev = parts[1] + ' ' + parts[0];
    if (seenRev.has(rev)) continue;
    if (uniquePhraseCheck(rev) > 0) continue;
    seenRev.add(rev);
    rev2Queries.push({ kind: 'rev2', query: rev, truth: q.truth });
  }
  rev2Queries.sort((a, b) => cmpStr(a.query, b.query));

  // 5. plural
  const pluralQueries = [];
  const seenPlural = new Set();
  for (const q of tail2Queries) {
    const parts = q.query.split(' ');
    if (parts.length !== 2) continue;
    const toggled = togglePluralWord(parts[1]);
    if (!toggled || toggled === parts[1]) continue;
    const inflected = parts[0] + ' ' + toggled;
    if (seenPlural.has(inflected)) continue;
    if (uniquePhraseCheck(inflected) > 0) continue;
    seenPlural.add(inflected);
    pluralQueries.push({ kind: 'plural', query: inflected, truth: q.truth });
  }
  pluralQueries.sort((a, b) => cmpStr(a.query, b.query));

  // 6. property
  const propCount = new Map();
  const propOwner = new Map();
  for (const r of records) {
    if (!r.propertyName || r.propertyName.length < 4) continue;
    propCount.set(r.propertyName, (propCount.get(r.propertyName) || 0) + 1);
    propOwner.set(r.propertyName, r);
  }
  const propertyQueries = [...propCount.entries()]
    .filter(([, n]) => n === 1)
    .map(([propName]) => ({ kind: 'property', query: propName, truth: truthView(propOwner.get(propName)) }))
    .sort((a, b) => cmpStr(a.query, b.query));

  return {
    exact: exactQueries,
    tail2: tail2Queries,
    head2: head2Queries,
    rev2: rev2Queries,
    plural: pluralQueries,
    property: propertyQueries,
  };
}

/* ── D2 Accessor failure pattern classifier ───────────────────── */

function classifyAccessorFailureModel(model, symbols) {
  if (!model || !Array.isArray(model.instructions)) return 'other';
  const insns = model.instructions;
  if (insns.length > 40) return 'over-40-insns';

  let sawIndexed = false;
  for (const insn of insns) {
    if (insn.memory && insn.memory.indexed) sawIndexed = true;
    const mn = String(insn.mnemonic || '').toLowerCase();
    if (mn === 'bl' || mn === 'b' || mn === 'blr' || mn === 'br') {
      const target = insn.target ?? insn.branchTarget ?? null;
      const symName = target != null && symbols ? String(symbols.nameAt(BigInt(target)) || '') : '';
      const rawText = symName || String(insn.comment || insn.opsText || '');
      if (/objc_getProperty/i.test(rawText)) return 'objc_getProperty';
      if (/objc_setProperty/i.test(rawText)) return 'objc_setProperty';
      if (/objc_storeStrong/i.test(rawText)) return 'objc_storeStrong';
      if (/objc_(?:loadWeak|storeWeak|initWeak|copyWeak|moveWeak|destroyWeak)/i.test(rawText)) return 'weak-helper';
      if (/objc_copyStruct/i.test(rawText)) return 'objc_copyStruct';
    }
  }
  if (sawIndexed) return 'indexed-ivar';
  return 'other';
}

async function diagnoseTruthAccessor(truthCand, world, diagCache) {
  if (!truthCand || !truthCand.accessors) return null;
  const getter = truthCand.accessors.getter || null;
  const setter = truthCand.accessors.setter || null;
  if (!getter && !setter) return null;

  const hasVerifiedGetter = (truthCand.evidence || []).some((e) => e.code === 'getter-verified');
  const hasVerifiedSetter = (truthCand.evidence || []).some((e) => e.code === 'setter-verified');
  const hasAccessProven = (truthCand.evidence || []).some((e) => e.code === 'access-proven');
  const verified = hasVerifiedGetter || hasVerifiedSetter || hasAccessProven || !!truthCand.verified;

  const failureReasons = [];
  if (!verified && world.analyze) {
    for (const [which, m] of [['getter', getter], ['setter', setter]]) {
      if (!m || m.addr == null) continue;
      const cacheKey = `${which}:${m.addr.toString()}`;
      let reason = diagCache.get(cacheKey);
      if (!reason) {
        try {
          const r = world.program ? world.program.functionRange(m.addr) : null;
          const model = await world.analyze(m.addr, r ? r.end : null);
          reason = classifyAccessorFailureModel(model, world.symbols);
        } catch {
          reason = 'other';
        }
        diagCache.set(cacheKey, reason);
      }
      failureReasons.push(reason);
    }
  }
  return {
    hasGetter: Boolean(getter),
    hasSetter: Boolean(setter),
    verified,
    verifiedVia: verified ? extractCandidateVerifiedVias(truthCand) : [],
    failureReasons: [...new Set(failureReasons)].sort(cmpStr),
  };
}

/* ── Verification `via` extraction & candidate serialization ──── */

export function extractEvidenceVia(ev) {
  const raw = ev?.detail?.via ?? ev?.via ?? null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractCandidateVerifiedVias(cand) {
  const vias = new Set();
  const isVerified = Boolean(cand?.verified || (cand?.fusion?.verified && cand.fusion.verified > 0));
  for (const e of cand?.evidence || []) {
    if (!e) continue;
    const isVerEv = e.kind === 'verified' || VERIFIED_EVIDENCE_CODES.has(e.code);
    if (!isVerEv) continue;
    const via = extractEvidenceVia(e);
    if (via) vias.add(via);
  }
  const candProofVia = cand?.proof?.via ?? cand?.verification?.via ?? null;
  if (typeof candProofVia === 'string' && candProofVia.trim()) {
    vias.add(candProofVia.trim());
  }
  if (Array.isArray(cand?.proofs)) {
    for (const pr of cand.proofs) {
      if (typeof pr?.via === 'string' && pr.via.trim()) vias.add(pr.via.trim());
    }
  }
  if (Array.isArray(cand?.verifiedVia)) {
    for (const v of cand.verifiedVia) {
      if (typeof v === 'string' && v.trim()) vias.add(v.trim());
    }
  }
  if (vias.size === 0 && isVerified) {
    vias.add('unspecified');
  }
  return [...vias].sort(cmpStr);
}

function serializeCandidate(cand, rank, isTruth) {
  const fusion = cand.fusion || {};
  const appliedByCode = new Map();
  for (const it of fusion.items || []) {
    appliedByCode.set(it.code, (appliedByCode.get(it.code) || 0) + (it.applied || 0));
  }
  const evList = (cand.evidence || []).map((e) => {
    const item = {
      code: e.code,
      family: e.family || null,
      kind: e.kind || null,
      strength: round6(e.strength ?? 1),
      lr: round6(e.lr ?? 1),
      applied: round6(appliedByCode.get(e.code) ?? 0),
    };
    const via = extractEvidenceVia(e);
    if (via !== null) item.via = via;
    if (e.detail?.measured === true) item.measured = true;
    return item;
  });
  const typeObj = cand.type || cand.field?.type || cand.field?.declaredType || null;
  const rawType = typeObj?.raw || null;
  const verified = Boolean(cand.verified || (fusion.verified && fusion.verified > 0));
  return {
    rank,
    isTruth,
    className: cand.className || null,
    fieldName: cand.field?.name || cand.fieldName || null,
    offset: cand.offset ?? null,
    physicalOffsetKnown: cand.physicalOffsetKnown !== undefined
      ? Boolean(cand.physicalOffsetKnown)
      : (cand.offset != null),
    size: cand.size ?? null,
    typeClass: classifyTypeClass(typeObj, rawType),
    source: cand.source || 'objc',
    recallLane: Boolean(cand.recallLane),
    verified,
    verifiedVia: verified ? extractCandidateVerifiedVias(cand) : [],
    probability: round6(fusion.probability ?? cand.probability ?? 0),
    rawProbability: round6(fusion.rawProbability ?? fusion.probability ?? 0),
    logOdds: round6(fusion.logOdds ?? 0),
    rawLogOdds: round6(fusion.rawLogOdds ?? fusion.logOdds ?? 0),
    independentGroups: fusion.independentGroups ?? 0,
    groups: Array.isArray(fusion.groups) ? fusion.groups.slice().sort(cmpStr) : [],
    evidence: evList,
  };
}

function isTruthMatch(cand, truth) {
  if (!cand || !truth) return false;
  const cField = cand.field?.name || cand.fieldName || null;
  if (cand.className === truth.className && cField === truth.fieldName) return true;
  if (truth.language === 'swift' || truth.language === 'cxx') {
    const shortCls = truth.className.includes('.') ? truth.className.split('.').at(-1) : truth.className;
    if ((cand.className === truth.className || cand.className === shortCls)
      && (cField === truth.fieldName || (cField && cField.replace(/^_+/, '') === truth.fieldName.replace(/^_+/, '')))) {
      return true;
    }
  }
  return false;
}

/* ── Metrics accumulator & merger (D1 / D2 / D6 / D11 / D12) ──── */

function createMetricsAccumulator() {
  const typeStats = {};
  for (const tc of TYPE_CLASSES) {
    typeStats[tc] = {
      total: 0, top1Correct: 0, confirmed: 0, likely: 0,
      hasSizeFits: 0, hasStorageConsistent: 0, hasAccessProven: 0, verified: 0,
    };
  }
  const evidenceCounts = {};
  for (const code of TRACKED_NEW_EVIDENCE_CODES) {
    evidenceCounts[code] = { total: 0, truth: 0 };
  }
  return {
    totalQueries: 0,
    perBinary: {},
    evidenceCounts,
    verifiedByVia: {
      truth: {},
      allCandidates: {},
    },
    D1: typeStats,
    D2: {
      totalWithAccessor: 0,
      verifiedCount: 0,
      unverifiedCount: 0,
      verifiedByVia: {},
      failureReasons: {
        'indexed-ivar': 0,
        'objc_setProperty': 0,
        'objc_storeStrong': 0,
        'weak-helper': 0,
        'objc_getProperty': 0,
        'objc_copyStruct': 0,
        'over-40-insns': 0,
        other: 0,
      },
    },
    D6: {
      truthTotal: 0,
      truthInCandidates: 0,
      truthMissing: 0,
      truthVerified: 0,
      truthUnverified: 0,
      truthInRecallLane: 0,
      truthOutsideVerifyWindow: 0,
      wrongTotal: 0,
      wrongTopVerified: 0,
      wrongTruthUnverified: 0,
    },
    D11: {
      exactTotal: 0,
      exactMultiAsked: 0,
      exactMultiAskedWrong: 0,
      exactMultiAskedFalseConfirmed: 0,
      exactSpellingDistinctCount: 0,
    },
    D12: {
      confirmedTotal: 0,
      confirmedCorrect: 0,
      confirmedWrong: 0,
      likelyTotal: 0,
      likelyCorrect: 0,
      likelyWrong: 0,
      confirmedWrongWithUnverifiedTruth: 0,
      confirmedWithUnverifiedNameRival: 0,
    },
  };
}

function mergeAccumulators(dest, part) {
  dest.totalQueries += part.totalQueries;
  for (const [binId, b] of Object.entries(part.perBinary)) {
    dest.perBinary[binId] = b;
  }
  for (const [code, counts] of Object.entries(part.evidenceCounts || {})) {
    if (!dest.evidenceCounts[code]) dest.evidenceCounts[code] = { total: 0, truth: 0 };
    dest.evidenceCounts[code].total += counts.total || 0;
    dest.evidenceCounts[code].truth += counts.truth || 0;
  }
  for (const bucket of ['truth', 'allCandidates']) {
    for (const [via, count] of Object.entries(part.verifiedByVia?.[bucket] || {})) {
      dest.verifiedByVia[bucket][via] = (dest.verifiedByVia[bucket][via] || 0) + (count || 0);
    }
  }
  for (const tc of TYPE_CLASSES) {
    const d = dest.D1[tc];
    const p = part.D1[tc];
    for (const k of ['total', 'top1Correct', 'confirmed', 'likely', 'hasSizeFits', 'hasStorageConsistent', 'hasAccessProven', 'verified']) {
      d[k] += p[k] || 0;
    }
  }
  dest.D2.totalWithAccessor += part.D2.totalWithAccessor;
  dest.D2.verifiedCount += part.D2.verifiedCount;
  dest.D2.unverifiedCount += part.D2.unverifiedCount;
  for (const [via, count] of Object.entries(part.D2.verifiedByVia || {})) {
    dest.D2.verifiedByVia[via] = (dest.D2.verifiedByVia[via] || 0) + (count || 0);
  }
  for (const k of Object.keys(dest.D2.failureReasons)) {
    dest.D2.failureReasons[k] += part.D2.failureReasons[k] || 0;
  }
  for (const k of Object.keys(dest.D6)) dest.D6[k] += part.D6[k] || 0;
  for (const k of Object.keys(dest.D11)) dest.D11[k] += part.D11[k] || 0;
  for (const k of Object.keys(dest.D12)) dest.D12[k] += part.D12[k] || 0;
}

function finalizeMetrics(acc, corpusSha256, config) {
  const rate = (num, den) => (den > 0 ? round6(num / den) : null);

  const sortCountMap = (obj) => {
    const out = {};
    for (const k of Object.keys(obj || {}).sort(cmpStr)) out[k] = obj[k];
    return out;
  };

  const d1Final = {};
  for (const tc of TYPE_CLASSES) {
    const s = acc.D1[tc];
    d1Final[tc] = {
      ...s,
      top1Rate: rate(s.top1Correct, s.total),
      confirmedRate: rate(s.confirmed, s.total),
      likelyRate: rate(s.likely, s.total),
      sizeFitsRate: rate(s.hasSizeFits, s.total),
      storageConsistentRate: rate(s.hasStorageConsistent, s.total),
      accessProvenRate: rate(s.hasAccessProven, s.total),
      verifiedRate: rate(s.verified, s.total),
    };
  }

  const d2Final = {
    ...acc.D2,
    verifiedByVia: sortCountMap(acc.D2.verifiedByVia),
    verifiedRate: rate(acc.D2.verifiedCount, acc.D2.totalWithAccessor),
  };

  const evidenceCountsFinal = {};
  for (const code of Object.keys(acc.evidenceCounts || {}).sort(cmpStr)) {
    evidenceCountsFinal[code] = acc.evidenceCounts[code];
  }
  const verifiedByViaFinal = {
    truth: sortCountMap(acc.verifiedByVia?.truth),
    allCandidates: sortCountMap(acc.verifiedByVia?.allCandidates),
  };

  const d12Final = {
    ...acc.D12,
    confirmedPrecision: rate(acc.D12.confirmedCorrect, acc.D12.confirmedTotal),
    likelyPrecision: rate(acc.D12.likelyCorrect, acc.D12.likelyTotal),
  };

  const perBinaryFinal = {};
  for (const binId of Object.keys(acc.perBinary).sort(cmpStr)) {
    const b = acc.perBinary[binId];
    const byKind = {};
    for (const k of QUERY_KINDS) {
      const ks = b.byKind[k];
      byKind[k] = {
        ...ks,
        top1Rate: rate(ks.top1Correct, ks.total),
      };
    }
    perBinaryFinal[binId] = {
      binarySha256: b.binarySha256 || null,
      extraction: b.extraction,
      totalQueries: b.totalQueries,
      top1Correct: b.top1Correct,
      top1Rate: rate(b.top1Correct, b.totalQueries),
      truthMissing: b.truthMissing,
      verdicts: b.verdicts,
      confirmedErrors: b.confirmedErrors,
      likelyErrors: b.likelyErrors,
      byKind,
    };
  }

  return {
    schema: CORPUS_SCHEMA_VERSION,
    corpusSha256,
    config,
    totalQueries: acc.totalQueries,
    perBinary: perBinaryFinal,
    metrics: {
      evidenceCounts: evidenceCountsFinal,
      verifiedByVia: verifiedByViaFinal,
      D1: d1Final,
      D2: d2Final,
      D6: acc.D6,
      D11: acc.D11,
      D12: d12Final,
    },
  };
}

/* ── Single-target builder (runs in-process for 1 binary) ─────── */

async function buildSingleTarget(target, options) {
  const sample = Number.isSafeInteger(options.sample) && options.sample >= 0
    ? options.sample
    : DEFAULT_STRATIFIED_SAMPLE;
  const maxCandidates = Number.isSafeInteger(options.maxCandidates) && options.maxCandidates >= 1
    ? options.maxCandidates : 64;
  const useVerify = options.verify !== false;
  const log = options.log || (() => {});

  const binAbs = path.resolve(ROOT, target.binaryPath);
  const oracleAbs = path.resolve(ROOT, target.oraclePath);
  if (!fs.existsSync(binAbs)) throw new Error(`Missing real binary fixture: ${target.binaryPath}`);
  if (!fs.existsSync(oracleAbs)) throw new Error(`Missing oracle fixture: ${target.oraclePath}`);

  const t0 = performance.now();
  log(`[L8] Loading ${target.id}...`);
  let oracle = JSON.parse(zlib.gunzipSync(fs.readFileSync(oracleAbs)).toString('utf8'));
  const world = await openBinary(target.binaryPath, { strings: true, texts: false });
  const swiftData = await extractSwiftStoredProperties(world);
  const cxxRtti = extractCxxRttiStats(binAbs);
  const cxxMembers = extractCxxNamedMembers(oracle, world);
  log(`[L8] Loaded ${target.id} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

  const objcOracleClassesCount = Array.isArray(oracle.objcClasses) ? oracle.objcClasses.length : 0;
  const objcRecords = buildObjcTruthRecords(oracle, world);
  oracle = null; // Release parsed oracle JSON before query execution
  const objcByKind = generateObjcQueries(objcRecords);

  const allByKind = {
    exact: objcByKind.exact,
    tail2: objcByKind.tail2,
    head2: objcByKind.head2,
    rev2: objcByKind.rev2,
    plural: objcByKind.plural,
    property: objcByKind.property,
    cxx: cxxMembers.uniqueMembers,
    swift: swiftData.uniqueStoredProperties,
  };

  const acc = createMetricsAccumulator();
  const binAcc = {
    binarySha256: cxxRtti.binarySha256,
    extraction: {
      objcOracleClasses: objcOracleClassesCount,
      objcFieldIndexClasses: world.fields.classCount,
      objcFieldIndexIvars: world.fields.fieldCount,
      objcTruthIvars: objcRecords.length,
      swiftTypes: swiftData.totalTypes,
      swiftStoredProperties: swiftData.totalStoredProperties,
      swiftUniqueQueries: swiftData.uniqueStoredProperties.length,
      cxxRttiVtables: cxxRtti.vtables,
      cxxRttiUniqueClasses: cxxRtti.uniqueClasses,
      cxxRttiLinkedFunctions: cxxRtti.linkedFunctions,
      cxxMangledSymbols: cxxMembers.totalCxxSymbols,
      cxxUniqueMemberQueries: cxxMembers.uniqueMembers.length,
      populationByKind: Object.fromEntries(QUERY_KINDS.map((k) => [k, allByKind[k].length])),
    },
    totalQueries: 0,
    top1Correct: 0,
    truthMissing: 0,
    verdicts: { confirmed: 0, likely: 0, ambiguous: 0, none: 0 },
    confirmedErrors: 0,
    likelyErrors: 0,
    byKind: Object.fromEntries(QUERY_KINDS.map((k) => [k, {
      population: allByKind[k].length,
      total: 0,
      top1Correct: 0,
      truthMissing: 0,
      confirmed: 0,
      confirmedErrors: 0,
      likely: 0,
      likelyErrors: 0,
    }])),
  };
  acc.perBinary[target.id] = binAcc;

  const jsonlLines = [];
  const diagCache = new Map();

  const realBgPool = [];
  if (world.fields && world.fields.classes instanceof Map) {
    for (const cls of world.fields.classes.values()) {
      const propMap = new Map((cls.properties || []).map((pr) => [pr.ivar, pr]));
      for (const iv of cls.ivars || []) {
        if (!iv || !iv.name) continue;
        realBgPool.push({ cls, iv, prop: propMap.get(iv.name) || null });
      }
    }
    realBgPool.sort((a, b) =>
      (a.cls.name < b.cls.name ? -1 : a.cls.name > b.cls.name ? 1 : 0)
      || (a.iv.name < b.iv.name ? -1 : a.iv.name > b.iv.name ? 1 : 0));
  }

  for (const kind of QUERY_KINDS) {
    const sampled = stride(allByKind[kind], sample);
    const kt0 = performance.now();
    const kAcc = binAcc.byKind[kind];

    for (let i = 0; i < sampled.length; i++) {
      const q = sampled[i];
      const goal = parseGoal(q.query);
      if (!goal) continue;

      const res = await pinpointField({
        goal,
        fields: world.fields,
        swiftModel: swiftData.swiftModel,
        cxxMembers: cxxMembers.cxxMembers,
        program: world.program,
        symbols: world.symbols,
        strings: world.strings,
        analyze: useVerify ? world.analyze : null,
        scanAccess: null,
        limit: 400,
        legacySizeFits: false,
        mapExactTierToAsked: false,
        evidenceTable: null,
        calibration: null,
      });

      const cands = Array.isArray(res?.candidates) ? res.candidates : [];
      const top = res?.top || cands[0] || null;
      const verdict = res?.verdict || 'none';

      let truthIdx = -1;
      for (let ci = 0; ci < cands.length; ci++) {
        if (isTruthMatch(cands[ci], q.truth)) {
          truthIdx = ci;
          break;
        }
      }
      const truthCand = truthIdx >= 0 ? cands[truthIdx] : null;
      const topCorrect = Boolean(top && isTruthMatch(top, q.truth));
      const truthInCandidates = truthIdx >= 0;
      const truthRank = truthIdx >= 0 ? truthIdx + 1 : null;

      let d11Collision = false;
      let d11SpellingDistinct = false;
      if (kind === 'exact') {
        const askedCands = cands.filter((c) => (c.evidence || []).some((e) => EXACT_NAME_EVIDENCE_CODES.has(e.code)));
        if (askedCands.length >= 2) {
          d11Collision = true;
          const exactPlainMatches = askedCands.filter((c) => {
            const fn = c.field?.name || c.fieldName || '';
            return fn.replace(/^_+/, '') === q.query;
          });
          if (exactPlainMatches.length === 1) d11SpellingDistinct = true;
        }
      }

      const topNameRank = (c) => {
        const codes = new Set((c?.evidence || []).map((e) => e.code));
        if (codes.has('field-name-exact-spelling')) return 5;
        if (codes.has('field-name-exact-normalized') || codes.has('field-name-asked')) return 4;
        if (codes.has('field-name-contains')) return 3;
        if (codes.has('field-name-exact')) return 3;
        if (codes.has('field-name-words')) return 2;
        if (codes.has('field-name-strong')) return 1;
        return 0;
      };
      const topNR = top ? topNameRank(top) : 0;
      const hasUnverifiedNameRival = Boolean(
        verdict === 'confirmed'
        && top
        && cands.slice(1).some((c) => !c.verified && !(c.fusion?.verified > 0) && topNameRank(c) >= topNR && topNR > 0)
      );

      const truthAccessorDiag = truthCand ? await diagnoseTruthAccessor(truthCand, world, diagCache) : null;

      acc.totalQueries++;
      binAcc.totalQueries++;
      kAcc.total++;
      if (topCorrect) {
        binAcc.top1Correct++;
        kAcc.top1Correct++;
      }
      if (!truthInCandidates) {
        binAcc.truthMissing++;
        kAcc.truthMissing++;
      }
      if (Object.hasOwn(binAcc.verdicts, verdict)) binAcc.verdicts[verdict]++;
      if (verdict === 'confirmed') {
        kAcc.confirmed++;
        acc.D12.confirmedTotal++;
        if (topCorrect) acc.D12.confirmedCorrect++;
        else {
          acc.D12.confirmedWrong++;
          binAcc.confirmedErrors++;
          kAcc.confirmedErrors++;
          if (!truthCand || (!truthCand.verified && !(truthCand.fusion?.verified > 0))) {
            acc.D12.confirmedWrongWithUnverifiedTruth++;
          }
        }
        if (hasUnverifiedNameRival) acc.D12.confirmedWithUnverifiedNameRival++;
      } else if (verdict === 'likely') {
        kAcc.likely++;
        acc.D12.likelyTotal++;
        if (topCorrect) acc.D12.likelyCorrect++;
        else {
          acc.D12.likelyWrong++;
          binAcc.likelyErrors++;
          kAcc.likelyErrors++;
        }
      }

      const tc = TYPE_CLASSES.includes(q.truth.typeClass) ? q.truth.typeClass : 'unknown';
      const d1 = acc.D1[tc];
      d1.total++;
      if (topCorrect) d1.top1Correct++;
      if (verdict === 'confirmed' && topCorrect) d1.confirmed++;
      if (verdict === 'likely' && topCorrect) d1.likely++;
      if (truthCand && (truthCand.evidence || []).some((e) => e.code === 'size-fits')) d1.hasSizeFits++;
      if (truthCand && (truthCand.evidence || []).some((e) => e.code === 'storage-consistent')) d1.hasStorageConsistent++;
      if (truthCand && (truthCand.evidence || []).some((e) => e.code === 'access-proven')) d1.hasAccessProven++;
      if (truthCand && (truthCand.verified || truthCand.fusion?.verified > 0)) d1.verified++;

      if (truthAccessorDiag) {
        acc.D2.totalWithAccessor++;
        if (truthAccessorDiag.verified) {
          acc.D2.verifiedCount++;
          for (const via of truthAccessorDiag.verifiedVia || []) {
            acc.D2.verifiedByVia[via] = (acc.D2.verifiedByVia[via] || 0) + 1;
          }
        } else {
          acc.D2.unverifiedCount++;
          for (const reason of truthAccessorDiag.failureReasons) {
            if (Object.hasOwn(acc.D2.failureReasons, reason)) acc.D2.failureReasons[reason]++;
            else acc.D2.failureReasons.other++;
          }
        }
      }

      acc.D6.truthTotal++;
      if (truthInCandidates) {
        acc.D6.truthInCandidates++;
        const tv = Boolean(truthCand.verified || truthCand.fusion?.verified > 0);
        if (tv) acc.D6.truthVerified++;
        else acc.D6.truthUnverified++;
        if (truthCand.recallLane) acc.D6.truthInRecallLane++;
        if (!tv && !truthCand.recallLane && truthCand.source !== 'cxx' && (truthRank > 12 || (res?.checked ?? 0) >= 12)) {
          acc.D6.truthOutsideVerifyWindow++;
        }
      } else {
        acc.D6.truthMissing++;
      }
      if (!topCorrect) {
        acc.D6.wrongTotal++;
        if (top && (top.verified || top.fusion?.verified > 0)) acc.D6.wrongTopVerified++;
        if (!truthCand || (!truthCand.verified && !(truthCand.fusion?.verified > 0))) {
          acc.D6.wrongTruthUnverified++;
        }
      }

      if (kind === 'exact') {
        acc.D11.exactTotal++;
        if (d11Collision) {
          acc.D11.exactMultiAsked++;
          if (d11SpellingDistinct) acc.D11.exactSpellingDistinctCount++;
          if (!topCorrect) acc.D11.exactMultiAskedWrong++;
          if (!topCorrect && verdict === 'confirmed') acc.D11.exactMultiAskedFalseConfirmed++;
        }
      }

      const serializedCands = [];
      const keepLimit = Math.min(cands.length, maxCandidates);
      for (let ci = 0; ci < keepLimit; ci++) {
        serializedCands.push(serializeCandidate(cands[ci], ci + 1, ci === truthIdx));
      }
      if (truthIdx >= keepLimit) {
        serializedCands.push(serializeCandidate(cands[truthIdx], truthIdx + 1, true));
      }
      // Stratified real-ivar background negatives outside the narrowed shortlist prevent
      // selection-bias collapse of name-evidence LRs and low-score calibration bins as
      // narrowing improves, while preserving true non-name H0 distributions (e.g. storage-consistent).
      const bgTargetCount = Math.min(8, Math.max(0, maxCandidates - serializedCands.length));
      if (bgTargetCount > 0 && truthInCandidates && realBgPool.length > 0) {
        const priorN = res?.priorCandidates || res?.universe || 200;
        const seenKeys = new Set(serializedCands.map((sc) => `${sc.className || ''}.${sc.fieldName || ''}`));
        const truthKey = `${q.truth?.className || ''}.${q.truth?.fieldName || ''}`;
        const seed = (i * 131 + kind.length * 17 + realBgPool.length) % realBgPool.length;
        const step = Math.max(1, Math.floor(realBgPool.length / (bgTargetCount + 3)));
        let added = 0;
        for (let probe = 0; probe < realBgPool.length && added < bgTargetCount; probe++) {
          const item = realBgPool[(seed + probe * step) % realBgPool.length];
          const k = `${item.cls.name}.${item.iv.name}`;
          if (k === truthKey || seenKeys.has(k)) continue;
          seenKeys.add(k);
          const builtEv = buildFieldEvidence({
            cls: item.cls,
            iv: item.iv,
            prop: item.prop,
            nameHit: null,
            propHit: null,
            source: 'objc',
          }, goal, { pointerBytes: 8 });
          const fused = fuse(builtEv.evidence, { candidates: priorN });
          serializedCands.push(serializeCandidate({
            className: item.cls.name,
            field: item.iv,
            source: 'objc',
            recallLane: false,
            typeClass: builtEv.typeClass,
            fusion: fused,
            verified: false,
            verifications: [],
            askedByName: false,
            evidence: builtEv.evidence,
          }, serializedCands.length + 1, false));
          added++;
        }
      }

      for (const sc of serializedCands) {
        const seenEvCodes = new Set();
        for (const ev of sc.evidence || []) {
          if (!ev?.code || seenEvCodes.has(ev.code)) continue;
          seenEvCodes.add(ev.code);
          if (!acc.evidenceCounts[ev.code]) acc.evidenceCounts[ev.code] = { total: 0, truth: 0 };
          acc.evidenceCounts[ev.code].total++;
          if (sc.isTruth) acc.evidenceCounts[ev.code].truth++;
        }
        if (sc.verified) {
          for (const via of sc.verifiedVia || []) {
            acc.verifiedByVia.allCandidates[via] = (acc.verifiedByVia.allCandidates[via] || 0) + 1;
            if (sc.isTruth) {
              acc.verifiedByVia.truth[via] = (acc.verifiedByVia.truth[via] || 0) + 1;
            }
          }
        }
      }

      const record = {
        binary: target.id,
        binarySha256: cxxRtti.binarySha256,
        queryId: `${target.id}:${kind}:${i}`,
        kind,
        query: q.query,
        truth: q.truth,
        verdict,
        universe: res?.universe ?? 0,
        priorCandidates: res?.priorCandidates ?? 0,
        checked: res?.checked ?? 0,
        missing: Array.isArray(res?.missing) ? res.missing.slice() : [],
        truthInCandidates,
        truthRank,
        topCorrect,
        topTypeClass: top ? classifyTypeClass(top.type || top.field?.type, top.type?.raw) : null,
        d11Collision,
        d12UnverifiedRival: hasUnverifiedNameRival,
        truthAccessorDiag,
        candidates: serializedCands,
      };
      jsonlLines.push(canonicalJson(record));
    }
    log(`[L8] ${target.id} / ${kind}: ${kAcc.top1Correct}/${kAcc.total} (pop ${allByKind[kind].length}) in ${((performance.now() - kt0) / 1000).toFixed(1)}s`);
  }

  return { jsonlLines, acc };
}

/* ── Multi-target orchestrator (isolated child process per binary) ── */

export async function buildCorpus(options = {}) {
  const sample = Number.isSafeInteger(options.sample) && options.sample >= 0
    ? options.sample
    : DEFAULT_STRATIFIED_SAMPLE;
  const maxCandidates = Number.isSafeInteger(options.maxCandidates) && options.maxCandidates >= 1
    ? options.maxCandidates : 64;
  const targetFilter = Array.isArray(options.targets) && options.targets.length
    ? new Set(options.targets) : null;
  const targets = DEFAULT_TARGETS.filter((t) => !targetFilter || targetFilter.has(t.id));
  const useVerify = options.verify !== false;
  const log = options.log || (() => {});
  const outDir = options.outDir || path.resolve(ROOT, '.cache/pinpoint-corpus');

  const mergedLines = [];
  const mergedAcc = createMetricsAccumulator();

  if (targets.length === 1 || options.inProcess === true) {
    for (const target of targets) {
      const part = await buildSingleTarget(target, { sample, maxCandidates, verify: useVerify, log });
      for (const line of part.jsonlLines) mergedLines.push(line);
      mergeAccumulators(mergedAcc, part.acc);
    }
  } else {
    fs.mkdirSync(outDir, { recursive: true });
    for (const target of targets) {
      const partPrefix = path.join(outDir, `.part-${target.id}-${process.pid}`);
      const childArgs = [
        '--max-old-space-size=2048',
        THIS_FILE,
        `--worker-target=${target.id}`,
        `--worker-prefix=${partPrefix}`,
        `--sample=${sample}`,
        `--max-candidates=${maxCandidates}`,
      ];
      if (!useVerify) childArgs.push('--no-verify');
      const res = spawnSync(process.execPath, childArgs, {
        cwd: ROOT,
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      if (res.status !== 0) {
        throw new Error(`Worker for target ${target.id} failed with exit code ${res.status} (signal ${res.signal})`);
      }
      const partJsonl = fs.readFileSync(partPrefix + '.jsonl', 'utf8');
      const partAcc = JSON.parse(fs.readFileSync(partPrefix + '.acc.json', 'utf8'));
      for (const line of partJsonl.split('\n')) {
        if (line.trim()) mergedLines.push(line);
      }
      mergeAccumulators(mergedAcc, partAcc);
      fs.rmSync(partPrefix + '.jsonl', { force: true });
      fs.rmSync(partPrefix + '.acc.json', { force: true });
    }
  }

  const jsonlBody = mergedLines.length ? mergedLines.join('\n') + '\n' : '';
  const corpusSha256 = sha256Hex(jsonlBody);
  const config = {
    sample,
    maxCandidates,
    targets: targets.map((t) => t.id),
    verify: useVerify,
  };
  const summary = finalizeMetrics(mergedAcc, corpusSha256, config);
  const summaryBody = canonicalJson(summary) + '\n';
  const summarySha256 = sha256Hex(summaryBody);

  return { jsonlBody, corpusSha256, summary, summaryBody, summarySha256 };
}

export function canonicalizeTargets(rawTargets) {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return DEFAULT_TARGETS.map((t) => t.id);
  }
  const requestedSet = new Set(rawTargets);
  const canonical = DEFAULT_TARGETS.filter((t) => requestedSet.has(t.id)).map((t) => t.id);
  const unknown = [...requestedSet]
    .filter((id) => !DEFAULT_TARGETS.some((t) => t.id === id))
    .sort(cmpStr);
  return [...canonical, ...unknown];
}

export function verifyCorpusArtifactsOnDisk({ jsonlPath, summaryPath, expectedRun, opts }) {
  if (!fs.existsSync(jsonlPath)) {
    return { ok: false, reason: `corpus JSONL missing: ${jsonlPath}`, details: [] };
  }
  if (!fs.existsSync(summaryPath)) {
    return { ok: false, reason: `corpus summary missing: ${summaryPath}`, details: [] };
  }

  const diskJsonlBytes = fs.readFileSync(jsonlPath);
  const diskJsonlSha256 = sha256Hex(diskJsonlBytes);
  const diskSummaryRaw = fs.readFileSync(summaryPath, 'utf8');

  let existingMeta = null;
  try {
    existingMeta = JSON.parse(diskSummaryRaw);
  } catch (err) {
    return { ok: false, reason: `invalid JSON in ${summaryPath}: ${err?.message || err}`, details: [] };
  }

  const requestedTargets = canonicalizeTargets(opts?.targets);
  const configMatches = Boolean(
    existingMeta
    && existingMeta.config
    && existingMeta.config.sample === opts.sample
    && existingMeta.config.maxCandidates === opts.maxCandidates
    && existingMeta.config.verify === opts.verify
    && JSON.stringify(existingMeta.config.targets) === JSON.stringify(requestedTargets)
  );
  if (!configMatches) {
    return {
      ok: false,
      reason: `config mismatch against ${summaryPath}`,
      details: [
        `expected config: ${canonicalJson({ sample: opts.sample, maxCandidates: opts.maxCandidates, targets: requestedTargets, verify: opts.verify })}`,
        `actual   config: ${canonicalJson(existingMeta?.config || null)}`,
      ],
    };
  }

  if (diskJsonlSha256 !== expectedRun.corpusSha256 || existingMeta.corpusSha256 !== expectedRun.corpusSha256) {
    return {
      ok: false,
      reason: `corpus JSONL SHA-256 mismatch against ${jsonlPath}`,
      details: [
        `expected corpusSha256:  ${expectedRun.corpusSha256}`,
        `disk jsonl sha256:      ${diskJsonlSha256}`,
        `summary corpusSha256:   ${existingMeta.corpusSha256}`,
      ],
    };
  }

  const diskSummaryCanonical = canonicalJson(existingMeta) + '\n';
  const diskSummarySha256 = sha256Hex(diskSummaryCanonical);
  if (diskSummaryCanonical !== expectedRun.summaryBody || diskSummarySha256 !== expectedRun.summarySha256) {
    return {
      ok: false,
      reason: `summary canonical content mismatch against ${summaryPath}`,
      details: [
        `expected summarySha256: ${expectedRun.summarySha256}`,
        `actual   summarySha256: ${diskSummarySha256}`,
      ],
    };
  }

  return { ok: true, corpusSha256: diskJsonlSha256, summarySha256: diskSummarySha256 };
}

/* ── CLI entry point ──────────────────────────────────────────── */

function parseArgs(argv) {
  const opts = {
    sample: DEFAULT_STRATIFIED_SAMPLE,
    maxCandidates: 64,
    targets: null,
    outDir: path.resolve(ROOT, '.cache/pinpoint-corpus'),
    check: false,
    doubleRun: false,
    json: false,
    verify: true,
    write: true,
    workerTarget: null,
    workerPrefix: null,
  };
  for (const arg of argv) {
    if (arg === '--check') opts.check = true;
    else if (arg === '--double-run') opts.doubleRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-verify') opts.verify = false;
    else if (arg === '--no-write') opts.write = false;
    else if (arg === '--all') opts.sample = 0;
    else if (arg.startsWith('--sample=')) {
      const val = arg.slice('--sample='.length);
      opts.sample = val === 'all' ? 0 : Number.parseInt(val, 10);
      if (!Number.isSafeInteger(opts.sample) || opts.sample < 0) {
        throw new Error(`Invalid --sample value: ${val}`);
      }
    } else if (arg.startsWith('--max-candidates=')) {
      opts.maxCandidates = Number.parseInt(arg.slice('--max-candidates='.length), 10);
    } else if (arg.startsWith('--targets=')) {
      opts.targets = arg.slice('--targets='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = path.resolve(ROOT, arg.slice('--out-dir='.length));
    } else if (arg.startsWith('--worker-target=')) {
      opts.workerTarget = arg.slice('--worker-target='.length);
    } else if (arg.startsWith('--worker-prefix=')) {
      opts.workerPrefix = arg.slice('--worker-prefix='.length);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const log = opts.json ? () => {} : (msg) => process.stderr.write(msg + '\n');

  if (opts.workerTarget && opts.workerPrefix) {
    const target = DEFAULT_TARGETS.find((t) => t.id === opts.workerTarget);
    if (!target) throw new Error(`Unknown worker target: ${opts.workerTarget}`);
    const part = await buildSingleTarget(target, { ...opts, log });
    fs.writeFileSync(opts.workerPrefix + '.jsonl', part.jsonlLines.length ? part.jsonlLines.join('\n') + '\n' : '', 'utf8');
    fs.writeFileSync(opts.workerPrefix + '.acc.json', JSON.stringify(part.acc), 'utf8');
    return;
  }

  const jsonlPath = path.join(opts.outDir, 'pinpoint-corpus.jsonl');
  const summaryPath = path.join(opts.outDir, 'pinpoint-corpus.summary.json');

  if (opts.check) {
    if (opts.doubleRun) {
      const run1 = await buildCorpus({ ...opts, log });
      log('[L8] --check --double-run: running second isolated pass to verify determinism (read-only)...');
      const run2 = await buildCorpus({ ...opts, log });
      if (run1.corpusSha256 !== run2.corpusSha256 || run1.summarySha256 !== run2.summarySha256) {
        process.stderr.write(
          `[L8] FAIL: non-deterministic corpus generation\n`
          + `  run1 corpusSha256:  ${run1.corpusSha256}\n`
          + `  run2 corpusSha256:  ${run2.corpusSha256}\n`
          + `  run1 summarySha256: ${run1.summarySha256}\n`
          + `  run2 summarySha256: ${run2.summarySha256}\n`
        );
        process.exitCode = 1;
        return;
      }
      if (opts.json) process.stdout.write(JSON.stringify({ ok: true, mode: 'double-run', corpusSha256: run1.corpusSha256, totalQueries: run1.summary.totalQueries }, null, 2) + '\n');
      else process.stdout.write(`PASS: deterministic corpus SHA-256 verified across 2 runs (${run1.corpusSha256}, ${run1.summary.totalQueries} queries)\n`);
      return;
    }

    if (!fs.existsSync(jsonlPath) || !fs.existsSync(summaryPath)) {
      const missingFiles = [];
      if (!fs.existsSync(jsonlPath)) missingFiles.push(jsonlPath);
      if (!fs.existsSync(summaryPath)) missingFiles.push(summaryPath);
      process.stderr.write(`[L8] FAIL: corpus artifact(s) missing for --check: ${missingFiles.join(', ')}\n`);
      process.exitCode = 1;
      return;
    }

    const run1 = await buildCorpus({ ...opts, log });
    const checkResult = verifyCorpusArtifactsOnDisk({
      jsonlPath,
      summaryPath,
      expectedRun: run1,
      opts,
    });
    if (!checkResult.ok) {
      process.stderr.write(`[L8] FAIL: ${checkResult.reason}\n`);
      for (const detail of checkResult.details || []) {
        process.stderr.write(`  ${detail}\n`);
      }
      process.exitCode = 1;
      return;
    }
    if (opts.json) process.stdout.write(JSON.stringify({ ok: true, mode: 'compare-existing', corpusSha256: run1.corpusSha256, summarySha256: run1.summarySha256, totalQueries: run1.summary.totalQueries }, null, 2) + '\n');
    else process.stdout.write(`PASS: deterministic corpus and summary matched existing (${run1.corpusSha256}, ${run1.summary.totalQueries} queries)\n`);
    return;
  }

  const out = await buildCorpus({ ...opts, log });
  if (opts.write) {
    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.writeFileSync(jsonlPath, out.jsonlBody, 'utf8');
    fs.writeFileSync(summaryPath, JSON.stringify(out.summary, null, 2) + '\n', 'utf8');
    log(`[L8] Wrote ${jsonlPath} (${out.jsonlBody.length} bytes, sha256=${out.corpusSha256})`);
    log(`[L8] Wrote ${summaryPath}`);
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(out.summary, null, 2) + '\n');
  } else {
    process.stdout.write(`corpusSha256=${out.corpusSha256} totalQueries=${out.summary.totalQueries}\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`[L8] ERROR: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
