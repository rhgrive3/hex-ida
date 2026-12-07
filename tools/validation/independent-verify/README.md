# Independent semantic-equivalence verifier (`iv`)

An verification system for HEX-IDA's ARM64 decompiler that is **independent of
the decompiler**: it never trusts the decompiler's inferred signature, types,
loss flags or IR. It answers one question for every function:

> Does the decompiled C, recompiled for AArch64, behave like the original
> machine code at the ABI boundary, for all inputs?

and it answers it with three kinds of evidence that are kept separate:

| evidence | engine | verdicts |
|---|---|---|
| differential execution | QEMU user-mode (+ Unicorn replay of the original) | `pass`, `mismatch`, `mismatch-declared-loss`, `ub-sensitive`, `abi-profile-dependent`, `abi-ambiguous`, `ordering-weakened`, `inconclusive`, … |
| SMT proof | Z3 symbolic execution of *both* machine codes with a validated lifter | `equivalent`, `nonequivalent-confirmed`, `nonequivalent-unconfirmed`, `unknown`, `out-of-scope` |
| counterexample | input minimiser + source delta reducer | minimal regression fixture (`regressions/*.json`) |

Timeouts, bounds, unsupported instructions and solver `unknown` are **never**
counted as success; they are reported as `unknown` with a typed reason.

## Why a new verifier (what the existing gates cannot see)

| existing gate | blind spot found during the audit | how `iv` closes it |
|---|---|---|
| G-RECOMPILE (`tools/decompiler/quality/measure.mjs`) | syntax-only (`clang -fsyntax-only`): 1% of injected defects detected | behavioural comparison |
| `tools/validation/arm64-runtime-oracle` | 138 hand-written cases, return value only, decompiler's own signature, no unspecified upper bits; 36% of injected defects detected | prototype-from-source observables, full register state, memory, call trace, poison A/B |
| `test_arm64_semantic_diff_exec_native.cpp` | fixed vectors, compares through the decompiler's view | ABI-level trampoline independent of the inferred signature |
| reexec corpora | whole-program pass/fail, no per-function attribution | per-function verdicts + minimal counterexample |

## Architecture

```
iv/cgen.py         semantic-boundary corpus generator (14 categories, UB-free C)
iv/subject.py      build original function (clang -O0/-O1/-O2, aarch64, static)
decompile-bridge.mjs  JSON-lines bridge to wasm/hex_engine.wasm (product entry)
iv/recompile.py    compile decompiled C in three regimes:
                   O0 / O2sem (-fwrapv -fno-strict-aliasing -ffp-contract=off) / O2ub
runtime/           AArch64 static harness: iv_call trampoline loads the COMPLETE
                   architectural state (x0-x29, q0-q31, NZCV, FPSR), external
                   call stubs record (target, declared arg regs, memory digest)
iv/verify.py       differential execution + verdict lattice
iv/observe.py      observables from the ground-truth prototype (source)
iv/oracle_unicorn.py  second emulator for the original (oracle-conflict exclusion)
iv/contract.py     static ABI contract check (return class / params)
iv/smt/a64.py      Z3 semantics: integer, flags, memory, branches, scalar FP
iv/smt/neon.py     Z3 semantics: NEON integer/FP/shift/imm/copy/EXT, FMA
iv/smt/symex.py    symbolic executor (concrete-SP stack map, shared heap array,
                   uninterpreted external calls, path/time budgets)
iv/smt/validate.py lifter differential validation vs Unicorn per encoding class
iv/smt/equiv.py    path-merged observable equivalence query
iv/smt/replay.py   concrete replay of SAT models on QEMU (+Unicorn)
iv/reduce.py       counterexample minimisation, fixtures, regression replay
iv/mutate.py       mutation testing of the verifier; SMT triage of survivors
iv/selftest.py     self-test used by tests/independent-verify.test.mjs
```

### A. Differential execution

* **Observables** come from the source prototype: masked return register
  (x0 / v0 by declared width), every changed 64-byte memory block of all
  writable images and the arena, the external call trace (callee identity,
  argument registers declared by the *callee's* prototype, memory digest at
  the call), callee-saved registers and SP discipline, termination kind.
* **Inputs**: boundary pools per type, a constant dictionary harvested from
  the original (CMP/CCMP/TBZ/MOVZ/logical masks, switch labels) and the
  decompiler output, garbage in unspecified upper bits of narrow arguments,
  aliasing and misaligned pointers, FP specials (signed zero, sNaN/qNaN
  payloads, subnormals, saturation boundaries).
