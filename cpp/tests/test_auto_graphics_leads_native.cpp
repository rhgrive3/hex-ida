// REG-3D-ONE-API, REG-3D-SHADER-TEXT: which entries are one lead, what a lead
// is, and which texts are shader source. The texts are from cocos2d-x, Luanti,
// Solarus, FreeDink, FreedroidRPG, Endless Sky, Crawl and NetHack.
#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

extern "C" HexStatus hex_auto_graphics_leads(uint8_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);

namespace {

struct In { std::string name; uint32_t flags; };
std::vector<uint32_t> run(const std::vector<In>& rows, uint32_t mode) {
  const uint32_t n = uint32_t(rows.size()), in_words = mode ? 4 : 2, out_words = mode ? 3 : 2;
  uint32_t bytes = 0;
  for (const auto& row : rows) bytes += uint32_t(row.name.size());
  const uint32_t entries = (bytes + 3) & ~3u, out = entries + n * in_words * 4, total = out + n * out_words * 4;
  std::vector<uint64_t> block(total / 8 + 1);
  auto* buf = reinterpret_cast<uint8_t*>(block.data());
  uint32_t at = 0;
  for (uint32_t i = 0; i < n; ++i) {
    const uint32_t row[4] = {at, uint32_t(rows[i].name.size()), rows[i].flags, 0};
    std::memcpy(buf + at, rows[i].name.data(), rows[i].name.size());
    std::memcpy(buf + entries + i * in_words * 4, row, in_words * 4);
    at += row[1];
  }
  assert(hex_auto_graphics_leads(buf, total, entries, out, n, mode) == HEX_OK);
  std::vector<uint32_t> result(n * out_words);
  if (n) std::memcpy(result.data(), buf + out, n * out_words * 4);
  return result;
}
bool shader(const std::string& text) { return run({{text, 0}}, 0)[0] == 1; }

enum : uint32_t { kText = 1, kImport = 2, kFunction = 4, kShader = 8, kDefined = 16, kCalled = 32 };

}  // namespace

