// @ts-check
/**
 * JS-like reading aid for one displayed C line. Never fed to the decompiler,
 * a compiler, or the default C clipboard. Keep one row per source row, including braces.
 * Recognise complete constructs only. In particular, *p + n and *(p + n)
 * must never turn into the same memory access.
 */
const ID = '[A-Za-z_]\\w*';
const SUFFIX = '(?:[uU](?:ll|LL|[lL])?|(?:ll|LL|[lL])[uU]?)?';
const ATOM = `(?:${ID}|(?:0[xX][\\da-fA-F]+|\\d+)${SUFFIX})`;
const INTEGER = '(?:u?int(?:8|16|32|64|128)(?:_t)?|(?:unsigned |signed )?(?:int|short|__int(?:8|16|32|64|128)))';
const TYPE = `(?:${INTEGER}|float|double|char|bool|void|size_t|uintptr_t|intptr_t)`;
// REG-READER-SCOPE (#10286, pseudocode-light-view.test.mjs): int(*p)
// declares a pointer. Neither that nor sizeof *p reads memory at runtime.
// Keep declaration-only aliases out of calls, without extending the cast grammar.
const NON_VALUE = new RegExp(`^(?:${TYPE}|ssize_t|ptrdiff_t|va_list|FILE|_[A-Z]*WORD|[DQ]?WORD|_?BYTE|_?BOOL|_UNKNOWN|PVOID|LPVOID|HANDLE|signed|unsigned|long|_Bool|sizeof|_Alignof|alignof|typeof|decltype|noexcept|typeid|__(?:typeof|alignof)(?:__)?)$`);
const NAMED = new RegExp(`^(${TYPE})(?:\\s*(\\*)\\s*|\\s+)(${ID})$`);
const CAST_ATOM = new RegExp(`^\\((${INTEGER})\\)\\s*(${ATOM})$`);
const PTR = `(?:const )?${TYPE}\\s*\\*`;
const ARG = new RegExp(`^(?:\\((${INTEGER}|${PTR})\\)\\s*)?(${ATOM})$`);
const OP = '<<|>>|&&|\\|\\||[<>!=]=|[<>+*/%&|^-]';
const TOKEN = new RegExp(`\\s*(?:\\((${INTEGER})\\)|(${ATOM})|(${OP})|[()~!?:])`, 'y');
const COMPARE = new RegExp(`^(.+?)([<>!=]=|[<>])\\s*(${ATOM})$`);
const CALL = new RegExp(`^(${ID})\\((.*)\\)$`);
const LIST = new RegExp(`^(${TYPE})(?=\\s|\\*)(.+,.+)$`);
const ITEM = new RegExp(`^(\\*)?\\s*(${ID})(?:\\s*=\\s*(.+))?$`);
const SIMPLE = new RegExp(`^(${ATOM})(?:\\s*([+-])\\s*(${ATOM}))?$`);
const OFFSET = new RegExp(`^\\((${INTEGER})\\)\\s*(${ID})\\s*([+-])\\s*(${ATOM})$`);
const DIRECT = new RegExp(`^\\*\\s*(${ID})$`);
const INDIRECT = new RegExp(`^\\*\\s*\\((${INTEGER}|_(?:BYTE|WORD|DWORD|QWORD|OWORD))\\s*\\*\\)\\s*(.+)$`);
const ASSIGN = new RegExp(`^(${ID})\\s*=(?!=)\\s*(.+)$`);
const GROUP = new RegExp(`^(${TYPE})\\s+(${ID}(?:\\s*,\\s*${ID})+)$`);

function typeName(type) {
  return type.replace(/(\d)_t$/, '$1').replace(/^unsigned /, 'u').replace(/^signed /, '')
    .replace('__', '').replace(/^(u?)int$/, '$1int32').replace(/^(u?)short$/, '$1int16');
}

function named(text, parameter = false) {
  const match = NAMED.exec(text.trim());
  if (!match) return null;
  const [, type, pointer, name] = match;
  if (type === 'void' && !pointer && parameter) return null;
  const label = pointer ? `Pointer<${typeName(type)}>` : typeName(type);
  return { name, label, typed: `${name}: ${label}` };
}

