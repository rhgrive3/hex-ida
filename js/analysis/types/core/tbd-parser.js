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
    return t.slice(1, -1);
  }
  return t;
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (quote === "'" && ch === "'" && line[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function findUnquotedClosingBracket(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (quote === "'" && ch === "'" && str[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = null;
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

function asStrArray(val) {
  return Array.isArray(val) ? val.filter((x) => typeof x === 'string' && x.length > 0) : [];
}

function parseTbdV5Json(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return finalizeTbdResult({
      tbdVersion: 5,
      installName: '',
      exportSlices: [],
      error: `Invalid TBD v5 JSON: ${err.message}`,
    });
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return finalizeTbdResult({
      tbdVersion: 5,
      installName: '',
      exportSlices: [],
      error: 'Invalid TBD v5 JSON: root must be an object',
    });
  }
  const main = (doc.main_library && typeof doc.main_library === 'object' && !Array.isArray(doc.main_library))
    ? doc.main_library
    : doc;
  const targetInfo = Array.isArray(main.target_info) ? main.target_info : [];
  const targets = targetInfo
    .map((t) => (t && typeof t === 'object' && typeof t.target === 'string' ? t.target : ''))
    .filter(Boolean);
  const archs = Array.from(new Set(targets.map((t) => t.split('-')[0]).filter(Boolean)));
  const installName = (Array.isArray(main.install_names) && typeof main.install_names[0]?.name === 'string')
    ? main.install_names[0].name
    : (typeof main.install_name === 'string' ? main.install_name : '');
  const currentVersion = (Array.isArray(main.current_versions) && typeof main.current_versions[0]?.version === 'string')
    ? main.current_versions[0].version
    : (typeof main.current_version === 'string' ? main.current_version : '1.0.0');
  const compatibilityVersion = (Array.isArray(main.compatibility_versions) && typeof main.compatibility_versions[0]?.version === 'string')
    ? main.compatibility_versions[0].version
    : (typeof main.compatibility_version === 'string' ? main.compatibility_version : '1.0.0');

  const exportSlices = [];
  const rawExports = Array.isArray(main.exported_symbols) ? main.exported_symbols : [];
  for (const exp of rawExports) {
    if (!exp || typeof exp !== 'object') continue;
    const data = (exp.data && typeof exp.data === 'object') ? exp.data : exp;
    const textSec = (exp.text && typeof exp.text === 'object') ? exp.text : {};
    const expTargets = asStrArray(exp.targets).length > 0 ? asStrArray(exp.targets) : targets;
    exportSlices.push({
      targets: expTargets,
      archs: expTargets.map((t) => t.split('-')[0]).filter(Boolean),
      symbols: [...asStrArray(textSec.global), ...asStrArray(data.global)],
      objcClasses: asStrArray(data.objc_class),
      objcIvars: asStrArray(data.objc_ivar),
      objcEhTypes: asStrArray(data.objc_eh_type),
      weakDefSymbols: [...asStrArray(textSec.weak), ...asStrArray(data.weak)],
      threadLocalSymbols: asStrArray(textSec.thread_local),
    });
  }

  const reExports = [];
  const rawReExports = Array.isArray(main.reexported_libraries) ? main.reexported_libraries : [];
  for (const re of rawReExports) {
    if (!re || typeof re !== 'object') continue;
    for (const lib of asStrArray(re.names)) reExports.push(lib);
  }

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
  if (text.startsWith('{')) {
    return parseTbdV5Json(text);
  }

  // Split multi-document YAML on `---`
  const rawDocs = text
    .split(/^---\s*(?:!tapi-tbd[^\n]*)?$/m)
    .map((d) => d.replace(/^\.\.\.\s*$/m, '').trim())
    .filter(Boolean);

  const parsedDocs = rawDocs.map(parseSingleYamlTbd);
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
  let activeArrayKey = null;
  let activeArrayBuf = '';
  let activeBlockKey = null;
  let activeBlockIndent = -1;
  let exportSliceIndent = -1;

  function flushArrayBuf() {
    if (!activeArrayKey) return;
    const items = parseInlineArray(activeArrayBuf);
    assignKeyValue(activeArrayKey, items);
    activeArrayKey = null;
    activeArrayBuf = '';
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
    const stripped = stripYamlComment(rawLine);
    const trim = stripped.trim();
    if (!trim || trim === '...') continue;

    // Continuation of a multi-line `[ ... ]` YAML array
    if (activeArrayKey) {
      activeArrayBuf += ' ' + trim;
      if (findUnquotedClosingBracket(activeArrayBuf) >= 0) {
        flushArrayBuf();
      }
      continue;
    }

    const indent = stripped.length - stripped.trimStart().length;

    // Top-level key
    if (indent === 0) {
      activeBlockKey = null;
      activeBlockIndent = -1;
      const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trim);
      if (!m) continue;
      const [, key, val] = m;
      if (key === 'exports' || key === 'reexported-libraries' || key === 'undefineds') {
        section = key === 'reexported-libraries' ? 'reexports' : key;
        currentSlice = null;
        exportSliceIndent = -1;
        continue;
      }
      section = null;
      currentSlice = null;
      exportSliceIndent = -1;
      if (key === 'tbd-version') tbdVersion = parseInt(unquote(val), 10) || 4;
      else if (key === 'install-name') installName = unquote(val);
      else if (key === 'current-version') currentVersion = unquote(val);
      else if (key === 'compatibility-version') compatibilityVersion = unquote(val);
      else if (key === 'parent-umbrella') parentUmbrella = unquote(val);
      else if (key === 'swift-abi-version' || key === 'swift-version') swiftAbiVersion = parseInt(unquote(val), 10) || null;
      else if (val.startsWith('[')) {
        if (findUnquotedClosingBracket(val) >= 0) {
          assignKeyValue(key, parseInlineArray(val));
        } else {
          activeArrayKey = key;
          activeArrayBuf = val;
        }
      } else if (!val) {
        activeBlockKey = key;
        activeBlockIndent = indent;
      }
      continue;
    }

    // YAML block sequence item under a top-level key (e.g. `targets:\n  - arm64-ios`)
    if (!section && activeBlockKey && trim.startsWith('- ') && indent >= activeBlockIndent) {
      const val = unquote(trim.slice(2).trim());
      if (val) assignKeyValue(activeBlockKey, [val]);
      continue;
    }

    // Inside exports / reexports list
    if (section === 'exports' || section === 'reexports') {
      const isDash = trim.startsWith('- ');
      const itemBody = isDash ? trim.slice(2).trim() : trim;
      const isKv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(itemBody);

      // Block sequence item for an active list key inside an export/reexport slice
      if (isDash && activeBlockKey && !isKv && (exportSliceIndent < 0 || indent > exportSliceIndent)) {
        const val = unquote(itemBody);
        if (val) assignKeyValue(activeBlockKey, [val]);
        continue;
      }

      if (isDash && section === 'exports' && (exportSliceIndent < 0 || indent <= exportSliceIndent || isKv)) {
        if (exportSliceIndent < 0) exportSliceIndent = indent;
        activeBlockKey = null;
        activeBlockIndent = -1;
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
      } else if (isDash && section === 'reexports' && isKv) {
        activeBlockKey = null;
        activeBlockIndent = -1;
      }

      if (isKv) {
        const [, key, val] = isKv;
        activeBlockKey = null;
        activeBlockIndent = -1;
        if (val.startsWith('[')) {
          if (findUnquotedClosingBracket(val) >= 0) {
            assignKeyValue(key, parseInlineArray(val));
          } else {
            activeArrayKey = key;
            activeArrayBuf = val;
          }
        } else if (val) {
          assignKeyValue(key, [unquote(val)]);
        } else {
          activeBlockKey = key;
          activeBlockIndent = indent;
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
    tbdVersion: raw.tbdVersion || 4,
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
    ...(raw.error ? { error: raw.error } : {}),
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
  for (const sym of parsedTbd.symbols) {
    // Strip leading underscore for C ABI lookup consistency (preserve Itanium C++ & Swift mangled prefixes)
    const isMangled = sym.startsWith('_Z') || sym.startsWith('__Z') || sym.startsWith('___Z') ||
      sym.startsWith('_$s') || sym.startsWith('_$S') || sym.startsWith('_T0');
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
