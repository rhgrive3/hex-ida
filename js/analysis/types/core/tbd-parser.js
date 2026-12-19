/**
 * Apple Text-Based Stub (.tbd v1–v4 YAML-subset & v5 JSON) Parser.
 * Spec: hex_ida_beyond_ida_design.md §18.3
 * Extracts: tbdVersion, installName, currentVersion, compatibilityVersion,
 * targets/archs, exported symbols, ObjC classes/ivars/eh-types, weak-defs, re-exports.
 * INV-005: ZERO imports from js/targets/architecture/.
 */

import { TIL_PRIM, HEX_KIND, CALL_CONV, makeHexTypeId } from './til-lite-data.js';

function unquote(s) {
  const t = String(s || '').trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    const inner = t.slice(1, -1);
    return t[0] === "'" ? inner.replace(/''/g, "'") : inner.replace(/\\(["\\])/g, '$1');
  }
  return t;
}

function findUnquotedClosingBracket(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) {
        if (quote === "'" && str[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ']') return i;
  }
  return -1;
}

function hasUnquotedCloseBracket(str) {
  return findUnquotedClosingBracket(str) >= 0;
}

// #9993: keep quote state across continued YAML lines, so a quoted
// comment or bracket cannot split the current export list. Each line is
// inspected once before the final parse (deep-audit-r12, multiline quotes).
function scanYamlLine(rawLine, quote) {
  let closed = false;
  let end = rawLine.length;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) {
        if (quote === "'" && rawLine[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ']') closed = true;
    if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) { end = i; break; }
  }
  return { stripped: rawLine.slice(0, end).trimEnd(), quote, closed };
}

function parseInlineArray(str) {
  const trimmed = str.trim();
  const startIdx = trimmed.startsWith('[') ? 1 : 0;
  const closeIdx = findUnquotedClosingBracket(trimmed.slice(startIdx));
  const inner = (closeIdx >= 0 ? trimmed.slice(startIdx, startIdx + closeIdx) : trimmed.slice(startIdx)).trim();
  if (!inner) return [];
  const items = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
        continue;
      }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        cur += "'";
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      const v = unquote(cur);
      if (v) items.push(v);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = unquote(cur);
  if (last) items.push(last);
  return items;
}

// #9993: invalid siblings in a v5 document must not discard the usable
// exports or reach the symbol lowerer (deep-audit-r12, v5 collections).
function parseTbdV5Json(text) {
  const invalid = reason => finalizeTbdResult({
    tbdVersion: 0, installName: '', exportSlices: [], error: 'Invalid TBD v5 JSON: ' + reason,
  });
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return invalid(err.message);
  }
  const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const string = v => typeof v === 'string' && v.length > 0;
  const strings = v => Array.isArray(v) ? v.filter(string) : [];
  const list = v => Array.isArray(v) ? v : [];
  if (!record(doc)) return invalid('root must be an object');
  const main = record(doc.main_library) ? doc.main_library : doc;
  const targets = list(main.target_info).map(t => t?.target).filter(string);
  const archs = Array.from(new Set(targets.map(t => t.split('-')[0]).filter(Boolean)));
  const field = (arr, key, fallback, otherwise) => {
    const first = list(arr).find(v => string(v?.[key]));
    return first?.[key] ?? (string(fallback) ? fallback : otherwise);
  };
  const installName = field(main.install_names, 'name', main.install_name, '');
  const currentVersion = field(main.current_versions, 'version', main.current_version, '1.0.0');
  const compatibilityVersion = field(main.compatibility_versions, 'version', main.compatibility_version, '1.0.0');

  const exportSlices = [];
  for (const exp of list(main.exported_symbols)) {
    if (!record(exp)) continue;
    const data = record(exp.data) ? exp.data : exp;
    const textSec = record(exp.text) ? exp.text : {};
    const available = strings(exp.targets);
    const sliceTargets = available.length ? available : targets;
    exportSlices.push({
      targets: sliceTargets,
      archs: sliceTargets.map(t => t.split('-')[0]).filter(Boolean),
      symbols: [...strings(textSec.global), ...strings(data.global)],
      objcClasses: strings(data.objc_class),
      objcIvars: strings(data.objc_ivar),
      objcEhTypes: strings(data.objc_eh_type),
      weakDefSymbols: [...strings(textSec.weak), ...strings(data.weak)],
      threadLocalSymbols: [...strings(textSec.thread_local), ...strings(data.thread_local)],
    });
  }

  const reExports = list(main.reexported_libraries).flatMap(re => strings(re?.names));
  return finalizeTbdResult({
    tbdVersion: 5,
    installName,
    currentVersion,
    compatibilityVersion,
    parentUmbrella: '',
    swiftAbiVersion: (Array.isArray(main.swift_abi) && main.swift_abi[0] && typeof main.swift_abi[0] === 'object')
      ? (main.swift_abi[0].abi ?? null)
      : null,
    flags: [],
    targets,
    archs,
    reExports,
    exportSlices,
  });
}

