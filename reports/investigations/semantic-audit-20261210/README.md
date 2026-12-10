# HEX-IDA Independent Semantic Correctness Audit (`277b46314`)

- **Audited Commit**: `277b4631499e5b87c3d8e2a9e0a25563ef5b97c3` (`origin/main`)
- **Date**: 2026-12-10
- **Scope**: Independent false-success semantic audit (Areas A–G), 5,000-function G-RECOMPILE failure classification, existing test suite mutation testing, Z3 SMT proofs, and verified candidate patches.

## Reports
- [AUDIT_REPORT.md](./AUDIT_REPORT.md) — Master report covering **26 confirmed bugs** (`HEX-AUD-001`–`HEX-AUD-026`, including 21 silent false successes, 2 UB-sensitive false successes, and 3 stability/perf/Native-WASM issues), 3 unconfirmed latent risks, PR deduplication (`#10016`, `#10024`, `#9993`), verified patch results, and safe adoption guide.
- [FIX_VERIFICATION_REPORT.md](./FIX_VERIFICATION_REPORT.md) — Per-batch independent verification report for remote fix branch `origin/fix/semantic-audit-verified` (`78cba3b9634d818cd06c8853b44620bfc814fef7`): 5 clean commits with **0 individual regressions** across all 5,000 corpus functions (`3,163/3,163` = 100.00% Clang-18 PASS), 12/12 native test suites, Unicorn 2.1.4 (32/32 cases × 4 configs = 128 runs), Z3 exhaustive proofs, and ASan+UBSan (5/5 suites).
- [GRECOMPILE_FAILURE_CLASSIFICATION.md](./GRECOMPILE_FAILURE_CLASSIFICATION.md) — 100% file:line attribution of all 1,839 G-RECOMPILE failures across the 5,000-function corpus (`3,161/5,000` Clang-18 PASS baseline).
- [TEST_DETECTION_MUTATION_AUDIT.md](./TEST_DETECTION_MUTATION_AUDIT.md) — Static blind-spot audit of 10 test suites and empirical 12-mutant × 8-suite (96-run) isolated mutation testing matrix.

## Verified Candidate Patches (`./patches/`)
- [hex-ida-audit-all-verified-fixes.patch](./patches/hex-ida-audit-all-verified-fixes.patch) — Combined patch fixing 17 confirmed bugs (`HEX-AUD-001`–`017`), historical `S2`, and the 2 remaining `#10014` Clang errors (`idx=4627`, `idx=4889`).
  - Verified: **34/34** reproducers fixed (Unicorn `-O0`/`-O2`, `flags=0`/`512`), **2/2** Z3 SMT proofs (`UNSAT`), **10/10** existing native C++ test suites PASS, **5,000-function G-RECOMPILE Clang-18 PASS `3,161 → 3,163` (0 Clang fails)**.
- Per-file modular patches: `fix_c_printer.patch`, `fix_ir_expr_simplify.patch`, `fix_ir_ssa.patch`, `fix_ir_c_backend.patch`, `fix_ir_ssa_types.patch`.

## Reproducers (`./reproducers/`)
- `audit_diag_runner.cpp`, `unicorn_diff_verify.py`, `verify_areas_a_b_f_29variants.py`, `run_diff_campaign.py`, `run_adversarial_wave2.py`.
