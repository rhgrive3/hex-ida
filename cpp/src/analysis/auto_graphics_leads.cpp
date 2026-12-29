// What the matches of the five 3D classifiers are, and in which order they
// come. The classifiers say only which 3D word a name or text holds.
//
// REG-3D-ONE-API and REG-3D-SHADER-TEXT
// (tests/analysis/auto-graphics-lead-order.test.mjs). A 2D cocos2d-x game had
// _glClearDepthf twice, its stub with one caller and its pointer slot "without
// callers", and 16 shader sources and other texts among its 20 camera rows. One
// imported API is one lead, shader source is recognised by its syntax, and code
// comes before texts.
#include "hex_abi.hpp"
#include "auto_graphics_text.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using B = uint8_t;
using hex::graphics::equal_bytes;

constexpr U kMaxBatchBytes = 8u * 1024u * 1024u;
constexpr U kMaxItems = 131072u;
// Two names are compared for every pair of rows, so a batch of leads is small.
constexpr U kMaxLeads = 1024u;

bool valid_block(const void* block, U bytes) {
  const auto addr = reinterpret_cast<uintptr_t>(block);
  if (!block || (addr & 7u) != 0 || (bytes & 3u) != 0 || bytes > kMaxBatchBytes) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  if (!a) return false;
  const auto start = reinterpret_cast<uintptr_t>(a->base());
  return addr >= start && bytes <= a->used() && (addr - start) <= (a->used() - bytes);
#elif defined(__wasm__)
  return uint64_t(addr) + uint64_t(bytes) <= uint64_t(__builtin_wasm_memory_size(0)) * 65536ull;
#else
  return true;
#endif
}

inline bool digit(B c) { return c >= '0' && c <= '9'; }
inline bool ident(B c) { return hex::graphics::letter(c) || digit(c) || c == '_'; }

struct Token { const B* s; U len; };
template <size_t N> inline bool is(Token t, const char (&word)[N]) {
  return t.len == N - 1 && equal_bytes(t.s, word, N - 1);
}
template <size_t N> inline bool begins(Token t, const char (&word)[N]) {
  return t.len >= N - 1 && equal_bytes(t.s, word, N - 1);
}

// vec3, mat4x3, float4x4: `size` is what follows the base name.
bool dimension(const B* s, U len) {
  const auto one = [](B c) { return c >= '1' && c <= '4'; };
  return (len == 1 && one(s[0])) || (len == 3 && one(s[0]) && s[1] == 'x' && one(s[2]));
}
template <size_t N> bool sized(Token t, const char (&base)[N]) {
  return begins(t, base) && dimension(t.s + N - 1, t.len - U(N - 1));
}
bool scalar_type(Token t) { return is(t, "float") || is(t, "int") || is(t, "uint") || is(t, "bool") || is(t, "half"); }
bool vector_type(Token t) {
  if (t.len > 4 && (t.s[0] == 'i' || t.s[0] == 'u' || t.s[0] == 'b' || t.s[0] == 'd') && sized({t.s + 1, t.len - 1}, "vec")) return true;
  return sized(t, "vec") || sized(t, "mat") || sized(t, "float") || sized(t, "half") || sized(t, "int") || sized(t, "uint") ||
         begins(t, "sampler") || begins(t, "isampler") || begins(t, "usampler");
}

