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

// #9993: x86_64h-apple-macosx uses the same C ABI as x86_64; both
// parser and SDK IR must agree (v6-track06-til-hub, C export target test).
function swiftCExportCallConv(targetTriple) {
  return /^(?:x86_64h?|amd64|x64)(?:-|$)/i.test(targetTriple || '')
    ? CALL_CONV.SYSV_X64_WIN64 : CALL_CONV.AAPCS64;
}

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

// #9993: A.Child, B.Child and a top-level Child can be three distinct
// declarations. Resolve actual paths, not independently known components.
// Regression: audit-9993-swiftinterface.test.mjs (qualified child).
function swiftNominalPath(text) {
  // Strip generic arguments per component: A<Int>.Child is not A.
  let path = '', depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>' && text[i - 1] !== '-') {
      if (!depth) return null;
      depth--;
    } else if (!depth) path += text[i];
  }
  return depth ? '' : path.trim();
}

function declaredSwiftType(text, byPath, moduleName, owner) {
  if (text.startsWith('Swift.')) return null;
  const path = swiftNominalPath(text);
  if (!path) return null;
  // #9993: Demo.Choice may also be the child of a type named Demo.
  // Keep an exact module-qualified declaration ahead of that fallback.
  // Regression: audit-9993-swiftinterface.test.mjs (sharing its module name).
  const qualified = moduleName && path.startsWith(moduleName + '.');
  if (qualified) {
    const absolute = byPath.get(path.slice(moduleName.length + 1));
    if (absolute) return absolute;
  }
  const first = path.split('.', 1)[0];
  // A local declaration shadows outer scopes even when the requested
  // descendant is absent; never graft a child from an unrelated parent.
  let prefix = '';
  for (let scope = owner; scope; scope = scope.substring(0, scope.lastIndexOf('.'))) {
    if (byPath.has(scope + '.' + first)) {
      prefix = scope + '.';
      break;
    }
  }
  if (qualified && !byPath.get(prefix + first)?.nominal) return null;
  return byPath.get(prefix + path);
}

function mapSwiftTypeToHex(typeStr, typeNameToTid, moduleName, owner) {
  let clean = String(typeStr || '').trim();
  while (/^(?:inout|__owned|__shared|borrowing|consuming|@escaping|@Sendable|@MainActor|@autoclosure|any|some)\s+/.test(clean)) {
    clean = clean.replace(/^(?:inout|__owned|__shared|borrowing|consuming|@escaping|@Sendable|@MainActor|@autoclosure|any|some)\s+/, '');
  }
  clean = clean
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
  // #9993 batch 8: retain qualified SDK CGFloat, but never coerce
  // Models.Int to Swift.Int by stripping an arbitrary module name.
  if (unqualified === 'CoreGraphics.CGFloat' || unqualified === 'Foundation.CGFloat') {
    return SWIFT_TYPE_MAP.get('CGFloat');
  }
  if (unqualified.startsWith('UnsafePointer<')) {
    return hexPtr(TIL_PRIM.VOID, { isConst: true });
  }
  if (unqualified.startsWith('UnsafeMutablePointer<')) {
    return hexPtr(TIL_PRIM.VOID);
  }
  // #9993: Demo's Set<Int> must keep its class TID, but Swift.Set<Int>
  // must remain a value and Other.Set<Int> must not acquire Demo's TID.
  // Regression: audit-9993-swiftinterface.test.mjs, local nominal types.
  const declared = declaredSwiftType(clean, typeNameToTid, moduleName, owner);
  if (declared) {
    return makeHexTypeId({ baseTilId: declared.tid, kindTag: declared.kind });
  }
  // #9993 batch 8: Swift collections are values, not ObjC references.
  // Likewise [String: Int] and Swift.Optional<Array<Int>>. The opaque
  // struct tag describes kind only (audit-9993-swiftinterface.test.mjs).
  if (unqualified.startsWith('UnsafeBufferPointer<') || unqualified === 'UnsafeRawBufferPointer' ||
      /^(?:Range|ClosedRange|Result|ContiguousArray|ArraySlice)</.test(unqualified) ||
      unqualified === 'String' || /^(?:Array|Dictionary|Set)</.test(unqualified) || unqualified.startsWith('[')) {
    return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, kindTag: HEX_KIND.STRUCT });
  }
  return makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
}