function signature(code) {
  const match = /^([^()]+)\(([^()]*)\)(\s*\{)?$/.exec(code);
  if (!match) return null;
  const fn = named(match[1]);
  if (!fn) return null;
  const params = match[2].trim();
  const args = !params || params === 'void' ? [] : params.split(',').map(p => named(p, true));
  if (args.some(arg => !arg)) return null;
  return `function ${fn.name}(${args.map(arg => arg.typed).join(', ')}): ${fn.label}${match[3] ? ' {' : ''}`;
}

function address(raw) {
  const expr = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1).trim() : raw;
  const offset = OFFSET.exec(expr);
  if (offset && raw !== expr) return `${typeName(offset[1])}(${offset[2]}) ${offset[3]} ${offset[4]}`;
  const cast = CAST_ATOM.exec(expr);
  if (cast) return `${typeName(cast[1])}(${cast[2]})`;
  const simple = SIMPLE.exec(expr);
  if (!simple || (simple[2] && raw === expr)) return null;
  return simple[2] ? `${simple[1]} ${simple[2]} ${simple[3]}` : expr;
}

function access(expr, value = null) {
  const direct = DIRECT.exec(expr);
  const typed = !direct && INDIRECT.exec(expr);
  if (!direct && !typed) return null;
  const addr = direct ? direct[1] : address(typed[2]);
  if (!addr) return null;
  // REG-READER-WIDTH (tests/ui/pseudocode-light-view.test.mjs): _QWORD
  // denotes a size only. readQword leaves its signedness unspecified.
  const type = typed ? typeName(typed[1]).replace(/^_([A-Z]+)$/, (_, size) => size.toLowerCase()) : '';
  const suffix = type.charAt(0).toUpperCase() + type.slice(1);
  return value === null ? `memory.read${suffix}(${addr})` : `memory.write${suffix}(${addr}, ${value})`;
}

function argument(expr) {
  const arg = ARG.exec(expr);
  if (!arg) return null;
  const [, cast, value] = arg;
  if (!cast) return value;
  if (!cast.endsWith('*')) return `${typeName(cast)}(${value})`;
  const base = cast.slice(0, -1).trimEnd();
  const pointee = base.startsWith('const ') ? 'const ' + typeName(base.slice(6)) : typeName(base);
  return `Pointer<${pointee}>(${value})`;
}

