#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <new>
#include <string>
#include <string_view>
#include <utility>

#include "hex_demangle.hpp"

#define LLVM_DEMANGLE_DEMANGLECONFIG_H
#define DEMANGLE_STRINGVIEW_H
#define DEMANGLE_UTILITY_H

#define DEMANGLE_UNREACHABLE __builtin_unreachable()
#define DEMANGLE_ATTRIBUTE_UNUSED __attribute__((unused))
#define DEMANGLE_DUMP_METHOD
#define DEMANGLE_FALLTHROUGH [[fallthrough]]
#define DEMANGLE_ASSERT(__expr, __msg) assert((__expr) && (__msg))
#define DEMANGLE_NAMESPACE_BEGIN namespace llvm { namespace itanium_demangle {
#define DEMANGLE_NAMESPACE_END } }
#define DEMANGLE_ABI

DEMANGLE_NAMESPACE_BEGIN

inline bool starts_with(std::string_view self, char C) noexcept {
  return !self.empty() && *self.begin() == C;
}
inline bool starts_with(std::string_view haystack, std::string_view needle) noexcept {
  return haystack.size() >= needle.size() && haystack.substr(0, needle.size()) == needle;
}

class Node;

class OutputBuffer {
  static constexpr size_t kCap = 16384u;
  static constexpr uint32_t kMaxPrintSteps = 32768u;
  char* Buffer = nullptr;
  char InternalBuf[kCap]{};
  size_t CurrentPosition = 0;
  size_t BufferCapacity = kCap - 1u;
  uint32_t PrintSteps = 0u;
  bool Overflowed = false;
  bool PrintBudgetExceeded = false;

  OutputBuffer& writeUnsigned(uint64_t N, bool isNeg = false) {
    char Temp[24];
    char* TempPtr = Temp + sizeof(Temp);
    do {
      *--TempPtr = static_cast<char>('0' + (N % 10u));
      N /= 10u;
    } while (N);
    if (isNeg) *--TempPtr = '-';
    return operator+=(std::string_view(TempPtr, static_cast<size_t>((Temp + sizeof(Temp)) - TempPtr)));
  }

 public:
  OutputBuffer(char* StartBuf, size_t Size)
      : Buffer(StartBuf ? StartBuf : InternalBuf),
        BufferCapacity(StartBuf ? (Size > 0 ? Size - 1u : 0u) : (kCap - 1u)) {}
  OutputBuffer() : Buffer(InternalBuf), BufferCapacity(kCap - 1u) {}
  OutputBuffer(const OutputBuffer&) = delete;
  OutputBuffer& operator=(const OutputBuffer&) = delete;

  operator std::string_view() const { return std::string_view(Buffer, CurrentPosition); }

  void printLeft(const Node& N);
  void printRight(const Node& N);

  unsigned CurrentPackIndex = std::numeric_limits<unsigned>::max();
  unsigned CurrentPackMax = std::numeric_limits<unsigned>::max();

  struct {
    unsigned ParenDepth = 0;
    bool InsideTemplate = false;
  } TemplateTracker;

  bool isInParensInTemplateArgs() const { return TemplateTracker.ParenDepth > 0; }
  bool isInsideTemplateArgs() const { return TemplateTracker.InsideTemplate; }

  void printOpen(char Open = '(') {
    if (isInsideTemplateArgs()) TemplateTracker.ParenDepth++;
    *this += Open;
  }
  void printClose(char Close = ')') {
    if (isInsideTemplateArgs()) TemplateTracker.ParenDepth--;
    *this += Close;
  }

  OutputBuffer& operator+=(std::string_view R) {
    const size_t Size = R.size();
    if (Size == 0u) return *this;
    const size_t avail = (CurrentPosition < BufferCapacity) ? (BufferCapacity - CurrentPosition) : 0u;
    if (Size > avail) {
      Overflowed = true;
      if (avail > 0u) {
        std::memcpy(Buffer + CurrentPosition, R.data(), avail);
        CurrentPosition += avail;
      }
      return *this;
    }
    std::memcpy(Buffer + CurrentPosition, R.data(), Size);
    CurrentPosition += Size;
    return *this;
  }

