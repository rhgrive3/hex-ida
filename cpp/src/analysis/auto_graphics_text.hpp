#pragma once
#include "hex_abi.hpp"

// PR #10225: the unified engine is freestanding and has no <cstring>.
// Compare only the validated token bytes, including any embedded NULs.
// Exercised by tests/analysis/auto-depth-state-wasm.test.mjs.
namespace hex::graphics {
inline bool equal_bytes(const uint8_t* text, const char* token, size_t count) {
  for (size_t i = 0; i < count; ++i) {
    if (text[i] != static_cast<uint8_t>(token[i])) return false;
  }
  return true;
}

// REG-3D-WORDS (tests/analysis/auto-graphics-words.test.mjs). OpenMW is a 3D
// game with OpGetLineOfSight, OcclusionCallback and InitBoneCacheVisitor in its
// type names, and Luanti has BoneSceneNode. Both had no 3D lead, because only
// whole names of a list matched. Read an identifier as words instead: a word
// starts after a sign or a digit and at a capital. `target_bones`, `backbone`
// and `wishbone matrix` hold no word sequence of the lists, and one word such as
// "skeleton" (a monster) or "visible" (a window) is never enough.
inline uint8_t lower(uint8_t c) { return c >= 'A' && c <= 'Z' ? uint8_t(c + 32) : c; }
inline bool letter(uint8_t c) { c = lower(c); return c >= 'a' && c <= 'z'; }
inline bool capital(uint8_t c) { return c >= 'A' && c <= 'Z'; }
// REG-3D-ESCAPED-SPACE (tests/analysis/auto-graphics-words.test.mjs). The string
// list shows a line break as the two characters `\n`. In the shader line
// "\nprojectionMatrix * v" the name read as "nprojectionMatrix", so a matrix at
// the start of a line was no match.
inline bool escaped_space(const uint8_t* s, uint32_t len, uint32_t i) {
  return i + 1 < len && s[i] == '\\' && (s[i + 1] == 'n' || s[i + 1] == 't' || s[i + 1] == 'r');
}
inline bool after_escape(const uint8_t* s, uint32_t len, uint32_t i) { return i >= 2 && escaped_space(s, len, i - 2); }
inline bool word_start(const uint8_t* s, uint32_t len, uint32_t i) {
  if (!letter(s[i])) return false;
  if (!i || !letter(s[i - 1]) || after_escape(s, len, i)) return true;
  return capital(s[i]) && (!capital(s[i - 1]) || (i + 1 < len && letter(s[i + 1]) && !capital(s[i + 1])));
}
// `words` is in lower case with single spaces. In the text the words may stand
// together (CamelCase) or have one '_', '-' or space between them. A '.' in
// `words` allows no space: the texts of Angband, Brogue, Crawl and NetHack say
// "line of sight" to the player, and only a name such as GetLineOfSight is code.
inline bool words_at(const uint8_t* s, uint32_t len, uint32_t i, const char* words) {
  for (; *words; ++words) {
    if (*words == ' ' || *words == '.') {
      if (i < len && (s[i] == '_' || (*words == ' ' && (s[i] == '-' || s[i] == ' ')))) ++i;
      if (i >= len || !word_start(s, len, i)) return false;
    } else if (i >= len || lower(s[i++]) != uint8_t(*words)) return false;
  }
  return i == len || !letter(s[i]) || word_start(s, len, i);
}
struct Phrase { const char* words; uint32_t kind; };
// The kind of the first phrase in the list that the text holds, or 0.
template <size_t N>
inline uint32_t phrase_kind(const uint8_t* s, uint32_t len, const Phrase (&list)[N]) {
  size_t best = N;
  for (uint32_t i = 0; i < len; ++i) {
    if (!word_start(s, len, i)) continue;
    for (size_t k = 0; k < best; ++k)
      if (uint8_t(list[k].words[0]) == lower(s[i]) && words_at(s, len, i, list[k].words)) best = k;
  }
  return best < N ? list[best].kind : 0;
}
}
