// @ts-check

import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { requiresNativeStyle } from './ida-style-wasm-bridge.js';
import { cleanupBatchWasm } from './ida-batch-wasm.js';
import { countCodeBraces, countIdent, matchParen, splitTop } from './ida-style-lex.js';

// Only accept text that is already a string on the re-executable path.
function getText(line) {
  return typeof line === 'string' ? line : (line && typeof line.text === 'string' ? line.text : '');
}

function setText(line, text) {
  return typeof line === 'string' ? text : { ...line, text };
}

function inlineRoStringGlobalDefines(lines) {
  const defs = new Map();
  const defRe = /^#define\s+(global_[0-9A-Fa-f]+)\s+\(("([^"\\]|\\.)*")\[0\]\)$/;
  for (let i = 0; i < lines.length; i += 1) {
    const m = defRe.exec(getText(lines[i]));
    if (m) defs.set(m[1], m[2]);
  }
  if (defs.size === 0) return lines;
  // Collect extern functions with untyped __HEX_ANY_ARGS prototypes (safe for string literal args without cast)
  const anyArgsFns = new Set(['open', 'creat', 'stat', 'lstat', 'unlink', 'remove', 'rename', 'access', 'chmod', 'mkdir', 'rmdir', 'chdir', 'ftok', 'execl', 'execlp', 'execv', 'execvp', 'system', 'popen', 'dlopen', 'getenv', 'putenv', 'setenv']);
  for (const line of lines) {
    const em = /^extern\s+[^;(]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*__HEX_ANY_ARGS\s*\)\s*;/.exec(getText(line));
    if (em) anyArgsFns.add(em[1]);
  }
  const out = lines.map((line) => {
    const t = getText(line);
    if (defRe.test(t)) return line;
    let s = t;
    for (const [name, lit] of defs) {
      if (!s.includes(name)) continue;
      s = s.replace(
        new RegExp(`\\(\\s*(?:const\\s+)?(?:char|void)\\s*\\*\\s*\\)\\s*&\\s*${name}\\b`, 'g'),
        () => lit,
      );
      if (s.includes('(uintptr_t)') && s.includes(name)) {
        const cm = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(s);
        if (cm && anyArgsFns.has(cm[1])) {
          s = s.replace(new RegExp(`\\(uintptr_t\\)\\s*&\\s*${name}\\b`, 'g'), () => lit);
        } else if (!s.includes(`&${name} +`) && !s.includes(`&${name} -`)) {
          s = s.replace(new RegExp(`\\(uintptr_t\\)\\s*&\\s*${name}\\b`, 'g'), () => `(uintptr_t)${lit}`);
        }
      }
    }
    if (s === t) return line;
    return typeof line === 'string' ? s : { ...line, text: s };
  });
  const bodyText = out.filter((l) => !defRe.test(getText(l))).map(getText).join('\n');
  return out.filter((line) => {
    const m = defRe.exec(getText(line));
    if (!m) return true;
    return new RegExp(`\\b${m[1]}\\b`).test(bodyText);
  });
}

function foldDeadParamAliasDecls(lines) {
  const declRe = /^(\s*)(?:(?:unsigned|signed)\s+)?(?:int|uint32_t|int32_t|uint64|uint64_t|int64_t|uint32|int32)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*);(?:\s*\/\/.*)?$/;
  const out = [...lines];
  // Fold consecutive single-use alias: `T tmp = src;` immediately followed by `U dst = tmp;` where tmp is dead afterwards.
  for (let i = 0; i + 1 < out.length; i += 1) {
    const m1 = declRe.exec(getText(out[i]));
    if (!m1) continue;
    const [, ind, tmp, src] = m1;
    if (tmp === src) continue;
    const t2 = getText(out[i + 1]);
    const nextRe = new RegExp(`^(${ind.replace(/\s/g, '\\s')}(?:(?:unsigned|signed)\\s+)?(?:int|uint32_t|int32_t|uint64|uint64_t|int64_t|uint32|int32)\\s+[A-Za-z_][A-Za-z0-9_]*\\s*=\\s*)${tmp}(;(?:\\s*\\/\\/.*)?)$`);
    const m2 = nextRe.exec(t2);
    if (!m2) continue;
    // Check tmp is not referenced anywhere else in the function after i+1 (until end or next function).
    const tmpWordRe = new RegExp(`\\b${tmp}\\b`);
    let usedLater = false;
    for (let j = i + 2; j < out.length; j += 1) {
      const lj = out[j];
      const tj = getText(lj);
      if (typeof lj === 'string' ? /^\}/.test(tj) : (lj && lj.indent === 0 && /^\}/.test(tj))) break;
      if (tmpWordRe.test(tj)) { usedLater = true; break; }
    }
    if (usedLater) continue;
    out[i + 1] = setText(out[i + 1], `${m2[1]}${src}${m2[2]}`);
    out.splice(i, 1);
    i -= 1;
  }
  return out;
}

/* REG-COMPOUND-PRECEDENCE (tests/decompiler/compound-assign-precedence.test.mjs):
 * `*a1 = *a1 * 3 + 1;` at *a1 == 4 is 13, while `*a1 *= 3 + 1;` is 16. The
 * reasons for each refusal are beside compoundTail() in
 * cpp/src/decompiler/ida_cleanup.hpp, which applies the same rule. */
const COMPOUND_TOKEN_RE = /[ \t]+|0[xX](?:[pP][-+]|[\w.])*|\d(?:[eE][-+]|[\w.])*|[A-Za-z_]\w*|->|<<|>>|[<>=!]=|&&|\|\||\+\+|--|[-+*\/%<>&^|~!()[\].,]/y;
const BINARY_RANK = new Map([
  ['*', 3], ['/', 3], ['%', 3], ['+', 4], ['-', 4], ['<<', 5], ['>>', 5],
  ['<', 6], ['>', 6], ['<=', 6], ['>=', 6], ['==', 7], ['!=', 7], ['&', 8], ['^', 9], ['|', 10], ['&&', 11], ['||', 12],
]);
const CAST_TYPE_RE = /^[ \t]*(?:(?:const|volatile)[ \t]+)*(?:(?:unsigned|signed)[ \t]+)?(?:u?int\d+(?:_t)?|u?intptr_t|size_t|char|short|int|long|float|double|void)[ \t*]*$/;
function foldableCompoundTail(op, tail) {
  const rank = BINARY_RANK.get(op);
  if (!rank) return false;
  const open = [];
  let operand = false, name = false;
  COMPOUND_TOKEN_RE.lastIndex = 0;
  while (COMPOUND_TOKEN_RE.lastIndex < tail.length) {
    const at = COMPOUND_TOKEN_RE.lastIndex;
    const token = COMPOUND_TOKEN_RE.exec(tail)?.[0];
    if (token == null) return false;
    const end = COMPOUND_TOKEN_RE.lastIndex;
    if (/^[ \t]/.test(token)) continue;
    if (token === '/' && /[*/]/.test(tail[end] ?? '')) return false; // a comment
    if (/^\w/.test(token)) { operand = true; name = !/^\d/.test(token); continue; }
    if (token === '(' || token === '[') {
      if (token === '(' && name) return false; // a call is sequenced differently around `=` and `OP=`
      open.push(end); operand = name = false; continue;
    }
    if (token === ')' || token === ']') {
      if (!open.length) return false;
      // `(x)(y)` is a call unless the first pair spells a type.
      if (token === ')' && /^[ \t]*\(/.test(tail.slice(end)) && !CAST_TYPE_RE.test(tail.slice(open.at(-1), at))) return false;
      open.pop(); operand = true; name = token === ']'; continue;
    }
    if (token === ',' && !open.length) return false;
    if (token === ',' || token === '->' || token === '.') { operand = name = false; continue; }
    if (!operand && /^[-+*&~!]$/.test(token)) { name = false; continue; }
    const other = BINARY_RANK.get(token);
    if (!other || tail[end] === '=' || (!open.length && other >= rank)) return false;
    operand = name = false;
  }
  return !open.length && operand;
}

function foldDwarfPtrParamShadows(lines) {
  // PR #10300: a compound assignment would read a volatile pointer only once.
  const observable = lines.some(line => /\b(?:volatile|_Atomic)\b/.test(getText(line)));
  const out = [...lines];
  // Find the last top-level function signature (brace at column 0).
  let sigIdx = -1;
  for (let i = out.length - 1; i >= 1; i -= 1) {
    if (getText(out[i]) === '{' && /\)\s*$/.test(getText(out[i - 1]).trim())) {
      sigIdx = i - 1;
      break;
    }
  }
  const ptrElemMap = new Map();
  if (sigIdx >= 0) {
    const sigText = getText(out[sigIdx]);
    const pOpen = sigText.indexOf('(');
    const pClose = sigText.lastIndexOf(')');
    if (pOpen >= 0 && pClose > pOpen) {
      for (const part of sigText.slice(pOpen + 1, pClose).split(',')) {
        const trimmedPart = part.trim();
        const isConstPtr = /^const\b/.test(trimmedPart);
        const pm = /^(?:const\s+|volatile\s+)*(?:unsigned\s+|signed\s+)?(int|int32_t|uint32_t|uint32|int32|char|uint8_t|int8_t|uint64|uint64_t|int64_t|long|short|uint16_t|int16_t)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmedPart);
        if (pm) {
          const base = pm[1];
          const pname = pm[2];
          if (/^(?:int|int32_t|uint32_t|uint32|int32)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int32(?:_t)?|int)', size: 4, isConst: isConstPtr });
          } else if (/^(?:char|uint8_t|int8_t)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int8_t|char)', size: 1, isConst: isConstPtr });
          } else if (/^(?:uint64|uint64_t|int64_t|long)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int64(?:_t)?)', size: 8, isConst: isConstPtr });
          } else if (/^(?:short|uint16_t|int16_t)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int16_t|short)', size: 2, isConst: isConstPtr });
          }
          continue;
        }
        const gm = /^(?:const\s+|volatile\s+)*(?:void|(?:struct|union)\s+[A-Za-z_][A-Za-z0-9_]*|hex_s_[0-9a-f]{8})\s*\*\s*(?:const\s+|restrict\s+)*([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmedPart);
        if (gm) {
          ptrElemMap.set(gm[1], { derefRe: null, size: 0, isConst: isConstPtr });
        }
      }
    }
  }
  if (ptrElemMap.size > 0 && sigIdx >= 0) {
    // 1. Fold `uint64 v = (uint64)(uintptr_t)p;` when v is never mutated and only safely used.
    const shadowRe = /^(\s*)uint64\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\(uint64\))?(?:\(uintptr_t\))?([A-Za-z_][A-Za-z0-9_]*);(?:\s*\/\/.*)?$/;
    for (let i = sigIdx + 2; i < out.length; i += 1) {
      const t = getText(out[i]);
      if (/^\}/.test(t)) break;
      const sm = shadowRe.exec(t);
      if (!sm) continue;
      const [, , v, p] = sm;
      const info = ptrElemMap.get(p);
      if (!info || !info.derefRe) continue;
      const vWord = new RegExp(`\\b${v}\\b`, 'g');
      const vMut = new RegExp(`^\\s*${v}\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)|\\b${v}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${v}\\b`);
      const vDerefBare = new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\s*\\)\\s*${v}\\b`, 'g');
      const vDerefOff = new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\s*\\)\\s*\\(\\s*${v}\\s*\\+\\s*(\\d+)\\s*\\)`, 'g');
      const vZero = new RegExp(`\\b${v}\\s*(==|!=)\\s*0\\b`, 'g');
      let safe = true;
      for (let j = i + 1; j < out.length; j += 1) {
        const tj = getText(out[j]);
        if (/^\}/.test(tj)) break;
        if (!vWord.test(tj)) { vWord.lastIndex = 0; continue; }
        vWord.lastIndex = 0;
        if (vMut.test(tj)) { safe = false; break; }
        const stripped = tj.replace(vDerefBare, ' ').replace(vDerefOff, (all, off) => (Number(off) % info.size === 0 ? ' ' : all)).replace(vZero, ' ');
        if (new RegExp(`\\b${v}\\b`).test(stripped)) { safe = false; break; }
      }
      if (!safe) continue;
      for (let j = i + 1; j < out.length; j += 1) {
        const tj = getText(out[j]);
        if (/^\}/.test(tj)) break;
        const nj = tj
          .replace(vDerefBare, `*${p}`)
          .replace(vDerefOff, (all, off) => (Number(off) % info.size === 0 ? `${p}[${Number(off) / info.size}]` : all))
          .replace(vZero, `${p} $1 0`);
        if (nj !== tj) out[j] = setText(out[j], nj);
      }
      out.splice(i, 1);
      i -= 1;
    }
    // 2. Simplify direct `*(T *)(uint64)(uintptr_t)p` / `*(T *)p` / `*((T *)(uint64)(uintptr_t)p + K)` for matching typed pointer params.
    for (let i = sigIdx + 2; i < out.length; i += 1) {
      const tj = getText(out[i]);
      if (/^\}/.test(tj)) break;
      let nj = tj;
      for (const [p, info] of ptrElemMap) {
        if (!nj.includes(p)) continue;
        if (info.derefRe) {
          nj = nj.replace(new RegExp(`\\(\\s*(${info.derefRe}\\s*\\*)\\s*\\)\\s*\\(uint64\\)\\(uintptr_t\\)\\s*${p}\\b`, 'g'), `($1)${p}`);
          if (info.size > 1) {
            const sh = info.size === 2 ? 1 : (info.size === 4 ? 2 : (info.size === 8 ? 3 : 0));
            nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*${p}\\b`, 'g'), `*${p}`);
            nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*\\(\\s*${p}\\s*\\+\\s*(\\d+)\\s*\\)`, 'g'),
              (all, off) => (Number(off) % info.size === 0 ? `${p}[${Number(off) / info.size}]` : all));
            nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*\\(\\s*${p}\\s*\\+\\s*(?:\\((?:int32_t|int64_t|uint32_t|uint64_t)\\))?([A-Za-z_][A-Za-z0-9_]*)\\s*\\*\\s*${info.size}\\s*\\)`, 'g'), `${p}[$1]`);
            if (sh > 0) {
              nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*\\(\\s*${p}\\s*\\+\\s*\\(\\s*(?:\\((?:int32_t|int64_t|uint32_t|uint64_t)\\))?([A-Za-z_][A-Za-z0-9_]*)\\s*<<\\s*${sh}\\s*\\)\\s*\\)`, 'g'), `${p}[$1]`);
            }
          }
        }
        // C11-safe void* / const void* elision: never drop const when targeting non-const void *,
        // and preserve `(void *)` inside variadic calls (e.g. `printf("%p", (void *)buf)`).
        const prevLine = i > sigIdx + 2 ? getText(out[i - 1]) : '';
        const variadicRe = /\b(?:printf|fprintf|sprintf|snprintf|vprintf|vfprintf|vsprintf|vsnprintf|__printf_chk|__fprintf_chk|__sprintf_chk|__snprintf_chk|scanf|fscanf|sscanf|syslog|open|fcntl|ioctl|execl|execlp|execle)\s*\(/;
        const hasVariadicCall = variadicRe.test(nj) || (variadicRe.test(prevLine) && !prevLine.trim().endsWith(';'));
        if (!hasVariadicCall) {
          if (info.isConst) {
            nj = nj.replace(new RegExp(`\\(const\\s+void\\s*\\*\\)\\s*(?:\\(\\s*uintptr_t\\s*\\)\\s*)?${p}\\b`, 'g'), p);
          } else {
            nj = nj.replace(new RegExp(`\\((?:const\\s+)?void\\s*\\*\\)\\s*(?:\\(\\s*uintptr_t\\s*\\)\\s*)?${p}\\b`, 'g'), p);
          }
        }
      }
      if (nj !== tj) out[i] = setText(out[i], nj);
    }
  }
  for (let i = 0; i < out.length; i += 1) {
    const tj = getText(out[i]);
    // `&&` and `||` are not `&` or `|` with an operand.
    const cm = /^(\s*)(\*[A-Za-z_][A-Za-z0-9_]*)\s*=\s*\2\s*(\+|-|\*|<<|>>|&(?!&)|\|(?!\|)|\^)\s*([^;]+);$/.exec(tj);
    if (!observable && cm && foldableCompoundTail(cm[3], cm[4])) {
      out[i] = setText(out[i], `${cm[1]}${cm[2]} ${cm[3]}= ${cm[4]};`);
    }
  }
  return out;
}

