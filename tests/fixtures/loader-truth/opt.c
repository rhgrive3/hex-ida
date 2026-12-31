/* GCC -O2: a constant-propagated clone, a cold split and a variadic call. */
extern int ext_call(int); extern void ext_log(const char *, ...) __attribute__((cold));
struct item { union { int i; float f; } u; struct { short lo, hi; }; struct item *next; int (*visit)(struct item *restrict, const char *fmt, ...); };
enum level { LOW = -1, HIGH = 9 };
static __attribute__((noinline)) int helper(int a, int b, int c) { int t = a * b; return ext_call(t + c); }
int use_helper(int x, int y) { return helper(x, 3, y) + helper(y, 3, x); }
int may_fail(struct item *it, enum level lv, int k) {
  if (__builtin_expect(k > 100, 0)) { ext_log("bad %d", k); ext_log("worse %d", lv); __builtin_abort(); }
  return it->u.i + it->hi + it->visit(it, "x");
}
int log_all(const char *fmt, ...) { return ext_call(fmt[0]); }
