// Same size, names and offsets; only the member types or the bases differ.
namespace ui { struct Pair { int *value; long tag; }; int first(Pair *p) { return *p->value; } }
namespace net { struct Pair { double value; long tag; }; double second(Pair *p) { return p->value; } }
namespace a { struct Left { long id; }; struct Right { double id; };
  struct Leaf : Left {}; long left(Leaf *p) { return p->id; } }
namespace b { struct Leaf : a::Right {}; double right(Leaf *p) { return p->id; } }
