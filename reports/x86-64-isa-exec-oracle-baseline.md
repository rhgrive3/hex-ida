# x86-64 ISA execution oracle: before and after the decompiler fixes

Source of truth: `cpp/tests/test_x86_64_isa_exec_oracle_native.cpp`. Cases are listed in `tools/validation/x86-64-isa/cases.json`, where `inputs[k]` gives the `k` in `input#k`.

- Code under test: `cpp/src/**` at commit `64aa023` (unchanged by this baseline).
- Host: x86-64 Linux. Oracle = native CPU execution. Candidate C built with `cc -std=c11 -O0 -fwrapv` (gcc 13.3).
- Run: `HEX_X86_ORACLE_REPORT=1 <native test binary>`. The binary is built from the runner's flags (`clang++ -std=c++20 -O1`, same include paths, linked with the `cpp/src` library).
- Totals: 81 cases. PASS 41, failing 38, UNSUPPORTED accepted 2, SKIP_CPU 0.
- Failing by verdict: HYGIENE 5, MISMATCH 33.

Compare width is the emitted return type's width. `width 32` means only the low 32 bits are compared, so `rax[63:32]` is not checked for that case.

Failing cases:

`flags_add_cf_setb`, `flags_add_of_seto`, `flags_add_pf_setp`, `flags_add_cf_jc`, `flags_add_of_jo`, `flags_add_pf_jp`, `flags_cmp_of_seto`, `flags_cmp_pf_jp`, `flags_cmp_pf_setnp`, `flags_adc_carry_in_stc`, `flags_adc_carry_from_cmp`, `flags_sbb_borrow_from_cmp`, `flags_sbb_borrow_in_stc`, `flags_inc_preserves_cf`, `flags_dec_preserves_cf`, `flags_inc_keeps_add_carry`, `flags_rcl_by1`, `flags_rcr_by1`, `flags_rcl_by_cl`, `flags_rcr_by_cl`, `flags_shl_cl0_keeps_cf`, `flags_shr_cl0_keeps_cf`, `flags_cmovc_after_add`, `flags_cmovo_after_sub`, `flags_or_clears_of`, `partial_xchg_eax_esi_zero_upper`, `partial_xchg_esi_edi_zero_upper`, `partial_movzx_eax_dil`, `partial_movzx_rax_si`, `partial_cmovne_false_zero_upper`, `stack_push_rsp_pop_rax_is_old_rsp`, `stack_pop_rsp_discards_increment`, `nofake_popcnt_before_add`, `nofake_popcnt32_before_add`, `nofake_vpxor_then_add`, `nofake_pshufb_before_mov`, `nofake_pshufb_fed_by_movq`, `nofake_cpuid_before_add`

## Table

