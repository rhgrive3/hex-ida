/**
 * Swift .swiftinterface Declaration Parser.
 * Spec: hex_ida_beyond_ida_design.md §18.3
 * Extracts public Swift structs, classes, actors, enums, protocols, typealiases,
 * functions/inits (skipping function bodies), @_cdecl, @objc selectors, and swiftcall ABI.
 * INV-005: ZERO imports from js/targets/architecture/.
 */

import {
  TIL_PRIM,
  HEX_KIND,
  SIG_FLAG,
  CALL_CONV,
  makeHexTypeId,
  hexPtr,
} from './til-lite-data.js';

const SWIFT_TYPE_MAP = new Map([
  ['Void', makeHexTypeId({ baseTilId: TIL_PRIM.VOID })],
  ['()', makeHexTypeId({ baseTilId: TIL_PRIM.VOID })],
  ['Bool', makeHexTypeId({ baseTilId: TIL_PRIM.BOOL })],
  ['Int8', makeHexTypeId({ baseTilId: TIL_PRIM.I8 })],
  ['UInt8', makeHexTypeId({ baseTilId: TIL_PRIM.U8 })],
  ['Int16', makeHexTypeId({ baseTilId: TIL_PRIM.I16 })],
  ['UInt16', makeHexTypeId({ baseTilId: TIL_PRIM.U16 })],
  ['Int32', makeHexTypeId({ baseTilId: TIL_PRIM.I32 })],
  ['UInt32', makeHexTypeId({ baseTilId: TIL_PRIM.U32 })],
  ['Int64', makeHexTypeId({ baseTilId: TIL_PRIM.I64 })],
  ['UInt64', makeHexTypeId({ baseTilId: TIL_PRIM.U64 })],
  ['Int', makeHexTypeId({ baseTilId: TIL_PRIM.I64 })],
  ['UInt', makeHexTypeId({ baseTilId: TIL_PRIM.U64 })],
  ['Float', makeHexTypeId({ baseTilId: TIL_PRIM.F32 })],
  ['Float32', makeHexTypeId({ baseTilId: TIL_PRIM.F32 })],
  ['Double', makeHexTypeId({ baseTilId: TIL_PRIM.F64 })],
  ['Float64', makeHexTypeId({ baseTilId: TIL_PRIM.F64 })],
  ['CGFloat', makeHexTypeId({ baseTilId: TIL_PRIM.F64 })],
  ['UnsafeRawPointer', hexPtr(TIL_PRIM.VOID, { isConst: true })],
  ['UnsafeMutableRawPointer', hexPtr(TIL_PRIM.VOID)],
  ['OpaquePointer', hexPtr(TIL_PRIM.VOID)],
  ['AnyObject', makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ })],
  ['Selector', makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_SEL })],
]);

export const SWIFT_PARSER_MAX_DEPTH = 64;

function stripSwiftComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    // Preserve triple-quoted multi-line string literals
    if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      out += '"""';
      i += 3;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) {
          out += text[i] + text[i + 1];
          i += 2;
          continue;
        }
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          out += '"""';
          i += 3;
          break;
        }
        out += text[i++];
      }
      continue;
    }
    // Preserve single-line string literals (protects "https://..." from // stripping)
    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const c = text[i];
        out += c;
        i++;
        if (c === '\\' && i < n) {
          out += text[i++];
        } else if (c === '"' || c === '\n') {
          break;
        }
      }
      continue;
    }
    // Line comment
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    // Block comment (linear O(N), supports Swift nested /* /* ... */ */ and unclosed /*)
    if (ch === '/' && text[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (text[i] === '\n') out += '\n';
          i++;
        }
      }
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function mapSwiftTypeToHex(typeStr, typeNameToMeta) {
  let clean = String(typeStr || '').trim()
    .replace(/^(?:(?:inout|__owned|__shared|borrowing|consuming|@escaping|@Sendable|@MainActor|@autoclosure|any|some)\s+)+/g, '')
    .replace(/\?$/, '')
    .replace(/!$/, '')
    .trim();
  if (!clean) return makeHexTypeId({ baseTilId: TIL_PRIM.VOID });
  const optM = /^(?:Swift\.)?Optional<(.+)>$/.exec(clean);
  if (optM) {
    clean = optM[1].trim();
  }
  const unqualified = clean.startsWith('Swift.') ? clean.slice(6) : clean;
  if (SWIFT_TYPE_MAP.has(unqualified)) return SWIFT_TYPE_MAP.get(unqualified);
  if (unqualified.startsWith('UnsafePointer<')) {
    return hexPtr(TIL_PRIM.VOID, { isConst: true });
  }
  if (unqualified.startsWith('UnsafeMutablePointer<')) {
    return hexPtr(TIL_PRIM.VOID);
  }
  if (unqualified.startsWith('UnsafeBufferPointer<') || unqualified.startsWith('UnsafeRawBufferPointer')) {
    return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, kindTag: HEX_KIND.STRUCT });
  }
  if (unqualified === 'String' || unqualified.startsWith('Array<') || unqualified.startsWith('Dictionary<') || unqualified.startsWith('Set<') || unqualified.startsWith('[')) {
    return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, kindTag: HEX_KIND.STRUCT });
  }
  const baseName = unqualified.split('<')[0].split('.').pop();
  if (SWIFT_TYPE_MAP.has(baseName)) return SWIFT_TYPE_MAP.get(baseName);
  if (typeNameToMeta && typeNameToMeta.has(baseName)) {
    const entry = typeNameToMeta.get(baseName);
    const tid = typeof entry === 'number' ? entry : entry.tid;
    const kindTag = (typeof entry === 'object' && entry.kind !== undefined)
      ? entry.kind
      : HEX_KIND.OBJC_OR_SWIFT_OBJ;
    return makeHexTypeId({ baseTilId: tid, kindTag });
  }
  if (clean.startsWith('Swift.')) {
    return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, kindTag: HEX_KIND.STRUCT });
  }
  return makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
}

function splitTopLevelParams(paramListStr) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < paramListStr.length; i++) {
    const ch = paramListStr[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < paramListStr.length) { cur += paramListStr[++i]; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; cur += ch; continue; }
    if (ch === '-' && paramListStr[i + 1] === '>') {
      cur += '->';
      i++;
      continue;
    }
    if (ch === '(' || ch === '<' || ch === '[') depth++;
    else if (ch === ')' || ch === '>' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function stripDefaultValue(typeAndDefault) {
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < typeAndDefault.length; i++) {
    const ch = typeAndDefault[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '-' && typeAndDefault[i + 1] === '>') { i++; continue; }
    if (ch === '(' || ch === '<' || ch === '[') depth++;
    else if (ch === ')' || ch === '>' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '=' && depth === 0) {
      return typeAndDefault.slice(0, i).trim();
    }
  }
  return typeAndDefault.trim();
}

function parseSwiftParams(paramListStr) {
  const rawParams = splitTopLevelParams(paramListStr);
  const params = [];
  for (const p of rawParams) {
    const colonIdx = p.indexOf(':');
    if (colonIdx === -1) continue;
    const lhs = p.slice(0, colonIdx).trim().split(/\s+/);
    const label = lhs[0] || '_';
    const localName = lhs.length > 1 ? lhs[1] : label;
    const typeStr = stripDefaultValue(p.slice(colonIdx + 1));
    params.push({ label, name: localName, type: typeStr });
  }
  return params;
}

function parseSwiftFuncHeader(header) {
  const leadM = /^(?:(?:public|open|static|class|final|override|mutating|nonmutating|convenience|required|nonisolated|prefix|postfix|infix)\s+)*(?:(func)\s+(`[^`]+`|[A-Za-z0-9_]+|[+\-*/%&|^~<>!=?.]+)|(init\??))/.exec(header);
  if (!leadM) return null;
  const isInit = Boolean(leadM[3]);
  const rawFnName = isInit ? 'init' : leadM[2].replace(/`/g, '');
  let idx = leadM[0].length;
  const n = header.length;
  while (idx < n && /\s/.test(header[idx])) idx++;
  if (header[idx] === '<') {
    let ad = 1;
    idx++;
    while (idx < n && ad > 0) {
      if (header[idx] === '-' && header[idx + 1] === '>') { idx += 2; continue; }
      if (header[idx] === '<') ad++;
      else if (header[idx] === '>') ad--;
      idx++;
    }
    while (idx < n && /\s/.test(header[idx])) idx++;
  }
  if (header[idx] !== '(') return null;
  const paramStart = idx + 1;
  let pd = 1;
  let inStr = false;
  idx++;
  while (idx < n && pd > 0) {
    const ch = header[idx];
    if (inStr) {
      if (ch === '\\') { idx += 2; continue; }
      if (ch === '"') inStr = false;
      idx++;
      continue;
    }
    if (ch === '"') { inStr = true; idx++; continue; }
    if (ch === '(') pd++;
    else if (ch === ')') pd--;
    idx++;
  }
  if (pd !== 0) return null;
  const paramStr = header.slice(paramStart, idx - 1);
  const tail = header.slice(idx).trim();
  const retM = /^(?:async\s+)?(?:(?:throws|rethrows)(?:\([^)]*\))?\s+)?(?:->\s*(.+))?$/.exec(tail);
  const retStr = retM && retM[1] ? retM[1].replace(/\s+where\s+.*$/, '').trim() : null;
  return { isInit, rawFnName, paramStr, retStr };
}