/**
 * Parses an Apple .tbd file (v1–v4 YAML subset or v5 JSON).
 * Multi-document YAML streams (--- !tapi-tbd ... --- !tapi-tbd ...) return the primary document
 * plus any embedded re-exported documents in `documents[]`.
 */
export function parseTbd(source) {
  const text = String(source || '').trim();
  if (!text) {
    return finalizeTbdResult({ tbdVersion: 0, installName: '', exportSlices: [] });
  }
  if (text.startsWith('{') || text.startsWith('[')) {
    return parseTbdV5Json(text);
  }

  // Split multi-document YAML on `---`
  const rawDocs = text
    .split(/^---\s*(?:!tapi-tbd[^\n]*)?$/m)
    .map((d) => d.replace(/^\.\.\.\s*$/m, '').trim())
    .filter(Boolean);

  const parsedDocs = rawDocs.map(parseSingleYamlTbd);
  /** @type {ReturnType<typeof finalizeTbdResult> & {documents?: typeof parsedDocs}} */
  const primary = parsedDocs[0] || finalizeTbdResult({ tbdVersion: 0, installName: '', exportSlices: [] });
  if (parsedDocs.length > 1) {
    primary.documents = parsedDocs;
  }
  return primary;
}

function parseSingleYamlTbd(docText) {
  const lines = docText.replace(/\r\n?/g, '\n').split('\n');
  let tbdVersion = 3;
  let installName = '';
  let currentVersion = '1.0.0';
  let compatibilityVersion = '1.0.0';
  let parentUmbrella = '';
  let swiftAbiVersion = null;
  let flags = [];
  let targets = [];
  let archs = [];
  const reExports = [];
  const exportSlices = [];

  let section = null; // 'exports' | 'reexports' | 'undefineds' | null
  let currentSlice = null;
  let sliceIndent = -1;
  let activeArrayKey = null;
  let activeArrayBuf = '';
  let arrayQuote = null;
  let activeBlockSeqKey = null;
  let activeBlockSeqIndent = -1;

  function flushArrayBuf() {
    if (!activeArrayKey) return;
    const items = parseInlineArray(activeArrayBuf);
    assignKeyValue(activeArrayKey, items);
    activeArrayKey = null;
    activeArrayBuf = '';
    arrayQuote = null;
  }

  function appendAll(target, items) {
    for (let i = 0; i < items.length; i++) target.push(items[i]);
  }

  function assignKeyValue(key, items) {
    if (section === 'exports' && currentSlice) {
      if (key === 'archs') appendAll(currentSlice.archs, items);
      else if (key === 'targets') {
        appendAll(currentSlice.targets, items);
        for (const t of items) {
          const a = t.split('-')[0];
          if (a && !currentSlice.archs.includes(a)) currentSlice.archs.push(a);
        }
      }
      else if (key === 'symbols') appendAll(currentSlice.symbols, items);
      else if (key === 'objc-classes') appendAll(currentSlice.objcClasses, items);
      else if (key === 'objc-ivars') appendAll(currentSlice.objcIvars, items);
      else if (key === 'objc-eh-types') appendAll(currentSlice.objcEhTypes, items);
      else if (key === 'weak-def-symbols' || key === 'weak-symbols') appendAll(currentSlice.weakDefSymbols, items);
      else if (key === 'thread-local-symbols') appendAll(currentSlice.threadLocalSymbols, items);
      else if (key === 're-exports') appendAll(reExports, items);
    } else if (section === 'reexports') {
      if (key === 'libraries' || key === 're-exports') appendAll(reExports, items);
    } else {
      if (key === 'archs') appendAll(archs, items);
      else if (key === 'targets') {
        appendAll(targets, items);
        for (const t of items) {
          const a = t.split('-')[0];
          if (a && !archs.includes(a)) archs.push(a);
        }
      }
      else if (key === 'flags') appendAll(flags, items);
      else if (key === 're-exports') appendAll(reExports, items);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const { stripped, quote, closed } = scanYamlLine(rawLine, activeArrayKey ? arrayQuote : null);
    arrayQuote = quote;
    const trim = stripped.trim();
    if (!trim || trim === '...') continue;

    // Continuation of a multi-line `[ ... ]` YAML array (HEX-751: quote-aware `]`)
    if (activeArrayKey) {
      activeArrayBuf += ' ' + trim;
      if (closed) {
        flushArrayBuf();
      }
      continue;
    }

    const indent = stripped.length - stripped.trimStart().length;

    // Continuation of a YAML block sequence (HEX-752: e.g. `symbols:\n  - _foo`)
    if (activeBlockSeqKey && trim.startsWith('- ')) {
      const seqItem = trim.slice(2).trim();
      const isSiblingSlice = section && sliceIndent >= 0 && indent <= sliceIndent && /^[A-Za-z0-9_-]+\s*:/.test(seqItem);
      if (!isSiblingSlice && indent >= activeBlockSeqIndent) {
        const val = unquote(seqItem);
        if (val) assignKeyValue(activeBlockSeqKey, [val]);
        continue;
      }
    }
    if (activeBlockSeqKey && indent <= activeBlockSeqIndent) {
      activeBlockSeqKey = null;
      activeBlockSeqIndent = -1;
    }

    // Top-level key
    if (indent === 0 && !(section && trim.startsWith('- '))) {
      activeBlockSeqKey = null;
      activeBlockSeqIndent = -1;
      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trim);
      if (!m) continue;
      const [, key, val] = m;
      if (key === 'exports' || key === 'reexported-libraries' || key === 'undefineds') {
        section = key === 'reexported-libraries' ? 'reexports' : key;
        currentSlice = null;
        sliceIndent = -1;
        continue;
      }
      section = null;
      currentSlice = null;
      sliceIndent = -1;
      if (key === 'tbd-version') tbdVersion = parseInt(unquote(val), 10) || 4;
      else if (key === 'install-name') installName = unquote(val);
      else if (key === 'current-version') currentVersion = unquote(val);
      else if (key === 'compatibility-version') compatibilityVersion = unquote(val);
      else if (key === 'parent-umbrella') parentUmbrella = unquote(val);
      else if (key === 'swift-abi-version' || key === 'swift-version') swiftAbiVersion = parseInt(unquote(val), 10) || null;
      else if (val.startsWith('[')) {
        if (hasUnquotedCloseBracket(val)) {
          assignKeyValue(key, parseInlineArray(val));
        } else {
          activeArrayKey = key;
          activeArrayBuf = val;
        }
      } else if (!val) {
        activeBlockSeqKey = key;
        activeBlockSeqIndent = indent;
      }
      continue;
    }

    // Inside exports / reexports list
    if (section === 'exports' || section === 'reexports') {
      const isNewItem = trim.startsWith('- ');
      const itemBody = isNewItem ? trim.slice(2).trim() : trim;

      if (isNewItem) sliceIndent = indent;
      if (isNewItem && section === 'exports') {
        activeBlockSeqKey = null;
        activeBlockSeqIndent = -1;
        currentSlice = {
          targets: [],
          archs: [],
          symbols: [],
          objcClasses: [],
          objcIvars: [],
          objcEhTypes: [],
          weakDefSymbols: [],
          threadLocalSymbols: [],
        };
        exportSlices.push(currentSlice);
      }

      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(itemBody);
      if (m) {
        const [, key, val] = m;
        activeBlockSeqKey = null;
        activeBlockSeqIndent = -1;
        if (val.startsWith('[')) {
          if (hasUnquotedCloseBracket(val)) {
            assignKeyValue(key, parseInlineArray(val));
          } else {
            activeArrayKey = key;
            activeArrayBuf = val;
          }
        } else if (val) {
          assignKeyValue(key, [unquote(val)]);
        } else {
          activeBlockSeqKey = key;
          activeBlockSeqIndent = indent;
        }
      }
    }
  }
  flushArrayBuf();

  return finalizeTbdResult({
    tbdVersion,
    installName,
    currentVersion,
    compatibilityVersion,
    parentUmbrella,
    swiftAbiVersion,
    flags,
    targets,
    archs,
    reExports,
    exportSlices,
  });
}