* **External calls** return per-vector values (salted by the vector seed), so
  paths gated on callee results are reachable; a plan-level override table
  lets SMT models be replayed with exactly the callee results they assume.
* **Environment dependence** is masked by running every vector twice with
  different poison in all non-argument registers (A/B). Observables that
  differ between A and B for the *original* are excluded per vector.
* **Two oracles**: every normal vector of the original is replayed on Unicorn;
  a QEMU/Unicorn disagreement excludes the vector (`oracleConflict`), it is
  never a verdict. Faulting/timeout vectors of the original are the
  `exceptional` domain: never pass, never fail.
* **UB / implementation-defined behaviour**: the three compilation regimes
  separate a semantic difference (`mismatch`, also under `-fwrapv
  -fno-strict-aliasing`) from one that only appears when the compiler
  exploits UB in the decompiled C (`ub-sensitive`). Apple-style narrow
  argument extension is rerun to classify `abi-profile-dependent`. A function
  whose original returns its input untouched (`ret` only) cannot reveal the
  return class and is `abi-ambiguous`.
* **Memory ordering**: single-threaded execution cannot observe it; acquire /
  release / exclusive / barrier / LSE witnesses of the original must survive
  recompilation (`ordering-weakened` otherwise).
* **Self-checks**: the run aborts (`verifier-self-check-failed`) if the
  recompiled run executed the original image (the most dangerous verifier
  defect: comparing the original with itself).

### B. SMT equivalence

Both sides are *machine code*: the original function and the recompiled
decompilation (O2sem). Comparing two programs with the same lifter cancels
nothing out because the lifter itself is validated:

* `smt/validate.py` executes random encodings of every class (54 classes,
  200 executed samples each) in Unicorn and in the lifter from random
  architectural states and compares all GP/vector registers, flags, SP, PC
  and every byte of a 16 KiB memory window. A proof that touched a class
  without a clean validation is downgraded to `unknown`. The validator is
  itself mutation-tested (a sign error in saturating add, a wrong FMA NaN
  priority and a wrong MOVI expansion are all caught).
* The query asks for an input on which any observable differs: masked
  return value (NaN payload aware for FP returns), final heap (compared at
  the union of store addresses when both heaps share a base array, else
  extensionally), call count, call targets, declared argument registers and
  memory at each call.
* **SAT is a candidate, not a verdict.** The model is re-solved under what
  the harness can reproduce (pointer arguments in the arena, stub scratch
  registers pinned, callees do not write memory), turned into an explicit
  plan vector (registers, all writable image bytes, callee results) and run
  on QEMU for both programs and on Unicorn for the original. It becomes
  `nonequivalent-confirmed` only if the two emulators agree, both programs'
  return values match the solver's prediction (lifter and hardware agree on
  this very input) and the observables differ. Otherwise
  `nonequivalent-unconfirmed` (never counted as a bug).

**Assumptions of every `equivalent` result** (recorded in each result):
AAPCS64 caller, default FPCR (RNE, no FZ/DN), heap pointers do not point into
the callee's own frame, external callees are deterministic functions of
(call index, arguments, memory), read-only images have their link-time
contents, no alignment faults, store-exclusive succeeds, single thread.
Loops are explored up to a visit bound; a path that hits a bound makes the
result `unknown`, so `equivalent` means *all* paths were explored completely.

**Tool choice.** Z3 was used directly (Python API) because the query needs
bit-precise AArch64 semantics of *both* sides, including FP bit patterns:

| tool | considered for | decision |
|---|---|---|
| Alive2 | LLVM IR refinement | the original is machine code, not IR; lifting it to IR (remill/mcsema) would put an unvalidated lifter in the trusted base and lose NZCV/NaN-payload detail. Usable later for decompiler *IR passes*. |
| angr | symbolic execution | VEX lifting of AArch64 FP/NEON is incomplete and not validated against hardware; Python overhead similar to ours without the per-class validation. |
| Sail ARM | authoritative ISA model | the right long-term oracle for the lifter; a Sail→SMT pipeline is too heavy to run per function. Our lifter is instead validated against Unicorn/QEMU per encoding class, and Sail can replace Unicorn as the validation reference without changing the checker. |
| Z3 | SMT backend | used; bit-vector + FP + array theories, models give concrete counterexamples. |

