# Rewrite proof and guard provenance

Do not treat sampled equality as a proof. A rewrite must preserve the
machine operand widths, signedness, extension, wraparound, flag behavior
and definedness. Record the admitted input domain, exact formula, original
issue or PR, and an executable counterexample beside each non-obvious guard.
Never remove a guard solely to improve coverage. A replacement must prove
that the original counterexample cannot recur and that the expanded domain
is sound. A solver timeout or unknown is a failure, not a pass.

## Initial proof coverage

- #10101, `REG-ADDS-W-GE`. With a single local flags use and GP
  parameter or phi operands, the display backend projects 32-bit ADDS
  GE/LT as the sign of the sum of two sign-extended words. The sum fits
  in a signed 64-bit value. At INT32_MAX + 1, N and V are both one,
  so a signed test of the wrapped word would choose the wrong arm.
  `cast-expr-simplify-proof.py` checks both actual printer expressions,
  proves their bounds and compares them to architectural N and V for
  all input words. The selected W value still wraps before ASR.

- #10026: unsigned IR direct 32-bit multiply/shift, 32-bit add-fixup,
  64-bit UMULH, signed 32-bit and 64-bit high product with sign correction. The full-domain endpoint criterion replaces sample-only
  checks; the solver checks the affine residual lemma and representative
  constant families. The harness compiles the actual implementation and
  cross-checks the generic criterion exhaustively at reduced widths.
- Textual JS/WASM sufficient error-bound arithmetic is also proved; the actual native guard is exercised on valid and invalid constants.
- #10101, `HEX-SDIV32-PRODUCT-SIGN`: signed widened multiply with
  product-sign correction and the same-word shifted-add remainder factor.
  Each of these two new native admission paths must check a certificate
  predicate over the observed widths, operations and resolved SSA identities.
  The proof runner instantiates those same production predicates with
  symbolic operands and checks their implication of the arithmetic lemma
  preconditions with Z3. It also replays representative native IR graphs,
  independently checks returned rewrite certificates against the graph, and
  proves the admitted numeric witness tuples over the whole operand domain.
  Removing either SSA identity condition makes its symbolic implication fail
  and admits an invalid native witness. This is not a proof of the entire
  IR extractor, textual parser, or other matcher shapes.
- `HEX-CCMP-DISPLAY-CSET`: only Display mode, one 0/1 select reader of width 32 and
  two same-block integer SUB flag producers over pure GP operands. The stage
  uses the same matcher when removing the numeric temporary and when lowering
  the comparison. The cast/expression proof probes actual native output for
  all 12,800 direct input witnesses (both 32/64-bit compare widths, 10×10
  relational conditions, all 16 immediate flag words, both 0/1 polarities).
  It checks emitted operand identities/casts, compares the false-arm choice
  to architectural NZCV, and uses Z3 to prove all 20 distinct typed
  comparisons and both boolean compositions. Arithmetic, numeric flag uses,
  nonrelational conditions, FP, chained CCMP and strict recompilation do not
  use this display projection.
- Not yet covered generally: textual parser/matcher provenance, other modulo
  shapes, and other matcher widths/extension provenance.
  Do not claim universal decompiler equivalence from this proof.

- #10060: nested GP integer cast collapse across all 1,000 `(src, mid, out)`
  triples in `{8, 16, 32, 64, 128} x {u, s}` (Rules 4a: 300 configs, 4b: 50
  configs, 300 unsound triples rejected), unsigned modular negative-offset
  normalization (`x + (-k mod 2^w) == x - k`, proved for w in {32, 64},
  1 <= k <= 0x100000), and shift-based sign-extension folding
  (`ASR(SHL(x, w - sb), w - sb) == SEXT(x, sb)`). The proof harness compiles
  and executes the actual production matchers (`print_c_function`,
  `simplify_ir_expressions`, `run_ir_c_backend`) and cross-checks every cast
  triple (accepted and rejected) and each emitted rewrite directly against Z3.

Run: `python3 tools/validation/magic-division-proof.py` and `python3 tools/validation/cast-expr-simplify-proof.py` (Z3 CLI and C++20 compiler).
The PR workflow runs these whenever their proof inputs change.

### ARM64 legacy display in #10101

For `REG-ARM64-ADDS-FLAGS`, an adjacent zero or sign test can read the
materialized result. Other uses need the two values saved at ADDS, before
a register overwrite. For example, adding 8 to -16 produces -8, so MI must
branch. Testing the updated counter plus 8 would incorrectly yield zero.
The projection probe checks 28 actual branch predicates and the solver
checks carry, overflow and signed comparisons for 32 and 64 bits.

For `REG-ARM64-VECTOR-BYTES`, the same probe enumerates the EOR3 and
128-bit EXT encodings and checks the production statement for each.
It checks FMOV and byte insertion with intervening writes, calls, joins
and invalid encodings. The solver proves the corresponding bit operations.
The legacy regression tests check that a shared call or load executes once.
Run both the probe and solver with `python3 tools/validation/cast-expr-simplify-proof.py`.

For `REG-ARM64-EOR3`, `tests/machine-effects/arm64-simd-core.test.mjs`
checks the production read, XOR and write graph against odd parity at each
bit for all 15 register alias partitions. All reads precede the full 128-bit
write. The 16B shape and the four register fields must agree with any
supplied encoding. The SIMD denominator assembles and decodes three real
forms while retaining the original 891-case digest. The main-engine test
in `tests/expr-magic-division-evicted.test.mjs` follows both halves from
input through vector storage and extraction. The solver above also checks
64-bit EXT and byte-zero insertion with an arbitrary prior destination.

### REG-SELECT-SHIFT