const INT_RET_LIBC_RE = /(=|return)\s*\(int64_t\)\s*((?:printf|__printf_chk|fprintf|__fprintf_chk|sprintf|__sprintf_chk|snprintf|__snprintf_chk|puts|putchar|fork|waitpid|pthread_create|pthread_join|pthread_cancel|pthread_mutex_lock|pthread_mutex_unlock|pthread_mutex_init|pthread_mutex_destroy|pthread_cond_wait|pthread_cond_signal|pthread_cond_broadcast|pthread_cond_init|pthread_cond_destroy|socket|setsockopt|getsockopt|bind|listen|accept|connect|close|open|fileno|fclose|fflush|fseek|ftok|shmget|shmdt|shmctl|pipe|dup|dup2|kill|raise|sigaction|sigemptyset|sem_init|sem_wait|sem_post|sem_destroy|atoi|strcmp|strncmp|memcmp|remove|unlink|rename|access|stat|lstat|fstat|chmod|mkdir|rmdir|chdir|system|pclose|atexit|rand|abs)\s*\()/g;

const VOID_PRINTF_RE = /^(\s*)\(void\)(?:\(uint64\))?(?:\(int64_t\))?\s*((?:printf|__printf_chk|fprintf|__fprintf_chk|sprintf|__sprintf_chk|snprintf|__snprintf_chk|puts|putchar)\s*\()/g;

function cleanupReexecutableCasts(lines) {
  const isTopClose = (l, t) => (typeof l === 'string' ? /^\}/.test(t) : (l && l.indent === 0 && /^\}/.test(t)));

  // Collect file-wide global metadata plus per-function scoped type tables
  // so multi-function TUs never leak local/param types across functions.
  const globalTypedArrWidth = new Map(); // name -> { elemType, width }
  const globalNonConstArrs = new Set();
  const globalConstVars = new Set();
  const externNonConstVoidParams = new Map(); // fnName -> Set<paramIdx>
  const byteGlobalMacros = new Set(); // global_XXXX backed by uint8_t __hex_global_XXXX_buf[...]
  const byteBufIds = new Set();
  const elemWidthMap = new Map([
    ['uint8_t', 1], ['int8_t', 1], ['char', 1], ['unsigned char', 1],
    ['uint16_t', 2], ['int16_t', 2], ['short', 2], ['unsigned short', 2],
    ['uint32_t', 4], ['int32_t', 4], ['uint32', 4], ['int32', 4], ['int', 4], ['unsigned int', 4], ['float', 4],
    ['uint64_t', 8], ['int64_t', 8], ['uint64', 8], ['int64', 8], ['double', 8],
  ]);
  const makeFnScope = () => ({
    vars32: new Set(),
    varsU32: new Set(),
    varsI32: new Set(),
    int64Vars: new Set(),
    bytePtrVars: new Set(),
    ptrOrArrVars: new Set(),
    nonConstPtrOrArrVars: new Set(),
    voidPtrVars: new Set(),
    constVars: new Set(),
    floatVars: new Set(),
    structPtrLocals: new Map(),
    typedArrWidth: new Map(globalTypedArrWidth),
    funcRetIsInt: false,
  });
  const emptyScope = makeFnScope();
  const scopeOfLine = new Array(lines.length).fill(emptyScope);
  let hasFopenInLines = false;
  let curScope = null;
  let inFuncBody = false;
  // REG-PHASE15-SCOPE: a flush-left nested '}' in unindented IR
  // must not discard the type of a uint64 local before its next load.
  const braceState = { inBlockComment:false, inString:'' };
  let functionDepth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const t = getText(line);
    if (!hasFopenInLines && (t.includes('fopen(') || t.includes('fdopen(') || t.includes('tmpfile('))) hasFopenInLines = true;
    // Detect `static (const) (_Alignas(N)) uint8_t __hex_global_XXXX_buf[N]`
    if (t.includes('__hex_global_') && t.includes('_buf[')) {
      const bm = /^\s*static\s+(?:const\s+)?(?:_Alignas\(\d+\)\s+)?uint8_t\s+__hex_global_([0-9A-Fa-f]+)_buf\[/.exec(t);
      if (bm) { byteBufIds.add(bm[1]); continue; }
    }
    if (t.startsWith('#define ') && t.includes('__hex_global_')) {
      const dm = /^#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+\(__hex_global_([0-9A-Fa-f]+)_buf\[0\]\)/.exec(t);
      if (dm && byteBufIds.has(dm[2])) { byteGlobalMacros.add(dm[1]); continue; }
    }
    // Function signature line starts a fresh per-function scope
    if (!inFuncBody && !t.startsWith(' ') && !t.startsWith('\t') && !t.startsWith('extern ') && !t.startsWith('typedef ') && t.includes('(') && t.includes(')') && !t.endsWith(';')) {
      const sigM = /^(?:static\s+)?([A-Za-z_][A-Za-z0-9_\s*]*?)\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]*)\)/.exec(t.trim());
      if (sigM) {
        curScope = makeFnScope();
        scopeOfLine[i] = curScope;
        if (/\{\s*$/.test(t.trim())) { inFuncBody = true; functionDepth = 1; }
        const rty = sigM[1].trim();
        if (!rty.includes('*') && rty !== 'void' && rty !== 'float' && rty !== 'double') curScope.funcRetIsInt = true;
        for (const p of sigM[2].split(',')) {
          const pt = p.trim();
          const isConstP = /^const\b/.test(pt);
          const fpm = /^(?:const\s+)?(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (fpm) { curScope.floatVars.add(fpm[1]); if (isConstP) curScope.constVars.add(fpm[1]); continue; }
          const bpm = /^(?:const\s+)?(?:uint8_t|char|unsigned\s+char)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (bpm) {
            curScope.bytePtrVars.add(bpm[1]);
            curScope.ptrOrArrVars.add(bpm[1]);
            if (isConstP) curScope.constVars.add(bpm[1]);
            else curScope.nonConstPtrOrArrVars.add(bpm[1]);
            continue;
          }
          const ppm = /\*\s*(?:const\s+|restrict\s+)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (ppm) {
            curScope.ptrOrArrVars.add(ppm[1]);
            if (/^(?:const\s+)?void\s*\*/.test(pt)) curScope.voidPtrVars.add(ppm[1]);
            if (isConstP) curScope.constVars.add(ppm[1]);
            else curScope.nonConstPtrOrArrVars.add(ppm[1]);
            continue;
          }
          const pm = /^(?:const\s+)?(unsigned\s+int|uint32_t|uint32|int32_t|int32|int|uint64|uint64_t|int64_t|uintptr_t)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (!pm) continue;
          if (isConstP) curScope.constVars.add(pm[2]);
          if (pm[1] === 'uint32_t' || pm[1] === 'uint32' || pm[1] === 'unsigned int') { curScope.vars32.add(pm[2]); curScope.varsU32.add(pm[2]); }
          else if (pm[1] === 'int32_t' || pm[1] === 'int32' || pm[1] === 'int') { curScope.vars32.add(pm[2]); curScope.varsI32.add(pm[2]); }
          else curScope.int64Vars.add(pm[2]);
        }
        continue;
      }
    }
    if (!inFuncBody && curScope && t.trim() === '{' && (typeof line === 'string' ? t.startsWith('{') : (line.indent || 0) === 0)) {
      inFuncBody = true;
      functionDepth = 1;
      scopeOfLine[i] = curScope;
      continue;
    }
    if (inFuncBody && curScope) {
      scopeOfLine[i] = curScope;
      if (!/^\s*#/.test(t)) {
        const braces = countCodeBraces(t, braceState);
        functionDepth += braces.open - braces.close;
      }
      if (functionDepth <= 0) {
        inFuncBody = false;
        curScope = null;
        continue;
      }
    }
    // Typed global or local array: `static const uint32_t global_2B04[...]` or `uint32_t stack_buf[16]`
    if (t.includes('[')) {
      const am = /^\s*(?:static\s+)?(const\s+)?(?:_Alignas\(\d+\)\s+)?(uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|int|float|double|char)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*\d+\s*\]/.exec(t);
      if (am && elemWidthMap.has(am[2])) {
        const isConstArr = Boolean(am[1]);
        const entry = { elemType: am[2], width: elemWidthMap.get(am[2]) };
        if (curScope) {
          curScope.typedArrWidth.set(am[3], entry);
          curScope.ptrOrArrVars.add(am[3]);
          if (isConstArr) curScope.constVars.add(am[3]);
          else curScope.nonConstPtrOrArrVars.add(am[3]);
        } else {
          globalTypedArrWidth.set(am[3], entry);
          if (isConstArr) globalConstVars.add(am[3]);
          else globalNonConstArrs.add(am[3]);
        }
        continue;
      }
    }
    if (!curScope) {
      const exm = /^\s*extern\s+[^;(]+\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*;/.exec(t);
      if (exm) {
        const params = exm[2].split(',');
        const idxSet = new Set();
        for (let pi = 0; pi < params.length; pi++) {
          if (/^void\s*\*(?:\s+[A-Za-z_][A-Za-z0-9_]*)?$/.test(params[pi].trim())) idxSet.add(pi);
        }
        if (idxSet.size > 0) externNonConstVoidParams.set(exm[1], idxSet);
      }
      const gcm = /^\s*(?:static\s+)?const\s+[^;]*?\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\s*=|\s*;)/.exec(t);
      if (gcm) globalConstVars.add(gcm[1]);
      continue;
    }
    // Struct pointer local decls: `struct Point *v1;` or `union U *v1;`
    const spm = /^\s*((?:const\s+)?(?:struct|union)\s+[A-Za-z_][A-Za-z0-9_]*\s*\*)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=[^;]+)?;/.exec(t);
    if (spm) {
      const ptrTy = spm[1].trim().replace(/\s+/g, ' ');
      curScope.structPtrLocals.set(spm[2], ptrTy);
      curScope.ptrOrArrVars.add(spm[2]);
      if (!/^const\b/.test(ptrTy)) curScope.nonConstPtrOrArrVars.add(spm[2]);
    }
    const splitTopDecl = (declList) => {
      const parts = [];
      let depth = 0;
      let start = 0;
      let quote = 0;
      for (let ci = 0; ci < declList.length; ci++) {
        const ch = declList.charCodeAt(ci);
        if (quote) {
          if (ch === 92) { ci++; continue; } // '\'
          if (ch === quote) quote = 0;
          continue;
        }
        if (ch === 34 || ch === 39) { quote = ch; continue; }
        if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
        if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
        if (ch === 44 && depth === 0) {
          parts.push(declList.slice(start, ci));
          start = ci + 1;
        }
      }
      parts.push(declList.slice(start));
      return parts;
    };
    // Float / double local decls (strictly excluded from (T *)(uintptr_t) stripping)
    const dfm = /^\s*(?:const\s+)?(?:float|double)\s+([^;]+);/.exec(t);
    if (dfm && !dfm[1].includes('*') && !dfm[1].includes('[')) {
      for (const part of splitTopDecl(dfm[1])) {
        const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) curScope.floatVars.add(vm[1]);
      }
    }
    // Track local `const` scalars so `&const_var` is never stripped of `(void *)`
    if (/^\s*const\b/.test(t) && !t.includes('*')) {
      const lcm = /^\s*const\s+[A-Za-z_][A-Za-z0-9_\s]*?\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;|\[)/.exec(t);
      if (lcm) curScope.constVars.add(lcm[1]);
    }
    // Byte pointer local decls (`(?:const )?(?:uint8_t|char|unsigned char) *v`)
    const dbpm = /^\s*(const\s+)?(?:uint8_t|char|unsigned\s+char)\s*\*\s*([^;]+);/.exec(t);
    if (dbpm && !dbpm[2].includes('[')) {
      const isConstPtr = Boolean(dbpm[1]);
      const parts = splitTopDecl(dbpm[2]);
      for (let idx = 0; idx < parts.length; idx++) {
        const part = parts[idx];
        if (idx > 0 && !/^\s*\*/.test(part)) continue;
        const vm = /^\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) {
          curScope.bytePtrVars.add(vm[1]);
          curScope.ptrOrArrVars.add(vm[1]);
          if (!isConstPtr) curScope.nonConstPtrOrArrVars.add(vm[1]);
        }
      }
    } else if (t.includes('*') && !t.includes('(') && /^\s*(?:const\s+)?(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*[^;]+;/.test(t)) {
      const dpm = /^\s*(const\s+)?(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*([^;]+);/.exec(t);
      if (dpm && !dpm[2].includes('[')) {
        const isConstPtr = Boolean(dpm[1]);
        const parts = splitTopDecl(dpm[2]);
        for (let idx = 0; idx < parts.length; idx++) {
          const part = parts[idx];
          if (idx > 0 && !/^\s*\*/.test(part)) continue;
          const vm = /^\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
          if (vm) {
            curScope.ptrOrArrVars.add(vm[1]);
            if (!isConstPtr) curScope.nonConstPtrOrArrVars.add(vm[1]);
          }
        }
      }
    }
    // 64-bit integer local decls
    const dm64 = /^\s*(uint64|uint64_t|int64_t|int64|uintptr_t)\s+([^;]+);/.exec(t);
    if (dm64 && !dm64[2].includes('*') && !dm64[2].includes('[')) {
      for (const part of dm64[2].split(',')) {
        const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) curScope.int64Vars.add(vm[1]);
      }
    }
    // 32-bit scalar local decls (may have comma-separated vars like `int a = 0, b = 1;`)
    const dm = /^\s*(unsigned\s+|signed\s+)?(int|uint32_t|int32_t|uint32|int32)\s+([^;]+);/.exec(t);
    if (dm && !dm[3].includes('*') && !dm[3].includes('[')) {
      const isU = Boolean(dm[1] && dm[1].trim() === 'unsigned') || dm[2] === 'uint32_t' || dm[2] === 'uint32';
      for (const part of dm[3].split(',')) {
        const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) {
          curScope.vars32.add(vm[1]);
          if (isU) curScope.varsU32.add(vm[1]);
          else curScope.varsI32.add(vm[1]);
        }
      }
    }
  }

  const NON_VARIADIC_VOID_PTR_CALLS = new Set([
    'memcpy', 'memmove', 'memset', 'memcmp', 'free', 'realloc',
    'pthread_create', 'bzero', 'qsort', 'bsearch', 'read', 'write', 'send', 'recv', 'fread', 'fwrite',
  ]);
  const PTR_OR_FLOAT_CALL_RE = /^(?:malloc|calloc|realloc|memcpy|memmove|memset|memchr|strchr|strrchr|strstr|strdup|fopen|fdopen|tmpfile|fgets|getenv|sin|cos|tan|asin|acos|atan|atan2|sqrt|pow|exp|log|log10|floor|ceil|fabs|fmod|atof|strtod|strtof|sinf|cosf|tanf|sqrtf|powf|expf|logf|floorf|ceilf|fabsf|fmodf)\s*\(/;
  const out = lines.map((line, lineIdx) => {
    const { vars32, varsU32, varsI32, int64Vars, bytePtrVars, ptrOrArrVars, nonConstPtrOrArrVars, voidPtrVars, constVars, floatVars, structPtrLocals, typedArrWidth, funcRetIsInt } = scopeOfLine[lineIdx];
    const t = getText(line);
    if (!t || /^\s*#/.test(t) || /^\s*typedef\b/.test(t) || /^\s*static\s+_Alignas/.test(t)) return line;
    let s = t;
    // Unwrap accidental parenthesized pointer decl `(T * var) = 0;`
    if (s.includes('* ') && s.trimStart().startsWith('(')) {
      s = s.replace(/^(\s*)\(([^()]+?\*)\s+([A-Za-z_][A-Za-z0-9_]*)\)\s*=/, '$1$2$3 =');
    }
    // Safe (uintptr_t) cast cleanup (Rev 2 Lane 10):
    // 1. `(uint64|uint64_t)(uintptr_t)expr` -> `(uintptr_t)expr` (keep inner uintptr_t for GCC 14 -Wint-conversion)
    // 2. `(T *)(uintptr_t)expr` -> `(T *)expr` ONLY for 64-bit int / ptr / array / &obj (NEVER float/double or <64-bit)
    // 3. `*(T *)((uintptr_t)v + off)` -> `*(T *)(v + off)` ONLY when v is in int64Vars or bytePtrVars
    if (s.includes('(uintptr_t)')) {
      s = s.replace(/\((?:uint64|uint64_t)\)\s*\(uintptr_t\)/g, '(uintptr_t)');
      s = s.replace(
        /(\*\s*\([^()]+?\*\s*\)\s*\(\s*)\(uintptr_t\)\s*([A-Za-z_][A-Za-z0-9_]*)(\s*[+-])/g,
        (m, pre, v, op) => (!floatVars.has(v) && !vars32.has(v) && (int64Vars.has(v) || bytePtrVars.has(v))) ? `${pre}${v}${op}` : m,
      );
      s = s.replace(
        /(\(\s*(?:(?:const|volatile|restrict)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*(?:(?:const|volatile|restrict)\s*)*\))\s*\(\s*uintptr_t\s*\)\s*(&\s*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*|(?:0[xX][0-9A-Fa-f]+|\d+)[uU]?[lL]{2})(?!\s*\()/g,
        (m, ptrCast, atom) => {
          if (atom.startsWith('&') || /[lL]{2}$/.test(atom)) return `${ptrCast}${atom}`;
          if (floatVars.has(atom) || vars32.has(atom)) return m;
          if (int64Vars.has(atom) || ptrOrArrVars.has(atom) || typedArrWidth.has(atom) || byteGlobalMacros.has(atom)) {
            return `${ptrCast}${atom}`;
          }
          return m;
        },
      );
    }
    // Strip redundant (size_t) on simple integer identifiers/literals in call arguments
    if (s.includes('(size_t)')) {
      s = s.replace(/(?<!\bmalloc)([(,]\s*)\(size_t\)\s*([A-Za-z_][A-Za-z0-9_]*|\d+)(?=\s*[,)])/g, '$1$2');
    }
    // Strip redundant (const char *) before string literals
    if (s.includes('const char') && s.includes('"')) {
      s = s.replace(/\(\s*const\s+char\s*\*\s*\)\s*(?=")/g, '');
    }
    // Strip redundant (int64_t) / (void)(uint64)(int64_t) on int-returning libc/POSIX calls
    if (s.includes('(int64_t)')) {
      s = s.replace(INT_RET_LIBC_RE, '$1 $2');
    }
    if (s.includes('(void *)0')) {
      s = s.replace(/\breturn\s+\(void\s*\*\)\s*0(?:ULL|UL|LL|U|L)?\s*;/g, 'return 0;');
    }
    if (s.includes('(void)')) {
      s = s.replace(VOID_PRINTF_RE, '$1$2');
    }
    // Strip redundant (int) on 32-bit scalar args in printf / __printf_chk
    if (vars32.size > 0 && s.includes('(int)') && s.includes('printf')) {
      s = s.replace(/(,\s*)\(int\)\s*([A-Za-z_][A-Za-z0-9_]*)(?=\s*[,)])/g, (full, pre, v) => (vars32.has(v) ? `${pre}${v}` : full));
    }
    // C11 safety for DWARF-retyped struct pointer locals (prevents -Wint-conversion errors like heap_struct)
    if (structPtrLocals.size > 0) {
      const assignM = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+);(\s*\/\/.*)?$/.exec(s);
      if (assignM) {
        const [, ind, lhs, rhs, cmt = ''] = assignM;
        const lhsPtrTy = structPtrLocals.get(lhs);
        if (lhsPtrTy) {
          const rTrim = rhs.trim();
          const mCast = /^\(uint64\)(?:\(uintptr_t\))?\s*(.+)$/.exec(rTrim);
          if (mCast) {
            const inner = mCast[1].trim();
            if (/^(?:malloc|calloc|realloc)\s*\(/.test(inner)) {
              s = `${ind}${lhs} = (${lhsPtrTy})${inner};${cmt}`;
            } else {
              s = `${ind}${lhs} = (${lhsPtrTy})(uintptr_t)${inner};${cmt}`;
            }
          }
        } else if (int64Vars.has(lhs) && structPtrLocals.has(rhs.trim())) {
          s = `${ind}${lhs} = (uint64)(uintptr_t)${rhs.trim()};${cmt}`;
        }
      } else if (funcRetIsInt) {
        const retM = /^(\s*return\s+)([A-Za-z_][A-Za-z0-9_]*)\s*;(\s*\/\/.*)?$/.exec(s);
        if (retM && structPtrLocals.has(retM[2])) {
          s = `${retM[1]}(uint64)(uintptr_t)${retM[2]};${retM[3] || ''}`;
        }
      }
    }
    // Fold impossible INT32_MIN / -1 guard when divisor is a non--1 literal constant
    if (s.includes('0x80000000u') && s.includes('0xFFFFFFFFu')) {
      s = s.replace(
        /(?:\(uint32_t\)\s*)?[A-Za-z_][A-Za-z0-9_]*\s*==\s*0x80000000u\s*&&\s*(?:0x[0-9A-Fa-f]+|\d+)u?\s*==\s*0xFFFFFFFFu\s*\?\s*0x80000000u\s*:\s*/g,
        (match) => {
          const km = /&&\s*(0x[0-9A-Fa-f]+|\d+)u?\s*==\s*0xFFFFFFFFu/.exec(match);
          if (!km) return match;
          const v = Number(BigInt(km[1]));
          return (v !== 0xFFFFFFFF && v !== -1) ? '' : match;
        },
      );
    }
    // Strip redundant same-type casts on already-typed 32-bit scalar vars (Lane 3c 1:1 mirror)
    if (varsU32.size > 0 && s.includes('(uint32_t)')) {
      s = s.replace(/(?<!\bsizeof\s*\()\(uint32_t\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:\(|\[|\.|->|--|\+\+))/g, (full, v) => (varsU32.has(v) ? v : full));
    }
    if (varsI32.size > 0 && (s.includes('(int32_t)') || s.includes('(int)'))) {
      s = s.replace(/(?<!\bsizeof\s*\()\((?:int32_t|int)\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:\(|\[|\.|->|--|\+\+))/g, (full, v) => (varsI32.has(v) ? v : full));
      s = s.replace(/(?<!\bsizeof\s*\()\((?:int32_t|int)\)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g, (full, v) => (varsI32.has(v) ? v : full));
    }
    // Strip redundant top-level (uint32_t) on assignments to 32-bit int scalar LHS or 4-byte typed array elements (Lane 3a 1:1 mirror)
    if (s.includes('(uint32_t)')) {
      const am32 = /^(\s*([A-Za-z_][A-Za-z0-9_]*)(?:\[\d+\])?\s*=\s*)\(uint32_t\)\s*(.+);(\s*\/\/.*)?$/.exec(s);
      if (am32) {
        const lhsName = am32[2];
        const isArrElem = am32[1].includes('[');
        const okLhs = isArrElem ? (typedArrWidth.get(lhsName)?.width === 4 && typedArrWidth.get(lhsName)?.elemType !== 'float') : vars32.has(lhsName);
        if (okLhs) {
          const rhs = am32[3].trim();
          const isPureIntRhs = (expr) => {
            const e = expr.trim();
            if (!e || e.includes('"') || e.includes("'")) return false;
            if (/^&(?!=)/.test(e) || /(?:^|[(,?:=\s])&(?![&=])/.test(e)) return false;
            if (/\((?:const\s+)?(?:float|double)\)/.test(e)) return false;
            if (/\*\(\s*(?:const\s+)?(?:float|double)\s*\*/.test(e)) return false;
            if (/(?<!\*)\(\s*(?:(?:const|volatile|restrict)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*\)/.test(e)) return false;
            if (PTR_OR_FLOAT_CALL_RE.test(e)) return false;
            for (const fv of floatVars) {
              if (e.includes(fv) && countIdent(e, fv) > 0) return false;
            }
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) {
              if (ptrOrArrVars.has(e) || typedArrWidth.has(e) || structPtrLocals.has(e) || byteGlobalMacros.has(e)) return false;
            } else {
              // Reject bare pointer/array identifiers used outside dereference `*(` or indexing `[`
              for (const pv of ptrOrArrVars) {
                if (!e.includes(pv) || countIdent(e, pv) === 0) continue;
                if (!e.includes('*(') && !e.includes(`${pv}[`) && !e.includes(`${pv}->`)) return false;
              }
            }
            return true;
          };
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs) && isPureIntRhs(rhs)) {
            s = `${am32[1]}${rhs};${am32[4] || ''}`;
          } else if (/^[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\)$/.test(rhs) && !PTR_OR_FLOAT_CALL_RE.test(rhs) && matchParen(rhs, rhs.indexOf('(')) === rhs.length - 1) {
            s = `${am32[1]}${rhs};${am32[4] || ''}`;
          } else if (rhs.startsWith('(') && rhs.endsWith(')') && matchParen(rhs, 0) === rhs.length - 1) {
            const inner = rhs.slice(1, -1).trim();
            if (isPureIntRhs(inner)) {
              s = `${am32[1]}${inner};${am32[4] || ''}`;
            }
          }
        }
      }
    }
    // Strip redundant (void *) on non-const pointer/array/&obj args in non-variadic calls (Lane 3b 1:1 mirror)
    if (s.includes('(void') && s.includes('*')) {
      let outS = '';
      let pos = 0;
      const callScanRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cm;
      while ((cm = callScanRe.exec(s)) !== null) {
        const fnName = cm[1];
        if (!NON_VARIADIC_VOID_PTR_CALLS.has(fnName)) continue;
        const openP = cm.index + cm[0].length - 1;
        const closeP = matchParen(s, openP);
        if (closeP < 0) continue;
        const rawArgs = s.slice(openP + 1, closeP);
        if (!rawArgs.includes('void')) continue;
        // Split top-level comma-separated arguments
        const parts = [];
        let depth = 0;
        let start = 0;
        let quote = 0;
        for (let ci = 0; ci < rawArgs.length; ci++) {
          const ch = rawArgs.charCodeAt(ci);
          if (quote) {
            if (ch === 92) { ci++; continue; }
            if (ch === quote) quote = 0;
            continue;
          }
          if (ch === 34 || ch === 39) { quote = ch; continue; }
          if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
          if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
          if (ch === 44 && depth === 0) { parts.push(rawArgs.slice(start, ci)); start = ci + 1; }
        }
        parts.push(rawArgs.slice(start));
        let mod = false;
        const newParts = parts.map((arg) => {
          const am = /^(\s*)\(\s*void\s*\*\s*\)\s*(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
          if (!am) return arg;
          if (am[2]) {
            const obj = am[3];
            if (!constVars.has(obj) && !globalConstVars.has(obj)) {
              mod = true;
              return `${am[1]}${am[2]}${am[5]}`;
            }
          } else if (am[4]) {
            const v = am[4];
            if (nonConstPtrOrArrVars.has(v) || globalNonConstArrs.has(v)) {
              mod = true;
              return `${am[1]}${v}${am[5]}`;
            }
          }
          return arg;
        });
        if (mod) {
          outS += s.slice(pos, openP + 1) + newParts.join(',') + ')';
          pos = closeP + 1;
          callScanRe.lastIndex = closeP + 1;
        }
      }
      if (pos > 0) s = outS + s.slice(pos);
    }
    // Restore `(void *)` where C11 requires it:
    // (a) `const T *` passed to a declared extern non-const `void *` parameter (avoids -Wdiscarded-qualifiers)
    // (b) non-`void *` pointer/array passed to a `%p` variadic printf-family argument (avoids -Wformat)
    if (s.includes('(')) {
      const splitCallArgs = (rawArgs) => {
        const parts = [];
        let depth = 0, start = 0, quote = 0;
        for (let ci = 0; ci < rawArgs.length; ci++) {
          const ch = rawArgs.charCodeAt(ci);
          if (quote) { if (ch === 92) { ci++; continue; } if (ch === quote) quote = 0; continue; }
          if (ch === 34 || ch === 39) { quote = ch; continue; }
          if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
          if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
          if (ch === 44 && depth === 0) { parts.push(rawArgs.slice(start, ci)); start = ci + 1; }
        }
        parts.push(rawArgs.slice(start));
        return parts;
      };
      const PRINTF_FMT_IDX = new Map([['printf', 0], ['fprintf', 1], ['sprintf', 1], ['snprintf', 2]]);
      let outR = '';
      let posR = 0;
      const callReR = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cmR;
      while ((cmR = callReR.exec(s)) !== null) {
        const fn = cmR[1];
        const voidIdxSet = externNonConstVoidParams.get(fn);
        const fmtArgIdx = PRINTF_FMT_IDX.has(fn) ? PRINTF_FMT_IDX.get(fn) : -1;
        if (!voidIdxSet && fmtArgIdx < 0) continue;
        const openP = cmR.index + cmR[0].length - 1;
        const closeP = matchParen(s, openP);
        if (closeP < 0) continue;
        const parts = splitCallArgs(s.slice(openP + 1, closeP));
        let mod = false;
        if (voidIdxSet) {
          for (const idx of voidIdxSet) {
            if (idx >= parts.length) continue;
            const arg = parts[idx];
            const am = /^(\s*)(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
            if (!am) continue;
            const name = am[3] || am[4];
            if (constVars.has(name) || globalConstVars.has(name)) {
              parts[idx] = `${am[1]}(void *)${am[2] || am[4]}${am[5]}`;
              mod = true;
            }
          }
        }
        if (fmtArgIdx >= 0 && fmtArgIdx < parts.length) {
          const fmtRaw = parts[fmtArgIdx].trim();
          if (fmtRaw.startsWith('"') && fmtRaw.endsWith('"') && fmtRaw.includes('%')) {
            const fmtBody = fmtRaw.slice(1, -1);
            let argCursor = fmtArgIdx + 1;
            for (let fi = 0; fi < fmtBody.length; fi++) {
              if (fmtBody[fi] !== '%') continue;
              if (fi + 1 < fmtBody.length && fmtBody[fi + 1] === '%') { fi++; continue; }
              fi++;
              while (fi < fmtBody.length && /[-+ #0'.*0-9hljztL]/.test(fmtBody[fi])) {
                if (fmtBody[fi] === '*') argCursor++;
                fi++;
              }
              if (fi < fmtBody.length) {
                if (fmtBody[fi] === 'p' && argCursor < parts.length) {
                  const arg = parts[argCursor];
                  const am = /^(\s*)(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
                  if (am) {
                    const name = am[3] || am[4];
                    if (am[2] || ((ptrOrArrVars.has(name) || globalNonConstArrs.has(name) || globalConstVars.has(name)) && !voidPtrVars.has(name))) {
                      parts[argCursor] = `${am[1]}(void *)${am[2] || am[4]}${am[5]}`;
                      mod = true;
                    }
                  }
                }
                argCursor++;
              }
            }
          }
          // Strip redundant `(int)v` in printf-family args ONLY when v is declared int/int32_t
          // (strictly keep uint64/uintptr_t/long/uint32_t/ptrs/floats to avoid -Wformat mismatch)
          for (let ai = fmtArgIdx + 1; ai < parts.length; ai++) {
            const intCastM = /^(\s*)\(\s*int\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)(\s*)$/.exec(parts[ai]);
            if (!intCastM) continue;
            const v = intCastM[2];
            if (varsI32.has(v) && !varsU32.has(v) && !int64Vars.has(v) && !ptrOrArrVars.has(v) && !floatVars.has(v)) {
              parts[ai] = `${intCastM[1]}${v}${intCastM[3]}`;
              mod = true;
            }
          }
        }
        if (mod) {
          outR += s.slice(posR, openP + 1) + parts.join(',') + ')';
          posR = closeP + 1;
          callReR.lastIndex = closeP + 1;
        }
      }
      if (posR > 0) s = outR + s.slice(posR);
    }
    // Rewrite typed array accesses: `*(T *)((uintptr_t)&?arr + off)` -> `arr[...]`
    if (typedArrWidth.size > 0 && s.includes('*)(')) {
      s = s.replace(/\*\(\s*(uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|int|float|double|char)\s*\*\s*\)\s*\(\s*(?:\(uintptr_t\)\s*)?(&)?([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*([^;]+?)\)(?=\s*(?:[;,)=+\-*/%&|^<>?:]|$))/g, (full, castType, amp, arrName, offExpr) => {
        // Ensure offExpr has balanced parens
        let depth = 0;
        for (let k = 0; k < offExpr.length; k += 1) {
          if (offExpr[k] === '(') depth += 1;
          else if (offExpr[k] === ')') { depth -= 1; if (depth < 0) return full; }
        }
        if (depth !== 0) return full;
        const info = typedArrWidth.get(arrName);
        if (!info) return full;
        const cw = elemWidthMap.get(castType);
        if (!cw || cw !== info.width) return full;
        const sameType = (castType === info.elemType) ||
          (castType === 'uint64_t' && info.elemType === 'uint64') ||
          (castType === 'uint64' && info.elemType === 'uint64_t') ||
          (castType === 'int32_t' && info.elemType === 'int') ||
          (castType === 'int' && info.elemType === 'int32_t');
        if (!sameType) return full;
        const oe = offExpr.trim();
        // Case 1: constant byte offset (decimal or hex)
        if (/^(?:0x[0-9A-Fa-f]+|\d+)[uUlL]*$/.test(oe)) {
          const val = parseInt(oe.replace(/[uUlL]+$/, ''), 0);
          if (Number.isFinite(val) && val >= 0 && val % cw === 0) return `${arrName}[${val / cw}]`;
          return full;
        }
        // Case 2: shift-scaled index `(idxExpr << shift)` where (1 << shift) == cw
        const shift = cw === 2 ? 1 : cw === 4 ? 2 : cw === 8 ? 3 : 0;
        if (shift > 0) {
          const ms = new RegExp(`^\\(?(.+?)\\s*<<\\s*${shift}[uUlL]*\\)?$`).exec(oe);
          if (ms) {
            const inner = ms[1].trim();
            // Verify balanced parens in inner
            let d2 = 0; let ok = true;
            for (let k = 0; k < inner.length; k += 1) {
              if (inner[k] === '(') d2 += 1;
              else if (inner[k] === ')') { d2 -= 1; if (d2 < 0) { ok = false; break; } }
            }
            if (ok && d2 === 0) return `${arrName}[${inner}]`;
          }
        }
        // Case 3: single scaled index: `idx * W` or `W * idx`
        let m2 = /^([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*$/.exec(oe);
        if (m2 && Number(m2[2]) >= cw && Number(m2[2]) % cw === 0) {
          const factor = Number(m2[2]) / cw;
          return factor === 1 ? `${arrName}[${m2[1]}]` : `${arrName}[${m2[1]} * ${factor}]`;
        }
        m2 = /^(\d+)[uUlL]*\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(oe);
        if (m2 && Number(m2[1]) >= cw && Number(m2[1]) % cw === 0) {
          const factor = Number(m2[1]) / cw;
          return factor === 1 ? `${arrName}[${m2[2]}]` : `${arrName}[${factor} * ${m2[2]}]`;
        }
        // Case 4: 2D scaled index: `C1 * i + j * W` or `i * C1 + j * W`
        const m3 = /^(?:(\d+)[uUlL]*\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*)\s*\+\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*$/.exec(oe);
        if (m3) {
          const c1 = Number(m3[1] || m3[4]);
          const i1 = m3[2] || m3[3];
          const i2 = m3[5];
          const c2 = Number(m3[6]);
          if (c1 >= cw && c1 % cw === 0 && c2 === cw) return `${arrName}[${c1 / cw} * ${i1} + ${i2}]`;
        }
        // Case 5: byte-width array (`cw === 1`) with simple identifier offset
        if (cw === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(oe)) return `${arrName}[${oe}]`;
        return full;
      });
    }
    // Drop redundant (uintptr_t) on 1-byte global arrays, 1-byte __hex_global_*_buf macros, 1-byte stack_buf, and sp/stack_ptr
    if (s.includes('(uintptr_t)')) {
      s = s.replace(/\(uintptr_t\)\s*&([A-Za-z_][A-Za-z0-9_]*)\s*\+/g, (full, name) => {
        if (byteGlobalMacros.has(name) && s.includes('*)(')) return `&${name} +`;
        const info = typedArrWidth.get(name);
        return info && info.width === 1 ? `${name} +` : full;
      });
      s = s.replace(/\(uintptr_t\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+/g, (full, arrName) => {
        if (arrName === 'sp' || arrName === 'stack_ptr') return `${arrName} +`;
        const info = typedArrWidth.get(arrName);
        return info && info.width === 1 ? `${arrName} +` : full;
      });
      s = s.replace(/\*\(\s*([^()]+\*)\s*\)\s*\(uintptr_t\)\s*(sp|stack_ptr)\b/g, '*($1)$2');
    }
    // Fold shift-to-multiply idioms only at safe expression boundaries
    if (s.includes('<<')) {
      s = s.replace(/([=(,:?]\s*|return\s+)\(([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*\(\2\s*<<\s*2\)\)\s*<<\s*1(?=\s*[;),:?])/g, '$110 * $2');
      s = s.replace(/([=(,:?]\s*|return\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*\((?:\(uint32\))?\2\s*<<\s*1\)(?=\s*[;),:?+])/g, '$13 * $2');
      s = s.replace(/([=(,:?]\s*|return\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*\((?:\(uint32\))?\2\s*<<\s*2\)(?=\s*[;),:?+])/g, '$15 * $2');
    }
    return s === t ? line : setText(line, s);
  });

  // Multi-line printf("%p\n", buf); (when a format string contains a literal newline splitting lines i and i+1)
  for (let i = 0; i + 1 < out.length; i += 1) {
    const t1 = getText(out[i]);
    const t2 = getText(out[i + 1]);
    if (!/\b(?:printf|fprintf|sprintf|snprintf)\s*\(/.test(t1) || t1.trim().endsWith(';')) continue;
    if (!t1.includes('%p') || !t2.includes(')')) continue;
    const { ptrOrArrVars, voidPtrVars } = scopeOfLine[i];
    const combined = `${t1}\n${t2}`;
    const m = /\b(printf|fprintf|sprintf|snprintf)\s*\(/.exec(combined);
    if (!m) continue;
    const fn = m[1];
    const fmtArgIdx = fn === 'printf' ? 0 : (fn === 'snprintf' ? 2 : 1);
    const openP = m.index + m[0].length - 1;
    const closeP = matchParen(combined, openP);
    if (closeP < 0) continue;
    const rawArgs = combined.slice(openP + 1, closeP);
    const parts = [];
    let depth = 0, start = 0, quote = 0;
    for (let ci = 0; ci < rawArgs.length; ci++) {
      const ch = rawArgs.charCodeAt(ci);
      if (quote) { if (ch === 92) { ci++; continue; } if (ch === quote) quote = 0; continue; }
      if (ch === 34 || ch === 39) { quote = ch; continue; }
      if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
      if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
      if (ch === 44 && depth === 0) { parts.push(rawArgs.slice(start, ci)); start = ci + 1; }
    }
    parts.push(rawArgs.slice(start));
    if (fmtArgIdx >= parts.length) continue;
    const fmtRaw = parts[fmtArgIdx].trim();
    if (!fmtRaw.startsWith('"') || !fmtRaw.endsWith('"')) continue;
    const fmtBody = fmtRaw.slice(1, -1);
    let argCursor = fmtArgIdx + 1;
    let mod = false;
    for (let fi = 0; fi < fmtBody.length; fi++) {
      if (fmtBody[fi] !== '%') continue;
      if (fi + 1 < fmtBody.length && fmtBody[fi + 1] === '%') { fi++; continue; }
      fi++;
      while (fi < fmtBody.length && /[-+ #0'.*0-9hljztL]/.test(fmtBody[fi])) {
        if (fmtBody[fi] === '*') argCursor++;
        fi++;
      }
      if (fi < fmtBody.length) {
        if (fmtBody[fi] === 'p' && argCursor < parts.length) {
          const arg = parts[argCursor];
          const am = /^(\s*)(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
          if (am) {
            const name = am[3] || am[4];
            if (am[2] || ((ptrOrArrVars.has(name) || globalNonConstArrs.has(name) || globalConstVars.has(name)) && !voidPtrVars.has(name))) {
              parts[argCursor] = `${am[1]}(void *)${am[2] || am[4]}${am[5]}`;
              mod = true;
            }
          }
        }
        argCursor++;
      }
    }
    if (mod) {
      const rebuilt = combined.slice(0, openP + 1) + parts.join(',') + combined.slice(closeP);
      const splitIdx = rebuilt.indexOf('\n');
      if (splitIdx >= 0) {
        out[i] = setText(out[i], rebuilt.slice(0, splitIdx));
        out[i + 1] = setText(out[i + 1], rebuilt.slice(splitIdx + 1));
      }
    }
  }

  // Retype uint64 locals that exclusively hold FILE * (only when fopen/fdopen/tmpfile is present)
  if (hasFopenInLines) {
    const joined = out.map(getText).join('\n');
    const uint64DeclRe = /^(\s*)uint64\s+([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*0(?:ULL)?)?;(\s*\/\/.*)?$/;
    const retypeMap = new Map();
    for (let i = 0; i < out.length; i += 1) {
      const m = uint64DeclRe.exec(getText(out[i]));
      if (!m) continue;
      const v = m[2];
      const hasFopen = new RegExp(`\\b${v}\\s*=\\s*(?:\\(uint64\\)\\s*)?(?:fopen|fdopen|tmpfile)\\s*\\(`).test(joined);
      const hasFileCast = new RegExp(`\\(FILE\\s*\\*\\)\\s*${v}\\b`).test(joined);
      const badArith = new RegExp(`\\b${v}\\s*(?:[+\\-*/%&|^]|\\*\\s*\\)|\\+=|-=)|\\*\\([^)]+\\*\\)\\s*${v}\\b`).test(joined);
      if (hasFopen && hasFileCast && !badArith) {
        let allSafe = true;
        for (const l of out) {
          const lt = getText(l);
          const am = new RegExp(`^\\s*${v}\\s*=(?!=)\\s*(.+);`).exec(lt);
          if (am && !/^(?:\(uint64\)\s*)?(?:fopen|fdopen|tmpfile)\s*\(|^0(?:ULL)?$/.test(am[1].trim())) {
            allSafe = false; break;
          }
        }
        if (allSafe) {
          retypeMap.set(v, 'FILE *');
          out[i] = setText(out[i], `${m[1]}FILE *${v}${m[3] || ''};${m[4] || ''}`);
        }
      }
    }
    if (retypeMap.size > 0) {
      for (let i = 0; i < out.length; i += 1) {
        let s = getText(out[i]);
        const orig = s;
        for (const [v, ty] of retypeMap) {
          if (ty === 'FILE *') {
            s = s.replace(new RegExp(`(\\b${v}\\s*=\\s*)\\(uint64\\)\\s*((?:fopen|fdopen|tmpfile)\\s*\\()`, 'g'), '$1$2');
            s = s.replace(new RegExp(`\\(FILE\\s*\\*\\)\\s*${v}\\b`, 'g'), v);
          }
        }
        if (s !== orig) out[i] = setText(out[i], s);
      }
    }
  }

  // Narrow single-function uint64 locals that only ever hold & use 32-bit values,
  // fold dead SUBS stores before `if (__cc_K)`, and strip redundant 32-bit casts.
  {
    const narrowStartRe = /^(\s*)uint64(?:_t)?\s+([^;]+);(\s*\/\/.*)?$/;
    // Process each function body independently
    let fnStart = 0;
    while (fnStart < out.length) {
      let openBrace = -1;
      let fnRetIs32 = false;
      for (let i = fnStart; i < out.length; i += 1) {
        const ti = getText(out[i]);
        if (ti.trim() === '{' && (typeof out[i] === 'string' ? ti.startsWith('{') : (out[i].indent || 0) === 0)) {
          openBrace = i;
          if (i > 0) {
            const sigT = getText(out[i - 1]).trim();
            if (/^(?:static\s+)?(?:int|int32_t|uint32_t|unsigned\s+int)\s+[A-Za-z_]/.test(sigT)) fnRetIs32 = true;
          }
          break;
        }
      }
      if (openBrace < 0) break;
      let closeBrace = -1;
      for (let i = openBrace + 1; i < out.length; i += 1) {
        if (isTopClose(out[i], getText(out[i]))) { closeBrace = i; break; }
      }
      if (closeBrace < 0) break;

      // 1. Collect uint64 local declarations and per-function 32-bit vars/arrays in this function
      const u64DeclLine = new Map(); // varName -> lineIdx
      const fnVarsU32 = new Set();
      const fnVarsI32 = new Set();
      const fnTypedArrWidth = new Map(globalTypedArrWidth);
      if (openBrace > 0) {
        const sigT = getText(out[openBrace - 1]).trim();
        const sigM = /^(?:static\s+)?[A-Za-z_][A-Za-z0-9_\s*]*?\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]*)\)/.exec(sigT);
        if (sigM) {
          for (const p of sigM[1].split(',')) {
            const pm = /^(?:const\s+)?(unsigned\s+int|uint32_t|uint32|int32_t|int32|int)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(p.trim());
            if (!pm) continue;
            if (pm[1] === 'uint32_t' || pm[1] === 'uint32' || pm[1] === 'unsigned int') fnVarsU32.add(pm[2]);
            else fnVarsI32.add(pm[2]);
          }
        }
      }
      for (let i = openBrace + 1; i < closeBrace; i += 1) {
        const ti = getText(out[i]);
        if (ti.includes('[')) {
          const am = /^\s*(?:static\s+)?(?:const\s+)?(?:_Alignas\(\d+\)\s+)?(uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|int|float|double|char)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*\d+\s*\]/.exec(ti);
          if (am && elemWidthMap.has(am[1])) {
            fnTypedArrWidth.set(am[2], { elemType: am[1], width: elemWidthMap.get(am[1]) });
            continue;
          }
        }
        const dm32 = /^\s*(unsigned\s+|signed\s+)?(int|uint32_t|int32_t|uint32|int32)\s+([^;]+);/.exec(ti);
        if (dm32 && !dm32[3].includes('*') && !dm32[3].includes('[')) {
          const isU = Boolean(dm32[1] && dm32[1].trim() === 'unsigned') || dm32[2] === 'uint32_t' || dm32[2] === 'uint32';
          for (const part of dm32[3].split(',')) {
            const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (vm) {
              if (isU) fnVarsU32.add(vm[1]);
              else fnVarsI32.add(vm[1]);
            }
          }
        }
      }
      for (let i = openBrace + 1; i < closeBrace; i += 1) {
        const ti = getText(out[i]);
        const m = narrowStartRe.exec(ti);
        if (!m || m[2].includes('*') || m[2].includes('[')) continue;
        for (const part of m[2].split(',')) {
          const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$/.exec(part.trim());
          if (!vm) continue;
          const vn = vm[1];
          if (vn === 'sp' || vn === 'stack_ptr' || vn.startsWith('__hex_') || vn.startsWith('__cc_')) continue;
          if (!u64DeclLine.has(vn)) u64DeclLine.set(vn, { lineIdx: i, init: vm[2] ? vm[2].trim() : null });
        }
      }

      const isWholeExprAfterCast = (expr) => {
        const e = expr.trim();
        if (!e) return false;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) return true;
        if (/^-?(?:0x[0-9A-Fa-f]+|\d+)(?:[uU]|ULL|UL|LL|L)?$/.test(e)) return true;
        // Single balanced parenthesized group `(...)` spanning to end of expr
        let startParen = -1;
        if (e.startsWith('(')) {
          startParen = 0;
        } else {
          // Single call `fn(...)` spanning to end of expr
          const cm = /^[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(e);
          if (cm) startParen = cm[0].length - 1;
        }
        if (startParen >= 0) {
          let depth = 0;
          for (let k = startParen; k < e.length; k += 1) {
            if (e[k] === '(') depth += 1;
            else if (e[k] === ')') {
              depth -= 1;
              if (depth === 0) return k === e.length - 1;
              if (depth < 0) return false;
            }
          }
        }
        return false;
      };

      const isBounded32Rhs = (rhs) => {
        const r = rhs.trim();
        if (/^(?:0x[0-9A-Fa-f]+|\d+)(?:[uU]|ULL|UL|LL|L)?$/.test(r)) {
          try { const v = BigInt(r.replace(/[uUlL]+$/, '')); return v >= 0n && v <= 0xFFFFFFFFn; } catch { return false; }
        }
        if (/^-(?:0x[0-9A-Fa-f]+|\d+)$/.test(r)) {
          try { const v = BigInt(r); return v >= -2147483648n && v <= 2147483647n; } catch { return false; }
        }
        const castM = /^\((?:uint32_t|int32_t|int|uint16_t|int16_t|uint8_t|int8_t)\)\s*(.+)$/.exec(r);
        if (castM) return isWholeExprAfterCast(castM[1]);
        const derefM = /^\*\(\s*(?:uint32_t|int32_t|int|uint16_t|int16_t|uint8_t|int8_t)\s*\*\s*\)\s*(.+)$/.exec(r);
        if (derefM) return isWholeExprAfterCast(derefM[1]);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(r) && (fnVarsU32.has(r) || fnVarsI32.has(r))) return true;
        return false;
      };

      const promotedU32 = new Set();
      const promotedI32 = new Set();
      for (const [vn, info] of u64DeclLine) {
        if (info.init !== null && !isBounded32Rhs(info.init)) continue;
        const wordRe = new RegExp(`\\b${vn}\\b`);
        const lhsAssignRe = new RegExp(`^\\s*${vn}\\s*(=|\\+=|-=|\\*=|&=|\\|=|\\^=|<<=|>>=)(?!=)`);
        let ok = true;
        let has32Cast = false;
        let hasI32Cast = false;
        let hasU32Cast = false;
        let hasWrapArith = false;
        let hasUnsignedCmp = false;
        for (let i = openBrace + 1; i < closeBrace; i += 1) {
          if (i === info.lineIdx) continue;
          const ti = getText(out[i]);
          if (!wordRe.test(ti)) continue;
          // Reject address-taken, pointer deref, pointer cast, 64-bit shift, varargs %l
          if (new RegExp(`&\\s*${vn}\\b`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\*\\([^)]*\\*\\)[^;]*\\b${vn}\\b`).test(ti) && !new RegExp(`^\\s*${vn}\\s*=\\s*\\*\\(`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\((?:uintptr_t|intptr_t|void\\s*\\*|char\\s*\\*|const\\s+char\\s*\\*|const\\s+void\\s*\\*)\\)\\s*(?:\\(\\s*)?${vn}\\b`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\b${vn}\\s*(?:->|\\[)`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\b${vn}\\s*(?:>>|<<)\\s*(?:3[2-9]|[4-9]\\d)`).test(ti)) { ok = false; break; }
          if (/\b(?:printf|fprintf|sprintf|snprintf|scanf|sscanf)\s*\([^;]*%[^"%]*l/.test(ti)) { ok = false; break; }
          if (new RegExp(`\\b(?:int64_t|uint64|uint64_t)\\s*\\)\\s*${vn}\\b`).test(ti)) { ok = false; break; }
          if (new RegExp(`0x[0-9A-Fa-f]{9,}|\\d+ULL\\b`).test(ti) && !new RegExp(`^\\s*${vn}\\s*=\\s*0ULL\\s*;`).test(ti)) { ok = false; break; }
          if (!fnRetIs32 && new RegExp(`\\breturn\\s+${vn}\\s*;`).test(ti)) { ok = false; break; }

          const am = lhsAssignRe.exec(ti);
          if (am) {
            if (am[1] !== '=') { ok = false; break; } // compound assign on uint64 may rely on 64-bit wrap
            const eqIdx = ti.indexOf('=');
            const rhs = ti.slice(eqIdx + 1).replace(/;(\s*\/\/.*)?$/, '').trim();
            if (!isBounded32Rhs(rhs)) { ok = false; break; }
            if (rhs.includes('(uint32_t)')) { has32Cast = true; hasU32Cast = true; }
            if (rhs.includes('(int32_t)') || rhs.includes('(int)')) { has32Cast = true; hasI32Cast = true; }
            if (/[+\-*]|<</.test(rhs)) hasWrapArith = true;
          } else {
            if (new RegExp(`\\(uint32_t\\)\\s*${vn}\\b`).test(ti)) { has32Cast = true; hasU32Cast = true; }
            if (new RegExp(`\\((?:int32_t|int)\\)\\s*${vn}\\b`).test(ti)) { has32Cast = true; hasI32Cast = true; }
            if (new RegExp(`\\b${vn}\\s*[<>]=?\\s*`).test(ti) && !new RegExp(`\\(int(?:32_t)?\\)\\s*${vn}\\s*[<>]=?`).test(ti)) hasUnsignedCmp = true;
            if (new RegExp(`\\b${vn}\\s*(?:[+\\-*]|<<)`).test(ti)) hasWrapArith = true;
          }
        }
        if (ok && has32Cast) {
          if (hasI32Cast && !hasU32Cast && !hasWrapArith && !hasUnsignedCmp) {
            promotedI32.add(vn);
            fnVarsI32.add(vn);
          } else if (fnRetIs32 || !hasI32Cast) {
            promotedU32.add(vn);
            fnVarsU32.add(vn);
          }
        }
      }

      // Apply promoted uint32_t / int32_t decl splits
      if (promotedU32.size > 0 || promotedI32.size > 0) {
        const extraDecls = [];
        for (let i = openBrace + 1; i < closeBrace; i += 1) {
          const ti = getText(out[i]);
          const m = narrowStartRe.exec(ti);
          if (!m || m[2].includes('*') || m[2].includes('[')) continue;
          const parts = m[2].split(',').map((x) => x.trim()).filter(Boolean);
          const keep64 = [];
          const moveU32 = [];
          const moveI32 = [];
          for (const part of parts) {
            const vm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (vm && promotedU32.has(vm[1])) moveU32.push(part);
            else if (vm && promotedI32.has(vm[1])) moveI32.push(part);
            else keep64.push(part);
          }
          if (moveU32.length === 0 && moveI32.length === 0) continue;
          const ind = m[1];
          const cmt = m[3] || '';
          const linesHere = [];
          if (keep64.length > 0) linesHere.push(`${ind}uint64 ${keep64.join(', ')};${cmt}`);
          if (moveU32.length > 0) linesHere.push(`${ind}uint32_t ${moveU32.join(', ')};`);
          if (moveI32.length > 0) linesHere.push(`${ind}int32_t ${moveI32.join(', ')};`);
          out[i] = setText(out[i], linesHere[0]);
          for (let k = 1; k < linesHere.length; k += 1) extraDecls.push({ at: i + 1, text: linesHere[k], template: out[i] });
        }
        // Splice extra decl lines from bottom to top
        for (let k = extraDecls.length - 1; k >= 0; k -= 1) {
          const { at, text, template } = extraDecls[k];
          out.splice(at, 0, setText(template, text));
          closeBrace += 1;
        }
      }

      // 2. Strip redundant casts across this function using fnVarsU32 / fnVarsI32 / fnRetIs32
      for (let i = openBrace + 1; i < closeBrace; i += 1) {
        let s = getText(out[i]);
        const orig = s;
        if (!s || /^\s*#/.test(s)) continue;
        // Collapse nested (T)(uint32_t)x -> (T)x for 32-bit scalar T
        if (s.includes(')(uint32_t)')) {
          s = s.replace(/\((key_t|int|int32_t|uint32_t)\)\(uint32_t\)/g, '($1)');
        }
        if (fnVarsU32.size > 0 && s.includes('(uint32_t)')) {
          s = s.replace(/\(uint32_t\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[([.\-])/g, (full, v) => (fnVarsU32.has(v) ? v : full));
        }
        if (fnVarsI32.size > 0 && (s.includes('(int32_t)') || s.includes('(int)'))) {
          s = s.replace(/\((?:int32_t|int)\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[([.\-])/g, (full, v) => (fnVarsI32.has(v) ? v : full));
        }
        // Strip outer (uint32_t) on assignment to uint32_t / int32_t var
        if (s.includes('(uint32_t)')) {
          const am32 = /^(\s*([A-Za-z_][A-Za-z0-9_]*)(?:\[\d+\])?\s*=\s*)\(uint32_t\)\s*(.+);(\s*\/\/.*)?$/.exec(s);
          if (am32) {
            const lhsName = am32[2];
            const isArrElem = am32[1].includes('[');
            const okLhs = isArrElem ? (fnTypedArrWidth.get(lhsName)?.width === 4) : (fnVarsU32.has(lhsName) || fnVarsI32.has(lhsName));
            if (okLhs) {
              const rhs = am32[3].trim();
              const hasSignedOp = /\(int(?:32_t)?\)/.test(rhs) ||
                ([...fnVarsI32].some((iv) => new RegExp(`\\b${iv}\\b`).test(rhs)));
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
                s = `${am32[1]}${rhs};${am32[4] || ''}`;
              } else if (/^[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\)$/.test(rhs)) {
                s = `${am32[1]}${rhs};${am32[4] || ''}`;
              } else if (/^\([^()]+\)$/.test(rhs) && !hasSignedOp) {
                s = `${am32[1]}${rhs.slice(1, -1)};${am32[4] || ''}`;
              }
            }
          }
        }
        // Strip outer (uint32_t) on `return (uint32_t)expr;` when function returns 32-bit int
        if (fnRetIs32 && s.includes('return ') && s.includes('(uint32_t)')) {
          const rm32 = /^(\s*return\s+)\(uint32_t\)\s*(.+);(\s*\/\/.*)?$/.exec(s);
          if (rm32) {
            const rhs = rm32[2].trim();
            const hasSignedOp = /\(int(?:32_t)?\)/.test(rhs) ||
              ([...fnVarsI32].some((iv) => new RegExp(`\\b${iv}\\b`).test(rhs)));
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
              s = `${rm32[1]}${rhs};${rm32[3] || ''}`;
            } else if (/^\([^()]+\)$/.test(rhs) && !hasSignedOp) {
              s = `${rm32[1]}${rhs.slice(1, -1)};${rm32[3] || ''}`;
            }
          }
        }
        if (s !== orig) out[i] = setText(out[i], s);
      }

      // 3. Dead SUBS store elimination: `X = (uint32_t)(X - K);` right before `if ( __cc_N ) return <no X>;`
      //    when next line after the if overwrites `X = <no X>;`
      for (let i = openBrace + 1; i + 3 < closeBrace; i += 1) {
        const t0 = getText(out[i]);
        const sm = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(uint32_t\)\(\1\s*[+-]\s*[^()]+\);\s*$/.exec(t0);
        if (!sm) continue;
        const X = sm[1];
        const t1 = getText(out[i + 1]).trim();
        if (!/^if\s*\(\s*!?__cc_\d+\s*\)$/.test(t1)) continue;
        const t2 = getText(out[i + 2]).trim();
        const xWord = new RegExp(`\\b${X}\\b`);
        if (!/^return\b/.test(t2) || xWord.test(t2)) continue;
        const t3 = getText(out[i + 3]).trim();
        const ovM = new RegExp(`^${X}\\s*=(?!=)(.+);`).exec(t3);
        if (ovM && !xWord.test(ovM[1])) {
          out.splice(i, 1);
          closeBrace -= 1;
          i -= 1;
        }
      }

      fnStart = closeBrace + 1;
    }
  }

  // Prune dead `reg = (uintptr_t)&global_XXXX;` / `reg = (uint64)&global_XXXX;` left after string literal inlining
  const deadGlobRe = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\((?:uintptr_t|uint64)\)&global_[0-9A-Fa-f]+;(?:\s*\/\/.*)?$/;
  for (let i = 0; i < out.length; i += 1) {
    const m = deadGlobRe.exec(getText(out[i]));
    if (!m) continue;
    const reg = m[1];
    const regWord = new RegExp(`\\b${reg}\\b`);
    const regAssign = new RegExp(`^\\s*${reg}\\s*=(?!=)`);
    let usedBeforeKill = false;
    for (let j = i + 1; j < out.length; j += 1) {
      const tj = getText(out[j]);
      if (isTopClose(out[j], tj)) break;
      if (regAssign.test(tj)) {
        const rhs = tj.slice(tj.indexOf('=') + 1);
        if (regWord.test(rhs)) usedBeforeKill = true;
        break;
      }
      if (regWord.test(tj)) { usedBeforeKill = true; break; }
    }
    if (!usedBeforeKill) {
      out.splice(i, 1);
      i -= 1;
    }
  }
  return out;
}


function pruneUnusedStaticInlineHelpers(lines, options) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const pruned=cleanupBatchWasm(lines,15,options);
  if (pruned) return pruned;
  if (requiresNativeStyle(options)) autoWasmRequired('ida_references','hex_ida_cleanup');
  // Explicit JS mode and legacy engines retain the reference implementation.
  const texts = lines.map((x) => (typeof x === 'string' ? x : String(x?.text ?? '')));
  // Locate all `static inline ... __hex_<name>(...) { ... }` helper spans (single or multi-line)
  const helpers = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    const m = /^\s*static\s+inline\b[^;{(=]*\b(__hex_[A-Za-z0-9_]+)\s*\(/.exec(t);
    if (!m) continue;
    let depth = 0;
    let sawOpen = false;
    let sawProtoSemi = false;
    let endIdx = -1;
    let inBlockCmt = false;
    for (let j = i; j < texts.length; j++) {
      const s = texts[j];
      for (let k = 0; k < s.length; k++) {
        if (inBlockCmt) {
          if (s[k] === '*' && k + 1 < s.length && s[k + 1] === '/') { inBlockCmt = false; k++; }
          continue;
        }
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '/') break;
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '*') { inBlockCmt = true; k++; continue; }
        if (s[k] === '"' || s[k] === "'") {
          const q = s[k++];
          while (k < s.length && s[k] !== q) { if (s[k] === '\\' && k + 1 < s.length) k++; k++; }
          continue;
        }
        if (!sawOpen && s[k] === ';') { sawProtoSemi = true; break; }
        if (s[k] === '{') { depth++; sawOpen = true; }
        else if (s[k] === '}') {
          depth--;
          if (sawOpen && depth === 0) { endIdx = j; break; }
        }
      }
      if (sawProtoSemi || endIdx >= 0) break;
    }
    if (!sawProtoSemi && endIdx >= i) {
      helpers.push({ start: i, end: endIdx, name: m[1] });
      i = endIdx;
    }
  }
  if (helpers.length === 0) return lines;

  const dropped = unusedHelpersJs(texts, helpers);
  if (dropped.size === 0) return lines;

  // Also drop now-empty `#ifndef __HEX_FP_BITCAST_HELPERS ... #endif` guard block (only if a helper inside was dropped)
  for (let i = 0; i < texts.length; i++) {
    if (dropped.has(i)) continue;
    const gm = /^\s*#\s*ifndef\s+(__HEX_[A-Z0-9_]+)\s*$/.exec(texts[i]);
    if (!gm) continue;
    const macro = gm[1];
    if (i + 1 < texts.length && new RegExp(`^\\s*#\\s*define\\s+${macro}\\s*$`).test(texts[i + 1])) {
      let endGuard = -1;
      let hasLiveContent = false;
      let hadDroppedHelper = false;
      for (let j = i + 2; j < texts.length; j++) {
        if (dropped.has(j)) { hadDroppedHelper = true; continue; }
        if (/^\s*#\s*endif\b/.test(texts[j])) { endGuard = j; break; }
        if (/^\s*#\s*if/.test(texts[j])) { hasLiveContent = true; break; }
        if (texts[j].trim()) { hasLiveContent = true; break; }
      }
      if (endGuard >= 0 && !hasLiveContent && hadDroppedHelper) {
        dropped.add(i);
        dropped.add(i + 1);
        dropped.add(endGuard);
      }
    }
  }
  return lines.filter((_, idx) => !dropped.has(idx));
}

function unusedHelpersJs(texts, helpers) {
  // Pre-strip comments (// and /* ... */) while preserving string/char literals
  const strippedTexts = [];
  {
    let inBC = false;
    for (let i = 0; i < texts.length; i++) {
      const s = texts[i];
      let out = '';
      for (let k = 0; k < s.length; k++) {
        if (inBC) {
          if (s[k] === '*' && k + 1 < s.length && s[k + 1] === '/') { inBC = false; k++; }
          continue;
        }
        if (s[k] === '"' || s[k] === "'") {
          const q = s[k];
          out += q;
          k++;
          while (k < s.length && s[k] !== q) {
            if (s[k] === '\\' && k + 1 < s.length) { out += s[k] + s[k + 1]; k += 2; continue; }
            out += s[k];
            k++;
          }
          if (k < s.length) out += s[k];
          continue;
        }
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '/') break;
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '*') { out += ' '; inBC = true; k++; continue; }
        out += s[k];
      }
      strippedTexts.push(out);
    }
  }

  const dropped = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const h of helpers) {
      if (dropped.has(h.start)) continue;
      const re = new RegExp(`\\b${h.name}\\b`);
      let used = false;
      for (let i = 0; i < strippedTexts.length; i++) {
        if (i >= h.start && i <= h.end) continue;
        if (dropped.has(i)) continue;
        if (re.test(strippedTexts[i])) { used = true; break; }
      }
      if (!used) {
        for (let k = h.start; k <= h.end; k++) dropped.add(k);
        changed = true;
      }
    }
  }
  return dropped;
}

function pruneUnusedGlobalDefines(lines, options) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const pruned=cleanupBatchWasm(lines,16,options);
  if (pruned) return pruned;
  if (requiresNativeStyle(options)) autoWasmRequired('ida_references','hex_ida_cleanup');
  // Explicit JS mode and legacy engines retain the reference implementation.
  const texts = lines.map((x) => (typeof x === 'string' ? x : String(x?.text ?? '')));
  const defineIdx = [];
  for (let i = 0; i < texts.length; i++) {
    const dm = /^\s*#define\s+(global_[0-9A-Fa-f]+)\b/.exec(texts[i]);
    if (dm) defineIdx.push({ idx: i, name: dm[1] });
  }
  if (defineIdx.length === 0) return lines;
  const drop = new Set();
  for (const { idx, name } of defineIdx) {
    const re = new RegExp(`\\b${name}\\b`);
    let used = false;
    for (let i = 0; i < texts.length; i++) {
      if (i === idx) continue;
      if (re.test(texts[i])) { used = true; break; }
    }
    if (!used) drop.add(idx);
  }
  if (drop.size === 0) return lines;
  return lines.filter((_, idx) => !drop.has(idx));
}

/**
 * REG-IDA-OWN-PROTOTYPE-VOID-PTR (PR #10074 corpus regression; codefuse-arm64
 * 19099889d5a3... and 63fda1558250... `param_shmget_shmat`).
 *
 * The IR printer declares an unheadered callee by the width it observed
 * (`extern uint64_t shmat();`), while the pointer passes (ida-pointers
 * ALLOC_FUNCS / CHAR_PTR_RET_FUNCS, and their C++ twins in the WASM core) type
 * the receiving local from libc knowledge (`void *sv_56;`). The lifted
 * function then contained `sv_56 = shmat(sv_44, 0, 0);`, an int-to-pointer
 * assignment that is a constraint violation (clang: -Wint-conversion error),
 * so the whole function stopped compiling. Expected:
 * `sv_56 = (void *)(uintptr_t)shmat(sv_44, 0, 0);`, the explicit conversion of
 * the returned x0 bits that the integer prototype makes necessary.
 *
 * The pointer passes only see the function body, so the reconciliation runs
 * here, where the output's own prototypes and the body are both visible. It
 * only touches a full-statement `lhs = callee(...)` (or a pointer
 * declarator's `= callee(...)` initializer) where every top-level declaration
 * of `callee` in this output returns an integer type and every declaration of
 * `lhs` in the enclosing function is an object pointer; anything ambiguous is
 * left alone. Regression: tests/reg-ida-own-prototype-void-ptr.test.mjs.
 */
function castOwnIntegerCallsIntoPointerLocals(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const textOf = (l) => (typeof l === 'string' ? l : String(l?.text ?? ''));
  const isTopLevel = (l) => (typeof l === 'string' ? !/^\s/.test(l) : (l?.indent ?? 0) === 0);
  const INT_RET_RE = /^(?:(?:unsigned|signed)\s+)?(?:long\s+long(?:\s+int)?|long(?:\s+int)?|short(?:\s+int)?|int|char|u?int(?:8|16|32|64|ptr|max)_t|u?int(?:8|16|32|64)|size_t|ssize_t|ptrdiff_t)$|^(?:unsigned|signed)$/;
  const NOT_TYPE_START = new Set(['return', 'goto', 'case', 'default', 'else', 'do', 'if', 'while', 'for', 'switch', 'sizeof', 'break', 'continue', 'typedef']);
  const intRetFns = new Set();
  const otherRetFns = new Set();
  for (const l of lines) {
    if (!isTopLevel(l)) continue;
    const t = textOf(l).trim();
    if (!t || t[0] === '#' || /^typedef\b/.test(t) || t.includes('(*') || t.includes('( *')) continue;
    const m = /^((?:[A-Za-z_][A-Za-z0-9_]*\s+|\*\s*)+?)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(t);
    if (!m) continue;
    const ret = m[1].replace(/\b(?:extern|static|inline|__inline__|__inline|const|volatile)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!ret.includes('*') && INT_RET_RE.test(ret)) intRetFns.add(m[2]);
    else otherRetFns.add(m[2]);
  }
  for (const n of otherRetFns) intRetFns.delete(n);
  if (intRetFns.size === 0) return lines;
  const hasUintptr = lines.some((l) => /^\s*#\s*include\s*<stdint\.h>/.test(textOf(l)) || /\buintptr_t\b/.test(textOf(l)));
  const castText = hasUintptr ? '(void *)(uintptr_t)' : '(void *)';
  // Declarators of one declaration / parameter list: name -> 'ptr' | 'other'.
  const declaratorsOf = (code) => {
    const out = [];
    const body = code.replace(/;\s*(?:\/\/.*|\/\*.*\*\/)?\s*$/, '');
    if (body === code) return null;
    const segs = splitTop(body, ',');
    const first = segs[0];
    const eq0 = first.indexOf('=');
    const head = eq0 >= 0 ? first.slice(0, eq0) : first;
    const nm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)*$/.exec(head.trimEnd());
    if (!nm) return null;
    const prefix = head.slice(0, nm.index);
    const typePart = prefix.replace(/\*/g, ' ').trim();
    if (!typePart || /[^A-Za-z0-9_\s]/.test(typePart)) return null;
    if (NOT_TYPE_START.has(typePart.split(/\s+/)[0])) return null;
    const segInfo = (seg, isFirst) => {
      const eq = seg.indexOf('=');
      const d = (eq >= 0 ? seg.slice(0, eq) : seg).trim();
      const init = eq >= 0 ? seg.slice(eq + 1).trim() : null;
      if (/[(\[]/.test(d)) return { name: null, kind: 'other', init };
      const dm = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(d);
      if (!dm) return { name: null, kind: 'other', init };
      const stars = isFirst ? /\*\s*(?:const\s*)?$/.test(prefix) : /^\s*\*/.test(d);
      return { name: dm[1], kind: stars ? 'ptr' : 'other', init };
    };
    for (let i = 0; i < segs.length; i++) out.push(segInfo(segs[i], i === 0));
    return out;
  };
  const wrapCall = (rhs) => {
    const cm = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhs);
    if (!cm || !intRetFns.has(cm[1])) return null;
    const close = matchParen(rhs, cm[0].length - 1);
    if (close !== rhs.length - 1) return null;
    return `${castText}${rhs}`;
  };
  let out = null;
  const n = lines.length;
  for (let i = 0; i < n; i++) {
    // A function body: a top-level `{` (Allman) or a top-level line ending in `{`.
    const t0 = textOf(lines[i]).trim();
    if (!isTopLevel(lines[i]) || !t0.endsWith('{') || t0.startsWith('#') || /^(?:typedef|struct|union|enum)\b/.test(t0)) continue;
    const sigText = t0 === '{' ? (i > 0 ? textOf(lines[i - 1]).trim() : '') : t0.slice(0, -1).trim();
    if (!/\)\s*$/.test(sigText)) continue;
    let end = -1;
    for (let j = i + 1; j < n; j++) {
      if (isTopLevel(lines[j]) && /^\}/.test(textOf(lines[j]).trim())) { end = j; break; }
    }
    if (end < 0) break;
    const kinds = new Map();
    const note = (name, kind) => {
      if (!name) return;
      const prev = kinds.get(name);
      kinds.set(name, prev && prev !== kind ? 'ambiguous' : kind);
    };
    const lp = sigText.indexOf('(');
    if (lp >= 0) {
      const params = sigText.slice(lp + 1, sigText.lastIndexOf(')'));
      for (const p of splitTop(params, ',')) {
        const d = declaratorsOf(`${p.trim()};`);
        if (d && d.length === 1) note(d[0].name, d[0].kind);
      }
    }
    const declsByLine = new Map();
    for (let j = i + 1; j < end; j++) {
      const d = declaratorsOf(textOf(lines[j]).trim());
      if (!d) continue;
      declsByLine.set(j, d);
      for (const x of d) note(x.name, x.kind);
    }
    for (let j = i + 1; j < end; j++) {
      const l = lines[j];
      const text = textOf(l);
      const lead = text.slice(0, text.length - text.trimStart().length);
      const body = text.trim();
      let next = null;
      const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?!=)/.exec(body);
      const semi = /;\s*(?:\/\/.*|\/\*.*\*\/)?\s*$/.exec(body);
      if (am && semi && kinds.get(am[1]) === 'ptr' && !declsByLine.has(j)) {
        const rhs = body.slice(am[0].length, semi.index).trim();
        const wrapped = wrapCall(rhs);
        if (wrapped) next = `${lead}${body.slice(0, am[0].length)}${wrapped}${body.slice(semi.index)}`;
      } else if (declsByLine.has(j) && semi) {
        const d = declsByLine.get(j);
        if (d.length === 1 && d[0].kind === 'ptr' && kinds.get(d[0].name) === 'ptr' && d[0].init) {
          const eq = body.indexOf('=');
          const rhs = body.slice(eq + 1, semi.index).trim();
          const wrapped = wrapCall(rhs);
          if (wrapped) next = `${lead}${body.slice(0, eq + 1)} ${wrapped}${body.slice(semi.index)}`;
        }
      }
      if (next === null || next === text) continue;
      if (!out) out = lines.slice();
      out[j] = typeof l === 'string' ? next : { ...l, text: typeof l?.text === 'string' && !/^\s/.test(l.text) ? next.trimStart() : next };
    }
    i = end;
  }
  return out ?? lines;
}

function ensureStringHeaderForMemset(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const usesObj = lines.some((x) => x !== null && typeof x === 'object');
  const texts = lines.map((x) => (typeof x === 'string' ? x : String(x?.text ?? '')));
  const usedMemFns = [];
  for (const fn of ['memset', 'memcpy', 'memmove']) {
    const fnRe = new RegExp(`\\b${fn}\\s*\\(`);
    if (texts.some((t) => fnRe.test(t) && !/^\s*(?:extern\b|void\s*\*\s*(?:memset|memcpy|memmove)\s*\()/.test(t))) {
      usedMemFns.push(fn);
    }
  }
  if (usedMemFns.length === 0) return lines;
  if (texts.some((t) => /^\s*#\s*include\s*<string\.h>/.test(t))) return lines;
  const allPrototyped = usedMemFns.every((fn) => {
    const protoRe = new RegExp(`\\b${fn}\\s*\\([^)]*\\)\\s*;`);
    return texts.some((t) => /^\s*(?:extern\b|void\b)/.test(t) && protoRe.test(t));
  });
  if (allPrototyped) return lines;
  let insertAt = 0;
  for (let i = 0; i < texts.length; i++) {
    if (/^\s*#\s*include\b/.test(texts[i])) insertAt = i + 1;
  }
  const incLine = usesObj ? { kind: 'decl', indent: 0, text: '#include <string.h>', row: null, addr: null, note: null } : '#include <string.h>';
  const out = lines.slice();
  out.splice(insertAt, 0, incLine);
  return out;
}

/** Clean up lifted C before the engine checks the complete translation unit. */
export function cleanupReexecutableLines(lines, options = {}, bufferPass = null) {
  if (!lines.length) return lines;
  if (requiresNativeStyle(options)) {
    const batch=cleanupBatchWasm(lines,bufferPass?21:20,options);
    if (batch) {
      if (bufferPass) bufferPass.applied=true;
      return batch;
    }
    // A very large unit can fit as individual Wasm passes but exceed
    // the combined arena. The split path still requires every native pass.
  }
  const native=cleanupBatchWasm(lines,12,options);
  if (!native && requiresNativeStyle(options)) autoWasmRequired('ida_types','hex_ida_cleanup');
  const cleaned=native ?? cleanupReexecutableCasts(
    foldDwarfPtrParamShadows(foldDeadParamAliasDecls(inlineRoStringGlobalDefines(lines))),
  );
  if (!cleaned.length) return cleaned;
  const finalLines = pruneUnusedGlobalDefines(
    pruneUnusedStaticInlineHelpers(
      cleaned, options,
    ), options,
  );
  if (!finalLines.length) return finalLines;
  const finished=cleanupBatchWasm(finalLines,bufferPass?13:3,options);
  if (finished) {
    if (bufferPass) bufferPass.applied=true;
    return finished;
  }
  if (requiresNativeStyle(options)) autoWasmRequired('ida_types','hex_ida_cleanup');
  return ensureStringHeaderForMemset(castOwnIntegerCallsIntoPointerLocals(finalLines));
}
