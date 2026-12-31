/* Buffer is one type in both units. Tail is not: 3 or 4 bytes, the same size. */
struct Buffer { char data[4]; int grid[2][3]; };
#ifdef FIRST
struct Tail { int used; char data[3]; };
int first(struct Buffer *b, struct Tail *t) { return b->data[1] + b->grid[1][2] + t->data[2]; }
#else
struct Tail { int used; char data[4]; };
int second(struct Buffer *b, struct Tail *t) { return b->data[2] + b->grid[0][1] + t->data[3]; }
#endif
