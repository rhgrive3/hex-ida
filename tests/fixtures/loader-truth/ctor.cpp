extern "C" int make_value(int);
int value = make_value(7);
extern "C" int twice(int x) { return make_value(x) * 2; }