AArch64 variable shifts require a left operand of the instruction width,
unsigned for LSL/LSR and signed for ASR. The C conditional operator can
produce a different type from the recovered register. In both output modes,
the shift conversion must survive unless the printer proves an exact match.

The cast/expression probe checks 720 emitted expressions across both modes,
two word widths, three shifts, ten integer comparisons, three arm pairs
and two count masks. It includes mismatched masks and non-Boolean arms.
Z3 checks both Boolean polarities, the count bound and mask identity for
each shift, and the low word of unsigned addition, subtraction and AND.
The display simplifications use the same word arithmetic for flag tests.
These checks cover the stated rules, not arbitrary C expressions.

The registered native test `test_arm64_select_roundtrip_native.cpp` compiles
C and C++ to AArch64 with Clang 18, extracts the code with llvm-objcopy or
aarch64-linux-gnu-objcopy, and runs the emitted C with UBSan against
native builds of the original source. The structurer trace oracle runs
both layouts and checks single-entry guard chains and shared entries.

### Display predicates and control flow

- `REG-DISPLAY-ZERO` removes an unsigned 32- or 64-bit cast only in
  equality or inequality with integer zero, for an integer variable whose
  declaration is no wider than the cast. Modulo conversion is zero only for
  zero in that domain. For a wider variable, 0x100000000 becomes zero in
  32 bits. The cast/expression probe checks 192 actual printer outputs
  (including stale expression annotations, nonzero RHS and ordered
  comparisons) and proves all 28 admitted cases with Z3.
- `REG-DISPLAY-RETURN` relies on C comparisons and logical AND/OR producing
  int 0 or 1. Only the outer conversion to the integer return type is
  redundant. The CCMP proof checks the emitted predicates and the shift
  probe checks the required inner casts. The ARM64 roundtrip also tests
  adjacent return loads and a negative control with an intervening store.
- `REG-DISPLAY-GUARD` and `REG-DISPLAY-LATCH` use the independent CFG trace
  oracle in `test_ir_structure_equivalence_native.cpp`. It records branch
  evaluation order and side effects, including a shared entry into a
  guarded block and a continue that bypasses the final exit test.
- `REG-FORWARD-JOIN` is restricted to the display fallback. For
  `if (c) { A; goto L; } B; L:`, true executes A and reaches L if A
  completes. False executes B and reaches L if B completes. The same
  traces result from `if (c) { A; } else { B; }`. For empty A the guard
  becomes `if (!c) { B; }`, using the existing unordered-safe negation.
  The matcher requires a direct final jump, no existing else, no interior
  labels and a common lexical scope. It preserves exits in both arms,
  evaluates c once and keeps L for other incoming jumps. The independent
  CFG and AST interpreters in `test_display_forward_joins` exercise nested
  tests, loop entry and bypass, an external entry and a shared destination.

### REG-NARROW-NOT

The value of a GP `OP_NOT` has the unsigned W or X type of the instruction.
Type inference can annotate it with a narrower type taken from an extension
reader. Using that annotation made the printer drop the extension:
`mvn w8,w1; cmp w0,w8,uxtb` became `a1 >= ~a2`. The cast/expression probe
feeds nine annotations (none and signed/unsigned 8 to 64 bits) to the
production backend and printer in both modes, for each NOT width and each
valid 8/16/32-bit extension. Z3 evaluates each of the 360 emitted cast chains
with C integer promotions and proves it equal to the A64 extension for all
64-bit inputs. The text without the narrowing cast is a refuted control.
The native test `check_narrow_not_extension` executes the full decompilation
of 600 CMP/CMN/ADD/SUB extended-register functions with UBSan.

### REG-CALLEE-READS

Recompile C rejects a call when an argument register X0-X7, X8, V0-V7 or a
stack argument has an unknown value. `analyze_arm64_callee_reads` drops that
gap only when the machine code of the direct callee never reads the location.
It is a monotone fixpoint over the callee and everything it calls:

- `reads` grows from empty and `written` (defined on every path) shrinks from
  full. A read counts unless the register is written on all paths before it.
  Partial writes such as MOVK or a lane insert count as reads.
- SP and copies of SP are tracked as offsets from the entry SP. An access that
  ends above it, or whose offset is unknown, may read stack arguments. That
  includes accesses made by an analyzed callee, through SP or a copy in X9-X29.
  Unknown code reached while we have a frame reads only that frame (AAPCS64).
- Indirect calls, import stubs, unmapped or undecodable code and any exhausted
  limit count as reading every argument. A limit discards all results.
- A callee that reads X9-X29 or V8-V31 from its caller, moves SP, or does not
  restore X19-X29 or D8-D15 is an outlined fragment. Nothing is concluded.

Two facts are assumed, not proven. Code reached through an unknown call obeys
AAPCS64. A pointer to a local object is not used to reach another object.

Regression: `test_arm64_callee_reads_native`. Without mapped code the output is
unchanged. `native-decompile-runner --code-map` measures the effect separately;
the context-free G-RECOMPILE number does not include it.

### Addresses of global data in the interactive view

ID: REG-GLOBAL-DISPLAY-ADDRESS (`ir_global_display.cpp`, `HEX_EMIT_FLAG_FOLD_GLOBALS`).
The pass prints `(uint64_t)unk_PAGE + k` as `(uint64_t)unk_<PAGE + k>`. It accepts
only a 64-bit integer or byte pointer base, addition, `0 <= k < 2^31` and a sum
without a carry. `cast-expr-simplify-proof.py` runs the production matcher over
base types, widths, operand orders and limits, and Z3 checks each folded address
and the whole admitted domain. Regression: `test_ir_global_display_native`.

Only `globalDataDisplay` sets the flag. That option also replaces the embedded
bytes with extern declarations, so its text is for reading: it does not link, and
translation units, recompilation and MCP never request or reuse it.
