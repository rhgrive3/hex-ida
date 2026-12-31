// The only corrected pointer of the i386 library is `hook`. The vtable and its
// typeinfo are REL relative words, whose file bytes are already the address.
struct One { virtual int f(); int x; };
int One::f() { return x; }
extern "C" __attribute__((visibility("default"))) int twice(int n) { return n * 2; }
int (*hook)(int) = twice;
