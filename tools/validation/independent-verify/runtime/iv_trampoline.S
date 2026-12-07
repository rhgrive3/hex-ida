// Independent-verifier ABI trampoline (AArch64, AAPCS64).
//
// iv_call(const IvRegs *in, IvRegs *out, uint64_t fn)
//   Loads the complete architectural register state that a caller can
//   influence (x0-x29, q0-q31, NZCV, FPSR) from `in`, branches to
//   `fn`, and stores the complete state observed after return into `out`.
//   The same entry is used for the original machine code and for the
//   recompiled decompiler output, so both see bit-identical initial state and
//   neither depends on the decompiler's inferred signature.
//
// iv_recover
//   Resume point installed by the fault/timeout handler: it restores the
//   harness callee-saved state and returns 1 from iv_call.
//
// IvRegs layout (bytes): x[31] @0, sp @248, nzcv @256, fpsr @264, v[32][16] @272.

        .text
        .p2align 4
        .globl iv_call
        .type iv_call, %function
iv_call:
        sub     sp, sp, #176
        stp     x19, x20, [sp, #0]
        stp     x21, x22, [sp, #16]
        stp     x23, x24, [sp, #32]
        stp     x25, x26, [sp, #48]
        stp     x27, x28, [sp, #64]
        stp     x29, x30, [sp, #80]
        stp     d8, d9, [sp, #96]
        stp     d10, d11, [sp, #112]
        stp     d12, d13, [sp, #128]
        stp     d14, d15, [sp, #144]
        str     x18, [sp, #160]
        adrp    x9, iv_g_out
        str     x1, [x9, :lo12:iv_g_out]
        adrp    x9, iv_g_fn
        str     x2, [x9, :lo12:iv_g_fn]
        mov     x9, sp
        adrp    x10, iv_g_sp
        str     x9, [x10, :lo12:iv_g_sp]
        str     x0, [sp, #168]
        bl      iv_arm_timer
        ldr     x0, [sp, #168]
        add     x9, x0, #272
        ldp     q0, q1, [x9, #0]
        ldp     q2, q3, [x9, #32]
        ldp     q4, q5, [x9, #64]
        ldp     q6, q7, [x9, #96]
        ldp     q8, q9, [x9, #128]
        ldp     q10, q11, [x9, #160]
        ldp     q12, q13, [x9, #192]
        ldp     q14, q15, [x9, #224]
        ldp     q16, q17, [x9, #256]
        ldp     q18, q19, [x9, #288]
        ldp     q20, q21, [x9, #320]
        ldp     q22, q23, [x9, #352]
        ldp     q24, q25, [x9, #384]
        ldp     q26, q27, [x9, #416]
        ldp     q28, q29, [x9, #448]
        ldp     q30, q31, [x9, #480]
        msr     fpcr, xzr
        ldr     x10, [x0, #264]
        msr     fpsr, x10
        ldr     x10, [x0, #256]
        msr     nzcv, x10
        adrp    x30, iv_g_fn
        ldr     x30, [x30, :lo12:iv_g_fn]
        ldp     x2, x3, [x0, #16]
        ldp     x4, x5, [x0, #32]
        ldp     x6, x7, [x0, #48]
        ldp     x8, x9, [x0, #64]
        ldp     x10, x11, [x0, #80]
        ldp     x12, x13, [x0, #96]
        ldp     x14, x15, [x0, #112]
        ldp     x16, x17, [x0, #128]
        ldr     x18, [x0, #144]
        ldp     x19, x20, [x0, #152]
        ldp     x21, x22, [x0, #168]
        ldp     x23, x24, [x0, #184]
        ldp     x25, x26, [x0, #200]
        ldp     x27, x28, [x0, #216]
        ldr     x29, [x0, #232]
        ldp     x0, x1, [x0, #0]
        blr     x30
        // Do not write through the DUT's possibly corrupted SP. LR is
        // scratch after the return; use it to recover the output pointer.
        adrp    x30, iv_g_out
        ldr     x30, [x30, :lo12:iv_g_out]
        stp     x16, x17, [x30, #128]
        mov     x16, x30
        stp     x0, x1, [x16, #0]
        stp     x2, x3, [x16, #16]
        stp     x4, x5, [x16, #32]
        stp     x6, x7, [x16, #48]
        stp     x8, x9, [x16, #64]
        stp     x10, x11, [x16, #80]
        stp     x12, x13, [x16, #96]
        stp     x14, x15, [x16, #112]
        str     x18, [x16, #144]
        stp     x19, x20, [x16, #152]
        stp     x21, x22, [x16, #168]
        stp     x23, x24, [x16, #184]
        stp     x25, x26, [x16, #200]
        stp     x27, x28, [x16, #216]
        str     x29, [x16, #232]
        mov     x0, sp
        adrp    x1, iv_g_sp
        ldr     x1, [x1, :lo12:iv_g_sp]
        sub     x0, x0, x1
        str     x0, [x16, #248]
        mov     sp, x1
        mrs     x0, nzcv
        str     x0, [x16, #256]
        mrs     x0, fpsr
        str     x0, [x16, #264]
        add     x0, x16, #272
        stp     q0, q1, [x0, #0]
        stp     q2, q3, [x0, #32]
        stp     q4, q5, [x0, #64]
        stp     q6, q7, [x0, #96]
        stp     q8, q9, [x0, #128]
        stp     q10, q11, [x0, #160]
        stp     q12, q13, [x0, #192]
        stp     q14, q15, [x0, #224]
        stp     q16, q17, [x0, #256]
        stp     q18, q19, [x0, #288]
        stp     q20, q21, [x0, #320]
        stp     q22, q23, [x0, #352]
        stp     q24, q25, [x0, #384]
        stp     q26, q27, [x0, #416]
        stp     q28, q29, [x0, #448]
        stp     q30, q31, [x0, #480]
        mov     x0, #0
        b       iv_call_epilogue

        .globl iv_recover
        .type iv_recover, %function
iv_recover:
        adrp    x9, iv_g_sp
        ldr     x9, [x9, :lo12:iv_g_sp]
        mov     sp, x9
        mov     x0, #1
iv_call_epilogue:
        msr     fpcr, xzr
        msr     fpsr, xzr
        str     x0, [sp, #168]
        bl      iv_finish_timer
        ldr     x0, [sp, #168]
        ldr     x18, [sp, #160]
        ldp     x19, x20, [sp, #0]
        ldp     x21, x22, [sp, #16]
        ldp     x23, x24, [sp, #32]
        ldp     x25, x26, [sp, #48]
        ldp     x27, x28, [sp, #64]
        ldp     x29, x30, [sp, #80]
        ldp     d8, d9, [sp, #96]
        ldp     d10, d11, [sp, #112]
        ldp     d12, d13, [sp, #128]
        ldp     d14, d15, [sp, #144]
        add     sp, sp, #176
        ret
        .size iv_call, .-iv_call

// External-call stub target. Every stub loads its index into x16 and
// branches here. The full argument state (x0-x7, q0-q7) is handed to
// iv_ext_record, which logs it and overwrites the frame with deterministic
// return/clobber values that depend only on (stub id, call sequence number).
        .p2align 4
        .globl iv_ext_common
        .type iv_ext_common, %function
iv_ext_common:
        sub     sp, sp, #368
        stp     x0, x1, [sp, #0]
        stp     x2, x3, [sp, #16]
        stp     x4, x5, [sp, #32]
        stp     x6, x7, [sp, #48]
        stp     q0, q1, [sp, #64]
        stp     q2, q3, [sp, #96]
        stp     q4, q5, [sp, #128]
        stp     q6, q7, [sp, #160]
        stp     x29, x30, [sp, #192]
        str     x8, [sp, #208]
        str     x16, [sp, #216]
        stp     q8, q9, [sp, #224]
        stp     q10, q11, [sp, #256]
        stp     q12, q13, [sp, #288]
        stp     q14, q15, [sp, #320]
        str     x18, [sp, #352]
        mov     x0, x16
        mov     x1, sp
        bl      iv_ext_record
        ldp     x0, x1, [sp, #0]
        ldp     x2, x3, [sp, #16]
        ldp     x4, x5, [sp, #32]
        ldp     x6, x7, [sp, #48]
        ldp     q0, q1, [sp, #64]
        ldp     q2, q3, [sp, #96]
        ldp     q4, q5, [sp, #128]
        ldp     q6, q7, [sp, #160]
        ldp     x29, x30, [sp, #192]
        ldr     x8, [sp, #208]
        ldr     x16, [sp, #216]
        ldp     q8, q9, [sp, #224]
        ldp     q10, q11, [sp, #256]
        ldp     q12, q13, [sp, #288]
        ldp     q14, q15, [sp, #320]
        ldr     x18, [sp, #352]
        add     sp, sp, #368
        // Deterministic clobber of the remaining caller-saved integer
        // registers: an output that silently assumes they survive a call
        // diverges from the original.
        movz    x9, #0xc109
        movz    x10, #0xc10a
        movz    x11, #0xc10b
        movz    x12, #0xc10c
        movz    x13, #0xc10d
        movz    x14, #0xc10e
        movz    x15, #0xc10f
        movz    x17, #0xc111
        movi    v16.16b, #0
        movi    v17.16b, #0
        movi    v18.16b, #0
        movi    v19.16b, #0
        movi    v20.16b, #0
        movi    v21.16b, #0
        movi    v22.16b, #0
        movi    v23.16b, #0
        movi    v24.16b, #0
        movi    v25.16b, #0
        movi    v26.16b, #0
        movi    v27.16b, #0
        movi    v28.16b, #0
        movi    v29.16b, #0
        movi    v30.16b, #0
        movi    v31.16b, #0
        msr     nzcv, xzr
        msr     fpsr, xzr
        ret
        .size iv_ext_common, .-iv_ext_common

        .bss
        .p2align 3
        .globl iv_g_out
iv_g_out: .quad 0
        .globl iv_g_fn
iv_g_fn: .quad 0
        .globl iv_g_sp
iv_g_sp: .quad 0
        .section .note.GNU-stack,"",%progbits