| case | group | result | width | mismatch detail |
| --- | --- | --- | --- | --- |
| `flags_add_cf_setb` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_add_of_seto` | flags | MISMATCH | 64 | input#3: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_add_sf_sets` | flags | PASS | 64 |  |
| `flags_add_zf_sete` | flags | PASS | 64 |  |
| `flags_add_pf_setp` | flags | MISMATCH | 64 | input#7: oracle=0x0000000000000000, candidate=0x0000000000000001 |
| `flags_add_cf_jc` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_add_of_jo` | flags | MISMATCH | 64 | input#3: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_add_sf_js` | flags | PASS | 64 |  |
| `flags_add_zf_jz` | flags | PASS | 64 |  |
| `flags_add_pf_jp` | flags | MISMATCH | 64 | input#7: oracle=0x0000000000000000, candidate=0x0000000000000001 |
| `flags_cmp_of_seto` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000000, candidate=0x0000000000000001 |
| `flags_cmp_pf_jp` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000000, candidate=0x0000000000000001 |
| `flags_cmp_pf_setnp` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_sub_lt_setl` | flags | PASS | 64 |  |
| `flags_sub_gt_setg` | flags | PASS | 64 |  |
| `flags_sub_below_setb` | flags | PASS | 64 |  |
| `flags_sub_above_seta` | flags | PASS | 64 |  |
| `flags_sub_lt_jl` | flags | PASS | 64 |  |
| `flags_sub_gt_jg` | flags | PASS | 64 |  |
| `flags_sub_below_jb` | flags | PASS | 64 |  |
| `flags_sub_above_ja` | flags | PASS | 64 |  |
| `flags_test_sign_js` | flags | PASS | 64 |  |
| `flags_test_zero_setz` | flags | PASS | 64 |  |
| `flags_adc_carry_in_stc` | flags | MISMATCH | 64 | input#0: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_adc_carry_in_clc` | flags | PASS | 64 |  |
| `flags_adc_carry_from_cmp` | flags | MISMATCH | 64 | input#7: oracle=0x0000000000000002, candidate=0x0000000000000001 |
| `flags_sbb_borrow_from_cmp` | flags | MISMATCH | 64 | input#7: oracle=0xfffffffffffffffe, candidate=0xffffffffffffffff |
| `flags_sbb_borrow_in_stc` | flags | MISMATCH | 64 | input#0: oracle=0xffffffffffffffff, candidate=0x0000000000000000 |
| `flags_inc_preserves_cf` | flags | MISMATCH | 64 | input#0: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_dec_preserves_cf` | flags | MISMATCH | 64 | input#0: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_inc_keeps_add_carry` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_rcl_by1` | flags | MISMATCH | 64 | input#0: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_rcr_by1` | flags | MISMATCH | 64 | input#0: oracle=0x8000000000000000, candidate=0x0000000000000000 |
| `flags_rcl_by_cl` | flags | MISMATCH | 64 | input#6: oracle=0xc00000003fffffff, candidate=0x800000007fffffff |
| `flags_rcr_by_cl` | flags | MISMATCH | 64 | input#3: oracle=0xc000000000000000, candidate=0x4000000000000000 |
| `flags_shl_cl0_keeps_cf` | flags | MISMATCH | 64 | input#3: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_shr_cl0_keeps_cf` | flags | MISMATCH | 64 | input#7: oracle=0x0000000000000001, candidate=0x0000000000000000 |
| `flags_cmovc_after_add` | flags | MISMATCH | 64 | input#3: oracle=0x0000000000000040, candidate=0x0000000000000000 |
| `flags_cmovo_after_sub` | flags | MISMATCH | 64 | input#1: oracle=0xfffffffffffffffe, candidate=0x0000000000000000 |
| `flags_and_clears_cf` | flags | PASS | 64 |  |
| `flags_or_clears_of` | flags | MISMATCH | 64 | input#1: oracle=0x0000000000000000, candidate=0x0000000000000001 |
| `flags_xor_clears_cf` | flags | PASS | 64 |  |
| `flags_and_jl_is_sign` | flags | PASS | 64 |  |
| `partial_mov_al_keeps_upper` | partial | PASS | 64 |  |
| `partial_mov_ah_keeps_upper` | partial | PASS | 64 |  |
| `partial_mov_ax_keeps_upper` | partial | PASS | 64 |  |
| `partial_mov_al_sil_keeps_upper` | partial | PASS | 8 |  |
| `partial_add_al_sil_keeps_upper` | partial | PASS | 64 |  |
| `partial_mov_eax_esi_zero_upper` | partial | PASS | 32 |  |
| `partial_xchg_eax_esi_zero_upper` | partial | MISMATCH | 64 | input#3: oracle=0x0000000000000000, candidate=0x8000000000000000 |
| `partial_xchg_esi_edi_zero_upper` | partial | MISMATCH | 64 | input#1: oracle=0x00000000ffffffff, candidate=0x0000000000000001 |
| `partial_movzx_eax_dil` | partial | MISMATCH | 32 | input#1: oracle=0x00000000000000ff, candidate=0x00000000ffffffff |
| `partial_movzx_rax_si` | partial | MISMATCH | 64 | input#3: oracle=0x0000000000000000, candidate=0x8000000000000000 |
| `partial_movsx_rax_dil` | partial | PASS | 64 |  |
| `partial_movsxd_rax_edi` | partial | PASS | 64 |  |
| `partial_cmovne_false_zero_upper` | partial | MISMATCH | 64 | input#0: oracle=0x00000000ffffffff, candidate=0xffffffffffffffff |
| `partial_cmove_true_zero_upper` | partial | PASS | 64 |  |
| `partial_cmovne_false_64_keeps` | partial | PASS | 64 |  |
| `partial_mov_eax_esi_upper_observed` | partial | PASS | 64 |  |
| `partial_movzx_eax_dil_upper_observed` | partial | PASS | 64 |  |
| `partial_mov_al_sil_upper_observed` | partial | PASS | 64 |  |
| `stack_push_rsp_pop_rax_is_old_rsp` | stack | MISMATCH | 64 | input#0: oracle=0x0000000000000000, candidate=0xfffffffffffffff8 |
| `stack_push_rsp_pop_rsp_net_zero` | stack | PASS | 64 |  |
| `stack_push_pop_roundtrip` | stack | PASS | 64 |  |
| `stack_push_load_top` | stack | PASS | 64 |  |
| `stack_push2_load_second` | stack | PASS | 64 |  |
| `stack_pop_rsp_discards_increment` | stack | MISMATCH | 64 | input#0: oracle=0x0000000000000000, candidate=0x0000000000000008 |
| `control_mov_rax_rdi` | control | PASS | 64 |  |
| `control_add_plain` | control | PASS | 64 |  |
| `control_sub_rdx_rcx` | control | PASS | 64 |  |
| `control_xor_zero` | control | PASS | 32 |  |
| `control_imul_plain` | control | PASS | 64 |  |
| `control_shl_cl_plain` | control | PASS | 64 |  |
| `nofake_popcnt_rax_rdi_ret` | nofake | UNSUPPORTED | - | status=4 |
| `nofake_popcnt_before_add` | nofake | HYGIENE | - | literal 0xc08348c7 is made of instruction bytes |
| `nofake_popcnt32_before_add` | nofake | HYGIENE | - | literal 0xc08348c7 is made of instruction bytes |
| `nofake_vpxor_then_add` | nofake | HYGIENE | - | memory access not present in the instruction bytes |
| `nofake_pshufb_before_mov` | nofake | HYGIENE | - | memory access not present in the instruction bytes |
| `nofake_pshufb_fed_by_movq` | nofake | HYGIENE | - | memory access not present in the instruction bytes |
| `nofake_crc32_r64_ret` | nofake | UNSUPPORTED | - | status=4 |
| `nofake_cpuid_before_add` | nofake | MISMATCH | 64 | input#0: oracle=0x0000000000000025, candidate=0x0000000000000001 |

