# Rewrite proof and guard provenance

Do not treat sampled equality as a proof. A rewrite must preserve the
machine operand widths, signedness, extension, wraparound, flag behavior
and definedness. Record the admitted input domain, exact formula, original
issue or PR, and an executable counterexample beside each non-obvious guard.
Never remove a guard solely to improve coverage. A replacement must prove
that the original counterexample cannot recur and that the expanded domain
is sound. A solver timeout or unknown is a failure, not a pass.

## Initial proof coverage

- #10026: unsigned IR direct 32-bit multiply/shift, 32-bit add-fixup,
  64-bit UMULH, signed 32-bit and 64-bit high product with sign correction. The full-domain endpoint criterion replaces sample-only
  checks; the solver checks the affine residual lemma and representative
  constant families. The harness compiles the actual implementation and
  cross-checks the generic criterion exhaustively at reduced widths.
- Textual JS/WASM sufficient error-bound arithmetic is also proved; the actual native guard is exercised on valid and invalid constants.
- Not yet covered: textual parser/matcher provenance, modulo provenance, and matcher widths/extension provenance.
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