// #9993: in a default, '<' and '>' may be comparisons (even 1<2),
// shifts or generic arguments. Do not let them escape the parameter list
// or close a tuple. After '=', accept only a top-level comma introducing
// a parameter (label [localName]:), not the comma in Pair<Int, Bool>().
// Tests: audit-9993-swiftinterface.test.mjs (default expressions).
function splitTopLevelParams(text) {
  const parts = [];
  const nextParam = /\s*(?:`[^`]+`|[\p{L}_][\p{L}\p{N}_]*)(?:\s+(?:`[^`]+`|[\p{L}_][\p{L}\p{N}_]*))?\s*:/uy;
  let start = 0;
  let defaultStart = -1;
  let groups = 0;
  let angles = 0;
  let inStr = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (i < text.length) {
      if (inStr) {
        if (ch === '\\') i++;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '-' && text[i + 1] === '>') { i++; continue; }
      if (ch === '(' || ch === '[' || ch === '{') groups++;
      else if (ch === ')' || ch === ']' || ch === '}') groups = Math.max(0, groups - 1);
      if (groups) continue;
      if (defaultStart < 0) {
        if (ch === '<') angles++;
        else if (ch === '>') angles = Math.max(0, angles - 1);
        else if (!angles && ch === '=') defaultStart = i;
      }
      if (ch !== ',' || angles) continue;
      if (defaultStart >= 0) {
        nextParam.lastIndex = i + 1;
        if (!nextParam.test(text)) continue;
      }
    }
    const part = text.slice(start, defaultStart >= 0 ? defaultStart : i).trim();
    if (part) parts.push(part);
    start = i + 1;
    defaultStart = -1;
  }
  return parts;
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
    const typeStr = p.slice(colonIdx + 1).trim();
    params.push({ label, name: localName, type: typeStr });
  }
  return params;
}

export const SWIFT_PARSER_MAX_DEPTH = 64;

function stripSwiftComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    // Multiline string literal """..."""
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
    // Single-line string literal "..."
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
    // Line comment //
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    // Block comment /* ... */ (supports Swift nesting)
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let depth = 1;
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

function findMatchingBrace(text, openIdx) {
  let depth = 0;
  let inStr = false;
  let inTriple = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inTriple) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
        inTriple = false;
        i += 2;
      }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      inTriple = true;
      i += 2;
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

// #9993: a single [^>]* truncates Sequence<Result<Int, Error>> and
// Container<(Int) -> Bool>. Skip a balanced generic clause before the
// parameter list, leaving operator names intact. See the nested-generic test.
function parameterListStart(header, start) {
  let i = start;
  while (i < header.length && /\s/.test(header[i])) i++;
  if (header[i] === '<') {
    let nesting = 1;
    i++;
    while (i < header.length && nesting) {
      if (header[i] === '-' && header[i + 1] === '>') { i += 2; continue; }
      if (header[i] === '<') nesting++;
      else if (header[i] === '>') nesting--;
      i++;
    }
    if (nesting) return -1;
    while (i < header.length && /\s/.test(header[i])) i++;
  }
  return header[i] === '(' ? i : -1;
}

