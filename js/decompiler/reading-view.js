// @ts-check
/**
 * JS-like reading aid for one displayed C line. Never fed to the decompiler,
 * a compiler, or the default C clipboard. Keep one row per source row, including braces.
 * Recognise complete constructs only. In particular, *p + n and *(p + n)
 * must never turn into the same memory access.
 */
const ID = '[A-Za-z_]\\w*';
const ATOM = `(?:${ID}|0[xX][\\da-fA-F]+|\\d+)`;
const INTEGER = '(?:u?int(?:8|16|32|64)(?:_t)?|(?:unsigned |signed )?(?:int|short|__int(?:8|16|32|64)))';
const TYPE = `(?:${INTEGER}|float|double|char|bool|void|size_t|uintptr_t|intptr_t)`;
const NAMED = new RegExp(`^(${TYPE})(?:\\s*(\\*)\\s*|\\s+)(${ID})$`);
const CAST_ATOM = new RegExp(`^\\((${INTEGER})\\)\\s*(${ATOM})$`);
const BINARY_CAST = new RegExp(`^\\((${INTEGER})\\)\\s*(${ATOM})\\s*(<<|>>|[<>!=]=|[<>+*/%&|^-])\\s*(${ATOM})$`);
const SIMPLE = new RegExp(`^(${ATOM})(?:\\s*([+-])\\s*(${ATOM}))?$`);
const OFFSET = new RegExp(`^\\((${INTEGER})\\)\\s*(${ID})\\s*([+-])\\s*(${ATOM})$`);
const DIRECT = new RegExp(`^\\*\\s*(${ID})$`);
const INDIRECT = new RegExp(`^\\*\\s*\\((${INTEGER})\\s*\\*\\)\\s*(.+)$`);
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
  return `function ${fn.name}(${args.map(arg => arg.typed).join(', ')}): ${fn.label}${match[3] || ''}`;
}

function address(raw) {
  const expr = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1).trim() : raw;
  const offset = OFFSET.exec(expr);
  if (offset && raw !== expr) return `${typeName(offset[1])}(${offset[2]}) ${offset[3]} ${offset[4]}`;
  const cast = CAST_ATOM.exec(expr);
  if (cast) return `${typeName(cast[1])}(${cast[2]})`;
  const simple = SIMPLE.exec(expr);
  if (!simple || (simple[2] && raw === expr)) return null;
  return expr;
}

function access(expr, value = null) {
  const direct = DIRECT.exec(expr);
  const typed = !direct && INDIRECT.exec(expr);
  if (!direct && !typed) return null;
  const addr = direct ? direct[1] : address(typed[2]);
  if (!addr) return null;
  const type = typed ? typeName(typed[1]) : '';
  const suffix = type.charAt(0).toUpperCase() + type.slice(1);
  return value === null ? `memory.read${suffix}(${addr})` : `memory.write${suffix}(${addr}, ${value})`;
}

function valueExpr(expr) {
  // REG-READER-CAST: (uint32_t)x << n converts x before the shift.
  // Never pull a call, subscript or postfix increment through the conversion.
  const binary = BINARY_CAST.exec(expr);
  if (binary) return `${typeName(binary[1])}(${binary[2]}) ${binary[3]} ${binary[4]}`;
  const cast = CAST_ATOM.exec(expr);
  if (cast) return `${typeName(cast[1])}(${cast[2]})`;
  return access(expr) ?? expr;
}

