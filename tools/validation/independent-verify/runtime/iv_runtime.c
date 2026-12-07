// Independent-verifier execution runtime (AArch64 Linux user mode, static).
//
// Reads an execution plan (binary, see plan.py) from argv[1], maps the memory
// images at their fixed guest addresses, materialises external-call stubs, and
// for every input vector calls the device under test through iv_call with the
// complete architectural register state. It writes one binary record per
// vector to stdout: termination status, full post-call register state, the
// external-call trace (arguments + memory digest at the call), and every
// 64-byte block of writable memory that changed.
//
// The runtime deliberately knows nothing about the decompiler: the same
// binary runs the original machine code (entry = fixed address) and the
// recompiled C (entry = linked weak symbol iv_dut).
#define _GNU_SOURCE
#include <signal.h>
#include <errno.h>
#include <time.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/time.h>
#include <ucontext.h>
#include <unistd.h>

typedef struct {
  uint64_t x[31];
  uint64_t sp;
  uint64_t nzcv;
  uint64_t fpsr;
  uint8_t v[32][16];
} IvRegs;

_Static_assert(sizeof(IvRegs) == 784, "IvRegs layout must match iv_trampoline.S");

extern int iv_call(const IvRegs *in, IvRegs *out, uint64_t fn);
extern void iv_recover(void);
extern void iv_ext_common(void);
extern char iv_dut[] __attribute__((weak));

#define IV_MAX_IMAGES 16
#define IV_MAX_EXT 256
#define IV_MAX_CALLS_HARD 4096
#define IV_BLOCK 64

typedef struct {
  uint64_t addr, size;
  uint32_t kind;  // 0 code, 1 data restored per vector, 2 seeded per vector
  uint8_t *initial;
  uint8_t *snapshot;
} Image;

typedef struct {
  uint32_t ret_kind;  // 0 int, 1 pointer into ptr_base, 2 fp64, 3 fp32
  uint64_t ptr_base;
} Ext;

typedef struct {
  uint32_t id, seq;
  uint64_t x[8];
  uint8_t q[8][16];
  uint64_t mem_digest;
  uint64_t x8;
} CallRec;

static Image g_img[IV_MAX_IMAGES];
static uint32_t g_nimg;
static Ext g_ext[IV_MAX_EXT];
static uint32_t g_next;
static uint64_t g_ext_base;
static uint32_t g_ext_stride;
static CallRec *g_calls;
static uint32_t g_ncalls;
// Stub results vary per vector (salt derived from the vector seed) so that
// paths gated on callee results are reachable; an optional plan-level table
// overrides x0-x7/q0-q7 after the k-th call (used to replay SMT models).
static uint64_t g_ret_salt;
static uint32_t g_nover;
static const uint8_t *g_over;
#define IV_OVER_SIZE (8 + 64 + 128)
static uint32_t g_max_calls;
static volatile uint32_t g_signo;
static volatile uint64_t g_fault_addr, g_fault_pc;
static volatile int g_status;  // 1 signal, 2 timeout, 3 call limit (4 = skipped: timeout budget)
static volatile sig_atomic_t g_in_dut;
static uint32_t g_timeout_ms;

static uint8_t *g_plan;
static size_t g_plan_len, g_plan_off;

static void die(const char *msg) {
  fprintf(stderr, "iv_runtime: %s\n", msg);
  _exit(70);
}

static void *take(size_t n) {
  if (g_plan_off + n > g_plan_len) die("truncated plan");
  void *p = g_plan + g_plan_off;
  g_plan_off += (n + 7u) & ~(size_t)7u;
  return p;
}

static uint64_t take64(void) { uint64_t v; memcpy(&v, take(8), 8); return v; }

static uint64_t xorshift(uint64_t *s) {
  uint64_t x = *s;
  x ^= x << 13; x ^= x >> 7; x ^= x << 17;
  return *s = x;
}

static uint64_t mix(uint64_t a, uint64_t b) {
  uint64_t x = a * 0x9e3779b97f4a7c15ull ^ (b + 0x632be59bd9b4e019ull);
  x ^= x >> 31; x *= 0xbf58476d1ce4e5b9ull; x ^= x >> 29;
  return x;
}

static uint64_t mem_digest(void) {
  uint64_t h = 0xcbf29ce484222325ull;
  for (uint32_t i = 0; i < g_nimg; ++i) {
    if (g_img[i].kind == 0) continue;
    const uint8_t *p = (const uint8_t *)(uintptr_t)g_img[i].addr;
    for (uint64_t k = 0; k < g_img[i].size; ++k) { h ^= p[k]; h *= 0x100000001b3ull; }
  }
  return h;
}

