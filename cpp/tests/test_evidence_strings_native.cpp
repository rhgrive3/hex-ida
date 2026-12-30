// REG-EVIDENCE-STRINGS. Rules and parity: tests/evidence-strings.test.mjs. Here:
// every read stays inside the packet, whatever its header and bytes say.
#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

extern "C" int32_t hex_evidence_strings(uint8_t* data, uint32_t total, uint32_t op, uint32_t n, uint32_t m);

namespace {
constexpr uint32_t kRow = 40, kItem = 80, kCells = 256, kNone = 0xffffffffu;

// An allocation of exactly the size of the packet, so ASan sees one byte more.
int32_t run(const std::vector<uint8_t>& packet, uint32_t op, uint32_t n, uint32_t m, std::vector<uint8_t>* out = nullptr) {
  auto* data = static_cast<uint8_t*>(std::malloc(packet.size()));
  std::memcpy(data, packet.data(), packet.size());
  const int32_t result = hex_evidence_strings(data, uint32_t(packet.size()), op, n, m);
  if (out) out->assign(data, data + packet.size());
  std::free(data);
  return result;
}
void put(std::vector<uint8_t>& packet, size_t at, uint32_t value) { std::memcpy(packet.data() + at, &value, 4); }
uint32_t get(const std::vector<uint8_t>& packet, size_t at) { uint32_t value; std::memcpy(&value, packet.data() + at, 4); return value; }

std::vector<uint8_t> item(const std::vector<uint8_t>& bytes, uint32_t length, uint32_t first, uint32_t window) {
  std::vector<uint8_t> packet(kItem + kCells * 16, 0);
  put(packet, 0, 0x1000);
  const uint32_t values[] = {length, first, kNone, kNone, 0, 0, 0, window, 0, 0};
  for (uint32_t i = 0; i < 10; ++i) put(packet, 16 + i * 4, values[i]);
  packet.insert(packet.end(), bytes.begin(), bytes.end());
  return packet;
}
}  // namespace

int main() {
  // A table that ends with the packet, and the same one cut by one byte.
  std::vector<uint8_t> table(32, 0);
  std::memcpy(table.data(), "maxCountdelay", 13);
  table[23] = 0xe8; table[31] = 0xe5;
  std::vector<uint8_t> out;
  assert(run(item(table, 13, 0, 32), 1, 1, kCells, &out) == 1);
  assert(get(out, 56) == 5 && get(out, 68) == 2);
  assert(out[kItem] == 8 && !std::memcmp(&out[kItem + 1], "maxCount", 9) && out[kItem + 16] == 5 && !std::memcmp(&out[kItem + 17], "delay", 6));
  table.pop_back();
  assert(run(item(table, 13, 0, 31), 1, 1, kCells, &out) == 1 && get(out, 56) == 0);
  // The number before a text, and lengths that do not fit.
  const std::vector<uint8_t> glued = {'?', 'S', 'c', 'o', 'r', 'e'};
  assert(run(item(glued, 6, 1, 6), 1, 1, kCells, &out) == 1 && get(out, 56) == 2 && get(out, 60) == 1);
  assert(run(item(glued, 7, 1, 6), 1, 1, kCells) == -1);
  assert(run(item(glued, 6, 6, 6), 1, 1, kCells) == -1);
  assert(run(item(glued, 6, 1, 7), 1, 1, kCells) == -1);
  assert(run(item(glued, 6, 1, 6), 1, 1, kCells - 1) == -1);
  assert(run(item(glued, 6, 1, 6), 1, 0x7fffffff, kCells) == -1);
  assert(run(item(glued, 6, 1, 6), 0, 1, 0xffffffff) == -1);
  assert(run(item(glued, 6, 1, 6), 2, 1, 0x7fffffff) == -1);
  uint64_t odd[8] = {};
  assert(hex_evidence_strings(reinterpret_cast<uint8_t*>(odd) + 1, 48, 0, 1, 0) == -1);
  assert(hex_evidence_strings(nullptr, 48, 0, 1, 0) == -1);
  // Which bytes are a text: two characters, one, a cut one. The lengths must cover the bytes.
  std::vector<uint8_t> some(16);
  for (const uint8_t b : {0x61, 0x62, 0xe6, 0xb0, 0xb4, 0x61, 0xe6}) some.push_back(b);
  put(some, 0, 2); put(some, 4, 3); put(some, 8, 2);
  assert(run(some, 3, 3, 7, &out) == 3 && get(out, 0) == 2 && get(out, 4) == 0 && get(out, 8) == 0);
  assert(run(some, 3, 3, 6) == -1 && run(some, 3, 2, 7) == -1 && run(some, 3, 0x7fffffff, 7) == -1);
  put(some, 8, 3);
  assert(run(some, 3, 3, 7) == -1);
  // Random packets.
  uint32_t seed = 7;
  auto next = [&seed] { return seed = seed * 1664525u + 1013904223u, seed >> 8; };
  for (int round = 0; round < 20000; ++round) {
    std::vector<uint8_t> bytes(2 + next() % 80);
    for (auto& b : bytes) { const uint32_t k = next() % 8; b = k < 2 ? 0 : k < 5 ? 'a' + k : k == 5 ? 0xe0 + next() % 16 : uint8_t(next()); }
    const uint32_t size = uint32_t(bytes.size()), length = 2 + next() % size;
    auto packet = item(bytes, length, next() % 3 ? next() % length : kNone, size);
    put(packet, 24, next() % 2 ? next() % length : kNone);
    put(packet, 52, next() * 251u);
    run(packet, 1, 1, kCells);
    std::vector<uint8_t> refs(kRow * 2 + 17 * 3);
    for (auto& b : refs) b = uint8_t(next() % 3);
    run(refs, 0, 2, 3);
    // Two rows, three uses: whatever the order and the lengths.
    std::vector<uint8_t> uses(kRow * 2 + 64 * 3, 0);
    for (uint32_t i = 0; i < 2; ++i) { put(uses, i * kRow, 0x1000 + i * 32); put(uses, i * kRow + 16, next() % 40); }
    for (uint32_t i = 0; i < 3; ++i) {
      put(uses, kRow * 2 + i * 64, 0x1000 + next() % 70);
      for (uint32_t k = 0; k < 12; ++k) put(uses, kRow * 2 + i * 64 + 16 + k * 4, k == 4 ? 0x91000021u : next() % 2 ? 0x52800002u | (next() % 40) << 5 : next() * 251u);
    }
    if (run(uses, 2, 2, 3, &out) == 2) for (uint32_t i = 0; i < 3; ++i) assert(get(out, kRow * 2 + i * 64 + 8) <= 40);
  }
  std::puts("evidence strings: ok");
}
