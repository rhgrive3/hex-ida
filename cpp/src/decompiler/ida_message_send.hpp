#pragma once
// Objective-C message sends in decompiler text (`[recv sel]`, `[recv sel:arg]`).
//
// REG-IDA-MESSAGE-SEND-IS-CALL: `[x setSdkPackage:v]` has no `name(`, so the
// call tests read it as a side-effect-free value. For
//   `x0_8 = [x20 setSdkPackage:x19];`  with `x0_8` never read
// the write-only pass then removed the whole statement (0x1016f94f0 of
// bainary-test). It must stay as `[x20 setSdkPackage:x19];`.
// Mirror: js/decompiler/ida-style-lex.js.
// Test: tests/decompiler/ida-call-conservation.test.mjs.

#include <stdint.h>

// `noinline inline`: one copy in the engine, which has a size budget.
namespace hex_ida_msg {

inline bool ws(char c) { return c == ' ' || (c >= '\t' && c <= '\r'); }
inline bool word(char c) {
  return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}
inline bool word_start(char c) { return word(c) && !(c >= '0' && c <= '9'); }

__attribute__((noinline)) inline bool has_top_ternary(const char* p, uint32_t from, uint32_t to) {
  int32_t depth = 0;
  for (uint32_t i = from; i < to; ++i) {
    if (p[i] == '(' || p[i] == '[') ++depth;
    else if (p[i] == ')' || p[i] == ']') --depth;
    else if (p[i] == '?' && depth == 0) return true;
  }
  return false;
}

// End index of the message send opening at `[`, -1 for no match (including
// a subscript), or kDepthLimit if the delimiters could not be verified.
inline constexpr int32_t kDepthLimit = -2;
__attribute__((noinline)) inline int32_t message_send_end(const char* p, uint32_t n, uint32_t open) {
  if (open >= n || p[open] != '[') return -1;
  uint32_t b = open;
  while (b > 0u && ws(p[b - 1u])) --b;
  if (b > 0u) {
    const char prev = p[b - 1u];
    if (prev == ']') return -1;
    if (word(prev)) {
      uint32_t w = b;
      while (w > 0u && word(p[w - 1u])) --w;
      const bool is_return = b - w == 6u && p[w] == 'r' && p[w + 1u] == 'e' && p[w + 2u] == 't' &&
                             p[w + 3u] == 'u' && p[w + 4u] == 'r' && p[w + 5u] == 'n';
      if (!is_return) return -1;
    }
  }
  // B3-003: [a b: c) and [a b: (c}] must not become calls. Require
  // matching delimiters (test_objc_snapshot_and_delimiters).
  char closers[256];
  uint32_t depth = 0;
  char quote = 0;
  bool selector = false;
  for (uint32_t i = open; i < n; ++i) {
    const char c = p[i];
    if (quote) {
      if (c == '\\') ++i;
      else if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') { quote = c; continue; }
    if (c == '[' || c == '(' || c == '{') {
      // PR #10198 (test_message_send_depth): [recv sel: x] with 256
      // parentheses around x may have effects. Keep it out of both pure
      // expressions and verified bare calls, even if the receiver overflows.
      if (depth == sizeof(closers)) return kDepthLimit;
      closers[depth++] = c == '[' ? ']' : c == '(' ? ')' : '}';
    } else if (c == ']' || c == ')' || c == '}') {
      if (closers[--depth] != c) return -1;
      if (depth == 0) return selector ? static_cast<int32_t>(i) : -1;
    } else if (depth == 1 && !selector && ws(p[i - 1u]) && (word_start(c) || c == ':')) {
      uint32_t e = i;
      while (e < n && word(p[e])) ++e;
      while (e < n && ws(p[e])) ++e;
      if (e < n && (p[e] == ']' || p[e] == ':')) {
        uint32_t r = i - 1u;
        while (r > open && ws(p[r])) --r;
        const char o = p[r];
        if (r > open && (word(o) || o == ')' || o == ']' || o == '"' || o == '\'') &&
            !has_top_ternary(p, open + 1u, i)) {
          selector = true;
        }
      }
    }
  }
  return -1;
}

__attribute__((noinline)) inline bool has_message_send(const char* p, uint32_t n) {
  char quote = 0;
  for (uint32_t i = 0u; i < n; ++i) {
    const char c = p[i];
    if (quote) {
      if (c == '\\') ++i;
      else if (c == quote) quote = 0;
      continue;
    }
    if (c == '"' || c == '\'') quote = c;
    else if (c == '[' && message_send_end(p, n, i) != -1) return true;
  }
  return false;
}

// True when the text is one whole message send.
inline bool is_whole_message_send(const char* p, uint32_t n) {
  const int32_t end = message_send_end(p, n, 0u);
  return end >= 0 && static_cast<uint32_t>(end) == n - 1u;
}

}  // namespace hex_ida_msg
