#include "x86_64_decomp.hpp"
#include "decompiler/user_context_apply.hpp"
#include "../cfg/loop_engine.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex {
namespace runtime {
hex::Arena* shared_emit_arena();
hex::Arena* shared_scratch_arena();
}  // namespace runtime
}  // namespace hex
#endif

namespace {

constexpr uint32_t kMaxX86Bytes = 4096u;
constexpr uint32_t kMaxX86Insns = 128u;
constexpr uint32_t kMaxX86Blocks = 64u;
constexpr uint32_t kMaxStackSlots = 32u;
constexpr uint32_t kMaxEmitBytes = 256u * 1024u;
constexpr uint8_t kRegNone = 0xffu;

#if !defined(HEX_UNIFIED_WASM)
constexpr uint32_t kX86WorkArenaBytes = 4u * 1024u * 1024u;
constexpr uint32_t kX86EmitArenaBytes = 1024u * 1024u;

alignas(16) uint8_t g_x86_work_storage[kX86WorkArenaBytes];
alignas(16) uint8_t g_x86_emit_storage[kX86EmitArenaBytes];

hex::Arena g_x86_work_arena;
hex::Arena g_x86_emit_arena;
bool g_x86_arenas_init = false;

void ensure_x86_arenas() {
  if (!g_x86_arenas_init) {
    g_x86_work_arena.init_fixed(g_x86_work_storage, sizeof(g_x86_work_storage));
    g_x86_emit_arena.init_fixed(g_x86_emit_storage, sizeof(g_x86_emit_storage));
    g_x86_arenas_init = true;
  }
}
#endif

hex::Arena& x86_work_arena() {
#if defined(HEX_UNIFIED_WASM)
  return *hex::runtime::shared_scratch_arena();
#else
  ensure_x86_arenas();
  return g_x86_work_arena;
#endif
}

hex::Arena& x86_emit_arena() {
#if defined(HEX_UNIFIED_WASM)
  return *hex::runtime::shared_emit_arena();
#else
  ensure_x86_arenas();
  return g_x86_emit_arena;
#endif
}

struct X86Output {
  const char* text;
  uint32_t text_len;
  const HexLineMapEntry* linemap;
  uint32_t linemap_count;
  bool user_ctx_applied;
};

X86Output g_x86_output{};

void clear_x86_last_output() {
  g_x86_output = {};
}

// ---------------------------------------------------------------------------
// x86-64 WASM External Context (symbols, C strings, rodata / jump tables)
// Freestanding fixed-capacity storage, reset by hex_x86_64_ctx_reset().
// ---------------------------------------------------------------------------
constexpr uint32_t kMaxX86CtxSymbols = 256u;
constexpr uint32_t kMaxX86CtxStrings = 128u;
constexpr uint32_t kMaxX86CtxRodata = 32u;

struct X86CtxSymbol {
  uint64_t addr;
  int64_t addend;
  char name[128];
  uint32_t name_len;
  int32_t param_count;  // -1 => unknown
  uint32_t flags;
};

struct X86CtxString {
  uint64_t addr;
  char data[512];
  uint32_t len;
};

struct X86CtxRodata {
  uint64_t addr;
  uint8_t data[1024];
  uint32_t len;
};

struct X86Context {
  X86CtxSymbol syms[kMaxX86CtxSymbols];
  X86CtxString strs[kMaxX86CtxStrings];
  X86CtxRodata rodata[kMaxX86CtxRodata];
  uint32_t sym_count;
  uint32_t str_count;
  uint32_t rodata_count;
  bool active;
  bool clean_mode;
};

X86Context g_x86_ctx{};

static bool bytes_eq_cstr(const char* s, uint32_t len, const char* lit);

static bool is_section_stub_sym_name(const char* name, uint32_t len) {
  return bytes_eq_cstr(name, len, ".text") || bytes_eq_cstr(name, len, "_text") ||
         bytes_eq_cstr(name, len, ".data") || bytes_eq_cstr(name, len, "_data") ||
         bytes_eq_cstr(name, len, ".rdata") || bytes_eq_cstr(name, len, "_rdata") ||
         bytes_eq_cstr(name, len, ".bss") || bytes_eq_cstr(name, len, "_bss");
}

static const X86CtxSymbol* find_ctx_symbol(uint64_t addr) {
  const X86CtxSymbol* fallback = nullptr;
  for (uint32_t i = 0u; i < g_x86_ctx.sym_count; ++i) {
    if (g_x86_ctx.syms[i].addr == addr) {
      if (!is_section_stub_sym_name(g_x86_ctx.syms[i].name, g_x86_ctx.syms[i].name_len)) {
        return &g_x86_ctx.syms[i];
      }
      if (!fallback) fallback = &g_x86_ctx.syms[i];
    }
  }
  return fallback;
}

static const X86CtxString* find_ctx_string(uint64_t addr) {
  for (uint32_t i = 0u; i < g_x86_ctx.str_count; ++i) {
    if (g_x86_ctx.strs[i].addr == addr) return &g_x86_ctx.strs[i];
  }
  return nullptr;
}

static const X86CtxRodata* find_ctx_rodata(uint64_t addr) {
  for (uint32_t i = 0u; i < g_x86_ctx.rodata_count; ++i) {
    if (g_x86_ctx.rodata[i].addr == addr) return &g_x86_ctx.rodata[i];
  }
  return nullptr;
}

static bool bytes_eq_cstr(const char* s, uint32_t len, const char* lit) {
  uint32_t i = 0u;
  while (i < len && lit[i] != '\0') {
    if (s[i] != lit[i]) return false;
    ++i;
  }
  return i == len && lit[i] == '\0';
}

// Lookup known C / POSIX / Win32 library function arity.
// Returns >= 0 for fixed arity, -1 for unknown, -2 for format variadics,
// or kOpenArity for a mode argument determined by the flags.
constexpr int32_t kOpenArity = -3;
static int32_t lookup_known_callee_arity(const char* raw_name, uint32_t raw_len,
                                         bool* out_variadic,
                                         int32_t* out_fmt_arg, bool* out_scan) {
  *out_scan = false;
  if (out_variadic) *out_variadic = false;
  if (out_fmt_arg) *out_fmt_arg = -1;
  if (!raw_name || raw_len == 0u) return -1;

  uint32_t len = raw_len;
  for (uint32_t i = 0u; i < len; ++i) {
    if (raw_name[i] == '@') { len = i; break; }
  }
  const char* s = raw_name;
  if (len > 6u && s[0] == '_' && s[1] == '_' && s[2] == 'i' && s[3] == 'm' && s[4] == 'p' && s[5] == '_') {
    s += 6u; len -= 6u;
  } else if (len > 5u && s[0] == '_' && s[1] == 'i' && s[2] == 'm' && s[3] == 'p' && s[4] == '_') {
    s += 5u; len -= 5u;
  }
  if (len > 1u && s[0] == '_' && s[1] != '_') {
    s += 1u; len -= 1u;
  }
  if (len == 0u) return -1;

  if (bytes_eq_cstr(s, len, "abort") || bytes_eq_cstr(s, len, "getchar") ||
      bytes_eq_cstr(s, len, "__stack_chk_fail") || bytes_eq_cstr(s, len, "rand") ||
      bytes_eq_cstr(s, len, "clock") || bytes_eq_cstr(s, len, "GetLastError")) {
    return 0;
  }
  if (bytes_eq_cstr(s, len, "strlen") || bytes_eq_cstr(s, len, "puts") ||
      bytes_eq_cstr(s, len, "malloc") || bytes_eq_cstr(s, len, "free") ||
      bytes_eq_cstr(s, len, "exit") || bytes_eq_cstr(s, len, "_exit") ||
      bytes_eq_cstr(s, len, "atoi") || bytes_eq_cstr(s, len, "atol") ||
      bytes_eq_cstr(s, len, "atoll") || bytes_eq_cstr(s, len, "atof") ||
      bytes_eq_cstr(s, len, "fgetc") ||
      bytes_eq_cstr(s, len, "putchar") || bytes_eq_cstr(s, len, "fflush") ||
      bytes_eq_cstr(s, len, "fclose") || bytes_eq_cstr(s, len, "abs") ||
      bytes_eq_cstr(s, len, "labs") || bytes_eq_cstr(s, len, "llabs") ||
      bytes_eq_cstr(s, len, "strdup") || bytes_eq_cstr(s, len, "tolower") ||
      bytes_eq_cstr(s, len, "toupper") || bytes_eq_cstr(s, len, "isdigit") ||
      bytes_eq_cstr(s, len, "isalpha") || bytes_eq_cstr(s, len, "isalnum") ||
      bytes_eq_cstr(s, len, "isspace") || bytes_eq_cstr(s, len, "perror") ||
      bytes_eq_cstr(s, len, "getenv") || bytes_eq_cstr(s, len, "system") ||
      bytes_eq_cstr(s, len, "time") || bytes_eq_cstr(s, len, "srand") ||
      bytes_eq_cstr(s, len, "close") || bytes_eq_cstr(s, len, "unlink") ||
      bytes_eq_cstr(s, len, "ExitProcess") || bytes_eq_cstr(s, len, "CloseHandle")) {
    return 1;
  }
  if (bytes_eq_cstr(s, len, "open") || bytes_eq_cstr(s, len, "open64")) {
    if (out_variadic) *out_variadic = true;
    return kOpenArity;
  }
  if (bytes_eq_cstr(s, len, "strcmp") || bytes_eq_cstr(s, len, "strcpy") ||
      bytes_eq_cstr(s, len, "strcat") || bytes_eq_cstr(s, len, "strchr") ||
      bytes_eq_cstr(s, len, "strrchr") || bytes_eq_cstr(s, len, "strstr") ||
      bytes_eq_cstr(s, len, "strspn") || bytes_eq_cstr(s, len, "strcspn") ||
      bytes_eq_cstr(s, len, "calloc") || bytes_eq_cstr(s, len, "realloc") ||
      bytes_eq_cstr(s, len, "fopen") || bytes_eq_cstr(s, len, "fputs") ||
      bytes_eq_cstr(s, len, "fputc") ||
      bytes_eq_cstr(s, len, "strcasecmp") || bytes_eq_cstr(s, len, "rename") ||
      bytes_eq_cstr(s, len, "stat") || bytes_eq_cstr(s, len, "fstat") ||
      bytes_eq_cstr(s, len, "access")) {
    return 2;
  }
  if (bytes_eq_cstr(s, len, "strncmp") || bytes_eq_cstr(s, len, "strncpy") ||
      bytes_eq_cstr(s, len, "strncat") || bytes_eq_cstr(s, len, "memcpy") ||
      bytes_eq_cstr(s, len, "memmove") || bytes_eq_cstr(s, len, "memset") ||
      bytes_eq_cstr(s, len, "memcmp") || bytes_eq_cstr(s, len, "memchr") ||
      bytes_eq_cstr(s, len, "strtol") || bytes_eq_cstr(s, len, "strtoul") ||
      bytes_eq_cstr(s, len, "strtoll") || bytes_eq_cstr(s, len, "strtoull") ||
      bytes_eq_cstr(s, len, "fgets") || bytes_eq_cstr(s, len, "fseek") ||
      bytes_eq_cstr(s, len, "read") || bytes_eq_cstr(s, len, "write") ||
      bytes_eq_cstr(s, len, "lseek") ||
      bytes_eq_cstr(s, len, "strncasecmp")) {
    return 3;
  }
  if (bytes_eq_cstr(s, len, "fread") || bytes_eq_cstr(s, len, "fwrite") ||
      bytes_eq_cstr(s, len, "qsort") || bytes_eq_cstr(s, len, "recv") ||
      bytes_eq_cstr(s, len, "send")) {
    return 4;
  }
  if (bytes_eq_cstr(s, len, "bsearch")) {
    return 5;
  }
  const bool scan = bytes_eq_cstr(s, len, "scanf") || bytes_eq_cstr(s, len, "__isoc99_scanf");
  const bool scan_stream = bytes_eq_cstr(s, len, "sscanf") || bytes_eq_cstr(s, len, "fscanf") ||
      bytes_eq_cstr(s, len, "__isoc99_sscanf") || bytes_eq_cstr(s, len, "__isoc99_fscanf");
  *out_scan = scan || scan_stream;
  if (bytes_eq_cstr(s, len, "printf") || scan ||
      bytes_eq_cstr(s, len, "__printf_chk")) {
    if (out_variadic) *out_variadic = true;
    if (out_fmt_arg) *out_fmt_arg = bytes_eq_cstr(s, len, "__printf_chk") ? 1 : 0;
    return -2;
  }
  if (bytes_eq_cstr(s, len, "fprintf") || bytes_eq_cstr(s, len, "sprintf") ||
      scan_stream || bytes_eq_cstr(s, len, "dprintf")) {
    if (out_variadic) *out_variadic = true;
    if (out_fmt_arg) *out_fmt_arg = 1;
    return -2;
  }
  if (bytes_eq_cstr(s, len, "snprintf")) {
    if (out_variadic) *out_variadic = true;
    if (out_fmt_arg) *out_fmt_arg = 2;
    return -2;
  }
  if (bytes_eq_cstr(s, len, "GetProcessHeap") || bytes_eq_cstr(s, len, "GetTickCount") ||
      bytes_eq_cstr(s, len, "GetCurrentProcessId") || bytes_eq_cstr(s, len, "GetCurrentThreadId")) return 0;
  if (bytes_eq_cstr(s, len, "GetStdHandle") || bytes_eq_cstr(s, len, "Sleep") ||
      bytes_eq_cstr(s, len, "GetModuleHandleA") || bytes_eq_cstr(s, len, "GetModuleHandleW") ||
      bytes_eq_cstr(s, len, "LoadLibraryA") || bytes_eq_cstr(s, len, "LoadLibraryW") ||
      bytes_eq_cstr(s, len, "FreeLibrary")) return 1;
  if (bytes_eq_cstr(s, len, "GetProcAddress")) return 2;
  if (bytes_eq_cstr(s, len, "HeapAlloc") || bytes_eq_cstr(s, len, "HeapFree") ||
      bytes_eq_cstr(s, len, "VirtualFree")) return 3;
  if (bytes_eq_cstr(s, len, "VirtualAlloc") || bytes_eq_cstr(s, len, "MessageBoxA") ||
      bytes_eq_cstr(s, len, "MessageBoxW")) return 4;
  return -1;
}

// PR #10315, test_stdio_calls: scanf("%*d%d", &x) has one output.
// A scanset can itself contain percent signs. Decline incomplete, positional
// and unknown conversions rather than treating their contents as arguments.
static int32_t count_scanf_args(const char* fmt, uint32_t len) {
  int32_t count = 0;
  for (uint32_t i = 0; i < len; ++i) {
    if (fmt[i] != '%') continue;
    if (++i == len) return -1;
    if (fmt[i] == '%') continue;
    const bool suppressed = fmt[i] == '*';
    if (suppressed) ++i;
    while (i < len && fmt[i] >= '0' && fmt[i] <= '9') ++i;
    if (i < len && (fmt[i] == 'h' || fmt[i] == 'l')) {
      const char size = fmt[i++];
      if (i < len && fmt[i] == size) ++i;
    } else if (i < len && (fmt[i] == 'L' || fmt[i] == 'j' || fmt[i] == 'z' || fmt[i] == 't')) {
      ++i;
    }
    if (i >= len) return -1;
    if (fmt[i] == '[') {
      ++i;
      if (i < len && fmt[i] == '^') ++i;
      if (i < len && fmt[i] == ']') ++i;
      while (i < len && fmt[i] != ']') ++i;
      if (i == len) return -1;
    } else {
      const char* conv = "diouxXaAeEfFgGcspn";
      while (*conv && *conv != fmt[i]) ++conv;
      if (!*conv) return -1;
    }
    if (!suppressed) ++count;
  }
  return count;
}

static uint32_t count_printf_format_args(const char* fmt, uint32_t len) {
  uint32_t n = 0u;
  for (uint32_t i = 0u; i < len; ++i) {
    if (fmt[i] != '%') continue;
    ++i;
    if (i >= len) break;
    if (fmt[i] == '%') continue;
    while (i < len && (fmt[i] == '-' || fmt[i] == '+' || fmt[i] == ' ' || fmt[i] == '#' || fmt[i] == '0')) ++i;
    if (i < len && fmt[i] == '*') { ++n; ++i; }
    else { while (i < len && fmt[i] >= '0' && fmt[i] <= '9') ++i; }
    if (i < len && fmt[i] == '.') {
      ++i;
      if (i < len && fmt[i] == '*') { ++n; ++i; }
      else { while (i < len && fmt[i] >= '0' && fmt[i] <= '9') ++i; }
    }
    while (i < len && (fmt[i] == 'h' || fmt[i] == 'l' || fmt[i] == 'j' || fmt[i] == 'z' || fmt[i] == 't' || fmt[i] == 'L')) ++i;
    if (i < len) ++n;
  }
  return n;
}

static bool text_contains_while_1(const char* s, uint32_t len) {
  if (!s || len < 9u) return false;
  for (uint32_t i = 0u; i + 8u < len; ++i) {
    if (s[i] == 'w' && s[i + 1u] == 'h' && s[i + 2u] == 'i' && s[i + 3u] == 'l' && s[i + 4u] == 'e') {
      uint32_t j = i + 5u;
      while (j < len && (s[j] == ' ' || s[j] == '\t')) ++j;
      if (j < len && s[j] == '(') {
        ++j;
        while (j < len && (s[j] == ' ' || s[j] == '\t')) ++j;
        if (j < len && s[j] == '1') {
          ++j;
          while (j < len && (s[j] == ' ' || s[j] == '\t')) ++j;
          if (j < len && s[j] == ')') return true;
        }
      }
    }
  }
  return false;
}


// x86_64 GPR indices:
// 0=rax, 1=rcx, 2=rdx, 3=rbx, 4=rsp, 5=rbp, 6=rsi, 7=rdi, 8..15=r8..r15
int32_t abi_param_index(uint32_t abi_id, uint8_t reg) {
  if (abi_id == HEX_X86_ABI_SYSV_AMD64) {
    // rdi, rsi, rdx, rcx, r8, r9
    switch (reg) {
      case 7u: return 0;
      case 6u: return 1;
      case 2u: return 2;
      case 1u: return 3;
      case 8u: return 4;
      case 9u: return 5;
      default: return -1;
    }
  }
  if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
    // rcx, rdx, r8, r9
    switch (reg) {
      case 1u: return 0;
      case 2u: return 1;
      case 8u: return 2;
      case 9u: return 3;
      default: return -1;
    }
  }
  return -1;
}

bool map_alu_group_to_binop(uint8_t grp, uint8_t& out_subop) {
  switch (grp) {
    case 0u: out_subop = CEMIT_BIN_ADD; return true;
    case 1u: out_subop = CEMIT_BIN_OR; return true;
    case 4u: out_subop = CEMIT_BIN_AND; return true;
    case 5u: out_subop = CEMIT_BIN_SUB; return true;
    case 6u: out_subop = CEMIT_BIN_XOR; return true;
    default: return false;
  }
}

bool map_x86_cc_to_cemit_cmp(uint8_t cc, uint8_t& out_cmp) {
  switch (cc & 0x0fu) {
    case 0x2u: out_cmp = CEMIT_CMP_ULT; return true;  // jb
    case 0x3u: out_cmp = CEMIT_CMP_UGE; return true;  // jae
    case 0x4u: out_cmp = CEMIT_CMP_EQ; return true;   // je
    case 0x5u: out_cmp = CEMIT_CMP_NE; return true;   // jne
    case 0x6u: out_cmp = CEMIT_CMP_ULE; return true;  // jbe
    case 0x7u: out_cmp = CEMIT_CMP_UGT; return true;  // ja
    case 0xcu: out_cmp = CEMIT_CMP_SLT; return true;  // jl
    case 0xdu: out_cmp = CEMIT_CMP_SGE; return true;  // jge
    case 0xeu: out_cmp = CEMIT_CMP_SLE; return true;  // jle
    case 0xfu: out_cmp = CEMIT_CMP_SGT; return true;  // jg
    default: return false;
  }
}

// Per-block frame state relative to entry RSP.
struct FrameState {
  int64_t sp_delta;
  bool fp_valid;
  int64_t fp_delta;

  bool operator==(const FrameState& o) const {
    return sp_delta == o.sp_delta && fp_valid == o.fp_valid && (!fp_valid || fp_delta == o.fp_delta);
  }
  bool operator!=(const FrameState& o) const { return !(*this == o); }
};

enum FrameStepKind : uint8_t {
  FRAME_NOT_FRAME = 0u,
  FRAME_OK = 1u,
  FRAME_BAIL = 2u,
};

uint8_t instruction_dst_gpr_if_mod3_or_imm(const HexX86Decoded& d) {
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
  if (d.kind == HEX_X86_KIND_MOV) {
    if (d.opcode >= 0xb0u && d.opcode <= 0xb7u) {
      if (d.rex == 0u && d.rm >= 4u && d.rm <= 7u) return kRegNone;
      return d.rm;
    }
    if (d.opcode >= 0xb8u && d.opcode <= 0xbfu) return d.rm;
    if ((d.opcode == 0xc6u || d.opcode == 0xc7u) && mod == 3u) return d.rm;
    if ((d.opcode == 0x88u || d.opcode == 0x89u) && mod == 3u) return d.rm;
    if (d.opcode == 0x8au || d.opcode == 0x8bu) return d.reg;
  } else if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_LEA || d.kind == HEX_X86_KIND_MUL) {
    return d.reg;
  } else if (d.kind == HEX_X86_KIND_ALU) {
    if (d.opcode < 0x40u) {
      const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
      if (sub == 1u && mod == 3u) return d.rm;
      if (sub == 3u) return d.reg;
      if (sub == 5u) return 0u;
    } else if ((d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) && mod == 3u) {
      return d.rm;
    } else if ((d.opcode == 0xc0u || d.opcode == 0xc1u ||
                (d.opcode >= 0xd0u && d.opcode <= 0xd3u)) && mod == 3u) {
      return d.rm;
    } else if ((d.opcode == 0xf6u || d.opcode == 0xf7u) && mod == 3u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
      if (grp == 2u || grp == 3u) return d.rm;
    } else if ((d.opcode == 0xfeu || d.opcode == 0xffu) && mod == 3u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
      if (grp == 0u || grp == 1u) return d.rm;
    }
  }
  return kRegNone;
}

// Frame prologue/epilogue recognizers + entry-RSP-relative state transition.
FrameStepKind step_frame_state(const HexX86Decoded& d, FrameState& st) {
  // push rbp (0x55) / pop rbp (0x5d)
  if (d.kind == HEX_X86_KIND_PUSH && d.opcode == 0x55u && d.rm == 5u) {
    if (d.op_size != 64u) return FRAME_BAIL;
    st.sp_delta -= 8;
    return FRAME_OK;
  }
  if (d.kind == HEX_X86_KIND_POP && d.opcode == 0x5du && d.rm == 5u) {
    if (d.op_size != 64u) return FRAME_BAIL;
    st.sp_delta += 8;
    st.fp_valid = false;
    return FRAME_OK;
  }
  // Any other push/pop modifies RSP dynamically/outside frame prologue -> bail to general.
  if (d.kind == HEX_X86_KIND_PUSH || d.kind == HEX_X86_KIND_POP) {
    return FRAME_BAIL;
  }
  // leave (0xc9, tagged as NOP in decode loop)
  if (d.opcode == 0xc9u && d.kind == HEX_X86_KIND_NOP) {
    if (!st.fp_valid) return FRAME_BAIL;
    st.sp_delta = st.fp_delta + 8;
    st.fp_valid = false;
    return FRAME_OK;
  }
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
  // mov rbp, rsp
  if (d.kind == HEX_X86_KIND_MOV && (d.opcode == 0x89u || d.opcode == 0x8bu) &&
      (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
    const uint8_t dst = (d.opcode == 0x89u) ? d.rm : d.reg;
    const uint8_t src = (d.opcode == 0x89u) ? d.reg : d.rm;
    if (dst == 5u && src == 4u) {
      if (d.op_size != 64u) return FRAME_BAIL;
      st.fp_valid = true;
      st.fp_delta = st.sp_delta;
      return FRAME_OK;
    }
  }
  // lea rbp, [rsp + disp]
  if (d.kind == HEX_X86_KIND_LEA && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u &&
      mod != 3u && (d.flags & HEX_X86_FLAG_RIP_REL) == 0u &&
      d.reg == 5u && d.rm == 4u && d.index_reg == kRegNone) {
    if (d.op_size != 64u) return FRAME_BAIL;
    const int64_t disp = (d.flags & HEX_X86_FLAG_HAS_DISP) != 0u ? d.disp : 0;
    st.fp_valid = true;
    st.fp_delta = st.sp_delta + disp;
    return FRAME_OK;
  }
  // sub rsp, imm / add rsp, imm (and fail-closed on other RSP ALU like `and rsp, -16`)
  if (d.kind == HEX_X86_KIND_ALU && (d.opcode == 0x81u || d.opcode == 0x83u) &&
      (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u && d.rm == 4u) {
    if (d.op_size != 64u) return FRAME_BAIL;
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
    if (grp == 0u) {
      st.sp_delta += d.imm;
      return FRAME_OK;
    }
    if (grp == 5u) {
      st.sp_delta -= d.imm;
      return FRAME_OK;
    }
    return FRAME_BAIL;
  }
  // Any other instruction writing RSP (dynamic allocation/stack pivot) must bail to general.
  const uint8_t dst = instruction_dst_gpr_if_mod3_or_imm(d);
  if (dst == 4u) return FRAME_BAIL;
  if (dst == 5u) st.fp_valid = false;
  return FRAME_NOT_FRAME;
}

bool is_stack_mem_operand(const HexX86Decoded& d, const FrameState& st,
                          int64_t& out_slot_key, bool& out_invalid_fp) {
  out_invalid_fp = false;
  if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u) return false;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
  if (mod == 3u) return false;
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return false;
  if (d.index_reg != kRegNone) return false;
  const int64_t disp = (d.flags & HEX_X86_FLAG_HAS_DISP) != 0u ? d.disp : 0;
  if (d.rm == 5u) {
    if (!st.fp_valid) {
      out_invalid_fp = true;
      return false;
    }
    out_slot_key = st.fp_delta + disp;
    return true;
  }
  if (d.rm == 4u) {
    out_slot_key = st.sp_delta + disp;
    return true;
  }
  return false;
}

struct LiftBuilder {
  hex::Vec<CEmitInst> insts;
  uint32_t reg_val[16];
  uint32_t reg_fixed_var[16];
  uint32_t param_val[6];

  int64_t slot_keys[kMaxStackSlots];
  uint32_t slot_val[kMaxStackSlots];
  uint32_t slot_fixed_var[kMaxStackSlots];
  uint16_t slot_width[kMaxStackSlots];
  uint32_t num_slots;

  uint32_t next_ssa;
  uint32_t num_params;
  uint32_t abi_id;
  uint64_t base_addr;
  FrameState frame;
  bool multi_block;
  bool wrote_rax;
  uint8_t ret_width;
  bool oom;
  uint64_t cur_pc;
  // 1 = reg_val[r] is a 32-bit result that is not zero-extended to 64 bits yet (single-block only).
  uint8_t reg32_raw[16];

  // Last CMP state in current basic block for Jcc
  bool has_cmp;
  uint32_t cmp_lhs;
  uint32_t cmp_rhs;
  uint16_t cmp_width;

  explicit LiftBuilder(hex::Arena* arena, uint32_t abi, uint64_t base, bool is_multi)
      : insts(arena),
        num_slots(0u),
        next_ssa(0u),
        num_params(0u),
        abi_id(abi),
        base_addr(base),
        frame{0, false, 0},
        multi_block(is_multi),
        wrote_rax(false),
        ret_width(0u),
        oom(false),
        cur_pc(0u),
        has_cmp(false),
        cmp_lhs(CEMIT_IR_NO_VAL),
        cmp_rhs(CEMIT_IR_NO_VAL),
        cmp_width(32u) {
    for (uint32_t i = 0u; i < 16u; ++i) {
      reg_val[i] = CEMIT_IR_NO_VAL;
      reg_fixed_var[i] = CEMIT_IR_NO_VAL;
      reg32_raw[i] = 0u;
    }
    for (uint32_t i = 0u; i < 6u; ++i) param_val[i] = CEMIT_IR_NO_VAL;
    for (uint32_t i = 0u; i < kMaxStackSlots; ++i) {
      slot_keys[i] = 0;
      slot_val[i] = CEMIT_IR_NO_VAL;
      slot_fixed_var[i] = CEMIT_IR_NO_VAL;
      slot_width[i] = 0u;
    }
  }

  uint32_t emit_inst_dst(uint8_t op, uint8_t flags, uint16_t width,
                         uint32_t dst_id, uint32_t src0, uint32_t src1,
                         uint64_t imm, uint64_t addr) {
    CEmitInst ci{};
    ci.op = op;
    ci.flags = flags;
    ci.width = width;
    ci.dst = dst_id;
    ci.src0 = src0;
    ci.src1 = src1;
    ci.src2 = CEMIT_IR_NO_VAL;
    ci.imm = imm;
    ci.addr = addr;
    if (!insts.push_back(ci)) {
      oom = true;
      return CEMIT_IR_NO_VAL;
    }
    return ci.dst;
  }

  uint32_t emit_inst(uint8_t op, uint8_t flags, uint16_t width,
                     uint32_t src0, uint32_t src1, uint64_t imm, uint64_t addr,
                     bool has_dst) {
    const uint32_t dst_id = has_dst ? next_ssa++ : CEMIT_IR_NO_VAL;
    return emit_inst_dst(op, flags, width, dst_id, src0, src1, imm, addr);
  }

  uint32_t emit_const(uint16_t width, uint64_t val, uint64_t addr) {
    return emit_inst(CEMIT_IR_CONST, 0u, width, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, val, addr, true);
  }

  bool has_overlapping_other_slot(int64_t key, uint16_t width) const {
    const int64_t byte_w = static_cast<int64_t>(width / 8u);
    if (byte_w <= 0) return true;
    const int64_t end = key + byte_w;
    for (uint32_t i = 0u; i < num_slots; ++i) {
      if (slot_keys[i] == key || slot_width[i] == 0u) continue;
      const int64_t o_start = slot_keys[i];
      const int64_t o_end = o_start + static_cast<int64_t>(slot_width[i] / 8u);
      if (key < o_end && end > o_start) return true;
    }
    return false;
  }

  int32_t find_or_add_slot(int64_t key) {
    for (uint32_t i = 0u; i < num_slots; ++i) {
      if (slot_keys[i] == key) return static_cast<int32_t>(i);
    }
    if (num_slots >= kMaxStackSlots) return -1;
    const uint32_t idx = num_slots++;
    slot_keys[idx] = key;
    slot_val[idx] = CEMIT_IR_NO_VAL;
    slot_fixed_var[idx] = multi_block ? next_ssa++ : CEMIT_IR_NO_VAL;
    slot_width[idx] = 0u;
    return static_cast<int32_t>(idx);
  }

  uint32_t read_slot(int64_t key, uint16_t width) {
    const int32_t idx = find_or_add_slot(key);
    if (idx < 0) return CEMIT_IR_NO_VAL;
    if (slot_width[idx] == 0u || slot_width[idx] != width) return CEMIT_IR_NO_VAL;
    if (has_overlapping_other_slot(key, width)) return CEMIT_IR_NO_VAL;
    if (multi_block) {
      return slot_val[idx] != CEMIT_IR_NO_VAL ? slot_val[idx] : CEMIT_IR_NO_VAL;
    }
    return slot_val[idx];
  }

  bool write_slot(int64_t key, uint32_t val, uint16_t width, uint64_t addr) {
    if (has_overlapping_other_slot(key, width)) return false;
    const int32_t idx = find_or_add_slot(key);
    if (idx < 0) return false;
    if (slot_width[idx] != 0u && slot_width[idx] != width) return false;
    slot_width[idx] = width;
    if (multi_block) {
      const uint32_t fv = slot_fixed_var[idx];
      emit_inst_dst(CEMIT_IR_COPY, 0u, width, fv, val, CEMIT_IR_NO_VAL, 0u, addr);
      if (oom) return false;
      slot_val[idx] = fv;
      return true;
    }
    slot_val[idx] = val;
    return true;
  }

  uint32_t read_reg(uint8_t reg) {
    if (reg >= 16u) return CEMIT_IR_NO_VAL;
    if (reg_val[reg] != CEMIT_IR_NO_VAL && reg32_raw[reg] != 0u) {
      const uint32_t lo = emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 32u, reg_val[reg],
                                    CEMIT_IR_NO_VAL, 0u, cur_pc, true);
      if (oom) return CEMIT_IR_NO_VAL;
      const uint32_t z64 = emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 64u, lo,
                                     CEMIT_IR_NO_VAL, 0u, cur_pc, true);
      if (oom) return CEMIT_IR_NO_VAL;
      reg_val[reg] = z64;
      reg32_raw[reg] = 0u;
      return z64;
    }
    if (reg_val[reg] != CEMIT_IR_NO_VAL) return reg_val[reg];
    const int32_t pidx = abi_param_index(abi_id, reg);
    if (pidx < 0 || pidx >= 6) return CEMIT_IR_NO_VAL;
    if (param_val[pidx] == CEMIT_IR_NO_VAL) {
      const uint32_t pv = emit_inst(
          CEMIT_IR_PARAM, 0u, 64u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL,
          static_cast<uint64_t>(pidx), base_addr, true);
      if (oom) return CEMIT_IR_NO_VAL;
      param_val[pidx] = pv;
      const uint32_t needed = static_cast<uint32_t>(pidx) + 1u;
      if (needed > num_params) num_params = needed;
    }
    reg_val[reg] = param_val[pidx];
    return reg_val[reg];
  }

  // Operand read for a `width`-bit operation. Operations of 32 bits or fewer only use the low bits,
  // so a raw 32-bit result is used as is; 64-bit operations get the zero-extended value.
  uint32_t read_reg_w(uint8_t reg, uint8_t width) {
    if (width <= 32u && reg < 16u && reg32_raw[reg] != 0u) return reg_val[reg];
    return read_reg(reg);
  }
  // Register operand of a CMP/TEST at width `width`: an 8/16/32-bit compare reads only the
  // low bits (SDM CMP: the operands have the instruction's operand size).
  uint32_t read_reg_cmp(uint8_t reg, uint16_t width) {
    const uint32_t v = read_reg_w(reg, static_cast<uint8_t>(width));
    if (v == CEMIT_IR_NO_VAL || width >= 64u) return v;
    return emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, width, v, CEMIT_IR_NO_VAL, 0u, cur_pc, true);
  }
  uint32_t alloc_dst_for_reg(uint8_t reg) {
    if (multi_block && reg < 16u && reg_fixed_var[reg] != CEMIT_IR_NO_VAL) {
      return reg_fixed_var[reg];
    }
    return next_ssa++;
  }

  void write_reg(uint8_t reg, uint32_t ssa_id, uint8_t width) {
    if (reg >= 16u) return;
    reg_val[reg] = ssa_id;
    reg32_raw[reg] = 0u;
    if (reg == 0u) {
      wrote_rax = true;
      ret_width = width;
    }
  }
  // Fresh SSA id for a register result of `width` bits. 64-bit results may go straight into the
  // register's multi-block fixed variable; 32-bit results are computed first and then zero-extended.
  uint32_t result_dst(uint8_t reg, uint8_t width) {
    return (width == 64u) ? alloc_dst_for_reg(reg) : next_ssa++;
  }
  // Register write with x86-64 width semantics (Intel SDM Vol. 1, 3.4.1.1): a 32-bit write
  // zero-extends into bits 63:32. Single-block: the 32-bit value is kept raw and zero-extended by
  // read_reg() only when a 64-bit consumer needs it. Multi-block: zero-extend now, into the
  // register's fixed variable, because blocks join through those variables.
  // Callers must not pass 8/16-bit writes here.
  void write_reg_result(uint8_t reg, uint32_t val, uint8_t width, uint64_t pc) {
    if (reg >= 16u) return;
    if (width == 32u && !multi_block) {
      write_reg(reg, val, width);
      reg32_raw[reg] = 1u;
      return;
    }
    if (width == 32u) {
      const uint32_t lo = emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 32u, val, CEMIT_IR_NO_VAL, 0u, pc, true);
      if (oom) return;
      const uint32_t zv = emit_inst_dst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 64u, alloc_dst_for_reg(reg),
                                        lo, CEMIT_IR_NO_VAL, 0u, pc);
      if (oom) return;
      write_reg(reg, zv, width);
      return;
    }
    write_reg(reg, val, width);
  }

  // Compute general memory effective address `[base + index*scale + disp]` (non-stack, non-RIP).
  uint32_t emit_mem_addr(const HexX86Decoded& d) {
    if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return CEMIT_IR_NO_VAL;
    uint32_t acc = CEMIT_IR_NO_VAL;
    if (d.rm != kRegNone) {
      const uint32_t bv = read_reg(d.rm);
      if (bv == CEMIT_IR_NO_VAL) return CEMIT_IR_NO_VAL;
      acc = bv;
    }
    if (d.index_reg != kRegNone) {
      const uint32_t iv = read_reg(d.index_reg);
      if (iv == CEMIT_IR_NO_VAL) return CEMIT_IR_NO_VAL;
      uint32_t scaled = iv;
      if (d.scale > 1u) {
        const uint32_t sc = emit_const(64u, static_cast<uint64_t>(d.scale), d.pc);
        if (oom) return CEMIT_IR_NO_VAL;
        scaled = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_MUL, 64u, iv, sc, 0u, d.pc, true);
        if (oom) return CEMIT_IR_NO_VAL;
      }
      if (acc == CEMIT_IR_NO_VAL) {
        acc = scaled;
      } else {
        acc = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, 64u, acc, scaled, 0u, d.pc, true);
        if (oom) return CEMIT_IR_NO_VAL;
      }
    }
    if ((d.flags & HEX_X86_FLAG_HAS_DISP) != 0u && d.disp != 0) {
      if (acc == CEMIT_IR_NO_VAL) {
        acc = emit_const(64u, static_cast<uint64_t>(d.disp), d.pc);
      } else if (d.disp > 0) {
        const uint32_t dv = emit_const(64u, static_cast<uint64_t>(d.disp), d.pc);
        if (oom) return CEMIT_IR_NO_VAL;
        acc = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, 64u, acc, dv, 0u, d.pc, true);
      } else {
        const uint64_t mag = 0ULL - static_cast<uint64_t>(d.disp);
        const uint32_t dv = emit_const(64u, mag, d.pc);
        if (oom) return CEMIT_IR_NO_VAL;
        acc = emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_SUB, 64u, acc, dv, 0u, d.pc, true);
      }
      if (oom) return CEMIT_IR_NO_VAL;
    }
    return acc;
  }

  // Read either a stack slot or a general memory operand into an SSA value.
  uint32_t read_mem_operand(const HexX86Decoded& d, uint16_t width) {
    int64_t slot_key = 0;
    bool invalid_fp = false;
    if (is_stack_mem_operand(d, frame, slot_key, invalid_fp)) {
      return read_slot(slot_key, width);
    }
    if (invalid_fp) return CEMIT_IR_NO_VAL;
    const uint32_t addr_v = emit_mem_addr(d);
    if (addr_v == CEMIT_IR_NO_VAL) return CEMIT_IR_NO_VAL;
    return emit_inst(CEMIT_IR_LOAD, 0u, width, addr_v, CEMIT_IR_NO_VAL, 0u, d.pc, true);
  }

  // Write an SSA value to either a stack slot or a general memory operand.
  bool write_mem_operand(const HexX86Decoded& d, uint32_t val, uint16_t width) {
    int64_t slot_key = 0;
    bool invalid_fp = false;
    if (is_stack_mem_operand(d, frame, slot_key, invalid_fp)) {
      return write_slot(slot_key, val, width, d.pc);
    }
    if (invalid_fp) return false;
    const uint32_t addr_v = emit_mem_addr(d);
    if (addr_v == CEMIT_IR_NO_VAL) return false;
    emit_inst(CEMIT_IR_STORE, 0u, width, addr_v, val, 0u, d.pc, false);
    return !oom;
  }
};

static inline bool is_high8_reg(const HexX86Decoded& d, uint8_t reg, uint8_t op_size) {
  return op_size == 8u &&
         (d.flags & HEX_X86_FLAG_HAS_REX) == 0u &&
         reg >= 4u && reg <= 7u;
}

static inline uint8_t phys_gpr_index(const HexX86Decoded& d, uint8_t reg, uint8_t op_size) {
  return is_high8_reg(d, reg, op_size) ? static_cast<uint8_t>(reg - 4u) : reg;
}

// REG-X86-SETCC-BYTE: each 16-bit plane covers one part of every GPR.
// A 32-bit write zeroes the upper half, so bits 16..63 share a plane.
static inline uint64_t gpr_lanes(uint8_t reg, uint8_t width = 64u, bool high8 = false) {
  if (reg >= 16u) return 0u;
  const uint64_t low = 1ULL << reg;
  if (width == 8u) return high8 ? low << 16u : low;
  const uint64_t word = low | (low << 16u);
  return width == 16u ? word : word | (low << 32u);
}

bool lift_one_x86_insn(LiftBuilder& b, const HexX86Decoded& d) {
  b.cur_pc = d.pc;
  const FrameStepKind fstep = step_frame_state(d, b.frame);
  if (fstep == FRAME_BAIL) return false;
  if (fstep == FRAME_OK) {
    if (d.kind == HEX_X86_KIND_PUSH && d.opcode == 0x55u && d.rm == 5u) {
      // The implicit push store overwrites bytes at the new RSP.
      const int64_t start = b.frame.sp_delta;
      for (uint32_t i = 0u; i < b.num_slots; ++i) {
        if (b.slot_width[i] != 0u && b.slot_keys[i] < start + 8 &&
            b.slot_keys[i] + b.slot_width[i] / 8u > start) return false;
      }
    }
    if (d.kind == HEX_X86_KIND_ALU) b.has_cmp = false;
    return true;
  }
  if (d.kind == HEX_X86_KIND_NOP) return true;

  if (d.op_size != 8u && d.op_size != 16u && d.op_size != 32u && d.op_size != 64u) {
    return false;
  }
  const uint16_t w = d.op_size;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);

  if (d.kind == HEX_X86_KIND_MOV) {
    // mov r, imm32/64 (B8..BF)
    if (d.opcode >= 0xb8u && d.opcode <= 0xbfu) {
      if (w != 32u && w != 64u) return false;
      if (d.rm >= 16u) return false;
      uint64_t val = static_cast<uint64_t>(d.imm);
      if (w == 32u) val &= 0xffffffffULL;
      const uint32_t cv = b.emit_inst_dst(
          CEMIT_IR_CONST, 0u, w, b.alloc_dst_for_reg(d.rm),
          CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, val, d.pc);
      if (b.oom) return false;
      b.write_reg(d.rm, cv, d.op_size);
      return true;
    }
    // mov r/m, imm32 (C7 /0) or mov r/m8, imm8 (C6 /0)
    if ((d.opcode == 0xc6u || d.opcode == 0xc7u) && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      uint64_t val = static_cast<uint64_t>(d.imm);
      if (w == 8u) val &= 0xffULL;
      else if (w == 16u) val &= 0xffffULL;
      else if (w == 32u) val &= 0xffffffffULL;
      if (mod == 3u) {
        if (d.rm >= 16u || w < 32u || is_high8_reg(d, d.rm, d.op_size)) return false;
        const uint32_t cv = b.emit_inst_dst(
            CEMIT_IR_CONST, 0u, w, b.alloc_dst_for_reg(d.rm),
            CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, val, d.pc);
        if (b.oom) return false;
        b.write_reg(d.rm, cv, d.op_size);
        return true;
      }
      const uint32_t cv = b.emit_const(w, val, d.pc);
      if (b.oom) return false;
      return b.write_mem_operand(d, cv, w);
    }
    // mov r/m, r (88/89) or mov r, r/m (8A/8B)
    if ((d.opcode >= 0x88u && d.opcode <= 0x8bu) && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      const bool dst_is_rm = (d.opcode == 0x88u || d.opcode == 0x89u);
      if (mod == 3u) {
        const uint8_t dst = dst_is_rm ? d.rm : d.reg;
        const uint8_t src = dst_is_rm ? d.reg : d.rm;
        if (is_high8_reg(d, dst, d.op_size) || is_high8_reg(d, src, d.op_size)) return false;
        // 8/16-bit register writes merge with the old register bits: left to the general emitter.
        if (w != 32u && w != 64u) return false;
        const uint32_t sv = b.read_reg_w(src, w);
        if (sv == CEMIT_IR_NO_VAL) return false;
        if (w == 32u) {
          b.write_reg_result(dst, sv, d.op_size, d.pc);
          return !b.oom;
        }
        const uint32_t mv = b.emit_inst_dst(
            CEMIT_IR_COPY, 0u, w, b.alloc_dst_for_reg(dst),
            sv, CEMIT_IR_NO_VAL, 0u, d.pc);
        if (b.oom) return false;
        b.write_reg(dst, mv, d.op_size);
        return true;
      }
      if (is_high8_reg(d, d.reg, d.op_size)) return false;
      if (dst_is_rm) {
        const uint32_t sv = b.read_reg(d.reg);
        if (sv == CEMIT_IR_NO_VAL) return false;
        return b.write_mem_operand(d, sv, w);
      } else {
        // 8/16-bit loads into a register merge with the old bits: left to the general emitter.
        if (w != 32u && w != 64u) return false;
        const uint32_t lv = b.read_mem_operand(d, w);
        if (lv == CEMIT_IR_NO_VAL) return false;
        if (w == 32u) {
          b.write_reg_result(d.reg, lv, d.op_size, d.pc);
          return !b.oom;
        }
        if (b.multi_block && d.reg < 16u && b.reg_fixed_var[d.reg] != CEMIT_IR_NO_VAL) {
          const uint32_t mv = b.emit_inst_dst(
              CEMIT_IR_COPY, 0u, w, b.reg_fixed_var[d.reg], lv, CEMIT_IR_NO_VAL, 0u, d.pc);
          if (b.oom) return false;
          b.write_reg(d.reg, mv, d.op_size);
        } else {
          b.write_reg(d.reg, lv, d.op_size);
        }
        return true;
      }
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_MOVZX) {
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u) return false;
    // 16-bit destination merges with the old register bits: left to the general emitter.
    if (w != 32u && w != 64u) return false;
    const uint16_t src_w = (d.opcode2 == 0xb6u) ? 8u : 16u;
    uint32_t sv = CEMIT_IR_NO_VAL;
    if (mod == 3u) {
      if (is_high8_reg(d, d.rm, static_cast<uint8_t>(src_w))) return false;
      sv = b.read_reg_w(d.rm, static_cast<uint8_t>(src_w));
      if (sv == CEMIT_IR_NO_VAL) return false;
      // Only the low src_w bits of the source register are read (movzx eax, cl reads cl only).
      sv = b.emit_inst(CEMIT_IR_UNOP, CEMIT_UN_ZEXT, src_w, sv, CEMIT_IR_NO_VAL, 0u, d.pc, true);
      if (b.oom) return false;
    } else {
      sv = b.read_mem_operand(d, src_w);
    }
    if (sv == CEMIT_IR_NO_VAL) return false;
    if (w == 32u) {
      b.write_reg_result(d.reg, sv, d.op_size, d.pc);
      return !b.oom;
    }
    const uint32_t zv = b.emit_inst_dst(
        CEMIT_IR_UNOP, CEMIT_UN_ZEXT, w, b.alloc_dst_for_reg(d.reg),
        sv, CEMIT_IR_NO_VAL, 0u, d.pc);
    if (b.oom) return false;
    b.write_reg(d.reg, zv, d.op_size);
    return true;
  }

  if (d.kind == HEX_X86_KIND_CMP) {
    // cmp r/m, imm (80/81/83 /7)
    if ((d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      if (mod == 3u && is_high8_reg(d, d.rm, d.op_size)) return false;
      uint32_t lv = (mod == 3u) ? b.read_reg_cmp(d.rm, w) : b.read_mem_operand(d, w);
      if (b.oom || lv == CEMIT_IR_NO_VAL) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 8u) imm_val &= 0xffULL;
      else if (w == 16u) imm_val &= 0xffffULL;
      else if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t rv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    // cmp r/m, r (38/39) or cmp r, r/m (3A/3B)
    if (d.opcode >= 0x38u && d.opcode <= 0x3bu && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      if (is_high8_reg(d, d.reg, d.op_size) || (mod == 3u && is_high8_reg(d, d.rm, d.op_size))) {
        return false;
      }
      const bool lhs_is_rm = (d.opcode == 0x38u || d.opcode == 0x39u);
      uint32_t lv = CEMIT_IR_NO_VAL;
      uint32_t rv = CEMIT_IR_NO_VAL;
      if (mod == 3u) {
        lv = b.read_reg_cmp(lhs_is_rm ? d.rm : d.reg, w);
        rv = b.read_reg_cmp(lhs_is_rm ? d.reg : d.rm, w);
      } else if (lhs_is_rm) {
        lv = b.read_mem_operand(d, w);
        rv = b.read_reg_cmp(d.reg, w);
      } else {
        lv = b.read_reg_cmp(d.reg, w);
        rv = b.read_mem_operand(d, w);
      }
      if (b.oom || lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    // cmp al/rax, imm (3C/3D)
    if ((d.opcode == 0x3cu || d.opcode == 0x3du) && (d.flags & HEX_X86_FLAG_HAS_IMM) != 0u) {
      const uint32_t lv = b.read_reg_cmp(0u, w);
      if (b.oom || lv == CEMIT_IR_NO_VAL) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 8u) imm_val &= 0xffULL;
      else if (w == 16u) imm_val &= 0xffffULL;
      else if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t rv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    // test r, r (84/85 mod == 3, same reg -> cmp r, 0)
    if ((d.opcode == 0x84u || d.opcode == 0x85u) &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u && d.reg == d.rm) {
      if (is_high8_reg(d, d.reg, d.op_size)) return false;
      const uint32_t lv = b.read_reg_cmp(d.reg, w);
      if (b.oom || lv == CEMIT_IR_NO_VAL) return false;
      const uint32_t rv = b.emit_const(w, 0u, d.pc);
      if (b.oom) return false;
      b.has_cmp = true;
      b.cmp_lhs = lv;
      b.cmp_rhs = rv;
      b.cmp_width = w;
      return true;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_ALU) {
    // Flag-clobbering ALU instructions (add/sub/xor/and/or) invalidate any prior cmp state.
    b.has_cmp = false;
    if (w != 32u && w != 64u) return false;

    // Standard ALU: 01/03 (add), 09/0B (or), 21/23 (and), 29/2B (sub), 31/33 (xor)
    if (d.opcode < 0x40u) {
      const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3) & 7u);
      const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
      uint8_t binop = 0u;
      if (!map_alu_group_to_binop(grp, binop)) return false;

      if (sub == 1u || sub == 3u) {
        if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u) return false;
        if (mod == 3u) {
          const uint8_t dst = (sub == 1u) ? d.rm : d.reg;
          const uint8_t rhs_reg = (sub == 1u) ? d.reg : d.rm;
          if (binop == CEMIT_BIN_XOR && dst == rhs_reg) {
            const uint32_t zv = b.emit_inst_dst(
                CEMIT_IR_CONST, 0u, w, b.alloc_dst_for_reg(dst),
                CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0u, d.pc);
            if (b.oom) return false;
            b.write_reg(dst, zv, d.op_size);
            return true;
          }
          const uint32_t lv = b.read_reg_w(dst, w);
          const uint32_t rv = b.read_reg_w(rhs_reg, w);
          if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
          const uint32_t ov = b.emit_inst_dst(
              CEMIT_IR_BINOP, binop, w, b.result_dst(dst, d.op_size), lv, rv, 0u, d.pc);
          if (b.oom) return false;
          b.write_reg_result(dst, ov, d.op_size, d.pc);
          return true;
        }
        // Memory operand form: e.g. `add eax, dword ptr [rbp - 0x10]` (sub == 3)
        if (sub == 3u) {
          const uint32_t lv = b.read_reg_w(d.reg, w);
          const uint32_t rv = b.read_mem_operand(d, w);
          if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
          const uint32_t ov = b.emit_inst_dst(
              CEMIT_IR_BINOP, binop, w, b.result_dst(d.reg, d.op_size), lv, rv, 0u, d.pc);
          if (b.oom) return false;
          b.write_reg_result(d.reg, ov, d.op_size, d.pc);
          return true;
        }
        // sub == 1 with memory destination: `add [rbp - 0x10], eax`
        const uint32_t lv = b.read_mem_operand(d, w);
        const uint32_t rv = b.read_reg(d.reg);
        if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
        const uint32_t ov = b.emit_inst(CEMIT_IR_BINOP, binop, w, lv, rv, 0u, d.pc, true);
        if (b.oom) return false;
        return b.write_mem_operand(d, ov, w);
      }

      if (sub == 5u && (d.flags & HEX_X86_FLAG_HAS_IMM) != 0u) {
        const uint32_t lv = b.read_reg_w(0u, w);
        if (lv == CEMIT_IR_NO_VAL) return false;
        uint64_t imm_val = static_cast<uint64_t>(d.imm);
        if (w == 32u) imm_val &= 0xffffffffULL;
        const uint32_t iv = b.emit_const(w, imm_val, d.pc);
        if (b.oom) return false;
        const uint32_t ov = b.emit_inst_dst(
            CEMIT_IR_BINOP, binop, w, b.result_dst(0u, d.op_size), lv, iv, 0u, d.pc);
        if (b.oom) return false;
        b.write_reg_result(0u, ov, d.op_size, d.pc);
        return true;
      }
      return false;
    }

    // Group 1 ALU r/m, imm8/imm32 (81 / 83)
    if ((d.opcode == 0x81u || d.opcode == 0x83u) && (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3) & 7u);
      uint8_t binop = 0u;
      if (!map_alu_group_to_binop(grp, binop)) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t iv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      if (mod == 3u) {
        const uint32_t lv = b.read_reg_w(d.rm, w);
        if (lv == CEMIT_IR_NO_VAL) return false;
        const uint32_t ov = b.emit_inst_dst(
            CEMIT_IR_BINOP, binop, w, b.result_dst(d.rm, d.op_size), lv, iv, 0u, d.pc);
        if (b.oom) return false;
        b.write_reg_result(d.rm, ov, d.op_size, d.pc);
        return true;
      }
      const uint32_t lv = b.read_mem_operand(d, w);
      if (lv == CEMIT_IR_NO_VAL) return false;
      const uint32_t ov = b.emit_inst(CEMIT_IR_BINOP, binop, w, lv, iv, 0u, d.pc, true);
      if (b.oom) return false;
      return b.write_mem_operand(d, ov, w);
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_MUL) {
    // Flag-clobbering IMUL instructions invalidate any prior cmp state.
    b.has_cmp = false;
    if (w != 32u && w != 64u) return false;
    if (d.opcode == 0x0fu && d.opcode2 == 0xafu &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
      const uint32_t lv = b.read_reg_w(d.reg, w);
      const uint32_t rv = b.read_reg_w(d.rm, w);
      if (lv == CEMIT_IR_NO_VAL || rv == CEMIT_IR_NO_VAL) return false;
      const uint32_t ov = b.emit_inst_dst(
          CEMIT_IR_BINOP, CEMIT_BIN_MUL, w, b.result_dst(d.reg, d.op_size), lv, rv, 0u, d.pc);
      if (b.oom) return false;
      b.write_reg_result(d.reg, ov, d.op_size, d.pc);
      return true;
    }
    if ((d.opcode == 0x69u || d.opcode == 0x6bu) &&
        (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
      const uint32_t lv = b.read_reg_w(d.rm, w);
      if (lv == CEMIT_IR_NO_VAL) return false;
      uint64_t imm_val = static_cast<uint64_t>(d.imm);
      if (w == 32u) imm_val &= 0xffffffffULL;
      const uint32_t iv = b.emit_const(w, imm_val, d.pc);
      if (b.oom) return false;
      const uint32_t ov = b.emit_inst_dst(
          CEMIT_IR_BINOP, CEMIT_BIN_MUL, w, b.result_dst(d.reg, d.op_size), lv, iv, 0u, d.pc);
      if (b.oom) return false;
      b.write_reg_result(d.reg, ov, d.op_size, d.pc);
      return true;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_LEA) {
    if (w != 32u && w != 64u) return false;
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) == 0u || mod == 3u) return false;
    if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return false;
    if (d.reg >= 16u) return false;

    uint32_t acc = CEMIT_IR_NO_VAL;
    if (d.rm != kRegNone) {
      const uint32_t bv = b.read_reg_w(d.rm, w);
      if (bv == CEMIT_IR_NO_VAL) return false;
      acc = bv;
    }
    if (d.index_reg != kRegNone) {
      const uint32_t iv = b.read_reg_w(d.index_reg, w);
      if (iv == CEMIT_IR_NO_VAL) return false;
      uint32_t scaled = iv;
      if (d.scale > 1u) {
        const uint32_t sc = b.emit_const(w, static_cast<uint64_t>(d.scale), d.pc);
        if (b.oom) return false;
        scaled = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_MUL, w, iv, sc, 0u, d.pc, true);
        if (b.oom) return false;
      }
      if (acc == CEMIT_IR_NO_VAL) {
        acc = scaled;
      } else {
        acc = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, w, acc, scaled, 0u, d.pc, true);
        if (b.oom) return false;
      }
    }
    if ((d.flags & HEX_X86_FLAG_HAS_DISP) != 0u && d.disp != 0) {
      if (acc == CEMIT_IR_NO_VAL) {
        uint64_t dv = static_cast<uint64_t>(d.disp);
        if (w == 32u) dv &= 0xffffffffULL;
        acc = b.emit_const(w, dv, d.pc);
        if (b.oom) return false;
      } else if (d.disp > 0) {
        const uint32_t dv = b.emit_const(w, static_cast<uint64_t>(d.disp), d.pc);
        if (b.oom) return false;
        acc = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_ADD, w, acc, dv, 0u, d.pc, true);
        if (b.oom) return false;
      } else {
        const uint64_t mag = 0ULL - static_cast<uint64_t>(d.disp);
        const uint32_t dv = b.emit_const(w, mag, d.pc);
        if (b.oom) return false;
        acc = b.emit_inst(CEMIT_IR_BINOP, CEMIT_BIN_SUB, w, acc, dv, 0u, d.pc, true);
        if (b.oom) return false;
      }
    }
    if (acc == CEMIT_IR_NO_VAL) {
      acc = b.emit_const(w, 0u, d.pc);
      if (b.oom) return false;
    }
    if (b.multi_block && b.reg_fixed_var[d.reg] != CEMIT_IR_NO_VAL) {
      acc = b.emit_inst_dst(CEMIT_IR_COPY, 0u, w, b.reg_fixed_var[d.reg], acc, CEMIT_IR_NO_VAL, 0u, d.pc);
      if (b.oom) return false;
    }
    b.write_reg_result(d.reg, acc, d.op_size, d.pc);
    return true;
  }

  return false;
}

int32_t find_insn_by_pc(const HexX86Decoded* decoded, uint32_t count, uint64_t target_pc) {
  for (uint32_t i = 0u; i < count; ++i) {
    if (decoded[i].pc == target_pc) return static_cast<int32_t>(i);
  }
  return -1;
}


static inline bool is_gen_alpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

static inline bool is_gen_digit(char c) {
  return c >= '0' && c <= '9';
}

static bool str_eq(const char* a, const char* b) {
  if (!a || !b) return false;
  uint32_t i = 0u;
  while (a[i] != '\0' && b[i] != '\0') {
    if (a[i] != b[i]) return false;
    ++i;
  }
  return a[i] == '\0' && b[i] == '\0';
}

static bool is_reserved_c11_or_reg_name(const char* s) {
  static const char* const kReserved[] = {
      // C11 keywords
      "auto", "break", "case", "char", "const", "continue", "default", "do",
      "double", "else", "enum", "extern", "float", "for", "goto", "if",
      "inline", "int", "long", "register", "restrict", "return", "short",
      "signed", "sizeof", "static", "struct", "switch", "typedef", "union",
      "unsigned", "void", "volatile", "while",
      "_Alignas", "_Alignof", "_Atomic", "_Bool", "_Complex", "_Generic",
      "_Imaginary", "_Noreturn", "_Static_assert", "_Thread_local",
      // Fixed-width prelude typedefs
      "uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64",
      "uint8_t", "uintptr_t",
      // x86-64 GPR & XMM register names used as local variables
      "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
      "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
      "xmm0", "xmm1", "xmm2", "xmm3", "xmm4", "xmm5", "xmm6", "xmm7",
      "xmm8", "xmm9", "xmm10", "xmm11", "xmm12", "xmm13", "xmm14", "xmm15",
  };
  for (uint32_t i = 0u; i < static_cast<uint32_t>(sizeof(kReserved) / sizeof(kReserved[0])); ++i) {
    if (str_eq(s, kReserved[i])) return true;
  }
  return false;
}

static uint32_t format_sub_name(uint64_t addr, char* out_buf, uint32_t out_cap) {
  if (out_cap < 8u) return 0u;
  uint32_t sp = 0u;
  out_buf[sp++] = 's';
  out_buf[sp++] = 'u';
  out_buf[sp++] = 'b';
  out_buf[sp++] = '_';
  static const char kHi[] = "0123456789ABCDEF";
  char tmp[16];
  uint32_t tn = 0u;
  uint64_t v = addr;
  do {
    tmp[tn++] = kHi[v & 0xFu];
    v >>= 4u;
  } while (v != 0ULL && tn < 16u);
  while (tn > 0u && sp + 1u < out_cap) {
    out_buf[sp++] = tmp[--tn];
  }
  out_buf[sp] = '\0';
  return sp;
}

static uint32_t sanitize_func_name(
    const char* raw,
    uint32_t raw_len,
    uint64_t base_addr,
    char* out_buf,
    uint32_t out_cap) {
  if (out_cap < 16u) return 0u;
  if (raw == nullptr || raw_len == 0u) {
    return format_sub_name(base_addr, out_buf, out_cap);
  }
  uint32_t out_len = 0u;
  if (is_gen_digit(raw[0])) {
    out_buf[out_len++] = 'f';
    out_buf[out_len++] = 'n';
    out_buf[out_len++] = '_';
  }
  for (uint32_t i = 0u; i < raw_len && out_len + 1u < out_cap; ++i) {
    const char c = raw[i];
    if (is_gen_alpha(c) || is_gen_digit(c) || c == '_') {
      out_buf[out_len++] = c;
    } else {
      out_buf[out_len++] = '_';
    }
  }
  if (out_len == 0u) {
    return format_sub_name(base_addr, out_buf, out_cap);
  }
  out_buf[out_len] = '\0';
  if (is_reserved_c11_or_reg_name(out_buf)) {
    const uint32_t max_body = (out_cap > 4u) ? (out_cap - 4u) : 0u;
    const uint32_t keep = (out_len < max_body) ? out_len : max_body;
    for (uint32_t k = keep; k > 0u; --k) {
      out_buf[k + 2u] = out_buf[k - 1u];
    }
    out_buf[0] = 'f';
    out_buf[1] = 'n';
    out_buf[2] = '_';
    out_len = keep + 3u;
    out_buf[out_len] = '\0';
  }
  return out_len;
}

// Validate that strict C output has zero `goto` statements and no out-of-scope `vN` uses.
static bool validate_strict_c_output(const char* text, uint32_t len) {
  if (!text || len == 0u) return false;

  auto is_ident_char = [](char c) -> bool {
    return is_gen_alpha(c) || is_gen_digit(c) || c == '_';
  };

  uint32_t body_pos = 0u;
  while (body_pos < len && text[body_pos] != '{') ++body_pos;
  if (body_pos >= len) return false;

  // 1. Reject any `goto ` statement inside the function body so irreducible or
  //    partially structured strict CFGs fall through to the 0-goto general emitter.
  for (uint32_t i = body_pos + 1u; i + 5u <= len; ++i) {
    if (text[i] == 'g' && text[i + 1u] == 'o' && text[i + 2u] == 't' &&
        text[i + 3u] == 'o' && (text[i + 4u] == ' ' || text[i + 4u] == '\t') &&
        !is_ident_char(text[i - 1u])) {
      return false;
    }
  }

  // 2. Check every `v<N>` inside the function body is declared in an enclosing brace scope.
  constexpr uint32_t kTrackVars = 512u;
  uint8_t var_depth[kTrackVars];
  hex::mem_set(var_depth, 0, sizeof(var_depth));
  uint32_t depth = 1u;
  auto is_type_tok = [](const char* s, uint32_t n) -> bool {
    static const char* const kTypes[] = {
        "uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64"};
    for (uint32_t t = 0u; t < 8u; ++t) {
      const char* tn = kTypes[t];
      uint32_t m = 0u;
      while (tn[m] != '\0' && m < n && tn[m] == s[m]) ++m;
      if (tn[m] == '\0' && m == n) return true;
    }
    return false;
  };

  for (uint32_t i = body_pos + 1u; i < len; ++i) {
    const char c = text[i];
    if (c == '{') {
      ++depth;
      continue;
    }
    if (c == '}') {
      for (uint32_t k = 0u; k < kTrackVars; ++k) {
        if (var_depth[k] == depth) var_depth[k] = 0u;
      }
      if (depth == 0u) return false;
      --depth;
      continue;
    }
    if (c == 'v' && i + 1u < len && is_gen_digit(text[i + 1u]) &&
        (i == 0u || !is_ident_char(text[i - 1u]))) {
      uint32_t j = i + 1u;
      uint32_t vid = 0u;
      while (j < len && is_gen_digit(text[j])) {
        if (vid < kTrackVars) vid = vid * 10u + static_cast<uint32_t>(text[j] - '0');
        ++j;
      }
      if (j < len && is_ident_char(text[j])) continue;
      if (vid < kTrackVars) {
        // Check if preceded by a fixed-width type token on the same line (declaration).
        uint32_t p = i;
        while (p > body_pos && text[p - 1u] == ' ') --p;
        uint32_t tok_end = p;
        while (p > body_pos && is_ident_char(text[p - 1u])) --p;
        const bool is_decl = (tok_end > p) && is_type_tok(text + p, tok_end - p);
        if (is_decl) {
          var_depth[vid] = static_cast<uint8_t>(depth < 255u ? depth : 255u);
        } else if (var_depth[vid] == 0u) {
          return false;
        }
      }
      i = j - 1u;
    }
  }
  return depth == 0u;
}

// ============================================================================
// Strict/Structured Fast-Path Emitter (small clean x86-64 functions)
// ============================================================================

HexStatus try_emit_x86_64_strict(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* local_name,
    uint32_t local_name_len,
    uint32_t abi_id,
    uint32_t emit_flags) {
  if (byte_len > kMaxX86Bytes) return HEX_ERR_UNSUPPORTED;

  hex::Arena& work_arena = x86_work_arena();
#if !defined(HEX_UNIFIED_WASM)
  work_arena.reset();
#endif
  // ArenaScope preserves caller-allocated input buffers on shared_scratch_arena().
  hex::ArenaScope work_scope(work_arena);

  // Stage 1: Full-buffer fail-closed decode (supporting 1-byte `leave` 0xC9 as epilogue).
  HexX86Decoded* decoded = work_arena.alloc<HexX86Decoded>(kMaxX86Insns);
  if (!decoded) return HEX_ERR_OOM;

  uint32_t off = 0u;
  uint32_t insn_count = 0u;
  bool has_ret = false;
  while (off < byte_len) {
    if (insn_count >= kMaxX86Insns) return HEX_ERR_UNSUPPORTED;
    HexX86Decoded& d = decoded[insn_count];
    if (bytes[off] == 0xc9u) {
      hex::mem_set(&d, 0, sizeof(HexX86Decoded));
      d.pc = base_addr + static_cast<uint64_t>(off);
      d.length = 1u;
      d.opcode = 0xc9u;
      d.kind = HEX_X86_KIND_NOP;
      d.cap = HEX_X86_CAP_DECOMP;
      d.valid = 1u;
      d.reg = kRegNone;
      d.rm = kRegNone;
      d.index_reg = kRegNone;
      d.mn[0] = 'l'; d.mn[1] = 'e'; d.mn[2] = 'a'; d.mn[3] = 'v'; d.mn[4] = 'e'; d.mn[5] = '\0';
    } else {
      const HexStatus st = hex_x86_64_decode_one(
          bytes + off, byte_len - off, base_addr + static_cast<uint64_t>(off), &d);
      if (st != HEX_OK) return HEX_ERR_UNSUPPORTED;
      if (d.valid == 0u || d.length == 0u ||
          (d.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) != 0u ||
          d.cap != HEX_X86_CAP_DECOMP) {
        return HEX_ERR_UNSUPPORTED;
      }
      if (static_cast<uint32_t>(d.length) > byte_len - off) return HEX_ERR_UNSUPPORTED;
    }

    if (d.kind == HEX_X86_KIND_CALL) return HEX_ERR_UNSUPPORTED;
    if (d.kind == HEX_X86_KIND_RET) {
      if (d.opcode != 0xc3u) return HEX_ERR_UNSUPPORTED;
      has_ret = true;
    }
    if ((d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
        (d.flags & HEX_X86_FLAG_HAS_TARGET) == 0u) {
      return HEX_ERR_UNSUPPORTED;
    }

    off += static_cast<uint32_t>(d.length);
    ++insn_count;
  }
  if (off != byte_len || insn_count == 0u || !has_ret) return HEX_ERR_UNSUPPORTED;

  // Stage 2: Basic block partitioning & jump target validation.
  uint8_t is_leader[kMaxX86Insns];
  uint32_t insn_to_block[kMaxX86Insns];
  hex::mem_set(is_leader, 0, insn_count);
  is_leader[0] = 1u;

  for (uint32_t i = 0u; i < insn_count; ++i) {
    const HexX86Decoded& d = decoded[i];
    if (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) {
      const int32_t tidx = find_insn_by_pc(decoded, insn_count, d.target);
      if (tidx < 0) return HEX_ERR_UNSUPPORTED;  // out-of-function or misaligned branch target
      is_leader[static_cast<uint32_t>(tidx)] = 1u;
      if (i + 1u < insn_count) is_leader[i + 1u] = 1u;
    } else if (d.kind == HEX_X86_KIND_RET) {
      if (i + 1u < insn_count) is_leader[i + 1u] = 1u;
    }
  }

  uint32_t block_start[kMaxX86Blocks];
  uint32_t block_end[kMaxX86Blocks];
  uint64_t block_addr[kMaxX86Blocks];
  uint32_t num_blocks = 0u;
  for (uint32_t i = 0u; i < insn_count; ++i) {
    if (is_leader[i]) {
      if (num_blocks >= kMaxX86Blocks) return HEX_ERR_UNSUPPORTED;
      if (num_blocks > 0u) block_end[num_blocks - 1u] = i;
      block_start[num_blocks] = i;
      block_addr[num_blocks] = decoded[i].pc;
      ++num_blocks;
    }
    insn_to_block[i] = num_blocks - 1u;
  }
  block_end[num_blocks - 1u] = insn_count;

  // Build CFG successor CSR arrays (for Jcc: succ[0]=taken, succ[1]=fallthrough).
  uint32_t succ_off[kMaxX86Blocks + 1u];
  int32_t succ_dst_i32[kMaxX86Blocks * 2u];
  uint32_t succ_dst_u32[kMaxX86Blocks * 2u];
  uint32_t edge_cursor = 0u;

  for (uint32_t b = 0u; b < num_blocks; ++b) {
    succ_off[b] = edge_cursor;
    const uint32_t last_i = block_end[b] - 1u;
    const HexX86Decoded& tail = decoded[last_i];
    if (tail.kind == HEX_X86_KIND_RET) {
      // no successors
    } else if (tail.kind == HEX_X86_KIND_JMP) {
      const int32_t tidx = find_insn_by_pc(decoded, insn_count, tail.target);
      if (tidx < 0) return HEX_ERR_UNSUPPORTED;
      const uint32_t tb = insn_to_block[static_cast<uint32_t>(tidx)];
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(tb);
      succ_dst_u32[edge_cursor] = tb;
      ++edge_cursor;
    } else if (tail.kind == HEX_X86_KIND_JCC) {
      const int32_t tidx = find_insn_by_pc(decoded, insn_count, tail.target);
      if (tidx < 0 || b + 1u >= num_blocks) return HEX_ERR_UNSUPPORTED;
      const uint32_t tb = insn_to_block[static_cast<uint32_t>(tidx)];
      const uint32_t fb = b + 1u;
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(tb);
      succ_dst_u32[edge_cursor] = tb;
      ++edge_cursor;
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(fb);
      succ_dst_u32[edge_cursor] = fb;
      ++edge_cursor;
    } else {
      if (b + 1u >= num_blocks) return HEX_ERR_UNSUPPORTED;  // fall off end without ret
      succ_dst_i32[edge_cursor] = static_cast<int32_t>(b + 1u);
      succ_dst_u32[edge_cursor] = b + 1u;
      ++edge_cursor;
    }
  }
  succ_off[num_blocks] = edge_cursor;

  // Stage 3: Dominators & Natural Loops via loop_engine (for multi-block functions).
  const bool multi_block = (num_blocks > 1u);
  HexLoopResult loop_res{};
  int32_t single_idom[1] = {-1};
  int32_t single_ipdom[1] = {-1};
  uint32_t* loop_headers_u32 = nullptr;

  if (multi_block) {
    const HexStatus lst = hex_loop_analyze_arena(
        work_arena,
        num_blocks,
        succ_off,
        edge_cursor > 0u ? succ_dst_i32 : nullptr,
        0,
        nullptr,
        nullptr,
        &loop_res);
    if (lst != HEX_OK) return lst;
    if (loop_res.num_loops > 0u) {
      loop_headers_u32 = work_arena.alloc<uint32_t>(loop_res.num_loops);
      if (!loop_headers_u32) return HEX_ERR_OOM;
      for (uint32_t l = 0u; l < loop_res.num_loops; ++l) {
        loop_headers_u32[l] = static_cast<uint32_t>(loop_res.loop_header[l]);
      }
    }
  }

  // Stage 4: Lift each basic block into CEmitInst SSA/mutable-var IR.
  LiftBuilder builder(&work_arena, abi_id, base_addr, multi_block);
  if (!builder.insts.reserve(static_cast<size_t>(insn_count) * 4u + 16u)) {
    return HEX_ERR_OOM;
  }

  // For multi-block functions (branches/loops), pre-allocate persistent variable IDs
  // for registers written in multiple blocks so cross-block/loop updates stay coherent.
  bool reg_written_in_bb0[16];
  uint16_t reg_max_width[16];
  for (uint32_t r = 0u; r < 16u; ++r) {
    reg_written_in_bb0[r] = false;
    reg_max_width[r] = 0u;
  }
  if (multi_block) {
    uint32_t reg_write_blocks[16];
    uint32_t reg_last_block[16];
    for (uint32_t r = 0u; r < 16u; ++r) {
      reg_write_blocks[r] = 0u;
      reg_last_block[r] = 0xffffffffu;
    }
    for (uint32_t b = 0u; b < num_blocks; ++b) {
      for (uint32_t i = block_start[b]; i < block_end[b]; ++i) {
        const HexX86Decoded& d = decoded[i];
        if (d.kind == HEX_X86_KIND_NOP) continue;
        FrameState dummy_frame{0, false, 0};
        if (step_frame_state(d, dummy_frame) != FRAME_NOT_FRAME) continue;
        uint8_t dst = kRegNone;
        const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6) & 3u);
        if (d.kind == HEX_X86_KIND_MOV) {
          if (d.opcode >= 0xb8u && d.opcode <= 0xbfu) dst = d.rm;
          else if ((d.opcode == 0xc6u || d.opcode == 0xc7u) && mod == 3u) dst = d.rm;
          else if ((d.opcode == 0x88u || d.opcode == 0x89u) && mod == 3u) dst = d.rm;
          else if (d.opcode == 0x8au || d.opcode == 0x8bu) dst = d.reg;
        } else if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_LEA || d.kind == HEX_X86_KIND_MUL) {
          dst = d.reg;
        } else if (d.kind == HEX_X86_KIND_ALU) {
          if (d.opcode < 0x40u) {
            const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
            if (sub == 1u && mod == 3u) dst = d.rm;
            else if (sub == 3u) dst = d.reg;
            else if (sub == 5u) dst = 0u;
          } else if ((d.opcode == 0x81u || d.opcode == 0x83u) && mod == 3u) {
            dst = d.rm;
          }
        }
        if (dst < 16u) {
          if (b == 0u) reg_written_in_bb0[dst] = true;
          if (d.op_size > reg_max_width[dst]) reg_max_width[dst] = d.op_size;
          if (reg_last_block[dst] != b) {
            reg_last_block[dst] = b;
            ++reg_write_blocks[dst];
          }
        }
      }
    }
    for (uint32_t r = 0u; r < 16u; ++r) {
      if (reg_write_blocks[r] > 1u) {
        builder.reg_fixed_var[r] = builder.next_ssa++;
      }
    }
  }

  // Forward CFG dataflow pass for (sp_delta, fp_valid, fp_delta) relative to entry RSP.
  FrameState block_in_frame[kMaxX86Blocks];
  bool block_visited[kMaxX86Blocks];
  uint32_t wl[kMaxX86Blocks];
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    block_in_frame[b] = FrameState{0, false, 0};
    block_visited[b] = false;
  }
  uint32_t wl_head = 0u;
  uint32_t wl_tail = 0u;
  block_visited[0] = true;
  wl[wl_tail++] = 0u;
  while (wl_head < wl_tail) {
    const uint32_t b = wl[wl_head++];
    FrameState cur = block_in_frame[b];
    for (uint32_t i = block_start[b]; i < block_end[b]; ++i) {
      if (step_frame_state(decoded[i], cur) == FRAME_BAIL) {
        return HEX_ERR_UNSUPPORTED;
      }
    }
    for (uint32_t e = succ_off[b]; e < succ_off[b + 1u]; ++e) {
      const uint32_t succ = succ_dst_u32[e];
      if (!block_visited[succ]) {
        block_visited[succ] = true;
        block_in_frame[succ] = cur;
        wl[wl_tail++] = succ;
      } else if (block_in_frame[succ] != cur) {
        return HEX_ERR_UNSUPPORTED;
      }
    }
  }

  uint32_t block_inst_off[kMaxX86Blocks + 1u];
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    block_inst_off[b] = static_cast<uint32_t>(builder.insts.size());
    builder.has_cmp = false;
    builder.frame = block_visited[b] ? block_in_frame[b] : FrameState{0, false, 0};

    // Pre-declare multi-block fixed vars not written in entry bb0 at function scope
    // so C11 branch scopes (if/else) never leave them undeclared in sibling blocks.
    if (multi_block && b == 0u) {
      for (uint32_t r = 0u; r < 16u; ++r) {
        if (builder.reg_fixed_var[r] != CEMIT_IR_NO_VAL && !reg_written_in_bb0[r]) {
          const uint16_t init_w = (reg_max_width[r] == 8u || reg_max_width[r] == 16u ||
                                   reg_max_width[r] == 32u || reg_max_width[r] == 64u)
                                      ? reg_max_width[r]
                                      : 64u;
          const uint32_t zc = builder.emit_const(init_w, 0u, base_addr);
          if (builder.oom) return HEX_ERR_OOM;
          builder.emit_inst_dst(
              CEMIT_IR_COPY, 0u, init_w, builder.reg_fixed_var[r],
              zc, CEMIT_IR_NO_VAL, 0u, base_addr);
          if (builder.oom) return HEX_ERR_OOM;
        }
      }
    }

    const uint32_t bs = block_start[b];
    const uint32_t be = block_end[b];
    for (uint32_t i = bs; i < be; ++i) {
      const HexX86Decoded& d = decoded[i];
      if (d.kind == HEX_X86_KIND_RET) {
        const bool preserve_rax_u64 =
            ((emit_flags & (HEX_X86_EMIT_FLAG_CLEAN_C | HEX_EMIT_FLAG_RECOMPILE_C)) != 0u);
        builder.cur_pc = d.pc;
        uint32_t ret_val = CEMIT_IR_NO_VAL;
        uint16_t ret_w = 0u;
        if (builder.wrote_rax) {
          if (preserve_rax_u64 && builder.ret_width == 32u) {
            if (builder.reg32_raw[0] != 0u) {
              ret_val = builder.read_reg(0u);
            } else {
              const uint32_t lo = builder.emit_inst(
                  CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 32u, builder.reg_val[0],
                  CEMIT_IR_NO_VAL, 0u, d.pc, true);
              if (builder.oom) return HEX_ERR_OOM;
              ret_val = builder.emit_inst(
                  CEMIT_IR_UNOP, CEMIT_UN_ZEXT, 64u, lo,
                  CEMIT_IR_NO_VAL, 0u, d.pc, true);
            }
            if (builder.oom) return HEX_ERR_OOM;
            ret_w = 64u;
          } else {
            ret_val = builder.reg_val[0];
            ret_w = builder.ret_width;
          }
        }
        builder.emit_inst(
            CEMIT_IR_RET, 0u, ret_w, ret_val, CEMIT_IR_NO_VAL, 0u, d.pc, false);
        if (builder.oom) return HEX_ERR_OOM;
        continue;
      }
      if (d.kind == HEX_X86_KIND_JMP) {
        builder.emit_inst(
            CEMIT_IR_BRANCH, 0u, 0u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, d.target, d.pc, false);
        if (builder.oom) return HEX_ERR_OOM;
        continue;
      }
      if (d.kind == HEX_X86_KIND_JCC) {
        if (!builder.has_cmp) return HEX_ERR_UNSUPPORTED;
        const uint8_t cc = (d.opcode == 0x0fu) ? static_cast<uint8_t>(d.opcode2 & 0x0fu)
                                               : static_cast<uint8_t>(d.opcode & 0x0fu);
        uint8_t cmp_op = 0u;
        if (!map_x86_cc_to_cemit_cmp(cc, cmp_op)) return HEX_ERR_UNSUPPORTED;
        const uint32_t cond_v = builder.emit_inst(
            CEMIT_IR_CMP, cmp_op, builder.cmp_width, builder.cmp_lhs, builder.cmp_rhs, 0u, d.pc, true);
        if (builder.oom) return HEX_ERR_OOM;
        builder.emit_inst(
            CEMIT_IR_CONDBR, cmp_op, 0u, cond_v, CEMIT_IR_NO_VAL, d.target, d.pc, false);
        if (builder.oom) return HEX_ERR_OOM;
        continue;
      }
      if (!lift_one_x86_insn(builder, d)) {
        return builder.oom ? HEX_ERR_OOM : HEX_ERR_UNSUPPORTED;
      }
      if (builder.oom) return HEX_ERR_OOM;
    }
  }
  block_inst_off[num_blocks] = static_cast<uint32_t>(builder.insts.size());

  // Stage 5: Emit structured C text + linemap into the physically isolated g_x86_emit_arena.
  CEmitFunctionView view{};
  view.func_name = local_name_len > 0u ? local_name : nullptr;
  view.func_name_len = local_name_len;
  view.entry_va = base_addr;
  view.num_params = builder.num_params;
  const bool preserve_rax_u64 =
      ((emit_flags & (HEX_X86_EMIT_FLAG_CLEAN_C | HEX_EMIT_FLAG_RECOMPILE_C)) != 0u);
  const bool zero_extend_eax_ret = preserve_rax_u64 && builder.wrote_rax && builder.ret_width == 32u;
  view.ret_width = builder.wrote_rax ? (zero_extend_eax_ret ? 64u : builder.ret_width) : 0u;
  view.ret_is_signed = (builder.wrote_rax && builder.ret_width == 32u && !zero_extend_eax_ret) ? 1u : 0u;
  view.num_blocks = num_blocks;
  view.entry_block = 0u;
  view.block_inst_off = block_inst_off;
  view.block_addr = block_addr;
  view.insts = builder.insts.data();
  view.num_insts = static_cast<uint32_t>(builder.insts.size());
  view.succ_off = succ_off;
  view.succ_dst = edge_cursor > 0u ? succ_dst_u32 : nullptr;
  view.idom = multi_block ? loop_res.cfg.idom : single_idom;
  view.ipdom = multi_block ? loop_res.cfg.pdom_idom : single_ipdom;
  view.num_loops = multi_block ? loop_res.num_loops : 0u;
  view.loop_header = loop_headers_u32;
  view.loop_parent = multi_block ? loop_res.loop_parent : nullptr;
  view.node_innermost_loop = multi_block ? loop_res.node_innermost_loop : nullptr;

  hex::decompiler::bind_arena(&x86_emit_arena());
  const int32_t emit_rc = hex_decomp_emit_c_ex(&view, kMaxEmitBytes, emit_flags);
  if (emit_rc != HEX_OK) {
    clear_x86_last_output();
    return static_cast<HexStatus>(emit_rc);
  }

  const char* emitted_text = hex_decomp_get_text_ptr();
  const uint32_t emitted_len = hex_decomp_get_text_len();
  if (!validate_strict_c_output(emitted_text, emitted_len)) {
    clear_x86_last_output();
    return HEX_ERR_UNSUPPORTED;
  }

  g_x86_output.text = emitted_text;
  g_x86_output.text_len = emitted_len;
  g_x86_output.linemap = hex_decomp_get_linemap_ptr();
  g_x86_output.linemap_count = hex_decomp_get_linemap_count();
  return HEX_OK;
}

// ============================================================================
// General x86-64 C11 Emitter (100% real-world x86-64 coverage up to 64 KiB)
// ============================================================================

constexpr uint32_t kMaxGeneralX86Bytes = 65536u;
constexpr uint32_t kMaxGeneralX86Insns = 8192u;
constexpr uint32_t kMaxGeneralTextCap = 768u * 1024u;
constexpr uint32_t kMaxGeneralLineMapCap = 12288u;  // >= one entry per instruction, with margin (768K+192K < 1M emit arena)
constexpr uint32_t kMaxGeneralCallees = 512u;
constexpr uint32_t kMaxGeneralGlobals = 512u;

static const char* const kGpr64Names[16] = {
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi",
    "r8",  "r9",  "r10", "r11", "r12", "r13", "r14", "r15",
};

struct GenTextBuf {
  char* data;
  uint32_t cap;
  uint32_t len;
  uint32_t line_no;
  bool overflow;
  HexLineMapEntry* lm;
  uint32_t lm_cap;
  uint32_t lm_count;
  bool lm_overflow = false;  // a line-map entry did not fit (never drop one silently)

  void put_char(char c) {
    if (overflow) return;
    if (len + 1u >= cap) {
      overflow = true;
      return;
    }
    data[len++] = c;
    data[len] = '\0';
    if (c == '\n') ++line_no;
  }

  void put_str(const char* s) {
    if (!s || overflow) return;
    while (*s != '\0') {
      put_char(*s++);
      if (overflow) return;
    }
  }

  void put_bytes(const char* s, uint32_t n) {
    if (!s || overflow) return;
    for (uint32_t i = 0u; i < n; ++i) {
      put_char(s[i]);
      if (overflow) return;
    }
  }

  void put_indent(uint32_t depth) {
    if (depth > 32u) depth = 32u;
    for (uint32_t i = 0u; i < depth; ++i) {
      put_str("    ");
    }
  }

  void put_u64_hex(uint64_t val, bool upper) {
    static const char kLo[] = "0123456789abcdef";
    static const char kHi[] = "0123456789ABCDEF";
    const char* d = upper ? kHi : kLo;
    char tmp[16];
    uint32_t n = 0u;
    do {
      tmp[n++] = d[val & 0xFu];
      val >>= 4u;
    } while (val != 0u);
    while (n > 0u) put_char(tmp[--n]);
  }

  void put_u8_hex2(uint8_t val) {
    static const char kHi[] = "0123456789ABCDEF";
    put_char(kHi[(val >> 4u) & 0xFu]);
    put_char(kHi[val & 0xFu]);
  }

  void put_u64_dec(uint64_t val) {
    char tmp[24];
    uint32_t n = 0u;
    do {
      tmp[n++] = static_cast<char>('0' + (val % 10u));
      val /= 10u;
    } while (val != 0u);
    while (n > 0u) put_char(tmp[--n]);
  }

  void put_imm_u64(uint64_t val) {
    if (val >= 100ULL) {
      put_str("0x");
      put_u64_hex(val, true);
      if (val > 0xFFFFFFFFULL) put_str("ULL");
    } else {
      put_u64_dec(val);
    }
  }

  void put_gpr(uint8_t reg) {
    put_str(kGpr64Names[reg & 15u]);
  }

  void put_xmm(uint8_t reg) {
    put_str("xmm");
    put_u64_dec(reg & 15u);
  }

  void put_xmm_hi(uint8_t reg) {
    put_str("xmm");
    put_u64_dec(reg & 15u);
    put_str("_hi");
  }

  void record_line(uint64_t addr) {
    if (!lm) return;
    if (lm_count > 0u && lm[lm_count - 1u].line_no == line_no &&
        lm[lm_count - 1u].addr == addr) {
      return;
    }
    if (lm_count >= lm_cap) {
      lm_overflow = true;
      return;
    }
    lm[lm_count].line_no = line_no;
    lm[lm_count].block_id = 0u;
    lm[lm_count].addr = addr;
    ++lm_count;
  }
};

struct GeneralInsn {
  HexX86Decoded d;
  uint8_t is_raw;
  uint8_t raw_byte;
  uint8_t is_xchg;
  uint8_t is_leave;
  uint8_t is_f3_movq;
  uint8_t is_trap;  // int3 / hlt / ud2: execution never continues past this instruction
  uint8_t is_flagop;  // clc (F8) / stc (F9) / cmc (F5): only CF changes
  uint8_t is_popcnt;  // popcnt r, r/m ([66] F3 [REX] 0F B8 /r); d holds the modrm operands
  uint8_t is_strop;   // movs / stos (A4 A5 AA AB); d.opcode is the string opcode
  uint8_t strop_rep;  // F3 (rep) prefix on a string instruction
  uint8_t is_bswap;   // bswap r32/r64 ([REX] 0F C8+r); d.rm is the register, d.op_size 32/64
  uint8_t sse_pfx;    // 0=none, 1=66, 2=F2, 3=F3 (for 0F SSE/SSE2 ops)
  uint8_t sse_op3;    // 3rd opcode byte for 0F 38 xx / 0F 3A xx
  uint8_t is_x87;     // x87 FP instruction (D9/DB/DD/DE/DF)
  uint8_t x87_kind;   // 1=fld_m, 2=fld_st, 3=fild_m, 4=fstp_m, 5=fstp_st, 6=arithp, 7=fxch, 8=fucomip
};

// Decomp-local segment-override markers stored in HexX86Decoded::flags (the decoder only
// uses bits 0..9). FS/GS change the effective address in 64-bit mode; CS/DS/ES/SS do not.
constexpr uint32_t kGenFlagSegFs = 1u << 20;
constexpr uint32_t kGenFlagSegGs = 1u << 21;

struct LegacyPrefixInfo {
  uint8_t seg;    // 0 none, 0x64 fs, 0x65 gs (last FS/GS override wins)
  bool has_67;
};

static LegacyPrefixInfo scan_legacy_prefixes(const uint8_t* p, uint32_t len) {
  LegacyPrefixInfo info{0u, false};
  for (uint32_t k = 0u; k < len && k < 15u; ++k) {
    const uint8_t b = p[k];
    if (b == 0x64u || b == 0x65u) {
      info.seg = b;
      continue;
    }
    if (b == 0x67u) {
      info.has_67 = true;
      continue;
    }
    if (b == 0x66u || b == 0xf0u || b == 0xf2u || b == 0xf3u ||
        b == 0x26u || b == 0x2eu || b == 0x36u || b == 0x3eu) {
      continue;
    }
    break;
  }
  return info;
}

static bool decoded_has_mem_operand(const HexX86Decoded& d) {
  return (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && ((d.modrm >> 6u) & 3u) != 3u;
}

static int32_t find_gen_insn_by_pc(const GeneralInsn* insns, uint32_t count, uint64_t target_pc) {
  uint32_t lo = 0u;
  uint32_t hi = count;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    const uint64_t pc = insns[mid].d.pc;
    if (pc == target_pc) return static_cast<int32_t>(mid);
    if (pc < target_pc) lo = mid + 1u;
    else hi = mid;
  }
  return -1;
}

static bool add_unique_u64(uint64_t* arr, uint32_t* count, uint32_t cap, uint64_t val) {
  for (uint32_t i = 0u; i < *count; ++i) {
    if (arr[i] == val) return true;
  }
  if (*count < cap) {
    arr[(*count)++] = val;
    return true;
  }
  return false;
}

static bool contains_u64(const uint64_t* arr, uint32_t count, uint64_t val) {
  for (uint32_t i = 0u; i < count; ++i) {
    if (arr[i] == val) return true;
  }
  return false;
}

static const char* width_to_uint_type(uint8_t op_size) {
  switch (op_size) {
    case 8u: return "uint8";
    case 16u: return "uint16";
    case 32u: return "uint32";
    default: return "uint64";
  }
}

static const char* width_to_int_type(uint8_t op_size) {
  switch (op_size) {
    case 8u: return "int8";
    case 16u: return "int16";
    case 32u: return "int32";
    default: return "int64";
  }
}

static uint64_t mask_imm_by_size(int64_t imm, uint8_t op_size) {
  const uint64_t u = static_cast<uint64_t>(imm);
  switch (op_size) {
    case 8u: return u & 0xffULL;
    case 16u: return u & 0xffffULL;
    case 32u: return u & 0xffffffffULL;
    default: return u;
  }
}

// REG-X86-PINSRB: the ModRM source is r32/m8, so register encodings
// 4..7 name the low byte of ESP..EDI even when REX is absent.
static uint8_t pinsr_source_width(const HexX86Decoded& d) {
  if (str_eq(d.mn, "pinsrb")) return 8u;
  if (str_eq(d.mn, "pinsrd")) return 32u;
  if (str_eq(d.mn, "pinsrq")) return 64u;
  return 0u;
}

static bool is_sse2_insn(const HexX86Decoded& d) {
  if (d.opcode != 0x0fu) return false;
  switch (d.opcode2) {
    case 0x10u: case 0x11u: case 0x12u: case 0x13u: case 0x14u: case 0x15u: case 0x16u: case 0x17u:
    case 0x28u: case 0x29u: case 0x2au: case 0x2cu: case 0x2eu: case 0x2fu:
    case 0x38u: case 0x3au:
    case 0x50u: case 0x51u: case 0x54u: case 0x55u: case 0x56u: case 0x57u: case 0x58u: case 0x59u: case 0x5au:
    case 0x5cu: case 0x5du: case 0x5eu: case 0x5fu:
    case 0x60u: case 0x61u: case 0x62u: case 0x63u: case 0x64u: case 0x65u: case 0x66u: case 0x67u:
    case 0x68u: case 0x69u: case 0x6au: case 0x6bu: case 0x6cu: case 0x6du: case 0x6eu: case 0x6fu:
    case 0x70u: case 0x71u: case 0x72u: case 0x73u: case 0x74u: case 0x75u: case 0x76u: case 0x7eu: case 0x7fu:
    case 0xc2u: case 0xc4u: case 0xc5u: case 0xc6u:
    case 0xd1u: case 0xd2u: case 0xd3u: case 0xd4u: case 0xd5u: case 0xd6u: case 0xd7u:
    case 0xdau: case 0xdbu: case 0xdeu: case 0xdfu:
    case 0xe1u: case 0xe2u: case 0xe4u: case 0xe5u: case 0xeau: case 0xebu: case 0xeeu: case 0xefu:
    case 0xf1u: case 0xf2u: case 0xf3u: case 0xf4u: case 0xf5u: case 0xf6u:
    case 0xf8u: case 0xf9u: case 0xfau: case 0xfbu: case 0xfcu: case 0xfdu: case 0xfeu:
      return true;
    default:
      return false;
  }
}

static bool is_bit_scan_or_count(const HexX86Decoded& d) {
  return d.opcode == 0x0fu && (d.opcode2 == 0xbcu || d.opcode2 == 0xbdu);
}

// Called only for decoded 0F BC/BD. The decoder resolves the F3 prefix.
static bool is_zero_count(const HexX86Decoded& d) {
  return d.mn[0] == 'l' || d.mn[0] == 't';
}

static bool is_shld_shrd_insn(const HexX86Decoded& d) {
  return d.opcode == 0x0fu && (d.opcode2 == 0xa4u || d.opcode2 == 0xa5u || d.opcode2 == 0xacu || d.opcode2 == 0xadu);
}

static bool is_bt_insn(const HexX86Decoded& d) {
  return d.opcode == 0x0fu &&
         (d.opcode2 == 0xa3u || d.opcode2 == 0xabu ||
          d.opcode2 == 0xb3u || d.opcode2 == 0xbbu ||
          (d.opcode2 == 0xbau && ((d.modrm >> 3u) & 7u) >= 4u));
}

static bool is_cmovcc_insn(const HexX86Decoded& d) {
  return d.opcode == 0x0fu && (d.opcode2 & 0xf0u) == 0x40u;
}

static bool is_setcc_insn(const HexX86Decoded& d) {
  return d.opcode == 0x0fu && (d.opcode2 & 0xf0u) == 0x90u;
}

// Explicit EFLAGS model of the general emitter. Each flag-producing instruction whose
// result is live writes the architectural flags it defines (Intel SDM Vol. 1 3.4.3 /
// Vol. 2 instruction pages) into uint8 locals; condition codes read them directly.
// AF is not materialized: no instruction supported by this emitter can observe it
// (LAHF/PUSHF/AAA-family are not decoded), so it is never live.
constexpr uint8_t kFlCF = 1u;
constexpr uint8_t kFlZF = 2u;
constexpr uint8_t kFlSF = 4u;
constexpr uint8_t kFlOF = 8u;
constexpr uint8_t kFlPF = 16u;
constexpr uint8_t kFlAll = 31u;

static uint8_t cc_flag_use(uint8_t cc) {
  switch ((cc & 0x0fu) >> 1u) {
    case 0u: return kFlOF;                    // o / no
    case 1u: return kFlCF;                    // b / ae
    case 2u: return kFlZF;                    // e / ne
    case 3u: return kFlCF | kFlZF;            // be / a
    case 4u: return kFlSF;                    // s / ns
    case 5u: return kFlPF;                    // p / np
    case 6u: return kFlSF | kFlOF;            // l / ge
    default: return kFlZF | kFlSF | kFlOF;    // le / g
  }
}

static void emit_cc_expr(GenTextBuf& tb, uint8_t cc) {
  switch (cc & 0x0fu) {
    case 0x0u: tb.put_str("__hex_of != 0"); break;                                   // o
    case 0x1u: tb.put_str("__hex_of == 0"); break;                                   // no
    case 0x2u: tb.put_str("__hex_cf != 0"); break;                                   // b
    case 0x3u: tb.put_str("__hex_cf == 0"); break;                                   // ae
    case 0x4u: tb.put_str("__hex_zf != 0"); break;                                   // e
    case 0x5u: tb.put_str("__hex_zf == 0"); break;                                   // ne
    case 0x6u: tb.put_str("(__hex_cf | __hex_zf) != 0"); break;                      // be
    case 0x7u: tb.put_str("(__hex_cf | __hex_zf) == 0"); break;                      // a
    case 0x8u: tb.put_str("__hex_sf != 0"); break;                                   // s
    case 0x9u: tb.put_str("__hex_sf == 0"); break;                                   // ns
    case 0xau: tb.put_str("__hex_pf != 0"); break;                                   // p
    case 0xbu: tb.put_str("__hex_pf == 0"); break;                                   // np
    case 0xcu: tb.put_str("__hex_sf != __hex_of"); break;                            // l
    case 0xdu: tb.put_str("__hex_sf == __hex_of"); break;                            // ge
    case 0xeu: tb.put_str("__hex_zf != 0 || __hex_sf != __hex_of"); break;           // le
    default: tb.put_str("__hex_zf == 0 && __hex_sf == __hex_of"); break;             // g
  }
}

static void emit_mem_addr_expr_noseg(GenTextBuf& tb, const HexX86Decoded& d,
                                     const uint64_t* globals, uint32_t global_count);

static void emit_mem_addr_expr(GenTextBuf& tb, const HexX86Decoded& d,
                               const uint64_t* globals, uint32_t global_count) {
  if ((d.flags & (kGenFlagSegFs | kGenFlagSegGs)) != 0u) {
    // Segment base is not a constant: keep it explicit instead of dropping the override.
    tb.put_str((d.flags & kGenFlagSegFs) != 0u ? "(__hex_fs_base() + (" : "(__hex_gs_base() + (");
    emit_mem_addr_expr_noseg(tb, d, globals, global_count);
    tb.put_str("))");
    return;
  }
  emit_mem_addr_expr_noseg(tb, d, globals, global_count);
}

static void put_c_escaped_string(GenTextBuf& tb, const char* s, uint32_t len) {
  tb.put_char('"');
  for (uint32_t i = 0u; i < len; ++i) {
    const unsigned char c = static_cast<unsigned char>(s[i]);
    if (c == '\\') tb.put_str("\\\\");
    else if (c == '"') tb.put_str("\\\"");
    else if (c == '\n') tb.put_str("\\n");
    else if (c == '\r') tb.put_str("\\r");
    else if (c == '\t') tb.put_str("\\t");
    else if (c >= 0x20u && c <= 0x7eu) tb.put_char(static_cast<char>(c));
    else {
      tb.put_char('\\');
      tb.put_char(static_cast<char>('0' + ((c >> 6u) & 7u)));
      tb.put_char(static_cast<char>('0' + ((c >> 3u) & 7u)));
      tb.put_char(static_cast<char>('0' + (c & 7u)));
    }
  }
  tb.put_char('"');
}

static bool read_ctx_rodata_u64(uint64_t va, uint64_t& out_val);

static bool ctx_string_is_likely_table(uint64_t va, const X86CtxString* cs) {
  if (cs == nullptr || cs->len > 2u) return false;
  uint64_t qv = 0ULL;
  return read_ctx_rodata_u64(va, qv) && (qv >> 24u) != 0ULL && (qv >> 48u) == 0ULL;
}

static void emit_mem_addr_expr_noseg(GenTextBuf& tb, const HexX86Decoded& d,
                                     const uint64_t* globals, uint32_t global_count) {
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
    if (g_x86_ctx.clean_mode) {
      if (!is_sse2_insn(d)) {
        if (const X86CtxString* cs = find_ctx_string(d.target)) {
          if (!ctx_string_is_likely_table(d.target, cs)) {
            tb.put_str("(uint64)(uintptr_t)");
            put_c_escaped_string(tb, cs->data, cs->len);
            return;
          }
        }
      }
      if (const X86CtxSymbol* sym = find_ctx_symbol(d.target)) {
        if ((sym->flags & HEX_X86_SYM_FLAG_DATA) != 0u) {
          tb.put_str("(uint64)(uintptr_t)&got_");
          tb.put_u64_hex(d.target, true);
        } else {
          tb.put_str("(uint64)(uintptr_t)&");
          tb.put_bytes(sym->name, sym->name_len);
        }
        return;
      }
    }
    if (contains_u64(globals, global_count, d.target)) {
      tb.put_str("(uint64)(uintptr_t)&global_");
      tb.put_u64_hex(d.target, true);
    } else {
      tb.put_str("(uint64)0x");
      tb.put_u64_hex(d.target, true);
      tb.put_str("ULL");
    }
    return;
  }
  bool has_term = false;
  if (d.rm != kRegNone && d.rm < 16u) {
    tb.put_gpr(d.rm);
    has_term = true;
  }
  if (d.index_reg != kRegNone && d.index_reg < 16u) {
    if (has_term) tb.put_str(" + ");
    if (d.scale > 1u) {
      tb.put_char('(');
      tb.put_gpr(d.index_reg);
      tb.put_str(" * ");
      tb.put_u64_dec(d.scale);
      tb.put_char(')');
    } else {
      tb.put_gpr(d.index_reg);
    }
    has_term = true;
  }
  if ((d.flags & HEX_X86_FLAG_HAS_DISP) != 0u && d.disp != 0) {
    if (!has_term) {
      tb.put_imm_u64(static_cast<uint64_t>(d.disp));
    } else if (d.disp > 0) {
      tb.put_str(" + ");
      tb.put_imm_u64(static_cast<uint64_t>(d.disp));
    } else {
      const uint64_t mag = static_cast<uint64_t>(-(d.disp + 1)) + 1ULL;
      tb.put_str(" - ");
      tb.put_imm_u64(mag);
    }
    has_term = true;
  }
  if (!has_term) {
    tb.put_str("0ULL");
  }
}

static void emit_mem_deref(GenTextBuf& tb, const HexX86Decoded& d, uint8_t op_size,
                           const uint64_t* globals, uint32_t global_count) {
  tb.put_str("*(");
  tb.put_str(width_to_uint_type(op_size));
  tb.put_str("*)(uintptr_t)(");
  emit_mem_addr_expr(tb, d, globals, global_count);
  tb.put_char(')');
}

static bool read_ctx_rodata_u32(uint64_t va, uint32_t& out_val) {
  for (uint32_t i = 0u; i < g_x86_ctx.rodata_count; ++i) {
    const X86CtxRodata& rd = g_x86_ctx.rodata[i];
    if (va < rd.addr) continue;
    const uint64_t rel = va - rd.addr;
    if (rel + 4u > static_cast<uint64_t>(rd.len)) continue;
    uint32_t v = 0u;
    for (uint32_t b = 0u; b < 4u; ++b) {
      v |= static_cast<uint32_t>(rd.data[rel + b]) << (b * 8u);
    }
    out_val = v;
    return true;
  }
  return false;
}

static bool read_ctx_rodata_u64(uint64_t va, uint64_t& out_val) {
  for (uint32_t i = 0u; i < g_x86_ctx.rodata_count; ++i) {
    const X86CtxRodata& rd = g_x86_ctx.rodata[i];
    if (va < rd.addr) continue;
    const uint64_t rel = va - rd.addr;
    if (rel + 8u > static_cast<uint64_t>(rd.len)) continue;
    uint64_t v = 0u;
    for (uint32_t b = 0u; b < 8u; ++b) {
      v |= static_cast<uint64_t>(rd.data[rel + b]) << (b * 8u);
    }
    out_val = v;
    return true;
  }
  return false;
}

static void emit_xmm_mem_u32(GenTextBuf& tb, const HexX86Decoded& d,
                             const uint64_t* globals, uint32_t global_count) {
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
    uint32_t val = 0u;
    if (read_ctx_rodata_u32(d.target, val)) {
      tb.put_str("0x");
      tb.put_u64_hex(static_cast<uint64_t>(val), true);
      tb.put_str("ULL");
      return;
    }
  }
  tb.put_str("(uint64)");
  emit_mem_deref(tb, d, 32u, globals, global_count);
}

static void emit_mem_deref_off8(GenTextBuf& tb, const HexX86Decoded& d,
                                const uint64_t* globals, uint32_t global_count) {
  tb.put_str("*(uint64*)(uintptr_t)((");
  emit_mem_addr_expr(tb, d, globals, global_count);
  tb.put_str(") + 8)");
}

static void emit_xmm_mem_u64(GenTextBuf& tb, const HexX86Decoded& d, bool high,
                             const uint64_t* globals, uint32_t global_count) {
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
    uint64_t val = 0u;
    if (read_ctx_rodata_u64(d.target + (high ? 8u : 0u), val)) {
      tb.put_str("0x");
      tb.put_u64_hex(val, true);
      tb.put_str("ULL");
      return;
    }
  }
  if (high) emit_mem_deref_off8(tb, d, globals, global_count);
  else emit_mem_deref(tb, d, 64u, globals, global_count);
}

static void emit_gpr_read(GenTextBuf& tb, uint8_t reg, uint8_t op_size, bool high8 = false) {
  if (op_size == 8u) {
    if (high8 && reg >= 4u && reg <= 7u) {
      tb.put_str("(uint8)(");
      tb.put_gpr(static_cast<uint8_t>(reg - 4u));
      tb.put_str(" >> 8)");
    } else {
      tb.put_str("(uint8)");
      tb.put_gpr(reg);
    }
  } else if (op_size == 16u) {
    tb.put_str("(uint16)");
    tb.put_gpr(reg);
  } else if (op_size == 32u) {
    tb.put_str("(uint32)");
    tb.put_gpr(reg);
  } else {
    tb.put_gpr(reg);
  }
}

static void emit_rm_read(GenTextBuf& tb, const HexX86Decoded& d, uint8_t op_size,
                         const uint64_t* globals, uint32_t global_count) {
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
  if (mod == 3u) {
    emit_gpr_read(tb, d.rm, op_size, is_high8_reg(d, d.rm, op_size));
  } else {
    emit_mem_deref(tb, d, op_size, globals, global_count);
  }
}

static void emit_gpr_write_prefix(GenTextBuf& tb, uint8_t reg, uint8_t op_size,
                                  bool rhs_is_u32 = false, bool high8 = false) {
  if (op_size == 8u && high8 && reg >= 4u && reg <= 7u) {
    const uint8_t phys = static_cast<uint8_t>(reg - 4u);
    tb.put_gpr(phys);
    tb.put_str(" = (");
    tb.put_gpr(phys);
    tb.put_str(" & ~0xFF00ULL) | ((uint64)(uint8)(");
    return;
  }
  tb.put_gpr(reg);
  if (op_size == 8u) {
    tb.put_str(" = (");
    tb.put_gpr(reg);
    tb.put_str(" & ~0xFFULL) | (uint64)(uint8)(");
  } else if (op_size == 16u) {
    tb.put_str(" = (");
    tb.put_gpr(reg);
    tb.put_str(" & ~0xFFFFULL) | (uint64)(uint16)(");
  } else if (op_size == 32u && !rhs_is_u32) {
    tb.put_str(" = (uint32)(");
  } else {
    tb.put_str(" = ");
  }
}

static void emit_gpr_write_suffix(GenTextBuf& tb, uint8_t op_size,
                                  bool rhs_is_u32 = false, bool high8 = false) {
  if (op_size == 8u && high8) {
    tb.put_str(") << 8);\n");
  } else if (op_size == 8u || op_size == 16u || (op_size == 32u && !rhs_is_u32)) {
    tb.put_str(");\n");
  } else {
    tb.put_str(";\n");
  }
}

static void emit_abi_call_args(GenTextBuf& tb, uint32_t abi_id, bool use_six_if_sysv, uint32_t gpr_used_mask) {
  if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
    tb.put_str("rcx, rdx, r8, r9");
  } else {
    if (use_six_if_sysv && ((gpr_used_mask & (1u << 9u)) != 0u)) {
      tb.put_str("rdi, rsi, rdx, rcx, r8, r9");
    } else if (use_six_if_sysv && ((gpr_used_mask & (1u << 8u)) != 0u)) {
      tb.put_str("rdi, rsi, rdx, rcx, r8");
    } else {
      tb.put_str("rdi, rsi, rdx, rcx");
    }
  }
}

static void emit_abi_exact_args(GenTextBuf& tb, uint32_t abi_id, uint32_t n_params,
                                uint16_t win64_stack_arg_w32_mask = 0u) {
  static const char* const kSysV[6] = {"rdi", "rsi", "rdx", "rcx", "r8", "r9"};
  static const char* const kWin64[4] = {"rcx", "rdx", "r8", "r9"};
  const bool is_win64 = (abi_id == HEX_X86_ABI_MICROSOFT_X64);
  const uint32_t max_reg_p = is_win64 ? 4u : 6u;
  const uint32_t max_total_p = is_win64 ? 16u : 6u;
  const uint32_t cnt = (n_params < max_total_p) ? n_params : max_total_p;
  for (uint32_t i = 0u; i < cnt; ++i) {
    if (i > 0u) tb.put_str(", ");
    if (i < max_reg_p) {
      tb.put_str(is_win64 ? kWin64[i] : kSysV[i]);
    } else {
      const uint32_t stack_idx = i - 4u;
      const uint32_t off = 32u + stack_idx * 8u;
      if ((win64_stack_arg_w32_mask & (1u << stack_idx)) != 0u) {
        tb.put_str("(uint64)*(uint32*)(uintptr_t)(rsp + ");
      } else {
        tb.put_str("*(uint64*)(uintptr_t)(rsp + ");
      }
      tb.put_u64_dec(off);
      tb.put_char(')');
    }
  }
}

static bool is_flag_reading_insn(const GeneralInsn& gi) {
  if (gi.is_raw || gi.is_xchg || gi.is_leave) return false;
  const HexX86Decoded& d = gi.d;
  return d.kind == HEX_X86_KIND_JCC || is_cmovcc_insn(d) || is_setcc_insn(d);
}

static bool is_test_opcode(uint8_t opcode) {
  return opcode == 0x84u || opcode == 0x85u || opcode == 0xa8u || opcode == 0xa9u ||
         opcode == 0xf6u || opcode == 0xf7u;
}

static bool is_adc_sbb_rcl_rcr(const GeneralInsn& gi) {
  if (gi.is_raw || gi.is_xchg || gi.is_leave) return false;
  const HexX86Decoded& d = gi.d;
  if (d.kind != HEX_X86_KIND_ALU) return false;
  if (d.opcode < 0x40u) {
    const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
    return grp == 2u || grp == 3u;  // adc / sbb
  }
  if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
    return grp == 2u || grp == 3u;  // adc / sbb
  }
  if (d.opcode == 0xc0u || d.opcode == 0xc1u || (d.opcode >= 0xd0u && d.opcode <= 0xd3u)) {
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
    return grp == 2u || grp == 3u;  // rcl / rcr
  }
  return false;
}

static bool reads_flags_conservatively(const GeneralInsn& gi) {
  if (gi.is_popcnt || gi.is_strop) return false;
  if (gi.is_flagop) return true;  // treat CF-only writers as observers (never fuse across them)
  return is_flag_reading_insn(gi) || is_adc_sbb_rcl_rcr(gi);
}

static bool kills_all_flags(const GeneralInsn& gi) {
  if (gi.is_popcnt) return true;  // POPCNT writes ZF and clears CF/OF/SF/PF (AF too)
  if (gi.is_raw || gi.is_xchg || gi.is_leave || gi.is_strop) return false;
  if (gi.is_x87) return gi.x87_kind == 8u || gi.x87_kind == 12u;
  const HexX86Decoded& d = gi.d;
  if (is_bt_insn(d)) return false;
  if (is_bit_scan_or_count(d)) return true;
  if (is_sse2_insn(d)) return (d.opcode2 == 0x2eu || d.opcode2 == 0x2fu);
  if (d.kind == HEX_X86_KIND_CMP) return true;
  if (d.kind == HEX_X86_KIND_ALU) {
    if (d.opcode < 0x40u) {
      const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
      return grp != 2u && grp != 3u;  // add, or, and, sub, xor
    }
    if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
      return grp != 2u && grp != 3u;
    }
    if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
      const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
      return grp == 3u;  // neg
    }
  }
  return false;
}

static bool can_fuse_cc_for_cmp(uint8_t cmp_opcode, uint8_t cc) {
  const uint8_t c = static_cast<uint8_t>(cc & 0x0fu);
  if (is_test_opcode(cmp_opcode)) {
    // TEST sets OF=0, CF=0: je(4), jne(5), js(8), jns(9), jl(c), jge(d), jle(e), jg(f)
    return c == 0x4u || c == 0x5u || c == 0x8u || c == 0x9u || (c >= 0xcu && c <= 0xfu);
  }
  // CMP: jb(2), jae(3), je(4), jne(5), jbe(6), ja(7), jl(c), jge(d), jle(e), jg(f)
  return (c >= 0x2u && c <= 0x7u) || (c >= 0xcu && c <= 0xfu);
}

static bool flags_possibly_read_from(const GeneralInsn* insns,
                                     const int32_t* target_idx,
                                     uint32_t insn_count,
                                     uint32_t start_idx) {
  uint32_t k = start_idx;
  for (uint32_t steps = 0u; steps < 16u; ++steps) {
    if (k >= insn_count) return false;
    const GeneralInsn& gi = insns[k];
    if (gi.is_raw) return true;
    if (gi.is_leave || gi.is_xchg) {
      ++k;
      continue;
    }
    const HexX86Decoded& d = gi.d;
    if (reads_flags_conservatively(gi)) return true;
    if (kills_all_flags(gi)) return false;
    if (d.kind == HEX_X86_KIND_RET || d.kind == HEX_X86_KIND_CALL) return false;
    if (d.kind == HEX_X86_KIND_JMP) {
      if (target_idx[k] < 0) return false;
      k = static_cast<uint32_t>(target_idx[k]);
      continue;
    }
    ++k;
  }
  return true;
}

static void emit_gpr_read_typed(GenTextBuf& tb, uint8_t reg, uint8_t op_size, bool is_signed,
                                bool high8 = false) {
  if (!is_signed) {
    emit_gpr_read(tb, reg, op_size, high8);
    return;
  }
  if (op_size == 8u && high8 && reg >= 4u && reg <= 7u) {
    tb.put_str("(int8)(");
    tb.put_gpr(static_cast<uint8_t>(reg - 4u));
    tb.put_str(" >> 8)");
    return;
  }
  tb.put_char('(');
  tb.put_str(width_to_int_type(op_size));
  tb.put_char(')');
  tb.put_gpr(reg);
}

static void emit_rm_read_typed(GenTextBuf& tb, const HexX86Decoded& d, uint8_t op_size,
                               bool is_signed, const uint64_t* globals, uint32_t global_count) {
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
  if (mod == 3u) {
    emit_gpr_read_typed(tb, d.rm, op_size, is_signed, is_high8_reg(d, d.rm, op_size));
  } else {
    if (is_signed) {
      tb.put_char('(');
      tb.put_str(width_to_int_type(op_size));
      tb.put_char(')');
    }
    emit_mem_deref(tb, d, op_size, globals, global_count);
  }
}

static void emit_imm_typed(GenTextBuf& tb, int64_t imm, uint8_t op_size, bool is_signed) {
  const uint64_t iv = mask_imm_by_size(imm, op_size);
  if (is_signed) {
    const bool need_cast = (op_size == 8u && iv >= 0x80ULL) ||
                           (op_size == 16u && iv >= 0x8000ULL) ||
                           (op_size == 32u && iv >= 0x80000000ULL) ||
                           (op_size == 64u && iv > 0x7FFFFFFFULL);
    if (need_cast) {
      tb.put_char('(');
      tb.put_str(width_to_int_type(op_size));
      tb.put_char(')');
    }
  }
  tb.put_imm_u64(iv);
}

static void cmp_read_info(const HexX86Decoded& d, uint32_t& read_gpr_mask, bool& reads_mem) {
  read_gpr_mask = 0u;
  reads_mem = false;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
  if (d.opcode == 0x3cu || d.opcode == 0x3du || d.opcode == 0xa8u || d.opcode == 0xa9u) {
    read_gpr_mask |= (1u << 0u);
    return;
  }
  if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
    if ((d.opcode >= 0x38u && d.opcode <= 0x3bu) || d.opcode == 0x84u || d.opcode == 0x85u) {
      const uint8_t pr = phys_gpr_index(d, d.reg, d.op_size);
      if (pr < 16u) read_gpr_mask |= (1u << pr);
    }
    if (mod == 3u) {
      const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
      if (pm < 16u) read_gpr_mask |= (1u << pm);
    } else {
      reads_mem = true;
      if ((d.flags & HEX_X86_FLAG_RIP_REL) == 0u) {
        if (d.rm != kRegNone && d.rm < 16u) read_gpr_mask |= (1u << d.rm);
        if (d.index_reg != kRegNone && d.index_reg < 16u) read_gpr_mask |= (1u << d.index_reg);
      }
    }
  }
}

static bool is_safe_cmp_gap_insn(const GeneralInsn& gi, uint32_t cmp_read_gprs, bool cmp_reads_mem) {
  if (gi.is_raw || gi.is_leave || gi.is_xchg) return false;
  const HexX86Decoded& d = gi.d;
  if (d.kind == HEX_X86_KIND_NOP) return true;
  const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);

  if (is_sse2_insn(d)) {
    // Allow SSE moves only (never clobbers flags; check GPR/mem writes).
    if (d.opcode2 == 0x10u || d.opcode2 == 0x28u || d.opcode2 == 0x6fu || d.opcode2 == 0x6eu) {
      return true;
    }
    if (d.opcode2 == 0x11u || d.opcode2 == 0x29u || d.opcode2 == 0x7fu) {
      return (mod == 3u) || !cmp_reads_mem;
    }
    if (d.opcode2 == 0x7eu) {
      if (gi.is_f3_movq != 0u) return true;
      if (mod == 3u) return d.rm < 16u && (cmp_read_gprs & (1u << d.rm)) == 0u;
      return !cmp_reads_mem;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_MOV) {
    if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
      const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
      return pm < 16u && (cmp_read_gprs & (1u << pm)) == 0u;
    }
    if (d.opcode == 0xc6u || d.opcode == 0xc7u || d.opcode == 0x88u || d.opcode == 0x89u) {
      if (mod == 3u) {
        const uint8_t pm = phys_gpr_index(d, d.rm, d.op_size);
        return pm < 16u && (cmp_read_gprs & (1u << pm)) == 0u;
      }
      return !cmp_reads_mem;
    }
    if (d.opcode == 0x8au || d.opcode == 0x8bu) {
      const uint8_t pr = phys_gpr_index(d, d.reg, d.op_size);
      return pr < 16u && (cmp_read_gprs & (1u << pr)) == 0u;
    }
    return false;
  }

  if (d.kind == HEX_X86_KIND_LEA) {
    return d.reg < 16u && (cmp_read_gprs & (1u << d.reg)) == 0u;
  }

  if (d.kind == HEX_X86_KIND_PUSH) {
    return (cmp_read_gprs & (1u << 4u)) == 0u && !cmp_reads_mem;
  }

  if (d.kind == HEX_X86_KIND_POP) {
    if ((cmp_read_gprs & (1u << 4u)) != 0u) return false;
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod != 3u) {
      return !cmp_reads_mem;
    }
    return d.rm < 16u && (cmp_read_gprs & (1u << d.rm)) == 0u;
  }

  return false;
}

static bool is_ident_start_ch(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
}

static bool is_ident_cont_ch(char c) {
  return is_ident_start_ch(c) || (c >= '0' && c <= '9');
}

static bool tok_eq(const char* s, uint32_t len, const char* lit) {
  uint32_t i = 0u;
  while (i < len && lit[i] != '\0') {
    if (s[i] != lit[i]) return false;
    ++i;
  }
  return i == len && lit[i] == '\0';
}

// Locals of the explicit flag model; the first three are uint64 operands/result.
constexpr uint32_t kNumFlagVars = 9u;
static const char* const kFlagVarNames[kNumFlagVars] = {
    "__hex_fa", "__hex_fb", "__hex_fr", "__hex_fc", "__hex_cf",
    "__hex_zf", "__hex_sf", "__hex_of", "__hex_pf",
};

static void scan_body_used_locals(const char* data, uint32_t start, uint32_t end,
                                  uint32_t& used_hex_cmp, bool& used_hex_stack,
                                  uint32_t& used_gpr_mask, uint32_t& used_xmm_mask) {
  used_hex_cmp = 0u;
  used_hex_stack = false;
  used_gpr_mask = 0u;
  used_xmm_mask = 0u;
  uint32_t i = start;
  while (i < end) {
    const char c = data[i];
    if (c == '/' && i + 1u < end && data[i + 1u] == '*') {
      i += 2u;
      while (i + 1u < end && !(data[i] == '*' && data[i + 1u] == '/')) ++i;
      if (i + 1u < end) i += 2u;
      continue;
    }
    if (!is_ident_start_ch(c)) {
      ++i;
      continue;
    }
    const uint32_t t0 = i;
    ++i;
    while (i < end && is_ident_cont_ch(data[i])) ++i;
    const uint32_t tlen = i - t0;
    const char* tok = data + t0;
    if (tok[0] == '_') {
      bool is_flag_tok = false;
      for (uint32_t fv = 0u; fv < kNumFlagVars; ++fv) {
        if (tok_eq(tok, tlen, kFlagVarNames[fv])) {
          used_hex_cmp |= (1u << fv);
          is_flag_tok = true;
          break;
        }
      }
      if (is_flag_tok) {
      } else if (tok_eq(tok, tlen, "__hex_stack")) {
        used_hex_stack = true;
      }
    } else if (tok[0] == 'l' && tok_eq(tok, tlen, "local_frame")) {
      used_hex_stack = true;
    } else if (tok[0] == 'r' && tlen >= 2u && tlen <= 3u) {
      for (uint32_t r = 0u; r < 16u; ++r) {
        if (tok_eq(tok, tlen, kGpr64Names[r])) {
          used_gpr_mask |= (1u << r);
          break;
        }
      }
    } else if (tok[0] == 'x' && tlen >= 4u && tlen <= 8u &&
               tok[1] == 'm' && tok[2] == 'm') {
      uint32_t dlen = tlen;
      if (tlen >= 7u && tok[tlen - 3u] == '_' && tok[tlen - 2u] == 'h' && tok[tlen - 1u] == 'i') {
        dlen = tlen - 3u;
      }
      if (dlen >= 4u && dlen <= 5u) {
        uint32_t idx = 0u;
        bool ok = true;
        if (dlen == 5u && tok[3] == '0') ok = false;
        for (uint32_t k = 3u; k < dlen && ok; ++k) {
          if (tok[k] < '0' || tok[k] > '9') {
            ok = false;
            break;
          }
          idx = idx * 10u + static_cast<uint32_t>(tok[k] - '0');
        }
        if (ok && idx < 16u) {
          used_xmm_mask |= (1u << idx);
        }
      }
    }
  }
}

static void emit_fused_cmp_expr(GenTextBuf& tb, const HexX86Decoded& cmp_d, uint8_t cc,
                                const uint64_t* globals, uint32_t global_count) {
  const uint8_t c = static_cast<uint8_t>(cc & 0x0fu);
  const uint8_t w = (cmp_d.op_size == 8u || cmp_d.op_size == 16u ||
                     cmp_d.op_size == 32u || cmp_d.op_size == 64u)
                        ? cmp_d.op_size
                        : 64u;
  if (is_test_opcode(cmp_d.opcode)) {
    const bool is_self_test =
        (cmp_d.opcode == 0x84u || cmp_d.opcode == 0x85u) &&
        (((cmp_d.modrm >> 6u) & 3u) == 3u) &&
        (cmp_d.rm == cmp_d.reg);
    auto emit_and = [&]() {
      tb.put_char('(');
      if (cmp_d.opcode == 0x84u || cmp_d.opcode == 0x85u) {
        emit_rm_read(tb, cmp_d, w, globals, global_count);
        tb.put_str(" & ");
        emit_gpr_read(tb, cmp_d.reg, w, is_high8_reg(cmp_d, cmp_d.reg, w));
      } else if (cmp_d.opcode == 0xa8u || cmp_d.opcode == 0xa9u) {
        emit_gpr_read(tb, 0u, w);
        tb.put_str(" & ");
        tb.put_imm_u64(mask_imm_by_size(cmp_d.imm, w));
      } else {
        emit_rm_read(tb, cmp_d, w, globals, global_count);
        tb.put_str(" & ");
        tb.put_imm_u64(mask_imm_by_size(cmp_d.imm, w));
      }
      tb.put_char(')');
    };
    const bool rm_h8 = is_high8_reg(cmp_d, cmp_d.rm, w);
    auto emit_signed_val = [&]() {
      if (is_self_test) {
        emit_gpr_read_typed(tb, cmp_d.rm, w, true, rm_h8);
      } else {
        tb.put_char('(');
        tb.put_str(width_to_int_type(w));
        tb.put_char(')');
        emit_and();
      }
    };
    if (c == 0x4u) {
      if (is_self_test) emit_gpr_read(tb, cmp_d.rm, w, rm_h8);
      else emit_and();
      tb.put_str(" == 0");
    } else if (c == 0x5u) {
      if (is_self_test) emit_gpr_read(tb, cmp_d.rm, w, rm_h8);
      else emit_and();
      tb.put_str(" != 0");
    } else if (c == 0x8u || c == 0xcu) {
      emit_signed_val();
      tb.put_str(" < 0");
    } else if (c == 0x9u || c == 0xdu) {
      emit_signed_val();
      tb.put_str(" >= 0");
    } else if (c == 0xeu) {
      emit_signed_val();
      tb.put_str(" <= 0");
    } else {
      emit_signed_val();
      tb.put_str(" > 0");
    }
    return;
  }

  const bool is_signed = (c >= 0xcu && c <= 0xfu);
  const char* op = " == ";
  switch (c) {
    case 0x2u:
    case 0xcu: op = " < "; break;
    case 0x3u:
    case 0xdu: op = " >= "; break;
    case 0x4u: op = " == "; break;
    case 0x5u: op = " != "; break;
    case 0x6u:
    case 0xeu: op = " <= "; break;
    case 0x7u:
    case 0xfu: op = " > "; break;
    default: op = " == "; break;
  }

  if (cmp_d.opcode == 0x3cu || cmp_d.opcode == 0x3du) {
    emit_gpr_read_typed(tb, 0u, w, is_signed);
    tb.put_str(op);
    emit_imm_typed(tb, cmp_d.imm, w, is_signed);
  } else if (cmp_d.opcode == 0x80u || cmp_d.opcode == 0x81u || cmp_d.opcode == 0x83u) {
    emit_rm_read_typed(tb, cmp_d, w, is_signed, globals, global_count);
    tb.put_str(op);
    emit_imm_typed(tb, cmp_d.imm, w, is_signed);
  } else if (cmp_d.opcode == 0x38u || cmp_d.opcode == 0x39u) {
    emit_rm_read_typed(tb, cmp_d, w, is_signed, globals, global_count);
    tb.put_str(op);
    emit_gpr_read_typed(tb, cmp_d.reg, w, is_signed, is_high8_reg(cmp_d, cmp_d.reg, w));
  } else {
    emit_gpr_read_typed(tb, cmp_d.reg, w, is_signed, is_high8_reg(cmp_d, cmp_d.reg, w));
    tb.put_str(op);
    emit_rm_read_typed(tb, cmp_d, w, is_signed, globals, global_count);
  }
}

// ---------------------------------------------------------------------------
// Flag effects (per instruction) used by the general emitter's flag dataflow.
// use:   flags read before the instruction executes.
// def:   flags written with a defined value.
// undef: flags left architecturally undefined.
// cond:  the writes happen only when a run-time shift/rotate count is non-zero, so the
//        instruction does not kill earlier definitions.
// ---------------------------------------------------------------------------
struct FlagFx {
  uint8_t use;
  uint8_t def;
  uint8_t undef;
  bool cond;
};

static bool is_shift_group2(const HexX86Decoded& d) {
  return d.kind == HEX_X86_KIND_ALU &&
         (d.opcode == 0xc0u || d.opcode == 0xc1u || (d.opcode >= 0xd0u && d.opcode <= 0xd3u));
}

static uint8_t shift_count_mask(uint8_t w) {
  return (w == 64u) ? 63u : 31u;
}

// Binary ALU group (add/or/adc/sbb/and/sub/xor/cmp) for 00..3D and 80/81/83, else 0xff.
static uint8_t alu_binary_group(const HexX86Decoded& d) {
  if (d.opcode < 0x40u && (d.opcode & 7u) <= 5u) return static_cast<uint8_t>((d.opcode >> 3u) & 7u);
  if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
    return static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  }
  return 0xffu;
}

static FlagFx flag_effects(const GeneralInsn& gi, bool fused_reader) {
  FlagFx fx{0u, 0u, 0u, false};
  if (gi.is_flagop) {
    fx.def = kFlCF;
    if (gi.d.opcode == 0xf5u) fx.use = kFlCF;  // cmc
    return fx;
  }
  if (gi.is_popcnt) {
    fx.def = kFlAll;  // ZF = (src == 0); CF = OF = SF = PF = 0 (SDM: POPCNT)
    return fx;
  }
  if (gi.is_strop) return fx;  // MOVS / STOS leave EFLAGS unchanged
  if (gi.is_raw || gi.is_xchg || gi.is_leave) return fx;
  if (gi.is_x87) {
    if (gi.x87_kind == 8u || gi.x87_kind == 12u) fx.def = kFlAll;
    return fx;
  }
  const HexX86Decoded& d = gi.d;
  if (is_bit_scan_or_count(d)) {
    fx.def = is_zero_count(d) ? (kFlZF | kFlCF) : kFlZF;
    fx.undef = static_cast<uint8_t>(kFlAll & ~fx.def);
    return fx;
  }
  if (is_shld_shrd_insn(d)) {
    // REG-X86-DOUBLE-CF: shld32_carry in the ISA oracle shifts bit 31
    // out of 0x80000000. SETC must see 1, not the preceding XOR's 0.
    const bool by_cl = (d.opcode2 & 1u) != 0u;
    const uint32_t n = static_cast<uint32_t>(d.imm) & shift_count_mask(d.op_size);
    if (!by_cl && n == 0u) return fx;
    fx.cond = by_cl;  // CL may be zero, preserving the incoming flags.
    fx.def = kFlCF | kFlZF | kFlSF | kFlPF;
    if (!by_cl && n == 1u) fx.def |= kFlOF;
    else fx.undef = kFlOF;
    return fx;
  }
  if (is_bt_insn(d)) {
    fx.def = kFlCF;
    fx.undef = kFlOF | kFlSF | kFlPF;
    return fx;
  }
  if (is_sse2_insn(d)) {
    if (d.opcode2 == 0x2eu || d.opcode2 == 0x2fu) fx.def = kFlAll;
    return fx;
  }
  if (d.kind == HEX_X86_KIND_JCC) {
    const uint8_t cc = (d.opcode == 0x0fu) ? static_cast<uint8_t>(d.opcode2 & 0x0fu)
                                           : static_cast<uint8_t>(d.opcode & 0x0fu);
    if (!fused_reader) fx.use = cc_flag_use(cc);
    return fx;
  }
  if (is_cmovcc_insn(d) || is_setcc_insn(d)) {
    if (!fused_reader) fx.use = cc_flag_use(static_cast<uint8_t>(d.opcode2 & 0x0fu));
    return fx;
  }
  if (d.kind == HEX_X86_KIND_CALL) {
    fx.undef = kFlAll;  // the callee does not preserve EFLAGS
    return fx;
  }
  if (d.kind == HEX_X86_KIND_CMP) {
    fx.def = kFlAll;
    return fx;
  }
  if (d.kind == HEX_X86_KIND_MUL) {
    fx.def = kFlCF | kFlOF;
    fx.undef = kFlZF | kFlSF | kFlPF;
    return fx;
  }
  if (d.kind != HEX_X86_KIND_ALU) return fx;
  const uint8_t grp_bin = alu_binary_group(d);
  if (grp_bin != 0xffu) {
    fx.def = kFlAll;
    if (grp_bin == 2u || grp_bin == 3u) fx.use = kFlCF;  // adc / sbb
    return fx;
  }
  const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  if (d.opcode == 0xffu || d.opcode == 0xfeu) {
    if (grp == 0u || grp == 1u) fx.def = kFlZF | kFlSF | kFlOF | kFlPF;  // inc/dec keep CF
    return fx;
  }
  if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
    if (grp == 3u) fx.def = kFlAll;                 // neg
    else if (grp == 6u || grp == 7u) fx.undef = kFlAll;  // div / idiv
    return fx;                                       // not: none
  }
  if (is_shift_group2(d)) {
    const uint8_t w = d.op_size;
    const bool by_cl = (d.opcode == 0xd2u || d.opcode == 0xd3u);
    const bool is_rot = (grp <= 3u);
    const bool is_rc = (grp == 2u || grp == 3u);
    const uint8_t defs = is_rot ? kFlCF : static_cast<uint8_t>(kFlCF | kFlZF | kFlSF | kFlPF);
    if (by_cl) {
      fx.cond = true;
      fx.def = defs;
      fx.undef = kFlOF;  // OF is defined only for a count of 1
      if (is_rc) fx.use = kFlCF;
      return fx;
    }
    const uint32_t c = static_cast<uint32_t>(d.imm) & shift_count_mask(w);
    if (c == 0u) return fx;  // count 0: flags unchanged
    if (is_rc) fx.use = kFlCF;
    fx.def = defs;
    if (c == 1u) {
      fx.def |= kFlOF;
    } else {
      fx.undef |= kFlOF;
    }
    if (!is_rot && (grp == 4u || grp == 5u) && c >= w) {
      // SHL/SHR: CF is undefined when the count is >= the operand size (8/16-bit forms).
      fx.def = static_cast<uint8_t>(fx.def & ~kFlCF);
      fx.undef |= kFlCF;
    }
    return fx;
  }
  return fx;
}

static const char* width_mask_cast(uint8_t w) {
  switch (w) {
    case 8u: return "(uint8)";
    case 16u: return "(uint16)";
    case 32u: return "(uint32)";
    default: return "";
  }
}

// ZF/SF/PF from __hex_fr (already reduced to the operand width).
static void emit_flags_zsp(GenTextBuf& tb, uint8_t mask, uint8_t w) {
  if ((mask & kFlZF) != 0u) tb.put_str(" __hex_zf = (uint8)(__hex_fr == 0);");
  if ((mask & kFlSF) != 0u) {
    tb.put_str(" __hex_sf = (uint8)((__hex_fr >> ");
    tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
    tb.put_str(") & 1U);");
  }
  if ((mask & kFlPF) != 0u) {
    // PF = 1 when the low byte has an even number of set bits.
    tb.put_str(" __hex_pf = (uint8)((0x9669U >> ((__hex_fr ^ (__hex_fr >> 4)) & 0xFU)) & 1U);");
  }
}

static void emit_msb(GenTextBuf& tb, const char* var, uint8_t w) {
  tb.put_str("((");
  tb.put_str(var);
  tb.put_str(" >> ");
  tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
  tb.put_str(") & 1U)");
}

enum GenOpndKind : uint8_t { kOpndReg = 0u, kOpndMem = 1u, kOpndImm = 2u, kOpndZero = 3u };

struct GenOpnd {
  uint8_t kind;
  uint8_t reg;
  bool h8;
  uint64_t imm;
};

static GenOpnd opnd_rm(const HexX86Decoded& d, uint8_t w) {
  if (((d.modrm >> 6u) & 3u) == 3u) return GenOpnd{kOpndReg, d.rm, is_high8_reg(d, d.rm, w), 0u};
  return GenOpnd{kOpndMem, kRegNone, false, 0u};
}

static GenOpnd opnd_reg(const HexX86Decoded& d, uint8_t reg, uint8_t w) {
  return GenOpnd{kOpndReg, reg, is_high8_reg(d, reg, w), 0u};
}

static GenOpnd opnd_imm(uint64_t v) {
  return GenOpnd{kOpndImm, kRegNone, false, v};
}

static void emit_opnd_read(GenTextBuf& tb, const HexX86Decoded& d, const GenOpnd& o, uint8_t w,
                           const uint64_t* globals, uint32_t global_count) {
  if (o.kind == kOpndReg) {
    emit_gpr_read(tb, o.reg, w, o.h8);
  } else if (o.kind == kOpndMem) {
    emit_mem_deref(tb, d, w, globals, global_count);
  } else if (o.kind == kOpndImm) {
    tb.put_imm_u64(o.imm);
  } else {
    tb.put_char('0');
  }
}

static void emit_opnd_write(GenTextBuf& tb, uint32_t indent, const HexX86Decoded& d,
                            const GenOpnd& o, uint8_t w, const char* value,
                            const uint64_t* globals, uint32_t global_count) {
  tb.put_indent(indent);
  if (o.kind == kOpndReg) {
    emit_gpr_write_prefix(tb, o.reg, w, false, o.h8);
    tb.put_str(value);
    emit_gpr_write_suffix(tb, w, false, o.h8);
  } else {
    emit_mem_deref(tb, d, w, globals, global_count);
    tb.put_str(" = (");
    tb.put_str(width_to_uint_type(w));
    tb.put_str(")(");
    tb.put_str(value);
    tb.put_str(");\n");
  }
}

static bool alu_needs_carry_in(const HexX86Decoded& d) {
  const uint8_t g = alu_binary_group(d);
  if (g == 2u || g == 3u) return true;
  if (is_shift_group2(d)) {
    const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
    return grp == 2u || grp == 3u;
  }
  return false;
}

// add/or/adc/sbb/and/sub/xor/cmp/test/inc/dec/neg with explicit result and flags.
// Returns false when the form is not one of those.
static bool emit_alu_flagged(GenTextBuf& tb, uint32_t indent, const HexX86Decoded& d, uint8_t w,
                             uint8_t emit_mask, const uint64_t* globals, uint32_t global_count) {
  enum { kAdd, kSub, kAnd, kOr, kXor } op = kAdd;
  bool carry = false;
  bool writes = true;
  bool keep_cf = false;
  GenOpnd a{kOpndZero, kRegNone, false, 0u};
  GenOpnd b{kOpndZero, kRegNone, false, 0u};
  GenOpnd dst{kOpndZero, kRegNone, false, 0u};
  const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  const uint8_t gb = alu_binary_group(d);
  if (gb != 0xffu) {
    if (d.opcode < 0x40u) {
      const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
      if (sub == 0u || sub == 1u) {
        dst = opnd_rm(d, w);
        b = opnd_reg(d, d.reg, w);
      } else if (sub == 2u || sub == 3u) {
        dst = opnd_reg(d, d.reg, w);
        b = opnd_rm(d, w);
      } else {
        dst = GenOpnd{kOpndReg, 0u, false, 0u};
        b = opnd_imm(mask_imm_by_size(d.imm, w));
      }
    } else {
      dst = opnd_rm(d, w);
      b = opnd_imm(mask_imm_by_size(d.imm, w));
    }
    a = dst;
    switch (gb) {
      case 0u: op = kAdd; break;
      case 1u: op = kOr; break;
      case 2u: op = kAdd; carry = true; break;
      case 3u: op = kSub; carry = true; break;
      case 4u: op = kAnd; break;
      case 5u: op = kSub; break;
      case 6u: op = kXor; break;
      default: op = kSub; writes = false; break;  // cmp
    }
  } else if (d.kind == HEX_X86_KIND_CMP &&
             (d.opcode == 0x84u || d.opcode == 0x85u || d.opcode == 0xa8u || d.opcode == 0xa9u ||
              d.opcode == 0xf6u || d.opcode == 0xf7u)) {
    op = kAnd;
    writes = false;
    if (d.opcode == 0x84u || d.opcode == 0x85u) {
      a = opnd_rm(d, w);
      b = opnd_reg(d, d.reg, w);
    } else if (d.opcode == 0xa8u || d.opcode == 0xa9u) {
      a = GenOpnd{kOpndReg, 0u, false, 0u};
      b = opnd_imm(mask_imm_by_size(d.imm, w));
    } else {
      a = opnd_rm(d, w);
      b = opnd_imm(mask_imm_by_size(d.imm, w));
    }
  } else if ((d.opcode == 0xffu || d.opcode == 0xfeu) && (grp == 0u || grp == 1u)) {
    op = (grp == 0u) ? kAdd : kSub;
    keep_cf = true;
    dst = opnd_rm(d, w);
    a = dst;
    b = opnd_imm(1u);
  } else if ((d.opcode == 0xf6u || d.opcode == 0xf7u) && grp == 3u) {
    op = kSub;  // neg: 0 - x
    dst = opnd_rm(d, w);
    a = GenOpnd{kOpndZero, kRegNone, false, 0u};
    b = dst;
  } else {
    return false;
  }

  tb.put_indent(indent);
  tb.put_str("__hex_fa = (uint64)(");
  emit_opnd_read(tb, d, a, w, globals, global_count);
  tb.put_str("); __hex_fb = (uint64)(");
  emit_opnd_read(tb, d, b, w, globals, global_count);
  tb.put_str(");");
  if (carry) tb.put_str(" __hex_fc = __hex_cf;");
  tb.put_char('\n');

  tb.put_indent(indent);
  tb.put_str("__hex_fr = (uint64)");
  tb.put_str(width_mask_cast(w));
  tb.put_str("(__hex_fa ");
  switch (op) {
    case kAdd: tb.put_char('+'); break;
    case kSub: tb.put_char('-'); break;
    case kAnd: tb.put_char('&'); break;
    case kOr: tb.put_char('|'); break;
    default: tb.put_char('^'); break;
  }
  tb.put_str(" __hex_fb");
  if (carry) tb.put_str((op == kAdd) ? " + (uint64)__hex_fc" : " - (uint64)__hex_fc");
  tb.put_str(");\n");

  if (writes) emit_opnd_write(tb, indent, d, dst, w, "__hex_fr", globals, global_count);

  uint8_t m = emit_mask;
  if (keep_cf) m = static_cast<uint8_t>(m & ~kFlCF);
  if (m != 0u) {
    tb.put_indent(indent);
    if ((m & kFlCF) != 0u) {
      if (op == kAdd) {
        tb.put_str(carry ? "__hex_cf = (uint8)(__hex_fr < __hex_fa || (__hex_fc != 0 && __hex_fr == __hex_fa));"
                         : "__hex_cf = (uint8)(__hex_fr < __hex_fa);");
      } else if (op == kSub) {
        tb.put_str(carry ? "__hex_cf = (uint8)(__hex_fa < __hex_fb || (__hex_fc != 0 && __hex_fa == __hex_fb));"
                         : "__hex_cf = (uint8)(__hex_fa < __hex_fb);");
      } else {
        tb.put_str("__hex_cf = 0;");
      }
    }
    if ((m & kFlOF) != 0u) {
      if (op == kAdd) {
        tb.put_str(" __hex_of = (uint8)((((__hex_fa ^ __hex_fr) & (__hex_fb ^ __hex_fr)) >> ");
        tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
        tb.put_str(") & 1U);");
      } else if (op == kSub) {
        tb.put_str(" __hex_of = (uint8)((((__hex_fa ^ __hex_fb) & (__hex_fa ^ __hex_fr)) >> ");
        tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
        tb.put_str(") & 1U);");
      } else {
        tb.put_str(" __hex_of = 0;");
      }
    }
    emit_flags_zsp(tb, m, w);
    tb.put_char('\n');
  }
  return true;
}

// Group-2 shifts/rotates with explicit result and flags (also used for RCL/RCR, which
// always read CF). Count 0 leaves the flags unchanged; the destination is still written
// (a 32-bit destination is zero-extended even for a count of 0).
static void emit_shift_flagged(GenTextBuf& tb, uint32_t indent, const HexX86Decoded& d, uint8_t w,
                               uint8_t emit_mask, const uint64_t* globals, uint32_t global_count) {
  const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
  const bool by_cl = (d.opcode == 0xd2u || d.opcode == 0xd3u);
  const uint8_t cmask = shift_count_mask(w);
  const GenOpnd dst = opnd_rm(d, w);
  const uint32_t imm_cnt = static_cast<uint32_t>(d.imm) & cmask;
  const bool is_rc = (grp == 2u || grp == 3u);

  tb.put_indent(indent);
  tb.put_str("__hex_fa = (uint64)(");
  emit_opnd_read(tb, d, dst, w, globals, global_count);
  tb.put_str("); __hex_fb = ");
  if (by_cl) {
    tb.put_str("(uint64)(rcx & ");
    tb.put_u64_dec(cmask);
    tb.put_str(");");
  } else {
    tb.put_u64_dec(imm_cnt);
    tb.put_str(";");
  }
  if (is_rc) tb.put_str(" __hex_fc = __hex_cf;");
  tb.put_char('\n');

  const char* wc = width_mask_cast(w);
  tb.put_indent(indent);
  if (grp == 4u) {
    tb.put_str("__hex_fr = (uint64)");
    tb.put_str(wc);
    tb.put_str("(__hex_fa << __hex_fb);\n");
  } else if (grp == 5u) {
    tb.put_str("__hex_fr = __hex_fa >> __hex_fb;\n");
  } else if (grp == 7u) {
    tb.put_str("__hex_fr = (uint64)");
    tb.put_str(wc);
    tb.put_str("((int64)(");
    tb.put_str(width_to_int_type(w));
    tb.put_str(")__hex_fa >> __hex_fb);\n");
  } else if (grp == 0u || grp == 1u) {
    // rol / ror: rotate by (count mod width)
    tb.put_str("__hex_fr = (uint64)");
    tb.put_str(wc);
    tb.put_str(grp == 0u ? "((__hex_fa << (__hex_fb % " : "((__hex_fa >> (__hex_fb % ");
    tb.put_u64_dec(w);
    tb.put_str(grp == 0u ? ")) | (__hex_fa >> ((" : ")) | (__hex_fa << ((");
    tb.put_u64_dec(w);
    tb.put_str(" - __hex_fb % ");
    tb.put_u64_dec(w);
    tb.put_str(") % ");
    tb.put_u64_dec(w);
    tb.put_str(")));\n");
  } else {
    // rcl / rcr: (width + 1)-bit rotate through CF
    if (grp == 3u && (emit_mask & kFlOF) != 0u) {
      // RCR: OF = MSB(dest) XOR CF, both taken before the rotation (count == 1 only).
      tb.put_str("if (__hex_fb == 1) __hex_of = (uint8)(");
      emit_msb(tb, "__hex_fa", w);
      tb.put_str(" ^ __hex_fc);\n");
      tb.put_indent(indent);
    }
    tb.put_str("{ uint64 __n = __hex_fb % ");
    tb.put_u64_dec(static_cast<uint64_t>(w) + 1u);
    tb.put_str("; __hex_fr = __hex_fa; while (__n-- != 0) { uint8 __t = (uint8)");
    if (grp == 2u) {
      emit_msb(tb, "__hex_fr", w);
      tb.put_str("; __hex_fr = (uint64)");
      tb.put_str(wc);
      tb.put_str("((__hex_fr << 1) | (uint64)__hex_fc); __hex_fc = __t; } }\n");
    } else {
      tb.put_str("(__hex_fr & 1U); __hex_fr = (__hex_fr >> 1) | ((uint64)__hex_fc << ");
      tb.put_u64_dec(static_cast<uint64_t>(w - 1u));
      tb.put_str("); __hex_fc = __t; } }\n");
    }
  }

  emit_opnd_write(tb, indent, d, dst, w, "__hex_fr", globals, global_count);

  uint8_t m = emit_mask;
  if (m == 0u) return;
  if (!by_cl && imm_cnt == 0u) return;  // flags unchanged
  tb.put_indent(indent);
  if (by_cl) tb.put_str("if (__hex_fb != 0) {");
  if ((m & kFlCF) != 0u) {
    if (grp == 4u) {
      tb.put_str(" __hex_cf = (uint8)(__hex_fb <= ");
      tb.put_u64_dec(w);
      tb.put_str(" ? ((__hex_fa >> (");
      tb.put_u64_dec(w);
      tb.put_str(" - __hex_fb)) & 1U) : 0U);");
    } else if (grp == 5u) {
      tb.put_str(" __hex_cf = (uint8)((__hex_fa >> (__hex_fb - 1)) & 1U);");
    } else if (grp == 7u) {
      tb.put_str(" __hex_cf = (uint8)(((int64)(");
      tb.put_str(width_to_int_type(w));
      tb.put_str(")__hex_fa >> (__hex_fb - 1)) & 1U);");
    } else if (grp == 0u) {
      tb.put_str(" __hex_cf = (uint8)(__hex_fr & 1U);");
    } else if (grp == 1u) {
      tb.put_str(" __hex_cf = (uint8)");
      emit_msb(tb, "__hex_fr", w);
      tb.put_char(';');
    } else {
      tb.put_str(" __hex_cf = __hex_fc;");
    }
  }
  if ((m & kFlOF) != 0u && grp != 3u) {
    // OF is defined only for a count of 1.
    if (by_cl) tb.put_str(" if (__hex_fb == 1)");
    if (by_cl || imm_cnt == 1u) {
      if (grp == 4u || grp == 0u || grp == 2u) {
        // shl / rol / rcl: MSB(result) XOR CF(result)
        tb.put_str(" __hex_of = (uint8)(");
        emit_msb(tb, "__hex_fr", w);
        tb.put_str(" ^ ");
        if (grp == 4u) {
          tb.put_str("(__hex_fb <= ");
          tb.put_u64_dec(w);
          tb.put_str(" ? ((__hex_fa >> (");
          tb.put_u64_dec(w);
          tb.put_str(" - __hex_fb)) & 1U) : 0U)");
        } else if (grp == 0u) {
          tb.put_str("(__hex_fr & 1U)");
        } else {
          tb.put_str("__hex_fc");
        }
        tb.put_str(");");
      } else if (grp == 5u) {
        tb.put_str(" __hex_of = (uint8)");
        emit_msb(tb, "__hex_fa", w);
        tb.put_char(';');
      } else if (grp == 7u) {
        tb.put_str(" __hex_of = 0;");
      } else {
        // ror: MSB(result) XOR next-most-significant bit
        tb.put_str(" __hex_of = (uint8)(");
        emit_msb(tb, "__hex_fr", w);
        tb.put_str(" ^ ((__hex_fr >> ");
        tb.put_u64_dec(static_cast<uint64_t>(w - 2u));
        tb.put_str(") & 1U));");
      }
    }
  }
  if (grp >= 4u) emit_flags_zsp(tb, m, w);
  if (by_cl) tb.put_str(" }");
  tb.put_char('\n');
}

static void mark_reg_read(uint8_t reg, uint32_t abi_id, uint32_t& gpr_used,
                          uint32_t gpr_written, uint32_t& param_used) {
  if (reg >= 16u) return;
  gpr_used |= (1u << reg);
  if ((gpr_written & (1u << reg)) == 0u) {
    const int32_t p = abi_param_index(abi_id, reg);
    if (p >= 0 && p < 6) {
      param_used |= (1u << static_cast<uint32_t>(p));
    }
  }
}

static void mark_reg_write(uint8_t reg, uint32_t& gpr_used, uint32_t& gpr_written) {
  if (reg >= 16u) return;
  gpr_used |= (1u << reg);
  gpr_written |= (1u << reg);
}

// 8/16-bit writes merge with the old register value, so the old value is a read (may be a param).
static void mark_reg_write_w(uint8_t reg, uint8_t width, uint32_t abi_id, uint32_t& gpr_used,
                             uint32_t& gpr_written, uint32_t& param_used) {
  if (width == 8u || width == 16u) mark_reg_read(reg, abi_id, gpr_used, gpr_written, param_used);
  mark_reg_write(reg, gpr_used, gpr_written);
}

static void mark_mem_regs_read(const HexX86Decoded& d, uint32_t abi_id,
                               uint32_t& gpr_used, uint32_t gpr_written,
                               uint32_t& param_used, bool& uses_stack) {
  if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) return;
  if (d.rm != kRegNone && d.rm < 16u) {
    mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
    if (d.rm == 4u || d.rm == 5u) uses_stack = true;
  }
  if (d.index_reg != kRegNone && d.index_reg < 16u) {
    mark_reg_read(d.index_reg, abi_id, gpr_used, gpr_written, param_used);
  }
}

static const char* alu_binop_str(uint8_t grp) {
  switch (grp) {
    case 0u: return "+";
    case 1u: return "|";
    case 2u: return "+";  // adc (approximate without CF)
    case 3u: return "-";  // sbb (approximate without CF)
    case 4u: return "&";
    case 5u: return "-";
    case 6u: return "^";
    default: return "+";
  }
}

HexStatus try_emit_x86_64_general(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* local_name,
    uint32_t local_name_len,
    uint32_t abi_id,
    uint32_t emit_flags = 0u) {
  const bool clean_mode = ((emit_flags & HEX_X86_EMIT_FLAG_CLEAN_C) != 0u) || g_x86_ctx.active;
  g_x86_ctx.clean_mode = clean_mode;
  hex::Arena& work_arena = x86_work_arena();
#if !defined(HEX_UNIFIED_WASM)
  work_arena.reset();
#endif
  hex::ArenaScope work_scope(work_arena);

  GeneralInsn* insns = hex::arena_alloc_zeroed<GeneralInsn>(work_arena, kMaxGeneralX86Insns);
  int32_t* target_idx = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  uint16_t* label_refs = hex::arena_alloc_zeroed<uint16_t>(work_arena, kMaxGeneralX86Insns);
  uint16_t* orig_label_refs = hex::arena_alloc_zeroed<uint16_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* sets_live_flags = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* fused_cmp = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  int32_t* fused_src_cmp = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  uint8_t* if_open = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* else_mid = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* if_close = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* do_open = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* do_close = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* skip_insn = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* jcc_inverted = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* loop_ctrl = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  uint8_t* loop_is_for_inf = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  int32_t* loop_cond_start = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  uint8_t* rot_loop_skip = hex::arena_alloc_zeroed<uint8_t>(work_arena, kMaxGeneralX86Insns);
  int32_t* rot_b_start = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  int32_t* rot_b_latch = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  int32_t* rot_h_start = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  int32_t* rot_h_end = work_arena.alloc<int32_t>(kMaxGeneralX86Insns);
  uint64_t* insn_gpr_gen = hex::arena_alloc_zeroed<uint64_t>(work_arena, kMaxGeneralX86Insns);
  uint64_t* insn_gpr_kill = hex::arena_alloc_zeroed<uint64_t>(work_arena, kMaxGeneralX86Insns);
  uint64_t* insn_live_in = hex::arena_alloc_zeroed<uint64_t>(work_arena, kMaxGeneralX86Insns);
  uint64_t* callees = work_arena.alloc<uint64_t>(kMaxGeneralCallees);
  uint64_t* globals = work_arena.alloc<uint64_t>(kMaxGeneralGlobals);
  if (!insns || !target_idx || !label_refs || !orig_label_refs || !sets_live_flags ||
      !fused_cmp || !fused_src_cmp || !if_open || !else_mid || !if_close || !do_open || !do_close ||
      !skip_insn || !jcc_inverted || !loop_ctrl || !loop_is_for_inf || !loop_cond_start ||
      !rot_loop_skip || !rot_b_start || !rot_b_latch || !rot_h_start || !rot_h_end ||
      !insn_gpr_gen || !insn_gpr_kill || !insn_live_in ||
      !callees || !globals) {
    return HEX_ERR_OOM;
  }
  for (uint32_t li = 0u; li < kMaxGeneralX86Insns; ++li) {
    loop_cond_start[li] = -1;
    rot_b_start[li] = -1;
    rot_b_latch[li] = -1;
    rot_h_start[li] = -1;
    rot_h_end[li] = -1;
  }

  // Pass 0: Decode all instructions with exact boundaries. An undecodable instruction stops
  // decoding (never resynchronize by skipping single bytes); see the tail check below.
  uint32_t undecoded_tail_off = byte_len;
  uint32_t off = 0u;
  uint32_t insn_count = 0u;
  uint32_t valid_insn_count = 0u;
  bool saw_truncated = false;
  while (off < byte_len && insn_count < kMaxGeneralX86Insns) {
    GeneralInsn& gi = insns[insn_count];
    const uint64_t cur_pc = base_addr + static_cast<uint64_t>(off);
    const uint8_t b0 = bytes[off];

    // CLC / STC / CMC (F8 / F9 / F5): carry-flag only instructions.
    if (b0 == 0xf8u || b0 == 0xf9u || b0 == 0xf5u) {
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = b0;
      gi.d.kind = HEX_X86_KIND_UNKNOWN;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      gi.is_flagop = 1u;
      off += 1u;
      ++insn_count;
      ++valid_insn_count;
      continue;
    }

    // POPCNT r, r/m ([66] F3 [REX] 0F B8 /r) and MOVS / STOS ([66] [F3] [REX] A4/A5/AA/AB).
    // Only the 66 and F3 legacy prefixes are accepted here; any other prefix (segment
    // override, 67 address size, F2, LOCK) leaves the bytes to the decoder, which rejects them.
    {
      uint32_t p = off;
      uint32_t f3_pos = 0xFFFFFFFFu;
      bool p66 = false;
      while (p < byte_len && p - off < 2u) {
        if (bytes[p] == 0x66u && !p66) {
          p66 = true;
        } else if (bytes[p] == 0xf3u && f3_pos == 0xFFFFFFFFu) {
          f3_pos = p;
        } else {
          break;
        }
        ++p;
      }
      uint8_t s_rex = 0u;
      uint32_t q = p;
      if (q < byte_len && (bytes[q] & 0xf0u) == 0x40u) {
        s_rex = bytes[q];
        ++q;
      }
      if (f3_pos != 0xFFFFFFFFu && q + 1u < byte_len && bytes[q] == 0x0fu && bytes[q + 1u] == 0xb8u) {
        // Decode the modrm operands through the decoder's IMUL r, r/m (0F AF) path on a copy
        // without the F3 byte. The copy starts one byte later, so its end address (and so any
        // RIP-relative target) equals the real one.
        uint8_t tmp[16];
        uint32_t tn = 0u;
        const uint32_t avail = byte_len - off;
        const uint32_t lim = (avail < 16u) ? avail : 16u;
        for (uint32_t t = 0u; t < lim; ++t) {
          const uint32_t src = off + t;
          if (src == f3_pos) continue;
          tmp[tn++] = (src == q + 1u) ? static_cast<uint8_t>(0xafu) : bytes[src];
        }
        HexX86Decoded pd;
        hex::mem_set(&pd, 0, sizeof(HexX86Decoded));
        const HexStatus pst = hex_x86_64_decode_one(tmp, tn, cur_pc + 1u, &pd);
        if (pst != HEX_OK || pd.valid == 0u || pd.length == 0u ||
            (pd.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) != 0u ||
            (pd.flags & HEX_X86_FLAG_HAS_MODRM) == 0u || pd.opcode != 0x0fu || pd.opcode2 != 0xafu ||
            static_cast<uint32_t>(pd.length) + 1u > avail ||
            (pd.op_size != 16u && pd.op_size != 32u && pd.op_size != 64u)) {
          return HEX_ERR_UNSUPPORTED;
        }
        gi.d = pd;
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(pd.length + 1u);
        gi.d.opcode = 0x0fu;
        gi.d.opcode2 = 0xb8u;
        gi.d.kind = HEX_X86_KIND_UNKNOWN;
        gi.is_popcnt = 1u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
      if (q < byte_len &&
          (bytes[q] == 0xa4u || bytes[q] == 0xa5u || bytes[q] == 0xaau || bytes[q] == 0xabu)) {
        const uint8_t sop = bytes[q];
        hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(q + 1u - off);
        gi.d.opcode = sop;
        gi.d.op_size = (sop == 0xa4u || sop == 0xaau) ? 8u
                       : (s_rex & 0x08u) != 0u ? 64u
                       : p66 ? 16u : 32u;
        gi.d.kind = HEX_X86_KIND_UNKNOWN;
        gi.d.valid = 1u;
        gi.d.reg = kRegNone;
        gi.d.rm = kRegNone;
        gi.d.index_reg = kRegNone;
        gi.is_strop = 1u;
        gi.strop_rep = (f3_pos != 0xFFFFFFFFu) ? 1u : 0u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
    }

    // CLD (FC): DF = 0. The SysV and Win64 ABIs require DF = 0 at entry and STD is not
    // decoded, so DF is always 0 here and CLD has no observable effect.
    if (b0 == 0xfcu) {
      hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = 0xfcu;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      off += 1u;
      ++insn_count;
      ++valid_insn_count;
      continue;
    }

    // BSWAP r32/r64 ([REX] 0F C8+r). The 16-bit form (66) is undefined and stays unsupported.
    {
      const bool bs_rex = ((b0 & 0xf0u) == 0x40u);
      const uint32_t bs_op = bs_rex ? off + 1u : off;
      if (bs_op + 1u < byte_len && bytes[bs_op] == 0x0fu && (bytes[bs_op + 1u] & 0xf8u) == 0xc8u) {
        const uint8_t rex = bs_rex ? b0 : 0u;
        hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(bs_rex ? 3u : 2u);
        gi.d.opcode = 0x0fu;
        gi.d.opcode2 = bytes[bs_op + 1u];
        gi.d.op_size = (rex & 0x08u) ? 64u : 32u;
        gi.d.kind = HEX_X86_KIND_UNKNOWN;
        gi.d.valid = 1u;
        gi.d.reg = kRegNone;
        gi.d.rm = static_cast<uint8_t>((bytes[bs_op + 1u] & 7u) | ((rex & 1u) << 3u));
        gi.d.index_reg = kRegNone;
        gi.is_bswap = 1u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
    }

    // XCHG r32/r64, r32/r64 (87 /r, register form only; [REX] 87 modrm with mod == 3).
    // The memory form (an implicitly locked swap) and the 8/16-bit forms stay unsupported.
    {
      const bool x_rex = ((b0 & 0xf0u) == 0x40u);
      const uint32_t x_op = x_rex ? off + 1u : off;
      if (x_op + 1u < byte_len && bytes[x_op] == 0x87u && (bytes[x_op + 1u] >> 6u) == 3u) {
        const uint8_t rex = x_rex ? b0 : 0u;
        const uint8_t modrm = bytes[x_op + 1u];
        hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
        gi.d.pc = cur_pc;
        gi.d.length = static_cast<uint8_t>(x_rex ? 3u : 2u);
        gi.d.opcode = 0x87u;
        gi.d.modrm = modrm;
        gi.d.op_size = (rex & 0x08u) ? 64u : 32u;
        gi.d.kind = HEX_X86_KIND_MOV;
        gi.d.valid = 1u;
        gi.d.reg = static_cast<uint8_t>(((modrm >> 3u) & 7u) | ((rex & 4u) << 1u));
        gi.d.rm = static_cast<uint8_t>((modrm & 7u) | ((rex & 1u) << 3u));
        gi.d.index_reg = kRegNone;
        gi.is_xchg = 1u;
        off += gi.d.length;
        ++insn_count;
        ++valid_insn_count;
        continue;
      }
    }

    // Coalesce consecutive 1-byte NOP (0x90) padding runs (up to 255 bytes per slot)
    // so 32 KiB NOP-padded functions stay within kMaxGeneralX86Insns without truncating.
    if (b0 == 0x90u) {
      uint32_t run = 1u;
      while (off + run < byte_len && bytes[off + run] == 0x90u && run < 255u) {
        ++run;
      }
      uint32_t merged = 0u;
      if (insn_count > 0u) {
        GeneralInsn& prev = insns[insn_count - 1u];
        if (!prev.is_raw && !prev.is_xchg && !prev.is_leave &&
            prev.d.kind == HEX_X86_KIND_NOP && prev.d.opcode != 0xc9u && prev.d.opcode != 0xfcu) {
          const uint32_t room = 255u - static_cast<uint32_t>(prev.d.length);
          merged = (run < room) ? run : room;
          prev.d.length = static_cast<uint8_t>(prev.d.length + merged);
        }
      }
      off += merged;
      valid_insn_count += merged;
      run -= merged;
      if (run == 0u) continue;
      gi.d.pc = cur_pc + merged;
      gi.d.length = static_cast<uint8_t>(run);
      gi.d.opcode = 0x90u;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      off += run;
      ++insn_count;
      valid_insn_count += run;
      continue;
    }

    // Special 1-byte `leave` (0xC9)
    if (b0 == 0xc9u) {
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = 0xc9u;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      gi.is_leave = 1u;
      off += 1u;
      ++insn_count;
      continue;
    }

    // Special 1-byte / REX `xchg rax, r` (0x91..0x97 or REX + 0x90..0x97 with REX.B)
    if ((b0 >= 0x91u && b0 <= 0x97u) ||
        (((b0 & 0xf0u) == 0x40u) && (off + 1u < byte_len) &&
         (bytes[off + 1u] >= 0x90u && bytes[off + 1u] <= 0x97u) &&
         (bytes[off + 1u] != 0x90u || (b0 & 1u) != 0u))) {
      const bool has_rex = ((b0 & 0xf0u) == 0x40u);
      const uint8_t rex = has_rex ? b0 : 0u;
      const uint8_t op = has_rex ? bytes[off + 1u] : b0;
      const uint8_t r = static_cast<uint8_t>((op & 7u) | ((rex & 1u) << 3u));
      gi.d.pc = cur_pc;
      gi.d.length = has_rex ? 2u : 1u;
      gi.d.opcode = op;
      gi.d.op_size = (rex & 0x08u) ? 64u : 32u;
      gi.d.kind = HEX_X86_KIND_MOV;
      gi.d.valid = 1u;
      gi.d.reg = 0u;
      gi.d.rm = r;
      gi.d.index_reg = kRegNone;
      gi.is_xchg = 1u;
      off += gi.d.length;
      ++insn_count;
      continue;
    }

    // x87 FWAIT (0x9B)
    if (b0 == 0x9bu) {
      gi.d.pc = cur_pc;
      gi.d.length = 1u;
      gi.d.opcode = 0x9bu;
      gi.d.index_reg = kRegNone;
      gi.d.kind = HEX_X86_KIND_NOP;
      gi.d.valid = 1u;
      gi.is_x87 = 1u;
      gi.x87_kind = 19u;
      off += 1u;
      ++insn_count;
      ++valid_insn_count;
      continue;
    }

    // General x87 FP decode (optional REX + D8..DF) for real-world binary coverage.
    {
      const bool x87_has_rex = (b0 >= 0x40u && b0 <= 0x4fu) && (off + 2u < byte_len);
      const uint8_t x87_op = x87_has_rex ? bytes[off + 1u] : b0;
      const uint32_t x87_op_off = x87_has_rex ? (off + 1u) : off;
      if (x87_op >= 0xd8u && x87_op <= 0xdfu && x87_op_off + 1u < byte_len) {
        const uint8_t m = bytes[x87_op_off + 1u];
        const uint8_t mod = static_cast<uint8_t>((m >> 6u) & 3u);
        const uint8_t grp = static_cast<uint8_t>((m >> 3u) & 7u);
        uint8_t xk = 0u;
        uint8_t xsz = 64u;
        if (mod == 3u) {
          if (x87_op == 0xd9u && m >= 0xc0u && m <= 0xc7u) xk = 2u;          // fld st(i)
          else if (x87_op == 0xd9u && m >= 0xc8u && m <= 0xcfu) xk = 7u;     // fxch st(i)
          else if (x87_op == 0xd9u && m == 0xd0u) xk = 19u;                  // fnop
          else if (x87_op == 0xd9u && (m == 0xe0u || m == 0xe1u || m == 0xfau)) xk = 14u; // fchs / fabs / fsqrt
          else if (x87_op == 0xd9u && m == 0xe8u) xk = 10u;                  // fld1
          else if (x87_op == 0xd9u && m >= 0xe9u && m <= 0xedu) xk = 20u;    // fldl2t / fldl2e / fldpi / fldlg2 / fldln2
          else if (x87_op == 0xd9u && m == 0xeeu) xk = 11u;                  // fldz
          else if (x87_op == 0xddu && m >= 0xd0u && m <= 0xd7u) xk = 21u;    // fst st(i)
          else if (x87_op == 0xddu && m >= 0xd8u && m <= 0xdfu) xk = 5u;     // fstp st(i)
          else if (x87_op == 0xddu && m >= 0xe0u && m <= 0xe7u) xk = 19u;    // fucom st(i)
          else if (x87_op == 0xddu && m >= 0xe8u && m <= 0xefu) xk = 22u;    // fucomp st(i)
          else if (x87_op == 0xdeu && m >= 0xc0u && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) xk = 6u;  // arithp st(i), st
          else if (x87_op == 0xdcu && m >= 0xc0u && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) xk = 13u; // arith st(i), st (no pop)
          else if (x87_op == 0xd8u && m >= 0xc0u && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) xk = 9u;  // arith st, st(i)
          else if (x87_op == 0xdfu && m >= 0xe8u && m <= 0xf7u) xk = 8u;     // fucomip / fcomip st, st(i)
          else if (x87_op == 0xdbu && m >= 0xe8u && m <= 0xf7u) xk = 12u;    // fucomi / fcomi st, st(i)
          else if (x87_op == 0xdbu && (m == 0xe2u || m == 0xe3u)) xk = 19u;  // fnclex / fninit
        } else {
          if (x87_op == 0xd9u && grp == 0u) { xk = 1u; xsz = 32u; }          // flds m32
          else if (x87_op == 0xddu && grp == 0u) { xk = 1u; xsz = 64u; }     // fldl m64
          else if (x87_op == 0xdbu && grp == 5u) { xk = 1u; xsz = 80u; }     // fldt m80
          else if (x87_op == 0xdfu && grp == 0u) { xk = 3u; xsz = 16u; }     // filds m16
          else if (x87_op == 0xdbu && grp == 0u) { xk = 3u; xsz = 32u; }     // fildl m32
          else if (x87_op == 0xdfu && grp == 5u) { xk = 3u; xsz = 64u; }     // fildll m64
          else if (x87_op == 0xd9u && grp == 2u) { xk = 15u; xsz = 32u; }    // fsts m32
          else if (x87_op == 0xddu && grp == 2u) { xk = 15u; xsz = 64u; }    // fstl m64
          else if (x87_op == 0xd9u && grp == 3u) { xk = 4u; xsz = 32u; }     // fstps m32
          else if (x87_op == 0xddu && grp == 3u) { xk = 4u; xsz = 64u; }     // fstpl m64
          else if (x87_op == 0xdbu && grp == 7u) { xk = 4u; xsz = 80u; }     // fstpt m80
          else if (x87_op == 0xdfu && grp == 2u) { xk = 16u; xsz = 16u; }    // fists m16
          else if (x87_op == 0xdbu && grp == 2u) { xk = 16u; xsz = 32u; }    // fistl m32
          else if (x87_op == 0xdfu && (grp == 1u || grp == 3u)) { xk = 23u; xsz = 16u; } // fisttps / fistps m16
          else if (x87_op == 0xdbu && (grp == 1u || grp == 3u)) { xk = 23u; xsz = 32u; } // fisttpl / fistpl m32
          else if (x87_op == 0xdfu && grp == 7u) { xk = 23u; xsz = 64u; }    // fistpll m64
          else if (x87_op == 0xddu && grp == 1u) { xk = 23u; xsz = 64u; }    // fisttpll m64
          else if (x87_op == 0xd8u && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) { xk = 17u; xsz = 32u; } // fadds..fdivrs m32
          else if (x87_op == 0xdcu && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) { xk = 17u; xsz = 64u; } // faddl..fdivrl m64
          else if (x87_op == 0xdau && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) { xk = 24u; xsz = 32u; } // fiaddl..fidivrl m32
          else if (x87_op == 0xdeu && (grp == 0u || grp == 1u || grp == 4u || grp == 5u || grp == 6u || grp == 7u)) { xk = 24u; xsz = 16u; } // fiadds..fidivrs m16
          else if (x87_op == 0xd9u && (grp == 5u || grp == 7u)) { xk = 18u; xsz = 16u; } // fldcw / fnstcw m16
          else if (x87_op == 0xddu && grp == 7u) { xk = 18u; xsz = 16u; }    // fnstsw m16
        }
        if (xk != 0u) {
          if (mod == 3u) {
            const uint8_t len = x87_has_rex ? 3u : 2u;
            gi.d.pc = cur_pc;
            gi.d.length = len;
            gi.d.opcode = x87_op;
            gi.d.modrm = m;
            gi.d.rm = static_cast<uint8_t>(m & 7u);
            gi.d.reg = grp;
            gi.d.index_reg = kRegNone;
            gi.d.op_size = xsz;
            gi.d.kind = (xk == 8u || xk == 12u) ? HEX_X86_KIND_CMP : HEX_X86_KIND_ALU;
            gi.d.valid = 1u;
            gi.is_x87 = 1u;
            gi.x87_kind = xk;
            off += len;
            ++insn_count;
            ++valid_insn_count;
            continue;
          } else {
            uint8_t tmp[16];
            const uint32_t avail = (byte_len - off < 16u) ? (byte_len - off) : 16u;
            if (x87_has_rex) {
              tmp[0] = b0;
              tmp[1] = 0x8bu;
              for (uint32_t ti = 2u; ti < avail; ++ti) tmp[ti] = bytes[off + ti];
            } else {
              tmp[0] = 0x8bu;
              for (uint32_t ti = 1u; ti < avail; ++ti) tmp[ti] = bytes[off + ti];
            }
            HexX86Decoded td;
            hex::mem_set(&td, 0, sizeof(td));
            if (hex_x86_64_decode_one(tmp, avail, cur_pc, &td) == HEX_OK && td.valid != 0u &&
                td.length > 0u && static_cast<uint32_t>(td.length) <= (byte_len - off)) {
              gi.d = td;
              gi.d.opcode = x87_op;
              gi.d.op_size = xsz;
              gi.d.kind = HEX_X86_KIND_MOV;
              gi.is_x87 = 1u;
              gi.x87_kind = xk;
              off += td.length;
              ++insn_count;
              ++valid_insn_count;
              continue;
            }
          }
        }
      }
    }

    const HexStatus st = hex_x86_64_decode_one(bytes + off, byte_len - off, cur_pc, &gi.d);
    if (st == HEX_OK && gi.d.valid != 0u && gi.d.length > 0u &&
        static_cast<uint32_t>(gi.d.length) <= (byte_len - off) &&
        (gi.d.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) == 0u) {
      if (gi.d.opcode == 0x0fu && is_sse2_insn(gi.d)) {
        uint8_t last_rep = 0u;
        bool has_66 = false;
        for (uint32_t p = 0u; p < static_cast<uint32_t>(gi.d.length); ++p) {
          const uint8_t pb = bytes[off + p];
          if (pb == 0xf2u || pb == 0xf3u) {
            last_rep = pb;
            continue;
          }
          if (pb == 0x66u) {
            has_66 = true;
            continue;
          }
          if (pb == 0xf0u || pb == 0x67u ||
              pb == 0x26u || pb == 0x2eu || pb == 0x36u || pb == 0x3eu ||
              pb == 0x64u || pb == 0x65u) {
            continue;
          }
          break;
        }
        gi.sse_pfx = (last_rep == 0xf3u) ? 3u : (last_rep == 0xf2u) ? 2u : has_66 ? 1u : 0u;
        if (gi.d.opcode2 == 0x7eu) gi.is_f3_movq = (last_rep == 0xf3u) ? 1u : 0u;
        if (gi.d.opcode2 == 0x38u || gi.d.opcode2 == 0x3au) {
          uint32_t p = 0u;
          while (p < static_cast<uint32_t>(gi.d.length)) {
            const uint8_t pb = bytes[off + p];
            if (pb == 0x66u || pb == 0xf2u || pb == 0xf3u || pb == 0xf0u || pb == 0x67u ||
                pb == 0x26u || pb == 0x2eu || pb == 0x36u || pb == 0x3eu ||
                pb == 0x64u || pb == 0x65u || (pb >= 0x40u && pb <= 0x4fu)) {
              ++p;
              continue;
            }
            break;
          }
          if (p + 2u < static_cast<uint32_t>(gi.d.length) &&
              bytes[off + p] == 0x0fu &&
              (bytes[off + p + 1u] == 0x38u || bytes[off + p + 1u] == 0x3au)) {
            gi.sse_op3 = bytes[off + p + 2u];
          }
        }
      }
      if (gi.d.kind == HEX_X86_KIND_NOP && insn_count > 0u) {
        // Coalesce runs of NOP padding into one entry (exact byte extent kept) so that
        // padding does not consume the instruction budget. A branch into the middle of a
        // run no longer lands on a recorded boundary and is rejected in Pass 1.
        GeneralInsn& prev = insns[insn_count - 1u];
        if (!prev.is_raw && !prev.is_xchg && !prev.is_leave &&
            prev.d.kind == HEX_X86_KIND_NOP && prev.d.opcode != 0xc9u && prev.d.opcode != 0xfcu &&
            static_cast<uint32_t>(prev.d.length) + gi.d.length <= 255u) {
          prev.d.length = static_cast<uint8_t>(prev.d.length + gi.d.length);
          off += static_cast<uint32_t>(gi.d.length);
          ++valid_insn_count;
          continue;
        }
      }
      // Legacy prefixes that change the memory operand's meaning in 64-bit mode.
      const LegacyPrefixInfo pfx = scan_legacy_prefixes(bytes + off, gi.d.length);
      if (gi.d.kind != HEX_X86_KIND_NOP &&
          (decoded_has_mem_operand(gi.d) || (gi.d.flags & HEX_X86_FLAG_RIP_REL) != 0u)) {
        // 0x67 truncates the effective address to 32 bits; not modeled -> fail closed.
        if (pfx.has_67) return HEX_ERR_UNSUPPORTED;
        // FS/GS add a segment base to the effective address (LEA ignores segments).
        if (pfx.seg != 0u && gi.d.kind != HEX_X86_KIND_LEA) {
          gi.d.flags |= (pfx.seg == 0x64u) ? kGenFlagSegFs : kGenFlagSegGs;
        }
      }
      off += static_cast<uint32_t>(gi.d.length);
      ++insn_count;
      ++valid_insn_count;
      continue;
    }
    if (st != HEX_OK) {
      return HEX_ERR_UNSUPPORTED;
    }

    // Trap instructions (int3, hlt, ud2) end execution of the path. Keep their exact
    // length so that the instruction stream stays aligned.
    uint8_t trap_len = 0u;
    if (b0 == 0xccu || b0 == 0xf4u) {
      trap_len = 1u;
    } else if (b0 == 0x0fu && off + 1u < byte_len && bytes[off + 1u] == 0x0bu) {
      trap_len = 2u;
    }
    if (trap_len != 0u) {
      hex::mem_set(&gi.d, 0, sizeof(HexX86Decoded));
      gi.d.pc = cur_pc;
      gi.d.length = trap_len;
      gi.d.opcode = b0;
      gi.d.kind = HEX_X86_KIND_UNKNOWN;
      gi.d.reg = kRegNone;
      gi.d.rm = kRegNone;
      gi.d.index_reg = kRegNone;
      gi.is_raw = 1u;
      gi.is_trap = 1u;
      gi.raw_byte = b0;
      off += trap_len;
      ++insn_count;
      continue;
    }

    // The instruction at `off` cannot be decoded. Its length is unknown, so no later
    // instruction boundary can be trusted: stop decoding here. The remaining bytes are
    // accepted below only when they are provably unreachable.
    undecoded_tail_off = off;
    break;
  }
  if (undecoded_tail_off == byte_len && off < byte_len) {
    // Instruction budget exhausted before the end of the function: never drop code silently.
    return HEX_ERR_UNSUPPORTED;
  }
  if (valid_insn_count == 0u) {
    return HEX_ERR_UNSUPPORTED;
  }
  (void)saw_truncated;
  // Deferred until after jump-table recovery so inline .text PIC jump tables
  // (e.g., PE32+ Win64 clang -O0/-O2) can be validated as unreachable data tails.

  // Recover real instruction boundaries hidden by NOP coalescing before
  // resolving control edges. Never accept targets inside a multi-byte NOP.
  uint8_t* branch_targets = hex::arena_alloc_zeroed<uint8_t>(work_arena, byte_len);
  if (!branch_targets) return HEX_ERR_OOM;
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    const auto& d = gi.d;
    if (!gi.is_raw && !gi.is_xchg && !gi.is_leave &&
        (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
        (d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu &&
        d.target >= base_addr && d.target - base_addr < byte_len) {
      branch_targets[static_cast<uint32_t>(d.target - base_addr)] = 1u;
    }
  }
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const auto& gi = insns[i];
    if (gi.is_raw || gi.is_xchg || gi.is_leave || gi.d.kind != HEX_X86_KIND_NOP || gi.d.length <= 1u) continue;
    const uint32_t begin = static_cast<uint32_t>(gi.d.pc - base_addr);
    const uint32_t end = begin + gi.d.length;
    bool needs_split = false;
    for (uint32_t p = begin + 1u; p < end; ++p) {
      if (branch_targets[p]) { needs_split = true; break; }
    }
    if (!needs_split) continue;
    uint32_t p = begin;
    while (p < end) {
      uint32_t step = 1u;
      if (bytes[p] != 0x90u) {
        HexX86Decoded original{};
        if (hex_x86_64_decode_one(bytes + p, end - p, base_addr + p, &original) != HEX_OK ||
            !original.valid || original.kind != HEX_X86_KIND_NOP || !original.length ||
            original.length > end - p ||
            (original.flags & (HEX_X86_FLAG_TRUNCATED | HEX_X86_FLAG_INVALID)) != 0u) {
          return HEX_ERR_UNSUPPORTED;
        }
        step = original.length;
      }
      if (p != begin && branch_targets[p]) {
        if (insn_count == kMaxGeneralX86Insns) return HEX_ERR_UNSUPPORTED;
        const GeneralInsn remainder = insns[i];
        for (uint32_t j = insn_count; j > i + 1u; --j) insns[j] = insns[j - 1u];
        insns[i].d.length = static_cast<uint8_t>(base_addr + p - insns[i].d.pc);
        ++i;
        insns[i] = remainder;
        insns[i].d.pc = base_addr + p;
        insns[i].d.length = static_cast<uint8_t>(end - p);
        ++insn_count;
      }
      p += step;
    }
  }

  // Pass 1: Analyze targets, callees, globals, register usage, and flags.
  uint32_t callee_count = 0u;
  uint32_t global_count = 0u;
  uint8_t* call_arity = work_arena.alloc<uint8_t>(insn_count);
  uint16_t* call_stack_arg_w32 = work_arena.alloc<uint16_t>(insn_count);
  uint8_t* call_is_self = work_arena.alloc<uint8_t>(insn_count);
  uint8_t* call_is_variadic = work_arena.alloc<uint8_t>(insn_count);
  uint8_t* callee_arities = work_arena.alloc<uint8_t>(kMaxGeneralCallees);
  uint8_t* callee_variadic = work_arena.alloc<uint8_t>(kMaxGeneralCallees);
  if (!call_arity || !call_stack_arg_w32 || !call_is_self || !call_is_variadic || !callee_arities || !callee_variadic) {
    return HEX_ERR_OOM;
  }
  hex::mem_set(call_arity, 0xff, sizeof(uint8_t) * insn_count);
  hex::mem_set(call_stack_arg_w32, 0, sizeof(uint16_t) * insn_count);
  hex::mem_set(call_is_self, 0, sizeof(uint8_t) * insn_count);
  hex::mem_set(call_is_variadic, 0, sizeof(uint8_t) * insn_count);
  hex::mem_set(callee_arities, 0xff, sizeof(uint8_t) * kMaxGeneralCallees);
  hex::mem_set(callee_variadic, 0, sizeof(uint8_t) * kMaxGeneralCallees);

  constexpr uint32_t kMaxSwitches = 4u;
  constexpr uint32_t kMaxSwitchCases = 64u;
  struct SwitchInfo {
    uint32_t jmp_idx;
    uint32_t lea_idx;
    uint32_t cmp_idx;
    uint32_t jcc_idx;
    uint8_t idx_reg;
    uint64_t table_va;
    uint32_t case_count;
    int32_t case_tidx[kMaxSwitchCases];
    int32_t default_tidx;
    uint64_t default_va;
    int64_t base_val;
    uint8_t cmp_is_sub;
    uint8_t cmp_is_and;
  };
  SwitchInfo switches[kMaxSwitches];
  uint32_t switch_count = 0u;
  uint64_t switch_table_vas[kMaxSwitches];
  uint32_t switch_table_va_count = 0u;

  if (clean_mode) {
    for (uint32_t si = 0u; si < insn_count && switch_count < kMaxSwitches; ++si) {
      const HexX86Decoded& jd = insns[si].d;
      const uint8_t jmod = static_cast<uint8_t>((jd.modrm >> 6u) & 3u);
      if (insns[si].is_raw || jd.kind != HEX_X86_KIND_JMP || jd.opcode != 0xffu || jmod != 3u) continue;
      const uint8_t jmp_reg = jd.rm;
      uint8_t base_reg = kRegNone;
      uint8_t idx_reg = kRegNone;
      uint64_t table_va = 0ULL;
      uint32_t lea_idx = 0xFFFFFFFFu;
      uint32_t cmp_idx = 0xFFFFFFFFu;
      uint32_t jcc_idx = 0xFFFFFFFFu;
      uint32_t add_idx = 0xFFFFFFFFu;
      uint32_t load_idx = 0xFFFFFFFFu;
      uint32_t max_case = 0u;
      bool found_cmp = false;
      bool cmp_is_sub = false;
      bool cmp_is_and = false;
      int32_t default_tidx = -1;
      uint64_t default_va = 0ULL;
      int64_t base_val = 0;
      const uint32_t lo = (si > 20u) ? (si - 20u) : 0u;
      for (uint32_t k = si; k-- > lo;) {
        const HexX86Decoded& kd = insns[k].d;
        const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
        if (base_reg == kRegNone && kd.kind == HEX_X86_KIND_ALU &&
            (kd.opcode == 0x01u || kd.opcode == 0x03u) && kmod == 3u) {
          const uint8_t dst = (kd.opcode == 0x01u) ? kd.rm : kd.reg;
          const uint8_t other = (kd.opcode == 0x01u) ? kd.reg : kd.rm;
          if (dst == jmp_reg) { base_reg = other; add_idx = k; }
        } else if (base_reg != kRegNone && lea_idx == 0xFFFFFFFFu &&
                   kd.kind == HEX_X86_KIND_LEA && (kd.flags & HEX_X86_FLAG_RIP_REL) != 0u &&
                   kd.reg == base_reg) {
          table_va = kd.target;
          lea_idx = k;
        } else if (base_reg != kRegNone && load_idx == 0xFFFFFFFFu &&
                   (kd.kind == HEX_X86_KIND_MOVSX || kd.kind == HEX_X86_KIND_MOV) &&
                   (kd.flags & HEX_X86_FLAG_HAS_MODRM) != 0u &&
                   kmod != 3u && kd.reg == jmp_reg) {
          load_idx = k;
          if (kd.rm == base_reg && kd.index_reg != kRegNone && kd.scale == 4u) {
            idx_reg = kd.index_reg;
          } else if (kd.index_reg != kRegNone && kd.scale == 1u) {
            // Check both base/index regs against prior `lea reg, [idx*4]`:
            // gcc -O0 emits two separate RIP-rel LEAs (`lea rax,[rip+tbl]`,
            // `mov eax,[rdx+rax*1]`, `lea rdx,[rip+tbl]`, `add rax,rdx`) where
            // the load's index reg is not the second LEA's `base_reg`.
            const uint8_t cand_a = (kd.rm == base_reg) ? kd.index_reg : kd.rm;
            const uint8_t cand_b = (kd.rm == base_reg) ? kd.rm : kd.index_reg;
            for (uint32_t sk = k; sk-- > lo;) {
              const HexX86Decoded& sd = insns[sk].d;
              if (sd.kind == HEX_X86_KIND_LEA &&
                  (sd.reg == cand_a || sd.reg == cand_b) &&
                  sd.index_reg != kRegNone && sd.scale == 4u) {
                idx_reg = sd.index_reg;
                break;
              }
            }
          }
        } else if (kd.kind == HEX_X86_KIND_JCC && (kd.flags & HEX_X86_FLAG_HAS_TARGET) != 0u) {
          const uint8_t cc = (kd.opcode == 0x0fu) ? static_cast<uint8_t>(kd.opcode2 & 0x0fu)
                                                  : static_cast<uint8_t>(kd.opcode & 0x0fu);
          if (cc == 0x7u && jcc_idx == 0xFFFFFFFFu) {
            default_tidx = find_gen_insn_by_pc(insns, insn_count, kd.target);
            default_va = kd.target;
            jcc_idx = k;
          } else if (cc == 0x6u && jcc_idx == 0xFFFFFFFFu) {
            const int32_t disp_tidx = find_gen_insn_by_pc(insns, insn_count, kd.target);
            if (disp_tidx > static_cast<int32_t>(k) && static_cast<uint32_t>(disp_tidx) < si) {
              default_tidx = static_cast<int32_t>(k + 1u);
              default_va = insns[k + 1u].d.pc;
              jcc_idx = k;
            }
          }
        } else if (jcc_idx != 0xFFFFFFFFu && !found_cmp &&
                   (kd.kind == HEX_X86_KIND_CMP ||
                    (kd.kind == HEX_X86_KIND_ALU &&
                     (kd.opcode == 0x81u || kd.opcode == 0x83u) &&
                     kd.reg == 5u && kmod == 3u)) &&
                   (kd.flags & HEX_X86_FLAG_HAS_IMM) != 0u && kd.imm >= 1 && kd.imm < static_cast<int64_t>(kMaxSwitchCases)) {
          max_case = static_cast<uint32_t>(kd.imm);
          cmp_idx = k;
          cmp_is_sub = (kd.kind == HEX_X86_KIND_ALU);
          if (idx_reg == kRegNone && kmod == 3u) idx_reg = kd.rm;
          found_cmp = true;
          if (lea_idx != 0xFFFFFFFFu) break;
        } else if (jcc_idx == 0xFFFFFFFFu && !found_cmp &&
                   kd.kind == HEX_X86_KIND_ALU &&
                   (kd.opcode == 0x81u || kd.opcode == 0x83u) &&
                   kd.reg == 4u && kmod == 3u &&
                   (kd.flags & HEX_X86_FLAG_HAS_IMM) != 0u &&
                   kd.imm >= 1 && kd.imm < static_cast<int64_t>(kMaxSwitchCases) &&
                   ((kd.imm & (kd.imm + 1)) == 0)) {
          // Power-of-two mask bounds check (e.g., `switch (x & 15)` -> `and edi, 0xf`, no cmp/ja).
          max_case = static_cast<uint32_t>(kd.imm);
          cmp_idx = k;
          cmp_is_and = true;
          if (idx_reg == kRegNone) idx_reg = kd.rm;
          found_cmp = true;
          if (lea_idx != 0xFFFFFFFFu) break;
        }
      }
      // Fallback: recover `lea base_reg, [rip + table]` hoisted outside the 20-insn window
      // (e.g., loop-invariant table base hoisted above a dispatch loop under -O1/-O2/-O3).
      if (lea_idx == 0xFFFFFFFFu && base_reg != kRegNone && found_cmp) {
        const uint32_t lea_lo = (si > 128u) ? (si - 128u) : 0u;
        for (uint32_t lk = si; lk-- > lea_lo;) {
          const HexX86Decoded& ld = insns[lk].d;
          if (ld.kind == HEX_X86_KIND_LEA && (ld.flags & HEX_X86_FLAG_RIP_REL) != 0u &&
              ld.reg == base_reg) {
            table_va = ld.target;
            lea_idx = lk;
            break;
          }
        }
      }
      if (!cmp_is_sub && !cmp_is_and && found_cmp && cmp_idx > 0u) {
        const HexX86Decoded& pd = insns[cmp_idx - 1u].d;
        const uint8_t pmod = static_cast<uint8_t>((pd.modrm >> 6u) & 3u);
        if (pd.kind == HEX_X86_KIND_ALU && (pd.flags & HEX_X86_FLAG_HAS_IMM) != 0u &&
            pmod == 3u && pd.rm == idx_reg &&
            ((pd.opcode == 0x81u || pd.opcode == 0x83u) && pd.reg == 5u)) {
          base_val = pd.imm;
        } else if (pd.kind == HEX_X86_KIND_LEA && (pd.flags & HEX_X86_FLAG_RIP_REL) == 0u &&
                   pd.reg == idx_reg && pd.index_reg == kRegNone && pd.disp < 0) {
          base_val = -pd.disp;
        }
      }
      if (lea_idx != 0xFFFFFFFFu && found_cmp && cmp_idx != 0xFFFFFFFFu) {
        const X86CtxRodata* rd = find_ctx_rodata(table_va);
        const uint32_t ncases = max_case + 1u;
        const uint8_t* tbl_data = nullptr;
        bool tbl_inline = false;
        if (rd && ncases <= kMaxSwitchCases && ncases * 4u <= rd->len) {
          tbl_data = rd->data;
        } else if (ncases <= kMaxSwitchCases && table_va >= base_addr &&
                   (table_va - base_addr) <= static_cast<uint64_t>(byte_len) &&
                   static_cast<uint64_t>(ncases) * 4ULL <= static_cast<uint64_t>(byte_len) - (table_va - base_addr)) {
          tbl_data = bytes + static_cast<uint32_t>(table_va - base_addr);
          tbl_inline = true;
        }
        if (tbl_data != nullptr) {
          SwitchInfo sw;
          sw.jmp_idx = si;
          sw.lea_idx = lea_idx;
          sw.cmp_idx = cmp_idx;
          sw.jcc_idx = jcc_idx;
          sw.idx_reg = idx_reg;
          sw.table_va = table_va;
          sw.case_count = ncases;
          sw.default_tidx = default_tidx;
          sw.default_va = default_va;
          sw.base_val = base_val;
          sw.cmp_is_sub = cmp_is_sub ? 1u : 0u;
          sw.cmp_is_and = cmp_is_and ? 1u : 0u;
          bool all_ok = true;
          for (uint32_t c = 0u; c < ncases; ++c) {
            const uint32_t raw_u32 = static_cast<uint32_t>(tbl_data[c * 4u]) |
                                     (static_cast<uint32_t>(tbl_data[c * 4u + 1u]) << 8u) |
                                     (static_cast<uint32_t>(tbl_data[c * 4u + 2u]) << 16u) |
                                     (static_cast<uint32_t>(tbl_data[c * 4u + 3u]) << 24u);
            const int32_t rel = static_cast<int32_t>(raw_u32);
            const uint64_t tva = table_va + static_cast<uint64_t>(static_cast<int64_t>(rel));
            if (tbl_inline && tva >= table_va) { all_ok = false; break; }
            const int32_t tidx = find_gen_insn_by_pc(insns, insn_count, tva);
            if (tidx < 0) { all_ok = false; break; }
            sw.case_tidx[c] = tidx;
          }
          if (all_ok) {
            switches[switch_count++] = sw;
            switch_table_vas[switch_table_va_count++] = table_va;
            for (uint32_t c = 0u; c < ncases; ++c) {
              if (label_refs[sw.case_tidx[c]] < 0xffffu) ++label_refs[sw.case_tidx[c]];
            }
            if (sw.default_tidx >= 0 && label_refs[sw.default_tidx] < 0xffffu) {
              ++label_refs[sw.default_tidx];
            }
            // Suppress dead jump-table lookup instructions so they neither clobber the index nor dereference table_va.
            if (add_idx < si) skip_insn[add_idx] = 1u;
            if (load_idx < si) skip_insn[load_idx] = 1u;
            const uint32_t skip_lo = (jcc_idx != 0xFFFFFFFFu && jcc_idx + 1u < si) ? (jcc_idx + 1u) : lo;
            for (uint32_t k = skip_lo; k < si; ++k) {
              const HexX86Decoded& kd = insns[k].d;
              const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
              if (kd.kind == HEX_X86_KIND_LEA && (kd.flags & HEX_X86_FLAG_RIP_REL) != 0u && kd.target == table_va) {
                skip_insn[k] = 1u;
              } else if (kd.opcode == 0x98u && (kd.rex & 0x08u) != 0u && jmp_reg == 0u) {
                skip_insn[k] = 1u;
              } else if ((kd.kind == HEX_X86_KIND_MOVSX || kd.kind == HEX_X86_KIND_MOV) &&
                         kmod != 3u && kd.reg == jmp_reg &&
                         (kd.index_reg != kRegNone || kd.rm == base_reg)) {
                skip_insn[k] = 1u;
              }
            }
            // Suppress any bogus instructions decoded from inline .text jump-table bytes.
            if (tbl_inline) {
              const uint64_t tend = table_va + static_cast<uint64_t>(ncases) * 4ULL;
              for (uint32_t k = 0u; k < insn_count; ++k) {
                if (insns[k].d.pc >= table_va && insns[k].d.pc < tend) {
                  skip_insn[k] = 1u;
                }
              }
            }
          }
        }
      }
    }
  }

  auto find_switch_at = [&](uint32_t idx) -> const SwitchInfo* {
    for (uint32_t s = 0u; s < switch_count; ++s) {
      if (switches[s].jmp_idx == idx) return &switches[s];
    }
    return nullptr;
  };
  auto switch_idx_is_clobbered = [&](const SwitchInfo& sw) -> bool {
    if (sw.cmp_idx >= sw.jmp_idx || sw.cmp_is_sub != 0u) return false;
    const HexX86Decoded& cd = insns[sw.cmp_idx].d;
    uint8_t tracked = kRegNone;
    if (cd.opcode == 0x3cu || cd.opcode == 0x3du) {
      tracked = 0u;
    } else {
      const uint8_t cmod = static_cast<uint8_t>((cd.modrm >> 6u) & 3u);
      if ((cd.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && cmod == 3u && cd.rm < 16u) {
        tracked = cd.rm;
      }
    }
    if (tracked == kRegNone) return false;
    const bool is_caller_saved =
        (tracked == 0u || tracked == 1u || tracked == 2u ||
         tracked == 8u || tracked == 9u || tracked == 10u || tracked == 11u ||
         (abi_id != HEX_X86_ABI_MICROSOFT_X64 && (tracked == 6u || tracked == 7u)));
    for (uint32_t k = sw.cmp_idx + 1u; k < sw.jmp_idx; ++k) {
      if (skip_insn[k] || insns[k].is_raw) continue;
      const HexX86Decoded& kd = insns[k].d;
      const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
      if (kd.kind == HEX_X86_KIND_CALL && is_caller_saved) {
        return true;
      }
      if (kd.kind == HEX_X86_KIND_MOV &&
          ((kd.opcode >= 0xb0u && kd.opcode <= 0xbfu &&
            phys_gpr_index(kd, kd.rm, kd.op_size) == tracked) ||
           ((kd.opcode == 0xc6u || kd.opcode == 0xc7u) && kmod == 3u && kd.rm == tracked))) {
        return true;
      }
      if ((kd.kind == HEX_X86_KIND_MOV || kd.kind == HEX_X86_KIND_MOVZX ||
           kd.kind == HEX_X86_KIND_MOVSX || kd.kind == HEX_X86_KIND_LEA) &&
          ((kd.reg == tracked && (kd.opcode == 0x8bu || kd.opcode == 0x8au ||
            kd.opcode == 0x0fu || kd.opcode == 0x8du || kd.opcode == 0x63u)) ||
           (kmod == 3u && kd.rm == tracked && (kd.opcode == 0x88u || kd.opcode == 0x89u)))) {
        return true;
      }
      if (kd.kind == HEX_X86_KIND_MUL &&
          (kd.opcode == 0x69u || kd.opcode == 0x6bu) && kd.reg == tracked) {
        return true;
      }
      if (kd.kind == HEX_X86_KIND_ALU && kmod == 3u &&
          ((((kd.opcode == 0x80u || kd.opcode == 0x81u || kd.opcode == 0x83u) &&
             kd.reg != 7u) ||
            kd.opcode == 0xc0u || kd.opcode == 0xc1u ||
            (kd.opcode >= 0xd0u && kd.opcode <= 0xd3u)) &&
           kd.rm == tracked)) {
        return true;
      }
      if (kd.kind == HEX_X86_KIND_ALU && kmod == 3u &&
          ((kd.opcode == 0x31u || kd.opcode == 0x33u || kd.opcode == 0x29u || kd.opcode == 0x2bu ||
            kd.opcode == 0x01u || kd.opcode == 0x03u || kd.opcode == 0x09u || kd.opcode == 0x0bu ||
            kd.opcode == 0x21u || kd.opcode == 0x23u) &&
           ((kd.opcode & 0x02u) == 0u ? kd.rm : kd.reg) == tracked)) {
        return true;
      }
    }
    return false;
  };
  bool any_switch_snapshot = false;
  for (uint32_t s = 0u; s < switch_count; ++s) {
    if (switch_idx_is_clobbered(switches[s])) { any_switch_snapshot = true; break; }
  }
  auto emit_switch_index_expr = [&](GenTextBuf& dst, const SwitchInfo& sw) {
    if (sw.cmp_is_sub != 0u && sw.idx_reg < 16u) {
      dst.put_str(kGpr64Names[sw.idx_reg & 15u]);
    } else {
      const HexX86Decoded& cd = insns[sw.cmp_idx].d;
      const uint8_t cw = (cd.op_size == 8u || cd.op_size == 16u || cd.op_size == 32u || cd.op_size == 64u) ? cd.op_size : 32u;
      if (cd.opcode == 0x3cu || cd.opcode == 0x3du) {
        emit_gpr_read(dst, 0u, cw);
      } else {
        emit_rm_read(dst, cd, cw, globals, global_count);
      }
    }
  };
  if (undecoded_tail_off < byte_len) {
    // The undecodable tail is only safe to ignore when no decoded path can reach it:
    // either the last instruction before an inline jump table ends the path (ret/jmp/trap)
    // and every indirect jmp prior to it was resolved to a verified switch table.
    const uint64_t tail_va = base_addr + static_cast<uint64_t>(undecoded_tail_off);
    bool has_inline_table = false;
    uint64_t inline_table_start = 0ULL;
    for (uint32_t s = 0u; s < switch_count; ++s) {
      const uint64_t tva = switches[s].table_va;
      const uint64_t tend = tva + static_cast<uint64_t>(switches[s].case_count) * 4ULL;
      if (tva >= base_addr && tail_va >= tva && tail_va < tend) {
        if (!has_inline_table || tva < inline_table_start) {
          has_inline_table = true;
          inline_table_start = tva;
        }
      }
    }
    uint32_t check_end = insn_count;
    if (has_inline_table) {
      while (check_end > 0u && insns[check_end - 1u].d.pc >= inline_table_start) {
        --check_end;
      }
      while (check_end > 0u &&
             !insns[check_end - 1u].is_raw && !insns[check_end - 1u].is_xchg && !insns[check_end - 1u].is_leave &&
             insns[check_end - 1u].d.kind == HEX_X86_KIND_NOP) {
        --check_end;
      }
    }
    if (check_end == 0u) return HEX_ERR_UNSUPPORTED;
    const GeneralInsn& last = insns[check_end - 1u];
    const bool last_ends_path =
        last.is_trap != 0u ||
        (!last.is_raw && !last.is_xchg && !last.is_leave &&
         (last.d.kind == HEX_X86_KIND_RET || last.d.kind == HEX_X86_KIND_JMP));
    if (!last_ends_path) return HEX_ERR_UNSUPPORTED;
    for (uint32_t k = 0u; k < check_end; ++k) {
      const GeneralInsn& g = insns[k];
      if (g.is_raw || g.is_xchg || g.is_leave) continue;
      if (g.d.kind == HEX_X86_KIND_JMP &&
          ((g.d.flags & HEX_X86_FLAG_HAS_TARGET) == 0u || g.d.opcode == 0xffu)) {
        if (find_switch_at(k) == nullptr) return HEX_ERR_UNSUPPORTED;
      }
    }
  }
  auto is_switch_table_va = [&](uint64_t va) -> bool {
    for (uint32_t s = 0u; s < switch_table_va_count; ++s) {
      if (switch_table_vas[s] == va) return true;
    }
    return false;
  };

  const X86CtxString* last_rip_str[16];
  for (uint32_t r = 0u; r < 16u; ++r) last_rip_str[r] = nullptr;

  uint32_t gpr_used = (1u << 0u);  // always declare rax for clean `return rax;`
  uint32_t gpr_written = 0u;
  uint32_t param_used = 0u;
  uint32_t cur_insn_idx = 0u;
  auto mark_reg_read = [&](uint8_t reg, uint32_t a_id, uint32_t& gu,
                           uint32_t gw, uint32_t& pu, uint8_t width = 64u, bool high8 = false) {
    if (reg >= 16u) return;
    gu |= (1u << reg);
    insn_gpr_gen[cur_insn_idx] |= gpr_lanes(reg, width, high8) & ~insn_gpr_kill[cur_insn_idx];
    if ((gw & (1u << reg)) == 0u) {
      const int32_t pidx = abi_param_index(a_id, reg);
      if (pidx >= 0 && pidx < 6) pu |= (1u << static_cast<uint32_t>(pidx));
    }
  };
  auto mark_reg_write = [&](uint8_t reg, uint32_t& gu, uint32_t& gw,
                            uint8_t width = 64u, bool high8 = false) {
    if (reg >= 16u) return;
    gu |= (1u << reg);
    gw |= (1u << reg);
    insn_gpr_kill[cur_insn_idx] |= gpr_lanes(reg, width, high8);
  };
  auto mark_mem_regs_read = [&](const HexX86Decoded& md, uint32_t a_id,
                                uint32_t& gu, uint32_t gw,
                                uint32_t& pu, bool& us) {
    if ((md.flags & HEX_X86_FLAG_RIP_REL) != 0u) return;
    if (md.rm != kRegNone && md.rm < 16u) {
      mark_reg_read(md.rm, a_id, gu, gw, pu);
      if (md.rm == 4u || md.rm == 5u) us = true;
    }
    if (md.index_reg != kRegNone && md.index_reg < 16u) {
      mark_reg_read(md.index_reg, a_id, gu, gw, pu);
    }
  };
  uint32_t xmm_used = 0u;
  uint32_t xmm_written = 0u;
  uint32_t xmm_param_used = 0u;
  uint8_t xmm_param_width[8] = {0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u};
  uint8_t xmm_val_width[16] = {};
  uint8_t xmm0_ret_width = 0u;
  int32_t last_rax_write = -1;
  int32_t last_xmm0_write = -1;
  bool uses_stack = false;
  bool uses_flags = false;
  bool uses_sse_fp = false;
  bool uses_xmm_128 = false;
  bool uses_x87 = false;
  bool uses_x87_integer_store = false;
  bool loads_x87_control = false;
  bool narrows_x87 = false;
  bool uses_x87_m80 = false;

  for (uint32_t i = 0u; i < insn_count; ++i) {
    cur_insn_idx = i;
    target_idx[i] = -1;
    if (label_refs[i] > 0u) {
      for (uint32_t ri = 0u; ri < 16u; ++ri) last_rip_str[ri] = nullptr;
    }
    const GeneralInsn& gi = insns[i];
    if (gi.is_raw) continue;
    const HexX86Decoded& d = gi.d;
    if (gi.is_x87) {
      uses_x87 = true;
      // REG-X87-CW-NARROW (return_width_native): FLDCW with round-up
      // makes FSTP m64 of 1+2^-53 round above 1. The host cast has no
      // access to the modeled control word. Decline across all CFG paths.
      loads_x87_control |= gi.x87_kind == 18u && d.opcode == 0xd9u && (d.modrm & 0x38u) == 0x28u;
      narrows_x87 |= (gi.x87_kind == 4u || gi.x87_kind == 15u) && d.op_size != 80u;
      if (loads_x87_control && narrows_x87) return HEX_ERR_UNSUPPORTED;
      uses_x87_integer_store |= gi.x87_kind == 16u || gi.x87_kind == 23u;
      uses_x87_m80 |= d.op_size == 80u;
      uses_sse_fp = true;
      if (gi.x87_kind == 8u || gi.x87_kind == 12u) uses_flags = true;
      if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && ((d.modrm >> 6u) & 3u) != 3u) {
        mark_mem_regs_read(d, abi_id, gpr_used, gpr_written, param_used, uses_stack);
        if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
          add_unique_u64(globals, &global_count, kMaxGeneralGlobals, d.target);
        }
      }
      continue;
    }

    if (gi.is_leave) {
      uses_stack = true;
      gpr_used |= (1u << 4u) | (1u << 5u);
      continue;
    }
    if (gi.is_xchg) {
      mark_reg_read(d.reg, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_write(d.reg, gpr_used, gpr_written);
      mark_reg_write(d.rm, gpr_used, gpr_written);
      continue;
    }

    if ((d.flags & HEX_X86_FLAG_RIP_REL) != 0u) {
      const X86CtxString* rip_cs = (clean_mode && !is_sse2_insn(d)) ? find_ctx_string(d.target) : nullptr;
      const bool resolved_str = (rip_cs != nullptr) && !ctx_string_is_likely_table(d.target, rip_cs);
      const bool resolved_sw = clean_mode && is_switch_table_va(d.target);
      const bool resolved_iat = clean_mode && (d.kind == HEX_X86_KIND_CALL || d.kind == HEX_X86_KIND_JMP) &&
                                (find_ctx_symbol(d.target) != nullptr);
      if (resolved_str && d.kind == HEX_X86_KIND_LEA && d.reg < 16u) {
        last_rip_str[d.reg] = find_ctx_string(d.target);
      }
      if (!resolved_str && !resolved_sw && !resolved_iat) {
        add_unique_u64(globals, &global_count, kMaxGeneralGlobals, d.target);
      }
    }

    const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod != 3u) {
      mark_mem_regs_read(d, abi_id, gpr_used, gpr_written, param_used, uses_stack);
    }

    if (d.kind == HEX_X86_KIND_NOP || gi.is_flagop) continue;

    // REG-X86-WORD-READ (test_word_liveins): mov dx,di; imul ax,dx,3
    // takes one SysV input. A read of DX cannot observe incoming RDX[63:16].
    auto mark_operand_read = [&](uint8_t raw, uint8_t width) {
      mark_reg_read(phys_gpr_index(d, raw, width), abi_id, gpr_used, gpr_written,
                    param_used, width, is_high8_reg(d, raw, width));
    };
    auto mark_operand_write = [&](uint8_t raw, uint8_t width) {
      mark_reg_write(phys_gpr_index(d, raw, width), gpr_used, gpr_written,
                     width, is_high8_reg(d, raw, width));
    };

    if (gi.is_popcnt) {
      if (mod == 3u) mark_operand_read(d.rm, d.op_size);
      mark_reg_write(d.reg, gpr_used, gpr_written, d.op_size);
      continue;
    }
    if (gi.is_bswap) {
      mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      mark_reg_write(d.rm, gpr_used, gpr_written);
      continue;
    }
    if (gi.is_strop) {
      const bool is_movs = (d.opcode == 0xa4u || d.opcode == 0xa5u);
      mark_reg_read(7u, abi_id, gpr_used, gpr_written, param_used);                 // rdi
      mark_reg_read(is_movs ? 6u : 0u, abi_id, gpr_used, gpr_written, param_used);  // rsi / rax
      if (gi.strop_rep) {
        mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used);  // rcx
        mark_reg_write(1u, gpr_used, gpr_written);
      }
      mark_reg_write(7u, gpr_used, gpr_written);
      if (is_movs) mark_reg_write(6u, gpr_used, gpr_written);
      continue;
    }

    if (d.kind == HEX_X86_KIND_PUSH) {
      uses_stack = true;
      gpr_used |= (1u << 4u);
      if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (mod == 3u) mark_operand_read(d.rm, d.op_size);
      } else if ((d.flags & HEX_X86_FLAG_HAS_IMM) == 0u && d.rm < 16u) {
        mark_operand_read(d.rm, d.op_size);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_POP) {
      uses_stack = true;
      gpr_used |= (1u << 4u);
      if (d.rm < 16u) mark_reg_write(d.rm, gpr_used, gpr_written, d.op_size);
      continue;
    }

    if (d.kind == HEX_X86_KIND_RET) {
      mark_reg_read(0u, abi_id, gpr_used, gpr_written, param_used);
      continue;
    }

    auto resolve_call_site = [&](uint32_t idx, uint64_t target_va, bool has_target) {
      static const uint8_t kSysVRegs[6] = {7u, 6u, 2u, 1u, 8u, 9u};
      static const uint8_t kWin64Regs[4] = {1u, 2u, 8u, 9u};
      const uint8_t* abi_regs = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? kWin64Regs : kSysVRegs;
      const uint32_t max_abi = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;

      if (has_target && target_va == base_addr && clean_mode) {
        call_is_self[idx] = 1u;
        return;
      }

      int32_t resolved_arity = -1;
      bool is_var = false;
      bool is_open = false;
      int32_t fmt_arg = -1;
      if (clean_mode && has_target) {
        if (const X86CtxSymbol* sym = find_ctx_symbol(target_va)) {
          bool scan = false;
          const int32_t ka = lookup_known_callee_arity(sym->name, sym->name_len, &is_var, &fmt_arg, &scan);
          if (ka >= 0) {
            resolved_arity = ka;
          } else if (ka == kOpenArity) {
            // REG-X86-OPEN-MODE: mode may be forwarded unchanged in RDX.
            // Omit it only when a local flags definition rules out creation.
            is_open = true;
            resolved_arity = 3;
            const uint8_t flags_reg = abi_regs[1];
            for (uint32_t k = idx; k > 0u && idx - k < 16u;) {
              if (label_refs[k] != 0u) break;
              --k;
              const auto& prev = insns[k].d;
              if (insns[k].is_raw || prev.kind == HEX_X86_KIND_CALL ||
                  prev.kind == HEX_X86_KIND_JMP || prev.kind == HEX_X86_KIND_JCC ||
                  prev.kind == HEX_X86_KIND_RET) break;
              if ((insn_gpr_kill[k] & gpr_lanes(flags_reg)) == 0u) continue;
              if (prev.rm != flags_reg || prev.op_size < 32u) break;
              const bool reg_dst = (prev.modrm >> 6u) == 3u;
              if (prev.kind == HEX_X86_KIND_MOV &&
                  ((prev.opcode >= 0xb8u && prev.opcode <= 0xbfu) ||
                   (prev.opcode == 0xc7u && reg_dst))) {
                const uint32_t flags = static_cast<uint32_t>(prev.imm);
                // SysV here covers both Linux and Darwin. Keep mode for
                // either O_CREAT value and for Linux O_TMPFILE.
                const bool needs_mode = abi_id == HEX_X86_ABI_MICROSOFT_X64
                    ? (flags & 0x100u) != 0u
                    : (flags & (0x40u | 0x200u)) != 0u || (flags & 0x410000u) == 0x410000u;
                if (!needs_mode) resolved_arity = 2;
              } else if (prev.kind == HEX_X86_KIND_ALU && reg_dst && prev.reg == flags_reg &&
                         (prev.opcode == 0x31u || prev.opcode == 0x33u)) {
                resolved_arity = 2;
              }
              break;
            }
          } else if (is_var && fmt_arg >= 0 && static_cast<uint32_t>(fmt_arg) < max_abi) {
            const uint8_t freg = abi_regs[fmt_arg];
            if (last_rip_str[freg] != nullptr) {
              const X86CtxString& fmt = *last_rip_str[freg];
              const int32_t fa = scan ? count_scanf_args(fmt.data, fmt.len)
                                      : static_cast<int32_t>(count_printf_format_args(fmt.data, fmt.len));
              if (fa >= 0 && fmt_arg + 1 + fa <= static_cast<int32_t>(max_abi))
                resolved_arity = fmt_arg + 1 + fa;
            }
          } else if (sym->param_count >= 0) {
            resolved_arity = sym->param_count;
            is_var = ((sym->flags & HEX_X86_SYM_FLAG_VARIADIC) != 0u);
          }
        }
      }

      uint32_t max_stack_arg_arity = 0u;
      if (clean_mode && abi_id == HEX_X86_ABI_MICROSOFT_X64) {
        uint16_t stack_written_mask = 0u;
        uint16_t stack_read_mask = 0u;
        uint16_t stack_w32_mask = 0u;
        const uint32_t swin_lo = (idx > 16u) ? (idx - 16u) : 0u;
        for (uint32_t k = idx; k-- > swin_lo;) {
          if (label_refs[k] > 0u) break;
          const HexX86Decoded& kd = insns[k].d;
          if (insns[k].is_raw) break;
          if (kd.kind == HEX_X86_KIND_CALL || kd.kind == HEX_X86_KIND_JMP ||
              kd.kind == HEX_X86_KIND_JCC || kd.kind == HEX_X86_KIND_RET) {
            break;
          }
          const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
          if (kmod == 3u || kd.rm != 4u || kd.index_reg != kRegNone) continue;
          if (kd.disp < 0x20 || ((kd.disp - 0x20) % 8) != 0) continue;
          const uint32_t stack_idx = static_cast<uint32_t>((kd.disp - 0x20) / 8);
          if (stack_idx >= 12u) continue;
          const bool is_gpr_store = (kd.kind == HEX_X86_KIND_MOV && (kd.opcode == 0x89u || kd.opcode == 0xc7u));
          const bool is_sse_store = (is_sse2_insn(kd) && kd.opcode2 == 0x11u);
          if (is_gpr_store || is_sse_store) {
            if ((stack_read_mask & (1u << stack_idx)) == 0u) {
              stack_written_mask |= static_cast<uint16_t>(1u << stack_idx);
              if (is_gpr_store && kd.op_size == 32u) {
                stack_w32_mask |= static_cast<uint16_t>(1u << stack_idx);
              } else if (is_sse_store && insns[k].sse_pfx == 3u) {
                stack_w32_mask |= static_cast<uint16_t>(1u << stack_idx);
              }
            }
          } else {
            // A load from [rsp+0x20+8*k] before the call indicates a frame local, not an outgoing arg.
            stack_read_mask |= static_cast<uint16_t>(1u << stack_idx);
          }
        }
        uint32_t contiguous_stack_args = 0u;
        while (contiguous_stack_args < 12u &&
               ((stack_written_mask & (1u << contiguous_stack_args)) != 0u)) {
          ++contiguous_stack_args;
        }
        if (contiguous_stack_args > 0u) {
          max_stack_arg_arity = 4u + contiguous_stack_args;
          call_stack_arg_w32[idx] = static_cast<uint16_t>(
              stack_w32_mask & static_cast<uint16_t>((1u << contiguous_stack_args) - 1u));
        }
      }

      if (resolved_arity < 0 && clean_mode) {
        uint32_t local_written = 0u;
        const uint32_t win_lo = (idx > 16u) ? (idx - 16u) : 0u;
        for (uint32_t k = idx; k-- > win_lo;) {
          if (label_refs[k] > 0u) break;
          const HexX86Decoded& kd = insns[k].d;
          if (insns[k].is_raw) break;
          if (kd.kind == HEX_X86_KIND_CALL || kd.kind == HEX_X86_KIND_JMP ||
              kd.kind == HEX_X86_KIND_JCC || kd.kind == HEX_X86_KIND_RET) {
            break;
          }
          const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
          if (kd.kind == HEX_X86_KIND_LEA && kd.reg < 16u) {
            local_written |= (1u << kd.reg);
          } else if (kd.kind == HEX_X86_KIND_MOV || kd.kind == HEX_X86_KIND_MOVZX || kd.kind == HEX_X86_KIND_MOVSX) {
            if (kd.opcode >= 0xb0u && kd.opcode <= 0xbfu) {
              if (kd.rm < 16u) local_written |= (1u << kd.rm);
            } else if (kd.opcode == 0x88u || kd.opcode == 0x89u || kd.opcode == 0xc6u || kd.opcode == 0xc7u) {
              if (kmod == 3u && kd.rm < 16u) local_written |= (1u << kd.rm);
            } else if (kd.reg < 16u) {
              local_written |= (1u << kd.reg);
            }
          } else if (kd.kind == HEX_X86_KIND_ALU) {
            if (kd.opcode == 0x03u || kd.opcode == 0x0bu || kd.opcode == 0x23u || kd.opcode == 0x2bu || kd.opcode == 0x33u) {
              if (kd.reg < 16u) local_written |= (1u << kd.reg);
            } else if (kmod == 3u && kd.rm < 16u) {
              local_written |= (1u << kd.rm);
            }
          }
        }
        uint32_t inferred = 0u;
        for (uint32_t p = 0u; p < max_abi; ++p) {
          if ((local_written & (1u << abi_regs[p])) != 0u) inferred = p + 1u;
        }
        // No local write cannot rule out forwarding an untouched ABI argument.
        if (inferred != 0u) resolved_arity = static_cast<int32_t>(inferred);
      }

      if (max_stack_arg_arity > 0u &&
          (resolved_arity < 0 || max_stack_arg_arity > static_cast<uint32_t>(resolved_arity))) {
        resolved_arity = static_cast<int32_t>(max_stack_arg_arity);
      }

      if (resolved_arity >= 0) {
        const uint32_t max_call_arity = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 16u : max_abi;
        const uint32_t ar = (static_cast<uint32_t>(resolved_arity) > max_call_arity)
                                ? max_call_arity
                                : static_cast<uint32_t>(resolved_arity);
        call_arity[idx] = static_cast<uint8_t>(ar);
        call_is_variadic[idx] = is_var ? 1u : 0u;
        const uint32_t reg_ar = (ar < max_abi) ? ar : max_abi;
        for (uint32_t p = 0u; p < reg_ar; ++p) {
          mark_reg_read(abi_regs[p], abi_id, gpr_used, gpr_written, param_used);
        }
        if (has_target) {
          for (uint32_t c = 0u; c < callee_count; ++c) {
            if (callees[c] == target_va) {
              if (callee_arities[c] == 0xffu || ar > callee_arities[c]) callee_arities[c] = static_cast<uint8_t>(ar);
              if (is_var) callee_variadic[c] = is_open ? 2u : 1u;
              break;
            }
          }
        }
      } else {
        for (uint32_t p = 0u; p < 4u; ++p) {
          mark_reg_read(abi_regs[p], abi_id, gpr_used, gpr_written, param_used);
        }
      }
    };

    if (d.kind == HEX_X86_KIND_CALL) {
      bool has_call_target = false;
      uint64_t call_target_va = 0ULL;
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode == 0xe8u) {
        has_call_target = true;
        call_target_va = d.target;
        add_unique_u64(callees, &callee_count, kMaxGeneralCallees, d.target);
      } else if (clean_mode && (d.flags & HEX_X86_FLAG_RIP_REL) != 0u && find_ctx_symbol(d.target) != nullptr) {
        has_call_target = true;
        call_target_va = d.target;
        add_unique_u64(callees, &callee_count, kMaxGeneralCallees, d.target);
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
        mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
      }
      resolve_call_site(i, call_target_va, has_call_target);
      if (call_arity[i] == 0xffu) {
        if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
          gpr_used |= (1u << 1u) | (1u << 2u) | (1u << 8u) | (1u << 9u);
        } else {
          gpr_used |= (1u << 7u) | (1u << 6u) | (1u << 2u) | (1u << 1u);
        }
      }
      for (uint32_t ri = 0u; ri < 16u; ++ri) last_rip_str[ri] = nullptr;
      mark_reg_write(0u, gpr_used, gpr_written);
      continue;
    }

    if (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) {
      if (d.kind == HEX_X86_KIND_JCC) {
        uses_flags = true;
      }
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        const int32_t tidx = find_gen_insn_by_pc(insns, insn_count, d.target);
        if (tidx < 0 && d.target >= base_addr &&
            d.target < base_addr + static_cast<uint64_t>(byte_len)) {
          // Branch into the function but not onto a decoded instruction boundary
          // (overlapping code or an undecoded tail): the decode is not trustworthy.
          return HEX_ERR_UNSUPPORTED;
        }
        if (tidx >= 0) {
          target_idx[i] = tidx;
          if (label_refs[tidx] < 0xffffu) ++label_refs[tidx];
        } else {
          if (d.target >= base_addr && (d.target - base_addr) < static_cast<uint64_t>(byte_len)) {
            return HEX_ERR_UNSUPPORTED;
          }
          // External jump / tail call
          add_unique_u64(callees, &callee_count, kMaxGeneralCallees, d.target);
          resolve_call_site(i, d.target, true);
        }
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (const SwitchInfo* sw = find_switch_at(i)) {
          mark_reg_read(sw->idx_reg, abi_id, gpr_used, gpr_written, param_used);
        } else if (clean_mode && (d.flags & HEX_X86_FLAG_RIP_REL) != 0u && find_ctx_symbol(d.target) != nullptr) {
          add_unique_u64(callees, &callee_count, kMaxGeneralCallees, d.target);
          resolve_call_site(i, d.target, true);
        } else {
          if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
          if (abi_id == HEX_X86_ABI_MICROSOFT_X64) {
            gpr_used |= (1u << 1u) | (1u << 2u) | (1u << 8u) | (1u << 9u);
          } else {
            gpr_used |= (1u << 7u) | (1u << 6u) | (1u << 2u) | (1u << 1u);
          }
        }
      }
      continue;
    }

    if (is_bit_scan_or_count(d)) {
      uses_flags = true;
      if (mod == 3u) mark_operand_read(d.rm, d.op_size);
      mark_reg_write(d.reg, gpr_used, gpr_written, d.op_size);
      if (d.reg == 0u) last_rax_write = static_cast<int32_t>(i);
      continue;
    }

    if (is_shld_shrd_insn(d)) {
      mark_operand_read(d.reg, d.op_size);
      if (d.opcode2 == 0xa5u || d.opcode2 == 0xadu) mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used, 8u);
      if (mod == 3u) {
        mark_operand_read(d.rm, d.op_size);
        mark_reg_write(d.rm, gpr_used, gpr_written, d.op_size);
        if (d.rm == 0u) last_rax_write = static_cast<int32_t>(i);
      }
      continue;
    }

    if (is_bt_insn(d)) {
      uses_flags = true;
      if (d.opcode2 != 0xbau) mark_operand_read(d.reg, d.op_size);
      if (mod == 3u) {
        mark_operand_read(d.rm, d.op_size);
        if (d.opcode2 != 0xa3u && !(d.opcode2 == 0xbau && ((d.modrm >> 3u) & 7u) == 4u)) {
          mark_reg_write(d.rm, gpr_used, gpr_written, d.op_size);
        }
      }
      continue;
    }

    if (is_sse2_insn(d)) {
      const uint32_t max_xmm_p = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 8u;
      const uint8_t fp_w = (gi.sse_pfx == 3u) ? 32u : (gi.sse_pfx == 2u) ? 64u :
                           ((d.opcode2 == 0x2eu || d.opcode2 == 0x2fu) ? ((gi.sse_pfx == 1u) ? 64u : 32u) : 0u);
      auto mark_xmm_read = [&](uint8_t xr, uint8_t w) {
        if (xr >= 16u) return;
        xmm_used |= (1u << xr);
        if (xr < max_xmm_p && (xmm_written & (1u << xr)) == 0u) {
          xmm_param_used |= (1u << xr);
          if (w != 0u && xmm_param_width[xr] == 0u) xmm_param_width[xr] = w;
          if (w != 0u && xmm_val_width[xr] == 0u) xmm_val_width[xr] = w;
        }
      };
      auto mark_xmm_write = [&](uint8_t xr, uint8_t w) {
        if (xr >= 16u) return;
        xmm_used |= (1u << xr);
        xmm_written |= (1u << xr);
        if (w != 0u) xmm_val_width[xr] = w;
        if (xr == 0u) {
          last_xmm0_write = static_cast<int32_t>(i);
          if (w != 0u) xmm0_ret_width = w;
        }
      };
      if (d.opcode2 == 0x2au || d.opcode2 == 0x2cu || d.opcode2 == 0x2eu || d.opcode2 == 0x2fu ||
          d.opcode2 == 0x51u || d.opcode2 == 0x58u || d.opcode2 == 0x59u || d.opcode2 == 0x5au ||
          d.opcode2 == 0x5cu || d.opcode2 == 0x5du || d.opcode2 == 0x5eu || d.opcode2 == 0x5fu ||
          d.opcode2 == 0xc2u) {
        uses_sse_fp = true;
      }
      if (d.opcode2 == 0x12u || d.opcode2 == 0x13u || d.opcode2 == 0x14u || d.opcode2 == 0x15u ||
          d.opcode2 == 0x16u || d.opcode2 == 0x17u || d.opcode2 == 0x38u || d.opcode2 == 0x3au ||
          d.opcode2 == 0x60u || d.opcode2 == 0x61u || d.opcode2 == 0x62u || d.opcode2 == 0x63u ||
          d.opcode2 == 0x64u || d.opcode2 == 0x65u || d.opcode2 == 0x66u || d.opcode2 == 0x67u ||
          d.opcode2 == 0x68u || d.opcode2 == 0x69u || d.opcode2 == 0x6au || d.opcode2 == 0x6bu ||
          d.opcode2 == 0x6cu || d.opcode2 == 0x6du || d.opcode2 == 0x6fu || d.opcode2 == 0x70u ||
          d.opcode2 == 0x71u || d.opcode2 == 0x72u || d.opcode2 == 0x73u || d.opcode2 == 0x74u ||
          d.opcode2 == 0x75u || d.opcode2 == 0x76u || d.opcode2 == 0x7fu || d.opcode2 == 0xc6u ||
          d.opcode2 == 0xd1u || d.opcode2 == 0xd2u || d.opcode2 == 0xd3u || d.opcode2 == 0xd4u ||
          d.opcode2 == 0xd5u || d.opcode2 == 0xd7u || d.opcode2 == 0xdau || d.opcode2 == 0xdbu ||
          d.opcode2 == 0xdeu || d.opcode2 == 0xdfu || d.opcode2 == 0xe1u || d.opcode2 == 0xe2u ||
          d.opcode2 == 0xe4u || d.opcode2 == 0xe5u || d.opcode2 == 0xeau || d.opcode2 == 0xebu ||
          d.opcode2 == 0xeeu || d.opcode2 == 0xf1u || d.opcode2 == 0xf2u || d.opcode2 == 0xf3u ||
          d.opcode2 == 0xf4u || d.opcode2 == 0xf5u || d.opcode2 == 0xf6u || d.opcode2 == 0xf8u ||
          d.opcode2 == 0xf9u || d.opcode2 == 0xfau || d.opcode2 == 0xfbu || d.opcode2 == 0xfcu ||
          d.opcode2 == 0xfdu || d.opcode2 == 0xfeu ||
          d.opcode2 == 0x50u || (d.opcode2 == 0xc2u && gi.sse_pfx <= 1u) ||
          ((d.opcode2 == 0x10u || d.opcode2 == 0x11u || d.opcode2 == 0x28u || d.opcode2 == 0x29u ||
            d.opcode2 == 0x51u || d.opcode2 == 0x58u || d.opcode2 == 0x59u || d.opcode2 == 0x5cu ||
            d.opcode2 == 0x5du || d.opcode2 == 0x5eu || d.opcode2 == 0x5fu) &&
           gi.sse_pfx <= 1u)) {
        uses_xmm_128 = true;
      }
      if (d.opcode2 == 0x2eu || d.opcode2 == 0x2fu) {
        uses_flags = true;
        mark_xmm_read(d.reg, fp_w);
        if (mod == 3u) mark_xmm_read(d.rm, fp_w);
      } else if (d.opcode2 == 0x2au) {
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
        mark_xmm_write(d.reg, fp_w);
      } else if (d.opcode2 == 0x2cu) {
        if (mod == 3u) mark_xmm_read(d.rm, fp_w);
        mark_reg_write(d.reg, gpr_used, gpr_written, d.op_size);
      } else if (d.opcode2 == 0x5au) {
        const uint8_t sw = (gi.sse_pfx == 3u) ? 32u : 64u;
        const uint8_t dw = (gi.sse_pfx == 3u) ? 64u : 32u;
        if (mod == 3u) mark_xmm_read(d.rm, sw);
        mark_xmm_write(d.reg, dw);
      } else if (d.opcode2 == 0x6eu) {
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used);
        mark_xmm_write(d.reg, (d.op_size == 64u) ? 64u : 32u);
      } else if (d.opcode2 == 0xd7u || d.opcode2 == 0x50u) {
        // pmovmskb / movmskps / movmskpd r, xmm
        mark_xmm_read(d.rm, 0u);
        mark_reg_write(d.reg, gpr_used, gpr_written, 32u);
      } else if (d.opcode2 == 0x38u && (gi.sse_op3 == 0x10u || gi.sse_op3 == 0x14u || gi.sse_op3 == 0x15u)) {
        // pblendvb / blendvps / blendvpd xmm, xmm/m128, <xmm0>
        mark_xmm_read(0u, 0u);
        mark_xmm_read(d.reg, 0u);
        if (mod == 3u) mark_xmm_read(d.rm, 0u);
        mark_xmm_write(d.reg, 0u);
      } else if (d.opcode2 == 0x71u || d.opcode2 == 0x72u || d.opcode2 == 0x73u) {
        // packed shift by imm8 operates on xmm = d.rm
        mark_xmm_read(d.rm, 0u);
        mark_xmm_write(d.rm, 0u);
      } else if (d.opcode2 == 0x3au && (gi.sse_op3 == 0x14u || gi.sse_op3 == 0x15u || gi.sse_op3 == 0x16u)) {
        // pextrb/pextrw/pextrd/pextrq r/m, xmm, imm8
        mark_xmm_read(d.reg, 0u);
        if (mod == 3u) mark_reg_write(d.rm, gpr_used, gpr_written, d.op_size);
      } else if (d.opcode2 == 0x3au && (gi.sse_op3 == 0x20u || gi.sse_op3 == 0x22u)) {
        // pinsrb/pinsrd/pinsrq xmm, r/m, imm8
        if (mod == 3u) mark_reg_read(d.rm, abi_id, gpr_used, gpr_written, param_used,
                                    pinsr_source_width(d));
        mark_xmm_read(d.reg, 0u);
        mark_xmm_write(d.reg, 0u);
      } else if (d.opcode2 == 0xc4u) {
        if (mod == 3u) mark_operand_read(d.rm, 16u);
        mark_xmm_read(d.reg, 0u);
        mark_xmm_write(d.reg, 0u);
      } else if (d.opcode2 == 0xc5u) {
        if (mod == 3u) mark_xmm_read(d.rm, 0u);
        mark_reg_write(d.reg, gpr_used, gpr_written, 32u);
      } else if (d.opcode2 == 0x7eu) {
        if (gi.is_f3_movq != 0u) {
          if (mod == 3u) mark_xmm_read(d.rm, 0u);
          mark_xmm_write(d.reg, 0u);
        } else {
          mark_xmm_read(d.reg, 0u);
          if (mod == 3u) mark_reg_write(d.rm, gpr_used, gpr_written);
        }
      } else if (d.opcode2 == 0x10u || d.opcode2 == 0x28u || d.opcode2 == 0x6fu ||
                 d.opcode2 == 0x12u || d.opcode2 == 0x16u || d.opcode2 == 0x70u ||
                 (d.opcode2 == 0x38u && ((gi.sse_op3 >= 0x1cu && gi.sse_op3 <= 0x1eu) ||
                                         (gi.sse_op3 >= 0x20u && gi.sse_op3 <= 0x25u) ||
                                         (gi.sse_op3 >= 0x30u && gi.sse_op3 <= 0x35u)))) {
        if ((d.opcode2 == 0x12u || d.opcode2 == 0x16u) && gi.sse_pfx <= 1u) {
          mark_xmm_read(d.reg, 0u);
        }
        const uint8_t src_w = (fp_w != 0u) ? fp_w :
            ((mod == 3u && (d.opcode2 == 0x10u || d.opcode2 == 0x28u) && gi.sse_pfx <= 1u)
                 ? xmm_val_width[d.rm]
                 : 0u);
        if (mod == 3u) mark_xmm_read(d.rm, fp_w);
        mark_xmm_write(d.reg, src_w);
      } else if (d.opcode2 == 0x11u || d.opcode2 == 0x29u || d.opcode2 == 0x7fu ||
                 d.opcode2 == 0x13u || d.opcode2 == 0x17u || d.opcode2 == 0xd6u) {
        const uint8_t dst_w = (fp_w != 0u) ? fp_w :
            ((mod == 3u && (d.opcode2 == 0x11u || d.opcode2 == 0x29u) && gi.sse_pfx <= 1u)
                 ? xmm_val_width[d.reg]
                 : 0u);
        mark_xmm_read(d.reg, fp_w);
        if (mod == 3u) mark_xmm_write(d.rm, dst_w);
      } else if (d.opcode2 == 0xc2u) {
        // cmpps/cmppd/cmpss/cmpsd writes a predicate bitmask, not a scalar FP value.
        mark_xmm_read(d.reg, fp_w);
        if (mod == 3u) mark_xmm_read(d.rm, fp_w);
        mark_xmm_write(d.reg, 0u);
        xmm_val_width[d.reg] = 0u;
      } else if ((d.opcode2 == 0x57u || d.opcode2 == 0xefu) && mod == 3u && d.reg == d.rm) {
        mark_xmm_write(d.reg, 0u);
        xmm_val_width[d.reg] = 0u;
      } else if (d.opcode2 == 0x54u || d.opcode2 == 0x55u || d.opcode2 == 0x56u || d.opcode2 == 0x57u) {
        mark_xmm_read(d.reg, fp_w);
        if (mod == 3u) mark_xmm_read(d.rm, fp_w);
        const uint8_t comb_w = (fp_w != 0u) ? fp_w :
            (xmm_val_width[d.reg] != 0u ? xmm_val_width[d.reg] :
             (mod == 3u ? xmm_val_width[d.rm] : 0u));
        mark_xmm_write(d.reg, comb_w);
      } else {
        mark_xmm_read(d.reg, fp_w);
        if (mod == 3u) mark_xmm_read(d.rm, fp_w);
        mark_xmm_write(d.reg, fp_w);
      }
      continue;
    }

    if (is_cmovcc_insn(d)) {
      uses_flags = true;
      if (mod == 3u) mark_operand_read(d.rm, d.op_size);
      mark_operand_read(d.reg, d.op_size);
      mark_operand_write(d.reg, d.op_size);
      continue;
    }

    if (is_setcc_insn(d)) {
      uses_flags = true;
      // REG-X86-SETCC-LIVE: only a later read of untouched bits needs the parent.
      if (mod == 3u) mark_operand_write(d.rm, 8u);
      continue;
    }

    if (d.kind == HEX_X86_KIND_CMP) {
      uses_flags = true;
      if (d.opcode == 0x3cu || d.opcode == 0x3du || d.opcode == 0xa8u || d.opcode == 0xa9u) {
        mark_operand_read(0u, d.op_size);
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (d.opcode >= 0x38u && d.opcode <= 0x3bu) {
          mark_operand_read(d.reg, d.op_size);
          if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        } else if (d.opcode == 0x84u || d.opcode == 0x85u) {
          mark_operand_read(d.reg, d.op_size);
          if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        } else {
          if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        }
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_MOV) {
      if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
        mark_operand_write(d.rm, d.op_size);
      } else if (d.opcode == 0xc6u || d.opcode == 0xc7u) {
        if (mod == 3u) mark_operand_write(d.rm, d.op_size);
      } else if (d.opcode == 0x88u || d.opcode == 0x89u) {
        mark_operand_read(d.reg, d.op_size);
        if (mod == 3u) mark_operand_write(d.rm, d.op_size);
      } else if (d.opcode == 0x8au || d.opcode == 0x8bu) {
        if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        mark_operand_write(d.reg, d.op_size);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_MOVSX) {
      if (d.opcode == 0x98u) {
        mark_operand_read(0u, d.op_size / 2u);
        mark_operand_write(0u, d.op_size);
      } else if (d.opcode == 0x99u) {
        mark_operand_read(0u, d.op_size);
        mark_reg_write(2u, gpr_used, gpr_written, d.op_size);
      } else {
        const uint8_t src_w = (d.opcode == 0x63u) ? (d.op_size == 64u ? 32u : d.op_size)
                                                  : ((d.opcode2 == 0xb6u || d.opcode2 == 0xbeu) ? 8u : 16u);
        if (mod == 3u) mark_operand_read(d.rm, src_w);
        mark_reg_write(d.reg, gpr_used, gpr_written, d.op_size);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_LEA) {
      mark_reg_write(d.reg, gpr_used, gpr_written, d.op_size);
      continue;
    }

    if (d.kind == HEX_X86_KIND_MUL) {
      if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        mark_operand_read(0u, d.op_size);
        if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        mark_operand_write(0u, d.op_size == 8u ? 16u : d.op_size);
        if (d.opcode == 0xf7u) {
          mark_reg_write(2u, gpr_used, gpr_written, d.op_size);
        }
      } else if (d.opcode == 0x0fu && d.opcode2 == 0xafu) {
        mark_operand_read(d.reg, d.op_size);
        if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        mark_operand_write(d.reg, d.op_size);
      } else {
        if (mod == 3u) mark_operand_read(d.rm, d.op_size);
        mark_reg_write(d.reg, gpr_used, gpr_written, d.op_size);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_ALU) {
      if (d.opcode < 0x40u) {
        const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
        const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
        if (sub == 0u || sub == 1u) {
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            mark_operand_write(d.rm, d.op_size);
          } else {
            mark_operand_read(d.reg, d.op_size);
            if (mod == 3u) {
              mark_operand_read(d.rm, d.op_size);
              mark_operand_write(d.rm, d.op_size);
            }
          }
        } else if (sub == 2u || sub == 3u) {
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            mark_operand_write(d.reg, d.op_size);
          } else {
            mark_operand_read(d.reg, d.op_size);
            if (mod == 3u) mark_operand_read(d.rm, d.op_size);
            mark_operand_write(d.reg, d.op_size);
          }
        } else {
          mark_operand_read(0u, d.op_size);
          mark_operand_write(0u, d.op_size);
        }
      } else if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u ||
                 d.opcode == 0xc0u || d.opcode == 0xc1u ||
                 (d.opcode >= 0xd0u && d.opcode <= 0xd3u) ||
                 d.opcode == 0xffu) {
        if (d.opcode == 0xd2u || d.opcode == 0xd3u) {
          mark_reg_read(1u, abi_id, gpr_used, gpr_written, param_used, 8u);
        }
        if (mod == 3u) {
          mark_operand_read(d.rm, d.op_size);
          mark_operand_write(d.rm, d.op_size);
        }
      } else if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        if (grp == 6u || grp == 7u) {
          const uint8_t acc_width = d.op_size == 8u ? 16u : d.op_size;
          mark_operand_read(0u, acc_width);
          if (d.opcode == 0xf7u) {
            mark_operand_read(2u, d.op_size);
          }
          if (mod == 3u) mark_operand_read(d.rm, d.op_size);
          mark_operand_write(0u, acc_width);
          if (d.opcode == 0xf7u) {
            mark_reg_write(2u, gpr_used, gpr_written, d.op_size);
          }
        } else {
          if (mod == 3u) {
            mark_operand_read(d.rm, d.op_size);
            mark_operand_write(d.rm, d.op_size);
          }
        }
      }
      continue;
    }
  }

  // Harmonize call_arity[i] with callee_arities[c] so extern declarations and call sites always match.
  if (clean_mode) {
    for (uint32_t i = 0u; i < insn_count; ++i) {
      if (insns[i].is_raw || insns[i].d.kind != HEX_X86_KIND_CALL) continue;
      if ((insns[i].d.flags & HEX_X86_FLAG_HAS_TARGET) == 0u || insns[i].d.opcode != 0xe8u) continue;
      for (uint32_t c = 0u; c < callee_count; ++c) {
        if (callees[c] == insns[i].d.target && !callee_variadic[c] && callee_arities[c] != 0xffu) {
          if (call_arity[i] == 0xffu || call_arity[i] < callee_arities[c]) {
            call_arity[i] = callee_arities[c];
            static const uint8_t kSysVRegsH[6] = {7u, 6u, 2u, 1u, 8u, 9u};
            static const uint8_t kWin64RegsH[4] = {1u, 2u, 8u, 9u};
            const uint8_t* aregs = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? kWin64RegsH : kSysVRegsH;
            const uint32_t max_a = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;
            const uint32_t reg_ar = (call_arity[i] < max_a) ? static_cast<uint32_t>(call_arity[i]) : max_a;
            for (uint32_t p = 0u; p < reg_ar; ++p) {
              insn_gpr_gen[i] |= gpr_lanes(aregs[p]);
            }
          }
          break;
        }
      }
    }
  }

  // Exact CFG backward may-live-in fixed-point pass for GPR parameter inference.
  if (insn_count > 0u) {
    bool live_changed = true;
    for (uint32_t iter = 0u; live_changed && iter < 256u; ++iter) {
      live_changed = false;
      for (uint32_t i = insn_count; i-- > 0u;) {
        uint64_t live_out = 0u;
        const GeneralInsn& gi = insns[i];
        if (!gi.is_raw && !gi.is_trap) {
          const HexX86Decoded& d = gi.d;
          if (d.kind == HEX_X86_KIND_RET) {
            // Terminal: no successors.
          } else if (d.kind == HEX_X86_KIND_JMP) {
            if (target_idx[i] >= 0 && static_cast<uint32_t>(target_idx[i]) < insn_count) {
              live_out |= insn_live_in[static_cast<uint32_t>(target_idx[i])];
            } else if (const SwitchInfo* sw = find_switch_at(i)) {
              for (uint32_t sc = 0u; sc < sw->case_count; ++sc) {
                const int32_t ct = sw->case_tidx[sc];
                if (ct >= 0 && static_cast<uint32_t>(ct) < insn_count) {
                  live_out |= insn_live_in[static_cast<uint32_t>(ct)];
                }
              }
              if (sw->default_tidx >= 0 && static_cast<uint32_t>(sw->default_tidx) < insn_count) {
                live_out |= insn_live_in[static_cast<uint32_t>(sw->default_tidx)];
              }
            }
          } else if (d.kind == HEX_X86_KIND_JCC) {
            if (i + 1u < insn_count) live_out |= insn_live_in[i + 1u];
            if (target_idx[i] >= 0 && static_cast<uint32_t>(target_idx[i]) < insn_count) {
              live_out |= insn_live_in[static_cast<uint32_t>(target_idx[i])];
            }
          } else {
            if (i + 1u < insn_count) live_out |= insn_live_in[i + 1u];
          }
        } else if (gi.is_raw) {
          if (i + 1u < insn_count) live_out |= insn_live_in[i + 1u];
        }
        const uint64_t next_in = insn_gpr_gen[i] | (live_out & ~insn_gpr_kill[i]);
        if (next_in != insn_live_in[i]) {
          insn_live_in[i] = next_in;
          live_changed = true;
        }
      }
    }
    uint32_t cfg_param_used = 0u;
    const uint64_t entry_live = insn_live_in[0];
    for (uint8_t r = 0u; r < 16u; ++r) {
      if ((entry_live & gpr_lanes(r)) != 0u) {
        const int32_t pidx = abi_param_index(abi_id, r);
        if (pidx >= 0 && pidx < 6) {
          cfg_param_used |= (1u << static_cast<uint32_t>(pidx));
        }
      }
    }
    param_used = cfg_param_used;
  }

  // Preserve raw branch-target counts before structuring passes decrement label_refs.
  if (insn_count > 0u) {
    hex::mem_copy(orig_label_refs, label_refs, sizeof(uint16_t) * insn_count);
  }

  // Goto-reduction & structuring pass:
  // 1) Fallthrough jump deletion: `jmp/jcc L_next` immediately before `L_next:`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (!gi.is_raw &&
        (gi.d.kind == HEX_X86_KIND_JMP || gi.d.kind == HEX_X86_KIND_JCC) &&
        target_idx[i] == static_cast<int32_t>(i + 1u)) {
      skip_insn[i] = 1u;
      if (label_refs[i + 1u] > 0u) --label_refs[i + 1u];
    }
  }

  // 2) Inverted guard folding: `if (C) goto L_body; goto L_exit; L_body:` -> `if (!(C)) goto L_exit;`
  for (uint32_t i = 0u; i + 2u < insn_count; ++i) {
    if (skip_insn[i] || insns[i].is_raw || insns[i].d.kind != HEX_X86_KIND_JCC) continue;
    if (target_idx[i] != static_cast<int32_t>(i + 2u)) continue;
    if (skip_insn[i + 1u] || insns[i + 1u].is_raw || insns[i + 1u].d.kind != HEX_X86_KIND_JMP) continue;
    if (label_refs[i + 1u] != 0u || target_idx[i + 1u] < 0) continue;
    const int32_t exit_t = target_idx[i + 1u];
    if (exit_t == static_cast<int32_t>(i + 2u)) continue;
    if (label_refs[i + 2u] > 0u) --label_refs[i + 2u];
    target_idx[i] = exit_t;
    jcc_inverted[i] ^= 1u;
    skip_insn[i + 1u] = 1u;
  }

  // 2b) Bottom-tested loop rotation (clean_mode):
  if (clean_mode) {
    auto is_padding_nop = [&](uint32_t idx) -> bool {
      return insns[idx].d.kind == HEX_X86_KIND_NOP &&
             !insns[idx].is_leave && !insns[idx].is_xchg &&
             !insns[idx].is_trap && !insns[idx].is_raw;
    };
    for (uint32_t i_jcc = 0u; i_jcc < insn_count; ++i_jcc) {
      if (skip_insn[i_jcc] || insns[i_jcc].is_raw || insns[i_jcc].d.kind != HEX_X86_KIND_JCC) continue;
      const int32_t t_body_i = target_idx[i_jcc];
      if (t_body_i <= 0 || static_cast<uint32_t>(t_body_i) >= i_jcc) continue;
      const uint32_t t_body = static_cast<uint32_t>(t_body_i);
      uint32_t i_jmp = t_body;
      bool nop_gap_ok = true;
      while (i_jmp > 0u) {
        --i_jmp;
        if (!skip_insn[i_jmp] && !is_padding_nop(i_jmp)) break;
        if (label_refs[i_jmp] > 0u) { nop_gap_ok = false; break; }
      }
      if (!nop_gap_ok || skip_insn[i_jmp] || insns[i_jmp].is_raw || insns[i_jmp].d.kind != HEX_X86_KIND_JMP) continue;
      const int32_t t_cond_i = target_idx[i_jmp];
      if (t_cond_i <= static_cast<int32_t>(t_body) || static_cast<uint32_t>(t_cond_i) > i_jcc) continue;
      const uint32_t t_cond = static_cast<uint32_t>(t_cond_i);
      if ((i_jcc - t_cond) > 6u || (i_jcc - t_body) > 128u) continue;
      if (label_refs[t_body] != 1u || label_refs[t_cond] != 1u) continue;
      bool ok = true;
      for (uint32_t k = t_cond; k < i_jcc; ++k) {
        if (insns[k].is_raw || insns[k].d.kind == HEX_X86_KIND_JCC ||
            insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_RET) {
          ok = false; break;
        }
      }
      if (loop_is_for_inf[i_jmp]) ok = false;
      for (uint32_t k = t_cond; k <= i_jcc && ok; ++k) {
        if (loop_is_for_inf[k]) { ok = false; break; }
      }
      for (uint32_t k = t_body; k < t_cond && ok; ++k) {
        if (label_refs[k] > 0u && k != t_body) {
          for (uint32_t p = 0u; p < insn_count; ++p) {
            if (p >= t_body && p < t_cond) continue;
            if (!skip_insn[p] && target_idx[p] == static_cast<int32_t>(k)) { ok = false; break; }
          }
        }
        if (!skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_JMP)) {
          const int32_t tk = target_idx[k];
          if (tk >= static_cast<int32_t>(t_cond) && tk <= static_cast<int32_t>(i_jcc)) ok = false;
        }
      }
      if (!ok) continue;
      loop_is_for_inf[i_jmp] = 1u;
      loop_cond_start[i_jmp] = static_cast<int32_t>(t_cond);
      label_refs[t_body] = 0u;
      label_refs[t_cond] = 0u;
    }
  }

  const uint32_t max_loop_span = clean_mode ? 128u : 32u;
  const uint32_t max_if_span   = clean_mode ? 128u : 24u;
  const uint32_t max_skip_span = clean_mode ? 128u : 6u;

  // 3) Backward Jcc loops -> `do { ... } while (cond);` with loop `break;` & `continue;`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC) continue;
    const int32_t tidx = target_idx[i];
    if (tidx < 0) continue;
    const uint32_t t = static_cast<uint32_t>(tidx);
    if (t < i && (i - t) <= max_loop_span && label_refs[t] >= 1u &&
        do_open[t] == 0u && do_close[i] == 0u) {
      bool ok = true;
      uint32_t internal_to_latch = 0u;
      uint32_t internal_to_header = 0u;
      int32_t nest_do = 0;
      int32_t nest_if = 0;
      for (uint32_t k = t; k <= i; ++k) {
        if (!clean_mode) {
          if (if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
            ok = false;
            break;
          }
        } else {
          if (else_mid[k] && nest_if <= 0) { ok = false; break; }
          if (if_close[k]) {
            nest_if -= static_cast<int32_t>(if_close[k]);
            if (nest_if < 0) { ok = false; break; }
          }
          if (if_open[k]) ++nest_if;
          if (do_open[k]) ++nest_do;
          if (do_close[k]) {
            --nest_do;
            if (nest_do < 0) { ok = false; break; }
          }
        }
        if (k < i && !skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_JCC) &&
            target_idx[k] == static_cast<int32_t>(i)) {
          ++internal_to_latch;
        }
        if (k < i && !skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_JCC) &&
            target_idx[k] == static_cast<int32_t>(t)) {
          ++internal_to_header;
        }
      }
      if (nest_do != 0 || nest_if != 0) ok = false;
      if (internal_to_latch != label_refs[i]) ok = false;
      if (internal_to_header != 0u) ok = false;
      if (ok) {
        do_open[t] = 1u;
        do_close[i] = 1u;
        --label_refs[t];
        int32_t cur_do = 0;
        for (uint32_t k = t; k < i; ++k) {
          if (k > t && do_open[k]) ++cur_do;
          if (do_close[k] && cur_do > 0) --cur_do;
          if (cur_do != 0 || skip_insn[k] || insns[k].is_raw || loop_ctrl[k] != 0u) continue;
          if (insns[k].d.kind != HEX_X86_KIND_JMP && insns[k].d.kind != HEX_X86_KIND_JCC) continue;
          if (i + 1u < insn_count && target_idx[k] == static_cast<int32_t>(i + 1u)) {
            loop_ctrl[k] = 1u;  // break;
            if (label_refs[i + 1u] > 0u) --label_refs[i + 1u];
          } else if (target_idx[k] == static_cast<int32_t>(i)) {
            loop_ctrl[k] = 2u;  // continue;
            if (label_refs[i] > 0u) --label_refs[i];
          }
        }
      }
    }
  }

  // 3b) Rotated outer loop with guarded inner body (clean_mode):
  //   entry: JMP/JCC h_start
  //   b_start: <body (may contain balanced do-while)>
  //   b_latch: <step> <cmp> JCC exit_target
  //   h_start: <init/guard> JCC b_start; JMP b_latch
  if (clean_mode) {
    for (uint32_t h_end = 1u; h_end < insn_count; ++h_end) {
      if (skip_insn[h_end] || insns[h_end].is_raw || insns[h_end].d.kind != HEX_X86_KIND_JMP) continue;
      if (rot_loop_skip[h_end] || loop_is_for_inf[h_end] || loop_ctrl[h_end] != 0u) continue;
      const uint32_t h_jcc = h_end - 1u;
      if (skip_insn[h_jcc] || insns[h_jcc].is_raw || insns[h_jcc].d.kind != HEX_X86_KIND_JCC) continue;
      if (if_open[h_jcc] || do_close[h_jcc] || loop_ctrl[h_jcc] != 0u) continue;
      const int32_t b_start_i = target_idx[h_jcc];
      const int32_t b_latch_i = target_idx[h_end];
      if (b_start_i < 0 || b_latch_i <= b_start_i) continue;
      const uint32_t b_start = static_cast<uint32_t>(b_start_i);
      const uint32_t b_latch = static_cast<uint32_t>(b_latch_i);
      if (b_latch >= h_jcc) continue;
      if (label_refs[b_start] != 1u || label_refs[b_latch] != 1u) continue;
      // Locate h_start: scan backward from h_jcc until we hit a block boundary (branch/label).
      int32_t h_start_i = -1;
      for (int32_t k = static_cast<int32_t>(h_jcc); k > static_cast<int32_t>(b_latch); --k) {
        if (label_refs[k] == 1u) { h_start_i = k; break; }
        if (k != static_cast<int32_t>(h_jcc) &&
            !skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_RET)) {
          break;
        }
      }
      if (h_start_i <= static_cast<int32_t>(b_latch)) continue;
      const uint32_t h_start = static_cast<uint32_t>(h_start_i);
      if ((h_end - b_start) > max_loop_span) continue;
      // h_start - 1 must be a JCC exit check.
      const uint32_t exit_jcc = h_start - 1u;
      if (exit_jcc < b_latch || skip_insn[exit_jcc] || insns[exit_jcc].is_raw ||
          insns[exit_jcc].d.kind != HEX_X86_KIND_JCC || target_idx[exit_jcc] < 0) {
        continue;
      }
      // Find the unique entry jump targeting h_start from outside [b_start, h_end].
      int32_t entry_i = -1;
      uint32_t entry_cnt = 0u;
      for (uint32_t p = 0u; p < insn_count; ++p) {
        if (skip_insn[p] || insns[p].is_raw) continue;
        if ((insns[p].d.kind == HEX_X86_KIND_JMP || insns[p].d.kind == HEX_X86_KIND_JCC) &&
            target_idx[p] == static_cast<int32_t>(h_start)) {
          if (p >= b_start && p <= h_end) { entry_cnt = 99u; break; }
          entry_i = static_cast<int32_t>(p);
          ++entry_cnt;
        }
      }
      if (entry_cnt != 1u || entry_i < 0 || static_cast<uint32_t>(entry_i) >= b_start) continue;
      // Ensure [b_start, b_latch-1] is balanced (no escaping branches).
      bool ok = true;
      int32_t nd = 0;
      for (uint32_t k = b_start; k < b_latch; ++k) {
        if (rot_loop_skip[k] || if_open[k] || else_mid[k] || if_close[k] || loop_is_for_inf[k]) {
          ok = false; break;
        }
        if (do_open[k]) ++nd;
        if (do_close[k]) { --nd; if (nd < 0) { ok = false; break; } }
      }
      if (nd != 0) ok = false;
      for (uint32_t k = b_latch; k < exit_jcc && ok; ++k) {
        if (!skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_RET)) {
          ok = false;
        }
      }
      for (uint32_t k = h_start; k < h_jcc && ok; ++k) {
        if (!skip_insn[k] && !insns[k].is_raw &&
            (insns[k].d.kind == HEX_X86_KIND_JMP || insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_RET)) {
          ok = false;
        }
      }
      // Ensure no external jumps enter (b_start, h_end].
      for (uint32_t p = 0u; p < insn_count && ok; ++p) {
        if (p == static_cast<uint32_t>(entry_i) || (p >= b_start && p <= h_end)) continue;
        if (skip_insn[p] || insns[p].is_raw) continue;
        if (insns[p].d.kind == HEX_X86_KIND_JMP || insns[p].d.kind == HEX_X86_KIND_JCC) {
          const int32_t tk = target_idx[p];
          if (tk >= static_cast<int32_t>(b_start) && tk <= static_cast<int32_t>(h_end)) {
            ok = false;
          }
        }
      }
      if (!ok) continue;
      const uint32_t ei = static_cast<uint32_t>(entry_i);
      rot_b_start[ei] = static_cast<int32_t>(b_start);
      rot_b_latch[ei] = static_cast<int32_t>(b_latch);
      rot_h_start[ei] = static_cast<int32_t>(h_start);
      rot_h_end[ei] = static_cast<int32_t>(h_end);
      for (uint32_t k = b_start; k <= h_end; ++k) {
        rot_loop_skip[k] = 1u;
        if (do_close[k] && insns[k].d.kind == HEX_X86_KIND_JCC &&
            target_idx[k] >= 0 && static_cast<uint32_t>(target_idx[k]) < b_start) {
          do_open[target_idx[k]] = 0u;
          do_close[k] = 0u;
        }
      }
      label_refs[b_start] = 0u;
      label_refs[b_latch] = 0u;
      label_refs[h_start] = 0u;
    }
  }

  // 4) Forward `if-else` structuring:
  //    `if (C) goto L_else; <then> goto L_end; L_else: <else> L_end:`
  //    -> `if (!(C)) { <then> } else { <else> }`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC ||
        loop_ctrl[i] != 0u || if_open[i] || do_close[i]) {
      continue;
    }
    const int32_t t_else_i = target_idx[i];
    if (t_else_i <= static_cast<int32_t>(i + 1u)) continue;
    const uint32_t t_else = static_cast<uint32_t>(t_else_i);
    if (t_else >= insn_count || (t_else - i) > max_if_span || label_refs[t_else] != 1u) continue;
    const uint32_t j_end = t_else - 1u;
    if (j_end <= i || skip_insn[j_end] || insns[j_end].is_raw ||
        insns[j_end].d.kind != HEX_X86_KIND_JMP || loop_ctrl[j_end] != 0u) {
      continue;
    }
    const int32_t t_end_i = target_idx[j_end];
    if (t_end_i <= static_cast<int32_t>(t_else)) continue;
    const uint32_t t_end = static_cast<uint32_t>(t_end_i);
    if (t_end >= insn_count || (t_end - t_else) > max_if_span || label_refs[t_end] == 0u) continue;
    if (else_mid[t_else] || (!clean_mode && if_close[t_end]) || else_mid[t_end] || do_open[t_end] || do_close[j_end]) {
      continue;
    }
    bool ok = true;
    for (uint32_t k = i + 1u; k < t_end; ++k) {
      if (if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
        ok = false;
        break;
      }
      if (k != t_else && label_refs[k] > 0u) {
        ok = false;
        break;
      }
      if (k != j_end && !skip_insn[k] && !insns[k].is_raw &&
          (insns[k].d.kind == HEX_X86_KIND_JCC || insns[k].d.kind == HEX_X86_KIND_JMP)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      if_open[i] = 1u;
      skip_insn[j_end] = 1u;
      else_mid[t_else] = 1u;
      if (if_close[t_end] < 255u) ++if_close[t_end];
      label_refs[t_else] = 0u;
      --label_refs[t_end];
    }
  }

  // 5) Short forward Jcc skip -> `if (!cond) { ... }`
  for (uint32_t i = 0u; i < insn_count; ++i) {
    const GeneralInsn& gi = insns[i];
    if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC ||
        loop_ctrl[i] != 0u || if_open[i] || do_close[i]) {
      continue;
    }
    const int32_t tidx = target_idx[i];
    if (tidx < 0) continue;
    const uint32_t t = static_cast<uint32_t>(tidx);
    if (t > i + 1u && t <= i + max_skip_span && label_refs[t] == 1u &&
        (clean_mode || if_close[t] == 0u) && else_mid[t] == 0u && do_open[t] == 0u) {
      bool ok = true;
      for (uint32_t k = i + 1u; k < t; ++k) {
        if (label_refs[k] > 0u || if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
          ok = false;
          break;
        }
        if (!skip_insn[k] && !insns[k].is_raw) {
          if (insns[k].d.kind == HEX_X86_KIND_JCC) {
            ok = false;
            break;
          }
          if (insns[k].d.kind == HEX_X86_KIND_JMP) {
            bool jmp_to_ret = false;
            if (clean_mode && target_idx[k] >= 0) {
              uint32_t cnt = 0u;
              for (uint32_t ek = static_cast<uint32_t>(target_idx[k]); ek < insn_count && cnt < 4u; ++ek) {
                if (skip_insn[ek]) continue;
                ++cnt;
                if (!insns[ek].is_raw && !insns[ek].is_trap && insns[ek].d.kind == HEX_X86_KIND_RET) {
                  jmp_to_ret = true;
                  break;
                }
                if (insns[ek].d.kind == HEX_X86_KIND_JMP || insns[ek].d.kind == HEX_X86_KIND_JCC || insns[ek].d.kind == HEX_X86_KIND_CALL) {
                  break;
                }
              }
            }
            if (!jmp_to_ret) {
              ok = false;
              break;
            }
          }
        }
      }
      if (ok) {
        if_open[i] = 1u;
        if (if_close[t] < 255u) ++if_close[t];
        label_refs[t] = 0u;
      }
    }
  }

  // 5b) Early-return forward Jcc skip (clean_mode):
  //     `if (C) goto L_rest; <straight-line ending in ret or tail jmp>; L_rest:`
  //     -> `if (!(C)) { <straight-line ending in return> }`
  if (clean_mode) {
    for (uint32_t i = 0u; i < insn_count; ++i) {
      const GeneralInsn& gi = insns[i];
      if (skip_insn[i] || gi.is_raw || gi.d.kind != HEX_X86_KIND_JCC ||
          loop_ctrl[i] != 0u || if_open[i] || do_close[i]) {
        continue;
      }
      const int32_t tidx = target_idx[i];
      if (tidx < 0) continue;
      const uint32_t t = static_cast<uint32_t>(tidx);
      if (t <= i + 1u || t > i + max_skip_span || label_refs[t] == 0u ||
          else_mid[t] != 0u || do_open[t] != 0u) {
        continue;
      }
      int32_t last_k = -1;
      bool ok = true;
      for (uint32_t k = i + 1u; k < t; ++k) {
        if (if_open[k] || else_mid[k] || if_close[k] || do_open[k] || do_close[k]) {
          ok = false;
          break;
        }
        if (skip_insn[k] || insns[k].is_raw) continue;
        if (insns[k].d.kind == HEX_X86_KIND_JCC) { ok = false; break; }
        last_k = static_cast<int32_t>(k);
      }
      if (!ok || last_k < 0) continue;
      // Ensure no earlier JMP in [i+1, last_k) and last_k is RET or a forward tail JMP.
      for (uint32_t k = i + 1u; k < static_cast<uint32_t>(last_k); ++k) {
        if (!skip_insn[k] && !insns[k].is_raw && insns[k].d.kind == HEX_X86_KIND_JMP) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const GeneralInsn& lk = insns[last_k];
      const bool ends_ret = (!lk.is_leave && !lk.is_xchg && lk.d.kind == HEX_X86_KIND_RET);
      const bool ends_fwd_jmp = (!lk.is_leave && !lk.is_xchg && lk.d.kind == HEX_X86_KIND_JMP &&
                                 target_idx[last_k] >= static_cast<int32_t>(t));
      if (!ends_ret && !ends_fwd_jmp) continue;
      // Reject if any instruction outside [i, t) except earlier forward Jcc jumps into (i, t).
      // (When an earlier Jcc jumps directly to i+1 and i+1..t-1 is a short returning block,
      // wait to let the emitter inline it rather than emit a label inside an `if`.)
      bool clear_entry_label = false;
      for (uint32_t k = i + 1u; k < t && ok; ++k) {
        if (label_refs[k] > 0u) {
          if (k == i + 1u) {
            // Check whether [i+1, t) is a short returning epilogue that every incoming
            // JMP/JCC will inline via match_short_ret_epilogue_ex (no live goto target).
            uint32_t non_skip = 0u;
            bool has_call = false;
            for (uint32_t ek = i + 1u; ek < t; ++ek) {
              if (skip_insn[ek]) continue;
              ++non_skip;
              if (insns[ek].d.kind == HEX_X86_KIND_CALL) has_call = true;
              if ((fused_src_cmp[ek] >= 0 && fused_src_cmp[ek] < static_cast<int32_t>(i + 1u)) ||
                  (ek == i + 1u && insns[ek].d.kind == HEX_X86_KIND_JCC)) {
                has_call = true;
              }
            }
            bool short_ep = (!has_call && non_skip <= 8u && ends_ret);
            if (!short_ep && !has_call && non_skip <= 8u && ends_fwd_jmp && target_idx[last_k] >= 0) {
              uint32_t ep2 = static_cast<uint32_t>(target_idx[last_k]);
              uint32_t c2 = 0u;
              for (uint32_t ek = ep2; ek < insn_count && c2 < 8u; ++ek) {
                if (skip_insn[ek]) continue;
                ++c2;
                const GeneralInsn& gk = insns[ek];
                if (gk.is_raw || gk.is_trap) break;
                if (!gk.is_leave && !gk.is_xchg && gk.d.kind == HEX_X86_KIND_RET) { short_ep = true; break; }
                if (!gk.is_leave && !gk.is_xchg &&
                    (gk.d.kind == HEX_X86_KIND_JMP || gk.d.kind == HEX_X86_KIND_JCC || gk.d.kind == HEX_X86_KIND_CALL)) {
                  break;
                }
              }
            }
            if (short_ep) {
              // Ensure no switch arm or non-inlinable control transfer targets i+1.
              bool sw_hit = false;
              for (uint32_t si = 0u; si < switch_count && !sw_hit; ++si) {
                if (switches[si].default_tidx == static_cast<int32_t>(k)) sw_hit = true;
                for (uint32_t ci = 0u; ci < switches[si].case_count && !sw_hit; ++ci) {
                  if (switches[si].case_tidx[ci] == static_cast<int32_t>(k)) sw_hit = true;
                }
              }
              if (!sw_hit) {
                clear_entry_label = true;
                continue;
              }
            }
          }
          ok = false;
          break;
        }
      }
      if (ok && if_close[t] < 255u) {
        if_open[i] = 1u;
        ++if_close[t];
        --label_refs[t];
        if (clear_entry_label) label_refs[i + 1u] = 0u;
      }
    }
  }

  // Check whether any residual `goto` would be emitted after structuring passes 1..5.
  // In clean_mode, never discard structured blocks for __hex_state; use goto only for residual edges.
  bool use_state_machine = false;
  for (uint32_t i = 0u; !clean_mode && i < insn_count; ++i) {
    if (skip_insn[i]) continue;
    const GeneralInsn& gi = insns[i];
    if (gi.is_raw || gi.is_leave || gi.is_xchg) continue;
    const HexX86Decoded& d = gi.d;
    if (d.kind == HEX_X86_KIND_JMP) {
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu &&
          loop_ctrl[i] == 0u && target_idx[i] >= 0) {
        use_state_machine = true;
        break;
      }
    } else if (d.kind == HEX_X86_KIND_JCC) {
      if (!if_open[i] && !do_close[i] && loop_ctrl[i] == 0u && target_idx[i] >= 0) {
        use_state_machine = true;
        break;
      }
    }
  }

  uint32_t* idx_to_state = nullptr;
  if (use_state_machine) {
    // Reset structured-plan arrays and rebuild raw internal jump targets
    // for semantically exact C11 state-machine dispatch (0 gotos guaranteed).
    hex::mem_set(if_open, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(else_mid, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(if_close, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(do_open, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(do_close, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(loop_ctrl, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(skip_insn, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(jcc_inverted, 0, sizeof(uint8_t) * insn_count);
    hex::mem_set(label_refs, 0, sizeof(uint16_t) * insn_count);

    for (uint32_t i = 0u; i < insn_count; ++i) {
      target_idx[i] = -1;
      const GeneralInsn& gi = insns[i];
      if (gi.is_raw || gi.is_leave || gi.is_xchg) continue;
      const HexX86Decoded& d = gi.d;
      if ((d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
          (d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        const int32_t tidx = find_gen_insn_by_pc(insns, insn_count, d.target);
        if (tidx >= 0) {
          if (tidx == static_cast<int32_t>(i + 1u)) {
            skip_insn[i] = 1u;
          } else {
            target_idx[i] = tidx;
            if (label_refs[tidx] < 0xffffu) ++label_refs[tidx];
          }
        }
      }
    }

    idx_to_state = work_arena.alloc<uint32_t>(insn_count > 0u ? insn_count : 1u);
    if (!idx_to_state) return HEX_ERR_OOM;
    for (uint32_t i = 0u; i < insn_count; ++i) {
      idx_to_state[i] = 0xFFFFFFFFu;
    }
    if (insn_count > 0u) {
      idx_to_state[0] = 0u;
    }
    uint32_t next_state = 1u;
    for (uint32_t i = 1u; i < insn_count; ++i) {
      if (label_refs[i] > 0u) {
        idx_to_state[i] = next_state++;
      }
    }
  }

  // Direct Compare Fusion: fuse CMP/TEST + JCC/CMOVcc/SETcc (gap = 0..4 within same basic block,
  // skipping only non-flag-clobbering MOV/LEA/PUSH/POP/SSE-move/NOP instructions that do not
  // clobber registers/memory read by CMP/TEST) when no subsequent instruction reads flags.
  for (uint32_t i = 0u; i < insn_count; ++i) {
    fused_src_cmp[i] = -1;
  }
  for (uint32_t i = 0u; i + 1u < insn_count; ++i) {
    if (skip_insn[i]) continue;
    const GeneralInsn& gi_cmp = insns[i];
    if (gi_cmp.is_raw || gi_cmp.is_leave || gi_cmp.is_xchg ||
        gi_cmp.is_x87 || is_sse2_insn(gi_cmp.d) || is_bt_insn(gi_cmp.d) ||
        gi_cmp.d.kind != HEX_X86_KIND_CMP) {
      continue;
    }
    uint32_t cmp_read_gprs = 0u;
    bool cmp_reads_mem = false;
    cmp_read_info(gi_cmp.d, cmp_read_gprs, cmp_reads_mem);

    for (uint32_t gap = 0u; gap <= 4u; ++gap) {
      const uint32_t j = i + 1u + gap;
      if (j >= insn_count) break;
      if (orig_label_refs[j] != 0u) break;
      if (use_state_machine) {
        if (idx_to_state[j] != 0xFFFFFFFFu) break;
      } else {
        if (label_refs[j] != 0u || else_mid[j] != 0u ||
            if_close[j] != 0u || do_open[j] != 0u) {
          break;
        }
      }
      if (skip_insn[j]) continue;

      const GeneralInsn& gi_u = insns[j];
      const bool valid_u = (!gi_u.is_raw && !gi_u.is_leave && !gi_u.is_xchg);
      const bool is_jcc = valid_u && (gi_u.d.kind == HEX_X86_KIND_JCC);
      const bool is_cmov = valid_u && is_cmovcc_insn(gi_u.d);
      const bool is_set = valid_u && is_setcc_insn(gi_u.d);
      if (is_jcc || is_cmov || is_set) {
        if (fused_src_cmp[j] >= 0) break;
        uint8_t cc = 0u;
        if (is_jcc) {
          const uint8_t raw_cc = (gi_u.d.opcode == 0x0fu)
                                     ? static_cast<uint8_t>(gi_u.d.opcode2 & 0x0fu)
                                     : static_cast<uint8_t>(gi_u.d.opcode & 0x0fu);
          cc = jcc_inverted[j] ? static_cast<uint8_t>(raw_cc ^ 1u) : raw_cc;
        } else {
          cc = static_cast<uint8_t>(gi_u.d.opcode2 & 0x0fu);
        }
        if (!can_fuse_cc_for_cmp(gi_cmp.d.opcode, cc)) break;

        if (is_jcc) {
          const uint32_t fall_idx =
              (jcc_inverted[j] && j + 1u < insn_count && skip_insn[j + 1u]) ? (j + 2u) : (j + 1u);
          if (flags_possibly_read_from(insns, target_idx, insn_count, fall_idx)) break;
          if (target_idx[j] >= 0 &&
              flags_possibly_read_from(insns, target_idx, insn_count,
                                       static_cast<uint32_t>(target_idx[j]))) {
            break;
          }
        } else {
          if (flags_possibly_read_from(insns, target_idx, insn_count, j + 1u)) break;
        }
        fused_cmp[i] = 1u;
        fused_src_cmp[j] = static_cast<int32_t>(i);
        break;
      }

      if (!use_state_machine && (if_open[j] || do_close[j] || loop_ctrl[j] != 0u)) {
        break;
      }
      if (!is_safe_cmp_gap_insn(gi_u, cmp_read_gprs, cmp_reads_mem)) {
        break;
      }
    }
  }

  // Per-flag dataflow over the decoded CFG.
  //  * Backward liveness decides which flags each producer must materialize
  //    (sets_live_flags[i] holds the kFl* mask to emit).
  //  * Forward "maybe undefined" analysis rejects any reader that can observe a flag that
  //    is undefined (after DIV, MUL's ZF/SF/PF, OF after multi-bit shifts, a call, or the
  //    unknown caller state at entry): the emitted C would otherwise invent its value.
  uint8_t* fl_use = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_kill = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_def = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_undef = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_live_in = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_mu_in = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_reach = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  uint8_t* fl_cond = hex::arena_alloc_zeroed<uint8_t>(work_arena, insn_count);
  if (!fl_use || !fl_kill || !fl_def || !fl_undef || !fl_live_in || !fl_mu_in || !fl_reach ||
      !fl_cond) {
    return HEX_ERR_OOM;
  }
  // Successors: up to two per instruction (fall-through, direct in-function target).
  auto flag_succs = [&](uint32_t k, int32_t& s0, int32_t& s1) {
    s0 = -1;
    s1 = -1;
    const GeneralInsn& g = insns[k];
    if (g.is_trap) return;
    if (!g.is_raw && !g.is_xchg && !g.is_leave) {
      const uint8_t kd = g.d.kind;
      if (kd == HEX_X86_KIND_RET) return;
      if (kd == HEX_X86_KIND_JMP) {
        s0 = target_idx[k];
        return;
      }
      if (kd == HEX_X86_KIND_JCC) s1 = target_idx[k];
    }
    if (k + 1u < insn_count) s0 = static_cast<int32_t>(k + 1u);
  };
  for (uint32_t k = 0u; k < insn_count; ++k) {
    const FlagFx fx = flag_effects(insns[k], fused_src_cmp[k] >= 0);
    fl_use[k] = fx.use;
    if (!insns[k].is_raw && !insns[k].is_xchg && !insns[k].is_leave &&
        insns[k].d.kind == HEX_X86_KIND_JCC && target_idx[k] >= 0 &&
        static_cast<uint32_t>(target_idx[k]) == k + 1u) {
      fl_use[k] = 0u;  // both edges reach the same instruction: the condition is unobservable
    }
    fl_def[k] = fx.def;
    fl_undef[k] = fx.undef;
    fl_cond[k] = fx.cond ? 1u : 0u;
    fl_kill[k] = fx.cond ? 0u : static_cast<uint8_t>(fx.def | fx.undef);
  }
  for (bool changed = true; changed;) {
    changed = false;
    for (uint32_t rev = insn_count; rev > 0u; --rev) {
      const uint32_t k = rev - 1u;
      int32_t s0 = -1;
      int32_t s1 = -1;
      flag_succs(k, s0, s1);
      uint8_t out = 0u;
      if (s0 >= 0) out |= fl_live_in[s0];
      if (s1 >= 0) out |= fl_live_in[s1];
      sets_live_flags[k] = static_cast<uint8_t>(out & fl_def[k]);
      const uint8_t in = static_cast<uint8_t>(fl_use[k] | (out & ~fl_kill[k]));
      if (in != fl_live_in[k]) {
        fl_live_in[k] = in;
        changed = true;
      }
    }
  }
  if (insn_count > 0u) {
    fl_reach[0] = 1u;
    fl_mu_in[0] = kFlAll;
  }
  for (bool changed = true; changed;) {
    changed = false;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      if (!fl_reach[k]) continue;
      const uint8_t in = fl_mu_in[k];
      const uint8_t out = fl_cond[k]
                              ? static_cast<uint8_t>(in | fl_undef[k])
                              : static_cast<uint8_t>((in & ~fl_def[k]) | fl_undef[k]);
      int32_t s0 = -1;
      int32_t s1 = -1;
      flag_succs(k, s0, s1);
      const int32_t ss[2] = {s0, s1};
      for (uint32_t q = 0u; q < 2u; ++q) {
        if (ss[q] < 0) continue;
        const uint32_t t = static_cast<uint32_t>(ss[q]);
        const uint8_t merged = static_cast<uint8_t>(fl_mu_in[t] | out);
        if (!fl_reach[t] || merged != fl_mu_in[t]) {
          fl_reach[t] = 1u;
          fl_mu_in[t] = merged;
          changed = true;
        }
      }
    }
  }
  bool has_flag_state = false;
  for (uint32_t k = 0u; k < insn_count; ++k) {
    if (fl_reach[k] && (fl_use[k] & fl_mu_in[k]) != 0u) {
      // A reachable reader can observe an undefined / unknown flag.
      return HEX_ERR_UNSUPPORTED;
    }
    if (fl_use[k] != 0u || sets_live_flags[k] != 0u) has_flag_state = true;
  }
  const bool needs_hex_cmp = has_flag_state;
  (void)uses_flags;

  // Compute parameter count from param_used bitmask.
  uint32_t num_params = 0u;
  const uint32_t max_abi_params = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;
  for (uint32_t p = 0u; p < max_abi_params; ++p) {
    if ((param_used & (1u << p)) != 0u) num_params = p + 1u;
  }
  uint32_t num_xmm_params = 0u;
  if (clean_mode && uses_sse_fp && xmm_param_used != 0u) {
    const uint32_t max_xmm_p = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 8u;
    for (uint32_t xp = 0u; xp < max_xmm_p; ++xp) {
      if ((xmm_param_used & (1u << xp)) != 0u) num_xmm_params = xp + 1u;
    }
  }
  // Determine whether the function's return register is xmm0 (float/double) vs rax.
  // Skip induction-counter updates on rax (add/sub/inc/dec rax immediately followed by
  // cmp referencing rax and a conditional jump) so FP reductions returning xmm0 are not
  // misclassified as integer-returning functions.
  auto is_rax_loop_counter_update = [&](uint32_t k) -> bool {
    const HexX86Decoded& kd = insns[k].d;
    const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
    const uint8_t kext = static_cast<uint8_t>((kd.modrm >> 3u) & 7u);
    const bool is_add_sub_imm =
        (kd.opcode == 0x80u || kd.opcode == 0x81u || kd.opcode == 0x83u) &&
        kmod == 3u && kd.rm == 0u && (kext == 0u || kext == 5u);
    const bool is_inc_dec =
        (kd.opcode == 0xfeu || kd.opcode == 0xffu) &&
        kmod == 3u && kd.rm == 0u && (kext == 0u || kext == 1u);
    if (!is_add_sub_imm && !is_inc_dec) return false;
    uint32_t j = k + 1u;
    while (j < insn_count && insns[j].is_raw) ++j;
    if (j >= insn_count) return false;
    const HexX86Decoded& cd = insns[j].d;
    if (cd.kind != HEX_X86_KIND_CMP) return false;
    const uint8_t cmod = static_cast<uint8_t>((cd.modrm >> 6u) & 3u);
    const bool cmp_uses_rax =
        (cd.opcode == 0x3cu || cd.opcode == 0x3du || cd.opcode == 0xa8u || cd.opcode == 0xa9u) ||
        (cd.opcode >= 0x38u && cd.opcode <= 0x3bu && (cd.reg == 0u || (cmod == 3u && cd.rm == 0u))) ||
        ((cd.opcode == 0x80u || cd.opcode == 0x81u || cd.opcode == 0x83u) && cmod == 3u && cd.rm == 0u);
    if (!cmp_uses_rax) return false;
    uint32_t b = j + 1u;
    while (b < insn_count && insns[b].is_raw) ++b;
    return b < insn_count && insns[b].d.kind == HEX_X86_KIND_JCC;
  };
  uint8_t* ret_def = work_arena.alloc<uint8_t>(insn_count);
  uint8_t* ret_live_in = work_arena.alloc<uint8_t>(insn_count);
  if (ret_def && ret_live_in) {
    hex::mem_set(ret_def, 0, insn_count);
    hex::mem_set(ret_live_in, 0, insn_count);
  }
  for (uint32_t k = 0u; k < insn_count; ++k) {
    const GeneralInsn& gk = insns[k];
    if (gk.is_raw || gk.is_x87 || gk.is_leave || gk.is_flagop) continue;
    const HexX86Decoded& kd = gk.d;
    const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
    if (is_sse2_insn(kd)) {
      if ((kd.opcode2 == 0x2cu || kd.opcode2 == 0xc5u) && kd.reg == 0u) {
        last_rax_write = static_cast<int32_t>(k);
        if (ret_def) ret_def[k] = 1u;
      } else if (kd.opcode2 == 0x7eu && gk.is_f3_movq == 0u && kmod == 3u && kd.rm == 0u) {
        last_rax_write = static_cast<int32_t>(k);
        if (ret_def) ret_def[k] = 1u;
      } else if (kd.reg == 0u && kd.opcode2 != 0x2eu && kd.opcode2 != 0x2fu &&
                 kd.opcode2 != 0x11u && kd.opcode2 != 0x29u && kd.opcode2 != 0x7fu &&
                 kd.opcode2 != 0x13u && kd.opcode2 != 0x17u) {
        if (ret_def) ret_def[k] = 2u;
      }
      continue;
    }
    if (kd.kind == HEX_X86_KIND_CALL) {
      last_rax_write = static_cast<int32_t>(k);
      if (ret_def) ret_def[k] = 3u;
      continue;
    }
    bool writes_rax_k = false;
    if (kd.kind == HEX_X86_KIND_MOV || kd.kind == HEX_X86_KIND_MOVSX || kd.kind == HEX_X86_KIND_MOVZX ||
        kd.kind == HEX_X86_KIND_LEA || kd.kind == HEX_X86_KIND_ALU || kd.kind == HEX_X86_KIND_MUL) {
      if ((kd.opcode == 0xf6u || kd.opcode == 0xf7u) && (((kd.modrm >> 3u) & 7u) >= 4u)) {
        writes_rax_k = true;
      } else if (kd.opcode >= 0xb0u && kd.opcode <= 0xbfu) {
        if (phys_gpr_index(kd, kd.rm, kd.op_size) == 0u) writes_rax_k = true;
      } else if (kd.opcode == 0x89u || kd.opcode == 0x88u || kd.opcode == 0xc6u || kd.opcode == 0xc7u ||
                 kd.opcode == 0x80u || kd.opcode == 0x81u || kd.opcode == 0x83u ||
                 kd.opcode == 0xc0u || kd.opcode == 0xc1u || kd.opcode == 0xd0u || kd.opcode == 0xd1u ||
                 kd.opcode == 0xd2u || kd.opcode == 0xd3u || kd.opcode == 0xf6u || kd.opcode == 0xf7u ||
                 kd.opcode == 0xfeu || kd.opcode == 0xffu ||
                 (kd.opcode < 0x40u && (kd.opcode & 2u) == 0u)) {
        if (kmod == 3u && kd.rm == 0u && !is_rax_loop_counter_update(k)) {
          writes_rax_k = true;
        }
      } else if (kd.reg == 0u) {
        writes_rax_k = true;
      }
    } else if (is_cmovcc_insn(kd) && kd.reg == 0u) {
      writes_rax_k = true;
    } else if (is_setcc_insn(kd) && kmod == 3u && kd.rm == 0u) {
      writes_rax_k = true;
    }
    if (writes_rax_k) {
      last_rax_write = static_cast<int32_t>(k);
      if (ret_def) ret_def[k] = 1u;
    }
  }
  bool cfg_forces_rax_ret = false;
  if (ret_def && ret_live_in && insn_count > 0u) {
    for (bool changed = true; changed;) {
      changed = false;
      for (uint32_t k = 0u; k < insn_count; ++k) {
        if (!fl_reach[k]) continue;
        const uint8_t out = (ret_def[k] != 0u) ? ret_def[k] : ret_live_in[k];
        if (out == 0u) continue;
        int32_t s0 = -1;
        int32_t s1 = -1;
        flag_succs(k, s0, s1);
        const int32_t ss[2] = {s0, s1};
        for (uint32_t q = 0u; q < 2u; ++q) {
          if (ss[q] < 0) continue;
          const uint32_t t = static_cast<uint32_t>(ss[q]);
          const uint8_t merged = static_cast<uint8_t>(ret_live_in[t] | out);
          if (merged != ret_live_in[t]) {
            ret_live_in[t] = merged;
            changed = true;
          }
        }
      }
    }
    bool ret_has_rax = false;
    bool ret_has_xmm0 = false;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      if (!fl_reach[k] || insns[k].is_raw || insns[k].d.kind != HEX_X86_KIND_RET) continue;
      if ((ret_live_in[k] & 1u) != 0u) ret_has_rax = true;
      if ((ret_live_in[k] & 2u) != 0u) ret_has_xmm0 = true;
    }
    if (ret_has_rax && !ret_has_xmm0) cfg_forces_rax_ret = true;
  }
  bool ret_prefers_xmm0 = false;
  if (clean_mode && uses_sse_fp && xmm0_ret_width != 0u && !cfg_forces_rax_ret && !(last_xmm0_write > last_rax_write)) {
    auto insn_writes_xmm0_ret = [&](uint32_t k) -> bool {
      const GeneralInsn& gk = insns[k];
      if (gk.is_raw || gk.is_x87 || gk.is_leave || gk.is_flagop) return false;
      const HexX86Decoded& kd = gk.d;
      if (!is_sse2_insn(kd)) return false;
      const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
      if (kd.opcode2 == 0x2eu || kd.opcode2 == 0x2fu || kd.opcode2 == 0x2cu ||
          kd.opcode2 == 0xd7u || kd.opcode2 == 0x50u || kd.opcode2 == 0xc5u) {
        return false;
      }
      if (kd.opcode2 == 0x3au && (gk.sse_op3 == 0x14u || gk.sse_op3 == 0x15u || gk.sse_op3 == 0x16u)) {
        return false;
      }
      if (kd.opcode2 == 0x7eu && gk.is_f3_movq == 0u) return false;
      if (kd.opcode2 == 0x71u || kd.opcode2 == 0x72u || kd.opcode2 == 0x73u) return kd.rm == 0u;
      if (kd.opcode2 == 0x11u || kd.opcode2 == 0x29u || kd.opcode2 == 0x7fu ||
          kd.opcode2 == 0x13u || kd.opcode2 == 0x17u || kd.opcode2 == 0xd6u) {
        return kmod == 3u && kd.rm == 0u;
      }
      return kd.reg == 0u;
    };
    auto insn_writes_rax_ret = [&](uint32_t k) -> bool {
      const GeneralInsn& gk = insns[k];
      if (gk.is_raw || gk.is_x87 || gk.is_leave || gk.is_flagop) return false;
      const HexX86Decoded& kd = gk.d;
      const uint8_t kmod = static_cast<uint8_t>((kd.modrm >> 6u) & 3u);
      if (is_sse2_insn(kd)) {
        if ((kd.opcode2 == 0x2cu || kd.opcode2 == 0xc5u) && kd.reg == 0u) return true;
        return kd.opcode2 == 0x7eu && gk.is_f3_movq == 0u && kmod == 3u && kd.rm == 0u;
      }
      if (kd.kind == HEX_X86_KIND_CALL) return true;
      if (kd.kind == HEX_X86_KIND_MOV || kd.kind == HEX_X86_KIND_MOVSX || kd.kind == HEX_X86_KIND_MOVZX ||
          kd.kind == HEX_X86_KIND_LEA || kd.kind == HEX_X86_KIND_ALU || kd.kind == HEX_X86_KIND_MUL) {
        if ((kd.opcode == 0xf6u || kd.opcode == 0xf7u) && (((kd.modrm >> 3u) & 7u) >= 4u)) return true;
        if (kd.opcode >= 0xb0u && kd.opcode <= 0xbfu) return phys_gpr_index(kd, kd.rm, kd.op_size) == 0u;
        if (kd.opcode == 0x89u || kd.opcode == 0x88u || kd.opcode == 0xc6u || kd.opcode == 0xc7u ||
            kd.opcode == 0x80u || kd.opcode == 0x81u || kd.opcode == 0x83u ||
            kd.opcode == 0xc0u || kd.opcode == 0xc1u || kd.opcode == 0xd0u || kd.opcode == 0xd1u ||
            kd.opcode == 0xd2u || kd.opcode == 0xd3u || kd.opcode == 0xf6u || kd.opcode == 0xf7u ||
            kd.opcode == 0xfeu || kd.opcode == 0xffu ||
            (kd.opcode < 0x40u && (kd.opcode & 2u) == 0u)) {
          return kmod == 3u && kd.rm == 0u && !is_rax_loop_counter_update(k);
        }
        return kd.reg == 0u;
      }
      if (is_cmovcc_insn(kd) && kd.reg == 0u) return true;
      return is_setcc_insn(kd) && kmod == 3u && kd.rm == 0u;
    };
    uint32_t ret_sees_xmm0 = 0u;
    uint32_t ret_sees_rax = 0u;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      if (insns[k].d.kind != HEX_X86_KIND_RET) continue;
      for (int32_t j = static_cast<int32_t>(k) - 1; j >= 0; --j) {
        const uint32_t uj = static_cast<uint32_t>(j);
        const auto jk = insns[uj].d.kind;
        if (jk == HEX_X86_KIND_RET || jk == HEX_X86_KIND_JMP || jk == HEX_X86_KIND_JCC) break;
        if (insn_writes_xmm0_ret(uj)) { ++ret_sees_xmm0; break; }
        if (insn_writes_rax_ret(uj)) { ++ret_sees_rax; break; }
        if (label_refs[uj] > 0u) break;
      }
    }
    ret_prefers_xmm0 = (ret_sees_xmm0 > 0u && ret_sees_rax == 0u);
  }
  const bool returns_xmm_fp = clean_mode && uses_sse_fp && xmm0_ret_width != 0u &&
                              !cfg_forces_rax_ret && ((last_xmm0_write > last_rax_write) || ret_prefers_xmm0);
  const int64_t stack_arg_base_rsp = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 0x28 : 0x08;
  const int64_t stack_arg_base_rbp = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 0x30 : 0x10;
  constexpr uint32_t kMaxExtraStackParams = 10u;
  uint32_t stack_param_count = 0u;
  uint8_t stack_param_fp_width[kMaxExtraStackParams] = {};
  if (clean_mode && uses_stack) {
    int64_t cur_rsp_delta = 0;
    bool rsp_delta_valid = true;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      const HexX86Decoded& d = insns[k].d;
      if (insns[k].is_raw) continue;
      if (label_refs[k] > 0u) rsp_delta_valid = false;
      if (rsp_delta_valid) {
        if (d.kind == HEX_X86_KIND_PUSH) { cur_rsp_delta += 8; continue; }
        if (d.kind == HEX_X86_KIND_POP) { cur_rsp_delta -= 8; continue; }
        if (d.kind == HEX_X86_KIND_ALU && (d.opcode == 0x81u || d.opcode == 0x83u) &&
            ((d.modrm >> 6u) & 3u) == 3u && d.rm == 4u) {
          const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
          if (grp == 5u) { cur_rsp_delta += d.imm; continue; }
          if (grp == 0u) { cur_rsp_delta -= d.imm; continue; }
        }
        if (d.kind == HEX_X86_KIND_RET || d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) {
          rsp_delta_valid = false;
        } else {
          const uint8_t rmod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
          const bool writes_rsp =
              (d.kind == HEX_X86_KIND_LEA && d.reg == 4u) ||
              (d.kind == HEX_X86_KIND_MOV && ((d.opcode == 0x8bu && d.reg == 4u) ||
                                              (d.opcode == 0x89u && rmod == 3u && d.rm == 4u) ||
                                              (d.opcode >= 0xb8u && d.opcode <= 0xbfu && d.reg == 4u))) ||
              (d.kind == HEX_X86_KIND_ALU && ((rmod == 3u && d.rm == 4u) || d.reg == 4u));
          if (writes_rsp) rsp_delta_valid = false;
        }
      }
      const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
      if (mod == 3u) continue;
      bool is_sse_mem_fp = false;
      uint8_t sse_fp_w = 0u;
      if (is_sse2_insn(d)) {
        if (d.opcode2 == 0x10u || d.opcode2 == 0x2au || d.opcode2 == 0x2cu || d.opcode2 == 0x2eu ||
            d.opcode2 == 0x2fu || d.opcode2 == 0x51u || d.opcode2 == 0x58u || d.opcode2 == 0x59u ||
            d.opcode2 == 0x5au || d.opcode2 == 0x5cu || d.opcode2 == 0x5du || d.opcode2 == 0x5eu ||
            d.opcode2 == 0x5fu) {
          is_sse_mem_fp = true;
          sse_fp_w = (insns[k].sse_pfx == 3u) ? 32u : (insns[k].sse_pfx == 2u) ? 64u :
                     ((d.opcode2 == 0x2eu || d.opcode2 == 0x2fu)
                          ? ((insns[k].sse_pfx == 1u) ? 64u : 32u)
                          : 64u);
        }
      }
      if (!is_sse_mem_fp) {
        if (d.kind != HEX_X86_KIND_MOV && d.kind != HEX_X86_KIND_MOVSX &&
            d.kind != HEX_X86_KIND_MOVZX && d.kind != HEX_X86_KIND_ALU &&
            d.kind != HEX_X86_KIND_MUL) {
          continue;
        }
        const bool is_mem_src = (d.kind == HEX_X86_KIND_MOV) ? (d.opcode == 0x8bu) : true;
        if (!is_mem_src) continue;
      }
      if (d.index_reg != kRegNone) continue;
      uint32_t matched_slot = 0u;
      if (d.rm == 4u && rsp_delta_valid) {
        const int64_t eff_disp = d.disp - cur_rsp_delta;
        if (eff_disp >= stack_arg_base_rsp && ((eff_disp - stack_arg_base_rsp) % 8) == 0) {
          matched_slot = static_cast<uint32_t>((eff_disp - stack_arg_base_rsp) / 8) + 1u;
        }
      } else if (d.rm == 5u && d.disp >= stack_arg_base_rbp && ((d.disp - stack_arg_base_rbp) % 8) == 0) {
        matched_slot = static_cast<uint32_t>((d.disp - stack_arg_base_rbp) / 8) + 1u;
      }
      if (matched_slot > 0u && matched_slot <= kMaxExtraStackParams) {
        if (matched_slot > stack_param_count) stack_param_count = matched_slot;
        if (is_sse_mem_fp && sse_fp_w != 0u && stack_param_fp_width[matched_slot - 1u] == 0u) {
          stack_param_fp_width[matched_slot - 1u] = sse_fp_w;
        }
      }
    }
    if (stack_param_count > 0u) {
      num_params = max_abi_params + stack_param_count;
    }
  }

  // Sanitize function name.
  char func_name[256];
  const uint32_t func_name_out_len = sanitize_func_name(
      local_name, local_name_len, base_addr, func_name, sizeof(func_name));

  // Pass 2: Emit C11 text + linemap into x86_emit_arena().
  hex::Arena& emit_arena = x86_emit_arena();
  emit_arena.reset();
  char* text_mem = emit_arena.alloc<char>(kMaxGeneralTextCap);
  HexLineMapEntry* lm_mem = emit_arena.alloc<HexLineMapEntry>(kMaxGeneralLineMapCap);
  if (!text_mem || !lm_mem) {
    clear_x86_last_output();
    return HEX_ERR_OOM;
  }
  text_mem[0] = '\0';

  GenTextBuf tb{text_mem, kMaxGeneralTextCap, 0u, 1u, false, lm_mem, kMaxGeneralLineMapCap, 0u};

  // Self-contained C11 fixed-width typedef prelude.
  tb.put_str(
      "typedef __UINT8_TYPE__ uint8;\n"
      "typedef __INT8_TYPE__ int8;\n"
      "typedef __UINT16_TYPE__ uint16;\n"
      "typedef __INT16_TYPE__ int16;\n"
      "typedef __UINT32_TYPE__ uint32;\n"
      "typedef __INT32_TYPE__ int32;\n"
      "typedef __UINT64_TYPE__ uint64;\n"
      "typedef __INT64_TYPE__ int64;\n"
      "typedef __UINT8_TYPE__ uint8_t;\n"
      "typedef __UINTPTR_TYPE__ uintptr_t;\n");
  {
    bool uses_fs = false;
    bool uses_gs = false;
    for (uint32_t k = 0u; k < insn_count; ++k) {
      if (insns[k].is_raw) continue;
      if ((insns[k].d.flags & kGenFlagSegFs) != 0u) uses_fs = true;
      if ((insns[k].d.flags & kGenFlagSegGs) != 0u) uses_gs = true;
    }
    if (uses_fs) tb.put_str("uint64 __hex_fs_base(void);\n");
    if (uses_gs) tb.put_str("uint64 __hex_gs_base(void);\n");
  }
  if (uses_sse_fp) {
    tb.put_str(
        "static inline float __hex_u64_to_f32(uint64 v) { uint32 b = (uint32)v; float f; __builtin_memcpy(&f, &b, 4); return f; }\n"
        "static inline uint64 __hex_f32_to_u64(float f) { uint32 b = 0; __builtin_memcpy(&b, &f, 4); return (uint64)b; }\n"
        "static inline double __hex_u64_to_f64(uint64 v) { double d; __builtin_memcpy(&d, &v, 8); return d; }\n"
        "static inline uint64 __hex_f64_to_u64(double d) { uint64 b = 0; __builtin_memcpy(&b, &d, 8); return b; }\n");
  }

  // REG-X87-CONVERT (test_x86_64_isa_exec_oracle_native.cpp): m80 is ten
  // bytes even on ABIs padding long double to 16. Reject incompatible layouts.
  if (uses_x87_m80) {
    tb.put_str("#if __LDBL_MANT_DIG__ != 64 || __LDBL_MAX_EXP__ != 16384 || __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__\n"
               "#error x87 m80 requires little-endian extended-precision long double\n"
               "#endif\n");
  }
  if (uses_x87_integer_store) {
    // REG-X87-CONVERT: FISTP(1.75) = 2 at reset, FISTTP(1.75) = 1.
    // Truncate only inside the representable interval. Keep the adjustment
    // in extended precision so rounding INT64_MAX + 0.5 never overflows C.
    tb.put_str(R"c(static inline uint64 __hex_fist(long double x, uint16 cw, unsigned bits, unsigned truncate) {
    uint64 indefinite = 1ULL << (bits - 1);
    long double limit = (long double)indefinite;
    if (x > -limit - 1.0L && x < limit) {
        int64 n = (int64)x;
        long double r = n, f = x - r;
        unsigned rc = truncate ? 3u : ((cw >> 10) & 3u);
        if (rc == 0) {
            long double a = __builtin_fabsl(f);
            if (a > 0.5L || (a == 0.5L && (n & 1))) r += f < 0 ? -1 : 1;
        } else if (rc == 1 && f < 0) r -= 1;
        else if (rc == 2 && f > 0) r += 1;
        if (r >= -limit && r < limit) return (uint64)(int64)r;
    }
    if (!(cw & 1)) __builtin_trap();
    return indefinite;
}
)c");
  }

  // External RIP-relative globals. Only the code bytes are input here, so the data at these
  // addresses is unknown: declare them extern (storage lives in the image) instead of
  // inventing a zero initializer. The WASM bridge may replace a declaration with the value it
  // reads from the binary.
  if (global_count > 0u) {
    tb.put_str("/* RIP-relative data: defined by the binary image; value not assumed. */\n");
  }
  auto emit_rodata_array = [&](const char* name_ptr, uint32_t name_len, uint64_t addr, const X86CtxRodata* grd) {
    uint32_t nq = grd->len / 8u;
    if (nq > 32u) nq = 32u;
    if (nq == 0u) nq = 1u;
    bool has_str_ptr = false;
    if (grd->len >= 8u) {
      for (uint32_t qi = 0u; qi < nq; ++qi) {
        uint64_t val = 0ULL;
        for (uint32_t bi = 0u; bi < 8u; ++bi) {
          val |= (static_cast<uint64_t>(grd->data[qi * 8u + bi]) << (bi * 8u));
        }
        const X86CtxString* pstr = (val >= 0x10000ULL) ? find_ctx_string(val) : nullptr;
        if (pstr != nullptr && !ctx_string_is_likely_table(val, pstr)) {
          has_str_ptr = true;
          break;
        }
      }
    }
    tb.put_str(has_str_ptr ? "static const uintptr_t " : "static const uint64 ");
    if (name_ptr != nullptr && name_len > 0u) {
      tb.put_bytes(name_ptr, name_len);
    } else {
      tb.put_str("global_");
      tb.put_u64_hex(addr, true);
    }
    if (nq == 1u) {
      uint64_t val = 0ULL;
      const uint32_t nb = (grd->len < 8u) ? grd->len : 8u;
      for (uint32_t bi = 0u; bi < nb; ++bi) val |= (static_cast<uint64_t>(grd->data[bi]) << (bi * 8u));
      const X86CtxString* pstr = (has_str_ptr && val >= 0x10000ULL) ? find_ctx_string(val) : nullptr;
      if (pstr != nullptr && !ctx_string_is_likely_table(val, pstr)) {
        tb.put_str(" = (uintptr_t)");
        put_c_escaped_string(tb, pstr->data, pstr->len);
        tb.put_str(";\n");
      } else {
        tb.put_str(" = 0x");
        tb.put_u64_hex(val, true);
        tb.put_str("ULL;\n");
      }
    } else {
      tb.put_char('[');
      tb.put_u64_dec(nq);
      tb.put_str("] = { ");
      for (uint32_t qi = 0u; qi < nq; ++qi) {
        if (qi > 0u) tb.put_str(", ");
        uint64_t val = 0ULL;
        for (uint32_t bi = 0u; bi < 8u; ++bi) {
          val |= (static_cast<uint64_t>(grd->data[qi * 8u + bi]) << (bi * 8u));
        }
        const X86CtxString* pstr = (has_str_ptr && val >= 0x10000ULL) ? find_ctx_string(val) : nullptr;
        if (pstr != nullptr && !ctx_string_is_likely_table(val, pstr)) {
          tb.put_str("(uintptr_t)");
          put_c_escaped_string(tb, pstr->data, pstr->len);
        } else {
          if (has_str_ptr) tb.put_str("(uintptr_t)");
          tb.put_str("0x");
          tb.put_u64_hex(val, true);
          tb.put_str("ULL");
        }
      }
      tb.put_str(" };\n");
    }
  };
  for (uint32_t g = 0u; g < global_count; ++g) {
    const X86CtxSymbol* gsym = clean_mode ? find_ctx_symbol(globals[g]) : nullptr;
    if (gsym != nullptr && (gsym->flags & HEX_X86_SYM_FLAG_DATA) != 0u) {
      tb.put_str("extern uint64 ");
      tb.put_bytes(gsym->name, gsym->name_len);
      tb.put_str(";\nstatic void *const got_");
      tb.put_u64_hex(globals[g], true);
      // R_X86_64_64 is S + A in bytes, including negative addends.
      tb.put_str(gsym->addend ? " = (void *)((uintptr_t)&" : " = (void *)&");
      tb.put_bytes(gsym->name, gsym->name_len);
      if (gsym->addend) {
        const uint64_t bits = static_cast<uint64_t>(gsym->addend);
        tb.put_str(gsym->addend < 0 ? " - 0x" : " + 0x");
        tb.put_u64_hex(gsym->addend < 0 ? 0ull - bits : bits, true);
        tb.put_str("ULL)");
      }
      tb.put_str(";\n");
    } else if (gsym != nullptr && (gsym->flags & HEX_X86_SYM_FLAG_RODATA) != 0u) {
      const X86CtxRodata* grd = find_ctx_rodata(globals[g]);
      if (grd != nullptr && grd->len >= 1u) {
        emit_rodata_array(gsym->name, gsym->name_len, globals[g], grd);
      } else {
        tb.put_str("extern uint64 ");
        tb.put_bytes(gsym->name, gsym->name_len);
        tb.put_str(";\n");
      }
    } else if (gsym != nullptr) {
      tb.put_str("extern uint64 ");
      tb.put_bytes(gsym->name, gsym->name_len);
      tb.put_str(";\n");
    } else if (clean_mode) {
      const X86CtxRodata* grd = find_ctx_rodata(globals[g]);
      if (grd != nullptr && grd->len >= 1u) {
        emit_rodata_array(nullptr, 0u, globals[g], grd);
      } else {
        tb.put_str("extern uint64 global_");
        tb.put_u64_hex(globals[g], true);
        tb.put_str(";\n");
      }
    } else {
      tb.put_str("extern uint64 global_");
      tb.put_u64_hex(globals[g], true);
      tb.put_str(";\n");
    }
  }

  char self_sub[32];
  format_sub_name(base_addr, self_sub, sizeof(self_sub));
  const bool is_self_sub = str_eq(func_name, self_sub);

  // External callee prototypes.
  if (callee_count > 0u) {
    if (!clean_mode) {
      tb.put_str(
          "#ifndef __HEX_ANY_ARGS\n"
          "#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L\n"
          "#define __HEX_ANY_ARGS ...\n"
          "#else\n"
          "#define __HEX_ANY_ARGS\n"
          "#endif\n"
          "#endif\n");
    }
    for (uint32_t c = 0u; c < callee_count; ++c) {
      if (callees[c] == base_addr && (clean_mode || is_self_sub)) continue;
      const X86CtxSymbol* csym = clean_mode ? find_ctx_symbol(callees[c]) : nullptr;
      if (csym != nullptr && (csym->flags & HEX_X86_SYM_FLAG_SELF) != 0u) continue;
      if (clean_mode) {
        tb.put_str("extern uint64 ");
        if (csym != nullptr) {
          tb.put_bytes(csym->name, csym->name_len);
        } else {
          tb.put_str("sub_");
          tb.put_u64_hex(callees[c], true);
        }
        tb.put_char('(');
        if (callee_variadic[c]) {
          tb.put_str(callee_variadic[c] == 2u ? "uint64 a1, uint64 a2, ..." : "uint64 a1, ...");
        } else {
          const uint32_t ar = (callee_arities[c] == 0xffu) ? 4u : static_cast<uint32_t>(callee_arities[c]);
          if (ar == 0u) {
            tb.put_str("void");
          } else {
            for (uint32_t p = 0u; p < ar; ++p) {
              if (p > 0u) tb.put_str(", ");
              tb.put_str("uint64 a");
              tb.put_u64_dec(p + 1u);
            }
          }
        }
        tb.put_str(");\n");
      } else {
        tb.put_str("uint64 sub_");
        tb.put_u64_hex(callees[c], true);
        tb.put_str("(__HEX_ANY_ARGS);\n");
      }
    }
  }

  const bool is_main_fn = str_eq(func_name, "main");
  const bool is_win64_positional =
      (abi_id == HEX_X86_ABI_MICROSOFT_X64 && clean_mode && !is_main_fn);
  const uint32_t win64_reg_params = (num_params < 4u) ? num_params : 4u;
  const uint32_t win64_reg_slots =
      is_win64_positional
          ? ((stack_param_count > 0u)
                 ? 4u
                 : ((num_xmm_params > win64_reg_params) ? num_xmm_params : win64_reg_params))
          : 0u;
  auto is_win64_fp_slot = [&](uint32_t slot) -> bool {
    return is_win64_positional && slot < 4u &&
           ((xmm_param_used & (1u << slot)) != 0u) &&
           ((param_used & (1u << slot)) == 0u);
  };

  // Function signature.
  tb.record_line(base_addr);
  if (is_main_fn) {
    tb.put_str("int ");
  } else if (returns_xmm_fp) {
    tb.put_str(xmm0_ret_width == 32u ? "float " : "double ");
  } else {
    tb.put_str("uint64 ");
  }
  tb.put_bytes(func_name, func_name_out_len);
  tb.put_char('(');
  if (num_params == 0u && num_xmm_params == 0u && stack_param_count == 0u) {
    tb.put_str("void");
  } else if (is_main_fn) {
    if (num_params <= 2u) {
      tb.put_str("int a1, char **a2");
    } else {
      tb.put_str("int a1, char **a2, char **a3");
    }
  } else if (is_win64_positional) {
    uint32_t sig_emitted = 0u;
    for (uint32_t s = 0u; s < win64_reg_slots; ++s) {
      if (sig_emitted++ > 0u) tb.put_str(", ");
      if (is_win64_fp_slot(s)) {
        tb.put_str(xmm_param_width[s] == 32u ? "float fa" : "double fa");
      } else {
        tb.put_str("uint64 a");
      }
      tb.put_u64_dec(s + 1u);
    }
    for (uint32_t sp_i = 0u; sp_i < stack_param_count; ++sp_i) {
      if (sig_emitted++ > 0u) tb.put_str(", ");
      if (stack_param_fp_width[sp_i] != 0u) {
        tb.put_str(stack_param_fp_width[sp_i] == 32u ? "float fa" : "double fa");
      } else {
        tb.put_str("uint64 a");
      }
      tb.put_u64_dec(4u + sp_i + 1u);
    }
  } else {
    uint32_t sig_emitted = 0u;
    for (uint32_t p = 0u; p < num_params; ++p) {
      if (sig_emitted++ > 0u) tb.put_str(", ");
      tb.put_str("uint64 a");
      tb.put_u64_dec(p + 1u);
    }
    for (uint32_t xp = 0u; xp < num_xmm_params; ++xp) {
      if (sig_emitted++ > 0u) tb.put_str(", ");
      tb.put_str(xmm_param_width[xp] == 32u ? "float fa" : "double fa");
      tb.put_u64_dec(xp + 1u);
    }
  }
  tb.put_str(")\n{\n");

  // Local declarations (recorded for post-body dead local declaration pruning).
  if (uses_stack) {
    gpr_used |= (1u << 4u);
  }
  {
    static const uint8_t kSysVParams[6] = {7u, 6u, 2u, 1u, 8u, 9u};
    static const uint8_t kWin64Params[4] = {1u, 2u, 8u, 9u};
    const uint32_t max_p = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? 4u : 6u;
    const uint32_t cnt = (num_params < max_p) ? num_params : max_p;
    for (uint32_t p_i = 0u; p_i < cnt; ++p_i) {
      if (is_win64_fp_slot(p_i)) continue;
      const uint8_t preg = (abi_id == HEX_X86_ABI_MICROSOFT_X64) ? kWin64Params[p_i] : kSysVParams[p_i];
      gpr_used |= (1u << preg);
    }
  }
  if (abi_id != HEX_X86_ABI_MICROSOFT_X64 && callee_count > 0u && ((gpr_used & (1u << 9u)) != 0u)) {
    gpr_used |= (1u << 8u);
  }
  auto emit_local_decls = [&](GenTextBuf& dst, bool keep_stack, uint32_t keep_cmp,
                              uint32_t keep_gpr_mask, uint32_t keep_xmm_mask) {
    bool emitted_decl = false;
    if (keep_stack) {
      dst.put_str(clean_mode ? "    uint8_t local_frame[4096];\n"
                             : "    static uint8_t __hex_stack[4096];\n");
      emitted_decl = true;
    }
    if (any_switch_snapshot) {
      dst.put_str("    uint32 __hex_sw_idx = 0;\n");
      emitted_decl = true;
    }
    if (keep_cmp != 0u) {
      // One line: `uint64 <operands>; uint8 <flags>;` with only the names in use.
      dst.put_str("   ");
      bool first = true;
      for (uint32_t fv = 0u; fv < 3u; ++fv) {
        if ((keep_cmp & (1u << fv)) == 0u) continue;
        dst.put_str(first ? " uint64 " : ", ");
        dst.put_str(kFlagVarNames[fv]);
        dst.put_str(" = 0");
        first = false;
      }
      if (!first) dst.put_char(';');
      first = true;
      for (uint32_t fv = 3u; fv < kNumFlagVars; ++fv) {
        if ((keep_cmp & (1u << fv)) == 0u) continue;
        dst.put_str(first ? " uint8 " : ", ");
        dst.put_str(kFlagVarNames[fv]);
        dst.put_str(" = 0");
        first = false;
      }
      if (!first) dst.put_char(';');
      dst.put_char('\n');
      emitted_decl = true;
    }
    uint8_t zero_gprs[16];
    uint32_t zero_gpr_count = 0u;
    for (uint32_t r = 0u; r < 16u; ++r) {
      if ((gpr_used & (1u << r)) == 0u) continue;
      if (r == 4u && uses_stack) {
        if ((keep_gpr_mask & (1u << 4u)) != 0u) {
          dst.put_str(clean_mode ? "    uint64 rsp = (uint64)(uintptr_t)(local_frame + sizeof(local_frame) - 256);\n"
                                 : "    uint64 rsp = (uint64)(uintptr_t)(__hex_stack + sizeof(__hex_stack) - 64);\n");
          if (stack_param_count > 0u && !is_main_fn) {
            for (uint32_t sp_i = 0u; sp_i < stack_param_count; ++sp_i) {
              const int64_t off_s = stack_arg_base_rsp + static_cast<int64_t>(sp_i) * 8;
              dst.put_str("    *(uint64*)(uintptr_t)(rsp + ");
              dst.put_u64_dec(static_cast<uint64_t>(off_s));
              if (is_win64_positional && stack_param_fp_width[sp_i] != 0u) {
                dst.put_str(stack_param_fp_width[sp_i] == 32u ? ") = __hex_f32_to_u64(fa"
                                                              : ") = __hex_f64_to_u64(fa");
                dst.put_u64_dec(max_abi_params + sp_i + 1u);
                dst.put_str(");\n");
              } else {
                dst.put_str(") = a");
                dst.put_u64_dec(max_abi_params + sp_i + 1u);
                dst.put_str(";\n");
              }
            }
          }
          emitted_decl = true;
        }
      } else if (r == 5u && uses_stack) {
        if ((keep_gpr_mask & (1u << 5u)) != 0u) {
          dst.put_str("    uint64 rbp = rsp;\n");
          emitted_decl = true;
        }
      } else {
        const int32_t pidx = abi_param_index(abi_id, static_cast<uint8_t>(r));
        if (pidx >= 0 && static_cast<uint32_t>(pidx) < num_params &&
            !(is_win64_positional && is_win64_fp_slot(static_cast<uint32_t>(pidx)))) {
          if (is_main_fn) {
            if (pidx == 0) {
              dst.put_str("    uint64 ");
              dst.put_gpr(static_cast<uint8_t>(r));
              dst.put_str(" = (uint64)(int64)a1;\n");
              emitted_decl = true;
            } else if (pidx == 1) {
              dst.put_str("    uint64 ");
              dst.put_gpr(static_cast<uint8_t>(r));
              dst.put_str(" = (uint64)(uintptr_t)a2;\n");
              emitted_decl = true;
            } else if (pidx == 2) {
              dst.put_str("    uint64 ");
              dst.put_gpr(static_cast<uint8_t>(r));
              dst.put_str(" = (uint64)(uintptr_t)a3;\n");
              emitted_decl = true;
            } else if ((keep_gpr_mask & (1u << r)) != 0u) {
              zero_gprs[zero_gpr_count++] = static_cast<uint8_t>(r);
            }
          } else {
            dst.put_str("    uint64 ");
            dst.put_gpr(static_cast<uint8_t>(r));
            dst.put_str(" = a");
            dst.put_u64_dec(static_cast<uint32_t>(pidx) + 1u);
            dst.put_str(";\n");
            emitted_decl = true;
          }
        } else if ((keep_gpr_mask & (1u << r)) != 0u) {
          zero_gprs[zero_gpr_count++] = static_cast<uint8_t>(r);
        }
      }
    }
    for (uint32_t zi = 0u; zi < zero_gpr_count; zi += 4u) {
      dst.put_str("    uint64 ");
      const uint32_t end = (zi + 4u < zero_gpr_count) ? (zi + 4u) : zero_gpr_count;
      for (uint32_t k = zi; k < end; ++k) {
        if (k > zi) dst.put_str(", ");
        dst.put_gpr(zero_gprs[k]);
        dst.put_str(" = 0");
      }
      dst.put_str(";\n");
      emitted_decl = true;
    }
    uint8_t zero_xmms[16];
    uint32_t zero_xmm_count = 0u;
    for (uint32_t x = 0u; x < 16u; ++x) {
      if ((xmm_used & (1u << x)) == 0u) continue;
      const bool is_xmm_param =
          !is_main_fn && (is_win64_positional ? (x < win64_reg_slots && is_win64_fp_slot(x))
                                              : (x < num_xmm_params));
      if (is_xmm_param) {
        dst.put_str("    uint64 ");
        dst.put_xmm(static_cast<uint8_t>(x));
        dst.put_str(xmm_param_width[x] == 32u ? " = __hex_f32_to_u64(fa" : " = __hex_f64_to_u64(fa");
        dst.put_u64_dec(x + 1u);
        dst.put_str(");\n");
        if (uses_xmm_128) {
          dst.put_str("    uint64 ");
          dst.put_xmm_hi(static_cast<uint8_t>(x));
          dst.put_str(" = 0;\n");
        }
        emitted_decl = true;
        continue;
      }
      if ((keep_xmm_mask & (1u << x)) == 0u) continue;
      zero_xmms[zero_xmm_count++] = static_cast<uint8_t>(x);
    }
    if (uses_x87) {
      dst.put_str("    long double __x87_st[8] = {0}; int __x87_sp = 0; uint16 __x87_cw = 0x037fu;\n");
      emitted_decl = true;
    }
    for (uint32_t xi = 0u; xi < zero_xmm_count; xi += 4u) {
      dst.put_str("    uint64 ");
      const uint32_t end = (xi + 4u < zero_xmm_count) ? (xi + 4u) : zero_xmm_count;
      for (uint32_t k = xi; k < end; ++k) {
        if (k > xi) dst.put_str(", ");
        dst.put_xmm(zero_xmms[k]);
        dst.put_str(" = 0");
        if (uses_xmm_128) {
          dst.put_str(", ");
          dst.put_xmm_hi(zero_xmms[k]);
          dst.put_str(" = 0");
        }
      }
      dst.put_str(";\n");
      emitted_decl = true;
    }
    if (is_main_fn && num_params == 1u) {
      dst.put_str("    (void)a2;\n");
      emitted_decl = true;
    }
    if (use_state_machine) {
      dst.put_str("    unsigned int __hex_state = 0u;\n");
      emitted_decl = true;
    }
    if (emitted_decl) {
      dst.put_char('\n');
    }
  };

  const uint32_t decl_start_off = tb.len;
  const uint32_t decl_start_line = tb.line_no;
  emit_local_decls(tb, uses_stack, needs_hex_cmp ? ((1u << kNumFlagVars) - 1u) : 0u, gpr_used, xmm_used);
  const uint32_t body_start_off = tb.len;
  const uint32_t body_start_line = tb.line_no;

  // Emit body statements.
  uint32_t indent = 1u;
  uint32_t open_ifs = 0u;
  uint32_t open_dos = 0u;
  bool last_was_return = false;
  bool prev_terminated = false;
  bool truncated_body = false;
  uint32_t truncated_at = insn_count;

  if (use_state_machine) {
    tb.put_str("    while (__hex_state != 0xFFFFFFFFu) {\n");
    tb.put_str("        switch (__hex_state) {\n");
    tb.put_str("        case 0u: /* entry 0x");
    tb.put_u64_hex(base_addr, true);
    tb.put_str(" */\n");
    indent = 3u;
  }

  auto match_short_ret_epilogue_ex = [&](auto& self_m, uint32_t ep, uint32_t& out_len, uint32_t& out_tail_ep, uint32_t& out_tail_len, uint32_t depth) -> bool {
    if (!clean_mode || use_state_machine || ep >= insn_count || depth > 1u) return false;
    out_tail_ep = 0xFFFFFFFFu;
    out_tail_len = 0u;
    uint32_t count = 0u;
    uint32_t call_count = 0u;
    for (uint32_t k = ep; k < insn_count && count < 8u; ++k) {
      if (skip_insn[k]) continue;
      const GeneralInsn& gk = insns[k];
      if (gk.is_raw || gk.is_trap) return false;
      if (fused_src_cmp[k] >= 0 && static_cast<uint32_t>(fused_src_cmp[k]) < ep) return false;
      if (fl_use[k] != 0u && k == ep) return false;
      ++count;
      if (!gk.is_leave && !gk.is_xchg && gk.d.kind == HEX_X86_KIND_RET) {
        out_len = (k - ep) + 1u;
        return true;
      }
      if (!gk.is_leave && !gk.is_xchg && gk.d.kind == HEX_X86_KIND_JCC) {
        return false;
      }
      if (!gk.is_leave && !gk.is_xchg && gk.d.kind == HEX_X86_KIND_JMP) {
        if (depth == 0u && (gk.d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && gk.d.opcode != 0xffu &&
            loop_ctrl[k] == 0u && target_idx[k] >= 0) {
          const uint32_t t_ep = static_cast<uint32_t>(target_idx[k]);
          if (t_ep != ep) {
            uint32_t t_len = 0u, d1 = 0xFFFFFFFFu, d2 = 0u;
            if (self_m(self_m, t_ep, t_len, d1, d2, depth + 1u)) {
              out_len = (k - ep);  // exclude the tail JMP itself
              out_tail_ep = t_ep;
              out_tail_len = t_len;
              return true;
            }
          }
        }
        return false;
      }
      if (!gk.is_leave && !gk.is_xchg && gk.d.kind == HEX_X86_KIND_CALL) {
        ++call_count;
        if (call_count > 1u) return false;
      }
    }
    return false;
  };
  auto match_short_ret_epilogue = [&](uint32_t ep, uint32_t& out_len) -> bool {
    uint32_t tail_ep = 0xFFFFFFFFu, tail_len = 0u;
    return match_short_ret_epilogue_ex(match_short_ret_epilogue_ex, ep, out_len, tail_ep, tail_len, 0u);
  };

  auto emit_insn_body = [&](auto& self, uint32_t i, uint32_t& indent, bool allow_inline) -> HexStatus {
    for (uint32_t __once = 0u; __once < 1u; ++__once) {
    const GeneralInsn& gi = insns[i];
    const HexX86Decoded& d = gi.d;

    if (gi.is_raw) {
      tb.record_line(d.pc);
      tb.put_indent(indent);
      if (gi.is_trap) {
        tb.put_str(gi.raw_byte == 0xccu ? "__builtin_trap(); /* int3 */\n"
                   : gi.raw_byte == 0xf4u ? "__builtin_trap(); /* hlt */\n"
                                          : "__builtin_trap(); /* ud2 */\n");
      } else {
        // Unreachable: the decode loop never creates non-trap raw entries.
        clear_x86_last_output();
        return HEX_ERR_UNSUPPORTED;
      }
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_leave) {
      tb.record_line(d.pc);
      tb.put_indent(indent);
      tb.put_str("rsp = rbp; rbp = *(uint64*)(uintptr_t)rsp; rsp += 8;\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_xchg) {
      tb.record_line(d.pc);
      tb.put_indent(indent);
      // 32-bit xchg reads the low 32 bits and zero-extends both results (SDM: XCHG).
      const bool xchg32 = (d.op_size == 32u);
      tb.put_str("{ uint64 __t = ");
      if (xchg32) tb.put_str("(uint32)");
      tb.put_gpr(d.reg);
      tb.put_str("; ");
      tb.put_gpr(d.reg);
      tb.put_str(" = ");
      if (xchg32) tb.put_str("(uint32)");
      tb.put_gpr(d.rm);
      tb.put_str("; ");
      tb.put_gpr(d.rm);
      tb.put_str(" = ");
      if (xchg32) tb.put_str("(uint32)");
      tb.put_str("__t; }\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_flagop) {
      if ((sets_live_flags[i] & kFlCF) != 0u) {
        tb.put_indent(indent);
        tb.put_str(d.opcode == 0xf9u ? "__hex_cf = 1;\n"
                   : d.opcode == 0xf8u ? "__hex_cf = 0;\n"
                                       : "__hex_cf = (uint8)(__hex_cf ^ 1U);\n");
      } else if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
      }
      last_was_return = false;
      continue;
    }

    if (gi.is_popcnt) {
      // SDM POPCNT: dest = number of set bits in src (16-bit dest merges, 32-bit zero-extends);
      // ZF = (src == 0); CF, OF, SF, PF (and AF) are cleared.
      const uint8_t pw = d.op_size;
      const uint8_t live = sets_live_flags[i];
      tb.record_line(d.pc);
      tb.put_indent(indent);
      tb.put_str("{ uint64 __s = (uint64)(");
      emit_rm_read(tb, d, pw, globals, global_count);
      tb.put_str("); ");
      emit_gpr_write_prefix(tb, d.reg, pw);
      tb.put_str("(uint64)__builtin_popcountll(__s)");
      if (pw == 8u || pw == 16u || pw == 32u) {
        tb.put_str(");");
      } else {
        tb.put_str(";");
      }
      if ((live & kFlZF) != 0u) tb.put_str(" __hex_zf = (uint8)(__s == 0);");
      if ((live & kFlCF) != 0u) tb.put_str(" __hex_cf = 0;");
      if ((live & kFlOF) != 0u) tb.put_str(" __hex_of = 0;");
      if ((live & kFlSF) != 0u) tb.put_str(" __hex_sf = 0;");
      if ((live & kFlPF) != 0u) tb.put_str(" __hex_pf = 0;");
      tb.put_str(" }\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_bswap) {
      // SDM BSWAP: reverse the byte order; the 32-bit form zero-extends. No flags change.
      tb.record_line(d.pc);
      tb.put_indent(indent);
      tb.put_gpr(d.rm);
      if (d.op_size == 64u) {
        tb.put_str(" = (uint64)__builtin_bswap64(");
        tb.put_gpr(d.rm);
        tb.put_str(");\n");
      } else {
        tb.put_str(" = (uint64)__builtin_bswap32((uint32)");
        tb.put_gpr(d.rm);
        tb.put_str(");\n");
      }
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (gi.is_strop) {
      // MOVS / STOS with DF = 0 (the SysV and Win64 ABIs require DF clear at entry, and CLD/STD
      // are not decoded, so DF cannot change inside the function). Each element is copied with
      // memmove/memcpy, so overlapping REP MOVS keeps the element-by-element hardware result.
      const bool is_movs = (d.opcode == 0xa4u || d.opcode == 0xa5u);
      const uint32_t n = static_cast<uint32_t>(d.op_size) / 8u;
      tb.record_line(d.pc);
      tb.put_indent(indent);
      if (gi.strop_rep) tb.put_str("while (rcx != 0) { ");
      if (is_movs) {
        tb.put_str("__builtin_memmove((void*)(uintptr_t)rdi, (const void*)(uintptr_t)rsi, ");
        tb.put_u64_dec(n);
        tb.put_str("); rsi += ");
        tb.put_u64_dec(n);
        tb.put_str("; ");
      } else {
        tb.put_str("{ uint");
        tb.put_u64_dec(d.op_size);
        tb.put_str(" __v = (uint");
        tb.put_u64_dec(d.op_size);
        tb.put_str(")rax; __builtin_memcpy((void*)(uintptr_t)rdi, &__v, ");
        tb.put_u64_dec(n);
        tb.put_str("); } ");
      }
      tb.put_str("rdi += ");
      tb.put_u64_dec(n);
      tb.put_str(";");
      if (gi.strop_rep) tb.put_str(" rcx -= 1; }");
      tb.put_str("\n");
      last_was_return = false;
      prev_terminated = false;
      continue;
    }

    if (d.kind == HEX_X86_KIND_NOP) {
      if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
        last_was_return = false;
      }
      continue;
    }

    const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
    const uint8_t w = (d.op_size == 8u || d.op_size == 16u || d.op_size == 32u || d.op_size == 64u)
                          ? d.op_size
                          : 64u;

    tb.record_line(d.pc);
    prev_terminated = false;

    // RET
    if (d.kind == HEX_X86_KIND_RET) {
      tb.put_indent(indent);
      if (is_main_fn) {
        tb.put_str("return (int)rax;\n");
      } else if (returns_xmm_fp) {
        tb.put_str(xmm0_ret_width == 32u ? "return __hex_u64_to_f32(xmm0);\n"
                                         : "return __hex_u64_to_f64(xmm0);\n");
      } else {
        tb.put_str("return rax;\n");
      }
      last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
      prev_terminated = true;
      continue;
    }

    // PUSH
    if (d.kind == HEX_X86_KIND_PUSH) {
      const bool push16 = (d.op_size == 16u);
      const bool has_imm = (d.flags & HEX_X86_FLAG_HAS_IMM) != 0u;
      const bool has_mem = (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u;
      const uint8_t pw = push16 ? 16u : 64u;
      tb.put_indent(indent);
      // The operand is read before rsp is decremented: `push rsp` stores the old rsp, and
      // `push [rsp + x]` addresses memory with the old rsp (SDM: PUSH).
      if (push16 || (!has_imm && (has_mem || d.rm == 4u))) {
        tb.put_str(push16 ? "{ uint16 __v = " : "{ uint64 __v = ");
        if (has_imm) {
          tb.put_imm_u64(mask_imm_by_size(d.imm, pw));
        } else if (has_mem) {
          emit_rm_read(tb, d, pw, globals, global_count);
        } else {
          emit_gpr_read(tb, d.rm, pw);
        }
        tb.put_str(push16 ? "; rsp -= 2; *(uint16*)(uintptr_t)rsp = __v; }\n"
                          : "; rsp -= 8; *(uint64*)(uintptr_t)rsp = __v; }\n");
        last_was_return = false;
        continue;
      }
      tb.put_str("rsp -= 8; *(uint64*)(uintptr_t)rsp = ");
      if (has_imm) {
        tb.put_imm_u64(static_cast<uint64_t>(d.imm));
      } else if (has_mem) {
        emit_rm_read(tb, d, 64u, globals, global_count);
      } else if (d.rm < 16u) {
        tb.put_gpr(d.rm);
      } else {
        tb.put_str("0");
      }
      tb.put_str(";\n");
      last_was_return = false;
      continue;
    }

    // POP
    if (d.kind == HEX_X86_KIND_POP) {
      const bool pop16 = (d.op_size == 16u);
      tb.put_indent(indent);
      if (d.rm == 4u) {
        // pop rsp: the loaded value becomes rsp; the +8 increment is overwritten (SDM: POP ESP).
        tb.put_str(pop16 ? "rsp = (rsp & ~0xFFFFULL) | *(uint16*)(uintptr_t)rsp;\n"
                         : "rsp = *(uint64*)(uintptr_t)rsp;\n");
      } else {
        if (d.rm < 16u) {
          tb.put_gpr(d.rm);
          if (pop16) {
            tb.put_str(" = (");
            tb.put_gpr(d.rm);
            tb.put_str(" & ~0xFFFFULL) | *(uint16*)(uintptr_t)rsp; ");
          } else {
            tb.put_str(" = *(uint64*)(uintptr_t)rsp; ");
          }
        }
        tb.put_str(pop16 ? "rsp += 2;\n" : "rsp += 8;\n");
      }
      last_was_return = false;
      continue;
    }

    // CALL
    if (d.kind == HEX_X86_KIND_CALL) {
      tb.put_indent(indent);
      const bool direct_rel = ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode == 0xe8u);
      const X86CtxSymbol* iat_sym = (clean_mode && !direct_rel && (d.flags & HEX_X86_FLAG_RIP_REL) != 0u)
                                        ? find_ctx_symbol(d.target)
                                        : nullptr;
      if (direct_rel || iat_sym != nullptr) {
        const X86CtxSymbol* csym = clean_mode ? find_ctx_symbol(d.target) : nullptr;
        const bool is_self_call = (d.target == base_addr && (clean_mode || is_self_sub)) || (csym != nullptr && (csym->flags & HEX_X86_SYM_FLAG_SELF) != 0u);
        if (is_self_call || contains_u64(callees, callee_count, d.target)) {
          tb.put_str("rax = ");
          if (is_self_call) {
            tb.put_bytes(func_name, func_name_out_len);
          } else if (csym != nullptr) {
            tb.put_bytes(csym->name, csym->name_len);
          } else {
            tb.put_str("sub_");
            tb.put_u64_hex(d.target, true);
          }
          tb.put_char('(');
          if (is_self_call) {
            emit_abi_exact_args(tb, abi_id, num_params);
          } else if (call_arity[i] != 0xffu) {
            emit_abi_exact_args(tb, abi_id, call_arity[i], call_stack_arg_w32[i]);
          } else {
            emit_abi_call_args(tb, abi_id, true, gpr_used);
          }
          tb.put_str(");\n");
        } else {
          tb.put_str("rax = ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x");
          tb.put_u64_hex(d.target, true);
          tb.put_str("ULL)(");
          emit_abi_call_args(tb, abi_id, false, gpr_used);
          tb.put_str(");\n");
        }
      } else {
        const uint32_t iar = (clean_mode && call_arity[i] != 0xffu) ? static_cast<uint32_t>(call_arity[i]) : 4u;
        tb.put_str("rax = ((uint64 (*)(");
        if (iar == 0u) {
          tb.put_str("void");
        } else {
          for (uint32_t p = 0u; p < iar; ++p) {
            if (p > 0u) tb.put_str(", ");
            tb.put_str("uint64");
          }
        }
        tb.put_str("))(uintptr_t)(");
        if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
          emit_rm_read(tb, d, 64u, globals, global_count);
        } else {
          tb.put_str("0");
        }
        tb.put_str("))(");
        if (clean_mode && call_arity[i] != 0xffu) {
          emit_abi_exact_args(tb, abi_id, call_arity[i], call_stack_arg_w32[i]);
        } else {
          emit_abi_call_args(tb, abi_id, false, gpr_used);
        }
        tb.put_str(");\n");
      }
      last_was_return = false;
      continue;
    }

    // JMP
    if (d.kind == HEX_X86_KIND_JMP) {
      tb.put_indent(indent);
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        if (!use_state_machine && loop_ctrl[i] == 1u) {
          tb.put_str("break;\n");
          last_was_return = false;
        } else if (!use_state_machine && loop_ctrl[i] == 2u) {
          tb.put_str("continue;\n");
          last_was_return = false;
        } else if (target_idx[i] >= 0) {
          if (use_state_machine) {
            tb.put_str("__hex_state = ");
            tb.put_u64_dec(idx_to_state[target_idx[i]]);
            tb.put_str("u; break;\n");
            prev_terminated = true;
          } else {
            uint32_t ep_len = 0u, tail_ep = 0xFFFFFFFFu, tail_len = 0u;
            if (allow_inline && match_short_ret_epilogue_ex(match_short_ret_epilogue_ex, static_cast<uint32_t>(target_idx[i]), ep_len, tail_ep, tail_len, 0u)) {
              for (uint32_t ek = static_cast<uint32_t>(target_idx[i]); ek < static_cast<uint32_t>(target_idx[i]) + ep_len; ++ek) {
                if (skip_insn[ek] || (fused_cmp[ek] && sets_live_flags[ek] == 0u)) continue;
                uint32_t sub_ind = indent;
                HexStatus est = self(self, ek, sub_ind, false);
                if (est != HEX_OK) return est;
              }
              if (tail_ep != 0xFFFFFFFFu) {
                for (uint32_t ek = tail_ep; ek < tail_ep + tail_len; ++ek) {
                  if (skip_insn[ek] || (fused_cmp[ek] && sets_live_flags[ek] == 0u)) continue;
                  uint32_t sub_ind = indent;
                  HexStatus est = self(self, ek, sub_ind, false);
                  if (est != HEX_OK) return est;
                }
              }
              last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
              prev_terminated = true;
              continue;
            } else {
              int32_t dest = target_idx[i];
              for (uint32_t hops = 0u; hops < 8u && dest >= 0; ++hops) {
                const auto& td = insns[dest].d;
                if (td.kind == HEX_X86_KIND_JMP &&
                    (td.flags & HEX_X86_FLAG_HAS_TARGET) != 0u &&
                    td.opcode != 0xffu &&
                    target_idx[dest] >= 0 &&
                    target_idx[dest] != dest &&
                    label_refs[target_idx[dest]] > 0u) {
                  dest = target_idx[dest];
                } else {
                  break;
                }
              }
              tb.put_str("goto loc_");
              tb.put_u64_hex(insns[dest].d.pc, true);
              tb.put_str(";\n");
            }
          }
          last_was_return = false;
        } else {
          const X86CtxSymbol* csym = clean_mode ? find_ctx_symbol(d.target) : nullptr;
          const bool is_self_call = (d.target == base_addr && (clean_mode || is_self_sub)) || (csym != nullptr && (csym->flags & HEX_X86_SYM_FLAG_SELF) != 0u);
          if (is_self_call || contains_u64(callees, callee_count, d.target)) {
            tb.put_str(is_main_fn ? "return (int)" : "return ");
            if (is_self_call) {
              tb.put_bytes(func_name, func_name_out_len);
            } else if (csym != nullptr) {
              tb.put_bytes(csym->name, csym->name_len);
            } else {
              tb.put_str("sub_");
              tb.put_u64_hex(d.target, true);
            }
            tb.put_char('(');
            if (is_self_call) {
              emit_abi_exact_args(tb, abi_id, num_params);
            } else if (call_arity[i] != 0xffu) {
              emit_abi_exact_args(tb, abi_id, call_arity[i], call_stack_arg_w32[i]);
            } else {
              emit_abi_call_args(tb, abi_id, true, gpr_used);
            }
            tb.put_str(");\n");
          } else {
            tb.put_str(is_main_fn ? "return (int)((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x"
                                  : "return ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x");
            tb.put_u64_hex(d.target, true);
            tb.put_str("ULL)(");
            emit_abi_call_args(tb, abi_id, false, gpr_used);
            tb.put_str(");\n");
          }
          last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
          prev_terminated = true;
        }
      } else if (const SwitchInfo* sw = find_switch_at(i)) {
        bool inlined_sw = false;
        if (allow_inline && clean_mode && !use_state_machine && sw->case_count > 0u && sw->case_count <= 16u && !tb.overflow && tb.len + 8192u < tb.cap) {
          uint32_t starts[65];
          uint32_t n_starts = 0u;
          bool valid_sw = true;
          auto push_u = [&](int32_t tidx) -> bool {
            if (tidx <= static_cast<int32_t>(i) || static_cast<uint32_t>(tidx) >= insn_count) return false;
            const uint32_t u = static_cast<uint32_t>(tidx);
            for (uint32_t j = 0u; j < n_starts; ++j) if (starts[j] == u) return true;
            if (n_starts >= 65u) return false;
            starts[n_starts++] = u;
            return true;
          };
          for (uint32_t c = 0u; c < sw->case_count && valid_sw; ++c) valid_sw = push_u(sw->case_tidx[c]);
          if (valid_sw && sw->default_tidx >= 0) valid_sw = push_u(sw->default_tidx);
          for (uint32_t a = 1u; a < n_starts; ++a) {
            uint32_t v = starts[a], b = a;
            while (b > 0u && starts[b - 1u] > v) { starts[b] = starts[b - 1u]; --b; }
            starts[b] = v;
          }
          uint32_t arm_end[65];
          for (uint32_t j = 0u; j < n_starts && valid_sw; ++j) {
            const uint32_t s = starts[j];
            uint32_t e = insn_count;
            uint32_t scan_if_depth = 0u;
            uint32_t scan_do_depth = 0u;
            for (uint32_t k = s; k < insn_count; ++k) {
              if (k > s && scan_if_depth == 0u && scan_do_depth == 0u) {
                bool hit = false;
                for (uint32_t q = 0u; q < n_starts; ++q) if (starts[q] == k) { hit = true; break; }
                if (hit) { e = k; break; }
              }
              if (if_close[k]) {
                if (scan_if_depth < if_close[k]) { valid_sw = false; break; }
                scan_if_depth -= if_close[k];
              }
              if (if_open[k]) ++scan_if_depth;
              if (do_open[k]) ++scan_do_depth;
              if (do_close[k]) {
                if (scan_do_depth == 0u) { valid_sw = false; break; }
                --scan_do_depth;
              }
              if (scan_if_depth == 0u && scan_do_depth == 0u &&
                  !skip_insn[k] && !insns[k].is_raw && !insns[k].is_leave && !insns[k].is_xchg) {
                if (insns[k].d.kind == HEX_X86_KIND_RET) { e = k + 1u; break; }
                if (insns[k].d.kind == HEX_X86_KIND_JMP) {
                  uint32_t ep_tmp = 0u;
                  if (target_idx[k] < 0 || match_short_ret_epilogue(static_cast<uint32_t>(target_idx[k]), ep_tmp)) {
                    e = k + 1u; break;
                  }
                }
              }
            }
            if (!valid_sw || e <= s || (e - s) > 48u) { valid_sw = false; break; }
            const uint32_t last_k = e - 1u;
            if (insns[last_k].is_raw || (insns[last_k].d.kind != HEX_X86_KIND_RET && insns[last_k].d.kind != HEX_X86_KIND_JMP)) {
              valid_sw = false; break;
            }
            uint32_t arm_if_depth = 0u;
            uint32_t arm_do_depth = 0u;
            for (uint32_t k = s; k < e && valid_sw; ++k) {
              if (loop_is_for_inf[k]) { valid_sw = false; break; }
              if (if_close[k]) {
                if (arm_if_depth < if_close[k]) { valid_sw = false; break; }
                arm_if_depth -= if_close[k];
              }
              if (else_mid[k] && arm_if_depth == 0u) { valid_sw = false; break; }
              if (if_open[k]) ++arm_if_depth;
              if (do_open[k]) ++arm_do_depth;
              if (do_close[k]) {
                if (arm_do_depth == 0u) { valid_sw = false; break; }
                --arm_do_depth;
              }
            }
            if (arm_if_depth != 0u || arm_do_depth != 0u) { valid_sw = false; break; }
            for (uint32_t k = s + 1u; k < e && valid_sw; ++k) {
              uint32_t ep_tmp = 0u;
              if (label_refs[k] > 0u && !match_short_ret_epilogue(k, ep_tmp)) {
                for (uint32_t p = 0u; p < insn_count; ++p) {
                  if (p >= s && p < e) continue;
                  if (!skip_insn[p] && target_idx[p] == static_cast<int32_t>(k)) { valid_sw = false; break; }
                }
              }
            }
            arm_end[j] = e;
          }
          if (valid_sw) {
            uint32_t total_arm_insns = 0u;
            for (uint32_t c = 0u; c < sw->case_count; ++c) {
              for (uint32_t j = 0u; j < n_starts; ++j) if (starts[j] == static_cast<uint32_t>(sw->case_tidx[c])) total_arm_insns += (arm_end[j] - starts[j]);
            }
            if (total_arm_insns > 256u) valid_sw = false;
          }
          if (valid_sw) {
            tb.put_str("switch ((uint32)(");
            if (switch_idx_is_clobbered(*sw)) tb.put_str("__hex_sw_idx");
            else emit_switch_index_expr(tb, *sw);
            tb.put_str(")) {\n");
            auto emit_arm = [&](uint32_t s) -> HexStatus {
              uint32_t e = s;
              for (uint32_t j = 0u; j < n_starts; ++j) if (starts[j] == s) { e = arm_end[j]; break; }
              tb.put_indent(indent);
              tb.put_str("{\n");
              const uint32_t saved_open_ifs = open_ifs;
              const uint32_t saved_open_dos = open_dos;
              const uint32_t saved_indent = indent;
              const bool saved_last_ret = last_was_return;
              open_ifs = 0u;
              open_dos = 0u;
              indent = saved_indent + 1u;
              for (uint32_t k = s; k < e; ++k) {
                if (else_mid[k] && open_ifs > 0u) {
                  tb.put_indent(indent - 1u);
                  tb.put_str("} else {\n");
                  last_was_return = false;
                }
                uint8_t closes = if_close[k];
                while (closes > 0u && open_ifs > 0u) {
                  --closes;
                  --open_ifs;
                  --indent;
                  tb.put_indent(indent);
                  tb.put_str("}\n");
                  last_was_return = false;
                }
                if (do_open[k]) {
                  tb.put_indent(indent);
                  tb.put_str("do {\n");
                  ++open_dos;
                  ++indent;
                  last_was_return = false;
                }
                if (skip_insn[k] || (fused_cmp[k] && sets_live_flags[k] == 0u)) continue;
                if (tb.overflow || tb.len + 2048u >= tb.cap) return HEX_ERR_OOM;
                HexStatus ast = self(self, k, indent, true);
                if (ast != HEX_OK) return ast;
              }
              while (open_ifs > 0u) {
                --open_ifs;
                --indent;
                tb.put_indent(indent);
                tb.put_str("}\n");
              }
              open_ifs = saved_open_ifs;
              open_dos = saved_open_dos;
              indent = saved_indent;
              last_was_return = saved_last_ret;
              tb.put_indent(indent);
              tb.put_str("}\n");
              return HEX_OK;
            };
            for (uint32_t c = 0u; c < sw->case_count; ++c) {
              tb.put_indent(indent);
              tb.put_str("case ");
              tb.put_u64_dec(c);
              tb.put_str("u:\n");
              HexStatus ast = emit_arm(static_cast<uint32_t>(sw->case_tidx[c]));
              if (ast != HEX_OK) return ast;
            }
            if (sw->default_tidx >= 0) {
              tb.put_indent(indent);
              tb.put_str("default:\n");
              HexStatus ast = emit_arm(static_cast<uint32_t>(sw->default_tidx));
              if (ast != HEX_OK) return ast;
            } else if (sw->default_va != 0ULL) {
              tb.put_indent(indent);
              const X86CtxSymbol* dsym = clean_mode ? find_ctx_symbol(sw->default_va) : nullptr;
              tb.put_str("default: return ");
              if (dsym != nullptr) tb.put_bytes(dsym->name, dsym->name_len);
              else { tb.put_str("sub_"); tb.put_u64_hex(sw->default_va, true); }
              tb.put_char('(');
              if (sw->jcc_idx < insn_count && call_arity[sw->jcc_idx] != 0xffu) emit_abi_exact_args(tb, abi_id, call_arity[sw->jcc_idx], call_stack_arg_w32[sw->jcc_idx]);
              else emit_abi_call_args(tb, abi_id, true, gpr_used);
              tb.put_str(");\n");
            }
            bool arm_ext_ref[65];
            for (uint32_t j = 0u; j < n_starts; ++j) {
              bool ext_ref = false;
              for (uint32_t p = 0u; p < insn_count && !ext_ref; ++p) {
                if (p == i || (p >= starts[j] && p < arm_end[j])) continue;
                if (!skip_insn[p] && target_idx[p] >= static_cast<int32_t>(starts[j]) &&
                    target_idx[p] < static_cast<int32_t>(arm_end[j])) {
                  ext_ref = true;
                }
              }
              for (uint32_t s2 = 0u; s2 < switch_count && !ext_ref; ++s2) {
                if (&switches[s2] == sw) continue;
                if (switches[s2].default_tidx >= static_cast<int32_t>(starts[j]) &&
                    switches[s2].default_tidx < static_cast<int32_t>(arm_end[j])) {
                  ext_ref = true;
                }
                for (uint32_t c2 = 0u; c2 < switches[s2].case_count && !ext_ref; ++c2) {
                  if (switches[s2].case_tidx[c2] >= static_cast<int32_t>(starts[j]) &&
                      switches[s2].case_tidx[c2] < static_cast<int32_t>(arm_end[j])) {
                    ext_ref = true;
                  }
                }
              }
              arm_ext_ref[j] = ext_ref;
            }
            for (uint32_t j = 0u; j < n_starts; ++j) {
              if (!arm_ext_ref[j]) {
                for (uint32_t k = starts[j]; k < arm_end[j]; ++k) skip_insn[k] = 1u;
              }
            }
            tb.put_indent(indent);
            tb.put_str("}\n");
            last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
            prev_terminated = true;
            inlined_sw = true;
          }
        }
        if (!inlined_sw) {
          tb.put_str("switch ((uint32)(");
          if (switch_idx_is_clobbered(*sw)) tb.put_str("__hex_sw_idx");
          else emit_switch_index_expr(tb, *sw);
          tb.put_str(")) {\n");
          for (uint32_t c = 0u; c < sw->case_count; ++c) {
            tb.put_indent(indent);
            tb.put_str("case ");
            tb.put_u64_dec(c);
            tb.put_str("u: goto loc_");
            tb.put_u64_hex(insns[sw->case_tidx[c]].d.pc, true);
            tb.put_str(";\n");
          }
          if (sw->default_tidx >= 0) {
            tb.put_indent(indent);
            tb.put_str("default: goto loc_");
            tb.put_u64_hex(insns[sw->default_tidx].d.pc, true);
            tb.put_str(";\n");
          } else if (sw->default_va != 0ULL) {
            tb.put_indent(indent);
            const X86CtxSymbol* dsym = clean_mode ? find_ctx_symbol(sw->default_va) : nullptr;
            tb.put_str("default: return ");
            if (dsym != nullptr) tb.put_bytes(dsym->name, dsym->name_len);
            else { tb.put_str("sub_"); tb.put_u64_hex(sw->default_va, true); }
            tb.put_char('(');
            if (sw->jcc_idx < insn_count && call_arity[sw->jcc_idx] != 0xffu) emit_abi_exact_args(tb, abi_id, call_arity[sw->jcc_idx], call_stack_arg_w32[sw->jcc_idx]);
            else emit_abi_call_args(tb, abi_id, true, gpr_used);
            tb.put_str(");\n");
          }
          tb.put_indent(indent);
          tb.put_str("}\n");
          last_was_return = false;
          prev_terminated = true;
        }
      } else if (clean_mode && (d.flags & HEX_X86_FLAG_RIP_REL) != 0u && find_ctx_symbol(d.target) != nullptr) {
        const X86CtxSymbol* csym = find_ctx_symbol(d.target);
        tb.put_str(is_main_fn ? "return (int)" : "return ");
        tb.put_bytes(csym->name, csym->name_len);
        tb.put_char('(');
        if (call_arity[i] != 0xffu) {
          emit_abi_exact_args(tb, abi_id, call_arity[i], call_stack_arg_w32[i]);
        } else {
          emit_abi_call_args(tb, abi_id, true, gpr_used);
        }
        tb.put_str(");\n");
        last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
        prev_terminated = true;
      } else {
        tb.put_str(is_main_fn ? "return (int)((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)("
                              : "return ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)(");
        if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
          emit_rm_read(tb, d, 64u, globals, global_count);
        } else {
          tb.put_str("0");
        }
        tb.put_str("))(");
        emit_abi_call_args(tb, abi_id, false, gpr_used);
        tb.put_str(");\n");
        last_was_return = (!use_state_machine && open_ifs == 0u && open_dos == 0u);
        prev_terminated = true;
      }
      continue;
    }

    // JCC
    if (d.kind == HEX_X86_KIND_JCC) {
      const uint8_t raw_cc = (d.opcode == 0x0fu) ? static_cast<uint8_t>(d.opcode2 & 0x0fu)
                                                 : static_cast<uint8_t>(d.opcode & 0x0fu);
      const uint8_t cc = jcc_inverted[i] ? static_cast<uint8_t>(raw_cc ^ 1u) : raw_cc;
      auto emit_jcc_cond = [&](uint8_t cond_cc) {
        if (fused_src_cmp[i] >= 0) {
          emit_fused_cmp_expr(tb, insns[fused_src_cmp[i]].d, cond_cc, globals, global_count);
        } else {
          emit_cc_expr(tb, cond_cc);
        }
      };
      if (!use_state_machine && if_open[i]) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(static_cast<uint8_t>(cc ^ 1u));
        tb.put_str(") {\n");
        ++open_ifs;
        ++indent;
      } else if (!use_state_machine && do_close[i] && open_dos > 0u) {
        --open_dos;
        --indent;
        tb.put_indent(indent);
        tb.put_str("} while (");
        emit_jcc_cond(cc);
        tb.put_str(");\n");
      } else if (!use_state_machine && loop_ctrl[i] == 1u) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        tb.put_str(") break;\n");
      } else if (!use_state_machine && loop_ctrl[i] == 2u) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        tb.put_str(") continue;\n");
      } else if (target_idx[i] >= 0) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        if (use_state_machine) {
          tb.put_str(") { __hex_state = ");
          tb.put_u64_dec(idx_to_state[target_idx[i]]);
          tb.put_str("u; break; }\n");
        } else {
          uint32_t ep_len = 0u, tail_ep = 0xFFFFFFFFu, tail_len = 0u;
          if (allow_inline && match_short_ret_epilogue_ex(match_short_ret_epilogue_ex, static_cast<uint32_t>(target_idx[i]), ep_len, tail_ep, tail_len, 0u)) {
            tb.put_str(") {\n");
            for (uint32_t ek = static_cast<uint32_t>(target_idx[i]); ek < static_cast<uint32_t>(target_idx[i]) + ep_len; ++ek) {
              if (skip_insn[ek] || (fused_cmp[ek] && sets_live_flags[ek] == 0u)) continue;
              uint32_t sub_ind = indent + 1u;
              HexStatus est = self(self, ek, sub_ind, false);
              if (est != HEX_OK) return est;
            }
            if (tail_ep != 0xFFFFFFFFu) {
              for (uint32_t ek = tail_ep; ek < tail_ep + tail_len; ++ek) {
                if (skip_insn[ek] || (fused_cmp[ek] && sets_live_flags[ek] == 0u)) continue;
                uint32_t sub_ind = indent + 1u;
                HexStatus est = self(self, ek, sub_ind, false);
                if (est != HEX_OK) return est;
              }
            }
            tb.put_indent(indent);
            tb.put_str("}\n");
          } else {
            tb.put_str(") goto loc_");
            tb.put_u64_hex(insns[target_idx[i]].d.pc, true);
            tb.put_str(";\n");
          }
        }
      } else {
        const bool is_self_call = (d.target == base_addr && is_self_sub);
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_jcc_cond(cc);
        if (is_self_call || contains_u64(callees, callee_count, d.target)) {
          const X86CtxSymbol* jsym = clean_mode ? find_ctx_symbol(d.target) : nullptr;
          tb.put_str(is_main_fn ? ") return (int)" : ") return ");
          if (is_self_call && clean_mode) {
            tb.put_bytes(func_name, func_name_out_len);
          } else if (jsym != nullptr) {
            tb.put_bytes(jsym->name, jsym->name_len);
          } else {
            tb.put_str("sub_");
            tb.put_u64_hex(d.target, true);
          }
          tb.put_char('(');
          if (is_self_call) {
            emit_abi_exact_args(tb, abi_id, num_params);
          } else if (call_arity[i] != 0xffu) {
            emit_abi_exact_args(tb, abi_id, call_arity[i], call_stack_arg_w32[i]);
          } else {
            emit_abi_call_args(tb, abi_id, true, gpr_used);
          }
          tb.put_str(");\n");
        } else {
          tb.put_str(is_main_fn ? ") return (int)((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x"
                                : ") return ((uint64 (*)(uint64, uint64, uint64, uint64))(uintptr_t)0x");
          tb.put_u64_hex(d.target, true);
          tb.put_str("ULL)(");
          emit_abi_call_args(tb, abi_id, false, gpr_used);
          tb.put_str(");\n");
        }
      }
      last_was_return = false;
      continue;
    }

    // x87 FP
    if (gi.is_x87) {
      if (gi.x87_kind == 19u) {
        last_was_return = false;
        continue;
      }
      tb.put_indent(indent);
      if (gi.x87_kind == 1u) {
        tb.put_str("{ __x87_sp = (__x87_sp - 1) & 7; ");
        if (d.op_size == 80u) {
          tb.put_str("__builtin_memcpy(&__x87_st[__x87_sp], (const void*)(uintptr_t)(");
          emit_mem_addr_expr(tb, d, globals, global_count);
          tb.put_str("), 10)");
        } else if (d.op_size == 32u) {
          tb.put_str("__x87_st[__x87_sp] = __hex_u64_to_f32((uint64)");
          emit_mem_deref(tb, d, 32u, globals, global_count);
          tb.put_str(")");
        } else {
          tb.put_str("__x87_st[__x87_sp] = __hex_u64_to_f64(");
          emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(")");
        }
        tb.put_str("; }\n");
      } else if (gi.x87_kind == 2u) {
        tb.put_str("{ long double __v = __x87_st[(__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7]; __x87_sp = (__x87_sp - 1) & 7; __x87_st[__x87_sp] = __v; }\n");
      } else if (gi.x87_kind == 3u) {
        tb.put_str("{ __x87_sp = (__x87_sp - 1) & 7; __x87_st[__x87_sp] = (long double)(");
        tb.put_str(width_to_int_type(d.op_size));
        tb.put_str(")");
        emit_mem_deref(tb, d, d.op_size, globals, global_count);
        tb.put_str("; }\n");
      } else if (gi.x87_kind == 4u || gi.x87_kind == 15u) {
        tb.put_str("{ ");
        if (d.op_size == 32u) {
          emit_mem_deref(tb, d, 32u, globals, global_count);
          tb.put_str(" = (uint32)__hex_f32_to_u64((float)__x87_st[__x87_sp]);");
        } else if (d.op_size == 80u) {
          tb.put_str("__builtin_memcpy((void*)(uintptr_t)(");
          emit_mem_addr_expr(tb, d, globals, global_count);
          tb.put_str("), &__x87_st[__x87_sp], 10);");
        } else {
          emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(" = __hex_f64_to_u64(__x87_st[__x87_sp]);");
        }
        if (gi.x87_kind == 4u) tb.put_str(" __x87_sp = (__x87_sp + 1) & 7;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 5u || gi.x87_kind == 21u) {
        tb.put_str("{ __x87_st[(__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7] = __x87_st[__x87_sp];");
        if (gi.x87_kind == 5u) tb.put_str(" __x87_sp = (__x87_sp + 1) & 7;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 6u) {
        const uint8_t sub = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        tb.put_str("{ int __t = (__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7; ");
        if (sub == 0u) tb.put_str("__x87_st[__t] += __x87_st[__x87_sp]; ");
        else if (sub == 1u) tb.put_str("__x87_st[__t] *= __x87_st[__x87_sp]; ");
        else if (sub == 4u) tb.put_str("__x87_st[__t] = __x87_st[__x87_sp] - __x87_st[__t]; ");
        else if (sub == 5u) tb.put_str("__x87_st[__t] -= __x87_st[__x87_sp]; ");
        else if (sub == 6u) tb.put_str("__x87_st[__t] = __x87_st[__x87_sp] / __x87_st[__t]; ");
        else if (sub == 7u) tb.put_str("__x87_st[__t] /= __x87_st[__x87_sp]; ");
        else tb.put_str("(void)__t; ");
        tb.put_str("__x87_sp = (__x87_sp + 1) & 7; }\n");
      } else if (gi.x87_kind == 7u) {
        tb.put_str("{ int __t = (__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7; long double __tmp = __x87_st[__x87_sp]; __x87_st[__x87_sp] = __x87_st[__t]; __x87_st[__t] = __tmp; }\n");
      } else if (gi.x87_kind == 8u || gi.x87_kind == 12u) {
        tb.put_str("{ long double __a = __x87_st[__x87_sp], __b = __x87_st[(__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7]; if (__a != __a || __b != __b) { __hex_zf = 1; __hex_pf = 1; __hex_cf = 1; } else if (__a > __b) { __hex_zf = 0; __hex_pf = 0; __hex_cf = 0; } else if (__a < __b) { __hex_zf = 0; __hex_pf = 0; __hex_cf = 1; } else { __hex_zf = 1; __hex_pf = 0; __hex_cf = 0; } __hex_of = 0; __hex_sf = 0;");
        if (gi.x87_kind == 8u) tb.put_str(" __x87_sp = (__x87_sp + 1) & 7;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 9u) {
        const uint8_t sub = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        tb.put_str("{ long double __b = __x87_st[(__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7]; ");
        if (sub == 0u) tb.put_str("__x87_st[__x87_sp] += __b;");
        else if (sub == 1u) tb.put_str("__x87_st[__x87_sp] *= __b;");
        else if (sub == 4u) tb.put_str("__x87_st[__x87_sp] -= __b;");
        else if (sub == 5u) tb.put_str("__x87_st[__x87_sp] = __b - __x87_st[__x87_sp];");
        else if (sub == 6u) tb.put_str("__x87_st[__x87_sp] /= __b;");
        else if (sub == 7u) tb.put_str("__x87_st[__x87_sp] = __b / __x87_st[__x87_sp];");
        else tb.put_str("(void)__b;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 10u) {
        tb.put_str("{ __x87_sp = (__x87_sp - 1) & 7; __x87_st[__x87_sp] = 1.0; }\n");
      } else if (gi.x87_kind == 11u) {
        tb.put_str("{ __x87_sp = (__x87_sp - 1) & 7; __x87_st[__x87_sp] = 0.0; }\n");
      } else if (gi.x87_kind == 13u) {
        const uint8_t sub = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        tb.put_str("{ int __t = (__x87_sp + ");
        tb.put_u64_dec(d.rm & 7u);
        tb.put_str(") & 7; ");
        if (sub == 0u) tb.put_str("__x87_st[__t] += __x87_st[__x87_sp];");
        else if (sub == 1u) tb.put_str("__x87_st[__t] *= __x87_st[__x87_sp];");
        else if (sub == 4u) tb.put_str("__x87_st[__t] = __x87_st[__x87_sp] - __x87_st[__t];");
        else if (sub == 5u) tb.put_str("__x87_st[__t] -= __x87_st[__x87_sp];");
        else if (sub == 6u) tb.put_str("__x87_st[__t] = __x87_st[__x87_sp] / __x87_st[__t];");
        else if (sub == 7u) tb.put_str("__x87_st[__t] /= __x87_st[__x87_sp];");
        else tb.put_str("(void)__t;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 14u) {
        if (d.modrm == 0xe0u) {
          tb.put_str("__x87_st[__x87_sp] = -__x87_st[__x87_sp];\n");
        } else if (d.modrm == 0xe1u) {
          tb.put_str("__x87_st[__x87_sp] = __builtin_fabsl(__x87_st[__x87_sp]);\n");
        } else {
          tb.put_str("__x87_st[__x87_sp] = __builtin_sqrtl(__x87_st[__x87_sp]);\n");
        }
      } else if (gi.x87_kind == 16u || gi.x87_kind == 23u) {
        // All three FISTTP encodings use ModRM /1. FIST(P) uses /2, /3 or /7.
        const bool truncate = ((d.modrm >> 3u) & 7u) == 1u;
        tb.put_str("{ ");
        tb.put_str(width_to_uint_type(d.op_size));
        tb.put_str(" __v = (");
        tb.put_str(width_to_uint_type(d.op_size));
        tb.put_str(")__hex_fist(__x87_st[__x87_sp], __x87_cw, ");
        tb.put_u64_dec(d.op_size);
        tb.put_str(truncate ? ", 1); " : ", 0); ");
        tb.put_str("__builtin_memcpy((void*)(uintptr_t)(");
        emit_mem_addr_expr(tb, d, globals, global_count);
        tb.put_str("), &__v, sizeof(__v));");
        if (gi.x87_kind == 23u) tb.put_str(" __x87_sp = (__x87_sp + 1) & 7;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 17u || gi.x87_kind == 24u) {
        const uint8_t sub = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        tb.put_str("{ long double __b = ");
        if (gi.x87_kind == 24u) {
          tb.put_str("(long double)(");
          tb.put_str(width_to_int_type(d.op_size));
          tb.put_str(")");
          emit_mem_deref(tb, d, d.op_size, globals, global_count);
        } else if (d.op_size == 32u) {
          tb.put_str("(double)__hex_u64_to_f32((uint64)");
          emit_mem_deref(tb, d, 32u, globals, global_count);
          tb.put_str(")");
        } else {
          tb.put_str("__hex_u64_to_f64(");
          emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(")");
        }
        tb.put_str("; ");
        if (sub == 0u) tb.put_str("__x87_st[__x87_sp] += __b;");
        else if (sub == 1u) tb.put_str("__x87_st[__x87_sp] *= __b;");
        else if (sub == 4u) tb.put_str("__x87_st[__x87_sp] -= __b;");
        else if (sub == 5u) tb.put_str("__x87_st[__x87_sp] = __b - __x87_st[__x87_sp];");
        else if (sub == 6u) tb.put_str("__x87_st[__x87_sp] /= __b;");
        else if (sub == 7u) tb.put_str("__x87_st[__x87_sp] = __b / __x87_st[__x87_sp];");
        else tb.put_str("(void)__b;");
        tb.put_str(" }\n");
      } else if (gi.x87_kind == 18u) {
        const uint8_t sub = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        if (d.opcode == 0xd9u && sub == 5u) {
          tb.put_str("__x87_cw = (uint16)");
          emit_mem_deref(tb, d, 16u, globals, global_count);
          tb.put_str(";\n");
        } else if (d.opcode == 0xd9u && sub == 7u) {
          emit_mem_deref(tb, d, 16u, globals, global_count);
          tb.put_str(" = __x87_cw;\n");
        } else {
          emit_mem_deref(tb, d, 16u, globals, global_count);
          tb.put_str(" = 0u;\n");
        }
      } else if (gi.x87_kind == 20u) {
        tb.put_str("{ __x87_sp = (__x87_sp - 1) & 7; __x87_st[__x87_sp] = ");
        if (d.modrm == 0xe9u) tb.put_str("3.32192809488736234787L");
        else if (d.modrm == 0xeau) tb.put_str("1.44269504088896340736L");
        else if (d.modrm == 0xebu) tb.put_str("3.14159265358979323846L");
        else if (d.modrm == 0xecu) tb.put_str("0.30102999566398119521L");
        else tb.put_str("0.69314718055994530942L");
        tb.put_str("; }\n");
      } else if (gi.x87_kind == 22u) {
        tb.put_str("{ __x87_sp = (__x87_sp + 1) & 7; }\n");
      }
      last_was_return = false;
      continue;
    }

    // BSF / BSR
    if (is_bit_scan_or_count(d)) {
      const uint8_t bw = (d.op_size == 16u || d.op_size == 32u || d.op_size == 64u) ? d.op_size : 64u;
      tb.put_indent(indent);
      tb.put_str("{ uint64 __bs = ");
      emit_rm_read(tb, d, bw, globals, global_count);
      tb.put_str("; ");
      const uint8_t live = sets_live_flags[i];
      if (is_zero_count(d)) {
        // Guard zero before invoking either C builtin. CLZ operates on 64 bits.
        tb.put_str("uint64 __count = __bs == 0 ? ");
        tb.put_u64_dec(bw);
        if (d.opcode2 == 0xbcu) {
          tb.put_str(" : (uint64)__builtin_ctzll(__bs); ");
        } else {
          tb.put_str(" : (uint64)__builtin_clzll(__bs) - ");
          tb.put_u64_dec(64u - bw);
          tb.put_str("; ");
        }
        if (live & kFlCF) tb.put_str("__hex_cf = (uint8)(__bs == 0); ");
        if (live & kFlZF) tb.put_str("__hex_zf = (uint8)(__count == 0); ");
        emit_gpr_write_prefix(tb, d.reg, bw);
        tb.put_str("__count");
        emit_gpr_write_suffix(tb, bw);
      } else {
        if (live & kFlZF) tb.put_str("__hex_zf = (uint8)(__bs == 0); ");
        tb.put_str("if (__bs != 0) { ");
        emit_gpr_write_prefix(tb, d.reg, bw);
        tb.put_str(d.opcode2 == 0xbcu ? "(uint64)__builtin_ctzll(__bs)" : "(uint64)(63 - __builtin_clzll(__bs))");
        emit_gpr_write_suffix(tb, bw);
        tb.put_str("} ");
      }
      tb.put_str("}\n");
      last_was_return = false;
      continue;
    }

    // SHLD / SHRD
    if (is_shld_shrd_insn(d)) {
      const uint8_t sw = (d.op_size == 16u || d.op_size == 32u || d.op_size == 64u) ? d.op_size : 64u;
      const uint32_t smask = shift_count_mask(sw);
      const bool left = d.opcode2 == 0xa4u || d.opcode2 == 0xa5u;
      // REG-X86-DOUBLE-CF: shld16_full transfers the entire source at 16.
      // Above 16 the architectural result is undefined, including possible CL counts.
      if (sw == 16u && ((d.opcode2 & 1u) || (static_cast<uint32_t>(d.imm) & smask) > sw))
        return HEX_ERR_UNSUPPORTED;
      tb.put_indent(indent);
      tb.put_str("{ uint64 __dst = ");
      emit_rm_read(tb, d, sw, globals, global_count);
      tb.put_str(", __src = ");
      emit_gpr_read(tb, d.reg, sw);
      tb.put_str(", __cnt = (");
      if (d.opcode2 == 0xa4u || d.opcode2 == 0xacu) tb.put_u64_dec(static_cast<uint64_t>(d.imm & 0xff));
      else tb.put_str("rcx");
      tb.put_str(") & ");
      tb.put_u64_dec(smask);
      tb.put_str("; uint64 __res = __dst; if (__cnt != 0) { __res = (uint");
      tb.put_u64_dec(sw);
      tb.put_str(left ? ")((__dst << __cnt) | (__src >> (" : ")((__dst >> __cnt) | (__src << (");
      tb.put_u64_dec(sw);
      tb.put_str(" - __cnt))); ");
      const uint8_t live = sets_live_flags[i];
      if (live & kFlCF) {
        tb.put_str("__hex_cf = (uint8)((__dst >> (");
        if (left) {
          tb.put_u64_dec(sw);
          tb.put_str(" - __cnt");
        } else {
          tb.put_str("__cnt - 1");
        }
        tb.put_str(")) & 1U); ");
      }
      if (live & kFlOF) {
        tb.put_str("__hex_of = (uint8)((__dst ^ __res) >> ");
        tb.put_u64_dec(sw - 1u);
        tb.put_str("); ");
      }
      if (live & (kFlZF | kFlSF | kFlPF)) {
        tb.put_str("__hex_fr = __res;");
        emit_flags_zsp(tb, live, sw);
      }
      tb.put_str("} ");
      if (mod == 3u) {
        emit_gpr_write_prefix(tb, d.rm, sw);
        tb.put_str("__res");
        emit_gpr_write_suffix(tb, sw);
      } else {
        emit_rm_read(tb, d, sw, globals, global_count);
        tb.put_str(" = ");
        if (sw == 16u) tb.put_str("(uint16)");
        else if (sw == 32u) tb.put_str("(uint32)");
        tb.put_str("__res");
      }
      tb.put_str("; }\n");
      last_was_return = false;
      continue;
    }

    // BT / BTS / BTR / BTC
    if (is_bt_insn(d)) {
      const uint8_t w = (d.op_size == 16u || d.op_size == 32u || d.op_size == 64u) ? d.op_size : 64u;
      const uint8_t bt_op = (d.opcode2 == 0xbau)
          ? static_cast<uint8_t>(((d.modrm >> 3u) & 7u) - 4u)
          : (d.opcode2 == 0xa3u ? 0u : d.opcode2 == 0xabu ? 1u : d.opcode2 == 0xb3u ? 2u : 3u);
      tb.put_indent(indent);
      if (mod == 3u) {
        tb.put_str("{ uint64 __bt_i = (");
        if (d.opcode2 == 0xbau) {
          tb.put_u64_dec(static_cast<uint64_t>(d.imm & 0xff));
        } else {
          emit_gpr_read(tb, d.reg, w);
        }
        tb.put_str(") & ");
        tb.put_u64_dec(w - 1u);
        tb.put_str("U; uint64 __bt_v = ");
        emit_gpr_read(tb, d.rm, w);
        tb.put_str("; ");
        if ((sets_live_flags[i] & kFlCF) != 0u) {
          tb.put_str("__hex_cf = (uint8)((__bt_v >> __bt_i) & 1U); ");
        }
        if (bt_op != 0u) {
          emit_gpr_write_prefix(tb, d.rm, w);
          if (bt_op == 1u) tb.put_str("__bt_v | (1ULL << __bt_i)");
          else if (bt_op == 2u) tb.put_str("__bt_v & ~(1ULL << __bt_i)");
          else tb.put_str("__bt_v ^ (1ULL << __bt_i)");
          emit_gpr_write_suffix(tb, w);
          tb.put_str("; ");
        }
        tb.put_str("}\n");
      } else {
        tb.put_str("{ ");
        if (d.opcode2 == 0xbau) {
          tb.put_str("uint64 __bt_i = ");
          tb.put_u64_dec(static_cast<uint64_t>(d.imm & 0xff) & (w - 1u));
          tb.put_str("U; ");
          tb.put_str(width_to_uint_type(w));
          tb.put_str("* __bt_p = &");
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str("; ");
          if ((sets_live_flags[i] & kFlCF) != 0u) {
            tb.put_str("__hex_cf = (uint8)(((*__bt_p) >> __bt_i) & 1U); ");
          }
          if (bt_op == 1u) tb.put_str("*__bt_p |= (1ULL << __bt_i); ");
          else if (bt_op == 2u) tb.put_str("*__bt_p &= ~(1ULL << __bt_i); ");
          else if (bt_op == 3u) tb.put_str("*__bt_p ^= (1ULL << __bt_i); ");
        } else {
          tb.put_str("int64 __bi = (int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")");
          emit_gpr_read(tb, d.reg, w);
          tb.put_str("; int64 __bo = (__bi >= 0 ? __bi / 8 : -(((-__bi) + 7) / 8)); uint8* __bp = (uint8*)(uintptr_t)(");
          emit_mem_addr_expr(tb, d, globals, global_count);
          tb.put_str(") + __bo; uint8 __bm = (uint8)(1U << (__bi & 7)); ");
          if ((sets_live_flags[i] & kFlCF) != 0u) {
            tb.put_str("__hex_cf = (uint8)((*__bp & __bm) != 0); ");
          }
          if (bt_op == 1u) tb.put_str("*__bp |= __bm; ");
          else if (bt_op == 2u) tb.put_str("*__bp &= (uint8)~__bm; ");
          else if (bt_op == 3u) tb.put_str("*__bp ^= __bm; ");
        }
        tb.put_str("}\n");
      }
      last_was_return = false;
      continue;
    }

    // SSE2
    if (is_sse2_insn(d)) {
      tb.put_indent(indent);
      // REG-X86-SCALAR-LANES (ISA oracle addss_high, cmpss_high,
      // movss_high): MOVQ after ADDSS must retain bits 63:32. Legacy
      // scalar register writes also leave the separate high half alone.
      auto scalar_dest = [&](uint8_t reg, bool preserve_high_word) {
        tb.put_xmm(reg);
        tb.put_str(" = ");
        if (preserve_high_word) {
          tb.put_str("(");
          tb.put_xmm(reg);
          tb.put_str(" & 0xffffffff00000000ULL) | ");
        }
      };
      if (d.opcode2 == 0x57u || d.opcode2 == 0xefu) {
        // xorps / xorpd / pxor
        if (mod == 3u && d.reg == d.rm) {
          tb.put_xmm(d.reg);
          tb.put_str(" = 0;");
          if (uses_xmm_128) {
            tb.put_str(" ");
            tb.put_xmm_hi(d.reg);
            tb.put_str(" = 0;");
          }
          tb.put_char('\n');
        } else if (uses_xmm_128) {
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; ");
          tb.put_xmm(d.reg); tb.put_str(" ^= __s0; ");
          tb.put_xmm_hi(d.reg); tb.put_str(" ^= __s1; }\n");
        } else {
          tb.put_xmm(d.reg);
          tb.put_str(" ^= ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x10u || d.opcode2 == 0x28u || d.opcode2 == 0x6fu) {
        // movups/movupd/movss/movsd/movaps/movapd/movdqa/movdqu load
        const bool is_128 = (d.opcode2 == 0x6fu || gi.sse_pfx <= 1u);
        if (uses_xmm_128 && is_128) {
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; ");
          tb.put_xmm(d.reg); tb.put_str(" = __s0; ");
          tb.put_xmm_hi(d.reg); tb.put_str(" = __s1; }\n");
        } else {
          const bool single = !is_128 && gi.sse_pfx == 3u;
          scalar_dest(d.reg, mod == 3u && single);
          if (mod == 3u) {
            if (single) tb.put_str("(uint32)");
            tb.put_xmm(d.rm);
          } else {
            emit_mem_deref(tb, d, single ? 32u : 64u, globals, global_count);
            if (uses_xmm_128 && !is_128) {
              tb.put_str("; ");
              tb.put_xmm_hi(d.reg);
              tb.put_str(" = 0");
            }
          }
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x11u || d.opcode2 == 0x29u || d.opcode2 == 0x7fu || d.opcode2 == 0xd6u) {
        // store
        const bool is_128 = (d.opcode2 == 0x7fu || (d.opcode2 != 0xd6u && gi.sse_pfx <= 1u));
        if (mod == 3u) {
          const bool single = d.opcode2 == 0x11u && gi.sse_pfx == 3u;
          scalar_dest(d.rm, single);
          if (single) tb.put_str("(uint32)");
          tb.put_xmm(d.reg);
          tb.put_str(";");
          if (uses_xmm_128 && (is_128 || d.opcode2 == 0xd6u)) {
            tb.put_str(" ");
            tb.put_xmm_hi(d.rm);
            if (d.opcode2 == 0xd6u) {
              tb.put_str(" = 0;");
            } else {
              tb.put_str(" = ");
              tb.put_xmm_hi(d.reg);
              tb.put_str(";");
            }
          }
          tb.put_char('\n');
        } else if (uses_xmm_128 && is_128) {
          emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(" = ");
          tb.put_xmm(d.reg);
          tb.put_str("; ");
          emit_mem_deref_off8(tb, d, globals, global_count);
          tb.put_str(" = ");
          tb.put_xmm_hi(d.reg);
          tb.put_str(";\n");
        } else {
          const uint8_t sw = (d.op_size == 32u) ? 32u : 64u;
          emit_mem_deref(tb, d, sw, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(sw));
          tb.put_str(")");
          tb.put_xmm(d.reg);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x6eu) {
        // movd/movq xmm, r/m (zero-extends to 128 bits)
        tb.put_xmm(d.reg);
        tb.put_str(" = ");
        emit_rm_read(tb, d, (d.op_size == 32u) ? 32u : 64u, globals, global_count);
        tb.put_str(";");
        if (uses_xmm_128) {
          tb.put_str(" ");
          tb.put_xmm_hi(d.reg);
          tb.put_str(" = 0;");
        }
        tb.put_char('\n');
      } else if (d.opcode2 == 0x7eu) {
        if (gi.is_f3_movq != 0u) {
          tb.put_xmm(d.reg);
          tb.put_str(" = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(";");
          if (uses_xmm_128) {
            tb.put_str(" ");
            tb.put_xmm_hi(d.reg);
            tb.put_str(" = 0;");
          }
          tb.put_char('\n');
        } else if (mod == 3u) {
          const uint8_t sw = (d.op_size == 32u) ? 32u : 64u;
          emit_gpr_write_prefix(tb, d.rm, sw);
          tb.put_xmm(d.reg);
          emit_gpr_write_suffix(tb, sw);
        } else {
          const uint8_t sw = (d.op_size == 32u) ? 32u : 64u;
          emit_mem_deref(tb, d, sw, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(sw));
          tb.put_str(")");
          tb.put_xmm(d.reg);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x54u || d.opcode2 == 0x55u || d.opcode2 == 0xdbu || d.opcode2 == 0xdfu) {
        const bool is_andn = (d.opcode2 == 0x55u || d.opcode2 == 0xdfu);
        if (uses_xmm_128) {
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; ");
          tb.put_xmm(d.reg);
          if (is_andn) { tb.put_str(" = (~"); tb.put_xmm(d.reg); tb.put_str(") & __s0; "); }
          else { tb.put_str(" &= __s0; "); }
          tb.put_xmm_hi(d.reg);
          if (is_andn) { tb.put_str(" = (~"); tb.put_xmm_hi(d.reg); tb.put_str(") & __s1; }\n"); }
          else { tb.put_str(" &= __s1; }\n"); }
        } else {
          tb.put_xmm(d.reg);
          if (is_andn) { tb.put_str(" = (~"); tb.put_xmm(d.reg); tb.put_str(") & "); }
          else tb.put_str(" &= ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x56u || d.opcode2 == 0xebu) {
        if (uses_xmm_128) {
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; ");
          tb.put_xmm(d.reg); tb.put_str(" |= __s0; ");
          tb.put_xmm_hi(d.reg); tb.put_str(" |= __s1; }\n");
        } else {
          tb.put_xmm(d.reg);
          tb.put_str(" |= ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x2au) {
        const uint8_t iw = (d.op_size == 64u) ? 64u : 32u;
        scalar_dest(d.reg, gi.sse_pfx == 3u);
        tb.put_str(gi.sse_pfx == 3u ? "__hex_f32_to_u64((float)(" : "__hex_f64_to_u64((double)(");
        tb.put_str(width_to_int_type(iw));
        tb.put_str(")");
        emit_rm_read(tb, d, iw, globals, global_count);
        tb.put_str(");\n");
      } else if (d.opcode2 == 0x2cu) {
        const uint8_t iw = (d.op_size == 64u) ? 64u : 32u;
        emit_gpr_write_prefix(tb, d.reg, iw);
        tb.put_str("(");
        tb.put_str(width_to_int_type(iw));
        tb.put_str(")");
        if (gi.sse_pfx == 3u) {
          tb.put_str("__hex_u64_to_f32(");
          if (mod == 3u) tb.put_xmm(d.rm);
          else { tb.put_str("(uint64)"); emit_mem_deref(tb, d, 32u, globals, global_count); }
          tb.put_str(")");
        } else {
          tb.put_str("__hex_u64_to_f64(");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(")");
        }
        emit_gpr_write_suffix(tb, iw);
      } else if (d.opcode2 == 0x5au) {
        scalar_dest(d.reg, gi.sse_pfx == 2u);
        if (gi.sse_pfx == 3u) {
          tb.put_str("__hex_f64_to_u64((double)__hex_u64_to_f32(");
          if (mod == 3u) tb.put_xmm(d.rm);
          else { tb.put_str("(uint64)"); emit_mem_deref(tb, d, 32u, globals, global_count); }
          tb.put_str("));\n");
        } else {
          tb.put_str("__hex_f32_to_u64((float)__hex_u64_to_f64(");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str("));\n");
        }
      } else if (d.opcode2 == 0x2eu || d.opcode2 == 0x2fu) {
        const bool is_sd = (gi.sse_pfx == 1u);
        tb.put_str("{ double __a = ");
        if (is_sd) { tb.put_str("__hex_u64_to_f64("); tb.put_xmm(d.reg); tb.put_str(")"); }
        else { tb.put_str("(double)__hex_u64_to_f32("); tb.put_xmm(d.reg); tb.put_str(")"); }
        tb.put_str(", __b = ");
        if (is_sd) {
          tb.put_str("__hex_u64_to_f64(");
          if (mod == 3u) tb.put_xmm(d.rm); else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(")");
        } else {
          tb.put_str("(double)__hex_u64_to_f32(");
          if (mod == 3u) tb.put_xmm(d.rm); else { tb.put_str("(uint64)"); emit_mem_deref(tb, d, 32u, globals, global_count); }
          tb.put_str(")");
        }
        tb.put_str("; if (__a != __a || __b != __b) { __hex_zf = 1; __hex_pf = 1; __hex_cf = 1; } else if (__a > __b) { __hex_zf = 0; __hex_pf = 0; __hex_cf = 0; } else if (__a < __b) { __hex_zf = 0; __hex_pf = 0; __hex_cf = 1; } else { __hex_zf = 1; __hex_pf = 0; __hex_cf = 0; } __hex_of = 0; __hex_sf = 0; }\n");
      } else if (d.opcode2 == 0x50u) {
        // movmskps (sse_pfx==0) / movmskpd (sse_pfx==1) r32, xmm
        tb.put_str("{ uint64 __s0 = "); tb.put_xmm(d.rm);
        tb.put_str(", __s1 = ");
        if (uses_xmm_128) tb.put_xmm_hi(d.rm); else tb.put_str("0ULL");
        tb.put_str("; ");
        tb.put_gpr(d.reg);
        if (gi.sse_pfx == 1u) {
          tb.put_str(" = (((__s0 >> 63U) & 1ULL) | (((__s1 >> 63U) & 1ULL) << 1U)); }\n");
        } else {
          tb.put_str(" = (((__s0 >> 31U) & 1ULL) | (((__s0 >> 63U) & 1ULL) << 1U) | (((__s1 >> 31U) & 1ULL) << 2U) | (((__s1 >> 63U) & 1ULL) << 3U)); }\n");
        }
      } else if (d.opcode2 == 0x51u || d.opcode2 == 0x58u || d.opcode2 == 0x59u ||
                 d.opcode2 == 0x5cu || d.opcode2 == 0x5du || d.opcode2 == 0x5eu || d.opcode2 == 0x5fu) {
        const bool is_packed = (gi.sse_pfx <= 1u);
        const bool is_f32 = (gi.sse_pfx == 3u || gi.sse_pfx == 0u);
        if (is_packed && uses_xmm_128) {
          tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.reg);
          tb.put_str(", __d1 = "); tb.put_xmm_hi(d.reg);
          tb.put_str(", __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; ");
          if (!is_f32) {
            const char* op_s = (d.opcode2 == 0x58u) ? " + " : (d.opcode2 == 0x5cu) ? " - " :
                               (d.opcode2 == 0x59u) ? " * " : " / ";
            if (d.opcode2 == 0x51u) {
              tb.put_xmm(d.reg); tb.put_str(" = __hex_f64_to_u64(__builtin_sqrt(__hex_u64_to_f64(__s0))); ");
              tb.put_xmm_hi(d.reg); tb.put_str(" = __hex_f64_to_u64(__builtin_sqrt(__hex_u64_to_f64(__s1))); }\n");
            } else if (d.opcode2 == 0x5du || d.opcode2 == 0x5fu) {
              const char* cmp = (d.opcode2 == 0x5du) ? "<" : ">";
              tb.put_str("double __a0 = __hex_u64_to_f64(__d0), __b0 = __hex_u64_to_f64(__s0), __a1 = __hex_u64_to_f64(__d1), __b1 = __hex_u64_to_f64(__s1); ");
              tb.put_xmm(d.reg); tb.put_str(" = __hex_f64_to_u64((__a0 "); tb.put_str(cmp); tb.put_str(" __b0) ? __a0 : __b0); ");
              tb.put_xmm_hi(d.reg); tb.put_str(" = __hex_f64_to_u64((__a1 "); tb.put_str(cmp); tb.put_str(" __b1) ? __a1 : __b1); }\n");
            } else {
              tb.put_xmm(d.reg); tb.put_str(" = __hex_f64_to_u64(__hex_u64_to_f64(__d0)"); tb.put_str(op_s); tb.put_str("__hex_u64_to_f64(__s0)); ");
              tb.put_xmm_hi(d.reg); tb.put_str(" = __hex_f64_to_u64(__hex_u64_to_f64(__d1)"); tb.put_str(op_s); tb.put_str("__hex_u64_to_f64(__s1)); }\n");
            }
          } else {
            const char* op_s = (d.opcode2 == 0x58u) ? " + " : (d.opcode2 == 0x5cu) ? " - " :
                               (d.opcode2 == 0x59u) ? " * " : " / ";
            tb.put_str("uint64 __r0 = 0, __r1 = 0; for (uint32 __k = 0U; __k < 2U; ++__k) { "
                       "float __a0 = __hex_u64_to_f32(__d0 >> (__k * 32U)), __b0 = __hex_u64_to_f32(__s0 >> (__k * 32U)); "
                       "float __a1 = __hex_u64_to_f32(__d1 >> (__k * 32U)), __b1 = __hex_u64_to_f32(__s1 >> (__k * 32U)); ");
            if (d.opcode2 == 0x51u) {
              tb.put_str("__r0 |= (__hex_f32_to_u64(__builtin_sqrtf(__b0)) & 0xFFFFFFFFULL) << (__k * 32U); "
                         "__r1 |= (__hex_f32_to_u64(__builtin_sqrtf(__b1)) & 0xFFFFFFFFULL) << (__k * 32U); ");
            } else if (d.opcode2 == 0x5du || d.opcode2 == 0x5fu) {
              const char* cmp = (d.opcode2 == 0x5du) ? "<" : ">";
              tb.put_str("__r0 |= (__hex_f32_to_u64((__a0 "); tb.put_str(cmp); tb.put_str(" __b0) ? __a0 : __b0) & 0xFFFFFFFFULL) << (__k * 32U); "
                         "__r1 |= (__hex_f32_to_u64((__a1 "); tb.put_str(cmp); tb.put_str(" __b1) ? __a1 : __b1) & 0xFFFFFFFFULL) << (__k * 32U); ");
            } else {
              tb.put_str("__r0 |= (__hex_f32_to_u64(__a0"); tb.put_str(op_s); tb.put_str("__b0) & 0xFFFFFFFFULL) << (__k * 32U); "
                         "__r1 |= (__hex_f32_to_u64(__a1"); tb.put_str(op_s); tb.put_str("__b1) & 0xFFFFFFFFULL) << (__k * 32U); ");
            }
            tb.put_str("} "); tb.put_xmm(d.reg); tb.put_str(" = __r0; "); tb.put_xmm_hi(d.reg); tb.put_str(" = __r1; }\n");
          }
        } else {
          const char* fn_to = is_f32 ? "__hex_u64_to_f32(" : "__hex_u64_to_f64(";
          const char* fn_from = is_f32 ? "__hex_f32_to_u64(" : "__hex_f64_to_u64(";
          if (d.opcode2 == 0x51u) {
            scalar_dest(d.reg, is_f32);
            tb.put_str(fn_from);
            tb.put_str(is_f32 ? "__builtin_sqrtf(" : "__builtin_sqrt(");
            tb.put_str(fn_to);
            if (mod == 3u) tb.put_xmm(d.rm);
            else if (is_f32) emit_xmm_mem_u32(tb, d, globals, global_count);
            else emit_xmm_mem_u64(tb, d, false, globals, global_count);
            tb.put_str(")));\n");
          } else if (d.opcode2 == 0x5du || d.opcode2 == 0x5fu) {
            tb.put_str(is_f32 ? "{ float __a = " : "{ double __a = ");
            tb.put_str(fn_to); tb.put_xmm(d.reg); tb.put_str("), __b = ");
            tb.put_str(fn_to);
            if (mod == 3u) tb.put_xmm(d.rm);
            else if (is_f32) emit_xmm_mem_u32(tb, d, globals, global_count);
            else emit_xmm_mem_u64(tb, d, false, globals, global_count);
            tb.put_str("); ");
            scalar_dest(d.reg, is_f32);
            tb.put_str(fn_from);
            tb.put_str(d.opcode2 == 0x5du ? "(__a < __b) ? __a : __b" : "(__a > __b) ? __a : __b");
            tb.put_str("); }\n");
          } else {
            const char* op_s = (d.opcode2 == 0x58u) ? " + " : (d.opcode2 == 0x5cu) ? " - " :
                               (d.opcode2 == 0x59u) ? " * " : " / ";
            scalar_dest(d.reg, is_f32);
            tb.put_str(fn_from);
            tb.put_str(fn_to); tb.put_xmm(d.reg); tb.put_str(")");
            tb.put_str(op_s);
            tb.put_str(fn_to);
            if (mod == 3u) tb.put_xmm(d.rm);
            else if (is_f32) emit_xmm_mem_u32(tb, d, globals, global_count);
            else emit_xmm_mem_u64(tb, d, false, globals, global_count);
            tb.put_str("));\n");
          }
        }
      } else if (d.opcode2 == 0x12u || d.opcode2 == 0x16u) {
        if (gi.sse_pfx == 2u) {
          // F2 0F 12: movddup xmm, xmm/m64
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str("; ");
          tb.put_xmm(d.reg); tb.put_str(" = __s0; ");
          tb.put_xmm_hi(d.reg); tb.put_str(" = __s0; }\n");
        } else if (gi.sse_pfx == 3u) {
          // F3 0F 12: movsldup / F3 0F 16: movshdup
          const bool hi_lane = (d.opcode2 == 0x16u);
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; uint32 __a0 = (uint32)(__s0");
          tb.put_str(hi_lane ? " >> 32U), __a1 = (uint32)(__s1 >> 32U); " : "), __a1 = (uint32)(__s1); ");
          tb.put_xmm(d.reg); tb.put_str(" = (uint64)__a0 | ((uint64)__a0 << 32U); ");
          tb.put_xmm_hi(d.reg); tb.put_str(" = (uint64)__a1 | ((uint64)__a1 << 32U); }\n");
        } else if (d.opcode2 == 0x12u) {
          // 0F 12: movhlps (reg) / movlps (mem); 66 0F 12: movlpd (mem)
          tb.put_xmm(d.reg);
          tb.put_str(" = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(";\n");
        } else {
          // 0F 16: movlhps (reg) / movhps (mem); 66 0F 16: movhpd (mem)
          tb.put_xmm_hi(d.reg);
          tb.put_str(" = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0x13u || d.opcode2 == 0x17u) {
        // 0F 13/66 0F 13: movlps/movlpd store; 0F 17/66 0F 17: movhps/movhpd store
        emit_mem_deref(tb, d, 64u, globals, global_count);
        tb.put_str(" = ");
        if (d.opcode2 == 0x17u) tb.put_xmm_hi(d.reg);
        else tb.put_xmm(d.reg);
        tb.put_str(";\n");
      } else if (d.opcode2 == 0xfbu) {
        if (uses_xmm_128) {
          tb.put_str("{ uint64 __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; ");
          tb.put_xmm(d.reg); tb.put_str(" -= __s0; ");
          tb.put_xmm_hi(d.reg); tb.put_str(" -= __s1; }\n");
        } else {
          tb.put_xmm(d.reg);
          tb.put_str(" -= ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str(";\n");
        }
      } else if (d.opcode2 == 0xc4u) {
        const uint32_t lane = static_cast<uint32_t>(d.imm & 3u);
        tb.put_str("{ uint64 __iv = (uint64)(uint16)");
        emit_rm_read(tb, d, 32u, globals, global_count);
        tb.put_str("; ");
        tb.put_xmm(d.reg);
        tb.put_str(" = (");
        tb.put_xmm(d.reg);
        tb.put_str(" & ~(0xffffULL << ");
        tb.put_u64_dec(lane * 16u);
        tb.put_str(")) | (__iv << ");
        tb.put_u64_dec(lane * 16u);
        tb.put_str("); }\n");
      } else if (d.opcode2 == 0xc5u) {
        const uint32_t lane = static_cast<uint32_t>(d.imm & 3u);
        tb.put_gpr(d.reg);
        tb.put_str(" = (uint64)(uint16)(");
        tb.put_xmm(d.rm);
        tb.put_str(" >> ");
        tb.put_u64_dec(lane * 16u);
        tb.put_str(");\n");
      } else if (d.opcode2 == 0xc2u) {
        const bool is_f32 = (gi.sse_pfx == 3u || gi.sse_pfx == 0u);
        const bool is_packed = (gi.sse_pfx <= 1u);
        const char* fn_to = is_f32 ? "__hex_u64_to_f32(" : "__hex_u64_to_f64(";
        const uint32_t pred = static_cast<uint32_t>(d.imm & 7u);
        const char* cond =
            (pred == 0u) ? "(__a == __b)" :
            (pred == 1u) ? "(__a < __b)" :
            (pred == 2u) ? "(__a <= __b)" :
            (pred == 3u) ? "(__a != __a || __b != __b)" :
            (pred == 4u) ? "(!(__a == __b))" :
            (pred == 5u) ? "(!(__a < __b))" :
            (pred == 6u) ? "(!(__a <= __b))" : "(__a == __a && __b == __b)";
        if (is_packed && !is_f32) {
          tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.reg);
          tb.put_str(", __d1 = "); tb.put_xmm_hi(d.reg);
          tb.put_str(", __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; { double __a = __hex_u64_to_f64(__d0), __b = __hex_u64_to_f64(__s0); ");
          tb.put_xmm(d.reg); tb.put_str(" = "); tb.put_str(cond); tb.put_str(" ? ~0ULL : 0ULL; } "
                     "{ double __a = __hex_u64_to_f64(__d1), __b = __hex_u64_to_f64(__s1); ");
          tb.put_xmm_hi(d.reg); tb.put_str(" = "); tb.put_str(cond); tb.put_str(" ? ~0ULL : 0ULL; } }\n");
        } else if (is_packed && is_f32) {
          tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.reg);
          tb.put_str(", __d1 = "); tb.put_xmm_hi(d.reg);
          tb.put_str(", __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str("; uint64 __r0 = 0, __r1 = 0; "
                     "for (uint32 __k = 0U; __k < 2U; ++__k) { "
                     "{ float __a = __hex_u64_to_f32(__d0 >> (__k * 32U)), __b = __hex_u64_to_f32(__s0 >> (__k * 32U)); "
                     "if ("); tb.put_str(cond); tb.put_str(") __r0 |= 0xffffffffULL << (__k * 32U); } "
                     "{ float __a = __hex_u64_to_f32(__d1 >> (__k * 32U)), __b = __hex_u64_to_f32(__s1 >> (__k * 32U)); "
                     "if ("); tb.put_str(cond); tb.put_str(") __r1 |= 0xffffffffULL << (__k * 32U); } } ");
          tb.put_xmm(d.reg); tb.put_str(" = __r0; ");
          tb.put_xmm_hi(d.reg); tb.put_str(" = __r1; }\n");
        } else {
          tb.put_str("{ double __a = ");
          tb.put_str(fn_to); tb.put_xmm(d.reg); tb.put_str("), __b = ");
          tb.put_str(fn_to);
          if (mod == 3u) tb.put_xmm(d.rm);
          else if (is_f32) { tb.put_str("(uint64)"); emit_mem_deref(tb, d, 32u, globals, global_count); }
          else emit_mem_deref(tb, d, 64u, globals, global_count);
          tb.put_str("); ");
          scalar_dest(d.reg, is_f32);
          tb.put_str("(");
          tb.put_str(cond);
          tb.put_str(is_f32 ? " ? 0xffffffffULL : 0ULL); }\n" : " ? ~0ULL : 0ULL); }\n");
        }
      } else if (d.opcode2 == 0xd7u) {
        // pmovmskb r, xmm
        tb.put_str("{ uint32 __m = 0U; for (uint32 __k = 0U; __k < 8U; ++__k) { "
                   "if (((");
        tb.put_xmm(d.rm);
        tb.put_str(" >> (__k * 8U)) & 0x80ULL) != 0ULL) __m |= (1U << __k); "
                   "if (((");
        tb.put_xmm_hi(d.rm);
        tb.put_str(" >> (__k * 8U)) & 0x80ULL) != 0ULL) __m |= (1U << (__k + 8U)); } ");
        emit_gpr_write_prefix(tb, d.reg, d.op_size, true);
        tb.put_str("__m");
        emit_gpr_write_suffix(tb, d.op_size, true);
        tb.put_str(" }\n");
      } else if (d.opcode2 == 0x71u || d.opcode2 == 0x72u || d.opcode2 == 0x73u) {
        // Immediate packed shifts: dst is xmm = d.rm
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const uint32_t sh = static_cast<uint32_t>(d.imm & 0xff);
        if (d.opcode2 == 0x73u && (grp == 3u || grp == 7u)) {
          // psrldq / pslldq (byte shift right/left on 128-bit reg)
          const uint32_t nb = (sh > 16u) ? 16u : sh;
          tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.rm);
          tb.put_str(", __d1 = "); tb.put_xmm_hi(d.rm); tb.put_str("; ");
          if (nb == 16u) {
            tb.put_xmm(d.rm); tb.put_str(" = 0; "); tb.put_xmm_hi(d.rm); tb.put_str(" = 0; }\n");
          } else if (nb == 0u) {
            tb.put_str("(void)__d0; (void)__d1; }\n");
          } else if (grp == 3u) {
            // psrldq
            if (nb >= 8u) {
              tb.put_xmm(d.rm); tb.put_str(" = (__d1 >> "); tb.put_u64_dec((nb - 8u) * 8u);
              tb.put_str("); "); tb.put_xmm_hi(d.rm); tb.put_str(" = 0; }\n");
            } else {
              tb.put_xmm(d.rm); tb.put_str(" = (__d0 >> "); tb.put_u64_dec(nb * 8u);
              tb.put_str(") | (__d1 << "); tb.put_u64_dec((8u - nb) * 8u);
              tb.put_str("); "); tb.put_xmm_hi(d.rm); tb.put_str(" = (__d1 >> ");
              tb.put_u64_dec(nb * 8u); tb.put_str("); }\n");
            }
          } else {
            // pslldq
            if (nb >= 8u) {
              tb.put_xmm_hi(d.rm); tb.put_str(" = (__d0 << "); tb.put_u64_dec((nb - 8u) * 8u);
              tb.put_str("); "); tb.put_xmm(d.rm); tb.put_str(" = 0; }\n");
            } else {
              tb.put_xmm_hi(d.rm); tb.put_str(" = (__d1 << "); tb.put_u64_dec(nb * 8u);
              tb.put_str(") | (__d0 >> "); tb.put_u64_dec((8u - nb) * 8u);
              tb.put_str("); "); tb.put_xmm(d.rm); tb.put_str(" = (__d0 << ");
              tb.put_u64_dec(nb * 8u); tb.put_str("); }\n");
            }
          }
        } else if (d.opcode2 == 0x73u) {
          // psrlq / psllq imm8
          const bool is_left = (grp == 6u);
          if (sh >= 64u) {
            tb.put_xmm(d.rm); tb.put_str(" = 0; ");
            tb.put_xmm_hi(d.rm); tb.put_str(" = 0;\n");
          } else {
            tb.put_xmm(d.rm); tb.put_str(is_left ? " <<= " : " >>= "); tb.put_u64_dec(sh);
            tb.put_str("; ");
            tb.put_xmm_hi(d.rm); tb.put_str(is_left ? " <<= " : " >>= "); tb.put_u64_dec(sh);
            tb.put_str(";\n");
          }
        } else if (d.opcode2 == 0x72u) {
          // psrld / psrad / pslld imm8
          const uint32_t c = (grp == 4u && sh > 31u) ? 31u : sh;
          tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.rm);
          tb.put_str(", __d1 = "); tb.put_xmm_hi(d.rm);
          tb.put_str(", __r0 = 0, __r1 = 0; ");
          if (grp == 4u || sh < 32u) {
            tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { ");
            tb.put_str("uint32 __a0 = (uint32)(__d0 >> (__k * 32U)), __a1 = (uint32)(__d1 >> (__k * 32U)); ");
            if (grp == 2u) {
              tb.put_str("uint32 __b0 = __a0 >> "); tb.put_u64_dec(c);
              tb.put_str(", __b1 = __a1 >> "); tb.put_u64_dec(c); tb.put_str("; ");
            } else if (grp == 4u) {
              tb.put_str("uint32 __b0 = (uint32)((int32)__a0 >> "); tb.put_u64_dec(c);
              tb.put_str("), __b1 = (uint32)((int32)__a1 >> "); tb.put_u64_dec(c); tb.put_str("); ");
            } else {
              tb.put_str("uint32 __b0 = __a0 << "); tb.put_u64_dec(c);
              tb.put_str(", __b1 = __a1 << "); tb.put_u64_dec(c); tb.put_str("; ");
            }
            tb.put_str("__r0 |= (uint64)__b0 << (__k * 32U); __r1 |= (uint64)__b1 << (__k * 32U); } ");
          }
          tb.put_xmm(d.rm); tb.put_str(" = __r0; ");
          tb.put_xmm_hi(d.rm); tb.put_str(" = __r1; }\n");
        } else {
          // psrlw / psraw / psllw imm8
          const uint32_t c = (grp == 4u && sh > 15u) ? 15u : sh;
          tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.rm);
          tb.put_str(", __d1 = "); tb.put_xmm_hi(d.rm);
          tb.put_str(", __r0 = 0, __r1 = 0; ");
          if (grp == 4u || sh < 16u) {
            tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { ");
            tb.put_str("uint16 __a0 = (uint16)(__d0 >> (__k * 16U)), __a1 = (uint16)(__d1 >> (__k * 16U)); ");
            if (grp == 2u) {
              tb.put_str("uint16 __b0 = (uint16)(__a0 >> "); tb.put_u64_dec(c);
              tb.put_str("), __b1 = (uint16)(__a1 >> "); tb.put_u64_dec(c); tb.put_str("); ");
            } else if (grp == 4u) {
              tb.put_str("uint16 __b0 = (uint16)((int16)__a0 >> "); tb.put_u64_dec(c);
              tb.put_str("), __b1 = (uint16)((int16)__a1 >> "); tb.put_u64_dec(c); tb.put_str("); ");
            } else {
              tb.put_str("uint16 __b0 = (uint16)(__a0 << "); tb.put_u64_dec(c);
              tb.put_str("), __b1 = (uint16)(__a1 << "); tb.put_u64_dec(c); tb.put_str("); ");
            }
            tb.put_str("__r0 |= (uint64)__b0 << (__k * 16U); __r1 |= (uint64)__b1 << (__k * 16U); } ");
          }
          tb.put_xmm(d.rm); tb.put_str(" = __r0; ");
          tb.put_xmm_hi(d.rm); tb.put_str(" = __r1; }\n");
        }
      } else if (d.opcode2 == 0x3au && (gi.sse_op3 == 0x14u || gi.sse_op3 == 0x15u || gi.sse_op3 == 0x16u)) {
        // pextrb / pextrw / pextrd / pextrq r/m, xmm, imm8
        const uint8_t bw = (gi.sse_op3 == 0x14u) ? 8u : (gi.sse_op3 == 0x15u) ? 16u : (d.op_size == 64u ? 64u : 32u);
        const uint32_t mask_l = (bw == 8u) ? 15u : (bw == 16u) ? 7u : (bw == 32u) ? 3u : 1u;
        const uint32_t lane = static_cast<uint32_t>(d.imm) & mask_l;
        const uint32_t per_q = 64u / bw;
        const bool hi = (lane >= per_q);
        const uint32_t sh = (lane % per_q) * bw;
        tb.put_str("{ uint64 __ev = (");
        if (hi) tb.put_xmm_hi(d.reg); else tb.put_xmm(d.reg);
        tb.put_str(" >> "); tb.put_u64_dec(sh);
        tb.put_str(")");
        if (bw == 8u) tb.put_str(" & 0xffULL");
        else if (bw == 16u) tb.put_str(" & 0xffffULL");
        else if (bw == 32u) tb.put_str(" & 0xffffffffULL");
        tb.put_str("; ");
        if (mod == 3u) {
          emit_gpr_write_prefix(tb, d.rm, d.op_size, true);
          tb.put_str("__ev");
          emit_gpr_write_suffix(tb, d.op_size, true);
        } else {
          emit_mem_deref(tb, d, bw, globals, global_count);
          tb.put_str(" = ("); tb.put_str(width_to_uint_type(bw)); tb.put_str(")__ev;");
        }
        tb.put_str(" }\n");
      } else if (d.opcode2 == 0x3au && (gi.sse_op3 == 0x20u || gi.sse_op3 == 0x22u)) {
        // pinsrb / pinsrd / pinsrq xmm, r/m, imm8
        const uint8_t bw = pinsr_source_width(d);
        if (!bw) return HEX_ERR_UNSUPPORTED;
        const uint32_t mask_l = (bw == 8u) ? 15u : (bw == 32u) ? 3u : 1u;
        const uint32_t lane = static_cast<uint32_t>(d.imm) & mask_l;
        const uint32_t per_q = 64u / bw;
        const bool hi = (lane >= per_q);
        const uint32_t sh = (lane % per_q) * bw;
        tb.put_str("{ uint64 __iv = (uint64)");
        if (mod == 3u) emit_gpr_read(tb, d.rm, bw);
        else emit_mem_deref(tb, d, bw, globals, global_count);
        tb.put_str("; ");
        if (hi) tb.put_xmm_hi(d.reg); else tb.put_xmm(d.reg);
        if (bw == 64u) {
          tb.put_str(" = __iv; }\n");
        } else {
          const char* lmask = (bw == 8u) ? "0xffULL" : "0xffffffffULL";
          tb.put_str(" = (");
          if (hi) tb.put_xmm_hi(d.reg); else tb.put_xmm(d.reg);
          tb.put_str(" & ~("); tb.put_str(lmask); tb.put_str(" << "); tb.put_u64_dec(sh);
          tb.put_str(")) | ((__iv & "); tb.put_str(lmask); tb.put_str(") << "); tb.put_u64_dec(sh);
          tb.put_str("); }\n");
        }
      } else {
        // All remaining 128-bit packed binary/unary ops (SSE2/SSSE3/SSE4.1)
        tb.put_str("{ uint64 __d0 = "); tb.put_xmm(d.reg);
        tb.put_str(", __d1 = "); tb.put_xmm_hi(d.reg);
        // PR #10315, test_packed_memory_widths: PMOVZXBD reads m32,
        // not m128. Copy the precise source once, including unaligned data.
        const uint8_t sub = gi.sse_op3 & 15u;
        const bool widen = d.opcode2 == 0x38u && (gi.sse_op3 & 0xe0u) == 0x20u && sub < 6u;
        const bool insert = d.opcode2 == 0x3au && gi.sse_op3 == 0x21u;
        if (mod != 3u && (widen || insert)) {
          constexpr uint8_t source_bytes[] = {8u, 4u, 2u, 8u, 4u, 8u};
          tb.put_str(", __s0 = 0, __r0 = 0, __r1 = 0; __builtin_memcpy(&__s0, (const void*)(uintptr_t)(");
          emit_mem_addr_expr(tb, d, globals, global_count);
          tb.put_str("), ");
          tb.put_u64_dec(insert ? 4u : source_bytes[sub]);
          tb.put_str("); ");
        } else {
          tb.put_str(", __s0 = ");
          if (mod == 3u) tb.put_xmm(d.rm);
          else emit_xmm_mem_u64(tb, d, false, globals, global_count);
          tb.put_str(", __s1 = ");
          if (mod == 3u) tb.put_xmm_hi(d.rm);
          else emit_xmm_mem_u64(tb, d, true, globals, global_count);
          tb.put_str(", __r0 = 0, __r1 = 0; ");
        }

        if (d.opcode2 == 0xd4u) {
          // paddq
          tb.put_str("__r0 = __d0 + __s0; __r1 = __d1 + __s1; ");
        } else if (d.opcode2 == 0xfcu || d.opcode2 == 0xf8u) {
          // paddb / psubb
          const char* op = (d.opcode2 == 0xfcu) ? " + " : " - ";
          tb.put_str("for (uint32 __k = 0U; __k < 8U; ++__k) { "
                     "__r0 |= (uint64)(uint8)((uint8)(__d0 >> (__k * 8U))");
          tb.put_str(op);
          tb.put_str("(uint8)(__s0 >> (__k * 8U))) << (__k * 8U); "
                     "__r1 |= (uint64)(uint8)((uint8)(__d1 >> (__k * 8U))");
          tb.put_str(op);
          tb.put_str("(uint8)(__s1 >> (__k * 8U))) << (__k * 8U); } ");
        } else if (d.opcode2 == 0xfdu || d.opcode2 == 0xf9u) {
          // paddw / psubw
          const char* op = (d.opcode2 == 0xfdu) ? " + " : " - ";
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                     "__r0 |= (uint64)(uint16)((uint16)(__d0 >> (__k * 16U))");
          tb.put_str(op);
          tb.put_str("(uint16)(__s0 >> (__k * 16U))) << (__k * 16U); "
                     "__r1 |= (uint64)(uint16)((uint16)(__d1 >> (__k * 16U))");
          tb.put_str(op);
          tb.put_str("(uint16)(__s1 >> (__k * 16U))) << (__k * 16U); } ");
        } else if (d.opcode2 == 0xfeu || d.opcode2 == 0xfau) {
          // paddd / psubd
          const char* op = (d.opcode2 == 0xfeu) ? " + " : " - ";
          tb.put_str("__r0 = (uint64)(uint32)((uint32)__d0");
          tb.put_str(op);
          tb.put_str("(uint32)__s0) | ((uint64)(uint32)((uint32)(__d0 >> 32)");
          tb.put_str(op);
          tb.put_str("(uint32)(__s0 >> 32)) << 32); "
                     "__r1 = (uint64)(uint32)((uint32)__d1");
          tb.put_str(op);
          tb.put_str("(uint32)__s1) | ((uint64)(uint32)((uint32)(__d1 >> 32)");
          tb.put_str(op);
          tb.put_str("(uint32)(__s1 >> 32)) << 32); ");
        } else if (d.opcode2 == 0xf4u) {
          // pmuludq: unsigned 32x32->64 of even lanes
          tb.put_str("__r0 = (uint64)(uint32)__d0 * (uint64)(uint32)__s0; "
                     "__r1 = (uint64)(uint32)__d1 * (uint64)(uint32)__s1; ");
        } else if (d.opcode2 == 0xd5u || d.opcode2 == 0xe5u || d.opcode2 == 0xe4u) {
          // pmullw / pmulhw / pmulhuw
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { ");
          if (d.opcode2 == 0xd5u) {
            tb.put_str("uint16 __v0 = (uint16)((uint16)(__d0 >> (__k * 16U)) * (uint16)(__s0 >> (__k * 16U))); "
                       "uint16 __v1 = (uint16)((uint16)(__d1 >> (__k * 16U)) * (uint16)(__s1 >> (__k * 16U))); ");
          } else if (d.opcode2 == 0xe5u) {
            tb.put_str("uint16 __v0 = (uint16)(((int32)(int16)(__d0 >> (__k * 16U)) * (int32)(int16)(__s0 >> (__k * 16U))) >> 16); "
                       "uint16 __v1 = (uint16)(((int32)(int16)(__d1 >> (__k * 16U)) * (int32)(int16)(__s1 >> (__k * 16U))) >> 16); ");
          } else {
            tb.put_str("uint16 __v0 = (uint16)(((uint32)(uint16)(__d0 >> (__k * 16U)) * (uint32)(uint16)(__s0 >> (__k * 16U))) >> 16); "
                       "uint16 __v1 = (uint16)(((uint32)(uint16)(__d1 >> (__k * 16U)) * (uint32)(uint16)(__s1 >> (__k * 16U))) >> 16); ");
          }
          tb.put_str("__r0 |= (uint64)__v0 << (__k * 16U); __r1 |= (uint64)__v1 << (__k * 16U); } ");
        } else if (d.opcode2 == 0xf5u) {
          // pmaddwd
          tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                     "int32 __p0 = (int32)(int16)(__d0 >> (__k * 32U)) * (int32)(int16)(__s0 >> (__k * 32U)) + "
                     "(int32)(int16)(__d0 >> (__k * 32U + 16U)) * (int32)(int16)(__s0 >> (__k * 32U + 16U)); "
                     "int32 __p1 = (int32)(int16)(__d1 >> (__k * 32U)) * (int32)(int16)(__s1 >> (__k * 32U)) + "
                     "(int32)(int16)(__d1 >> (__k * 32U + 16U)) * (int32)(int16)(__s1 >> (__k * 32U + 16U)); "
                     "__r0 |= (uint64)(uint32)__p0 << (__k * 32U); __r1 |= (uint64)(uint32)__p1 << (__k * 32U); } ");
        } else if (d.opcode2 == 0xf6u) {
          // psadbw
          tb.put_str("for (uint32 __k = 0U; __k < 8U; ++__k) { "
                     "int32 __x0 = (int32)(uint8)(__d0 >> (__k * 8U)) - (int32)(uint8)(__s0 >> (__k * 8U)); "
                     "int32 __x1 = (int32)(uint8)(__d1 >> (__k * 8U)) - (int32)(uint8)(__s1 >> (__k * 8U)); "
                     "__r0 += (uint64)(__x0 < 0 ? -__x0 : __x0); __r1 += (uint64)(__x1 < 0 ? -__x1 : __x1); } ");
        } else if (d.opcode2 == 0x70u) {
          // pshufd / pshuflw / pshufhw
          const uint32_t imm = static_cast<uint32_t>(d.imm & 0xff);
          if (gi.sse_pfx == 2u) {
            // pshuflw
            tb.put_str("__r1 = __s1; ");
            for (uint32_t k = 0u; k < 4u; ++k) {
              const uint32_t sel = (imm >> (k * 2u)) & 3u;
              tb.put_str("__r0 |= ((__s0 >> "); tb.put_u64_dec(sel * 16u);
              tb.put_str(") & 0xffffULL) << "); tb.put_u64_dec(k * 16u); tb.put_str("; ");
            }
          } else if (gi.sse_pfx == 3u) {
            // pshufhw
            tb.put_str("__r0 = __s0; ");
            for (uint32_t k = 0u; k < 4u; ++k) {
              const uint32_t sel = (imm >> (k * 2u)) & 3u;
              tb.put_str("__r1 |= ((__s1 >> "); tb.put_u64_dec(sel * 16u);
              tb.put_str(") & 0xffffULL) << "); tb.put_u64_dec(k * 16u); tb.put_str("; ");
            }
          } else {
            // pshufd: 4x32-bit full 128-bit shuffle
            const uint32_t s0 = imm & 3u;
            const uint32_t s1 = (imm >> 2u) & 3u;
            const uint32_t s2 = (imm >> 4u) & 3u;
            const uint32_t s3 = (imm >> 6u) & 3u;
            auto emit_pick32 = [&](uint32_t sel) {
              tb.put_str(sel >= 2u ? "(uint32)(__s1" : "(uint32)(__s0");
              if ((sel & 1u) != 0u) tb.put_str(" >> 32)");
              else tb.put_str(")");
            };
            tb.put_str("__r0 = (uint64)"); emit_pick32(s0);
            tb.put_str(" | ((uint64)"); emit_pick32(s1); tb.put_str(" << 32); ");
            tb.put_str("__r1 = (uint64)"); emit_pick32(s2);
            tb.put_str(" | ((uint64)"); emit_pick32(s3); tb.put_str(" << 32); ");
          }
        } else if (d.opcode2 == 0xc6u) {
          // shufps / shufpd
          const uint32_t imm = static_cast<uint32_t>(d.imm & 0xff);
          if (gi.sse_pfx == 1u) {
            tb.put_str("__r0 = "); tb.put_str((imm & 1u) ? "__d1" : "__d0");
            tb.put_str("; __r1 = "); tb.put_str((imm & 2u) ? "__s1" : "__s0"); tb.put_str("; ");
          } else {
            auto emit_ps = [&](bool src, uint32_t sel) {
              tb.put_str(src ? (sel >= 2u ? "(uint32)(__s1" : "(uint32)(__s0")
                             : (sel >= 2u ? "(uint32)(__d1" : "(uint32)(__d0"));
              if ((sel & 1u) != 0u) tb.put_str(" >> 32)");
              else tb.put_str(")");
            };
            tb.put_str("__r0 = (uint64)"); emit_ps(false, imm & 3u);
            tb.put_str(" | ((uint64)"); emit_ps(false, (imm >> 2u) & 3u); tb.put_str(" << 32); ");
            tb.put_str("__r1 = (uint64)"); emit_ps(true, (imm >> 4u) & 3u);
            tb.put_str(" | ((uint64)"); emit_ps(true, (imm >> 6u) & 3u); tb.put_str(" << 32); ");
          }
        } else if (d.opcode2 == 0x6cu || (d.opcode2 == 0x14u && gi.sse_pfx == 1u)) {
          // punpcklqdq / unpcklpd
          tb.put_str("__r0 = __d0; __r1 = __s0; ");
        } else if (d.opcode2 == 0x6du || (d.opcode2 == 0x15u && gi.sse_pfx == 1u)) {
          // punpckhqdq / unpckhpd
          tb.put_str("__r0 = __d1; __r1 = __s1; ");
        } else if (d.opcode2 == 0x62u || (d.opcode2 == 0x14u && gi.sse_pfx == 0u)) {
          // punpckldq / unpcklps
          tb.put_str("__r0 = (uint64)(uint32)__d0 | ((uint64)(uint32)__s0 << 32); "
                     "__r1 = (uint64)(uint32)(__d0 >> 32) | ((uint64)(uint32)(__s0 >> 32) << 32); ");
        } else if (d.opcode2 == 0x6au || (d.opcode2 == 0x15u && gi.sse_pfx == 0u)) {
          // punpckhdq / unpckhps
          tb.put_str("__r0 = (uint64)(uint32)__d1 | ((uint64)(uint32)__s1 << 32); "
                     "__r1 = (uint64)(uint32)(__d1 >> 32) | ((uint64)(uint32)(__s1 >> 32) << 32); ");
        } else if (d.opcode2 == 0x61u || d.opcode2 == 0x69u) {
          // punpcklwd / punpckhwd
          const char* src = (d.opcode2 == 0x61u) ? "0" : "1";
          tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                     "__r0 |= (uint64)(uint16)(__d"); tb.put_str(src);
          tb.put_str(" >> (__k * 16U)) << (__k * 32U); "
                     "__r0 |= (uint64)(uint16)(__s"); tb.put_str(src);
          tb.put_str(" >> (__k * 16U)) << (__k * 32U + 16U); "
                     "__r1 |= (uint64)(uint16)(__d"); tb.put_str(src);
          tb.put_str(" >> (__k * 16U + 32U)) << (__k * 32U); "
                     "__r1 |= (uint64)(uint16)(__s"); tb.put_str(src);
          tb.put_str(" >> (__k * 16U + 32U)) << (__k * 32U + 16U); } ");
        } else if (d.opcode2 == 0x60u || d.opcode2 == 0x68u) {
          // punpcklbw / punpckhbw
          const char* src = (d.opcode2 == 0x60u) ? "0" : "1";
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                     "__r0 |= (uint64)(uint8)(__d"); tb.put_str(src);
          tb.put_str(" >> (__k * 8U)) << (__k * 16U); "
                     "__r0 |= (uint64)(uint8)(__s"); tb.put_str(src);
          tb.put_str(" >> (__k * 8U)) << (__k * 16U + 8U); "
                     "__r1 |= (uint64)(uint8)(__d"); tb.put_str(src);
          tb.put_str(" >> (__k * 8U + 32U)) << (__k * 16U); "
                     "__r1 |= (uint64)(uint8)(__s"); tb.put_str(src);
          tb.put_str(" >> (__k * 8U + 32U)) << (__k * 16U + 8U); } ");
        } else if (d.opcode2 == 0x74u || d.opcode2 == 0x64u) {
          // pcmpeqb / pcmpgtb
          const char* op = (d.opcode2 == 0x74u) ? "==" : ">";
          tb.put_str("for (uint32 __k = 0U; __k < 8U; ++__k) { "
                     "if ((int8)(__d0 >> (__k * 8U)) "); tb.put_str(op);
          tb.put_str(" (int8)(__s0 >> (__k * 8U))) __r0 |= 0xffULL << (__k * 8U); "
                     "if ((int8)(__d1 >> (__k * 8U)) "); tb.put_str(op);
          tb.put_str(" (int8)(__s1 >> (__k * 8U))) __r1 |= 0xffULL << (__k * 8U); } ");
        } else if (d.opcode2 == 0x75u || d.opcode2 == 0x65u) {
          // pcmpeqw / pcmpgtw
          const char* op = (d.opcode2 == 0x75u) ? "==" : ">";
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                     "if ((int16)(__d0 >> (__k * 16U)) "); tb.put_str(op);
          tb.put_str(" (int16)(__s0 >> (__k * 16U))) __r0 |= 0xffffULL << (__k * 16U); "
                     "if ((int16)(__d1 >> (__k * 16U)) "); tb.put_str(op);
          tb.put_str(" (int16)(__s1 >> (__k * 16U))) __r1 |= 0xffffULL << (__k * 16U); } ");
        } else if (d.opcode2 == 0x76u || d.opcode2 == 0x66u) {
          // pcmpeqd / pcmpgtd
          const char* op = (d.opcode2 == 0x76u) ? "==" : ">";
          tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                     "if ((int32)(__d0 >> (__k * 32U)) "); tb.put_str(op);
          tb.put_str(" (int32)(__s0 >> (__k * 32U))) __r0 |= 0xffffffffULL << (__k * 32U); "
                     "if ((int32)(__d1 >> (__k * 32U)) "); tb.put_str(op);
          tb.put_str(" (int32)(__s1 >> (__k * 32U))) __r1 |= 0xffffffffULL << (__k * 32U); } ");
        } else if (d.opcode2 == 0xdau || d.opcode2 == 0xdeu) {
          // pminub / pmaxub
          const char* op = (d.opcode2 == 0xdau) ? "<" : ">";
          tb.put_str("for (uint32 __k = 0U; __k < 8U; ++__k) { "
                     "uint8 __a0 = (uint8)(__d0 >> (__k * 8U)), __b0 = (uint8)(__s0 >> (__k * 8U)); "
                     "uint8 __a1 = (uint8)(__d1 >> (__k * 8U)), __b1 = (uint8)(__s1 >> (__k * 8U)); "
                     "__r0 |= (uint64)(__a0 "); tb.put_str(op); tb.put_str(" __b0 ? __a0 : __b0) << (__k * 8U); "
                     "__r1 |= (uint64)(__a1 "); tb.put_str(op); tb.put_str(" __b1 ? __a1 : __b1) << (__k * 8U); } ");
        } else if (d.opcode2 == 0xeau || d.opcode2 == 0xeeu) {
          // pminsw / pmaxsw
          const char* op = (d.opcode2 == 0xeau) ? "<" : ">";
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                     "int16 __a0 = (int16)(__d0 >> (__k * 16U)), __b0 = (int16)(__s0 >> (__k * 16U)); "
                     "int16 __a1 = (int16)(__d1 >> (__k * 16U)), __b1 = (int16)(__s1 >> (__k * 16U)); "
                     "__r0 |= (uint64)(uint16)(__a0 "); tb.put_str(op); tb.put_str(" __b0 ? __a0 : __b0) << (__k * 16U); "
                     "__r1 |= (uint64)(uint16)(__a1 "); tb.put_str(op); tb.put_str(" __b1 ? __a1 : __b1) << (__k * 16U); } ");
        } else if (d.opcode2 == 0xd1u || d.opcode2 == 0xe1u || d.opcode2 == 0xf1u) {
          // psrlw / psraw / psllw reg
          const uint32_t maxs = (d.opcode2 == 0xe1u) ? 15u : 16u;
          tb.put_str("uint64 __cnt = __s0; if (__cnt > "); tb.put_u64_dec(maxs);
          tb.put_str(") __cnt = "); tb.put_u64_dec(maxs); tb.put_str("; ");
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { ");
          if (d.opcode2 == 0xd1u) {
            tb.put_str("if (__cnt < 16U) { __r0 |= (uint64)(uint16)((uint16)(__d0 >> (__k * 16U)) >> __cnt) << (__k * 16U); "
                       "__r1 |= (uint64)(uint16)((uint16)(__d1 >> (__k * 16U)) >> __cnt) << (__k * 16U); } } ");
          } else if (d.opcode2 == 0xe1u) {
            tb.put_str("__r0 |= (uint64)(uint16)((int16)(__d0 >> (__k * 16U)) >> __cnt) << (__k * 16U); "
                       "__r1 |= (uint64)(uint16)((int16)(__d1 >> (__k * 16U)) >> __cnt) << (__k * 16U); } ");
          } else {
            tb.put_str("if (__cnt < 16U) { __r0 |= (uint64)(uint16)((uint16)(__d0 >> (__k * 16U)) << __cnt) << (__k * 16U); "
                       "__r1 |= (uint64)(uint16)((uint16)(__d1 >> (__k * 16U)) << __cnt) << (__k * 16U); } } ");
          }
        } else if (d.opcode2 == 0xd2u || d.opcode2 == 0xe2u || d.opcode2 == 0xf2u) {
          // psrld / psrad / pslld reg
          const uint32_t maxs = (d.opcode2 == 0xe2u) ? 31u : 32u;
          tb.put_str("uint64 __cnt = __s0; if (__cnt > "); tb.put_u64_dec(maxs);
          tb.put_str(") __cnt = "); tb.put_u64_dec(maxs); tb.put_str("; ");
          tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { ");
          if (d.opcode2 == 0xd2u) {
            tb.put_str("if (__cnt < 32U) { __r0 |= (uint64)(uint32)((uint32)(__d0 >> (__k * 32U)) >> __cnt) << (__k * 32U); "
                       "__r1 |= (uint64)(uint32)((uint32)(__d1 >> (__k * 32U)) >> __cnt) << (__k * 32U); } } ");
          } else if (d.opcode2 == 0xe2u) {
            tb.put_str("__r0 |= (uint64)(uint32)((int32)(__d0 >> (__k * 32U)) >> __cnt) << (__k * 32U); "
                       "__r1 |= (uint64)(uint32)((int32)(__d1 >> (__k * 32U)) >> __cnt) << (__k * 32U); } ");
          } else {
            tb.put_str("if (__cnt < 32U) { __r0 |= (uint64)(uint32)((uint32)(__d0 >> (__k * 32U)) << __cnt) << (__k * 32U); "
                       "__r1 |= (uint64)(uint32)((uint32)(__d1 >> (__k * 32U)) << __cnt) << (__k * 32U); } } ");
          }
        } else if (d.opcode2 == 0xd3u || d.opcode2 == 0xf3u) {
          // psrlq / psllq reg
          const char* op = (d.opcode2 == 0xd3u) ? " >> " : " << ";
          tb.put_str("if (__s0 < 64ULL) { __r0 = __d0"); tb.put_str(op); tb.put_str("__s0; __r1 = __d1"); tb.put_str(op); tb.put_str("__s0; } ");
        } else if (d.opcode2 == 0x63u || d.opcode2 == 0x67u) {
          // packsswb / packuswb
          const bool uns = (d.opcode2 == 0x67u);
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                     "int32 __a0 = (int16)(__d0 >> (__k * 16U)), __a1 = (int16)(__d1 >> (__k * 16U)); "
                     "int32 __b0 = (int16)(__s0 >> (__k * 16U)), __b1 = (int16)(__s1 >> (__k * 16U)); ");
          if (uns) {
            tb.put_str("__r0 |= (uint64)(uint8)(__a0 < 0 ? 0 : __a0 > 255 ? 255 : __a0) << (__k * 8U); "
                       "__r0 |= (uint64)(uint8)(__a1 < 0 ? 0 : __a1 > 255 ? 255 : __a1) << (__k * 8U + 32U); "
                       "__r1 |= (uint64)(uint8)(__b0 < 0 ? 0 : __b0 > 255 ? 255 : __b0) << (__k * 8U); "
                       "__r1 |= (uint64)(uint8)(__b1 < 0 ? 0 : __b1 > 255 ? 255 : __b1) << (__k * 8U + 32U); } ");
          } else {
            tb.put_str("__r0 |= (uint64)(uint8)(__a0 < -128 ? -128 : __a0 > 127 ? 127 : __a0) << (__k * 8U); "
                       "__r0 |= (uint64)(uint8)(__a1 < -128 ? -128 : __a1 > 127 ? 127 : __a1) << (__k * 8U + 32U); "
                       "__r1 |= (uint64)(uint8)(__b0 < -128 ? -128 : __b0 > 127 ? 127 : __b0) << (__k * 8U); "
                       "__r1 |= (uint64)(uint8)(__b1 < -128 ? -128 : __b1 > 127 ? 127 : __b1) << (__k * 8U + 32U); } ");
          }
        } else if (d.opcode2 == 0x6bu) {
          // packssdw
          tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                     "int32 __a0 = (int32)(__d0 >> (__k * 32U)), __a1 = (int32)(__d1 >> (__k * 32U)); "
                     "int32 __b0 = (int32)(__s0 >> (__k * 32U)), __b1 = (int32)(__s1 >> (__k * 32U)); "
                     "__r0 |= (uint64)(uint16)(__a0 < -32768 ? -32768 : __a0 > 32767 ? 32767 : __a0) << (__k * 16U); "
                     "__r0 |= (uint64)(uint16)(__a1 < -32768 ? -32768 : __a1 > 32767 ? 32767 : __a1) << (__k * 16U + 32U); "
                     "__r1 |= (uint64)(uint16)(__b0 < -32768 ? -32768 : __b0 > 32767 ? 32767 : __b0) << (__k * 16U); "
                     "__r1 |= (uint64)(uint16)(__b1 < -32768 ? -32768 : __b1 > 32767 ? 32767 : __b1) << (__k * 16U + 32U); } ");
        } else if (d.opcode2 == 0x38u) {
          const uint8_t op3 = gi.sse_op3;
          if (op3 == 0x00u) {
            // pshufb
            tb.put_str("for (uint32 __k = 0U; __k < 16U; ++__k) { "
                       "uint8 __ctrl = (uint8)((__k < 8U ? __s0 : __s1) >> ((__k & 7U) * 8U)); "
                       "if ((__ctrl & 0x80U) == 0U) { uint32 __idx = __ctrl & 15U; "
                       "uint8 __b = (uint8)((__idx < 8U ? __d0 : __d1) >> ((__idx & 7U) * 8U)); "
                       "if (__k < 8U) __r0 |= (uint64)__b << (__k * 8U); "
                       "else __r1 |= (uint64)__b << ((__k - 8U) * 8U); } } ");
          } else if (op3 == 0x01u || op3 == 0x05u) {
            const char* op = (op3 == 0x01u) ? "+" : "-";
            tb.put_str("uint16 __w[8]; for (uint32 __k = 0U; __k < 4U; ++__k) { __w[__k] = (uint16)(__d0 >> (__k * 16U)); __w[__k + 4U] = (uint16)(__d1 >> (__k * 16U)); } "
                       "uint16 __v[8]; for (uint32 __k = 0U; __k < 4U; ++__k) { __v[__k] = (uint16)(__s0 >> (__k * 16U)); __v[__k + 4U] = (uint16)(__s1 >> (__k * 16U)); } "
                       "for (uint32 __k = 0U; __k < 4U; ++__k) { "
                       "__r0 |= (uint64)(uint16)(__w[2U * __k] "); tb.put_str(op); tb.put_str(" __w[2U * __k + 1U]) << (__k * 16U); "
                       "__r1 |= (uint64)(uint16)(__v[2U * __k] "); tb.put_str(op); tb.put_str(" __v[2U * __k + 1U]) << (__k * 16U); } ");
          } else if (op3 == 0x02u || op3 == 0x06u) {
            const char* op = (op3 == 0x02u) ? "+" : "-";
            tb.put_str("uint32 __d[4] = { (uint32)__d0, (uint32)(__d0 >> 32U), (uint32)__d1, (uint32)(__d1 >> 32U) }; "
                       "uint32 __s[4] = { (uint32)__s0, (uint32)(__s0 >> 32U), (uint32)__s1, (uint32)(__s1 >> 32U) }; "
                       "__r0 = (uint64)(uint32)(__d[0] "); tb.put_str(op); tb.put_str(" __d[1]) | ((uint64)(uint32)(__d[2] "); tb.put_str(op); tb.put_str(" __d[3]) << 32U); "
                       "__r1 = (uint64)(uint32)(__s[0] "); tb.put_str(op); tb.put_str(" __s[1]) | ((uint64)(uint32)(__s[2] "); tb.put_str(op); tb.put_str(" __s[3]) << 32U); ");
          } else if (op3 == 0x10u) {
            tb.put_str("uint64 __m0 = xmm0, __m1 = xmm0_hi; "
                       "for (uint32 __k = 0U; __k < 8U; ++__k) { "
                       "__r0 |= ((((__m0 >> (__k * 8U)) & 0x80ULL) ? __s0 : __d0) & (0xFFULL << (__k * 8U))); "
                       "__r1 |= ((((__m1 >> (__k * 8U)) & 0x80ULL) ? __s1 : __d1) & (0xFFULL << (__k * 8U))); } ");
          } else if (op3 == 0x14u) {
            tb.put_str("uint64 __m0 = xmm0, __m1 = xmm0_hi; "
                       "for (uint32 __k = 0U; __k < 2U; ++__k) { "
                       "__r0 |= ((((__m0 >> (__k * 32U + 31U)) & 1ULL) ? __s0 : __d0) & (0xFFFFFFFFULL << (__k * 32U))); "
                       "__r1 |= ((((__m1 >> (__k * 32U + 31U)) & 1ULL) ? __s1 : __d1) & (0xFFFFFFFFULL << (__k * 32U))); } ");
          } else if (op3 == 0x15u) {
            tb.put_str("__r0 = ((xmm0 >> 63U) & 1ULL) ? __s0 : __d0; "
                       "__r1 = ((xmm0_hi >> 63U) & 1ULL) ? __s1 : __d1; ");
          } else if (op3 == 0x37u) {
            tb.put_str("__r0 = ((int64)__d0 > (int64)__s0) ? ~0ULL : 0ULL; "
                       "__r1 = ((int64)__d1 > (int64)__s1) ? ~0ULL : 0ULL; ");
          } else if (op3 == 0x1cu) {
            // pabsb
            tb.put_str("for (uint32 __k = 0U; __k < 8U; ++__k) { "
                       "int32 __a0 = (int8)(__s0 >> (__k * 8U)), __a1 = (int8)(__s1 >> (__k * 8U)); "
                       "__r0 |= (uint64)(uint8)(__a0 < 0 ? -__a0 : __a0) << (__k * 8U); "
                       "__r1 |= (uint64)(uint8)(__a1 < 0 ? -__a1 : __a1) << (__k * 8U); } ");
          } else if (op3 == 0x1du) {
            // pabsw
            tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                       "int32 __a0 = (int16)(__s0 >> (__k * 16U)), __a1 = (int16)(__s1 >> (__k * 16U)); "
                       "__r0 |= (uint64)(uint16)(__a0 < 0 ? -__a0 : __a0) << (__k * 16U); "
                       "__r1 |= (uint64)(uint16)(__a1 < 0 ? -__a1 : __a1) << (__k * 16U); } ");
          } else if (op3 == 0x1eu) {
            // pabsd
            tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                       "uint32 __a0 = (uint32)(__s0 >> (__k * 32U)), __a1 = (uint32)(__s1 >> (__k * 32U)); "
                       "__r0 |= (uint64)(__a0 & 0x80000000U ? (0U - __a0) : __a0) << (__k * 32U); "
                       "__r1 |= (uint64)(__a1 & 0x80000000U ? (0U - __a1) : __a1) << (__k * 32U); } ");
          } else if (op3 == 0x28u) {
            // pmuldq: signed 32x32->64 of even lanes
            tb.put_str("__r0 = (uint64)((int64)(int32)__d0 * (int64)(int32)__s0); "
                       "__r1 = (uint64)((int64)(int32)__d1 * (int64)(int32)__s1); ");
          } else if (op3 == 0x29u) {
            // pcmpeqq
            tb.put_str("__r0 = (__d0 == __s0) ? ~0ULL : 0ULL; __r1 = (__d1 == __s1) ? ~0ULL : 0ULL; ");
          } else if (op3 == 0x40u) {
            // pmulld: 4x32-bit low multiply
            tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                       "__r0 |= (uint64)(uint32)((uint32)(__d0 >> (__k * 32U)) * (uint32)(__s0 >> (__k * 32U))) << (__k * 32U); "
                       "__r1 |= (uint64)(uint32)((uint32)(__d1 >> (__k * 32U)) * (uint32)(__s1 >> (__k * 32U))) << (__k * 32U); } ");
          } else if (op3 >= 0x38u && op3 <= 0x3fu) {
            // pminsb/sd/uw/ud (38..3B), pmaxsb/sd/uw/ud (3C..3F)
            const bool is_max = (op3 >= 0x3cu);
            const uint8_t sub = static_cast<uint8_t>(op3 & 3u);
            const char* op = is_max ? ">" : "<";
            if (sub == 0u) {
              tb.put_str("for (uint32 __k = 0U; __k < 8U; ++__k) { "
                         "int8 __a0 = (int8)(__d0 >> (__k * 8U)), __b0 = (int8)(__s0 >> (__k * 8U)); "
                         "int8 __a1 = (int8)(__d1 >> (__k * 8U)), __b1 = (int8)(__s1 >> (__k * 8U)); "
                         "__r0 |= (uint64)(uint8)(__a0 "); tb.put_str(op); tb.put_str(" __b0 ? __a0 : __b0) << (__k * 8U); "
                         "__r1 |= (uint64)(uint8)(__a1 "); tb.put_str(op); tb.put_str(" __b1 ? __a1 : __b1) << (__k * 8U); } ");
            } else if (sub == 1u) {
              tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                         "int32 __a0 = (int32)(__d0 >> (__k * 32U)), __b0 = (int32)(__s0 >> (__k * 32U)); "
                         "int32 __a1 = (int32)(__d1 >> (__k * 32U)), __b1 = (int32)(__s1 >> (__k * 32U)); "
                         "__r0 |= (uint64)(uint32)(__a0 "); tb.put_str(op); tb.put_str(" __b0 ? __a0 : __b0) << (__k * 32U); "
                         "__r1 |= (uint64)(uint32)(__a1 "); tb.put_str(op); tb.put_str(" __b1 ? __a1 : __b1) << (__k * 32U); } ");
            } else if (sub == 2u) {
              tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                         "uint16 __a0 = (uint16)(__d0 >> (__k * 16U)), __b0 = (uint16)(__s0 >> (__k * 16U)); "
                         "uint16 __a1 = (uint16)(__d1 >> (__k * 16U)), __b1 = (uint16)(__s1 >> (__k * 16U)); "
                         "__r0 |= (uint64)(__a0 "); tb.put_str(op); tb.put_str(" __b0 ? __a0 : __b0) << (__k * 16U); "
                         "__r1 |= (uint64)(__a1 "); tb.put_str(op); tb.put_str(" __b1 ? __a1 : __b1) << (__k * 16U); } ");
            } else {
              tb.put_str("for (uint32 __k = 0U; __k < 2U; ++__k) { "
                         "uint32 __a0 = (uint32)(__d0 >> (__k * 32U)), __b0 = (uint32)(__s0 >> (__k * 32U)); "
                         "uint32 __a1 = (uint32)(__d1 >> (__k * 32U)), __b1 = (uint32)(__s1 >> (__k * 32U)); "
                         "__r0 |= (uint64)(__a0 "); tb.put_str(op); tb.put_str(" __b0 ? __a0 : __b0) << (__k * 32U); "
                         "__r1 |= (uint64)(__a1 "); tb.put_str(op); tb.put_str(" __b1 ? __a1 : __b1) << (__k * 32U); } ");
            }
          } else if ((op3 >= 0x20u && op3 <= 0x25u) || (op3 >= 0x30u && op3 <= 0x35u)) {
            // pmovsx* (20..25) / pmovzx* (30..35)
            const bool is_sx = (op3 < 0x30u);
            const uint8_t sub = static_cast<uint8_t>(op3 & 0x0fu);
            const char* st = (sub <= 2u) ? (is_sx ? "int8" : "uint8") : (sub <= 4u) ? (is_sx ? "int16" : "uint16") : (is_sx ? "int32" : "uint32");
            const uint32_t sw = (sub <= 2u) ? 8u : (sub <= 4u) ? 16u : 32u;
            const uint32_t dw = (sub == 0u) ? 16u : (sub == 1u || sub == 3u) ? 32u : 64u;
            const char* dt = (dw == 16u) ? "uint16" : (dw == 32u) ? "uint32" : "uint64";
            const char* dts = (dw == 16u) ? "int16" : (dw == 32u) ? "int32" : "int64";
            const uint32_t nlanes = 128u / dw;
            const uint32_t per_q = 64u / dw;
            tb.put_str("for (uint32 __k = 0U; __k < "); tb.put_u64_dec(nlanes);
            tb.put_str("U; ++__k) { uint64 __v = (uint64)("); tb.put_str(dt); tb.put_str(")(");
            tb.put_str(is_sx ? dts : dt); tb.put_str(")("); tb.put_str(st);
            tb.put_str(")(__s0 >> (__k * "); tb.put_u64_dec(sw); tb.put_str("U)); "
                       "if (__k < "); tb.put_u64_dec(per_q);
            tb.put_str("U) __r0 |= __v << (__k * "); tb.put_u64_dec(dw);
            tb.put_str("U); else __r1 |= __v << ((__k - "); tb.put_u64_dec(per_q);
            tb.put_str("U) * "); tb.put_u64_dec(dw); tb.put_str("U); } ");
          }
        } else if (d.opcode2 == 0x3au && gi.sse_op3 == 0x0eu) {
          // pblendw imm8
          const uint32_t imm = static_cast<uint32_t>(d.imm & 0xff);
          tb.put_str("for (uint32 __k = 0U; __k < 4U; ++__k) { "
                     "__r0 |= (((("); tb.put_u64_dec(imm);
          tb.put_str("U >> __k) & 1U) ? __s0 : __d0) & (0xffffULL << (__k * 16U))); "
                     "__r1 |= (((("); tb.put_u64_dec(imm);
          tb.put_str("U >> (__k + 4U)) & 1U) ? __s1 : __d1) & (0xffffULL << (__k * 16U))); } ");
        } else if (d.opcode2 == 0x3au && gi.sse_op3 == 0x0fu) {
          // palignr imm8
          const uint32_t sh = static_cast<uint32_t>(d.imm & 0xff);
          if (sh < 32u) {
            tb.put_str("for (uint32 __k = 0U; __k < 16U; ++__k) { "
                       "uint32 __p = __k + "); tb.put_u64_dec(sh);
            tb.put_str("U; if (__p < 32U) { "
                       "uint64 __q = (__p < 8U) ? __s0 : (__p < 16U) ? __s1 : (__p < 24U) ? __d0 : __d1; "
                       "uint8 __b = (uint8)(__q >> ((__p & 7U) * 8U)); "
                       "if (__k < 8U) __r0 |= (uint64)__b << (__k * 8U); "
                       "else __r1 |= (uint64)__b << ((__k - 8U) * 8U); } } ");
          }
        } else if (d.opcode2 == 0x3au && gi.sse_op3 == 0x21u) {
          // insertps xmm, xmm/m32, imm8 (count_s=[7:6], count_d=[5:4], zmask=[3:0])
          const uint32_t imm = static_cast<uint32_t>(d.imm & 0xff);
          const uint32_t count_s = (imm >> 6u) & 3u;
          const uint32_t count_d = (imm >> 4u) & 3u;
          const uint32_t zmask = imm & 0x0fu;
          tb.put_str("uint32 __ins = ");
          if (mod == 3u) {
            tb.put_str(count_s >= 2u ? "(uint32)(__s1" : "(uint32)(__s0");
            tb.put_str((count_s & 1u) != 0u ? " >> 32U); " : "); ");
          } else {
            tb.put_str("(uint32)__s0; ");
          }
          tb.put_str("__r0 = __d0; __r1 = __d1; ");
          if (count_d < 2u) {
            const uint32_t sh = count_d * 32u;
            tb.put_str("__r0 = (__r0 & ~(0xffffffffULL << "); tb.put_u64_dec(sh);
            tb.put_str("U)) | ((uint64)__ins << "); tb.put_u64_dec(sh); tb.put_str("U); ");
          } else {
            const uint32_t sh = (count_d - 2u) * 32u;
            tb.put_str("__r1 = (__r1 & ~(0xffffffffULL << "); tb.put_u64_dec(sh);
            tb.put_str("U)) | ((uint64)__ins << "); tb.put_u64_dec(sh); tb.put_str("U); ");
          }
          for (uint32_t k = 0u; k < 4u; ++k) {
            if ((zmask & (1u << k)) != 0u) {
              if (k < 2u) {
                tb.put_str("__r0 &= ~(0xffffffffULL << "); tb.put_u64_dec(k * 32u); tb.put_str("U); ");
              } else {
                tb.put_str("__r1 &= ~(0xffffffffULL << "); tb.put_u64_dec((k - 2u) * 32u); tb.put_str("U); ");
              }
            }
          }
        }
        tb.put_xmm(d.reg); tb.put_str(" = __r0; ");
        tb.put_xmm_hi(d.reg); tb.put_str(" = __r1; }\n");
      }
      last_was_return = false;
      continue;
    }

    // CMOVcc
    if (is_cmovcc_insn(d)) {
      const uint8_t cc = static_cast<uint8_t>(d.opcode2 & 0x0fu);
      tb.put_indent(indent);
      tb.put_str("if (");
      if (fused_src_cmp[i] >= 0) {
        emit_fused_cmp_expr(tb, insns[fused_src_cmp[i]].d, cc, globals, global_count);
      } else {
        emit_cc_expr(tb, cc);
      }
      tb.put_str(") ");
      if (w == 32u) {
        // 32-bit CMOV zero-extends the destination even when the condition is false (SDM: CMOVcc).
        emit_gpr_write_prefix(tb, d.reg, w, true);
        emit_rm_read(tb, d, w, globals, global_count);
        tb.put_str("; else ");
        emit_gpr_write_prefix(tb, d.reg, w, true);
        emit_gpr_read(tb, d.reg, w);
        emit_gpr_write_suffix(tb, w, true);
      } else {
        emit_gpr_write_prefix(tb, d.reg, w, true);
        emit_rm_read(tb, d, w, globals, global_count);
        emit_gpr_write_suffix(tb, w, true);
      }
      last_was_return = false;
      continue;
    }

    // SETcc
    if (is_setcc_insn(d)) {
      const uint8_t cc = static_cast<uint8_t>(d.opcode2 & 0x0fu);
      auto emit_set_cond = [&]() {
        if (fused_src_cmp[i] >= 0) {
          emit_fused_cmp_expr(tb, insns[fused_src_cmp[i]].d, cc, globals, global_count);
        } else {
          emit_cc_expr(tb, cc);
        }
      };
      tb.put_indent(indent);
      if (mod == 3u) {
        const bool h8 = is_high8_reg(d, d.rm, 8u);
        emit_gpr_write_prefix(tb, d.rm, 8u, false, h8);
        emit_set_cond();
        tb.put_str(" ? 1U : 0U");
        emit_gpr_write_suffix(tb, 8u, false, h8);
      } else {
        emit_mem_deref(tb, d, 8u, globals, global_count);
        tb.put_str(" = (uint8)(");
        emit_set_cond();
        tb.put_str(" ? 1U : 0U);\n");
      }
      last_was_return = false;
      continue;
    }

    // CMP / TEST
    if (d.kind == HEX_X86_KIND_CMP) {
      if (!needs_hex_cmp || !sets_live_flags[i]) {
        last_was_return = false;
        continue;
      }
      if (!emit_alu_flagged(tb, indent, d, w, sets_live_flags[i], globals, global_count)) {
        clear_x86_last_output();
        return HEX_ERR_UNSUPPORTED;
      }
      last_was_return = false;
      continue;
    }

    // MOV
    if (d.kind == HEX_X86_KIND_MOV) {
      tb.put_indent(indent);
      if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
        const bool h8 = is_high8_reg(d, d.rm, w);
        emit_gpr_write_prefix(tb, d.rm, w, true, h8);
        tb.put_imm_u64(mask_imm_by_size(d.imm, w));
        emit_gpr_write_suffix(tb, w, true, h8);
      } else if (d.opcode == 0xc6u || d.opcode == 0xc7u) {
        if (mod == 3u) {
          const bool h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, true, h8);
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
          emit_gpr_write_suffix(tb, w, true, h8);
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")");
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
          tb.put_str(";\n");
        }
      } else if (d.opcode == 0x88u || d.opcode == 0x89u) {
        const bool src_h8 = is_high8_reg(d, d.reg, w);
        if (mod == 3u) {
          const bool dst_h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, true, dst_h8);
          emit_gpr_read(tb, d.reg, w, src_h8);
          emit_gpr_write_suffix(tb, w, true, dst_h8);
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = ");
          emit_gpr_read(tb, d.reg, w, src_h8);
          tb.put_str(";\n");
        }
      } else if (d.opcode == 0x8au || d.opcode == 0x8bu) {
        const bool dst_h8 = is_high8_reg(d, d.reg, w);
        emit_gpr_write_prefix(tb, d.reg, w, true, dst_h8);
        emit_rm_read(tb, d, w, globals, global_count);
        emit_gpr_write_suffix(tb, w, true, dst_h8);
      } else {
        tb.put_str("/* mov */\n");
      }
      last_was_return = false;
      continue;
    }

    // MOVZX
    if (d.kind == HEX_X86_KIND_MOVZX) {
      const uint8_t src_w = (d.opcode2 == 0xb6u) ? 8u : 16u;
      tb.put_indent(indent);
      emit_gpr_write_prefix(tb, d.reg, w, true);
      emit_rm_read(tb, d, src_w, globals, global_count);
      emit_gpr_write_suffix(tb, w, true);
      last_was_return = false;
      continue;
    }

    // MOVSX / MOVSXD / CDQE / CDQ / CQO
    if (d.kind == HEX_X86_KIND_MOVSX) {
      tb.put_indent(indent);
      if (d.opcode == 0x98u) {
        if (w == 64u) {
          tb.put_str("rax = (uint64)(int64)(int32)rax;\n");
        } else if (w == 32u) {
          tb.put_str("rax = (uint32)(int32)(int16)rax;\n");
        } else {
          tb.put_str("rax = (rax & ~0xFFFFULL) | (uint16)(int16)(int8)rax;\n");
        }
      } else if (d.opcode == 0x99u) {
        if (w == 64u) {
          tb.put_str("rdx = ((int64)rax < 0) ? ~0ULL : 0ULL;\n");
        } else if (w == 32u) {
          tb.put_str("rdx = ((int32)rax < 0) ? 0xFFFFFFFFULL : 0ULL;\n");
        } else {
          tb.put_str("rdx = (rdx & ~0xFFFFULL) | (((int16)rax < 0) ? 0xFFFFULL : 0ULL);\n");
        }
      } else {
        const uint8_t src_w = (d.opcode == 0x63u) ? ((w == 64u) ? 32u : w)
                                                  : ((d.opcode2 == 0xbeu) ? 8u : 16u);
        emit_gpr_write_prefix(tb, d.reg, w);
        tb.put_str("(uint64)(int64)(");
        tb.put_str(width_to_int_type(src_w));
        tb.put_str(")(");
        emit_rm_read(tb, d, src_w, globals, global_count);
        tb.put_char(')');
        emit_gpr_write_suffix(tb, w);
      }
      last_was_return = false;
      continue;
    }

    // LEA
    if (d.kind == HEX_X86_KIND_LEA) {
      tb.put_indent(indent);
      emit_gpr_write_prefix(tb, d.reg, w);
      emit_mem_addr_expr(tb, d, globals, global_count);
      emit_gpr_write_suffix(tb, w);
      last_was_return = false;
      continue;
    }

    // MUL / IMUL
    if (d.kind == HEX_X86_KIND_MUL) {
      const uint8_t mul_fl = static_cast<uint8_t>(sets_live_flags[i] & (kFlCF | kFlOF));
      const bool mul_one_op = (d.opcode == 0xf6u || d.opcode == 0xf7u);
      if (mul_fl != 0u && !mul_one_op) {
        // Capture both factors before the destination is overwritten.
        tb.put_indent(indent);
        tb.put_str("__hex_fa = (uint64)(");
        if (d.opcode == 0x0fu) {
          emit_gpr_read(tb, d.reg, w);
        } else {
          emit_rm_read(tb, d, w, globals, global_count);
        }
        tb.put_str("); __hex_fb = (uint64)(");
        if (d.opcode == 0x0fu) {
          emit_rm_read(tb, d, w, globals, global_count);
        } else {
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
        }
        tb.put_str(");\n");
      }
      tb.put_indent(indent);
      if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const bool is_signed_mul = (grp != 4u);
        if (w == 8u) {
          if (!is_signed_mul) {
            tb.put_str("{ uint16 __p = (uint16)((uint16)(uint8)rax * (uint16)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str(")); rax = (rax & ~0xFFFFULL) | (uint64)__p; }\n");
          } else {
            tb.put_str("{ int16 __p = (int16)((int16)(int8)rax * (int16)(int8)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str(")); rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__p; }\n");
          }
        } else if (w == 16u) {
          if (!is_signed_mul) {
            tb.put_str("{ uint32 __p = (uint32)(uint16)rax * (uint32)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__p; rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)(__p >> 16); }\n");
          } else {
            tb.put_str("{ int32 __p = (int32)(int16)rax * (int32)(int16)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__p; rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)((uint32)__p >> 16); }\n");
          }
        } else if (w == 32u) {
          if (!is_signed_mul) {
            tb.put_str("{ uint64 __p = (uint64)(uint32)rax * (uint64)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); rax = (uint32)__p; rdx = (uint32)(__p >> 32); }\n");
          } else {
            tb.put_str("{ int64 __p = (int64)(int32)rax * (int64)(int32)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); rax = (uint32)__p; rdx = (uint32)((uint64)__p >> 32); }\n");
          }
        } else {
          tb.put_str("{ uint64 __a = rax, __b = (uint64)(");
          emit_rm_read(tb, d, 64u, globals, global_count);
          tb.put_str("); uint64 __al = __a & 0xFFFFFFFFULL, __ah = __a >> 32, __bl = __b & 0xFFFFFFFFULL, __bh = __b >> 32; "
                     "uint64 __p0 = __al * __bl, __p1 = __al * __bh, __p2 = __ah * __bl, __p3 = __ah * __bh; "
                     "uint64 __cy = ((__p0 >> 32) + (__p1 & 0xFFFFFFFFULL) + (__p2 & 0xFFFFFFFFULL)) >> 32; "
                     "rax = __a * __b; rdx = __p3 + (__p1 >> 32) + (__p2 >> 32) + __cy");
          if (is_signed_mul) {
            tb.put_str(" - (((int64)__a < 0) ? __b : 0ULL) - (((int64)__b < 0) ? __a : 0ULL)");
          }
          tb.put_str("; }\n");
        }
      } else if (d.opcode == 0x0fu && d.opcode2 == 0xafu) {
        // 16-bit factors are widened to uint32 first: (uint16)a * (uint16)b would be an int
        // multiplication after C integer promotion and can overflow (undefined behavior).
        const char* widen = (w < 32u) ? "(uint32)" : "";
        emit_gpr_write_prefix(tb, d.reg, w, true);
        tb.put_str(widen);
        emit_gpr_read(tb, d.reg, w);
        tb.put_str(" * ");
        tb.put_str(widen);
        emit_rm_read(tb, d, w, globals, global_count);
        emit_gpr_write_suffix(tb, w, true);
      } else {
        const char* widen = (w < 32u) ? "(uint32)" : "";
        emit_gpr_write_prefix(tb, d.reg, w, true);
        tb.put_str(widen);
        emit_rm_read(tb, d, w, globals, global_count);
        tb.put_str(" * ");
        tb.put_imm_u64(mask_imm_by_size(d.imm, w));
        if (w < 32u) tb.put_char('U');
        emit_gpr_write_suffix(tb, w, true);
      }
      if (mul_fl != 0u) {
        // CF = OF = 1 when the full product does not fit the destination (SDM MUL/IMUL);
        // ZF/SF/PF are undefined and rejected by the flag dataflow if read.
        tb.put_indent(indent);
        tb.put_str("__hex_cf = __hex_of = (uint8)(");
        const bool is_signed_mul = !(mul_one_op && ((d.modrm >> 3u) & 7u) == 4u);
        if (mul_one_op) {
          if (!is_signed_mul) {
            if (w == 8u) tb.put_str("((rax >> 8) & 0xFFU) != 0");
            else if (w == 16u) tb.put_str("(uint16)rdx != 0");
            else if (w == 32u) tb.put_str("(uint32)rdx != 0");
            else tb.put_str("rdx != 0");
          } else {
            if (w == 8u) tb.put_str("(uint8)(rax >> 8) != (uint8)((int8)(uint8)rax >> 7)");
            else if (w == 16u) tb.put_str("(uint16)rdx != (uint16)((int16)(uint16)rax >> 15)");
            else if (w == 32u) tb.put_str("(uint32)rdx != (uint32)((int32)(uint32)rax >> 31)");
            else tb.put_str("rdx != (uint64)((int64)rax >> 63)");
          }
        } else if (w == 64u) {
          tb.put_str("((__int128)(int64)__hex_fa * (__int128)(int64)__hex_fb) != (__int128)(int64)(__hex_fa * __hex_fb)");
        } else {
          tb.put_str("(int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")__hex_fa * (int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")__hex_fb != (int64)(");
          tb.put_str(width_to_int_type(w));
          tb.put_str(")(__hex_fa * __hex_fb)");
        }
        tb.put_str(");\n");
      }
      last_was_return = false;
      continue;
    }

    // ALU (add, sub, and, or, xor, adc, sbb, shifts, inc, dec, neg, not, div, idiv)
    if (d.kind == HEX_X86_KIND_ALU) {
      if (sets_live_flags[i] != 0u || alu_needs_carry_in(d)) {
        // Explicit result + flag computation (and the CF input of adc/sbb/rcl/rcr).
        if (is_shift_group2(d)) {
          emit_shift_flagged(tb, indent, d, w, sets_live_flags[i], globals, global_count);
        } else if (!emit_alu_flagged(tb, indent, d, w, sets_live_flags[i], globals, global_count)) {
          clear_x86_last_output();
          return HEX_ERR_UNSUPPORTED;
        }
        last_was_return = false;
        continue;
      }
      uint8_t flag_reg = kRegNone;
      bool flag_from_mem = false;
      tb.put_indent(indent);

      if (d.opcode < 0x40u) {
        const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
        const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
        const char* op_s = alu_binop_str(grp);
        if (sub == 0u || sub == 1u) {
          const bool reg_h8 = is_high8_reg(d, d.reg, w);
          if (mod == 3u) {
            const bool rm_h8 = is_high8_reg(d, d.rm, w);
            if (grp == 6u && d.reg == d.rm) {
              emit_gpr_write_prefix(tb, d.rm, w, true, rm_h8);
              tb.put_str("0");
              emit_gpr_write_suffix(tb, w, true, rm_h8);
            } else {
              emit_gpr_write_prefix(tb, d.rm, w, true, rm_h8);
              emit_gpr_read(tb, d.rm, w, rm_h8);
              tb.put_char(' ');
              tb.put_str(op_s);
              tb.put_char(' ');
              emit_gpr_read(tb, d.reg, w, reg_h8);
              emit_gpr_write_suffix(tb, w, true, rm_h8);
            }
            flag_reg = d.rm;
          } else {
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_str(" = (");
            tb.put_str(width_to_uint_type(w));
            tb.put_str(")(");
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_char(' ');
            tb.put_str(op_s);
            tb.put_char(' ');
            emit_gpr_read(tb, d.reg, w, reg_h8);
            tb.put_str(");\n");
            flag_from_mem = true;
          }
        } else if (sub == 2u || sub == 3u) {
          const bool reg_h8 = is_high8_reg(d, d.reg, w);
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            emit_gpr_write_prefix(tb, d.reg, w, true, reg_h8);
            tb.put_str("0");
            emit_gpr_write_suffix(tb, w, true, reg_h8);
          } else {
            emit_gpr_write_prefix(tb, d.reg, w, true, reg_h8);
            emit_gpr_read(tb, d.reg, w, reg_h8);
            tb.put_char(' ');
            tb.put_str(op_s);
            tb.put_char(' ');
            emit_rm_read(tb, d, w, globals, global_count);
            emit_gpr_write_suffix(tb, w, true, reg_h8);
          }
          flag_reg = d.reg;
        } else {
          emit_gpr_write_prefix(tb, 0u, w, true);
          emit_gpr_read(tb, 0u, w);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_char(' ');
          tb.put_imm_u64(mask_imm_by_size(d.imm, w));
          emit_gpr_write_suffix(tb, w, true);
          flag_reg = 0u;
        }
      } else if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const char* op_s = alu_binop_str(grp);
        const uint64_t iv = mask_imm_by_size(d.imm, w);
        if (mod == 3u) {
          const bool rm_h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, true, rm_h8);
          emit_gpr_read(tb, d.rm, w, rm_h8);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_char(' ');
          tb.put_imm_u64(iv);
          emit_gpr_write_suffix(tb, w, true, rm_h8);
          flag_reg = d.rm;
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")(");
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_char(' ');
          tb.put_imm_u64(iv);
          tb.put_str(");\n");
          flag_from_mem = true;
        }
      } else if (d.opcode == 0xc0u || d.opcode == 0xc1u ||
                 (d.opcode >= 0xd0u && d.opcode <= 0xd3u)) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const bool by_cl = (d.opcode == 0xd2u || d.opcode == 0xd3u);
        const uint32_t shift_mask = (w == 64u) ? 63u : 31u;
        const uint32_t imm_cnt = static_cast<uint32_t>(d.imm) & shift_mask;
        auto emit_shift_rhs = [&]() {
          if (grp == 7u) {
            // sar (arithmetic right shift)
            tb.put_str("((");
            tb.put_str(width_to_int_type(w));
            tb.put_str(")(");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str(") >> ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(shift_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(imm_cnt);
            }
            tb.put_char(')');
          } else if (grp == 0u || grp == 1u || grp == 2u || grp == 3u) {
            // rol / ror / rcl / rcr
            const bool is_left = (grp == 0u || grp == 2u);
            const uint32_t rot_bits = w;
            const uint32_t rot_mask = w - 1u;
            const uint32_t rot_imm = static_cast<uint32_t>(d.imm) & rot_mask;
            tb.put_str("(((");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str(is_left ? ") << " : ") >> ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(rot_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(rot_imm);
            }
            tb.put_str(") | ((");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str(is_left ? ") >> ((" : ") << ((");
            tb.put_u64_dec(rot_bits);
            tb.put_str(" - ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(rot_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(rot_imm);
            }
            tb.put_str(") & ");
            tb.put_u64_dec(rot_mask);
            tb.put_str(")))");
          } else {
            // shl (4) / shr (5). 8/16-bit operands are widened to uint32 so that the C shift
            // is never a signed int shift after integer promotion (count is at most 31).
            tb.put_char('(');
            if (w < 32u) tb.put_str("(uint32)");
            emit_rm_read(tb, d, w, globals, global_count);
            tb.put_str((grp == 4u) ? " << " : " >> ");
            if (by_cl) {
              tb.put_str("(rcx & ");
              tb.put_u64_dec(shift_mask);
              tb.put_char(')');
            } else {
              tb.put_u64_dec(imm_cnt);
            }
            tb.put_char(')');
          }
        };
        if (mod == 3u) {
          const bool rm_h8 = is_high8_reg(d, d.rm, w);
          emit_gpr_write_prefix(tb, d.rm, w, false, rm_h8);
          emit_shift_rhs();
          emit_gpr_write_suffix(tb, w, false, rm_h8);
          flag_reg = d.rm;
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")");
          emit_shift_rhs();
          tb.put_str(";\n");
          flag_from_mem = true;
        }
      } else if (d.opcode == 0xffu) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        const char* op_s = (grp == 0u) ? "+" : "-";
        if (mod == 3u) {
          emit_gpr_write_prefix(tb, d.rm, w, true);
          emit_gpr_read(tb, d.rm, w);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_str(" 1");
          emit_gpr_write_suffix(tb, w, true);
          flag_reg = d.rm;
        } else {
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_str(" = (");
          tb.put_str(width_to_uint_type(w));
          tb.put_str(")(");
          emit_mem_deref(tb, d, w, globals, global_count);
          tb.put_char(' ');
          tb.put_str(op_s);
          tb.put_str(" 1);\n");
          flag_from_mem = true;
        }
      } else if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        if (grp == 2u || grp == 3u) {
          // not (2) / neg (3)
          if (mod == 3u) {
            const bool rm_h8 = is_high8_reg(d, d.rm, w);
            emit_gpr_write_prefix(tb, d.rm, w, false, rm_h8);
            if (grp == 2u) {
              tb.put_str("~(");
              emit_gpr_read(tb, d.rm, w, rm_h8);
              tb.put_char(')');
            } else {
              tb.put_str("0ULL - (uint64)(");
              emit_gpr_read(tb, d.rm, w, rm_h8);
              tb.put_char(')');
            }
            emit_gpr_write_suffix(tb, w, false, rm_h8);
            if (grp == 3u) flag_reg = d.rm;
          } else {
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_str(" = (");
            tb.put_str(width_to_uint_type(w));
            tb.put_str(")(");
            tb.put_str(grp == 2u ? "~(" : "0ULL - (uint64)(");
            emit_mem_deref(tb, d, w, globals, global_count);
            tb.put_str("));\n");
            if (grp == 3u) flag_from_mem = true;
          }
        } else if (grp == 6u) {
          // div r/m. #DE (divide error) when the divisor is 0 or the quotient does not fit
          // the destination (Intel SDM DIV); modeled as a trap, never as "skip".
          if (w == 8u) {
            tb.put_str("{ uint32 __d = (uint32)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str("); uint32 __n = (uint32)(uint16)rax; if (__d == 0 || __n / __d > 0xFFU) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint8)(__n / __d) | ((uint64)(uint8)(__n % __d) << 8); }\n");
          } else if (w == 16u) {
            tb.put_str("{ uint32 __d = (uint32)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); uint32 __n = (((uint32)(uint16)rdx) << 16) | (uint32)(uint16)rax; "
                       "if (__d == 0 || __n / __d > 0xFFFFU) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint16)(__n / __d); rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)(__n % __d); }\n");
          } else if (w == 32u) {
            tb.put_str("{ uint64 __d = (uint64)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); uint64 __n = (((uint64)(uint32)rdx) << 32) | (uint64)(uint32)rax; "
                       "if (__d == 0 || __n / __d > 0xFFFFFFFFULL) __builtin_trap(); "
                       "rax = (uint32)(__n / __d); rdx = (uint32)(__n % __d); }\n");
          } else {
            tb.put_str("{ uint64 __d = (uint64)(");
            emit_rm_read(tb, d, 64u, globals, global_count);
            tb.put_str("); if (__d == 0 || rdx >= __d) __builtin_trap(); "
                       "unsigned __int128 __n = (((unsigned __int128)rdx) << 64) | (unsigned __int128)rax; "
                       "rax = (uint64)(__n / __d); rdx = (uint64)(__n % __d); }\n");
          }
        } else if (grp == 7u) {
          // idiv r/m. #DE when the divisor is 0 or the signed quotient is out of range
          // (including MIN / -1). The division is done in a wider type so C never overflows.
          if (w == 8u) {
            tb.put_str("{ int64 __d = (int64)(int8)(");
            emit_rm_read(tb, d, 8u, globals, global_count);
            tb.put_str("); int64 __n = (int64)(int16)(uint16)rax; if (__d == 0) __builtin_trap(); "
                       "int64 __q = __n / __d, __r = __n % __d; if (__q < -128 || __q > 127) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint8)__q | ((uint64)(uint8)__r << 8); }\n");
          } else if (w == 16u) {
            tb.put_str("{ int64 __d = (int64)(int16)(");
            emit_rm_read(tb, d, 16u, globals, global_count);
            tb.put_str("); int64 __n = (int64)(int32)((((uint32)(uint16)rdx) << 16) | (uint32)(uint16)rax); "
                       "if (__d == 0) __builtin_trap(); "
                       "int64 __q = __n / __d, __r = __n % __d; if (__q < -32768 || __q > 32767) __builtin_trap(); "
                       "rax = (rax & ~0xFFFFULL) | (uint64)(uint16)__q; rdx = (rdx & ~0xFFFFULL) | (uint64)(uint16)__r; }\n");
          } else if (w == 32u) {
            tb.put_str("{ __int128 __d = (__int128)(int32)(");
            emit_rm_read(tb, d, 32u, globals, global_count);
            tb.put_str("); __int128 __n = (__int128)(int64)((((uint64)(uint32)rdx) << 32) | (uint64)(uint32)rax); "
                       "if (__d == 0) __builtin_trap(); "
                       "__int128 __q = __n / __d, __r = __n % __d; "
                       "if (__q < -(__int128)0x80000000LL || __q > (__int128)0x7FFFFFFFLL) __builtin_trap(); "
                       "rax = (uint32)(int32)__q; rdx = (uint32)(int32)__r; }\n");
          } else {
            tb.put_str("{ int64 __d = (int64)(");
            emit_rm_read(tb, d, 64u, globals, global_count);
            tb.put_str("); __int128 __n = (__int128)((((unsigned __int128)rdx) << 64) | (unsigned __int128)rax); "
                       "if (__d == 0 || (__d == -1 && __n == (__int128)((unsigned __int128)1 << 127))) __builtin_trap(); "
                       "__int128 __q = __n / __d, __r = __n % __d; "
                       "if (__q < (__int128)(-0x7FFFFFFFFFFFFFFFLL - 1) || __q > (__int128)0x7FFFFFFFFFFFFFFFLL) __builtin_trap(); "
                       "rax = (uint64)(int64)__q; rdx = (uint64)(int64)__r; }\n");
          }
        } else {
          clear_x86_last_output();
          return HEX_ERR_UNSUPPORTED;
        }
      } else {
        // Decoded ALU form without an emitter: never drop its effects silently.
        clear_x86_last_output();
        return HEX_ERR_UNSUPPORTED;
      }

      (void)flag_reg;
      (void)flag_from_mem;
      last_was_return = false;
      continue;
    }

    // Any other decoded instruction has no modeled semantics: fail closed instead of
    // emitting a comment that silently drops its register, memory and flag effects.
    clear_x86_last_output();
    return HEX_ERR_UNSUPPORTED;
    }
    return HEX_OK;
  };

  for (uint32_t i = 0u; i < insn_count; ++i) {
    if (tb.len + 2048u >= tb.cap) {
      truncated_body = true;
      truncated_at = i;
      break;
    }

    if (use_state_machine) {
      if (i > 0u && idx_to_state[i] != 0xFFFFFFFFu) {
        if (!prev_terminated) {
          tb.put_indent(indent);
          tb.put_str("__hex_state = ");
          tb.put_u64_dec(idx_to_state[i]);
          tb.put_str("u; break;\n");
        }
        tb.put_indent(2u);
        tb.put_str("case ");
        tb.put_u64_dec(idx_to_state[i]);
        tb.put_str("u: /* block 0x");
        tb.put_u64_hex(insns[i].d.pc, true);
        tb.put_str(" */\n");
        prev_terminated = false;
      }
    } else {
      if (!use_state_machine && rot_loop_skip[i]) {
        continue;
      }
      if (else_mid[i] && open_ifs > 0u) {
        tb.put_indent(indent - 1u);
        tb.put_str("} else {\n");
        last_was_return = false;
      }

      while (if_close[i] > 0u && open_ifs > 0u) {
        --if_close[i];
        --open_ifs;
        --indent;
        tb.put_indent(indent);
        tb.put_str("}\n");
        last_was_return = false;
      }

      if (label_refs[i] > 0u) {
        tb.put_str("loc_");
        tb.put_u64_hex(insns[i].d.pc, true);
        tb.put_str(":\n");
        last_was_return = false;
      }

      if (do_open[i]) {
        tb.put_indent(indent);
        tb.put_str("do {\n");
        ++open_dos;
        ++indent;
        last_was_return = false;
      }
    }

    if (skip_insn[i]) {
      if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
        last_was_return = false;
      }
      continue;
    }
    const SwitchInfo* post_sub_sw_snap = nullptr;
    if (any_switch_snapshot) {
      for (uint32_t s = 0u; s < switch_count; ++s) {
        if (switches[s].cmp_idx == i && switch_idx_is_clobbered(switches[s])) {
          if (switches[s].cmp_is_sub != 0u && !(fused_cmp[i] && sets_live_flags[i] == 0u)) {
            post_sub_sw_snap = &switches[s];
          } else {
            tb.put_indent(indent);
            tb.put_str("__hex_sw_idx = (uint32)(");
            emit_switch_index_expr(tb, switches[s]);
            if (switches[s].cmp_is_sub != 0u) {
              tb.put_str(" - ");
              tb.put_u64_dec(static_cast<uint64_t>(switches[s].base_val));
            }
            tb.put_str(");\n");
            last_was_return = false;
          }
          break;
        }
      }
    }
    if (fused_cmp[i] && sets_live_flags[i] == 0u) {
      if (!use_state_machine && label_refs[i] > 0u) {
        tb.put_indent(indent);
        tb.put_str("(void)0;\n");
        last_was_return = false;
      }
      // Folded into its single reader; no other reader can observe these flags.
      continue;
    }

    if (!use_state_machine && rot_h_start[i] >= 0) {
      const uint32_t b_start = static_cast<uint32_t>(rot_b_start[i]);
      const uint32_t b_latch = static_cast<uint32_t>(rot_b_latch[i]);
      const uint32_t h_start = static_cast<uint32_t>(rot_h_start[i]);
      const uint32_t h_end   = static_cast<uint32_t>(rot_h_end[i]);
      const uint32_t h_jcc   = h_end - 1u;
      const uint32_t exit_jcc = h_start - 1u;
      auto emit_cond = [&](uint32_t jidx, bool invert) {
        const uint8_t raw_cc = (insns[jidx].d.opcode == 0x0fu)
                                   ? static_cast<uint8_t>(insns[jidx].d.opcode2 & 0x0fu)
                                   : static_cast<uint8_t>(insns[jidx].d.opcode & 0x0fu);
        uint8_t cc = jcc_inverted[jidx] ? static_cast<uint8_t>(raw_cc ^ 1u) : raw_cc;
        if (invert) cc = static_cast<uint8_t>(cc ^ 1u);
        if (fused_src_cmp[jidx] >= 0) {
          emit_fused_cmp_expr(tb, insns[fused_src_cmp[jidx]].d, cc, globals, global_count);
        } else {
          emit_cc_expr(tb, cc);
        }
      };
      uint32_t loop_ind = indent;
      const bool cond_entry = (insns[i].d.kind == HEX_X86_KIND_JCC);
      if (cond_entry) {
        tb.put_indent(indent);
        tb.put_str("if (");
        emit_cond(i, false);
        tb.put_str(") {\n");
        ++loop_ind;
      }
      tb.put_indent(loop_ind);
      tb.put_str("for (;;) {\n");
      uint32_t sub_ind = loop_ind + 1u;
      for (uint32_t k = h_start; k < h_jcc; ++k) {
        if (skip_insn[k] || (fused_cmp[k] && sets_live_flags[k] == 0u)) continue;
        HexStatus rst = emit_insn_body(emit_insn_body, k, sub_ind, true);
        if (rst != HEX_OK) return rst;
      }
      tb.put_indent(sub_ind);
      tb.put_str("if (");
      emit_cond(h_jcc, false);
      tb.put_str(") {\n");
      uint32_t inner_ind = sub_ind + 1u;
      for (uint32_t k = b_start; k < b_latch; ++k) {
        if (label_refs[k] > 0u) {
          tb.put_str("loc_");
          tb.put_u64_hex(insns[k].d.pc, true);
          tb.put_str(":\n");
        }
        if (do_open[k]) {
          tb.put_indent(inner_ind);
          tb.put_str("do {\n");
          ++open_dos;
          ++inner_ind;
        }
        if (skip_insn[k] || (fused_cmp[k] && sets_live_flags[k] == 0u)) {
          if (label_refs[k] > 0u) { tb.put_indent(inner_ind); tb.put_str("(void)0;\n"); }
          continue;
        }
        HexStatus rst = emit_insn_body(emit_insn_body, k, inner_ind, true);
        if (rst != HEX_OK) return rst;
      }
      tb.put_indent(sub_ind);
      tb.put_str("}\n");
      for (uint32_t k = b_latch; k < exit_jcc; ++k) {
        if (skip_insn[k] || (fused_cmp[k] && sets_live_flags[k] == 0u)) continue;
        HexStatus rst = emit_insn_body(emit_insn_body, k, sub_ind, true);
        if (rst != HEX_OK) return rst;
      }
      tb.put_indent(sub_ind);
      tb.put_str("if (");
      emit_cond(exit_jcc, false);
      uint32_t ep_len = 0u;
      if (target_idx[exit_jcc] >= 0 && match_short_ret_epilogue(static_cast<uint32_t>(target_idx[exit_jcc]), ep_len)) {
        tb.put_str(") {\n");
        for (uint32_t ek = static_cast<uint32_t>(target_idx[exit_jcc]); ek < static_cast<uint32_t>(target_idx[exit_jcc]) + ep_len; ++ek) {
          if (skip_insn[ek] || (fused_cmp[ek] && sets_live_flags[ek] == 0u)) continue;
          uint32_t e_ind = sub_ind + 1u;
          HexStatus est = emit_insn_body(emit_insn_body, ek, e_ind, false);
          if (est != HEX_OK) return est;
        }
        tb.put_indent(sub_ind);
        tb.put_str("}\n");
      } else {
        tb.put_str(") break;\n");
      }
      tb.put_indent(loop_ind);
      tb.put_str("}\n");
      if (cond_entry) {
        tb.put_indent(indent);
        tb.put_str("}\n");
      }
      last_was_return = false;
      continue;
    }

    if (!use_state_machine && loop_is_for_inf[i]) {
      auto emit_for_inf = [&](auto& self_for, uint32_t fi, uint32_t fi_ind, uint32_t& out_end) -> HexStatus {
        uint32_t t_body = fi + 1u;
        while (t_body < insn_count &&
               (skip_insn[t_body] ||
                (insns[t_body].d.kind == HEX_X86_KIND_NOP &&
                 !insns[t_body].is_leave && !insns[t_body].is_xchg &&
                 !insns[t_body].is_trap && !insns[t_body].is_raw))) {
          ++t_body;
        }
        const uint32_t t_cond = static_cast<uint32_t>(loop_cond_start[fi]);
        uint32_t i_jcc = t_cond;
        while (i_jcc < insn_count &&
               !(insns[i_jcc].d.kind == HEX_X86_KIND_JCC &&
                 target_idx[i_jcc] == static_cast<int32_t>(t_body))) {
          ++i_jcc;
        }
        if (i_jcc >= insn_count) {
          out_end = fi;
          return HEX_OK;
        }
        tb.put_indent(fi_ind);
        tb.put_str("for (;;) {\n");
        uint32_t sub_ind = fi_ind + 1u;
        for (uint32_t k = t_cond; k < i_jcc; ++k) {
          if (skip_insn[k] || (fused_cmp[k] && sets_live_flags[k] == 0u)) continue;
          HexStatus rst = emit_insn_body(emit_insn_body, k, sub_ind, true);
          if (rst != HEX_OK) return rst;
        }
        const uint8_t raw_cc = (insns[i_jcc].d.opcode == 0x0fu)
                                   ? static_cast<uint8_t>(insns[i_jcc].d.opcode2 & 0x0fu)
                                   : static_cast<uint8_t>(insns[i_jcc].d.opcode & 0x0fu);
        const uint8_t cc = jcc_inverted[i_jcc] ? static_cast<uint8_t>(raw_cc ^ 1u) : raw_cc;
        tb.put_indent(fi_ind + 1u);
        tb.put_str("if (");
        if (fused_src_cmp[i_jcc] >= 0) {
          emit_fused_cmp_expr(tb, insns[fused_src_cmp[i_jcc]].d, static_cast<uint8_t>(cc ^ 1u), globals, global_count);
        } else {
          emit_cc_expr(tb, static_cast<uint8_t>(cc ^ 1u));
        }
        tb.put_str(") break;\n");
        for (uint32_t k = t_body; k < t_cond; ++k) {
          if (else_mid[k] && open_ifs > 0u) {
            tb.put_indent(sub_ind - 1u);
            tb.put_str("} else {\n");
          }
          while (if_close[k] > 0u && open_ifs > 0u) {
            --if_close[k];
            --open_ifs;
            --sub_ind;
            tb.put_indent(sub_ind);
            tb.put_str("}\n");
          }
          if (label_refs[k] > 0u) {
            tb.put_str("loc_");
            tb.put_u64_hex(insns[k].d.pc, true);
            tb.put_str(":\n");
          }
          if (do_open[k]) {
            tb.put_indent(sub_ind);
            tb.put_str("do {\n");
            ++open_dos;
            ++sub_ind;
          }
          if (skip_insn[k] || (fused_cmp[k] && sets_live_flags[k] == 0u)) {
            if (label_refs[k] > 0u) { tb.put_indent(sub_ind); tb.put_str("(void)0;\n"); }
            continue;
          }
          if (loop_is_for_inf[k]) {
            uint32_t nested_end = k;
            HexStatus nst = self_for(self_for, k, sub_ind, nested_end);
            if (nst != HEX_OK) return nst;
            k = nested_end;
            continue;
          }
          HexStatus rst = emit_insn_body(emit_insn_body, k, sub_ind, true);
          if (rst != HEX_OK) return rst;
        }
        tb.put_indent(fi_ind);
        tb.put_str("}\n");
        out_end = i_jcc;
        return HEX_OK;
      };
      uint32_t for_end = i;
      HexStatus fst = emit_for_inf(emit_for_inf, i, indent, for_end);
      if (fst != HEX_OK) return fst;
      if (for_end > i) {
        i = for_end;
        last_was_return = false;
        continue;
      }
    }

    HexStatus est = emit_insn_body(emit_insn_body, i, indent, true);
    if (est != HEX_OK) return est;
    if (post_sub_sw_snap) {
      tb.put_indent(indent);
      tb.put_str("__hex_sw_idx = (uint32)(");
      emit_switch_index_expr(tb, *post_sub_sw_snap);
      tb.put_str(");\n");
      last_was_return = false;
    }
  }

  if (truncated_body) {
    // The text budget ran out before every instruction was emitted. A shortened body would
    // silently drop the effects of the remaining instructions: fail closed.
    clear_x86_last_output();
    return HEX_ERR_RESOURCE_LIMIT;
  }

  if (use_state_machine) {
    if (truncated_body) {
      tb.put_indent(indent);
      tb.put_str("/* x86_64 output truncated at buffer limit */\n");
      prev_terminated = false;
    }
    if (!prev_terminated) {
      tb.put_indent(indent);
      tb.put_str("__hex_state = 0xFFFFFFFFu; break;\n");
    }
    tb.put_str("        default:\n");
    tb.put_str("            __hex_state = 0xFFFFFFFFu;\n");
    tb.put_str("            break;\n");
    tb.put_str("        }\n");
    tb.put_str("    }\n");
    tb.put_str(is_main_fn ? "    return (int)rax;\n" : "    return rax;\n");
    tb.put_str("}\n");
  } else {
    // Close any still-open structured blocks cleanly.
    while (open_ifs > 0u) {
      --open_ifs;
      --indent;
      tb.put_indent(indent);
      tb.put_str("}\n");
      last_was_return = false;
    }
    while (open_dos > 0u) {
      --open_dos;
      --indent;
      tb.put_indent(indent);
      tb.put_str("} while (0);\n");
      last_was_return = false;
    }
    if (truncated_body) {
      tb.put_str("    /* x86_64 output truncated at buffer limit */\n");
      for (uint32_t k = truncated_at; k < insn_count; ++k) {
        if (label_refs[k] > 0u) {
          tb.put_str("loc_");
          tb.put_u64_hex(insns[k].d.pc, true);
          tb.put_str(": (void)0;\n");
        }
      }
      last_was_return = false;
    }
    if (!last_was_return) {
      tb.put_str(is_main_fn ? "    return (int)rax;\n" :
                 returns_xmm_fp ? (xmm0_ret_width == 32u ? "    return __hex_u64_to_f32(xmm0);\n"
                                                         : "    return __hex_u64_to_f64(xmm0);\n") :
                 "    return rax;\n");
    }
    tb.put_str("}\n");
  }

  if (tb.overflow || tb.len == 0u) {
    clear_x86_last_output();
    return HEX_ERR_OOM;
  }
  if (tb.lm_overflow) {
    // An incomplete line map would point the UI at wrong or missing addresses: fail closed.
    clear_x86_last_output();
    return HEX_ERR_RESOURCE_LIMIT;
  }

  // Post-body dead local declaration pruning: omit unused zero-init / stack / cmp locals
  // in-place and adjust body linemap entries by delta_lines.
  if (tb.len > body_start_off && body_start_off >= decl_start_off) {
    uint32_t used_hex_cmp = 0u;
    bool used_hex_stack = false;
    uint32_t used_gpr_mask = 0u;
    uint32_t used_xmm_mask = 0u;
    scan_body_used_locals(tb.data, body_start_off, tb.len,
                          used_hex_cmp, used_hex_stack, used_gpr_mask, used_xmm_mask);
    if (uses_stack) {
      if ((used_gpr_mask & (1u << 5u)) != 0u) {
        used_gpr_mask |= (1u << 4u);
      }
      if ((used_gpr_mask & (1u << 4u)) != 0u) {
        used_hex_stack = true;
      }
    }
    const bool keep_stack = uses_stack && used_hex_stack;
    const uint32_t keep_cmp = needs_hex_cmp ? used_hex_cmp : 0u;

    char pruned_decl[2048];
    pruned_decl[0] = '\0';
    GenTextBuf decl_tb{pruned_decl, sizeof(pruned_decl), 0u, 1u, false, nullptr, 0u, 0u};
    emit_local_decls(decl_tb, keep_stack, keep_cmp, used_gpr_mask, used_xmm_mask);

    const uint32_t old_decl_len = body_start_off - decl_start_off;
    const uint32_t new_decl_len = decl_tb.len;
    const uint32_t old_decl_lines = body_start_line - decl_start_line;
    const uint32_t new_decl_lines = decl_tb.line_no - 1u;
    if (!decl_tb.overflow && new_decl_len < old_decl_len && new_decl_lines <= old_decl_lines) {
      const uint32_t body_len = tb.len - body_start_off;
      for (uint32_t k = 0u; k < new_decl_len; ++k) {
        tb.data[decl_start_off + k] = pruned_decl[k];
      }
      const uint32_t new_body_off = decl_start_off + new_decl_len;
      for (uint32_t k = 0u; k < body_len; ++k) {
        tb.data[new_body_off + k] = tb.data[body_start_off + k];
      }
      tb.len = new_body_off + body_len;
      tb.data[tb.len] = '\0';

      const uint32_t delta_lines = old_decl_lines - new_decl_lines;
      if (delta_lines > 0u) {
        for (uint32_t k = 0u; k < tb.lm_count; ++k) {
          if (tb.lm[k].line_no >= body_start_line) {
            tb.lm[k].line_no -= delta_lines;
          }
        }
        tb.line_no -= delta_lines;
      }
    }
  }

  g_x86_output.text = tb.data;
  g_x86_output.text_len = tb.len;
  g_x86_output.linemap = tb.lm;
  g_x86_output.linemap_count = tb.lm_count;
  return HEX_OK;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_engine_decompile_x86_64")
HexStatus hex_engine_decompile_x86_64(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t abi_id,
    uint32_t emit_flags) {
  clear_x86_last_output();

  if (bytes == nullptr || byte_len == 0u) return HEX_ERR_INVALID_ARG;
  if (func_name_len > 0u && func_name_utf8 == nullptr) return HEX_ERR_INVALID_ARG;
  if (abi_id != HEX_X86_ABI_SYSV_AMD64 && abi_id != HEX_X86_ABI_MICROSOFT_X64) {
    return HEX_ERR_INVALID_ARG;
  }
  if (byte_len > kMaxGeneralX86Bytes) return HEX_ERR_UNSUPPORTED;

  // Copy & sanitize function name to stack so it is never aliased with any arena
  // and never collides with C11 keywords or x86-64 register names on either emitter path.
  char local_name[256];
  uint32_t local_name_len = 0u;
  if (func_name_utf8 != nullptr && func_name_len > 0u) {
    local_name_len = sanitize_func_name(
        func_name_utf8, func_name_len, base_addr, local_name, sizeof(local_name));
  }

  auto apply_x86_user_ctx = [&]() {
    g_x86_output.user_ctx_applied = false;
    if (!g_x86_output.text || g_x86_output.text_len == 0u) return;
    const auto& uctx = hex::decompiler::active_user_decompile_context();
    if (!hex::decompiler::user_context_is_active(uctx)) return;
    char* shared_buf = hex::decompiler::user_context_shared_out_buf();
    uint32_t applied_len = 0u;
    if (hex::decompiler::apply_user_context_to_text(
            uctx, g_x86_output.text, g_x86_output.text_len, g_x86_output.linemap, g_x86_output.linemap_count,
            shared_buf, hex::decompiler::kUserContextOutBufCap,
            &applied_len) == HEX_OK) {
      g_x86_output.text = shared_buf;
      g_x86_output.text_len = applied_len;
      g_x86_output.user_ctx_applied = true;
    }
  };

  const bool clean_mode = ((emit_flags & HEX_X86_EMIT_FLAG_CLEAN_C) != 0u) || g_x86_ctx.active;

  // Fast path: strict structured C emitter for small clean functions (preserves 100% compatibility).
  if ((!clean_mode || (!g_x86_ctx.active && byte_len <= 32u)) && byte_len <= kMaxX86Bytes) {
    const HexStatus strict_st = try_emit_x86_64_strict(
        bytes, byte_len, base_addr, local_name, local_name_len, abi_id, emit_flags);
    auto strict_has_unstructured_loop = [&](const char* txt, uint32_t len) -> bool {
      if (!txt || len == 0u) return false;
      bool has_goto_loc = false;
      bool has_kw = false;
      for (uint32_t i = 0u; i + 8u < len; ++i) {
        if (!has_goto_loc && txt[i] == 'g' && txt[i+1] == 'o' && txt[i+2] == 't' && txt[i+3] == 'o' &&
            txt[i+4] == ' ' && txt[i+5] == 'l' && txt[i+6] == 'o' && txt[i+7] == 'c' && txt[i+8] == '_') {
          has_goto_loc = true;
        }
        if (!has_kw && i + 5u < len &&
            ((txt[i] == 'w' && txt[i+1] == 'h' && txt[i+2] == 'i' && txt[i+3] == 'l' && txt[i+4] == 'e') ||
             (txt[i] == 'f' && txt[i+1] == 'o' && txt[i+2] == 'r' && (txt[i+3] == ' ' || txt[i+3] == '(')) ||
             (txt[i] == 'd' && txt[i+1] == 'o' && (txt[i+2] == ' ' || txt[i+2] == '{' || txt[i+2] == '\n')))) {
          has_kw = true;
        }
      }
      return has_goto_loc && !has_kw;
    };
    auto strict_has_mem_or_fp = [&](const char* txt, uint32_t len) -> bool {
      if (!txt || len == 0u) return false;
      for (uint32_t i = 0u; i + 1u < len; ++i) {
        if (txt[i] == '*' && txt[i + 1u] == '(') return true;
        if (i + 3u <= len && txt[i] == 'x' && txt[i + 1u] == 'm' && txt[i + 2u] == 'm') return true;
        if (i + 5u <= len && txt[i] == 'f' && txt[i + 1u] == 'l' && txt[i + 2u] == 'o' && txt[i + 3u] == 'a' && txt[i + 4u] == 't') return true;
        if (i + 6u <= len && txt[i] == 'd' && txt[i + 1u] == 'o' && txt[i + 2u] == 'u' && txt[i + 3u] == 'b' && txt[i + 4u] == 'l' && txt[i + 5u] == 'e') return true;
      }
      return false;
    };
    if (strict_st == HEX_OK &&
        !(clean_mode && (text_contains_while_1(g_x86_output.text, g_x86_output.text_len) ||
                         strict_has_unstructured_loop(g_x86_output.text, g_x86_output.text_len) ||
                         strict_has_mem_or_fp(g_x86_output.text, g_x86_output.text_len)))) {
      apply_x86_user_ctx();
      return HEX_OK;
    }
  }

  // General fallback: handles modeled x86-64 instructions up to 32 KiB / 4,096 insns.
  // Fails closed with HEX_ERR_UNSUPPORTED on unmodeled encodings (e.g., AVX/FMA/EVEX/x87/string ops).
  clear_x86_last_output();
  const HexStatus gen_st = try_emit_x86_64_general(
      bytes, byte_len, base_addr, local_name, local_name_len, abi_id, emit_flags);
  if (gen_st == HEX_OK) apply_x86_user_ctx();
  return gen_st;
}

HEX_WASM_EXPORT("hex_x86_64_ctx_reset")
void hex_x86_64_ctx_reset(void) {
  g_x86_ctx.sym_count = 0u;
  g_x86_ctx.str_count = 0u;
  g_x86_ctx.rodata_count = 0u;
  g_x86_ctx.active = false;
  g_x86_ctx.clean_mode = false;
}

static HexStatus add_x86_ctx_symbol(
    uint64_t addr, const char* name_utf8, uint32_t name_len,
    int32_t param_count, uint32_t flags, int64_t addend) {
  if (!name_utf8 || name_len == 0u) return HEX_ERR_INVALID_ARG;
  // Ignore COFF/ELF/PE section symbols and linker-local labels (.bss, .data, .rdata, .rodata, .text, etc.).
  if (name_utf8[0] == '.') return HEX_OK;
  g_x86_ctx.active = true;
  uint32_t slot = g_x86_ctx.sym_count;
  for (uint32_t i = 0u; i < g_x86_ctx.sym_count; ++i) {
    if (g_x86_ctx.syms[i].addr == addr) { slot = i; break; }
  }
  if (slot >= kMaxX86CtxSymbols) return HEX_ERR_RESOURCE_LIMIT;
  X86CtxSymbol& dst = g_x86_ctx.syms[slot];
  dst.addr = addr;
  dst.addend = addend;
  dst.name_len = sanitize_func_name(name_utf8, name_len, addr, dst.name, sizeof(dst.name));
  dst.param_count = param_count;
  dst.flags = flags;
  if (slot == g_x86_ctx.sym_count) ++g_x86_ctx.sym_count;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_x86_64_ctx_add_symbol")
HexStatus hex_x86_64_ctx_add_symbol(
    uint64_t addr,
    const char* name_utf8,
    uint32_t name_len,
    int32_t param_count,
    uint32_t flags) {
  return add_x86_ctx_symbol(addr, name_utf8, name_len, param_count, flags, 0);
}

HEX_WASM_EXPORT("hex_x86_64_ctx_add_data_relocation")
HexStatus hex_x86_64_ctx_add_data_relocation(
    uint64_t addr, const char* name_utf8, uint32_t name_len, int64_t addend) {
  return add_x86_ctx_symbol(addr, name_utf8, name_len, -1, HEX_X86_SYM_FLAG_DATA, addend);
}

HEX_WASM_EXPORT("hex_x86_64_ctx_add_string")
HexStatus hex_x86_64_ctx_add_string(
    uint64_t addr,
    const char* str_utf8,
    uint32_t str_len) {
  if (!str_utf8) return HEX_ERR_INVALID_ARG;
  g_x86_ctx.active = true;
  uint32_t slot = g_x86_ctx.str_count;
  for (uint32_t i = 0u; i < g_x86_ctx.str_count; ++i) {
    if (g_x86_ctx.strs[i].addr == addr) { slot = i; break; }
  }
  if (slot >= kMaxX86CtxStrings) return HEX_ERR_RESOURCE_LIMIT;
  X86CtxString& dst = g_x86_ctx.strs[slot];
  dst.addr = addr;
  const uint32_t n = (str_len < sizeof(dst.data) - 1u) ? str_len : static_cast<uint32_t>(sizeof(dst.data) - 1u);
  for (uint32_t i = 0u; i < n; ++i) dst.data[i] = str_utf8[i];
  dst.data[n] = '\0';
  dst.len = n;
  if (slot == g_x86_ctx.str_count) ++g_x86_ctx.str_count;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_x86_64_ctx_add_rodata")
HexStatus hex_x86_64_ctx_add_rodata(
    uint64_t addr,
    const uint8_t* data,
    uint32_t len) {
  if (!data || len == 0u) return HEX_ERR_INVALID_ARG;
  g_x86_ctx.active = true;
  uint32_t slot = g_x86_ctx.rodata_count;
  for (uint32_t i = 0u; i < g_x86_ctx.rodata_count; ++i) {
    if (g_x86_ctx.rodata[i].addr == addr) { slot = i; break; }
  }
  if (slot >= kMaxX86CtxRodata) return HEX_ERR_RESOURCE_LIMIT;
  X86CtxRodata& dst = g_x86_ctx.rodata[slot];
  dst.addr = addr;
  const uint32_t n = (len < sizeof(dst.data)) ? len : static_cast<uint32_t>(sizeof(dst.data));
  for (uint32_t i = 0u; i < n; ++i) dst.data[i] = data[i];
  dst.len = n;
  if (slot == g_x86_ctx.rodata_count) ++g_x86_ctx.rodata_count;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_x86_64_infer_arity")
int32_t hex_x86_64_infer_arity(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint32_t abi_id) {
  if (!bytes || byte_len == 0u) return -1;
  if (abi_id != HEX_X86_ABI_SYSV_AMD64 && abi_id != HEX_X86_ABI_MICROSOFT_X64) return -1;
  constexpr uint32_t kMaxArityInsns = 512u;
  const uint32_t limit = (byte_len > 4096u) ? 4096u : byte_len;

  HexX86Decoded insns[kMaxArityInsns];
  uint32_t pcs[kMaxArityInsns];
  uint64_t gen[kMaxArityInsns];
  uint64_t kill[kMaxArityInsns];
  uint64_t live_in[kMaxArityInsns];
  int32_t target_idx[kMaxArityInsns];
  uint8_t is_indirect_jmp[kMaxArityInsns];
  uint8_t is_block_start[kMaxArityInsns];

  uint32_t insn_count = 0u;
  uint32_t off = 0u;
  uint32_t max_fwd_target = 0u;
  bool saw_indirect_jmp = false;

  while (off < limit && insn_count < kMaxArityInsns) {
    HexX86Decoded d;
    hex::mem_set(&d, 0, sizeof(d));
    if (hex_x86_64_decode_one(bytes + off, limit - off, off, &d) != HEX_OK || !d.valid || d.length == 0u) {
      // PR #10315, test_complete_register_evidence: a NOP before
      // unsupported BSWAP cannot establish that a function takes zero args.
      return -1;
    }
    pcs[insn_count] = off;
    insns[insn_count] = d;
    gen[insn_count] = 0u;
    kill[insn_count] = 0u;
    live_in[insn_count] = 0u;
    target_idx[insn_count] = -1;
    is_indirect_jmp[insn_count] = 0u;
    is_block_start[insn_count] = 0u;
    off += d.length;

    const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);
    if ((d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) &&
        (d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu &&
        d.target > off && d.target < limit) {
      const uint32_t tgt = static_cast<uint32_t>(d.target);
      if (tgt > max_fwd_target) max_fwd_target = tgt;
    } else if (d.kind == HEX_X86_KIND_JMP && d.opcode == 0xffu &&
               (d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod == 3u) {
      is_indirect_jmp[insn_count] = 1u;
      saw_indirect_jmp = true;
    }
    ++insn_count;
    if (d.kind == HEX_X86_KIND_RET && !saw_indirect_jmp && off > max_fwd_target) {
      break;
    }
  }

  if (insn_count == 0u || insns[insn_count - 1u].kind != HEX_X86_KIND_RET) return -1;

  auto find_pc_idx = [&](uint64_t pc) -> int32_t {
    uint32_t lo = 0u;
    uint32_t hi = insn_count;
    while (lo < hi) {
      const uint32_t mid = lo + ((hi - lo) >> 1u);
      if (pcs[mid] < pc) lo = mid + 1u;
      else hi = mid;
    }
    if (lo < insn_count && static_cast<uint64_t>(pcs[lo]) == pc) {
      return static_cast<int32_t>(lo);
    }
    return -1;
  };

  for (uint32_t i = 0u; i < insn_count; ++i) {
    const HexX86Decoded& d = insns[i];
    const uint8_t mod = static_cast<uint8_t>((d.modrm >> 6u) & 3u);

    auto add_read = [&](uint8_t reg) {
      gen[i] |= gpr_lanes(reg) & ~kill[i];
    };
    auto add_write = [&](uint8_t reg) {
      kill[i] |= gpr_lanes(reg);
    };
    auto add_read_w = [&](uint8_t raw, uint8_t width) {
      gen[i] |= gpr_lanes(phys_gpr_index(d, raw, width), width,
                          is_high8_reg(d, raw, width)) & ~kill[i];
    };
    auto add_write_w = [&](uint8_t raw, uint8_t width) {
      kill[i] |= gpr_lanes(phys_gpr_index(d, raw, width), width,
                           is_high8_reg(d, raw, width));
    };

    if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u && mod != 3u &&
        (d.flags & HEX_X86_FLAG_RIP_REL) == 0u) {
      // REG-X86-STACK-ARITY (arity_api_native): [rsp+8] on SysV and
      // [rsp+40] on Win64 can be incoming arguments. Without a proven
      // frame delta do not publish a register count as the complete arity.
      const int64_t first_stack = abi_id == HEX_X86_ABI_MICROSOFT_X64 ? 40 : 8;
      if ((d.rm == 4u || d.rm == 5u) &&
          (d.index_reg != kRegNone || d.disp >= first_stack)) return -1;
      if (d.rm != kRegNone && d.rm < 16u) add_read(d.rm);
      if (d.index_reg != kRegNone && d.index_reg < 16u) add_read(d.index_reg);
    }

    if (d.kind == HEX_X86_KIND_JMP || d.kind == HEX_X86_KIND_JCC) {
      if ((d.flags & HEX_X86_FLAG_HAS_TARGET) != 0u && d.opcode != 0xffu) {
        const int32_t tidx = find_pc_idx(d.target);
        if (tidx < 0) return -1;
        target_idx[i] = tidx;
        is_block_start[static_cast<uint32_t>(tidx)] = 1u;
      } else if (is_indirect_jmp[i]) {
        add_read(d.rm);
      } else {
        return -1;
      }
      if (d.kind == HEX_X86_KIND_JMP && i + 1u < insn_count) {
        is_block_start[i + 1u] = 1u;
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_RET) {
      add_read(0u);
      if (i + 1u < insn_count) is_block_start[i + 1u] = 1u;
      continue;
    }

    if (d.kind == HEX_X86_KIND_NOP) continue;

    // REG-X86-CALL-ARITY: the byte-only API has no callee signature.
    // A call can consume untouched incoming arguments before clobbering them.
    if (d.kind == HEX_X86_KIND_CALL) return -1;

    if (d.kind == HEX_X86_KIND_PUSH) {
      if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (mod == 3u) add_read_w(d.rm, d.op_size);
      } else if ((d.flags & HEX_X86_FLAG_HAS_IMM) == 0u && d.rm < 16u) {
        add_read_w(d.rm, d.op_size);
      }
      continue;
    }

    if (d.kind == HEX_X86_KIND_POP) {
      if (d.rm < 16u) add_write_w(d.rm, d.op_size);
      continue;
    }

    // PR #10315: MOVD xmm0,edi and CVTSI2SD xmm0,esi consume GP
    // inputs. Never treat XMM register numbers as GPR reads or writes.
    if (is_sse2_insn(d)) {
      if (mod == 3u && (d.opcode2 == 0x6eu || d.opcode2 == 0x2au)) add_read(d.rm);
      if (mod == 3u && d.opcode2 == 0x7eu && (d.flags & HEX_X86_FLAG_HAS_66)) add_write(d.rm);
      if (d.opcode2 == 0x2cu || d.opcode2 == 0x50u || d.opcode2 == 0xd7u) add_write(d.reg);
      if (d.opcode2 == 0xc4u && mod == 3u) add_read_w(d.rm, 16u);
      if (d.opcode2 == 0xc5u) add_write(d.reg);
      if (d.opcode2 == 0x3au && mod == 3u) {
        const uint8_t width = pinsr_source_width(d);
        if (width == 0u) return -1;
        gen[i] |= gpr_lanes(d.rm, width) & ~kill[i];
      }
      continue;
    }

    // REG-X86-WORD-READ: match the operand widths in the general emitter.
    if (is_cmovcc_insn(d)) {
      if (mod == 3u) add_read_w(d.rm, d.op_size);
      add_read_w(d.reg, d.op_size);
      add_write_w(d.reg, d.op_size);
      continue;
    }

    if (is_setcc_insn(d)) {
      if (mod == 3u) add_write_w(d.rm, 8u);
      continue;
    }

    if (is_bit_scan_or_count(d)) {
      if (mod == 3u) add_read_w(d.rm, d.op_size);
      add_write_w(d.reg, d.op_size);
      continue;
    }

    if (is_shld_shrd_insn(d)) {
      add_read_w(d.reg, d.op_size);
      if (d.opcode2 == 0xa5u || d.opcode2 == 0xadu) add_read_w(1u, 8u);
      if (mod == 3u) {
        add_read_w(d.rm, d.op_size);
        add_write_w(d.rm, d.op_size);
      }
      continue;
    }

    if (is_bt_insn(d)) {
      if (d.opcode2 != 0xbau) add_read_w(d.reg, d.op_size);
      if (mod == 3u) add_read_w(d.rm, d.op_size);
      continue;
    }

    if (d.kind == HEX_X86_KIND_MOV) {
      if (d.opcode >= 0xb0u && d.opcode <= 0xbfu) {
        add_write_w(d.rm, d.op_size);
      } else if (d.opcode == 0xc6u || d.opcode == 0xc7u) {
        if (mod == 3u) add_write_w(d.rm, d.op_size);
      } else if (d.opcode == 0x88u || d.opcode == 0x89u) {
        add_read_w(d.reg, d.op_size);
        if (mod == 3u) add_write_w(d.rm, d.op_size);
      } else if (d.opcode == 0x8au || d.opcode == 0x8bu) {
        if (mod == 3u) add_read_w(d.rm, d.op_size);
        add_write_w(d.reg, d.op_size);
      }
    } else if (d.kind == HEX_X86_KIND_MOVZX || d.kind == HEX_X86_KIND_MOVSX) {
      if (d.opcode == 0x98u) {
        add_read_w(0u, d.op_size / 2u);
        add_write_w(0u, d.op_size);
      } else if (d.opcode == 0x99u) {
        add_read_w(0u, d.op_size);
        add_write_w(2u, d.op_size);
      } else {
        const uint8_t src_w = (d.opcode == 0x63u) ? (d.op_size == 64u ? 32u : d.op_size)
                                                  : ((d.opcode2 == 0xb6u || d.opcode2 == 0xbeu) ? 8u : 16u);
        if (mod == 3u) add_read_w(d.rm, src_w);
        add_write_w(d.reg, d.op_size);
      }
    } else if (d.kind == HEX_X86_KIND_LEA) {
      add_write_w(d.reg, d.op_size);
    } else if (d.kind == HEX_X86_KIND_CMP || d.opcode == 0x84u || d.opcode == 0x85u) {
      if (d.opcode == 0x3cu || d.opcode == 0x3du || d.opcode == 0xa8u || d.opcode == 0xa9u) {
        add_read_w(0u, d.op_size);
      } else if ((d.flags & HEX_X86_FLAG_HAS_MODRM) != 0u) {
        if (mod == 3u) add_read_w(d.rm, d.op_size);
        if ((d.flags & HEX_X86_FLAG_HAS_IMM) == 0u) add_read_w(d.reg, d.op_size);
      }
    } else if (d.kind == HEX_X86_KIND_MUL) {
      if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        add_read_w(0u, d.op_size);
        if (mod == 3u) add_read_w(d.rm, d.op_size);
        add_write_w(0u, d.op_size == 8u ? 16u : d.op_size);
        if (d.opcode == 0xf7u) add_write_w(2u, d.op_size);
      } else if (d.opcode == 0x0fu && d.opcode2 == 0xafu) {
        add_read_w(d.reg, d.op_size);
        if (mod == 3u) add_read_w(d.rm, d.op_size);
        add_write_w(d.reg, d.op_size);
      } else {
        if (mod == 3u) add_read_w(d.rm, d.op_size);
        add_write_w(d.reg, d.op_size);
      }
    } else if (d.kind == HEX_X86_KIND_ALU) {
      if (d.opcode < 0x40u) {
        const uint8_t grp = static_cast<uint8_t>((d.opcode >> 3u) & 7u);
        const uint8_t sub = static_cast<uint8_t>(d.opcode & 7u);
        if (sub == 0u || sub == 1u) {
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            // PR #10315: XOR DI,DI preserves RDI[63:16].
            add_write_w(d.rm, d.op_size);
          } else {
            add_read_w(d.reg, d.op_size);
            if (mod == 3u) {
              add_read_w(d.rm, d.op_size);
              add_write_w(d.rm, d.op_size);
            }
          }
        } else if (sub == 2u || sub == 3u) {
          if (grp == 6u && mod == 3u && d.reg == d.rm) {
            // PR #10315: XOR DI,DI preserves RDI[63:16].
            add_write_w(d.reg, d.op_size);
          } else {
            add_read_w(d.reg, d.op_size);
            if (mod == 3u) add_read_w(d.rm, d.op_size);
            add_write_w(d.reg, d.op_size);
          }
        } else {
          add_read_w(0u, d.op_size);
          add_write_w(0u, d.op_size);
        }
      } else if (d.opcode == 0x80u || d.opcode == 0x81u || d.opcode == 0x83u ||
                 d.opcode == 0xc0u || d.opcode == 0xc1u ||
                 (d.opcode >= 0xd0u && d.opcode <= 0xd3u) ||
                 d.opcode == 0xffu) {
        if (d.opcode == 0xd2u || d.opcode == 0xd3u) add_read_w(1u, 8u);
        if (mod == 3u) {
          add_read_w(d.rm, d.op_size);
          add_write_w(d.rm, d.op_size);
        }
      } else if (d.opcode == 0xf6u || d.opcode == 0xf7u) {
        const uint8_t grp = static_cast<uint8_t>((d.modrm >> 3u) & 7u);
        if (grp == 6u || grp == 7u) {
          const uint8_t acc_width = d.op_size == 8u ? 16u : d.op_size;
          add_read_w(0u, acc_width);
          if (d.opcode == 0xf7u) add_read_w(2u, d.op_size);
          if (mod == 3u) add_read_w(d.rm, d.op_size);
          add_write_w(0u, acc_width);
          if (d.opcode == 0xf7u) add_write_w(2u, d.op_size);
        } else if (mod == 3u) {
          add_read_w(d.rm, d.op_size);
          add_write_w(d.rm, d.op_size);
        }
      }
    }
  }

  bool changed = true;
  for (uint32_t iter = 0u; changed && iter < 128u; ++iter) {
    changed = false;
    for (uint32_t i = insn_count; i-- > 0u;) {
      uint64_t live_out = 0u;
      const HexX86Decoded& d = insns[i];
      if (d.kind == HEX_X86_KIND_RET) {
      } else if (d.kind == HEX_X86_KIND_JMP) {
        if (target_idx[i] >= 0 && static_cast<uint32_t>(target_idx[i]) < insn_count) {
          live_out |= live_in[static_cast<uint32_t>(target_idx[i])];
        } else if (is_indirect_jmp[i]) {
          for (uint32_t k = i + 1u; k < insn_count; ++k) {
            if (is_block_start[k] || k == i + 1u) {
              live_out |= live_in[k];
            }
          }
        }
      } else if (d.kind == HEX_X86_KIND_JCC) {
        if (i + 1u < insn_count) live_out |= live_in[i + 1u];
        if (target_idx[i] >= 0 && static_cast<uint32_t>(target_idx[i]) < insn_count) {
          live_out |= live_in[static_cast<uint32_t>(target_idx[i])];
        }
      } else {
        if (i + 1u < insn_count) live_out |= live_in[i + 1u];
      }
      const uint64_t next_in = gen[i] | (live_out & ~kill[i]);
      if (next_in != live_in[i]) {
        live_in[i] = next_in;
        changed = true;
      }
    }
  }

  const uint64_t entry_live = live_in[0];
  int32_t num_p = 0;
  for (uint8_t r = 0u; r < 16u; ++r) {
    if ((entry_live & gpr_lanes(r)) != 0u) {
      const int32_t pidx = abi_param_index(abi_id, r);
      if (pidx >= 0 && pidx + 1 > num_p) num_p = pidx + 1;
    }
  }
  return num_p;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_text_ptr")
const char* hex_x86_64_decomp_get_text_ptr(void) {
  return g_x86_output.text;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_text_len")
uint32_t hex_x86_64_decomp_get_text_len(void) {
  return g_x86_output.text_len;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_linemap_ptr")
const HexLineMapEntry* hex_x86_64_decomp_get_linemap_ptr(void) {
  return g_x86_output.linemap;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_get_linemap_count")
uint32_t hex_x86_64_decomp_get_linemap_count(void) {
  return g_x86_output.linemap_count;
}

HEX_WASM_EXPORT("hex_x86_64_decomp_was_user_ctx_applied")
uint32_t hex_x86_64_decomp_was_user_ctx_applied(void) {
  return g_x86_output.user_ctx_applied ? 1u : 0u;
}

}  // extern "C"
