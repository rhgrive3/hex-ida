// Ground truth for the loader-truth fixtures; see build.sh.
typedef unsigned long size_t_;
extern "C" int ext_call(int);
extern "C" void ext_log(const char *, int);
void operator delete(void *, decltype(sizeof 0)) noexcept;
void operator delete(void *) noexcept;

enum class Mode : unsigned char { Idle = 1, Busy = 4, Done = 200 };
enum Plain { PlainA = -2, PlainB = 7 };

struct Point { int x; short y; Mode mode; unsigned flags : 3; unsigned rest : 5; };
struct Base { virtual ~Base(); virtual int area(int k); int id; };
struct Other { virtual int weight(); long mass; };
struct Shape : Base, Other { int area(int k) override; int weight() override; Point origin; int (*callback)(int, Point *); };

thread_local int tls_counter = 5;
int global_table[4] = {1, 2, 3, 4};
Point global_point = {3, 4, Mode::Busy, 2, 9};
const char *global_names[2] = {"alpha", "beta"};

Base::~Base() { ext_log("base", id); }
int Base::area(int k) { return ext_call(k) + id; }
int Other::weight() { return (int)mass; }
int Shape::area(int k) { return callback(k, &origin) * 3; }
int Shape::weight() { return origin.x + ext_call(origin.y); }

int take_rref(Point &&p, int Shape::*member, const Point *__restrict q) { return p.x + (member != nullptr) + q->y; }
__attribute__((always_inline)) static inline int scaled(int value, Mode mode) { int r = value * (int)mode; return r + 1; }
extern "C" int use_inline(int seed, Plain plain) { int local = ext_call(seed); return scaled(local, Mode::Done) + plain; }
extern "C" int may_throw(Shape *s) { try { return s->area(ext_call(1)); } catch (int e) { return e + tls_counter; } }
extern "C" int run(Shape *s, int n) { int sum = 0; for (int i = 0; i < n; i++) sum += s->area(i) + global_table[i & 3]; ext_log(global_names[0], sum); return sum + global_point.x; }

__attribute__((constructor)) static void on_load() { global_table[0] = ext_call(7); }
__attribute__((destructor)) static void on_unload() { ext_log("bye", 0); }
