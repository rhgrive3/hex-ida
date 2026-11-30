# IDA-style view: measurement and meaning checks

Tools for the IDA-style Clean View (`js/decompiler/ida-style.js` and its
helpers `ida-structure.js`, `ida-frame.js`, `ida-expr.js`, `ida-webs.js`).
The view is display only, but every rewrite must keep the meaning of the
faithful decompiler output. These tools measure how readable the view is and
prove that it still means the same thing.

Set `HEXR=<checkout>` to run a tool against another checkout (for example a
`git worktree` of `origin/main` as the baseline). Without it, the tools use
the checkout they live in.

Requirements: Node 22, Python 3, `aarch64-linux-gnu-gcc` and `qemu-aarch64`
(Debian/Ubuntu: `apt-get install gcc-aarch64-linux-gnu libc6-dev-arm64-cross qemu-user`).

## 1. Dump the decompiler output once (CodeFuse, 160 binaries)

```sh
T=tools/validation/ida-view; W=/tmp/idaview; mkdir -p $W/dumps
B=benchmarks/public/codefuse-arm64
python3 -c "import json;m=json.load(open('$B/manifest.json'))
for x in m['cases']: print(x['id'].replace('/','__'), x['binary'])" > $W/cases.txt
cat $W/cases.txt | xargs -P 4 -L 1 sh -c "node $T/dump.mjs $B/\$1 $W/dumps/\$0.json >/dev/null 2>&1 || echo FAIL \$0"
```

The dump holds the raw lines only; it does not depend on the IDA-style code.

## 2. Readability numbers against the IDA Pro 9.1 reference

```sh
node $T/render.mjs $W/dumps $W/r _O2_          # IDA-style text per function
python3 $T/metrics.py $W/r O2                   # Lines / Casts / Strings / PtrParams vs IDA
python3 $T/metrics.py $W/r O2 -v                # + the functions furthest from IDA
python3 $T/castcat.py $W/r 30                   # which casts are left, with an example each
python3 $T/cats.py $W/r                         # line kinds: decl / stmt / copy / ctrl ...
```

## 3. Meaning checks (all three must show 0 regressions against main)

Build a baseline once: `git worktree add $W/base origin/main`.

```sh
# a) CodeFuse: run each function (raw text and IDA view) with 5 fixed inputs under qemu
for i in 0 1 2 3; do HEXR=$W/base node $T/cf-diff.mjs $W/dumps $W/cfd-base $i 4 _no_g & done; wait
for i in 0 1 2 3; do node $T/cf-diff.mjs $W/dumps $W/cfd-new $i 4 _no_g noraw & done; wait
python3 $T/cfd-cmp.py $W/cfd-base $W/cfd-new        # REGRESSIONS 0

# b) CodeFuse: every function's IDA view must still compile where main's did
for i in 0 1 2 3; do HEXR=$W/base node $T/cf-compile.mjs $W/dumps $W/cf-base $i 4 & done; wait
for i in 0 1 2 3; do node $T/cf-compile.mjs $W/dumps $W/cf-new $i 4 noraw & done; wait
python3 $T/cf-cmp.py $W/cf-base $W/cf-new           # last line (regressions) must be 0

# c) HumanEval-Decompile: 164 tasks x O0-O3, compiled for AArch64, decompiled,
#    then raw and IDA view are rebuilt with the task's own tests (asserts)
mkdir -p $W/he && (cd $W && for i in 0 1 2 3; do node $OLDPWD/$T/he.mjs $i 4 he dump & done; wait)
(cd $W && for i in 0 1 2 3; do HEXR=$W/base node $OLDPWD/$T/he-eval.mjs $i 4 he base & done; wait)
(cd $W && for i in 0 1 2 3; do node $OLDPWD/$T/he-eval.mjs $i 4 he new 1 & done; wait)
(cd $W && python3 $OLDPWD/$T/he-cmp.py base new he)  # no REGRESS lines
```

Known baseline failures on main are fine; only a change from same/PASS to
different/FAIL is a regression. Also run the unit tests:
`node --test tests/decompiler/ida-style.test.mjs`.