// REG-READER-CAST / REG-READER-NESTED (tests/ui/pseudocode-light-view.test.mjs): in
// (uint64_t)(a - 1u) * b the cast ends at the matching ')'. Only change
// notation, in source order. Keep every grouping, operator and suffix.
// Reject the whole expression on a call, subscript, update or comma.
function arithmetic(expr) {
  // REG-READER-SCOPE: Box<Wrap<int>>(x) is not a comparison and shift.
  // In (int)(T)*p, T could be a typedef, so the cast's extent is unclear.
  if (/\+\+|--|\w\s*<(?![<=]).*>\s*\(|\(\s*[A-Za-z_]\w*\s*\)\s*[*+&-]/.test(expr)) return null;
  const choices = [0];
  let result = '', pending = '', needValue = true;
  for (let pos = 0; pos < expr.length;) {
    TOKEN.lastIndex = pos;
    const token = TOKEN.exec(expr);
    if (!token) return null;
    pos = TOKEN.lastIndex;
    const [, cast, atom, binary] = token;
    const op = token[0].trimStart();
    if (needValue) {
      if (cast && !pending) {
        pending = typeName(cast);
        continue;
      }
      if (atom) {
        if (NON_VALUE.test(atom)) return null;
        result += pending ? `${pending}(${atom})` : atom;
        needValue = false;
      } else if (op === '(') {
        result += pending + '(';
        choices.push(0);
      } else if (!pending && (op === '!' || op === '~' || op === '-' && !result.endsWith('-'))) {
        result += op;
      } else return null;
      pending = '';
    } else if (op === ')') {
      if (choices.length === 1 || choices.pop()) return null;
      result += ')';
    } else {
      // A ':' outside the parentheses cannot complete (a ? x).
      if (op === '?') choices[choices.length - 1]++;
      else if (op === ':' && choices.at(-1)) choices[choices.length - 1]--;
      else if (!binary) return null;
      result += ` ${op} `;
      needValue = true;
    }
  }
  return !needValue && choices.length === 1 && !choices[0] ? result : null;
}

// REG-READER-OPERANDS / REG-READER-WIDTH (tests/ui/pseudocode-light-view.test.mjs):
// Only a complete list of atoms with optional casts, or one read as in
// __cxa_finalize(*(_QWORD *)p). The renderer tracks one synthetic memory
// token per row. Keep foo(*p, *q) and mix(a, (b, c)) in C.
function simpleCall(expr) {
  const call = CALL.exec(expr);
  // sizeof((uint8_t)x,y) and return(x,y) contain a comma expression,
  // not two arguments. Require an adjacent call parenthesis as in the printer.
  if (!call || NON_VALUE.test(call[1]) || /^(?:if|while|switch|return)$/.test(call[1])) return null;
  const read = access(call[2].trim());
  if (read) return `${call[1]}(${read})`;
  const args = [];
  for (const part of call[2].split(',')) {
    const arg = argument(part.trim());
    if (!arg) return null;
    args.push(arg);
  }
  return `${call[1]}(${args.join(', ')})`;
}

function valueExpr(expr) {
  // REG-READER-WIDTH / REG-READER-NESTED: *p != 0 tests a single read.
  // *p + 1 != 0 must not move the addition inside the address.
  const cmp = COMPARE.exec(expr);
  if (cmp) {
    const left = cmp[1].trimEnd();
    const lhs = access(left) ?? argument(left) ?? simpleCall(left);
    if (lhs) return `${lhs} ${cmp[2]} ${cmp[3]}`;
  }
  return argument(expr) ?? access(expr) ?? simpleCall(expr) ?? arithmetic(expr);
}

// REG-READER-GROUP-INIT (tests/ui/pseudocode-light-view.test.mjs): in
// unsigned int res, t1, v1 = 0 only v1 is initialized. Group just the
// leading bare names. Check the star on each name so int *p, n stays C.
function localList(body) {
  const list = LIST.exec(body);
  if (!list) return null;
  const names = [], initialized = [];
  let pointer;
  for (const part of list[2].split(',')) {
    const item = ITEM.exec(part.trim());
    if (!item) return null;
    const [, star, name, init] = item;
    if (pointer !== undefined && pointer !== Boolean(star)) return null;
    pointer = Boolean(star);
    if (init) {
      const value = argument(init);
      if (!value) return null;
      initialized.push({ name, value });
    } else if (initialized.length) return null;
    else names.push(name);
  }
  if (list[1] === 'void' && !pointer) return null;
  const type = typeName(list[1]);
  const label = pointer ? `Pointer<${type}>` : type;
  const bare = names.length >= 3 || names.length === 2 && initialized.length
    ? [`(${names.join(', ')}): ${label}`] : names.map(name => `${name}: ${label}`);
  const fields = initialized.map(({ name, value }) => `${name}: ${label} = ${value}`);
  return `let ${bare.concat(fields).join(', ')};`;
}

function statement(code) {
  const test = /^(if|while|else if)\s*\((.+)\)(\s*\{)?$/.exec(code);
  if (test) {
    const expr = test[2].trim();
    const value = valueExpr(expr);
    if (value) return `${test[1]} (${value})${test[3] ? ' {' : ''}`;
    return null;
  }
  if (!code.endsWith(';')) return null;
  const body = code.slice(0, -1);
  if (body.includes(';')) return null;
  const ret = /^return\s+(.+)$/.exec(body);
  if (ret) return `return ${valueExpr(ret[1]) ?? ret[1]};`;
  const assignment = ASSIGN.exec(body);
  if (assignment) return `${assignment[1]} = ${valueExpr(assignment[2]) ?? assignment[2]};`;
  // REG-READER-STORE: memory.write(p, x, y) would misrepresent a comma
  // expression. Do not turn comparisons, compound stores or calls into writes.
  const store = /^([*][^=]+?)\s*=\s*([^=,]+)$/.exec(body);
  if (store && (SIMPLE.test(store[2]) || CAST_ATOM.test(store[2]))) {
    const call = access(store[1].trim(), valueExpr(store[2]) ?? store[2]);
    if (call) return call + ';';
  }
  const call = simpleCall(body);
  if (call) return call + ';';
  const array = fixedArray(body);
  if (array) return 'let ' + array + ';';
  if (body.includes(',')) {
    const list = localList(body);
    if (list) return list;
  }
  const init = body.indexOf('=');
  const decl = named(init < 0 ? body : body.slice(0, init));
  if (!decl || decl.label === 'void') return null;
  if (init < 0) return `let ${decl.typed};`;
  const value = body.slice(init + 1).trim();
  if (!value || value.startsWith('=')) return null;
  const rhs = value.includes(',') ? simpleCall(value) : valueExpr(value) ?? value;
  return rhs ? `let ${decl.typed} = ${rhs};` : null;
}

export function readingLine(content, isSignature = false) {
  if (!content || content.length > 1024 || /["'\\\r\n]/.test(content)) return content;
  // REG-READER-TYPES: keep the printer's uncertainty marker verbatim in
  // front of function sub_10056AB64. Other block comments still veto edits.
  const marker = isSignature && /^\s*\/\* unresolved GP\/FP return \*\/\s+/.exec(content);
  const start = marker ? marker[0].length : content.search(/\S/);
  if (start < 0 || /\/\*|\*\//.test(content.slice(start))) return content;
  const comment = content.indexOf('//');
  const code = content.slice(start, comment < 0 ? undefined : comment).trimEnd();
  if (!code) return content;
  const result = isSignature ? signature(code) : statement(code);
  return result == null ? content : content.slice(0, start) + result + content.slice(start + code.length);
}

// REG-FRAME-FIELD-TYPES (tests/ui/pseudocode-quiet.test.mjs): sub_1009CBEC4 of bainary-test holds
// `unsigned __int64 * local_c8;` and `unsigned int local_d8;`, so none of its 20
// field rows was recognised. A frame may hold any scalar, vector or pointer the
// engine prints. The reading mode cannot spell all of these; it keeps C there.
const ANY_FRAME_FIELD = /^(?:(?:unsigned |signed )?(?:__int(?:8|16|32|64|128)|int|char|short)|u?int(?:8|16|32|64)_t|float|double|bool|_Bool|void(?= ?\*)|hex_vec128_t) ?(?:\* ?)*(?:(?<=[ *])local_[a-fA-F0-9]+|(?<=[ *])gap_[a-fA-F0-9]+|(?<=[ *])saved_(?:regs|[xdvq]\d+))(?:\[\d+\]|(?:, \**(?:local_[a-fA-F0-9]+|saved_[xdvq]\d+))*);$/;
export function stackFrameEnd(at, start, anyType = false) {
  if (at(start) !== 'struct stack_frame {') return start;
  let i = start + 1;
  while (ANY_FRAME_FIELD.test(at(i))) {
    // REG-READER-FRAME / REG-READER-TYPES (tests/ui/pseudocode-light-view.test.mjs):
    // local_c8: Pointer<uint64> is safe alone. Keep the entire frame in C
    // for int *local_c8, local_d8 or a VLA local_40[fn()] to avoid guessing.
    if (!anyType && !frameFields(at(i))) return start;
    i++;
  }
  return i > start + 1 && at(i) === '} frame;' ? i + 1 : start;
}

function fixedArray(body) {
  const match = /^(.+)\[(0[xX][\da-fA-F]+|\d+)\]$/.exec(body);
  if (!match) return null;
  const decl = named(match[1]);
  return decl && decl.label !== 'void' ? `${decl.typed}[${match[2]}]` : null;
}

function frameFields(line) {
  const body = line.slice(0, -1);
  const group = GROUP.exec(body);
  if (group) return group[2].split(',').map(v => v.trim() + ': ' + typeName(group[1])).join('; ');
  return fixedArray(body) ?? named(body)?.typed;
}

// Render in source order, keeping one output row per original row. Each
// clipboard pass gets its own cursor so it cannot disturb a pending paint.
export function createReadingProjector(at) {
  let frameEnd = -1;
  let keepFrame = false;
  return (content, index, isSig) => {
    const trimmed = content.trim();
    // Leave every field in C when even one field is ambiguous.
    if (keepFrame) {
      if (trimmed === '} frame;') keepFrame = false;
      return content;
    }
    if (trimmed === 'struct stack_frame {') {
      frameEnd = stackFrameEnd(at, index);
      if (frameEnd > index) return content.replace(trimmed, 'type stack_frame = {');
      keepFrame = true;
      return content;
    } else if (index < frameEnd) {
      if (index === frameEnd - 1) return content.replace(trimmed, '}; let frame: stack_frame;');
      const fields = frameFields(trimmed);
      return fields ? content.replace(trimmed, fields + ';') : content;
    }
    return readingLine(content, isSig);
  };
}