// Called from iv_ext_common with the stub id and the saved-argument frame:
// frame[0..7] = x0..x7, frame+64 = q0..q7, frame+208 = x8.
void iv_ext_record(uint64_t id, uint8_t *frame) {
  if (g_ncalls >= g_max_calls) {
    g_status = 3;
    raise(SIGUSR1);
    return;
  }
  CallRec *c = &g_calls[g_ncalls];
  c->id = (uint32_t)id;
  c->seq = g_ncalls;
  memcpy(c->x, frame, 64);
  memcpy(c->q, frame + 64, 128);
  memcpy(&c->x8, frame + 208, 8);
  c->mem_digest = mem_digest();
  uint64_t seed = mix(id + 1, g_ncalls + 1) ^ g_ret_salt;
  uint64_t rx[8];
  for (int k = 0; k < 8; ++k) rx[k] = mix(seed, 100 + k);
  const Ext *e = id < g_next ? &g_ext[id] : 0;
  if (e && e->ret_kind == 1) rx[0] = e->ptr_base + (rx[0] & 0x3c0);
  uint8_t q[8][16];
  for (int k = 0; k < 8; ++k) {
    uint64_t lo = mix(seed, 200 + k), hi = mix(seed, 300 + k);
    memcpy(q[k], &lo, 8);
    memcpy(q[k] + 8, &hi, 8);
  }
  // FP returns are finite, exactly representable values so the caller's
  // arithmetic is meaningful; NaN handling is exercised through inputs.
  if (e && e->ret_kind == 2) {
    double d = (double)(int64_t)(rx[1] % 2001) / 8.0 - 125.0;
    memset(q[0], 0, 16);
    memcpy(q[0], &d, 8);
  } else if (e && e->ret_kind == 3) {
    float f = (float)(int64_t)(rx[1] % 2001) / 8.0f - 125.0f;
    memset(q[0], 0, 16);
    memcpy(q[0], &f, 4);
  }
  for (uint32_t o = 0; o < g_nover; ++o) {
    uint64_t k;
    memcpy(&k, g_over + (size_t)o * IV_OVER_SIZE, 8);
    if (k == g_ncalls) {
      memcpy(rx, g_over + (size_t)o * IV_OVER_SIZE + 8, 64);
      memcpy(q, g_over + (size_t)o * IV_OVER_SIZE + 72, 128);
    }
  }
  memcpy(frame, rx, 64);
  memcpy(frame + 64, q, 128);
  g_ncalls++;
}

static void on_signal(int sig, siginfo_t *si, void *ctxp) {
  ucontext_t *uc = (ucontext_t *)ctxp;
  if (!g_in_dut) {
    if (sig == SIGALRM) return;  // late expiration outside a completed vector
    _exit(71);
  }
  g_signo = (uint32_t)sig;
  g_fault_addr = (uint64_t)(uintptr_t)si->si_addr;
  g_fault_pc = uc->uc_mcontext.pc;
  if (sig == SIGALRM) g_status = 2;
  else if (sig != SIGUSR1) g_status = 1;
  uc->uc_mcontext.pc = (uint64_t)(uintptr_t)&iv_recover;
}

// Invoked only after the assembly trampoline saved its recovery SP.
// Both the normal and recovery exits call iv_finish_timer before restoring
// the harness registers. No stale timer can escape into the next vector.
void iv_arm_timer(void) {
  struct itimerval it = {{0, 0}, {g_timeout_ms / 1000, (g_timeout_ms % 1000) * 1000}};
  g_in_dut = 1;
  if (setitimer(ITIMER_REAL, &it, 0)) die("arm timer failed");
}

void iv_finish_timer(void) {
  sigset_t set, old;
  sigemptyset(&set);
  sigaddset(&set, SIGALRM);
  if (sigprocmask(SIG_BLOCK, &set, &old)) die("block timer signal failed");
  g_in_dut = 0;
  struct itimerval off = {{0, 0}, {0, 0}};
  if (setitimer(ITIMER_REAL, &off, 0)) die("disarm timer failed");
  struct timespec zero = {0, 0};
  int pending;
  do {
    pending = sigtimedwait(&set, 0, &zero);
  } while (pending == SIGALRM || (pending < 0 && errno == EINTR));
  if (pending < 0 && errno != EAGAIN) die("drain timer failed");
  if (sigprocmask(SIG_SETMASK, &old, 0)) die("restore signal mask failed");
}

static void install_handlers(void) {
  static uint8_t altstack[1 << 16];
  stack_t ss = {.ss_sp = altstack, .ss_size = sizeof(altstack), .ss_flags = 0};
  if (sigaltstack(&ss, 0)) die("alternate signal stack failed");
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_sigaction = on_signal;
  sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigemptyset(&sa.sa_mask);
  const int sigs[] = {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGTRAP, SIGALRM, SIGUSR1, SIGABRT, SIGSYS};
  for (unsigned i = 0; i < sizeof(sigs) / sizeof(sigs[0]); ++i)
    if (sigaction(sigs[i], &sa, 0)) die("signal handler installation failed");
}

