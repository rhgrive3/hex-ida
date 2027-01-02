#include "hex_bridge_phase1.hpp"
#include "arm64_insn_bits.hpp"
#include "../decompiler/ida_style_common.hpp"

namespace {

inline uint32_t read_u32_le(const uint8_t* p, uint32_t off) noexcept {
  return static_cast<uint32_t>(p[off])
       | (static_cast<uint32_t>(p[off + 1u]) << 8)
       | (static_cast<uint32_t>(p[off + 2u]) << 16)
       | (static_cast<uint32_t>(p[off + 3u]) << 24);
}

inline bool is_ascii_ws(char c) noexcept {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}

inline bool is_ascii_digit(char c) noexcept {
  return c >= '0' && c <= '9';
}

inline bool is_ascii_alpha(char c) noexcept {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

inline bool is_ident_start(char c) noexcept {
  return is_ascii_alpha(c) || c == '_';
}

inline bool is_ident_char(char c) noexcept {
  return is_ident_start(c) || is_ascii_digit(c);
}

inline char to_lower_ascii(char c) noexcept {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

inline bool eq_bytes(const char* a, uint32_t alen, const char* b, uint32_t blen) noexcept {
  if (alen != blen) return false;
  for (uint32_t i = 0; i < alen; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

inline bool eq_lit(const char* a, uint32_t alen, const char* lit) noexcept {
  uint32_t i = 0;
  while (lit[i] != '\0') {
    if (i >= alen || a[i] != lit[i]) return false;
    ++i;
  }
  return i == alen;
}

inline bool eq_lit_icase(const char* a, uint32_t alen, const char* lit) noexcept {
  uint32_t i = 0;
  while (lit[i] != '\0') {
    if (i >= alen || to_lower_ascii(a[i]) != to_lower_ascii(lit[i])) return false;
    ++i;
  }
  return i == alen;
}

inline bool starts_with_lit(const char* a, uint32_t alen, const char* lit) noexcept {
  uint32_t i = 0;
  while (lit[i] != '\0') {
    if (i >= alen || a[i] != lit[i]) return false;
    ++i;
  }
  return true;
}

inline bool starts_with_lit_icase(const char* a, uint32_t alen, const char* lit) noexcept {
  uint32_t i = 0;
  while (lit[i] != '\0') {
    if (i >= alen || to_lower_ascii(a[i]) != to_lower_ascii(lit[i])) return false;
    ++i;
  }
  return true;
}

inline void trim_span(const char* s, uint32_t& lo, uint32_t& hi) noexcept {
  while (lo < hi && is_ascii_ws(s[lo])) ++lo;
  while (hi > lo && is_ascii_ws(s[hi - 1u])) --hi;
}

void skip_caller_trivia(const char* s, uint32_t len, uint32_t& i) noexcept {
  while (i < len) {
    if (is_ascii_ws(s[i])) { ++i; continue; }
    if (i + 1u >= len || s[i] != '/' || s[i + 1u] != '*') break;
    i += 2u;
    while (i + 1u < len && !(s[i] == '*' && s[i + 1u] == '/')) ++i;
    if (i + 1u >= len) { i = len; break; }
    i += 2u;
  }
}

// #10201 (part3-c2.test.mjs): x2 = ({ x0 = a1; 3; }) evaluates
// the body, while x2 = a1 && ({ ... }) may skip every write. Only
// propagate through the direct assignment form emitted by this pass.
bool direct_statement_expr(const char* s, uint32_t len) noexcept {
  if (!len || !is_ident_start(s[0])) return false;
  uint32_t i = 1;
  while (i < len && is_ident_char(s[i])) ++i;
  skip_caller_trivia(s, len, i);
  if (i >= len || s[i++] != '=') return false;
  skip_caller_trivia(s, len, i);
  return i + 1u == len && s[i] == '(';
}

// A label starts a new incoming path even when a statement follows it
// on the same line. The scanner supplies the text before the colon.
bool is_label_name(const char* s, uint32_t len) noexcept {
  if (!len || !is_ident_start(s[0])) return false;
  if (len > 4u && starts_with_lit(s, len, "case") && !is_ident_char(s[4])) return true;
  for (uint32_t i = 1u; i < len; ++i) {
    if (!is_ident_char(s[i])) return false;
  }
  return true;
}

// #10201: a full 16-line window can start inside /* notes. In that case
// x7=7; followed by '" */ bar();' must discard the commented-out x7.
// A balanced literal or // comment containing */ is not evidence of clipping.
// Regression: tests/wasm-phase1-bridge-parity.test.mjs.
uint32_t skip_clipped_comment(const char* s, uint32_t first, uint32_t limit) noexcept {
  char quote = 0;
  uint32_t possible_end = first;
  for (uint32_t i = first; i < limit; ++i) {
    const char ch = s[i];
    const char next = i + 1u < limit ? s[i + 1u] : '\0';
    if (ch == '\n') {
      if (quote && possible_end != first) return possible_end;
      possible_end = first;
      quote = 0;
    } else if (quote) {
      if (ch == quote) quote = 0;
      else if (ch == '\\' && i + 1u < limit) ++i;
      else if (ch == '*' && next == '/' && possible_end == first) possible_end = i + 2u;
    } else if (ch == '"' || ch == '\'') {
      quote = ch;
    } else if (ch == '/' && next == '/') {
      while (i + 1u < limit && s[i + 1u] != '\n') ++i;
    } else if (ch == '/' && next == '*') {
      return first;
    } else if (ch == '*' && next == '/') {
      return i + 2u;
    }
  }
  return quote ? possible_end : first;
}

enum class ParenHead { Group, Direct, Indirect, Control, Unevaluated, Generic, TypeSpecifier, Declarator, Parameters, CastOperand, Builtin };

// #10201: while ((void ( /* note */ * const )(int))x8 != 0) must preserve
// x7. Match whole qualifiers so (*const_ready)() remains an invocation.
// Regression: tests/wasm-phase1-bridge-parity.test.mjs.
bool is_pointer_qualifier(const char* s, uint32_t len) noexcept {
  return eq_lit(s, len, "const") || eq_lit(s, len, "volatile") ||
         eq_lit(s, len, "restrict") || eq_lit(s, len, "_Atomic") ||
         eq_lit(s, len, "__restrict") || eq_lit(s, len, "__restrict__");
}

// #10201 (part3-c2.test.mjs): 1 + (Status)(a2) is a cast only with
// evidence such as "typedef uint64 Status;". Track simple aliases in
// the bounded caller window, never infer them from a name suffix.
struct CallerTypes {
  hex_style::Str aliases[32]{};
  uint32_t levels[32]{}, hidden[32]{};
  uint32_t count = 0u, level = 0u;
  void leave_scope() noexcept {
    while (count && levels[count - 1u] >= level) --count;
    for (uint32_t j = 0; j < count; ++j) if (hidden[j] > level) hidden[j] = 0u;
    if (level) --level;
  }
  // A local function pointer can hide a file-scope alias, including
  // Callback Status = cb when Callback itself is a function pointer.
  void hide(const char* name, uint32_t n) noexcept {
    for (uint32_t j = 0; j < count; ++j)
      if (!hidden[j] && eq_bytes(aliases[j].p, aliases[j].n, name, n)) hidden[j] = level + 1u;
  }
  void hide_declarator(const char* s, uint32_t len) noexcept {
    uint32_t n = 1u;
    while (n < len && is_ident_char(s[n])) ++n;
    uint32_t i = n;
    skip_caller_trivia(s, len, i);
    if (i < len && (s[i] == '=' || s[i] == ';' || s[i] == ',')) hide(s, n);
  }
  void hide_pointer(const char* s, uint32_t len) noexcept {
    uint32_t i = 1u;
    skip_caller_trivia(s, len, i);
    // In (*const volatile Status) the name follows the pointer qualifiers.
    uint32_t name, n;
    do {
      while (i < len && s[i] == '(') {
        ++i;
        skip_caller_trivia(s, len, i);
      }
      name = i;
      while (i < len && is_ident_char(s[i])) ++i;
      n = i - name;
      skip_caller_trivia(s, len, i);
    } while (n && i < len && (is_ident_start(s[i]) || s[i] == '('));
    if (!n || i >= len || s[i] != ')') return;
    hide(s + name, n);
  }
  bool contains(hex_style::Str word) const noexcept {
    for (uint32_t i = 0; i < count; ++i)
      if (!hidden[i] && eq_bytes(aliases[i].p, aliases[i].n, word.p, word.n)) return true;
    return false;
  }
  void observe(const char* s, uint32_t len) noexcept {
    if (count == 32u || len <= 7u || !starts_with_lit(s, len, "typedef") || is_ident_char(s[7])) return;
    uint32_t i = 7u;
    skip_caller_trivia(s, len, i);
    if (i == len || !is_ident_start(s[i])) return;
    while (i < len && is_ident_char(s[i])) ++i;
    skip_caller_trivia(s, len, i);
    if (i == len || !is_ident_start(s[i])) return;
    const uint32_t name = i;
    while (i < len && is_ident_char(s[i])) ++i;
    if (i == len) {
      // A repeated declaration in one scope needs only one slot.
      for (uint32_t j = count; j && levels[j - 1u] == level; --j)
        if (eq_bytes(aliases[j - 1u].p, aliases[j - 1u].n, s + name, i - name)) return;
      hidden[count] = 0u;
      levels[count] = level;
      aliases[count++] = {s + name, i - name};
    }
  }
};

struct CallSyntax {
  const CallerTypes* types = nullptr;
  bool unevaluated_body = false;
  ParenHead head = ParenHead::Group;
  uint32_t last_semi = 0u;
  uint32_t last_call = 0u;
  // Bits 0..7 represent x0..x7, bits 8..15 d0..d7.
  uint32_t grouped_writes = 0u;
};

// Type heads have the same spelling in casts and sizeof VLA bounds.
bool is_operand_type(hex_style::Str word) noexcept {
  return hex_style::is_type_word(word) ||
         word.eq_c("typeof") || word.eq_c("__typeof__") || word.eq_c("_Atomic") ||
         // Scalar spellings from the C printer and its type aliases
         // (part3-c2.test.mjs). Match whole names, never a callee prefix.
         word.eq_c("__int32") || word.eq_c("_Float16") || word.eq_c("__fp16") ||
         word.eq_c("__SIZE_TYPE__") || word.eq_c("ptrdiff_t") || word.eq_c("ssize_t") ||
         word.eq_c("int128_t") || word.eq_c("uint128_t") ||
         word.eq_c("__int128_t") || word.eq_c("__uint128_t") || word.eq_c("restrict");
}

// #10201: sizeof(x8) /* note */; and while (ready) /* spin */; preserve
// x7. Only a call in an evaluated condition, e.g. while (ready());, kills it.
// Regression: tests/wasm-phase1-bridge-parity.test.mjs.
ParenHead paren_head(const char* s, uint32_t end, bool callable, uint32_t first_word, bool assignment_rhs,
                     const CallerTypes* types = nullptr) noexcept {
  if (end == 0u) return ParenHead::Group;
  // #10201: while (callbacks[i]()) and while ((ready)()) stop x7. A
  // parenthesized type, e.g. (unsigned long)(x8), introduces a cast instead.
  // Regression: tests/wasm-phase1-bridge-parity.test.mjs.
  if (s[end - 1u] == ']') return ParenHead::Indirect;
  if (s[end - 1u] == ')' && callable) {
    if (first_word) {
      uint32_t i = first_word;
      while (i < end && is_ident_char(s[i])) ++i;
      const hex_style::Str word{s + first_word, i - first_word};
      // A bare identifier may denote either a typedef or a function. Without
      // declarations, retain the existing assignment interpretation for
      // (Status)(x8). A suffix alone cannot rule out (ready_t)(x8) in a guard.
      if (assignment_rhs || is_operand_type(word) || (types && types->contains(word))) return ParenHead::CastOperand;
    }
    return ParenHead::Indirect;
  }
  uint32_t start = end;
  while (start && is_ident_char(s[start - 1u])) --start;
  if (start == end || !is_ident_start(s[start])) return ParenHead::Group;
  const char* id = s + start;
  const uint32_t len = end - start;
  // #10201: (__hex_u32_to_f32(x2)) preserves x0. Its arguments
  // are still evaluated, so a real call inside the helper counts.
  if (starts_with_lit(id, len, "__hex_")) return ParenHead::Builtin;
  if (eq_lit(id, len, "if") || eq_lit(id, len, "while") ||
      eq_lit(id, len, "for") || eq_lit(id, len, "switch")) return ParenHead::Control;
  // #10201: in sizeof(_Atomic(int)[f()]), the bound is evaluated.
  // The type specifier ends at ')', before the bracket (part3-c2).
  if (eq_lit(id, len, "_Atomic") || eq_lit(id, len, "typeof") ||
      eq_lit(id, len, "__typeof__")) return ParenHead::TypeSpecifier;
  // #10201 (part3-c2): _Generic and compiler queries do not run
  // their controlling expressions. Association expressions may run.
  if (eq_lit(id, len, "_Generic")) return ParenHead::Generic;
  if (eq_lit(id, len, "__builtin_constant_p") || eq_lit(id, len, "__builtin_types_compatible_p") ||
      eq_lit(id, len, "__builtin_classify_type") || eq_lit(id, len, "__builtin_has_attribute"))
    return ParenHead::TypeSpecifier;
  if (eq_lit(id, len, "sizeof") ||
      eq_lit(id, len, "_Alignof") || eq_lit(id, len, "alignof") ||
      eq_lit(id, len, "__alignof__") || eq_lit(id, len, "__alignof")) {
    return ParenHead::Unevaluated;
  }
  return ParenHead::Direct;
}

uint32_t find_matching_open_paren(const char* s, uint32_t lo, uint32_t close_idx,
                                  CallSyntax* call = nullptr) noexcept;

// Check for an evaluated call anywhere in the completed statement.
// When implicit_semi is true, the statement is an inline prefix segment without trailing ';'.
bool is_prior_call_stmt(const char* s, uint32_t len, bool implicit_semi, uint32_t& grouped_writes,
                        const CallerTypes& types) noexcept {
  uint32_t p = len;
  if (!implicit_semi) {
    if (len < 4u || s[len - 1u] != ';') return false;
    p = len - 1u;
  } else {
    if (len < 3u) return false;
  }
  while (p > 0u && is_ascii_ws(s[p - 1u])) --p;
  uint32_t last_close = p;
  while (last_close && s[last_close - 1u] != ')') --last_close;
  if (!last_close) return false;
  // An extern prototype declares a name without invoking it. Leave
  // initializers and variable array bounds to the expression scanner.
  if (p > 6u && starts_with_lit(s, p, "extern") && !is_ident_char(s[6])) {
    uint32_t i = 6u;
    while (i < p && s[i] != '=' && s[i] != '[') ++i;
    if (i == p) return false;
  }
  // #10201 / C2-008: bar(")") inline and bar(";") on a preceding line
  // must both stop x7 leaking into foo(). Only unquoted tokens delimit calls.
  // Regression: tests/wasm-phase1-bridge-parity.test.mjs.
  CallSyntax args{&types};
  const uint32_t open = find_matching_open_paren(s, 0u, p - 1u, &args);
  // #10201: x0 = (a1, x2 = 7) commits both register writes.
  // Require a directly evaluated RHS, never a list of call arguments.
  if (open != UINT32_MAX && args.last_semi <= open && args.head == ParenHead::Group &&
      direct_statement_expr(s, open + 1u)) grouped_writes = args.grouped_writes;
  // #10201 (part3-c2.test.mjs): side = consume() + 1 kills x0 even
  // without a final ')'. The body of ({ consume(); x0 = a1; 3; })
  // was scanned separately, so replaying its call would lose the new x0.
  return args.last_call > args.last_semi;
}

// A result annotation may separate the destination from its assignment.
bool has_assignment_after(const char* s, uint32_t len, uint32_t p) noexcept {
  while (p < len) {
    if (is_ascii_ws(s[p])) { ++p; continue; }
    if (p + 1u >= len || s[p] != '/' || s[p + 1u] != '*') break;
    p += 2u;
    while (p + 1u < len && (s[p] != '*' || s[p + 1u] != '/')) ++p;
    if (p + 1u >= len) return false;
    p += 2u;
  }
  return p + 1u < len && s[p] == '=' && s[p + 1u] != '=';
}

// Process one trimmed statement for inferCallerDefinedArgRegs.
// Returns true to STOP backward scanning.
bool process_caller_stmt(
    const char* s,
    uint32_t len,
    int32_t& max_int,
    int32_t& max_fp,
    bool implicit_semi, uint32_t& grouped_writes, const CallerTypes& types) noexcept {
  if (len == 0u) return false;
  // Exact-statement `{` or `}` barrier (matches JS `trimmed === '{' || trimmed === '}'`)
  if (eq_lit(s, len, "{") || eq_lit(s, len, "}")) return true;
  if (starts_with_lit(s, len, "return ") || starts_with_lit(s, len, "goto ") ||
      eq_lit(s, len, implicit_semi ? "break" : "break;")) {
    return true;
  }
  // The outer scanner already sequences comma operands. A remaining
  // comma can belong to a conditional arm, never a new destination.
  const bool barrier = is_prior_call_stmt(s, len, implicit_semi, grouped_writes, types);
  if (len >= 3u && (s[0] == 'x' || s[0] == 'd') && s[1] >= '0' && s[1] <= '7') {
    if (has_assignment_after(s, len, 2u)) {
      (s[0] == 'x' ? max_int : max_fp) = static_cast<int32_t>(s[1] - '0');
    }
  }
  return barrier;
}

// Scan through close_idx, recording evaluated calls even if the last token
// isn't ')'. Return the matching '(' for a final ')' or UINT32_MAX.
uint32_t find_matching_open_paren(const char* s, uint32_t lo, uint32_t close_idx,
                                  CallSyntax* call) noexcept {
  struct OpenParen {
    uint32_t index; ParenHead head; uint32_t first_word;
    bool evaluated, sizeof_type, array_type;
    uint32_t brackets;
  };
  OpenParen stack[64];
  uint32_t token_end = lo, last_fnptr = UINT32_MAX;
  uint32_t sizeof_operand_end = 0u, sizeof_nesting = 0u;
  bool sizeof_prefix = false;
  uint32_t pointer_end = 0u, declarator_end = 0u, parameters_end = 0u;
  bool callable = false;
  uint32_t callee_word = 0u;
  bool expression_name = false;
  bool assignment_rhs = false;
  uint32_t sp = 0u;
  bool after_group_comma = false;
  uint32_t group_subscripts = 0u, pending_write = 0u;
  uint32_t group_ternary = 0u;
  uint32_t braces = 0u;
  auto evaluated_here = [&]() {
    return !sizeof_nesting && (!sp || sp > 64u || (stack[sp - 1u].head != ParenHead::Generic &&
        (stack[sp - 1u].evaluated || stack[sp - 1u].brackets)));
  };
  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;
  for (uint32_t i = lo; i <= close_idx; ++i) {
    char c = s[i];
    if (in_blk) {
      if (c == '*' && i + 1u <= close_idx && s[i + 1u] == '/') {
        in_blk = false;
        ++i;
      }
      continue;
    }
    if (in_str) {
      if (c == '\\' && i + 1u <= close_idx) { ++i; continue; }
      if (c == '"') { in_str = false; token_end = i + 1u; }
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u <= close_idx) { ++i; continue; }
      if (c == '\'') { in_chr = false; token_end = i + 1u; }
      continue;
    }
    if (c == '/' && i + 1u <= close_idx && s[i + 1u] == '*') {
      in_blk = true;
      ++i;
      continue;
    }
    // A comment following the separator belongs to neither operand.
    if (call && after_group_comma && !is_ascii_ws(c)) {
      if ((c == 'x' || c == 'd') && close_idx - i > 2u &&
          s[i + 1u] >= '0' && s[i + 1u] <= '7' && has_assignment_after(s, close_idx, i + 2u)) {
        pending_write = 1u << ((c == 'd' ? 8u : 0u) + s[i + 1u] - '0');
      }
      after_group_comma = false;
    }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (call) {
      // A line comment in a multiline body ends before a call following }).
      if (c == '/' && i < close_idx && s[i + 1u] == '/') {
        while (i < close_idx && s[i + 1u] != '\n') ++i;
        continue;
      }
      if (c == '{') {
        if (i == close_idx) call->unevaluated_body = !evaluated_here();
        ++braces;
      } else if (c == '}' && braces) --braces;
      else if (c == ';' && !braces) call->last_semi = i;
      if (!braces && sp == 1u && stack[0].head == ParenHead::Group) {
        if (c == '[') ++group_subscripts;
        else if (c == ']' && group_subscripts) --group_subscripts;
        // A comma within the middle arm of ?: is conditional. A comma
        // after its matching colon starts an unconditional operand.
        else if (!group_subscripts && c == '?') ++group_ternary;
        else if (!group_subscripts && c == ':' && group_ternary) --group_ternary;
        else if (!group_subscripts && !group_ternary && (c == ',' || c == ')')) {
          // Delay each write until its operand completes. An intervening
          // call kills previous operands, but not its own destination.
          call->grouped_writes |= pending_write;
          pending_write = 0u;
          after_group_comma = c == ',';
        }
      }
    }
    const uint32_t preceding_end = token_end;
    // A member or assignment RHS can call a type-like name: side = id(*p)[4].
    if (is_ident_start(c) && (i == lo || !is_ident_char(s[i - 1u]))) {
      expression_name = preceding_end > lo && (s[preceding_end - 1u] == '=' || s[preceding_end - 1u] == '.' ||
          (preceding_end - lo >= 2u && s[preceding_end - 2u] == '-' && s[preceding_end - 1u] == '>'));
    }
    if (!is_ascii_ws(c)) token_end = i + 1u;
    // #10201 (part3-c2.test.mjs): sizeof values[f()] skips the entire
    // subscript, unlike the bound in sizeof(int[f()]). Follow subsequent
    // brackets and calls on the same operand, but stop at binary operators.
    if (sizeof_nesting) {
      if (c == '[' || c == '(') ++sizeof_nesting;
      else if ((c == ']' || c == ')') && --sizeof_nesting == 0u) sizeof_operand_end = token_end;
    } else if (sizeof_operand_end && preceding_end == sizeof_operand_end && !is_ascii_ws(c)) {
      if (c == '[' || c == '(') sizeof_nesting = 1u;
      else if (c == '.' || (c == '-' && i < close_idx && s[i + 1u] == '>') ||
               (c == '>' && i && s[i - 1u] == '-')) sizeof_operand_end = token_end;
      else if (is_ident_start(c) && (s[preceding_end - 1u] == '.' || s[preceding_end - 1u] == '>')) {
        sizeof_operand_end = token_end;
        while (sizeof_operand_end < close_idx && is_ident_char(s[sizeof_operand_end])) ++sizeof_operand_end;
      }
    } else if (call && !is_ascii_ws(c)) {
      // sizeof consumes a unary expression, including any prefix operators
      // before the primary and postfix accesses after it (part3-c2).
      const bool unary_prefix = sizeof_prefix;
      // #10201: __alignof__ p[f()] also consumes its postfix operand.
      const auto follows = [&](const char* keyword, uint32_t n) {
        // __alignof is also a prefix of __alignof__. Match a complete token.
        return (preceding_end < i || !is_ident_char(c)) && preceding_end >= n &&
            (preceding_end == n || !is_ident_char(s[preceding_end - n - 1u])) &&
            eq_lit(s + preceding_end - n, n, keyword);
      };
      const bool starts_operand = unary_prefix || follows("sizeof", 6u) ||
          follows("__alignof__", 11u) || follows("__alignof", 9u);
      sizeof_prefix = starts_operand && (c == '*' || c == '&' || c == '!' ||
                                         c == '~' || c == '+' || c == '-');
      if (starts_operand && is_ident_start(c)) {
        sizeof_operand_end = token_end;
        while (sizeof_operand_end < close_idx && is_ident_char(s[sizeof_operand_end])) ++sizeof_operand_end;
      } else if (unary_prefix && c == '(') {
        sizeof_nesting = 1u;
      }
    }
    if (call && sp && sp <= 64u) {
      // #10201: (id->ready)(x8) is an expression even though id also names
      // a type. See tests/wasm-phase1-bridge-parity.test.mjs.
      auto& group = stack[sp - 1u];
      if (group.head == ParenHead::Generic) {
        if (c == '[') ++group.brackets;
        else if (c == ',' && !group.brackets) group.head = ParenHead::Builtin;
      }
      // #10201: sizeof(int[ready()]) evaluates the VLA bound, unlike
      // sizeof(values[ready()]). The type can also come from a dereferenced cast.
      // #10201: sizeof(int (*[f()])(int)) depends on f(). The
      // declarator, rather than the outer type, owns these dimensions.
      if (c == '[' && sp >= 2u && last_fnptr == group.index && pointer_end == preceding_end) {
        const auto& parent = stack[sp - 2u];
        if (parent.sizeof_type && parent.first_word && !parent.brackets) {
          uint32_t end = parent.first_word;
          while (end < i && is_ident_char(s[end])) ++end;
          group.sizeof_type = group.array_type =
              is_operand_type({s + parent.first_word, end - parent.first_word});
        }
      }
      if (group.sizeof_type && c == '[' && group.array_type) ++group.brackets;
      else if (group.sizeof_type && c == '[' && group.first_word) {
        uint32_t end = group.first_word;
        while (end < i && is_ident_char(s[end])) ++end;
        // #10201: every VLA dimension can contain an evaluated call.
        group.array_type = is_operand_type({s + group.first_word, end - group.first_word});
        if (group.array_type) group.brackets = 1u;
      } else if (group.brackets && c == ']') --group.brackets;
      if (preceding_end == group.index + 1u && is_ident_start(c)) group.first_word = i;
      else if (!is_ident_char(c) && !is_ascii_ws(c) && c != '*' && c != '(' && c != ')')
        group.first_word = 0u;
    }
    // Follow the tokens of an abstract pointer declarator across trivia.
    // A name or expression breaks the chain of stars and qualifiers.
    if (call && c == '*' && preceding_end && s[preceding_end - 1u] == '(') {
      last_fnptr = preceding_end - 1u;
      pointer_end = token_end;
    } else if (call && pointer_end && preceding_end == pointer_end) {
      if (c == '*') pointer_end = token_end;
      else if (is_ident_start(c)) {
        uint32_t end = i + 1u;
        while (end < close_idx && is_ident_char(s[end])) ++end;
        if (is_pointer_qualifier(s + i, end - i)) pointer_end = end;
      }
    }
    if (c == '(') {
      // #10201: bar /* note */ (")"); must stop x7. Comments and whitespace
      // do not change the previous token (tests/wasm-phase1-bridge-parity.test.mjs).
      auto head = call ? paren_head(s, preceding_end, callable, callee_word, assignment_rhs, call->types) : ParenHead::Group;
      // #10201: in int (*fp)(char a[f()]), fp is a declared name.
      // Keep (*fp)(x) callable when there is no preceding type.
      if (head == ParenHead::Direct) {
        uint32_t word = preceding_end;
        while (word && is_ident_char(s[word - 1u])) --word;
        if (!expression_name && is_operand_type({s + word, preceding_end - word})) {
          uint32_t next = i;
          do {
            ++next;
            skip_caller_trivia(s, close_idx, next);
          } while (next < close_idx && s[next] == '(');
          if (next < close_idx && s[next] == '*') head = ParenHead::Declarator;
        }
      }
      if (sizeof_operand_end && preceding_end == sizeof_operand_end) head = ParenHead::Unevaluated;
      if (declarator_end && preceding_end == declarator_end) head = ParenHead::Parameters;
      // #10201: a nested sizeof inside a VLA bound suppresses evaluation
      // again. Each group inherits the evaluation state at its opening.
      if (call && sp == 0u) {
        call->grouped_writes = pending_write = group_subscripts = 0u;
        group_ternary = 0u;
        after_group_comma = head == ParenHead::Group;
      }
      if (sp < 64u) {
        const bool live = evaluated_here();
        const bool is_sizeof = head == ParenHead::Unevaluated && preceding_end >= 6u &&
            eq_lit(s + preceding_end - 6u, 6u, "sizeof");
        // sizeof(*(int (*)[n()])p) needs the bound of the pointed-to
        // array. sizeof((int (*)[n()])p) needs only the pointer size.
        const bool dereferenced_type = sp && stack[sp - 1u].sizeof_type &&
            !stack[sp - 1u].brackets && preceding_end && (s[preceding_end - 1u] == '*' ||
            (stack[sp - 1u].head == ParenHead::Group && preceding_end == stack[sp - 1u].index + 1u));
        // #10201: the prototype in (int (*)(char a[f()]))p never
        // evaluates its bounds. Resume at the operand (part3-c2.test.mjs).
        const bool evaluated = live && head != ParenHead::Unevaluated &&
            head != ParenHead::TypeSpecifier && head != ParenHead::Parameters;
        stack[sp] = {i, head, 0u, evaluated,
                     (live && is_sizeof) || dereferenced_type, false, 0u};
      }
      ++sp;
      assignment_rhs = preceding_end && s[preceding_end - 1u] == '=';
    } else if (c == ')') {
      // #10201: in "x7); bar();" the first ')' can close a previous line.
      // Keep looking for bar() but require its own matching '('.
      // Regression: tests/wasm-phase1-bridge-parity.test.mjs.
      if (sp == 0u) {
        if (!call || i == close_idx) return UINT32_MAX;
        // #10201: (void (*)(int))(uintptr_t)x8)(0); still has a visible
        // function pointer when its outer '(' is on the previous line.
        callable = last_fnptr != UINT32_MAX;
        callee_word = 0u;
        continue;
      }
      --sp;
      if (call && sp < 64u) {
        // #10201: in while ((void (*)(int))x8 != 0), (*) is an abstract
        // declarator. Neither void (*) nor its (int) parameter list calls
        // anything. (*ready)() still does (tests/wasm-phase1-bridge-parity.test.mjs).
        auto& group = stack[sp];
        // #10201: (ready_t)() has no operand to cast, so it must be a call
        // even with a type-like name (tests/wasm-phase1-bridge-parity.test.mjs).
        // In sizeof (state).values[f()] the member and its subscript
        // are still part of the unevaluated operand.
        if (group.head == ParenHead::Unevaluated && !sizeof_nesting) sizeof_operand_end = token_end;
        if (group.head == ParenHead::CastOperand && preceding_end == group.index + 1u)
          group.head = ParenHead::Indirect;
        const bool declarator = group.head == ParenHead::Declarator ||
            (last_fnptr == group.index && preceding_end == pointer_end);
        if (declarator || (group.sizeof_type && group.array_type && last_fnptr == group.index)) {
          declarator_end = token_end;
          // sizeof(int (*)[f()]) only measures a pointer. Keep the
          // outer bounds for sizeof(*(int (*)[f()])p) (part3-c2).
          if (sp && stack[sp - 1u].head == ParenHead::Unevaluated)
            stack[sp - 1u].first_word = 0u;
        }
        if (group.head == ParenHead::Parameters) parameters_end = token_end;
        // (void (*)(int))(x8) casts x8. The enclosing expression in
        // ((void (*)(int))x8)(0) is still a callable function pointer.
        // #10201: a grouped expression such as (ops->ready) can be called
        // without an explicit '*'. A trailing '*' belongs to a pointer type.
        // Regression: tests/wasm-phase1-bridge-parity.test.mjs.
        callable = (group.head == ParenHead::Group && !declarator &&
                    preceding_end != parameters_end && s[preceding_end - 1u] != '*') ||
                   group.head == ParenHead::Direct || group.head == ParenHead::Indirect;
        callee_word = group.head == ParenHead::Group ? group.first_word : 0u;
        // Inner statements are inspected separately. Record the enclosing
        // consume(({ 3; })) but do not replay calls within its argument block.
        if (!braces && !declarator && group.evaluated &&
            (group.head == ParenHead::Direct || group.head == ParenHead::Indirect)) {
          call->last_call = group.index;
          call->grouped_writes = 0u;
        }
      }
      if (i == close_idx) {
        if (sp >= 64u) return UINT32_MAX;
        if (call) call->head = stack[sp].head;
        return stack[sp].index;
      }
    }
  }
  return UINT32_MAX;
}

// Check if a trimmed prefix before `return` is a braceless control header or switch label:
//   - `} else`, `else`
//   - `} else if (...)`, `else if (...)`, `if (...)`, `while (...)`, `for (...)`, `if (a) if (b)`
//   - `case ...:` or `default:` (only when wrap_case_labels is true)
bool needs_brace_wrap_for_prefix(const char* s, uint32_t lo, uint32_t hi, bool wrap_case_labels) noexcept {
  trim_span(s, lo, hi);
  // Strip trailing `/* ... */` comments
  while (hi >= lo + 4u && s[hi - 2u] == '*' && s[hi - 1u] == '/') {
    uint32_t k = hi - 2u;
    bool found = false;
    while (k >= lo + 2u) {
      if (s[k - 2u] == '/' && s[k - 1u] == '*') {
        hi = k - 2u;
        trim_span(s, lo, hi);
        found = true;
        break;
      }
      --k;
    }
    if (!found) break;
  }
  if (lo >= hi) return false;
  uint32_t len = hi - lo;
  const char* p = s + lo;

  // Trailing `else` (at start or preceded by whitespace, `}`, `;`, `:`)
  if (len >= 4u && p[len - 4u] == 'e' && p[len - 3u] == 'l' && p[len - 2u] == 's' && p[len - 1u] == 'e') {
    if (len == 4u || is_ascii_ws(p[len - 5u]) || p[len - 5u] == '}' || p[len - 5u] == ';' || p[len - 5u] == ':') {
      return true;
    }
  }

  // `case ...:` / `default:`
  if (wrap_case_labels && p[len - 1u] == ':') {
    // Check `default :`
    uint32_t cpos = len - 1u;
    while (cpos > 0u && is_ascii_ws(p[cpos - 1u])) --cpos;
    if (cpos >= 7u && eq_lit(p + cpos - 7u, 7u, "default") &&
        (cpos == 7u || !is_ident_char(p[cpos - 8u]))) {
      return true;
    }
    if (starts_with_lit(p, len, "case") && len > 4u && !is_ident_char(p[4])) {
      return true;
    }
  }

  // Trailing `if (...)`, `else if (...)`, `while (...)`, `for (...)`
  if (p[len - 1u] != ')') return false;
  uint32_t open_rel = find_matching_open_paren(p, 0u, len - 1u);
  if (open_rel == UINT32_MAX) return false;

  // Walk backwards over whitespace before '(' to find keyword
  uint32_t kw_hi = open_rel;
  while (kw_hi > 0u && is_ascii_ws(p[kw_hi - 1u])) --kw_hi;
  if (kw_hi < 2u) return false;

  auto is_boundary_before = [&](uint32_t pos) noexcept -> bool {
    if (pos == 0u) return true;
    char ch = p[pos - 1u];
    return is_ascii_ws(ch) || ch == '}' || ch == ';' || ch == ':' || ch == ')';
  };

  if (kw_hi >= 2u && p[kw_hi - 2u] == 'i' && p[kw_hi - 1u] == 'f' && is_boundary_before(kw_hi - 2u)) {
    return true;
  }
  if (kw_hi >= 5u && eq_lit(p + kw_hi - 5u, 5u, "while") && is_boundary_before(kw_hi - 5u)) {
    return true;
  }
  if (kw_hi >= 3u && eq_lit(p + kw_hi - 3u, 3u, "for") && is_boundary_before(kw_hi - 3u)) {
    return true;
  }
  return false;
}

}  // namespace

extern "C" {

// ============================================================================
// 1. hex_scan_arm64_entry_arg_regs
// ============================================================================
HEX_WASM_EXPORT("hex_scan_arm64_entry_arg_regs")
uint32_t hex_scan_arm64_entry_arg_regs(const uint8_t* code, uint32_t byte_len) {
  if (!code || byte_len < 4u) return 0u;
  uint32_t word_count = byte_len >> 2;
  if (word_count > 64u) word_count = 64u;

  uint32_t written_int = 0u;
  uint32_t read_int = 0u;
  uint32_t written_fp = 0u;
  uint32_t read_fp = 0u;
  uint32_t decoded = 0u;
  bool is_tail_thunk = false;

  auto mark_read_int = [&](uint32_t r) noexcept {
    if (r <= 7u && (written_int & (1u << r)) == 0u) read_int |= (1u << r);
  };
  auto mark_write_int = [&](uint32_t r) noexcept {
    if (r <= 7u) written_int |= (1u << r);
  };
  auto mark_read_fp = [&](uint32_t r) noexcept {
    if (r <= 7u && (written_fp & (1u << r)) == 0u) read_fp |= (1u << r);
  };
  auto mark_write_fp = [&](uint32_t r) noexcept {
    if (r <= 7u) written_fp |= (1u << r);
  };

  for (uint32_t i = 0u; i < word_count; ++i) {
    const uint32_t w = read_u32_le(code, i * 4u);
    if (w == 0u || w == 0xFFFFFFFFu) break;

    if ((w & 0xFFFFF01Fu) == 0xD503201Fu) {
      decoded += 1u;
      continue;
    }

    if ((w & 0xFC000000u) == 0x14000000u) {
      const uint32_t imm26 = w & 0x03FFFFFFu;
      const int32_t imm = static_cast<int32_t>(imm26 << 6) >> 6;
      if (imm > 0 && static_cast<uint32_t>(imm) < word_count - i) {
        decoded += 1u;
        i = i + static_cast<uint32_t>(imm) - 1u;
        continue;
      }
      if (read_int == 0u && read_fp == 0u) return 0u;
      is_tail_thunk = true;
      decoded += 1u;
      break;
    }

    if ((w & 0xFFFFFC1Fu) == 0xD61F0000u ||
        (w & 0xFFFFF81Fu) == 0xD61F081Fu ||
        (w & 0xFFFFF800u) == 0xD71F0800u ||
        (w & 0xFFFFFC1Fu) == 0xD63F0000u ||
        (w & 0xFFFFF81Fu) == 0xD63F081Fu ||
        (w & 0xFFFFF800u) == 0xD73F0800u) {
      if (read_int == 0u && read_fp == 0u) return 0u;
      is_tail_thunk = true;
      decoded += 1u;
      break;
    }

    if ((w & 0xFC000000u) == 0x94000000u) {
      if (read_int == 0u && read_fp == 0u && (written_int & 0xFFu) == 0u && (written_fp & 0xFFu) == 0u) {
        return 0u;
      }
      decoded += 1u;
      break;
    }

    if (w == 0xD65F03C0u || w == 0xD65F0BFFu || w == 0xD65F0FFFu) {
      decoded += 1u;
      break;
    }

    const uint32_t rd = w & 0x1Fu;
    const uint32_t rn = (w >> 5) & 0x1Fu;
    const uint32_t rm = (w >> 16) & 0x1Fu;
    const uint32_t ra = (w >> 10) & 0x1Fu;
    const uint32_t op0 = (w >> 25) & 0x0Fu;

    if ((op0 & 0x0Eu) == 0x08u && ((w >> 24) & 0x1Fu) == 0x10u) {
      mark_write_int(rd);
      decoded += 1u;
      continue;
    }

    if ((op0 & 0x0Eu) == 0x08u) {
      const uint32_t op23_25 = (w >> 23) & 0x07u;
      if (op23_25 == 2u || op23_25 == 3u) {
        mark_read_int(rn);
        mark_write_int(rd);
      } else if (op23_25 == 4u) {
        mark_read_int(rn);
        mark_write_int(rd);
      } else if (op23_25 == 5u) {
        const uint32_t opc = (w >> 29) & 3u;
        if (opc == 3u) mark_read_int(rd);
        mark_write_int(rd);
      } else if (op23_25 == 6u || op23_25 == 7u) {
        mark_read_int(rn);
        // C2-002 (tests/decompiler/part3-c2.test.mjs): BFI X0,X2,#12,#4 preserves X0 bits.
        if (hex::arm64::is_bfm(w)) mark_read_int(rd);
        if (op23_25 == 7u) mark_read_int(rm);
        mark_write_int(rd);
      }
      decoded += 1u;
      continue;
    }

    if ((op0 & 0x0Eu) == 0x0Au) {
      const uint32_t top = (w >> 24) & 0x7Fu;
      if (top == 0x34u || top == 0x35u || top == 0x36u || top == 0x37u) {
        mark_read_int(rd);
      }
      decoded += 1u;
      continue;
    }

    if ((op0 & 0x05u) == 0x04u) {
      const uint32_t is_fp = (w >> 26) & 1u;
      const uint32_t op28_29 = (w >> 28) & 3u;
      const uint32_t op23_25 = (w >> 23) & 7u;
      // C2-003 (tests/decompiler/part3-c2.test.mjs): LDR X0,#16 overwrites
      // X0 without a base read. PRFM never writes a register.
      if (hex::arm64::is_ldr_literal(w)) {
        if (is_fp) mark_write_fp(rd);
        else mark_write_int(rd);
      } else if (hex::arm64::is_lse_rmw(w)) {
        mark_read_int(rn);
        mark_read_int(rm);
        mark_write_int(rd);
      } else if (hex::arm64::is_ldapur_stlur_insn(w)) {
        mark_read_int(rn);
        if (((w >> 22) & 3u) == 0u) mark_read_int(rd); // STLUR
        else mark_write_int(rd); // LDAPUR
      } else if (hex::arm64::is_ldraa_ldrab_insn(w) || hex::arm64::is_ldapr_insn(w)) {
        mark_read_int(rn);
        // REG-AUTH-WB: pre/post-index updates follow the incoming base read (part3-c2).
        if (hex::arm64::is_ldapr_post_index(w) ||
            (hex::arm64::is_ldraa_ldrab_insn(w) && (w & 0x800u))) mark_write_int(rn);
        mark_write_int(rd);
      } else if (op28_29 == 2u && (op23_25 <= 3u || op23_25 == 5u)) {
        const uint32_t is_load = (w >> 22) & 1u;
        const uint32_t rt2 = (w >> 10) & 0x1Fu;
        mark_read_int(rn);
        if (is_load) {
          if (is_fp) { mark_write_fp(rd); mark_write_fp(rt2); }
          else { mark_write_int(rd); mark_write_int(rt2); }
        } else {
          if (is_fp) { mark_read_fp(rd); mark_read_fp(rt2); }
          else { mark_read_int(rd); mark_read_int(rt2); }
        }
      } else if (op28_29 == 3u) {
        const uint32_t opc = (w >> 22) & 3u;
        const uint32_t size = (w >> 30) & 3u;
        const uint32_t is_store = (opc == 0u || (is_fp && size == 0u && opc == 2u)) ? 1u : 0u;
        mark_read_int(rn);
        if ((w & 0x3B200C00u) == 0x38200800u) {
          mark_read_int(rm);
        }
        if (is_store) {
          if (is_fp) mark_read_fp(rd);
          else mark_read_int(rd);
        } else if (is_fp || size != 3u || opc != 2u) { // exclude PRFM / PRFUM
          if (is_fp) mark_write_fp(rd);
          else mark_write_int(rd);
        }
      }
      decoded += 1u;
      continue;
    }

    if ((op0 & 0x07u) == 0x05u) {
      const uint32_t op21_24 = (w >> 21) & 0x0Fu;
      const uint32_t op28 = (w >> 28) & 1u;
      // C2-001 (tests/decompiler/part3-c2.test.mjs): REV X1,X2 has no Rm.
      // CCMP X1,#3,#0,eq neither reads X3 nor writes X0 (NZCV).
      if (hex::arm64::is_cond_compare(w)) {
        mark_read_int(rn);
        if ((w & 0x800u) == 0u) mark_read_int(rm);
      } else if (hex::arm64::is_one_source_bit_op(w)) {
        mark_read_int(rn);
        mark_write_int(rd);
      } else if (op28 == 1u && (op21_24 & 0x08u) == 0x08u) {
        mark_read_int(rn);
        mark_read_int(rm);
        mark_read_int(ra);
        mark_write_int(rd);
      } else {
        mark_read_int(rn);
        mark_read_int(rm);
        mark_write_int(rd);
      }
      decoded += 1u;
      continue;
    }

    if ((w & 0x9F000400u) == 0x0F000400u) {
      mark_write_fp(rd);
      decoded += 1u;
      continue;
    }
    if ((w & 0xBFE0FC00u) == 0x2E201C00u && rn == rm) {
      mark_write_fp(rd);
      decoded += 1u;
      continue;
    }

    if ((op0 & 0x07u) == 0x07u && ((w >> 24) & 0x1Fu) == 0x1Eu) {
      const uint32_t bit21 = (w >> 21) & 1u;
      const uint32_t op16_20 = (w >> 16) & 0x1Fu;
      const uint32_t op10_15 = (w >> 10) & 0x3Fu;
      if (bit21 == 1u && (op10_15 & 3u) == 0u) {
        const uint32_t opcode = op16_20 & 7u;
        if (opcode == 2u || opcode == 3u || opcode == 7u) {
          mark_read_int(rn);
          mark_write_fp(rd);
        } else {
          mark_read_fp(rn);
          mark_write_int(rd);
        }
      } else if (bit21 == 1u && (op10_15 & 0x0Fu) == 0x08u) {
        mark_read_fp(rn);
        if ((rd & 8u) == 0u) mark_read_fp(rm);
      } else if (bit21 == 1u && (op10_15 & 3u) == 2u) {
        mark_read_fp(rn);
        mark_read_fp(rm);
        mark_write_fp(rd);
      } else {
        mark_read_fp(rn);
        mark_write_fp(rd);
      }
      decoded += 1u;
      continue;
    }

    decoded += 1u;
  }

  if (decoded == 0u) return 0u;
  return HEX_SCAN_ARG_VALID_BIT
       | (read_int & 0xFFu)
       | ((read_fp & 0xFFu) << 8)
       | (is_tail_thunk ? HEX_SCAN_ARG_TAIL_THUNK_BIT : 0u);
}

// ============================================================================
// 2. hex_infer_caller_arg_regs
// ============================================================================
HEX_WASM_EXPORT("hex_infer_caller_arg_regs")
uint32_t hex_infer_caller_arg_regs(
    const char* c_text_utf8,
    uint32_t c_text_len,
    uint32_t call_byte_offset) {
  if (!c_text_utf8 || c_text_len == 0u || call_byte_offset > c_text_len) return 0u;

  // #10201 (wasm-phase1-bridge-parity.test.mjs): mark support even
  // for x3 alone, where both selector flags are false. Legacy readers
  // continue to use the same counts and found bit.
  struct CallerWrites {
    int32_t max_int = -1, max_fp = -1;
    int32_t result_int = -1, result_fp = -1;
    uint32_t written_int = 0u, written_fp = 0u;
  } defs;
  CallerTypes types;
  // #10201 (part3-c2.test.mjs): x2 = ({ ({ 3; }); 4; }) still
  // completes x2. Save each enclosing statement separately. A barrier
  // invalidates every pending snapshot, including conditional bodies.
  struct Scope {
    CallerWrites saved;
    uint32_t start, depth, brackets, ternary, generation;
    bool direct;
  } scopes[64];
  uint32_t generation = 0u;
  auto reset_defs = [&]() {
    ++generation;
    defs = {};
  };
  uint32_t line_start = call_byte_offset;
  while (line_start > 0u && c_text_utf8[line_start - 1u] != '\n') --line_start;
  uint32_t first = line_start;
  uint32_t lines = 0u;
  for (; lines < 16u && first > 0u; ++lines) {
    --first;
    while (first > 0u && c_text_utf8[first - 1u] != '\n') --first;
  }

  // #10201: an earlier /* notes makes // example */ a block-comment end.
  // Use up to 16 extra lines for lexical state only, never as register writes
  // (tests/wasm-phase1-bridge-parity.test.mjs).
  uint32_t scan_start = first;
  for (uint32_t n = 0u; n < 16u && scan_start > 0u; ++n) {
    --scan_start;
    while (scan_start > 0u && c_text_utf8[scan_start - 1u] != '\n') --scan_start;
  }
  if (lines == 16u) scan_start = skip_clipped_comment(c_text_utf8, scan_start, call_byte_offset);

  // #10201: in /* note ... bar(")"); ... */ the call must not kill x7,
  // but a quote inside the comment must not hide a real bar() after */.
  // Scan the bounded window in source order. Only inspect disjoint code spans,
  // excluding leading/trailing comments (tests/wasm-phase1-bridge-parity.test.mjs).
  uint32_t start = call_byte_offset, end = 0u;
  uint32_t depth = 0u;
  uint32_t brackets = 0u, ternary = 0u;
  uint32_t expression_braces = 0u;
  uint32_t prefix_from = 0u;
  uint32_t skipped_braces = 0u;
  bool at_boundary = scan_start == 0u;
  auto inspect = [&](bool implicit_semi, bool complete) {
    brackets = ternary = 0u;
    if (start >= end) return;
    // #10201: after an unbraced if (a1) on the previous line even a
    // direct assignment may be skipped. Blank/comment lines do not
    // start a new statement (part3-c2.test.mjs).
    // A statement can straddle the window. Its destination is outside
    // the evidence, but a trailing call inside it still clobbers registers.
    const bool guaranteed_write = at_boundary && complete && start >= first;
    at_boundary = complete;
    if (expression_braces && !complete) scopes[expression_braces - 1u].direct = false;
    depth = 0u;
    int32_t arg = -1, fp = -1;
    uint32_t grouped_writes = 0u;
    const bool barrier = process_caller_stmt(c_text_utf8 + start, end - start, arg, fp, implicit_semi, grouped_writes, types);
    if (complete) types.observe(c_text_utf8 + start, end - start);
    if (barrier) reset_defs();
    // #10201: in x0 = foo(), the write follows foo. Only a consumed
    // top-level semicolon commits a result. Still honor control barriers
    // in the unfinished prefix (tests/decompiler/part3-c2.test.mjs).
    // Writes inside ({ ... }) can supply calls in the same block.
    // Nested control-flow joins, not expression nesting, end that proof.
    if (guaranteed_write) {
      if (grouped_writes) {
        defs.written_int |= grouped_writes & 0xffu;
        defs.written_fp |= grouped_writes >> 8;
        for (int32_t k = 0; k < 8; ++k) {
          if (defs.written_int & (1u << k)) defs.max_int = k;
          if (defs.written_fp & (1u << k)) defs.max_fp = k;
        }
      }
      // #10201: x2 = consume() + 1 completes after the call. Count
      // non-return destinations only with a freshly established receiver.
      if (barrier && arg > 0) { defs.result_int = arg; arg = -1; }
      if (barrier && fp > 0) { defs.result_fp = fp; fp = -1; }
      if (defs.written_int & 1u || arg == 0) {
        if (defs.result_int >= 0) {
          defs.written_int |= 1u << defs.result_int;
          if (defs.result_int > defs.max_int) defs.max_int = defs.result_int;
        }
        if (defs.result_fp >= 0) {
          defs.written_fp |= 1u << defs.result_fp;
          if (defs.result_fp > defs.max_fp) defs.max_fp = defs.result_fp;
        }
      }
      if (arg >= 0) defs.written_int |= 1u << arg;
      if (fp >= 0) defs.written_fp |= 1u << fp;
      if (arg > defs.max_int) defs.max_int = arg;
      if (fp > defs.max_fp) defs.max_fp = fp;
    }
    start = call_byte_offset;
  };

  bool in_block = false;
  auto in_typedef = [&]() {
    return start < end && starts_with_lit(c_text_utf8 + start, end - start, "typedef") &&
           (end - start == 7u || !is_ident_char(c_text_utf8[start + 7u]));
  };
  uint32_t group_opens = 0u;
  char quote = 0;
  for (uint32_t k = scan_start; k < call_byte_offset; ++k) {
    const char ch = c_text_utf8[k];
    const char next = k + 1u < call_byte_offset ? c_text_utf8[k + 1u] : '\0';
    if (ch == '\n') {
      // #10201: a newline in the comment in bar(";" /* ... */); or
      // callbacks[i] /* ... */ () must not split the call.
      // Regression: tests/wasm-phase1-bridge-parity.test.mjs.
      if (in_block && start < end &&
          (depth || c_text_utf8[end - 1u] == ')' || c_text_utf8[end - 1u] == ']' ||
           is_ident_char(c_text_utf8[end - 1u]))) continue;
      // Parenthesized declarators and prototypes can span lines. Keep
      // their full depth in sync with the uninterrupted opening group.
      if (depth || in_typedef()) continue;
      // A comma continues the same statement and its guard across
      // lines. Do not treat the next operand as a conditional body.
      if (start < end && c_text_utf8[end - 1u] == ',') continue;
      if (skipped_braces) continue;
      inspect(false, false);
      quote = 0;
    } else if (in_block) {
      if (ch == '*' && next == '/') {
        in_block = false;
        ++k;
      }
    } else if (quote) {
      if (ch == quote) quote = 0;
      else if (ch == '\\' && k + 1u < call_byte_offset) ++k;
      end = k + 1u;
    } else if (ch == '/' && next == '/') {
      while (k + 1u < call_byte_offset && c_text_utf8[k + 1u] != '\n') ++k;
    } else if (ch == '/' && next == '*') {
      in_block = true;
      ++k;
    } else if (skipped_braces) {
      if (ch == '{') ++skipped_braces;
      else if (ch == '}') --skipped_braces;
      else if (ch == '"' || ch == '\'') quote = ch;
      end = k + 1u;
    } else if (ch == '{' && (depth || expression_braces)) {
      // #10201 (part3-c2.test.mjs): sizeof(({ consume(); 3; }))
      // evaluates neither calls nor writes. Reuse the operand parser so
      // a statement expression in an evaluated VLA bound still runs.
      const uint32_t from = start > prefix_from ? start : prefix_from;
      if (depth && from < k) {
        CallSyntax prefix{&types};
        find_matching_open_paren(c_text_utf8 + from, 0u, k - from, &prefix);
        if (prefix.unevaluated_body) {
          skipped_braces = 1u;
          continue;
        }
        // Check disjoint prefixes even across chains of statement expressions.
        if (prefix.last_call > prefix.last_semi) reset_defs();
      }
      if (expression_braces == 64u) return HEX_CALLER_ARG_EVIDENCE_BIT | HEX_CALLER_ARG_CONTIGUOUS_BIT;
      const bool direct = at_boundary && start < end &&
          (direct_statement_expr(c_text_utf8 + start, end - start) ||
           (end == start + 1u && c_text_utf8[start] == '('));
      // A nested ordinary block is a control-flow join, not an expression.
      if (!depth) {
        reset_defs();
        for (uint32_t n = 0; n < expression_braces; ++n) scopes[n].start = call_byte_offset;
      }
      scopes[expression_braces++] = {defs, at_boundary ? start : call_byte_offset,
          depth, brackets, ternary, generation, direct};
      ++types.level;
      at_boundary = true;
      start = call_byte_offset;
      depth = brackets = ternary = 0u;
    } else if (ch == '}' && expression_braces) {
      const auto& outer = scopes[--expression_braces];
      types.leave_scope();
      prefix_from = k + 1u;
      if (!outer.depth) reset_defs();
      else if (!outer.direct) defs = outer.generation == generation ? outer.saved : CallerWrites{};
      start = outer.depth ? outer.start : call_byte_offset;
      depth = start == call_byte_offset ? 0u : outer.depth;
      brackets = outer.brackets;
      ternary = outer.ternary;
    } else if (ch == '{' || ch == '}' ||
               (ch == ':' && !depth && next != ':' && start < end &&
                is_label_name(c_text_utf8 + start, end - start))) {
      // #10201: a jump can bypass every write before L: and a branch
      // can skip all writes inside { ... }. Keep writes after the join.
      // A label inside an unbraced control statement does not make
      // its body unconditional (if (a1) L: x2 = ({ ... });).
      if (ch != ':') at_boundary = true;
      if (ch == '{') ++types.level;
      else if (ch == '}') types.leave_scope();
      reset_defs();
      start = call_byte_offset;
      depth = 0u;
    } else if (ch == ',' && !depth && !brackets && !ternary && start < end && at_boundary) {
      // #10201: each top-level operand completes in order. Even a
      // standalone call can precede a guaranteed write. An unbraced
      // control header, however, guards the entire comma expression.
      uint32_t n = 0u;
      const char* first_token = c_text_utf8 + start;
      while (n < end - start && is_ident_char(first_token[n])) ++n;
      if (paren_head(first_token, n, false, 0u, false) == ParenHead::Control ||
          eq_lit(first_token, n, "else") || eq_lit(first_token, n, "do") ||
          eq_lit(first_token, n, "return") || eq_lit(first_token, n, "goto")) {
        end = k + 1u;
      } else {
        inspect(true, true);
      }
    } else if (ch == ';' && !depth) {
      // #10201: bar(")"); x0=1; on a preceding line must kill x7 and
      // retain x0. Split only at unquoted top-level semicolons, including
      // after trailing comments (tests/wasm-phase1-bridge-parity.test.mjs).
      inspect(true, true);
      at_boundary = true;
    } else if (!is_ascii_ws(ch)) {
      // #10201: a local label or conditional side effect does not
      // cancel the outer assignment. Decline explicit jumps, including
      // if (a1) goto L, but ignore quoted and commented tokens.
      if (expression_braces && ch == 'g' && (!k || !is_ident_char(c_text_utf8[k - 1u])) &&
          starts_with_lit(c_text_utf8 + k, call_byte_offset - k, "goto") &&
          (call_byte_offset - k == 4u || !is_ident_char(c_text_utf8[k + 4u]))) {
        for (uint32_t n = 0; n < expression_braces; ++n) scopes[n].start = call_byte_offset;
      }
      // A pointer name inside a prototype's parameter list goes out
      // of scope at its closing paren. Only observe local declarators.
      // Redundant grouping in int ((*const Status))(int) introduces
      // no parameter scope. A prototype has tokens before its inner group.
      // Members live in a separate namespace. Use the last code byte
      // so trivia after a dot or arrow cannot turn a field into a local.
      // A repeated typedef is still a type, never a value declarator.
      if (types.count && !depth && !brackets && is_ident_start(ch) &&
          !in_typedef() &&
          (!end || (c_text_utf8[end - 1u] != '.' && c_text_utf8[end - 1u] != '>')) &&
          (!k || !is_ident_char(c_text_utf8[k - 1u])))
        types.hide_declarator(c_text_utf8 + k, call_byte_offset - k);
      if (types.count && ch == '*' && depth == group_opens)
        types.hide_pointer(c_text_utf8 + k, call_byte_offset - k);
      group_opens = ch == '(' ? group_opens + 1u : 0u;
      if (ch == '(') ++depth;
      else if (ch == ')' && depth) --depth;
      else if (!depth && ch == '[') ++brackets;
      else if (!depth && ch == ']' && brackets) --brackets;
      else if (!depth && !brackets && ch == '?') ++ternary;
      else if (!depth && !brackets && ch == ':' && ternary) --ternary;
      if (start == call_byte_offset) start = k;
      if (ch == '"' || ch == '\'') quote = ch;
      end = k + 1u;
    }
  }
  inspect(true, false);

  const uint32_t int_count = (defs.max_int >= 0) ? static_cast<uint32_t>(defs.max_int + 1) : 0u;
  const uint32_t fp_count = (defs.max_fp >= 0) ? static_cast<uint32_t>(defs.max_fp + 1) : 0u;
  const uint32_t found = (defs.max_int >= 0 || defs.max_fp >= 0) ? HEX_CALLER_ARG_FOUND_BIT : 0u;
  // #10201: x3=3; alone cannot supply x2. Selector arguments start at
  // x2 and d0, so require every write in those ranges since the barrier.
  // Regression: tests/wasm-phase1-bridge-parity.test.mjs.
  const uint32_t required_int = ((1u << int_count) - 1u) & ~3u;
  const uint32_t required_fp = (1u << fp_count) - 1u;
  const bool contiguous = (defs.written_int & required_int) == required_int &&
                          (defs.written_fp & required_fp) == required_fp;
  return (int_count & 0xFFu) | ((fp_count & 0xFFu) << 8) | found | HEX_CALLER_ARG_EVIDENCE_BIT |
         (contiguous ? HEX_CALLER_ARG_CONTIGUOUS_BIT : 0u) |
         ((defs.written_int & 1u) ? HEX_CALLER_ARG_RECEIVER_BIT : 0u);
}

// ============================================================================
// 3. hex_parse_format_specifiers
// ============================================================================
HEX_WASM_EXPORT("hex_parse_format_specifiers")
int32_t hex_parse_format_specifiers(
    const uint8_t* fmt_utf8,
    uint32_t fmt_len,
    uint32_t flags,
    uint8_t* out_kinds,
    uint32_t out_cap,
    uint32_t* out_total_count,
    uint32_t* out_status_flags) {
  if ((fmt_len > 0u && !fmt_utf8) || (out_cap > 0u && !out_kinds)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  if (out_cap > 0x7FFFFFFFu) out_cap = 0x7FFFFFFFu;

  const bool is_scanf = (flags & HEX_FMT_FLAG_SCANF) != 0u;
  const bool allow_objc_at = (flags & HEX_FMT_FLAG_ALLOW_OBJC_AT) != 0u;
  const bool darwin_stack = (flags & HEX_FMT_FLAG_DARWIN_ARM64_STK) != 0u;

  uint32_t status = darwin_stack ? HEX_FMT_STATUS_DARWIN_STACK : 0u;
  uint32_t seq_count = 0u;
  bool seen_positional = false;
  bool seen_sequential = false;

  constexpr uint32_t kMaxPosSlots = 64u;
  // Distinguish a length-qualified pointer conversion during compatibility
  // checks without changing the existing public argument-kind ABI.
  constexpr uint8_t kModifiedPointer = 0x80u;
  uint8_t pos_slots[kMaxPosSlots];
  for (uint32_t k = 0u; k < kMaxPosSlots; ++k) pos_slots[k] = HEX_FMT_ARG_NONE;
  uint32_t max_pos_idx = 0u;

  auto emit_seq = [&](uint8_t kind) noexcept {
    seen_sequential = true;
    if (seq_count < out_cap) {
      out_kinds[seq_count] = kind;
    } else {
      status |= HEX_FMT_STATUS_OVERFLOW_CAP;
    }
    ++seq_count;
  };

  auto emit_pos = [&](uint32_t one_based_idx, uint8_t kind) noexcept {
    seen_positional = true;
    status |= HEX_FMT_STATUS_HAS_POSITIONAL;
    if (one_based_idx == 0u) {
      status |= HEX_FMT_STATUS_MALFORMED;
      return;
    }
    if (one_based_idx > kMaxPosSlots) {
      status |= HEX_FMT_STATUS_MALFORMED | HEX_FMT_STATUS_OVERFLOW_CAP;
      return;
    }
    // REG-CALL-REWRITE (wasm-phase1-bridge-parity): %1$d %1$f
    // cannot name a single register in two different argument banks.
    auto& slot = pos_slots[one_based_idx - 1u];
    // PR #10308 / 5120583430: in either order, printf("%1$p %1$s", s)
    // uses one GP word and the same narrow-character pointer (C23 %p).
    // Do not treat %ls, %n or an arbitrary pointer kind as a string.
    if ((slot == HEX_FMT_ARG_PTR_CSTR && kind == HEX_FMT_ARG_PTR_VOID) ||
        (slot == HEX_FMT_ARG_PTR_VOID && kind == HEX_FMT_ARG_PTR_CSTR)) {
      kind = HEX_FMT_ARG_PTR_CSTR;
    } else if (slot != HEX_FMT_ARG_NONE && slot != kind) {
      status |= HEX_FMT_STATUS_MALFORMED;
      return;
    }
    slot = kind;
    if (one_based_idx > max_pos_idx) max_pos_idx = one_based_idx;
  };

  uint32_t i = 0u;
  while (i < fmt_len) {
    if (fmt_utf8[i] == 0u) break;
    if (fmt_utf8[i] != '%') {
      ++i;
      continue;
    }
    ++i;
    if (i >= fmt_len || fmt_utf8[i] == 0u) {
      status |= HEX_FMT_STATUS_TRUNCATED;
      break;
    }
    if (fmt_utf8[i] == '%') {
      ++i;
      continue;
    }

    // C2-006 (tests/decompiler/part3-c2.test.mjs): %2$3[a-z] has a
    // position before the field width. %12d alone is still a width.
    uint32_t pos_arg_idx = 0u;
    bool has_pos_arg = false;
    if (i < fmt_len && fmt_utf8[i] >= (is_scanf ? '0' : '1') && fmt_utf8[i] <= '9') {
      uint32_t save_i = i;
      uint32_t val = 0u;
      while (i < fmt_len && fmt_utf8[i] >= '0' && fmt_utf8[i] <= '9') {
        if (val < 1000u) val = val * 10u + static_cast<uint32_t>(fmt_utf8[i] - '0');
        ++i;
      }
      if (i < fmt_len && fmt_utf8[i] == '$') {
        has_pos_arg = true;
        pos_arg_idx = val;
        ++i;
      } else {
        i = save_i;
      }
    }

    if (is_scanf) {
      // REG-CALL-REWRITE: GNU scanf accepts grouping, locale digits
      // and the q length modifier. Only '*' suppresses the destination.
      bool suppressed = false;
      while (i < fmt_len && (fmt_utf8[i] == '*' || fmt_utf8[i] == '\'' || fmt_utf8[i] == 'I')) {
        if (fmt_utf8[i] == '*') suppressed = true;
        ++i;
      }
      while (i < fmt_len && fmt_utf8[i] >= '0' && fmt_utf8[i] <= '9') ++i;
      const bool allocate = i < fmt_len && fmt_utf8[i] == 'm';
      if (allocate) ++i;
      while (i < fmt_len) {
        uint8_t c = fmt_utf8[i];
        if (c == 'h' || c == 'l' || c == 'j' || c == 'z' || c == 't' || c == 'L' || c == 'q') ++i;
        else break;
      }
      if (i >= fmt_len || fmt_utf8[i] == 0u) {
        status |= HEX_FMT_STATUS_TRUNCATED;
        break;
      }
      uint8_t conv = fmt_utf8[i++];
      // REG-CALL-REWRITE: unknown conversions such as %Q cannot
      // establish a destination. POSIX %m applies only to string inputs.
      const bool string_input = conv == '[' || conv == 's' || conv == 'c' ||
                                conv == 'S' || conv == 'C';
      // PR10308-SCANF-BINARY (wasm-phase1-bridge-parity): C23 %b
      // reads "101" as 5 into an unsigned integer destination. It has
      // the same pointer ABI as %u, not the string-only allocation flag.
      if (!string_input && (allocate ||
          !(conv == 'd' || conv == 'i' || conv == 'o' || conv == 'u' || conv == 'b' ||
            conv == 'x' || conv == 'X' || conv == 'p' || conv == 'n' ||
            conv == 'a' || conv == 'A' || conv == 'e' || conv == 'E' ||
            conv == 'f' || conv == 'F' || conv == 'g' || conv == 'G'))) {
        status |= HEX_FMT_STATUS_MALFORMED;
        continue;
      }
      if (conv == '[') {
        if (i < fmt_len && fmt_utf8[i] == '^') ++i;
        if (i < fmt_len && fmt_utf8[i] == ']') ++i;
        bool closed = false;
        while (i < fmt_len && fmt_utf8[i] != 0u) {
          if (fmt_utf8[i] == ']') { ++i; closed = true; break; }
          ++i;
        }
        if (!closed) {
          status |= HEX_FMT_STATUS_TRUNCATED;
          break;
        }
      }
      if (!suppressed) {
        if (has_pos_arg) emit_pos(pos_arg_idx, HEX_FMT_ARG_PTR_VOID);
        else emit_seq(HEX_FMT_ARG_PTR_VOID);
      }
      continue;
    }

    while (i < fmt_len) {
      uint8_t c = fmt_utf8[i];
      if (c == '-' || c == '+' || c == ' ' || c == '#' || c == '0' || c == '\'') ++i;
      else break;
    }

    // Commit stars only for a complete conversion. In "%d %*.*"
    // neither trailing star is evidence of an argument.
    bool width_star = false, precision_star = false;
    uint32_t w_pos = 0, p_pos = 0;
    if (i < fmt_len && fmt_utf8[i] == '*') {
      ++i;
      width_star = true;
      if (i < fmt_len && fmt_utf8[i] >= '1' && fmt_utf8[i] <= '9') {
        uint32_t save_i = i;
        uint32_t val = 0u;
        while (i < fmt_len && fmt_utf8[i] >= '0' && fmt_utf8[i] <= '9') {
          if (val < 1000u) val = val * 10u + static_cast<uint32_t>(fmt_utf8[i] - '0');
          ++i;
        }
        if (i < fmt_len && fmt_utf8[i] == '$') {
          w_pos = val;
          ++i;
        } else {
          i = save_i;
        }
      }
    } else {
      while (i < fmt_len && fmt_utf8[i] >= '0' && fmt_utf8[i] <= '9') ++i;
    }

    if (i < fmt_len && fmt_utf8[i] == '.') {
      ++i;
      if (i < fmt_len && fmt_utf8[i] == '*') {
        ++i;
        precision_star = true;
        if (i < fmt_len && fmt_utf8[i] >= '1' && fmt_utf8[i] <= '9') {
          uint32_t save_i = i;
          uint32_t val = 0u;
          while (i < fmt_len && fmt_utf8[i] >= '0' && fmt_utf8[i] <= '9') {
            if (val < 1000u) val = val * 10u + static_cast<uint32_t>(fmt_utf8[i] - '0');
            ++i;
          }
          if (i < fmt_len && fmt_utf8[i] == '$') {
            p_pos = val;
            ++i;
          } else {
            i = save_i;
          }
        }
      } else {
        while (i < fmt_len && fmt_utf8[i] >= '0' && fmt_utf8[i] <= '9') ++i;
      }
    }

    const uint32_t length_start = i;
    bool is_wide = false;
    while (i < fmt_len) {
      uint8_t c = fmt_utf8[i];
      if (c == 'h' || c == 'l' || c == 'j' || c == 'z' || c == 't' || c == 'L') {
        if (c == 'l' || c == 'j' || c == 'z' || c == 't') is_wide = true;
        ++i;
      } else {
        break;
      }
    }

    if (i >= fmt_len || fmt_utf8[i] == 0u) {
      status |= HEX_FMT_STATUS_TRUNCATED;
      break;
    }

    const uint8_t conv = fmt_utf8[i++];
    uint8_t arg_kind = HEX_FMT_ARG_NONE;
    if (conv == 'f' || conv == 'F' || conv == 'e' || conv == 'E' ||
        conv == 'g' || conv == 'G' || conv == 'a' || conv == 'A') {
      arg_kind = HEX_FMT_ARG_FP64;
    } else if (conv == 's') {
      arg_kind = HEX_FMT_ARG_PTR_CSTR;
    } else if (conv == 'p') {
      arg_kind = HEX_FMT_ARG_PTR_VOID;
    } else if (conv == 'd' || conv == 'i' || conv == 'o' ||
               conv == 'u' || conv == 'x' || conv == 'X' || conv == 'c') {
      // The promoted wide character in %lc occupies the same 32-bit
      // slot as %u on AArch64. A repeated %1$lc %1$u is compatible.
      arg_kind = (is_wide && conv != 'c') ? HEX_FMT_ARG_INT64 : HEX_FMT_ARG_INT32;
    } else if (conv == 'n') {
      arg_kind = HEX_FMT_ARG_PTR_INT;
    } else if (conv == '@' && allow_objc_at) {
      arg_kind = HEX_FMT_ARG_OBJC_ID;
    } else if (conv == '%' || conv == 'm') {
      // GNU printf %m consumes width and precision but no value.
      if (has_pos_arg) status |= HEX_FMT_STATUS_MALFORMED;
    } else {
      status |= HEX_FMT_STATUS_MALFORMED;
      continue;
    }

    if (width_star) {
      if (w_pos) emit_pos(w_pos, HEX_FMT_ARG_INT32);
      else emit_seq(HEX_FMT_ARG_INT32);
    }
    if (precision_star) {
      if (p_pos) emit_pos(p_pos, HEX_FMT_ARG_INT32);
      else emit_seq(HEX_FMT_ARG_INT32);
    }
    if (arg_kind == HEX_FMT_ARG_NONE) continue;
    if (has_pos_arg) {
      if ((conv == 's' || conv == 'p') && i - length_start > 1u) arg_kind |= kModifiedPointer;
      emit_pos(pos_arg_idx, arg_kind);
    } else emit_seq(arg_kind);
  }

  uint32_t total = seq_count;
  uint32_t written = (seq_count < out_cap) ? seq_count : out_cap;

  if (seen_positional) {
    if (seen_sequential) status |= HEX_FMT_STATUS_MALFORMED;
    total = max_pos_idx;
    written = (max_pos_idx < out_cap) ? max_pos_idx : out_cap;
    if (max_pos_idx > out_cap) status |= HEX_FMT_STATUS_OVERFLOW_CAP;
    for (uint32_t k = 0u; k < max_pos_idx; ++k) {
      if (pos_slots[k] == HEX_FMT_ARG_NONE) {
        status |= HEX_FMT_STATUS_POSITIONAL_HOLE;
        if (k < written) out_kinds[k] = HEX_FMT_ARG_INT64;
      } else if (k < written) {
        out_kinds[k] = static_cast<uint8_t>(pos_slots[k] & ~kModifiedPointer);
      }
    }
  }

  if (out_total_count) *out_total_count = total;
  if (out_status_flags) *out_status_flags = status;
  return static_cast<int32_t>(written);
}

// ============================================================================
// 4. hex_rewrite_void_tail_returns (multi-line emission preserves isSimpleStmt)
// ============================================================================
HEX_WASM_EXPORT("hex_rewrite_void_tail_returns")
HexStatus hex_rewrite_void_tail_returns(
    const char* src_utf8, uint32_t src_len,
    const char* old_call_utf8, uint32_t old_call_len,
    const char* new_call_utf8, uint32_t new_call_len,
    const char* tail_ret_utf8, uint32_t tail_ret_len,
    uint32_t flags,
    char* out_buf, uint32_t out_cap,
    uint32_t* out_len) {
  if (out_len) *out_len = 0u;
  if (!out_len || (src_len > 0u && !src_utf8) || (old_call_len > 0u && !old_call_utf8) ||
      (new_call_len > 0u && !new_call_utf8) || (tail_ret_len > 0u && !tail_ret_utf8) ||
      (out_cap > 0u && !out_buf)) {
    return HEX_ERR_INVALID_ARG;
  }

  while (old_call_len > 0u && (is_ascii_ws(old_call_utf8[old_call_len - 1u]) || old_call_utf8[old_call_len - 1u] == ';')) {
    --old_call_len;
  }
  while (new_call_len > 0u && (is_ascii_ws(new_call_utf8[new_call_len - 1u]) || new_call_utf8[new_call_len - 1u] == ';')) {
    --new_call_len;
  }

  const bool wrap_case = (flags & HEX_VOID_TAIL_FLAG_WRAP_CASE_LABELS) != 0u;
  uint32_t dst = 0u;

  auto append_bytes = [&](const char* p, uint32_t n) noexcept -> bool {
    if (n > out_cap - dst) return false;
    for (uint32_t k = 0u; k < n; ++k) out_buf[dst + k] = p[k];
    dst += n;
    return true;
  };
  auto append_char = [&](char c) noexcept -> bool {
    if (dst >= out_cap) return false;
    out_buf[dst++] = c;
    return true;
  };

  if (old_call_len == 0u || src_len == 0u) {
    if (!append_bytes(src_utf8, src_len)) return HEX_ERR_RESOURCE_LIMIT;
    *out_len = dst;
    return HEX_OK;
  }

  uint32_t i = 0u;
  uint32_t line_start = 0u;
  uint32_t line_code_lo = 0u;
  uint32_t line_code_hi = 0u;
  bool line_has_code = false;
  uint32_t prev_code_lo = 0u;
  uint32_t prev_code_hi = 0u;
  bool in_block_comment = false;
  bool in_line_comment = false;
  bool in_str = false;
  bool in_chr = false;

  auto record_code_byte = [&](uint32_t pos) noexcept {
    if (!is_ascii_ws(src_utf8[pos])) {
      if (!line_has_code) {
        line_code_lo = pos;
        line_has_code = true;
      }
      line_code_hi = pos + 1u;
    }
  };

  auto reset_line = [&](uint32_t next_start) noexcept {
    line_start = next_start;
    line_has_code = false;
    line_code_lo = next_start;
    line_code_hi = next_start;
  };

  while (i < src_len) {
    char c = src_utf8[i];

    if (c == '\n') {
      if (line_has_code) {
        prev_code_lo = line_code_lo;
        prev_code_hi = line_code_hi;
      }
      in_line_comment = false;
      if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
      ++i;
      reset_line(i);
      continue;
    }

    if (in_line_comment) {
      if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
      ++i;
      continue;
    }
    if (in_block_comment) {
      if (c == '*' && i + 1u < src_len && src_utf8[i + 1u] == '/') {
        if (!append_bytes(src_utf8 + i, 2u)) return HEX_ERR_RESOURCE_LIMIT;
        i += 2u;
        in_block_comment = false;
      } else {
        if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
        ++i;
      }
      continue;
    }
    if (in_str) {
      record_code_byte(i);
      if (c == '\\' && i + 1u < src_len) {
        if (!append_bytes(src_utf8 + i, 2u)) return HEX_ERR_RESOURCE_LIMIT;
        if (src_utf8[i + 1u] == '\n') {
          i += 2u;
          reset_line(i);
        } else {
          record_code_byte(i + 1u);
          i += 2u;
        }
      } else {
        if (c == '"') in_str = false;
        if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
        ++i;
      }
      continue;
    }
    if (in_chr) {
      record_code_byte(i);
      if (c == '\\' && i + 1u < src_len) {
        if (!append_bytes(src_utf8 + i, 2u)) return HEX_ERR_RESOURCE_LIMIT;
        if (src_utf8[i + 1u] == '\n') {
          i += 2u;
          reset_line(i);
        } else {
          record_code_byte(i + 1u);
          i += 2u;
        }
      } else {
        if (c == '\'') in_chr = false;
        if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
        ++i;
      }
      continue;
    }

    if (c == '/' && i + 1u < src_len && src_utf8[i + 1u] == '/') {
      in_line_comment = true;
      if (!append_bytes(src_utf8 + i, 2u)) return HEX_ERR_RESOURCE_LIMIT;
      i += 2u;
      continue;
    }
    if (c == '/' && i + 1u < src_len && src_utf8[i + 1u] == '*') {
      in_block_comment = true;
      if (!append_bytes(src_utf8 + i, 2u)) return HEX_ERR_RESOURCE_LIMIT;
      i += 2u;
      continue;
    }
    if (c == '"') {
      record_code_byte(i);
      in_str = true;
      if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
      ++i;
      continue;
    }
    if (c == '\'') {
      record_code_byte(i);
      in_chr = true;
      if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
      ++i;
      continue;
    }

    // Match identifier-bounded `return <ws> <old_call> <ws?> ;`
    if (c == 'r' && (src_len - i > 6u) &&
        (i == 0u || !is_ident_char(src_utf8[i - 1u])) &&
        starts_with_lit(src_utf8 + i, src_len - i, "return") &&
        is_ascii_ws(src_utf8[i + 6u])) {
      uint32_t p = i + 6u;
      // C2-CAND-004 (tests/decompiler/part3-c2.test.mjs): return followed by
      // a newline and foo(); is one statement. Emit no line for an empty tail.
      while (p < src_len && is_ascii_ws(src_utf8[p])) ++p;
      if (old_call_len <= src_len - p &&
          eq_bytes(src_utf8 + p, old_call_len, old_call_utf8, old_call_len)) {
        uint32_t q = p + old_call_len;
        while (q < src_len && is_ascii_ws(src_utf8[q])) ++q;
        if (q < src_len && src_utf8[q] == ';') {
          bool wrap = false;
          if (line_has_code && line_code_lo < i) {
            wrap = needs_brace_wrap_for_prefix(src_utf8, line_code_lo, i, wrap_case);
          } else if (!line_has_code && prev_code_hi > prev_code_lo) {
            wrap = needs_brace_wrap_for_prefix(src_utf8, prev_code_lo, prev_code_hi, false);
          }

          // Extract leading indentation of current line
          uint32_t indent_end = line_start;
          while (indent_end < i && (src_utf8[indent_end] == ' ' || src_utf8[indent_end] == '\t')) {
            ++indent_end;
          }
          const uint32_t indent_len = indent_end - line_start;

          // Emit `new_call;` and `tail_ret` on SEPARATE lines so downstream `ida-style.js`
          // `isSimpleStmt` / `foldCalleeSaved` / copy-folding continue to recognize both lines!
          if (wrap && (!append_bytes("{\n", 2u) ||
                       !append_bytes(src_utf8 + line_start, indent_len) ||
                       !append_bytes("  ", 2u))) return HEX_ERR_RESOURCE_LIMIT;
          if (!append_bytes(new_call_utf8, new_call_len) || !append_char(';')) return HEX_ERR_RESOURCE_LIMIT;
          if (tail_ret_len && (!append_char('\n') ||
                               !append_bytes(src_utf8 + line_start, indent_len) ||
                               (wrap && !append_bytes("  ", 2u)) ||
                               !append_bytes(tail_ret_utf8, tail_ret_len))) return HEX_ERR_RESOURCE_LIMIT;
          if (wrap && (!append_char('\n') ||
                       !append_bytes(src_utf8 + line_start, indent_len) ||
                       !append_char('}'))) return HEX_ERR_RESOURCE_LIMIT;
          record_code_byte(q);
          i = q + 1u;
          continue;
        }
      }
    }

    record_code_byte(i);
    if (!append_char(c)) return HEX_ERR_RESOURCE_LIMIT;
    ++i;
  }

  *out_len = dst;
  return HEX_OK;
}

// ============================================================================
// 6. hex_classify_section
// ============================================================================
HEX_WASM_EXPORT("hex_classify_section")
uint32_t hex_classify_section(
    const char* name_ptr, uint32_t name_len,
    uint32_t elf_type,
    uint32_t macho_flags,
    uint64_t elf_flags,
    uint64_t file_size,
    uint32_t hints) {
  const char* full_name = name_ptr ? name_ptr : "";
  uint32_t full_len = name_ptr ? name_len : 0u;
  const char* sec_name = full_name;
  uint32_t sec_len = full_len;
  for (uint32_t i = 0u; i < full_len; ++i) {
    if (full_name[i] == ',') {
      sec_name = full_name + i + 1u;
      sec_len = full_len - i - 1u;
      break;
    }
  }

  uint32_t cls = 0u;
  const bool has_elf_meta = (hints & HEX_SEC_HINT_HAS_ELF_META) != 0u;
  const bool is_exec =
      ((hints & HEX_SEC_HINT_EXECUTABLE) != 0u) ||
      (has_elf_meta && ((elf_flags & 0x4ULL) != 0ULL));
  const bool is_readonly_hint = (hints & HEX_SEC_HINT_READONLY) != 0u;

  // 1. ZEROFILL / BSS check (Mach-O flags gated off when ELF metadata is present;
  //    file_size == 0 only triggers when not executable, not readOnly, and not SHT_PROGBITS).
  const uint32_t macho_sec_type = macho_flags & 0xFFu;
  const bool macho_zerofill = !has_elf_meta &&
                              (macho_sec_type == 1u /* S_ZEROFILL */ ||
                               macho_sec_type == 12u /* S_GB_ZEROFILL */ ||
                               macho_sec_type == 18u /* S_THREAD_LOCAL_ZEROFILL */);
  const bool name_is_bss =
      eq_lit_icase(sec_name, sec_len, ".bss") ||
      starts_with_lit_icase(sec_name, sec_len, ".bss.") ||
      eq_lit_icase(sec_name, sec_len, "__bss") ||
      eq_lit_icase(sec_name, sec_len, "__common") ||
      eq_lit_icase(sec_name, sec_len, "__huge");
  const bool is_zerofill =
      ((hints & (HEX_SEC_HINT_NOBITS | HEX_SEC_HINT_ZEROFILL)) != 0u) ||
      (elf_type == 8u /* SHT_NOBITS */) ||
      macho_zerofill ||
      ((hints & HEX_SEC_HINT_HAS_FILE_SIZE) != 0u && file_size == 0ULL &&
       !is_exec && !is_readonly_hint && elf_type != 1u /* SHT_PROGBITS */) ||
      name_is_bss;
  if (is_zerofill) cls |= HEX_SEC_CLASS_ZEROFILL;

  // 2. String data section check
  const bool is_str_sec =
      eq_lit(sec_name, sec_len, ".rodata") ||
      starts_with_lit(sec_name, sec_len, ".rodata.") ||
      starts_with_lit_icase(sec_name, sec_len, ".rodata$") ||
      eq_lit(sec_name, sec_len, "__cstring") ||
      eq_lit(sec_name, sec_len, "__const") ||
      eq_lit(sec_name, sec_len, "__data") ||
      eq_lit(sec_name, sec_len, "__cfstring") ||
      eq_lit_icase(sec_name, sec_len, ".rdata") ||
      starts_with_lit_icase(sec_name, sec_len, ".rdata.") ||
      starts_with_lit_icase(sec_name, sec_len, ".rdata$");
  if (is_str_sec && !is_zerofill) cls |= HEX_SEC_CLASS_STRING_DATA;

  // 3. Read-only data section check
  const bool name_is_rodata =
      eq_lit(sec_name, sec_len, ".rodata") ||
      starts_with_lit(sec_name, sec_len, ".rodata.") ||
      starts_with_lit_icase(sec_name, sec_len, ".rodata$") ||
      eq_lit_icase(sec_name, sec_len, ".rdata") ||
      starts_with_lit_icase(sec_name, sec_len, ".rdata.") ||
      starts_with_lit_icase(sec_name, sec_len, ".rdata$") ||
      eq_lit(sec_name, sec_len, "__cstring") ||
      eq_lit(sec_name, sec_len, "__const") ||
      eq_lit(sec_name, sec_len, "__ustring") ||
      eq_lit(sec_name, sec_len, "__oslog");
  const bool macho_ro_override = !has_elf_meta && !is_zerofill &&
      ((hints & HEX_SEC_HINT_WRITABLE_TRUE) == 0u) &&
      (eq_lit(sec_name, sec_len, "__cstring") ||
       eq_lit(sec_name, sec_len, "__const") ||
       eq_lit(sec_name, sec_len, "__ustring") ||
       eq_lit(sec_name, sec_len, "__oslog"));
  if (!is_zerofill && (!is_exec || macho_ro_override)) {
    if (has_elf_meta) {
      const bool elf_w = (elf_flags & 0x1ULL) != 0ULL;
      // C2-007 (tests/decompiler/part3-c2.test.mjs): .debug_info with zero
      // flags is not mapped. Require SHF_ALLOC when ELF metadata is available.
      const bool elf_a = (elf_flags & 0x2ULL) != 0ULL;
      if (!elf_w && elf_a && !eq_lit(sec_name, sec_len, ".data") && !starts_with_lit(sec_name, sec_len, ".data.")) {
        cls |= HEX_SEC_CLASS_RODATA;
      }
    } else if (((hints & HEX_SEC_HINT_WRITABLE_TRUE) == 0u) &&
               (is_readonly_hint || name_is_rodata)) {
      cls |= HEX_SEC_CLASS_RODATA;
    }
  }

  // 4. Writable data section check
  if (!is_exec && ((hints & HEX_SEC_HINT_WRITABLE_FALSE) == 0u)) {
    const bool name_is_writable =
        eq_lit(sec_name, sec_len, ".data") ||
        starts_with_lit(sec_name, sec_len, ".data.") ||
        eq_lit(sec_name, sec_len, "__data") ||
        name_is_bss;
    if (has_elf_meta) {
      if (((elf_flags & 0x1ULL) != 0ULL) || elf_type == 8u || name_is_writable) {
        cls |= HEX_SEC_CLASS_WRITABLE_DATA;
      }
    } else if (((hints & HEX_SEC_HINT_WRITABLE_TRUE) != 0u) || is_zerofill || name_is_writable) {
      cls |= HEX_SEC_CLASS_WRITABLE_DATA;
    }
  }

  return cls;
}

}  // extern "C"
