// Abstract classes: pure virtual functions are bound to the C++ runtime, and
// GCC leaves the destructor slots of a class without a complete object zero.
struct Task { virtual ~Task(); virtual int run(int) = 0; virtual int stop() = 0; };
struct Timer { virtual int tick(); long due; };
struct Alarm : Task { int run(int) override; int stop() override; int level; };
Task::~Task() {}
int Timer::tick() { return static_cast<int>(due) + 3; }
int Alarm::run(int n) { return n + level; }
int Alarm::stop() { return level = 0; }
int use(Task *task) { return task->run(2); }