  OutputBuffer& operator+=(char C) {
    if (CurrentPosition < BufferCapacity) {
      Buffer[CurrentPosition++] = C;
    } else if (C != '\0') {
      Overflowed = true;
    }
    return *this;
  }

  OutputBuffer& prepend(std::string_view R) {
    const size_t Size = R.size();
    if (Size == 0u) return *this;
    if (Size > BufferCapacity) {
      Overflowed = true;
      std::memcpy(Buffer, R.data(), BufferCapacity);
      CurrentPosition = BufferCapacity;
      return *this;
    }
    const size_t keep = (CurrentPosition + Size <= BufferCapacity)
                            ? CurrentPosition
                            : (BufferCapacity - Size);
    if (keep < CurrentPosition) Overflowed = true;
    if (keep > 0u) std::memmove(Buffer + Size, Buffer, keep);
    std::memcpy(Buffer, R.data(), Size);
    CurrentPosition = Size + keep;
    return *this;
  }

  OutputBuffer& operator<<(std::string_view R) { return (*this += R); }
  OutputBuffer& operator<<(char C) { return (*this += C); }
  OutputBuffer& operator<<(long long N) {
    const uint64_t mag = (N < 0) ? (static_cast<uint64_t>(-(N + 1)) + 1ULL) : static_cast<uint64_t>(N);
    return writeUnsigned(mag, N < 0);
  }
  OutputBuffer& operator<<(unsigned long long N) { return writeUnsigned(N, false); }
  OutputBuffer& operator<<(long N) { return operator<<(static_cast<long long>(N)); }
  OutputBuffer& operator<<(unsigned long N) { return operator<<(static_cast<unsigned long long>(N)); }
  OutputBuffer& operator<<(int N) { return operator<<(static_cast<long long>(N)); }
  OutputBuffer& operator<<(unsigned int N) { return operator<<(static_cast<unsigned long long>(N)); }

  void insert(size_t Pos, const char* S, size_t N) {
    if (N == 0u || Pos > CurrentPosition) return;
    if (Pos >= BufferCapacity) {
      Overflowed = true;
      return;
    }
    const size_t avail_after_pos = BufferCapacity - Pos;
    const size_t ins = (N <= avail_after_pos) ? N : avail_after_pos;
    if (ins < N) Overflowed = true;
    const size_t tail = CurrentPosition - Pos;
    const size_t max_tail = BufferCapacity - (Pos + ins);
    const size_t keep_tail = (tail <= max_tail) ? tail : max_tail;
    if (keep_tail < tail) Overflowed = true;
    if (keep_tail > 0u) std::memmove(Buffer + Pos + ins, Buffer + Pos, keep_tail);
    std::memcpy(Buffer + Pos, S, ins);
    CurrentPosition = Pos + ins + keep_tail;
  }

  size_t getCurrentPosition() const { return CurrentPosition; }
  void setCurrentPosition(size_t NewPos) {
    if (NewPos <= CurrentPosition) CurrentPosition = NewPos;
  }
  char back() const { return CurrentPosition > 0u ? Buffer[CurrentPosition - 1u] : '\0'; }
  bool empty() const { return CurrentPosition == 0u; }
  bool isOverflowed() const { return Overflowed; }
  bool isBudgetExceeded() const { return PrintBudgetExceeded; }
  bool consumePrintStep() {
    if (Overflowed || PrintBudgetExceeded) return false;
    if (++PrintSteps > kMaxPrintSteps) {
      PrintBudgetExceeded = true;
      return false;
    }
    return true;
  }
  char* getBuffer() {
    Buffer[CurrentPosition] = '\0';
    return Buffer;
  }
  char* getBufferEnd() { return CurrentPosition > 0u ? (Buffer + CurrentPosition - 1u) : Buffer; }
  size_t getBufferCapacity() const { return BufferCapacity; }
};

template <class T>
class ScopedOverride {
  T& Loc;
  T Original;

