/* A77: reproduce ordinary structured-C display without executing emitted C.
 * Run from the repository root (Bash):
 * g++ -std=c++20 -O0 -Icpp/include -Icpp/src -Icpp/src/decompiler \
 *   -ffunction-sections -fdata-sections -Wl,--gc-sections \
 *   docs/audit/repro-pr-9993-a77.cpp cpp/src/decompiler/ir/{c_printer,ir_structurer}.cpp \
 *   -o /tmp/hex-a77 && /tmp/hex-a77
 */
#include <cstdio>
#include <string_view>
#include "decompiler/ir/c_printer.hpp"
#include "decompiler/ir/ir_structurer.hpp"

using namespace hex::decompiler::ir;
namespace {
struct Graph {
    explicit Graph(hex::Arena& arena) : b(&arena) {
        for (int i = 0; i < 6; ++i) {
            blocks[i].id = i;
            blocks[i].addr = 1 + i;
        }
    }
    void branch(int i, const char* name, int yes, int no, bool reverse) {
        blocks[i].term_op = TERM_COND_FLAG;
        blocks[i].cond = b.make_var(name, CType::i(32));
        blocks[i].succ_true = reverse ? no : yes;
        blocks[i].succ_false = reverse ? yes : no;
    }
    void jump(int i, int to) {
        blocks[i].term_op = TERM_BR;
        blocks[i].succ_true = to;
    }
    void call(int i, const char* name) {
        markers[i] = b.make_expr_stmt(b.make_call(name, nullptr, 0, CType::i(32)), 1 + i, i);
        blocks[i].stmts = &markers[i];
        blocks[i].stmt_count = 1;
    }
    std::string_view render(hex::Arena& arena, unsigned n) {
        const auto s = structure_cfg(b, {blocks, n, 0});
        if (!s.ok || !s.root_block) return {};
        const auto p = print_c_stmt(arena, s.root_block);
        return p.ok && p.text ? std::string_view(p.text) : std::string_view{};
    }
    CAstBuilder b;
    StructurerBlock blocks[6]{};
    CStmt* markers[6]{};
};

int depth_at(std::string_view text, std::size_t p) {
    int depth = 0;
    for (char c : text.substr(0, p)) depth += (c == '{') - (c == '}');
    return depth;
}

bool join_preserved(std::string_view s) {
    const auto a = s.find("one();"), b = s.find("two();");
    const auto post = s.find("post();"), finish = s.find("finish();");
    return a < post && b < post && post < finish &&
           depth_at(s, a) == 3 && depth_at(s, b) == 3 &&
           depth_at(s, post) == 2 && depth_at(s, finish) == 1 &&
           s.find("post();", post + 1) == s.npos;
}

bool label_has_statement(std::string_view s) {
    const auto target = s.find("goto L_3;");
    const auto label = s.find("\nL_3: ;\n}");
    return target < label && label != s.npos;
}
}

int main(int argc, char**) {
    static unsigned char storage[1024 * 1024];
    unsigned joins = 0, labels = 0;
    const bool emit = argc > 1; // Output is optional, for C syntax-only checks.
    for (unsigned v = 0; v < 4; ++v) {
        hex::Arena arena;
        arena.init_fixed(storage, sizeof storage);
        Graph g(arena);
        g.branch(0, "p", 1, 5, v & 1);
        g.branch(1, "q", 2, 3, v & 2);
        g.call(2, "one"); g.jump(2, 4);
        g.call(3, "two"); g.jump(3, 4);
        g.call(4, "post"); g.jump(4, 0);
        g.call(5, "finish"); g.blocks[5].term_op = TERM_RET;
        const auto join = g.render(arena, 6);
        joins += join_preserved(join);
        if (emit) {
            std::printf("void join_%u(int p, int q)\n%.*s\n",
                        v, static_cast<int>(join.size()), join.empty() ? "" : join.data());
        }

        arena.init_fixed(storage, sizeof storage);
        Graph e(arena);
        e.branch(0, "p", 1, 2, v & 1);
        e.call(1, "one"); e.branch(1, "q", 2, 3, v & 2);
        e.call(2, "two"); e.branch(2, "r", 1, 3, v & 2);
        const auto label = e.render(arena, 4);
        labels += label_has_statement(label);
        if (emit) {
            std::printf("void label_%u(int p, int q, int r)\n%.*s\n",
                        v, static_cast<int>(label.size()), label.empty() ? "" : label.data());
        }
    }

    std::fprintf(stderr, "A77 join: %u/4; final label: %u/4\n", joins, labels);
    const bool negative_controls =
        !join_preserved("{while(p){if(q){one();post();}else{two();post();}}finish();}") &&
        !label_has_statement("{\ngoto L_3;\nL_3:\n}");
    return joins == 4 && labels == 4 && negative_controls ? 0 : 1;
}