// Shader source by its syntax: a declaration such as `uniform mat4 m;`, a
// built-in variable that is assigned or renamed, or a statement that only HLSL,
// Metal or an ARB program has. "attribute" and "uniform" alone are words of a
// game text (Crawl: "choose an attribute to raise: strength, intelligence"),
// and one identifier such as gl_ModelViewMatrix is a name and not a source.
bool shader_source(const B* s, U len) {
  enum { kNone, kQualifier, kShortQualifier, kPrecision, kType, kPrecisionType, kName } state = kNone;
  bool builtin = false, assigned = false, semantic = false, colon = false, hash = false, space = false, metal = false, buffer = false;
  for (U i = 0; i < len;) {
    if (hex::graphics::escaped_space(s, len, i)) { i += 2; continue; }
    if (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') { ++i; continue; }
    if (!ident(s[i])) {
      const B c = s[i++];
      if (state == kName && (c == ';' || c == '=' || c == '[' || c == ',')) return true;
      if (state == kPrecisionType && c == ';') return true;
      if (c == ';' && (semantic || metal)) return true;
      if (c == '{' && buffer) return true;
      assigned |= c == '=';
      colon = c == ':';
      hash = c == '#';
      if (c == '!' && i == 1 && len > 7 && (equal_bytes(s, "!!ARBvp", 7) || equal_bytes(s, "!!ARBfp", 7))) return true;
      space = metal = false;
      state = kNone;
      continue;
    }
    const U first = i;
    while (i < len && ident(s[i])) ++i;
    const Token t{s + first, i - first};
    if (hash && (is(t, "define") || is(t, "version"))) assigned = true;
    hash = false;
    if (t.len > 3 && begins(t, "gl_") && hex::graphics::capital(t.s[3])) builtin = true;
    if (is(t, "metal_stdlib") || is(t, "CGPROGRAM") || is(t, "HLSLPROGRAM")) return true;
    metal = space && is(t, "metal");
    space = is(t, "namespace");
    if (is(t, "cbuffer")) buffer = true;
    if (colon && begins(t, "SV_")) semantic = true;
    colon = false;
    const bool precision = is(t, "lowp") || is(t, "mediump") || is(t, "highp");
    if (is(t, "attribute") || is(t, "uniform") || is(t, "varying")) state = kQualifier;
    else if (is(t, "in") || is(t, "out") || is(t, "inout")) state = kShortQualifier;
    else if (is(t, "precision")) state = kPrecision;
    else if (precision && (state == kQualifier || state == kShortQualifier || state == kPrecision)) { /* same state */ }
    else if (state == kPrecision) state = scalar_type(t) || vector_type(t) ? kPrecisionType : kNone;
    // `in int count,` is also a C# or IDL signature.
    else if (state == kQualifier) state = scalar_type(t) || vector_type(t) ? kType : kNone;
    else if (state == kShortQualifier) state = vector_type(t) ? kType : kNone;
    else state = state == kType ? kName : kNone;
  }
  return builtin && assigned;
}

enum : U { kText = 1, kImport = 2, kFunction = 4, kShader = 8, kDefined = 16, kCalled = 32 };
enum : U { kRoleFunction = 1, kRoleImport = 2, kRoleSymbol = 3, kRoleShader = 4, kRoleText = 5 };

struct Row { U off, len, flags; };

inline bool same_name(const B* text, const Row& a, const Row& b) {
  return a.len == b.len && a.len && equal_bytes(text + a.off, reinterpret_cast<const char*>(text + b.off), a.len);
}
// The selector `m:` is recorded as text, and a call goes through the stub
// `_objc_msgSend$m:`. A method also has its own name, `-[C m:]`, as a text when
// it logs. Neither text is another place in the program's 3D code.
bool names_symbol(const B* text, const Row& string, const Row& symbol) {
  static constexpr char kSend[] = "_objc_msgSend$";
  constexpr U n = sizeof(kSend) - 1;
  const B* s = text + string.off;
  if (string.len > 3 && (s[0] == '+' || s[0] == '-') && s[1] == '[') return same_name(text, string, symbol);
  const B* m = text + symbol.off;
  return string.len && symbol.len == n + string.len && equal_bytes(m, kSend, n) &&
         equal_bytes(m + n, reinterpret_cast<const char*>(s), string.len);
}

// The row that `i` belongs to. Entries of one import (its stub, its pointer
// slots) go together, and with the one other symbol of that name: an ELF .plt
// entry is recorded as an ordinary symbol. If two functions have the name (two
// static functions of a C program), the name does not say which one the slot
// is for, so the slot keeps its own lead.
U leader(const B* text, const Row* rows, U n, U i) {
  const Row& row = rows[i];
  if (row.flags & kShader) return i;
  U found = i, others = 0;
  if (row.flags & kText) {
    for (U k = 0; k < n; ++k)
      if (!(rows[k].flags & kText) && names_symbol(text, row, rows[k])) { found = k; ++others; break; }
    return others ? leader(text, rows, n, found) : i;
  }
  if (!(row.flags & kImport) || (row.flags & kDefined)) return i;
  U import = i, defined = i;
  bool code = (row.flags & kFunction) != 0;
  for (U k = 0; k < n; ++k) {
    if (k == i || (rows[k].flags & kText) || !same_name(text, row, rows[k])) continue;
    if (!(rows[k].flags & kImport) || (rows[k].flags & kDefined)) { defined = k; ++others; continue; }
    // The stub is code that can be opened, so it stands for the import.
    const bool k_code = (rows[k].flags & kFunction) != 0;
    if ((k_code && !code) || (k_code == code && k < import)) { import = k; code = k_code; }
  }
  return others == 1 ? defined : import;
}

U role(U flags) {
  if (flags & kShader) return kRoleShader;
  if (flags & kText) return kRoleText;
  if ((flags & kFunction) && !(flags & kImport)) return kRoleFunction;
  return flags & kImport ? kRoleImport : kRoleSymbol;
}

// Code that is called, then code without a direct caller (every Objective-C
// method), then the texts that code reads. The limit of a group cuts the end.
U tier(U role, bool called) {
  if (role == kRoleShader) return called ? 3 : 5;
  if (role == kRoleText) return called ? 2 : 6;
  return called ? 0 : role == kRoleFunction ? 1 : 4;
}
constexpr U kTiers = 7;

}  // namespace