### C. Counterexample generation and minimisation

* The corpus generator targets semantic boundaries: integer overflow and
  sign/zero extension, shift/rotate amounts at the edges, pointer aliasing,
  rotating PHIs in loops, flag-based branches and CCMP chains, FP
  NaN/signed zero/rounding/saturation, NEON lanes, AAPCS64 calls (GP/FP
  mixing, narrow types, pointer returns), multi-effect expressions with
  evaluation-order-visible side effects, atomics, bitfields, mul-high and
  division-by-constant, switches.
* `iv reduce` minimises every counterexample twice: batched greedy input
  simplification (all candidates of a round in one QEMU process) and source
  delta reduction that keeps a candidate only if it still compiles, still
  decompiles, still fails with the same difference kind and the same
  declared-loss status (a silent defect must stay silent).
* Fixtures are self-contained (`regressions/*.json`): minimal source, the
  frozen defective output, minimal register state, expected/actual
  observables, WASM digest. `iv regress` replays them; frozen replay checks
  the verifier (needs no decompiler), `--live` reports open/fixed for the
  current WASM.

### D. Verifier reliability

* `iv mutate` injects decompiler-like defects into accepted decompilations
  (return drop, condition inversion, bit-width change, cast drop, store
  loss, argument misclassification, evaluation-order change, constant
  perturbation, signedness flip, call-argument swap) and measures the kill
  rate of three detectors: syntax-only (G-RECOMPILE), return-only (existing
  runtime oracle) and this verifier.
* `iv mutate --survivors` runs the SMT checker on every survivor:
  `equivalent` survivors are *equivalent mutants* and leave the
  denominator; `nonequivalent-confirmed` survivors are blind spots of the
  execution verifier that the hybrid closes.
* `iv corpus --wasm identity` feeds the original source as its own
  "decompilation": every non-pass verdict is a false positive.

## Reproducibility and caching

Every result carries the environment fingerprint (verifier source hash,
clang/lld/QEMU/Unicorn/Z3 versions, WASM sha256). The result cache key is
`sha256(subject digest, decompiler output + status/tier/loss, options,
fingerprint)`: machine code, decompiler output, options and every tool
version must be identical for a hit; the job identity is always taken from
the current job. Plans (`plan_*.bin`) fully determine an execution.
Lifter validation is cached per lifter hash (sources of a64/neon/symex/
validate + tool versions).

## Usage

```
cd tools/validation/independent-verify
python3 -m iv corpus   --per-category 16 --jobs 4 --out OUT/corpus [--cache DIR] [--wasm PATH|identity]
python3 -m iv smt      --run OUT/corpus --out OUT/smt --jobs 4 --timeout 20
python3 -m iv reduce   --run OUT/corpus --out OUT/reduce --jobs 4
python3 -m iv mutate   --run OUT/corpus --out OUT/mut --max-subjects 60 --jobs 4   # resumable
python3 -m iv mutate   --run OUT/corpus --out OUT/mut --survivors --jobs 4
python3 -m iv regress  --out OUT/regress [--live]
python3 -m iv selftest --out OUT/selftest
node --test tests/independent-verify.test.mjs      # nightly lane, SKIPs without toolchain
```

Requirements: `qemu-aarch64`, `clang`, `ld.lld`, an AArch64 sysroot
(`libc6-dev-arm64-cross`, override with `IV_SYSROOT`), Python 3.11+ with
`z3-solver` and `unicorn`, Node for the WASM bridge. Missing tools make the
self-test report `SKIP[needs:…]`, never pass.

## Limits (what is *not* verified)

* Stack-passed arguments, variadic functions, aggregates passed by value,
  C++ exceptions and setjmp/longjmp are out of scope (`out-of-scope`).
* Concurrency: memory ordering is checked structurally only.
* Execution evidence is test evidence; only `equivalent` is a proof, and only
  under the assumptions listed above and for the executed instruction
  classes (the validated set is part of every result).
* SMT coverage: indirect branches to symbolic targets (jump tables),
  NEON loads/stores of single lanes, FP16, CAS/LSE atomics and long loops
  beyond the visit bound end in `unknown`.
* The harness models callees as functions that do not write memory; a
  decompiler defect that only shows when a callee writes through a pointer
  argument is visible to SMT (`call{k}_heap` is free there) but its replay is
  then `nonequivalent-unconfirmed`.