static void reset_images(uint64_t seed) {
  for (uint32_t i = 0; i < g_nimg; ++i) {
    uint8_t *p = (uint8_t *)(uintptr_t)g_img[i].addr;
    if (g_img[i].kind == 2) {
      uint64_t s = mix(seed, i + 1) | 1;
      for (uint64_t k = 0; k < g_img[i].size; k += 8) {
        uint64_t v = xorshift(&s);
        memcpy(p + k, &v, g_img[i].size - k < 8 ? g_img[i].size - k : 8);
      }
    } else {
      memcpy(p, g_img[i].initial, g_img[i].size);
    }
    memcpy(g_img[i].snapshot, p, g_img[i].size);
  }
}

static void out(const void *p, size_t n) {
  const uint8_t *b = (const uint8_t *)p;
  while (n) {
    ssize_t w = write(1, b, n);
    if (w <= 0) _exit(72);
    b += w; n -= (size_t)w;
  }
}

int main(int argc, char **argv) {
  if (argc != 2) die("usage: iv_runtime <plan>");
  FILE *f = fopen(argv[1], "rb");
  if (!f) die("cannot open plan");
  fseek(f, 0, SEEK_END);
  g_plan_len = (size_t)ftell(f);
  fseek(f, 0, SEEK_SET);
  g_plan = malloc(g_plan_len);
  if (fread(g_plan, 1, g_plan_len, f) != g_plan_len) die("short read");
  fclose(f);

  if (memcmp(take(8), "IVPLAN03", 8) != 0) die("bad magic");
  g_nimg = (uint32_t)take64();
  g_next = (uint32_t)take64();
  uint32_t nvec = (uint32_t)take64();
  g_ext_base = take64();
  g_ext_stride = (uint32_t)take64();
  uint64_t entry = take64();
  g_timeout_ms = (uint32_t)take64();
  g_max_calls = (uint32_t)take64();
  // Timeout budget (0 = unlimited): after this many timed-out vectors the
  // remaining vectors are not run and are reported with status 4. A program
  // that already diverged by non-termination is not re-run for seconds per
  // vector; the verifier never counts a skipped vector as agreement.
  uint32_t max_timeouts = (uint32_t)take64();
  uint32_t ntimeouts = 0;
  if (g_nimg > IV_MAX_IMAGES || g_next > IV_MAX_EXT || g_max_calls > IV_MAX_CALLS_HARD) die("limits");
  const int linked_dut = !entry;
  if (!entry) entry = (uint64_t)(uintptr_t)iv_dut;
  if (!entry) die("no entry and no linked iv_dut");

  for (uint32_t i = 0; i < g_nimg; ++i) {
    g_img[i].addr = take64();
    g_img[i].size = take64();
    g_img[i].kind = (uint32_t)take64();
    g_img[i].initial = take(g_img[i].size);
    g_img[i].snapshot = malloc(g_img[i].size ? g_img[i].size : 1);
    uint64_t lo = g_img[i].addr & ~0xfffull;
    uint64_t hi = (g_img[i].addr + g_img[i].size + 0xfffull) & ~0xfffull;
    // Images may share pages; map only the pages no earlier image covers.
    for (uint64_t pg = lo; pg < hi; pg += 0x1000) {
      int covered = 0;
      for (uint32_t j = 0; j < i && !covered; ++j) {
        uint64_t jl = g_img[j].addr & ~0xfffull;
        uint64_t jh = (g_img[j].addr + g_img[j].size + 0xfffull) & ~0xfffull;
        covered = pg >= jl && pg < jh;
      }
      if (covered) continue;
      // Candidate runs may inspect the original images as data, but must
      // never execute them (including a tail call or integer-to-pointer call).
      // The external stub mapping below remains executable on both sides.
      int prot = PROT_READ | PROT_WRITE;
      if (!linked_dut) prot |= PROT_EXEC;
      void *m = mmap((void *)(uintptr_t)pg, 0x1000, prot,
                     MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
      if (m == MAP_FAILED || (uint64_t)(uintptr_t)m != pg) die("cannot map image page");
    }
  }
  for (uint32_t i = 0; i < g_next; ++i) {
    g_ext[i].ret_kind = (uint32_t)take64();
    g_ext[i].ptr_base = take64();
  }
  g_nover = (uint32_t)take64();
  if (g_nover > IV_MAX_CALLS_HARD) die("limits");
  g_over = take((size_t)g_nover * IV_OVER_SIZE);
  if (g_next) {
    uint64_t lo = g_ext_base & ~0xfffull;
    uint64_t hi = (g_ext_base + (uint64_t)g_next * g_ext_stride + 0xfffull) & ~0xfffull;
    void *m = mmap((void *)(uintptr_t)lo, hi - lo, PROT_READ | PROT_WRITE | PROT_EXEC,
                   MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    if (m == MAP_FAILED) die("cannot map stub region");
    for (uint32_t i = 0; i < g_next; ++i) {
      uint32_t *w = (uint32_t *)(uintptr_t)(g_ext_base + (uint64_t)i * g_ext_stride);
      w[0] = 0xD2800010u | ((i & 0xffffu) << 5);  // movz x16, #i
      w[1] = 0x58000071u;                         // ldr x17, #12
      w[2] = 0xD61F0220u;                         // br x17
      w[3] = 0xD503201Fu;                         // nop
      uint64_t h = (uint64_t)(uintptr_t)&iv_ext_common;
      memcpy(&w[4], &h, 8);
    }
    __builtin___clear_cache((char *)(uintptr_t)lo, (char *)(uintptr_t)hi);
  }
  g_calls = calloc(g_max_calls + 1, sizeof(CallRec));
  install_handlers();

  for (uint32_t vi = 0; vi < nvec; ++vi) {
    IvRegs in, outr;
    memcpy(&in, take(sizeof(IvRegs)), sizeof(IvRegs));
    uint64_t seed = take64();
    uint64_t entry_override = take64();
    memset(&outr, 0, sizeof(outr));
    reset_images(seed);
    g_ret_salt = mix(seed, 0x5a17);
    for (uint32_t i = 0; i < g_nimg; ++i)
      if (g_img[i].kind == 0)
        __builtin___clear_cache((char *)(uintptr_t)g_img[i].addr,
                                (char *)(uintptr_t)(g_img[i].addr + g_img[i].size));
    g_ncalls = 0; g_status = 0; g_signo = 0; g_fault_addr = 0; g_fault_pc = 0;
    if (max_timeouts && ntimeouts >= max_timeouts) {
      uint32_t hdr[4] = {0x31525649u /* IVR1 */, 4u, 0u, 0u};
      out(hdr, sizeof(hdr));
      uint64_t used = entry_override ? entry_override : entry;
      uint64_t fa[4] = {0, 0, 0, used};
      out(fa, sizeof(fa));
      out(&outr, sizeof(outr));
      continue;
    }
    int rc = iv_call(&in, &outr, entry_override ? entry_override : entry);
    uint32_t status = rc == 0 ? 0u : (uint32_t)(g_status ? g_status : 1);
    if (rc == 0 && g_status == 3) status = 3;
    if (status == 2) ntimeouts++;
    // Count changed blocks.
    uint32_t nblocks = 0;
    for (uint32_t i = 0; i < g_nimg; ++i) {
      if (g_img[i].kind == 0) continue;
      const uint8_t *p = (const uint8_t *)(uintptr_t)g_img[i].addr;
      for (uint64_t k = 0; k < g_img[i].size; k += IV_BLOCK) {
        uint64_t n = g_img[i].size - k < IV_BLOCK ? g_img[i].size - k : IV_BLOCK;
        if (memcmp(p + k, g_img[i].snapshot + k, n)) nblocks++;
      }
    }
    uint32_t hdr[4] = {0x31525649u /* IVR1 */, status, g_signo, g_ncalls};
    out(hdr, sizeof(hdr));
    uint64_t used = entry_override ? entry_override : entry;
    uint64_t fa[4] = {g_fault_addr, g_fault_pc, nblocks, used};
    out(fa, sizeof(fa));
    out(&outr, sizeof(outr));
    out(g_calls, (size_t)g_ncalls * sizeof(CallRec));
    for (uint32_t i = 0; i < g_nimg; ++i) {
      if (g_img[i].kind == 0) continue;
      const uint8_t *p = (const uint8_t *)(uintptr_t)g_img[i].addr;
      for (uint64_t k = 0; k < g_img[i].size; k += IV_BLOCK) {
        uint64_t n = g_img[i].size - k < IV_BLOCK ? g_img[i].size - k : IV_BLOCK;
        if (!memcmp(p + k, g_img[i].snapshot + k, n)) continue;
        uint8_t blk[8 + IV_BLOCK];
        uint64_t a = g_img[i].addr + k;
        memset(blk, 0, sizeof(blk));
        memcpy(blk, &a, 8);
        memcpy(blk + 8, p + k, n);
        out(blk, sizeof(blk));
      }
    }
  }
  return 0;
}