function finalizeTbdResult(raw) {
  const symbolSet = new Set();
  const objcClassSet = new Set();
  const objcIvarSet = new Set();
  const objcEhTypeSet = new Set();
  const weakDefSet = new Set();
  const archSet = new Set(raw.archs || []);
  const targetSet = new Set(raw.targets || []);

  for (const slice of (raw.exportSlices || [])) {
    for (const a of (slice.archs || [])) archSet.add(a);
    for (const t of (slice.targets || [])) targetSet.add(t);
    for (const s of (slice.symbols || [])) symbolSet.add(s);
    for (const c of (slice.objcClasses || [])) objcClassSet.add(c);
    for (const iv of (slice.objcIvars || [])) objcIvarSet.add(iv);
    for (const eh of (slice.objcEhTypes || [])) objcEhTypeSet.add(eh);
    for (const w of (slice.weakDefSymbols || [])) weakDefSet.add(w);
  }

  return {
    tbdVersion: raw.tbdVersion ?? 4,
    ...(raw.error ? { error: raw.error } : {}),
    installName: raw.installName || '',
    currentVersion: raw.currentVersion || '1.0.0',
    compatibilityVersion: raw.compatibilityVersion || '1.0.0',
    parentUmbrella: raw.parentUmbrella || '',
    swiftAbiVersion: raw.swiftAbiVersion ?? null,
    flags: raw.flags || [],
    targets: Array.from(targetSet),
    archs: Array.from(archSet),
    reExports: Array.from(new Set(raw.reExports || [])),
    exportSlices: raw.exportSlices || [],
    symbols: Array.from(symbolSet),
    objcClasses: Array.from(objcClassSet),
    objcIvars: Array.from(objcIvarSet),
    objcEhTypes: Array.from(objcEhTypeSet),
    weakDefSymbols: Array.from(weakDefSet),
  };
}