function findMatchingBrace(text, openIdx) {
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

/**
 * Parses a Swift .swiftinterface source file.
 */
export function parseSwiftInterface(source, { moduleName: overrideModule = '', maxDepth = SWIFT_PARSER_MAX_DEPTH } = {}) {
  const text = String(source || '').replace(/\r\n?/g, '\n');

  // Extract header metadata comments
  let moduleName = overrideModule;
  let targetTriple = '';
  let compilerVersion = '';
  const imports = [];

  for (const line of text.split('\n').slice(0, 40)) {
    const modM = /-module-name\s+([A-Za-z0-9_]+)/.exec(line);
    if (modM && !moduleName) moduleName = modM[1];
    const tgtM = /-target\s+([^\s]+)/.exec(line);
    if (tgtM) targetTriple = tgtM[1];
    const verM = /\/\/\s*swift-compiler-version:\s*(.+)/.exec(line);
    if (verM) compilerVersion = verM[1].trim();
  }

  const isX64Target = /^(?:x86_64|amd64|x64)(?:-|$)/i.test(targetTriple);
  const cCallConv = isX64Target ? CALL_CONV.SYSV_X64_WIN64 : CALL_CONV.AAPCS64;

  // Strip comments with linear O(N) scanner (no ReDoS, preserves "https://..." strings)
  const noComments = stripSwiftComments(text);

  const types = []; // { kind, name, moduleName, conformances, fields, methods }
  const functions = []; // top-level + member funcs
  const typealiases = [];

  // Extract imports
  for (const m of noComments.matchAll(/^\s*(?:@_exported\s+)?import\s+([A-Za-z0-9_.]+)/gm)) {
    imports.push(m[1]);
  }

  // Recursive block scanner: scans top-level or inside a type body
  function scanBlock(blockText, enclosingType = null, depth = 0) {
    if (depth >= maxDepth) return;
    let i = 0;
    const len = blockText.length;

    while (i < len) {
      // Skip whitespace & semicolons
      while (i < len && /[\s;]/.test(blockText[i])) i++;
      if (i >= len) break;

      // Collect leading @attributes (e.g. @_cdecl("foo"), @objc(bar:), @inlinable, @available(...))
      const attrs = [];
      while (i < len && blockText[i] === '@') {
        const start = i;
        i++;
        while (i < len && /[A-Za-z0-9_.]/.test(blockText[i])) i++;
        if (blockText[i] === '(') {
          let pd = 1;
          i++;
          while (i < len && pd > 0) {
            if (blockText[i] === '(') pd++;
            else if (blockText[i] === ')') pd--;
            i++;
          }
        }
        attrs.push(blockText.slice(start, i));
        while (i < len && /\s/.test(blockText[i])) i++;
      }

      // Read declaration header up to '{' or '\n'
      const lineStart = i;
      let parenDepth = 0;
      let angleDepth = 0;
      let inStr = false;
      while (i < len) {
        const ch = blockText[i];
        if (inStr) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === '"') inStr = false;
          i++;
          continue;
        }
        if (ch === '"') { inStr = true; i++; continue; }
        if (ch === '-' && blockText[i + 1] === '>') { i += 2; continue; }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '<') {
          const prevCh = i > lineStart ? blockText[i - 1] : '';
          const nextCh = blockText[i + 1] || '';
          if (nextCh !== '<' && nextCh !== '=' && /[A-Za-z0-9_`]/.test(prevCh)) {
            angleDepth++;
          } else if (nextCh === '<') {
            i++;
          }
        } else if (ch === '>') {
          if (angleDepth > 0) angleDepth--;
        } else if (parenDepth === 0 && angleDepth === 0 && (ch === '{' || ch === '\n')) {
          break;
        }
        i++;
      }

      const header = blockText.slice(lineStart, i).trim();
      const hasBody = blockText[i] === '{';
      let bodyText = '';
      if (hasBody) {
        const closeIdx = findMatchingBrace(blockText, i);
        bodyText = blockText.slice(i + 1, closeIdx);
        i = closeIdx + 1;
      } else {
        i++;
      }

      if (!header || header.startsWith('import ')) continue;

      // Check attributes
      let cdeclName = null;
      let objcSelector = null;
      let hasObjc = false;
      for (const a of attrs) {
        const cm = /^@_cdecl\(\s*"([^"]+)"\s*\)$/.exec(a);
        if (cm) cdeclName = cm[1];
        const om = /^@objc(?:\(\s*([^)]+)\s*\))?$/.exec(a);
        if (om) {
          hasObjc = true;
          if (om[1]) objcSelector = om[1].trim();
        }
      }

      // Type declaration: public/open struct | class | actor | enum | protocol | extension
      const typeM = /^(?:(?:public|open|internal|private|final|indirect|nonisolated)\s+)*(struct|class|actor|enum|protocol|extension)\s+([A-Za-z0-9_.]+)(?:<[^>]*>)?(?:\s*:\s*([^{]+))?/.exec(header);
      if (typeM) {
        const [, kind, name, inheritRaw] = typeM;
        const conformances = inheritRaw
          ? inheritRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        let typeObj = types.find((t) => t.name === name);
        if (!typeObj) {
          typeObj = {
            kind: kind === 'extension' ? 'struct' : kind,
            name,
            moduleName: moduleName || 'Swift',
            conformances,
            fields: [],
            methods: [],
            isObjc: hasObjc,
          };
          types.push(typeObj);
        }
        if (hasBody) {
          scanBlock(bodyText, typeObj, depth + 1);
        }
        continue;
      }

      // typealias
      const taM = /^(?:(?:public|open)\s+)*typealias\s+([A-Za-z0-9_]+)(?:<[^>]*>)?\s*=\s*(.+)$/.exec(header);
      if (taM) {
        typealiases.push({ name: taM[1], target: taM[2].trim(), enclosingType: enclosingType?.name || null });
        continue;
      }

      // Stored/computed property inside a type: public var/let name: Type
      if (enclosingType) {
        const propM = /^(?:(?:public|open|static|class|final|lazy|weak|unowned|override)\s+)*(var|let)\s+([A-Za-z0-9_]+)\s*:\s*([^={]+)/.exec(header);
        if (propM) {
          enclosingType.fields.push({
            name: propM[2],
            type: propM[3].trim(),
            isConst: propM[1] === 'let',
            isStatic: /\b(?:static|class)\b/.test(header),
          });
          continue;
        }
      }

      // Function or init declaration (skip body)
      const funcParsed = parseSwiftFuncHeader(header);
      if (funcParsed) {
        const { isInit, rawFnName, paramStr, retStr } = funcParsed;
        const isStatic = /\b(?:static|class)\b/.test(header);
        const params = parseSwiftParams(paramStr || '');
        const returnType = isInit
          ? (enclosingType ? enclosingType.name : 'Void')
          : (retStr || 'Void');
        const labels = params.map((p) => `${p.label}:`).join('');
        const qualifiedKey = enclosingType
          ? `${moduleName || 'Swift'}.${enclosingType.name}.${rawFnName}(${labels})`
          : `${moduleName || 'Swift'}.${rawFnName}(${labels})`;

        const fnRecord = {
          name: rawFnName,
          qualifiedKey,
          enclosingType: enclosingType ? enclosingType.name : null,
          isStatic,
          isInit,
          params,
          returnType,
          cdeclName,
          hasObjc,
          objcSelector: objcSelector || (hasObjc ? `${rawFnName}${labels ? ':' : ''}` : null),
          callConv: cdeclName ? cCallConv : CALL_CONV.SWIFTCALL,
        };
        functions.push(fnRecord);
        if (enclosingType) enclosingType.methods.push(fnRecord);
      }
    }
  }

  scanBlock(noComments, null);

  return {
    moduleName: moduleName || 'SwiftModule',
    targetTriple,
    compilerVersion,
    imports: Array.from(new Set(imports)),
    types,
    typealiases,
    functions,
  };
}

/**
 * Converts parsed .swiftinterface output into a unified SdkIrUnit for TIL1 compilation.
 */
export function swiftInterfaceToSdkIrUnit(parsed, { baseTid = 0x1000 } = {}) {
  let nextTid = baseTid;
  const typeNameToTid = new Map();
  const types = [];
  const functions = [];
  const selectors = [];

  const isX64Target = /^(?:x86_64|amd64|x64)(?:-|$)/i.test(parsed.targetTriple || '');
  const cCallConv = isX64Target ? CALL_CONV.SYSV_X64_WIN64 : CALL_CONV.AAPCS64;

  for (const t of parsed.types) {
    const tid = nextTid++;
    const kind = (t.kind === 'struct' || t.kind === 'enum') ? HEX_KIND.STRUCT : HEX_KIND.OBJC_OR_SWIFT_OBJ;
    typeNameToTid.set(t.name, { tid, kind });
    types.push({
      tid,
      name: `${parsed.moduleName}.${t.name}`,
      kind,
      bits: 64,
      qualifiers: 0,
      pointeeTid: 0,
    });
  }

  for (const f of parsed.functions) {
    const retHex = mapSwiftTypeToHex(f.returnType, typeNameToTid);
    const paramHexTypes = f.params.map((p) => mapSwiftTypeToHex(p.type, typeNameToTid));

    // Normalized Swift key with swiftcall convention (§18.3)
    functions.push({
      name: f.qualifiedKey,
      retHexType: retHex,
      paramHexTypes,
      flags: 0,
      fmtArgIdx: 0xFF,
      callConv: CALL_CONV.SWIFTCALL,
    });

    // @_cdecl exported C symbol
    if (f.cdeclName) {
      functions.push({
        name: f.cdeclName,
        retHexType: retHex,
        paramHexTypes,
        flags: 0,
        fmtArgIdx: 0xFF,
        callConv: f.callConv ?? cCallConv,
      });
    }

    // @objc selector entry
    if (f.hasObjc && f.objcSelector) {
      const cls = f.enclosingType || '*';
      const sign = f.isStatic ? '+' : '-';
      const selfHex = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
      const selHex = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_SEL });
      selectors.push({
        name: `${sign}${cls}:${f.objcSelector}`,
        retHexType: retHex,
        paramHexTypes: [selfHex, selHex, ...paramHexTypes],
        flags: f.isStatic ? SIG_FLAG.OBJC_CLASS_METHOD : 0,
        fmtArgIdx: 0xFF,
        callConv: cCallConv,
      });
    }
  }

  return {
    kind: 'swiftinterface',
    moduleName: parsed.moduleName,
    targetTriple: parsed.targetTriple,
    imports: parsed.imports,
    types,
    functions,
    selectors,
    enums: [],
    structLayouts: [],
  };
}