/**
 * Buffer layout (base 8-byte aligned, offsets/total 4-byte aligned):
 *   [0 .. entries_offset)   : concatenated UTF-8 text
 *   mode 0, shader source   : entries u32[n*2] = { offset, length }
 *                             out     u32[n*2] = { 1 when shader source, 0 }
 *   mode 1, leads           : entries u32[n*4] = { offset, length, flags, 0 }
 *                             out     u32[n*3] = { leader row, role, n-th leader row in order }
 * flags: 1 text, 2 import entry, 4 function start, 8 shader source,
 *        16 a symbol with import entries already joined to it, 32 used by code
 * role : 1 function, 2 import, 3 other symbol, 4 shader source, 5 text
 * The order column holds 0xffffffff after the last leader. A name that is empty
 * in mode 1 is not compared.
 */
extern "C" HEX_WASM_EXPORT("hex_auto_graphics_leads")
HexStatus hex_auto_graphics_leads(B* buf, U total_bytes, U entries_offset, U out_offset, U n, U mode) {
  if (!valid_block(buf, total_bytes) || mode > 1 || n > (mode ? kMaxLeads : kMaxItems)) return HEX_ERR_INVALID_ARG;
  if ((entries_offset & 3u) || (out_offset & 3u) || entries_offset > out_offset || out_offset > total_bytes) return HEX_ERR_INVALID_ARG;
  const U in_words = mode ? 4 : 2, out_words = mode ? 3 : 2;
  if (uint64_t(entries_offset) + uint64_t(n) * in_words * 4 > out_offset) return HEX_ERR_INVALID_ARG;
  if (uint64_t(out_offset) + uint64_t(n) * out_words * 4 > total_bytes) return HEX_ERR_INVALID_ARG;
  const U* in = reinterpret_cast<const U*>(buf + entries_offset);
  U* out = reinterpret_cast<U*>(buf + out_offset);
  for (U i = 0; i < n; ++i)
    if (uint64_t(in[i * in_words]) + in[i * in_words + 1] > entries_offset) return HEX_ERR_INVALID_ARG;
  if (!mode) {
    for (U i = 0; i < n; ++i) {
      out[i * 2] = shader_source(buf + in[i * 2], in[i * 2 + 1]);
      out[i * 2 + 1] = 0;
    }
    return HEX_OK;
  }
  static Row rows[kMaxLeads];
  static U flags[kMaxLeads];
  for (U i = 0; i < n; ++i) {
    rows[i] = {in[i * 4], in[i * 4 + 1], in[i * 4 + 2]};
    flags[i] = rows[i].flags;
  }
  for (U i = 0; i < n; ++i) {
    const U lead = leader(buf, rows, n, i);
    out[i * 3] = lead;
    out[i * 3 + 2] = 0xffffffffu;
    // A text that names a symbol is no use of it: only its other entries are.
    if (lead != i && !(rows[i].flags & kText)) {
      flags[lead] |= rows[i].flags & kCalled;
      if (!(rows[lead].flags & kFunction)) flags[lead] |= kImport;
    }
  }
  U next = 0;
  for (U i = 0; i < n; ++i) out[i * 3 + 1] = role(flags[i]);
  for (U t = 0; t < kTiers; ++t)
    for (U i = 0; i < n; ++i)
      if (out[i * 3] == i && tier(out[i * 3 + 1], (flags[i] & kCalled) != 0) == t) out[3 * next++ + 2] = i;
  return HEX_OK;
}