 public:
  ScopedOverride(T& Loc_) : ScopedOverride(Loc_, Loc_) {}
  ScopedOverride(T& Loc_, T NewVal) : Loc(Loc_), Original(Loc_) { Loc_ = std::move(NewVal); }
  ~ScopedOverride() { Loc = std::move(Original); }
  ScopedOverride(const ScopedOverride&) = delete;
  ScopedOverride& operator=(const ScopedOverride&) = delete;
};

DEMANGLE_NAMESPACE_END

#define HEX_DEMANGLE_OUTPUT_BUDGET 1
#include "../../third_party/llvm-demangle/ItaniumDemangle.h"

namespace llvm::itanium_demangle {
const char* parse_discriminator(const char* first, const char* last) {
  if (first != last && *first == '_') {
    ++first;
    while (first != last && std::isdigit(static_cast<unsigned char>(*first))) ++first;
  }
  return first;
}
}  // namespace llvm::itanium_demangle

namespace {

class TestAllocator {
  static constexpr size_t kCap = 256u * 1024u;
  alignas(8) uint8_t buf_[kCap]{};
  size_t cursor_ = 0u;

 public:
  void reset() { cursor_ = 0u; }
  void* allocate(size_t n) {
    if (n == 0u) n = 1u;
    const size_t aligned = (cursor_ + 7u) & ~size_t(7u);
    if (aligned + n > kCap) return nullptr;
    cursor_ = aligned + n;
    return buf_ + aligned;
  }
  template <typename T, typename... Args>
  T* makeNode(Args&&... args) {
    void* mem = allocate(sizeof(T));
    if (!mem) return nullptr;
    return new (mem) T(std::forward<Args>(args)...);
  }
  void* allocateNodeArray(size_t sz) {
    return allocate(sz * sizeof(llvm::itanium_demangle::Node*));
  }
};

std::string make_itanium_b36_bomb(int steps) {
  std::string s = "_Z1f1A";
  for (int i = 0; i < steps; ++i) {
    const char ch = static_cast<char>('B' + (i % 25));
    std::string ref = "S_";
    if (i > 0) {
      int idx = 2 * i - 1;
      std::string b36;
      do {
        int rem = idx % 36;
        b36.push_back(static_cast<char>(rem < 10 ? ('0' + rem) : ('A' + (rem - 10))));
        idx /= 36;
      } while (idx > 0);
      std::string rev(b36.rbegin(), b36.rend());
      ref = "S" + rev + "_";
    }
    s += "1";
    s.push_back(ch);
    s += "I" + ref + ref + "E";
  }
  return s;
}

}  // namespace

int main() {
  // 1. Valid complex C++ Itanium symbol must still demangle accurately.
  {
    const char* sym = "_ZNSt3__16vectorIiNS_9allocatorIiEEE9push_backERKi";
    llvm::itanium_demangle::ManglingParser<TestAllocator> parser(sym, sym + std::strlen(sym));
    auto* ast = parser.parse();
    assert(ast != nullptr);
    llvm::itanium_demangle::OutputBuffer ob;
    ast->print(ob);
    assert(!ob.isOverflowed() && !ob.isBudgetExceeded());
    const std::string_view sv(ob);
    assert(sv.find("push_back") != std::string_view::npos);
  }

  // 2. Base-36 exponential substitution bombs (n=20, 25, 30) must abort in < 50ms.
  for (int steps : {20, 25, 30}) {
    const std::string bomb = make_itanium_b36_bomb(steps);
    const auto t0 = std::chrono::steady_clock::now();
    llvm::itanium_demangle::ManglingParser<TestAllocator> parser(bomb.data(), bomb.data() + bomb.size());
    auto* ast = parser.parse();
    assert(ast != nullptr);
    llvm::itanium_demangle::OutputBuffer ob;
    ast->print(ob);
    const auto dt_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - t0).count();
    assert(ob.isOverflowed() || ob.isBudgetExceeded());
    assert(dt_ms < 50);
    std::printf("  bomb n=%d (len=%zu): overflow=%d budget=%d dt=%lld ms\n",
                steps, bomb.size(), ob.isOverflowed() ? 1 : 0, ob.isBudgetExceeded() ? 1 : 0,
                static_cast<long long>(dt_ms));
  }

  std::printf("test_demangler_dos_native: ALL PASS\n");
  return 0;
}