[x86_64_isa] report: 81 cases, 41 pass, 38 failing, 2 unsupported (accepted), 0 skipped (cpu)


## After the fixes on this branch

Same oracle, extended to 101 cases (20 added: MUL/IMUL CF/OF, NEG, 1-bit shift/rotate OF,
8-bit rotate/RCR by CL, CMC, SBB OF, a DEC/JNZ loop, register XCHG 87 /r, reads of undefined or
caller flags, and an undecodable tail after RET or reached by a branch).

- Before (main `64aa023`, all 101 cases): {'MISMATCH': 49, 'PASS': 43, 'UNSUPPORTED': 4, 'HYGIENE': 5}
- After (this branch): {'PASS': 90, 'UNSUPPORTED': 11}
- UNSUPPORTED is accepted only for cases flagged `may_be_unsupported` (instructions without a
  semantic model, undefined/unknown flag reads). Every HEX_OK result matched the CPU on all inputs.
- The WASM product path (`tools/validation/x86-64-isa/wasm-exec-oracle.test.mjs` with a
  temporary `node scripts/build-wasm.mjs` build of this branch) gives the same verdicts.

| case | group | before | after |
| --- | --- | --- | --- |
| `flags_add_cf_setb` | flags | MISMATCH | PASS |
| `flags_add_of_seto` | flags | MISMATCH | PASS |
| `flags_add_sf_sets` | flags | PASS | PASS |
| `flags_add_zf_sete` | flags | PASS | PASS |
| `flags_add_pf_setp` | flags | MISMATCH | PASS |
| `flags_add_cf_jc` | flags | MISMATCH | PASS |
| `flags_add_of_jo` | flags | MISMATCH | PASS |
| `flags_add_sf_js` | flags | PASS | PASS |
| `flags_add_zf_jz` | flags | PASS | PASS |
| `flags_add_pf_jp` | flags | MISMATCH | PASS |
| `flags_cmp_of_seto` | flags | MISMATCH | PASS |
| `flags_cmp_pf_jp` | flags | MISMATCH | PASS |
| `flags_cmp_pf_setnp` | flags | MISMATCH | PASS |
| `flags_sub_lt_setl` | flags | PASS | PASS |
| `flags_sub_gt_setg` | flags | PASS | PASS |
| `flags_sub_below_setb` | flags | PASS | PASS |
| `flags_sub_above_seta` | flags | PASS | PASS |
| `flags_sub_lt_jl` | flags | PASS | PASS |
| `flags_sub_gt_jg` | flags | PASS | PASS |
| `flags_sub_below_jb` | flags | PASS | PASS |
| `flags_sub_above_ja` | flags | PASS | PASS |
| `flags_test_sign_js` | flags | PASS | PASS |
| `flags_test_zero_setz` | flags | PASS | PASS |
| `flags_adc_carry_in_stc` | flags | MISMATCH | PASS |
| `flags_adc_carry_in_clc` | flags | PASS | PASS |
| `flags_adc_carry_from_cmp` | flags | MISMATCH | PASS |
| `flags_sbb_borrow_from_cmp` | flags | MISMATCH | PASS |
| `flags_sbb_borrow_in_stc` | flags | MISMATCH | PASS |
| `flags_inc_preserves_cf` | flags | MISMATCH | PASS |
| `flags_dec_preserves_cf` | flags | MISMATCH | PASS |
| `flags_inc_keeps_add_carry` | flags | MISMATCH | PASS |
| `flags_rcl_by1` | flags | MISMATCH | PASS |
| `flags_rcr_by1` | flags | MISMATCH | PASS |
| `flags_rcl_by_cl` | flags | MISMATCH | PASS |
| `flags_rcr_by_cl` | flags | MISMATCH | PASS |
| `flags_shl_cl0_keeps_cf` | flags | MISMATCH | PASS |
| `flags_shr_cl0_keeps_cf` | flags | MISMATCH | PASS |
| `flags_cmovc_after_add` | flags | MISMATCH | PASS |
| `flags_cmovo_after_sub` | flags | MISMATCH | PASS |
| `flags_and_clears_cf` | flags | PASS | PASS |
| `flags_or_clears_of` | flags | MISMATCH | PASS |
| `flags_xor_clears_cf` | flags | PASS | PASS |
| `flags_and_jl_is_sign` | flags | PASS | PASS |
| `partial_mov_al_keeps_upper` | partial | PASS | PASS |
| `partial_mov_ah_keeps_upper` | partial | PASS | PASS |
| `partial_mov_ax_keeps_upper` | partial | PASS | PASS |
| `partial_mov_al_sil_keeps_upper` | partial | PASS | PASS |
| `partial_add_al_sil_keeps_upper` | partial | PASS | PASS |
| `partial_mov_eax_esi_zero_upper` | partial | PASS | PASS |
| `partial_xchg_eax_esi_zero_upper` | partial | MISMATCH | PASS |
| `partial_xchg_esi_edi_zero_upper` | partial | MISMATCH | PASS |
| `partial_movzx_eax_dil` | partial | MISMATCH | PASS |
| `partial_movzx_rax_si` | partial | MISMATCH | PASS |
| `partial_movsx_rax_dil` | partial | PASS | PASS |
| `partial_movsxd_rax_edi` | partial | PASS | PASS |
| `partial_cmovne_false_zero_upper` | partial | MISMATCH | PASS |
| `partial_cmove_true_zero_upper` | partial | PASS | PASS |
| `partial_cmovne_false_64_keeps` | partial | PASS | PASS |
| `partial_mov_eax_esi_upper_observed` | partial | PASS | PASS |
| `partial_movzx_eax_dil_upper_observed` | partial | PASS | PASS |
| `partial_mov_al_sil_upper_observed` | partial | PASS | PASS |
| `stack_push_rsp_pop_rax_is_old_rsp` | stack | MISMATCH | PASS |
| `stack_push_rsp_pop_rsp_net_zero` | stack | PASS | PASS |
| `stack_push_pop_roundtrip` | stack | PASS | PASS |
| `stack_push_load_top` | stack | PASS | PASS |
| `stack_push2_load_second` | stack | PASS | PASS |
| `stack_pop_rsp_discards_increment` | stack | MISMATCH | PASS |
| `control_mov_rax_rdi` | control | PASS | PASS |
| `control_add_plain` | control | PASS | PASS |
| `control_sub_rdx_rcx` | control | PASS | PASS |
| `control_xor_zero` | control | PASS | PASS |
| `control_imul_plain` | control | PASS | PASS |
| `control_shl_cl_plain` | control | PASS | PASS |
| `nofake_popcnt_rax_rdi_ret` | nofake | UNSUPPORTED | UNSUPPORTED |
| `nofake_popcnt_before_add` | nofake | HYGIENE | UNSUPPORTED |
| `nofake_popcnt32_before_add` | nofake | HYGIENE | UNSUPPORTED |
| `nofake_vpxor_then_add` | nofake | HYGIENE | UNSUPPORTED |
| `nofake_pshufb_before_mov` | nofake | HYGIENE | UNSUPPORTED |
| `nofake_pshufb_fed_by_movq` | nofake | HYGIENE | UNSUPPORTED |
| `nofake_crc32_r64_ret` | nofake | UNSUPPORTED | UNSUPPORTED |
| `nofake_cpuid_before_add` | nofake | MISMATCH | UNSUPPORTED |
| `flags_imul64_seto` | flags | MISMATCH | PASS |
| `flags_imul3_32_jo` | flags | MISMATCH | PASS |
| `flags_mul64_setc` | flags | MISMATCH | PASS |
| `flags_imul1_64_setc` | flags | MISMATCH | PASS |
| `flags_neg_setc` | flags | MISMATCH | PASS |
| `flags_neg_seto` | flags | MISMATCH | PASS |
| `flags_shl1_seto` | flags | MISMATCH | PASS |
| `flags_shr1_seto` | flags | MISMATCH | PASS |
| `flags_sar3_setc` | flags | MISMATCH | PASS |
| `flags_ror1_seto` | flags | MISMATCH | PASS |
| `flags_rol8_by_cl` | flags | PASS | PASS |
| `flags_rcr8_by_cl` | flags | MISMATCH | PASS |
| `flags_cmc_adc` | flags | MISMATCH | PASS |
| `flags_sbb_of` | flags | MISMATCH | PASS |
| `flags_dec_jnz_loop` | control | PASS | PASS |
| `flags_undef_zf_after_imul` | nofake | MISMATCH | UNSUPPORTED |
| `flags_entry_cf_read` | nofake | MISMATCH | UNSUPPORTED |
| `partial_xchg_r64_87` | partial | MISMATCH | PASS |
| `control_undecodable_tail_after_ret` | control | UNSUPPORTED | PASS |
| `nofake_branch_into_undecodable_tail` | nofake | UNSUPPORTED | UNSUPPORTED |