int main() {
  // Escaped as in the string list (`\n` is two characters) and with real breaks.
  for (const char* text : {
           "\\t\\t\\nattribute vec4 a_position;\\t\\t\\nattribute vec2 a_texCoord;",
           "uniform mat4 CC_PMatrix;\\nuniform mat4 CC_MVMatrix;\\nuniform mat4 CC_MVPMatrix;\\n",
           "\n\t\tuniform highp mat4 mWorldView;\n\t\tuniform highp mat4 mWorldViewProj;",
           "\\n#define mWorldView gl_ModelViewMatrix\\n#define mWorldViewProj gl_ModelViewProjectionMatrix",
           "#version 120\nvoid main() {\tgl_Position = gl_ModelViewProjectionMatrix * gl_Vertex;",
           "in vec2 vert;\nvoid main() {}", "precision mediump float;", "uniform sampler2D tex[4];void main() {",
           "\nCOMPAT_ATTRIBUTE vec2 sol_vertex;\nuniform mat4 sol_mvp_matrix;", "uniform bool rgb;",
           "cbuffer Camera : register(b0) { float4x4 ViewProjection; };",
           "struct V { float4 pos : SV_POSITION; }; float4x4 ViewMatrix;",
           "#include <metal_stdlib>\nusing namespace metal;", "using namespace metal;", "!!ARBvp1.0\nPARAM mvp[4] = { state.matrix.mvp };"})
    assert(shader(text));
  for (const char* text : {
           "", "CC_MVPMatrix", "gl_ModelViewMatrix", "gl_Position", "u_projectionMatrix",
           "Upon gaining levels 3, 9, 15, etc., you get to choose an attribute to raise: strength, intelligence",
           "Choose attribute for when %s is '%s':", "Invalid attribute ID {}", "Getting uniform or attribute location for \"",
           "split point uniform logarithmic ratio", "a sword in vec2;", "a shield made of metal;", "attribute argument;",
           "vertex shader must write gl_Position;", "projectionMatrix = %f", "uniform", "in int count, out int size)", "\\", "\\n",
           "arCamera:viewMatrixForOrientation:"})
    assert(!shader(text));

  // The Mach-O entries of the report: stub, then pointer slot of the same API.
  {
    const auto r = run({{"_glClearDepthf", kImport | kFunction | kCalled}, {"_glDepthMask", kImport | kFunction | kCalled},
                        {"_glClearDepthf", kImport}, {"_glDepthMask", kImport}}, 1);
    const std::vector<uint32_t> want = {0, 2, 0, 1, 2, 1, 0, 2, ~0u, 1, 2, ~0u};
    assert(r == want);
  }
  // Slot first, and a slot that code reads: the use counts for the stub's lead.
  {
    const auto r = run({{"f", kFunction}, {"_glDepthFunc", kImport | kCalled}, {"_glDepthFunc", kImport | kFunction}}, 1);
    assert(r[3] == 2 && r[6] == 2 && r[2] == 2 && r[5] == 0);
  }
  // ELF records the .plt entry as an ordinary symbol, and a vtable has slots too.
  {
    const auto r = run({{"glDepthFunc", kCalled}, {"glDepthFunc", kImport}, {"glDepthFunc", kImport}}, 1);
    assert(r[0] == 0 && r[1] == 2 && r[3] == 0 && r[6] == 0 && r[5] == ~0u);
    // The same in a later batch, where the lead already carries its import.
    const auto s = run({{"glDepthFunc", kImport | kDefined | kCalled}, {"glDepthFunc", kImport}}, 1);
    assert(s[0] == 0 && s[1] == 2 && s[3] == 0);
  }
  // Two functions with one name are two leads, and the slot belongs to neither.
  {
    const auto r = run({{"viewMatrix", kFunction}, {"viewMatrix", kFunction}, {"viewMatrix", kImport}, {"viewMatrix", kImport}}, 1);
    assert(r[0] == 0 && r[3] == 1 && r[6] == 2 && r[9] == 2 && r[1] == 1 && r[7] == 2);
  }
  // A defined function that has its own slot stays a function.
  {
    const auto r = run({{"GetViewMatrix", kFunction}, {"GetViewMatrix", kImport | kCalled}}, 1);
    assert(r[3] == 0 && r[1] == 1);
  }
  // Objective-C: the selector text belongs to its message stub, and the method's
  // own name to the method. Other texts, and an API name that is loaded by
  // name (Luanti: "glClearDepth"), are their own evidence.
  {
    const auto r = run({{"m:", kText | kCalled}, {"_objc_msgSend$m:", kImport | kFunction | kCalled}, {"+[C m:]", kFunction},
                        {"+[C m:]", kText | kCalled}, {"glDepthMask", kText | kCalled}, {"glDepthMask", kCalled}, {"m", kText}}, 1);
    const uint32_t lead[] = {1, 1, 2, 2, 4, 5, 6};
    for (uint32_t i = 0; i < 7; ++i) assert(r[i * 3] == lead[i]);
    assert(r[1 * 3 + 1] == 2 && r[2 * 3 + 1] == 1 && r[4 * 3 + 1] == 5 && r[5 * 3 + 1] == 3);
    // Stub, symbol, uncalled method, text that code reads, unread text.
    const uint32_t order[] = {1, 5, 2, 4, 6, ~0u, ~0u};
    for (uint32_t i = 0; i < 7; ++i) assert(r[i * 3 + 2] == order[i]);
  }
  // Order: called code, other functions, read texts, read shaders, the rest.
  {
    const auto r = run({{"a", kText}, {"b", kText | kShader | kCalled}, {"c", 0}, {"d", kText | kShader}, {"e", kText | kCalled},
                        {"f", kFunction}, {"g", kFunction | kCalled}, {"", kImport}, {"", kImport}}, 1);
    const uint32_t order[] = {6, 5, 4, 1, 2, 7, 8, 3, 0};
    for (uint32_t i = 0; i < 9; ++i) assert(r[i * 3 + 2] == order[i]);
    assert(r[1 * 3 + 1] == 4 && r[3 * 3 + 1] == 4);
  }
  // Invalid calls change nothing.
  {
    alignas(8) uint8_t buf[64] = {};
    auto* words = reinterpret_cast<uint32_t*>(buf);
    words[12] = 0xdeadbeef;  // the output
    words[5] = 99;
    assert(hex_auto_graphics_leads(buf, 64, 16, 48, 1, 1) == HEX_ERR_INVALID_ARG && words[12] == 0xdeadbeef);
    words[5] = 0;
    assert(hex_auto_graphics_leads(nullptr, 64, 16, 48, 1, 1) == HEX_ERR_INVALID_ARG);
    assert(hex_auto_graphics_leads(buf, 64, 16, 48, 1, 2) == HEX_ERR_INVALID_ARG);
    assert(hex_auto_graphics_leads(buf, 64, 16, 48, 2, 1) == HEX_ERR_INVALID_ARG);
    assert(hex_auto_graphics_leads(buf, 64, 17, 48, 1, 1) == HEX_ERR_INVALID_ARG);
    assert(hex_auto_graphics_leads(buf, 64, 16, 48, 5000, 1) == HEX_ERR_INVALID_ARG);
    assert(hex_auto_graphics_leads(buf, 64, 16, 48, 0, 1) == HEX_OK);
  }
  std::puts("test_auto_graphics_leads_native: PASS");
  return 0;
}