/**
 * Converts a parsed .tbd result into a unified SdkIrUnit for sdk-batch-compiler.
 */
export function tbdToSdkIrUnit(parsedTbd, { baseTid = 0x1000 } = {}) {
  let nextTid = baseTid;
  const types = [];
  const functions = [];

  for (const cls of parsedTbd.objcClasses) {
    types.push({
      tid: nextTid++,
      name: cls,
      kind: HEX_KIND.OBJC_OR_SWIFT_OBJ,
      bits: 64,
      qualifiers: 0,
      pointeeTid: 0,
    });
  }

  const voidHex = makeHexTypeId({ baseTilId: TIL_PRIM.VOID });
  const allSyms = new Set([
    ...(parsedTbd.symbols || []),
    ...(parsedTbd.weakDefSymbols || []),
  ]);
  for (const sym of allSyms) {
    // Strip leading underscore for non-mangled C ABI lookup consistency; preserve C++/Swift mangled names
    const isMangled = sym.startsWith('_Z') || sym.startsWith('__Z') || sym.startsWith('___Z')
      || sym.startsWith('_$s') || sym.startsWith('_$S') || sym.startsWith('_T0');
    const clean = sym.startsWith('_') && !isMangled
      ? sym.slice(1)
      : sym;
    functions.push({
      name: clean,
      retHexType: voidHex,
      paramHexTypes: [],
      flags: 0,
      fmtArgIdx: 0xFF,
      callConv: CALL_CONV.AAPCS64,
    });
  }

  return {
    kind: 'tbd',
    moduleName: parsedTbd.installName.split('/').pop()?.replace(/\.(?:dylib|tbd)$/, '') || 'unknown',
    installName: parsedTbd.installName,
    currentVersion: parsedTbd.currentVersion,
    compatibilityVersion: parsedTbd.compatibilityVersion,
    targets: parsedTbd.targets,
    archs: parsedTbd.archs,
    reExports: parsedTbd.reExports,
    objcClasses: parsedTbd.objcClasses,
    objcIvars: parsedTbd.objcIvars,
    types,
    functions,
    selectors: [],
    enums: [],
    structLayouts: [],
  };
}