function deriveObjcSelector(rawFnName, params) {
  if (!params || params.length === 0) return rawFnName;
  let sel = rawFnName;
  const first = params[0];
  if (!first.label || first.label === '_') {
    sel += ':';
  } else {
    sel += `With${first.label[0].toUpperCase()}${first.label.slice(1)}:`;
  }
  for (let k = 1; k < params.length; k++) {
    const lbl = params[k].label;
    sel += (!lbl || lbl === '_') ? ':' : `${lbl}:`;
  }
  return sel;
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

  // #9993: a C export on x86_64 must carry the same ABI as its SDK IR entry.
  const cCallConv = swiftCExportCallConv(targetTriple);

  // Strip comments while preserving string literals and newlines (HEX-748)
  const noComments = stripSwiftComments(text);

  const types = []; // { kind, name, moduleName, conformances, fields, methods }
  const typesByPath = new Map();
  const nominalRoots = [];
  const extensionMembers = new Map();
  const literalExtensions = new Set();
  const functions = []; // top-level + member funcs
  const typealiases = [];

  // Extract imports
  for (const m of noComments.matchAll(/^\s*(?:@_exported\s+)?import\s+([A-Za-z0-9_.]+)/gm)) {
    imports.push(m[1]);
  }

  // Recursive block scanner: scans top-level or inside a type body (depth-capped for HEX-750)
  function scanBlock(blockText, enclosingType = null, depth = 0, declarations = null) {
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
          let inAttrStr = false;
          i++;
          while (i < len && pd > 0) {
            const ac = blockText[i];
            if (inAttrStr) {
              if (ac === '\\') { i += 2; continue; }
              if (ac === '"') inAttrStr = false;
              i++;
              continue;
            }
            if (ac === '"') inAttrStr = true;
            else if (ac === '(') pd++;
            else if (ac === ')') pd--;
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
      let inHdrStr = false;
      while (i < len) {
        const ch = blockText[i];
        if (inHdrStr) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === '"') inHdrStr = false;
          i++;
          continue;
        }
        if (ch === '"') { inHdrStr = true; i++; continue; }
        // Skip return arrow `->` so `>` does not affect angleDepth
        if (ch === '-' && blockText[i + 1] === '>') { i += 2; continue; }
        // Operator function name after `func ` (e.g. `func <<`, `func <=`, `func >`)
        if (parenDepth === 0 && angleDepth === 0 && /[+\-*/%=!<>&|^~?.]/.test(ch) &&
            /(?:^|\s)func\s+$/.test(blockText.slice(lineStart, i))) {
          while (i < len && /[+\-*/%=!<>&|^~?.]/.test(blockText[i])) i++;
          continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        // #9993: only track outer clauses here; '<' inside parameters
        // may be a comparison in a default and has no matching '>'.
        else if (parenDepth === 0 && ch === '<') angleDepth++;
        else if (parenDepth === 0 && ch === '>') angleDepth = Math.max(0, angleDepth - 1);
        else if (parenDepth === 0 && angleDepth === 0 && (ch === '{' || ch === '\n')) {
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
        const [, kind, spelling, inheritRaw] = typeM;
        const qualified = kind === 'extension' && moduleName && spelling.startsWith(moduleName + '.');
        let members = null;
        if (declarations) {
          if (kind === 'extension') {
            members = extensionMembers.get(spelling) || [];
            extensionMembers.set(spelling, members);
          } else if (!spelling.includes('.')) {
            members = hasBody ? [] : null;
            declarations.push([spelling, members]);
          }
        }
        const name = qualified && literalExtensions.has(spelling) ? moduleName + '.' + spelling : spelling;
        const conformances = inheritRaw
          ? inheritRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        const parent = enclosingType?.declarationPath || enclosingType?.name;
        // An extension can precede or follow the original declaration.
        // A module prefix here refers to that declaration, not a new parent.
        const local = qualified
          ? name.slice(moduleName.length + 1) : name;
        const path = parent ? parent + '.' + local : local;
        let typeObj = typesByPath.get(path);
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
          if (kind === 'extension') typeObj.extensionOnly = true;
          typesByPath.set(path, typeObj);
          types.push(typeObj);
        } else if (typeObj.extensionOnly && kind !== 'extension') {
          Object.assign(typeObj, { kind, name, conformances, isObjc: hasObjc || typeObj.isObjc });
          delete typeObj.extensionOnly;
        }
        if (parent || path !== name) typeObj.declarationPath = path;
        if (hasBody) {
          scanBlock(bodyText, typeObj, depth + 1, members);
        }
        continue;
      }

      // typealias
      const taM = /^(?:(?:public|open)\s+)*typealias\s+([A-Za-z0-9_]+)(?:<[^>]*>)?\s*=\s*(.+)$/.exec(header);
      if (taM) {
        typealiases.push({ name: taM[1], target: taM[2].trim(), enclosingType: enclosingType?.name || null,
          ...(enclosingType?.declarationPath ? { enclosingPath: enclosingType.declarationPath } : {}) });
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

      // Function or init declaration (skip body; balanced param parens + rethrows for HEX-749)
      const funcHeadM = /^(?:(?:public|open|static|class|final|override|mutating|nonmutating|convenience|required|nonisolated|prefix|postfix|infix)\s+)*(func\s+(`[^`]+`|[A-Za-z0-9_]+|[+\-*/%=!<>&|^~?.]+)|init\??)/.exec(header);
      if (funcHeadM) {
        const openParenIdx = parameterListStart(header, funcHeadM[0].length);
        if (openParenIdx < 0) continue;
        let pd = 0;
        let closeParenIdx = -1;
        let inPStr = false;
        for (let pi = openParenIdx; pi < header.length; pi++) {
          const pc = header[pi];
          if (inPStr) {
            if (pc === '\\') { pi++; continue; }
            if (pc === '"') inPStr = false;
            continue;
          }
          if (pc === '"') { inPStr = true; continue; }
          if (pc === '(') pd++;
          else if (pc === ')') {
            pd--;
            if (pd === 0) { closeParenIdx = pi; break; }
          }
        }
        if (closeParenIdx !== -1) {
          const paramSlice = header.slice(openParenIdx + 1, closeParenIdx);
          const tail = header.slice(closeParenIdx + 1).trim();
          const tailM = /^(?:async\s+)?(?:(?:re)?throws(?:\s*\([^)]*\))?\s*)?(?:->\s*(.+?))?(?:\s+where\s+.*)?$/.exec(tail);
          if (tailM) {
            const isInit = funcHeadM[1].startsWith('init');
            const rawFnName = isInit ? 'init' : funcHeadM[2].replace(/`/g, '');
            const isStatic = /\b(?:static|class)\b/.test(header);
            const params = parseSwiftParams(paramSlice);
            const returnType = isInit
              ? (enclosingType ? enclosingType.name : 'Void')
              : (tailM[1] ? tailM[1].replace(/\s+where\s+.*$/, '').trim() : 'Void');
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
              objcSelector: objcSelector || (hasObjc ? deriveObjcSelector(rawFnName, params) : null),
              callConv: cdeclName ? cCallConv : CALL_CONV.SWIFTCALL,
            };
            functions.push(fnRecord);
            if (enclosingType) enclosingType.methods.push(fnRecord);
          }
        }
      }
    }
  }

  scanBlock(noComments, null, 0, moduleName ? nominalRoots : null);

  // #9993: extension Demo.Choice normally extends the module's Choice.
  // Traverse real declarations breadth-first: a shorter module path, if
  // present, is always known before its same-named local alternative.
  // Extension children are reachable only through a declared owner.
  // Regression: audit-9993-swiftinterface (fallback extensions).
  if (extensionMembers.size && nominalRoots.some(([name]) => name === moduleName)) {
    const prefix = moduleName + '.';
    const known = new Set();
    const queue = [['', nominalRoots]];
    for (const [parent, declarations] of queue) {
      for (const [name, children] of declarations) {
        const path = parent + name;
        if (children?.length) queue.push([path + '.', children]);
        if (known.has(path)) continue;
        known.add(path);
        const absolute = extensionMembers.get(prefix + path);
        if (absolute?.length) queue.push([path + '.', absolute]);
        const local = extensionMembers.get(path);
        if (!local) continue;
        if (path.startsWith(prefix)) {
          if (known.has(path.slice(prefix.length))) continue;
          literalExtensions.add(path);
        }
        if (local.length) queue.push([path + '.', local]);
      }
    }
  }
  // Replay only the exceptional case, once, with canonical owners so
  // declaration order, nested types, aliases and method keys stay aligned.
  if (literalExtensions.size) {
    typesByPath.clear();
    types.length = functions.length = typealiases.length = 0;
    scanBlock(noComments, null);
  }

  // Keep the original public names and keys unless a short name collides.
  // The exact declaration path is retained even for a unique nested type.
  const nameCounts = new Map();
  for (const t of types) nameCounts.set(t.name, (nameCounts.get(t.name) || 0) + 1);
  for (const t of types) {
    if (t.declarationPath && nameCounts.get(t.name) > 1) t.name = t.declarationPath;
    for (const f of t.methods) {
      if (f.enclosingType === t.name) continue;
      f.qualifiedKey = f.qualifiedKey.replace('.' + f.enclosingType + '.', '.' + t.name + '.');
      f.enclosingType = t.name;
      if (f.isInit) f.returnType = t.name;
    }
  }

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
  const ownerPaths = new Map();
  const types = [];
  const functions = [];
  const selectors = [];

  const cCallConv = swiftCExportCallConv(parsed.targetTriple);

  for (const t of parsed.types) {
    const tid = nextTid++;
    // PR #9993: a declared Swift value type must retain the same kind in
    // signatures as in the type table (regression: v6-track06-til-hub).
    const kind = (t.kind === 'struct' || t.kind === 'enum') ? HEX_KIND.STRUCT : HEX_KIND.OBJC_OR_SWIFT_OBJ;
    const path = t.declarationPath || t.name;
    // An external extension by itself is not a local nested declaration.
    if (!t.extensionOnly || !t.name.includes('.')) typeNameToTid.set(path, { tid, kind, nominal: !t.extensionOnly });
    ownerPaths.set(t.name, path);
    types.push({
      tid,
      name: `${parsed.moduleName}.${t.name}`,
      kind,
      bits: 64,
      qualifiers: 0,
      pointeeTid: 0,
    });
  }

  // #9993: typealias Choice = Outer.Choice exposes the existing, unique
  // nested type. Resolve only direct, explicitly qualified targets against
  // declarations, never other aliases. A duplicate key has no safe winner.
  // Regression: audit-9993-swiftinterface.test.mjs (same-name alias).
  const aliases = new Map();
  for (const a of parsed.typealiases || []) {
    const path = ownerPaths.get(a.name);
    if (!path?.endsWith('.' + a.name)) continue;
    const owner = a.enclosingPath || ownerPaths.get(a.enclosingType);
    if (a.enclosingType && !typeNameToTid.has(owner)) continue;
    const key = owner ? owner + '.' + a.name : a.name;
    const target = swiftNominalPath(a.target);
    const declared = typeNameToTid.get(path);
    const direct = target?.endsWith('.' + a.name) && declaredSwiftType(target, typeNameToTid, parsed.moduleName, owner);
    aliases.set(key, !aliases.has(key) && direct === declared ? declared : null);
  }
  for (const [key, type] of aliases) {
    if (type && !typeNameToTid.has(key)) typeNameToTid.set(key, type);
  }

  for (const f of parsed.functions) {
    const owner = ownerPaths.get(f.enclosingType);
    // An initializer belongs to its exact owner even if it has a same-name child.
    const init = f.isInit && typeNameToTid.get(owner);
    const retHex = init ? makeHexTypeId({ baseTilId: init.tid, kindTag: init.kind })
      : mapSwiftTypeToHex(f.returnType, typeNameToTid, parsed.moduleName, owner);
    const paramHexTypes = f.params.map((p) => mapSwiftTypeToHex(p.type, typeNameToTid, parsed.moduleName, owner));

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
        // #9993: prefer an explicit C convention on imported records;
        // Swift calling conventions belong only on the normalized entry.
        callConv: f.callConv === CALL_CONV.AAPCS64 || f.callConv === CALL_CONV.SYSV_X64_WIN64
          ? f.callConv : cCallConv,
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
