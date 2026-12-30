// Two unrelated layouts with one short name.
namespace ui { struct Node { int x; int y; Node *child; }; int left(Node *n) { return n->x + n->child->y; } }
namespace net { struct Node { long peer; char name[8]; }; long peer_of(Node *n) { return n->peer + n->name[0]; } }
template <class T, int N> struct Vec { T data[N]; int used; };
int last(Vec<short, 4> &v) { return v.data[v.used - 1]; }