function statement(code) {
  const test = /^(if|while|else if)\s*\((.+)\)(\s*\{)?$/.exec(code);
  if (test) {
    const expr = test[2].trim();
    const value = valueExpr(expr);
    if (value !== expr) return `${test[1]} (${value})${test[3] || ''}`;
    return null;
  }
  if (!code.endsWith(';')) return null;
  const body = code.slice(0, -1);
  if (body.includes(';')) return null;
  const ret = /^return\s+(.+)$/.exec(body);
  if (ret) return `return ${valueExpr(ret[1])};`;
  const assignment = ASSIGN.exec(body);
  if (assignment) return `${assignment[1]} = ${valueExpr(assignment[2])};`;
  // REG-READER-STORE: memory.write(p, x, y) would misrepresent a comma
  // expression. Do not turn comparisons, compound stores or calls into writes.
  const store = /^([*][^=]+?)\s*=\s*([^=,]+)$/.exec(body);
  if (store && SIMPLE.test(store[2])) {
    const call = access(store[1].trim(), store[2]);
    if (call) return call + ';';
  }
  const array = fixedArray(body);
  if (array) return 'let ' + array + ';';
  const group = GROUP.exec(body);
  if (group) return 'let ' + group[2].split(',').map(v => v.trim() + ': ' + typeName(group[1])).join(', ') + ';';
  const init = body.indexOf('=');
  const decl = named(init < 0 ? body : body.slice(0, init));
  if (!decl || decl.label === 'void') return null;
  if (init < 0) return `let ${decl.typed};`;
  const value = body.slice(init + 1).trim();
  if (!value || value.includes(',') || value.startsWith('=')) return null;
  return `let ${decl.typed} = ${valueExpr(value)};`;
}

export function readingLine(content, isSignature = false) {
  if (!content || content.length > 1024 || /["'\\\r\n]|\/\*|\*\//.test(content)) return content;
  const start = content.search(/\S/);
  if (start < 0) return content;
  const comment = content.indexOf('//');
  const code = content.slice(start, comment < 0 ? undefined : comment).trimEnd();
  if (!code) return content;
  const result = isSignature ? signature(code) : statement(code);
  return result == null ? content : content.slice(0, start) + result + content.slice(start + code.length);
}

// REG-READER-FRAME (tests/ui/pseudocode-light-view.test.mjs): only the
// generated fixed layout qualifies. A VLA such as local_40[fn()] can have
// effects, so never translate or fold a partial match.
const FRAME_FIELD = /^(?:u?int(?:8|16|32|64)_t|(?:unsigned )?__int(?:8|16|32|64)) (?:local_[a-fA-F0-9]+|gap_[a-fA-F0-9]+|saved_regs|saved_x\d+)(?:\[\d+\]|(?:, (?:local_[a-fA-F0-9]+|saved_x\d+))*);$/;
// REG-FRAME-FIELD-TYPES (same test file): sub_1009CBEC4 of bainary-test holds
// `unsigned __int64 * local_c8;` and `unsigned int local_d8;`, so none of its 20
// field rows was recognised. A frame may hold any scalar, vector or pointer the
// engine prints. The reading mode cannot spell all of these; it keeps C there.
const ANY_FRAME_FIELD = /^(?:(?:unsigned |signed )?(?:__int(?:8|16|32|64|128)|int|char|short)|u?int(?:8|16|32|64)_t|float|double|bool|_Bool|void(?= ?\*)|hex_vec128_t) ?(?:\* ?)*(?:(?<=[ *])local_[a-fA-F0-9]+|(?<=[ *])gap_[a-fA-F0-9]+|(?<=[ *])saved_(?:regs|[xdvq]\d+))(?:\[\d+\]|(?:, \**(?:local_[a-fA-F0-9]+|saved_[xdvq]\d+))*);$/;
export function stackFrameEnd(at, start, anyType = false) {
  if (at(start) !== 'struct stack_frame {') return start;
  const field = anyType ? ANY_FRAME_FIELD : FRAME_FIELD;
  let i = start + 1;
  while (field.test(at(i))) i++;
  return i > start + 1 && at(i) === '} frame;' ? i + 1 : start;
}

function fixedArray(body) {
  const match = /^(.+)\[(0[xX][\da-fA-F]+|\d+)\]$/.exec(body);
  if (!match) return null;
  const decl = named(match[1]);
  return decl && decl.label !== 'void' ? `${decl.typed}[${match[2]}]` : null;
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
      const body = trimmed.slice(0, -1);
      const group = GROUP.exec(body);
      const fields = group
        ? group[2].split(',').map(v => v.trim() + ': ' + typeName(group[1])).join('; ')
        : fixedArray(body) ?? named(body)?.typed;
      return fields ? content.replace(trimmed, fields + ';') : content;
    }
    return readingLine(content, isSig);
  };
}
