.text
.p2align 2
.globl _fixture_fp
_fixture_fp:
  fadd d0, d0, d1
  fmul d0, d0, d2
  ret

.p2align 2
.globl _fixture_indirect
_fixture_indirect:
  stp x29, x30, [sp, #-16]!
  mov x29, sp
  mov x8, x0
  mov x0, x1
  blr x8
  ldp x29, x30, [sp], #16
  ret

.p2align 2
.globl _fixture_phi
_fixture_phi:
  cbz w0, 1f
  add w8, w1, #7
  b 2f
1:
  sub w8, w2, #9
2:
  eor w0, w8, w3
  ret

.p2align 2
.globl _fixture_pointer
_fixture_pointer:
  ldr w8, [x0, #4]
  add w8, w8, w1
  str w8, [x0, #4]
  mov w0, w8
  ret

.p2align 2
.globl _fixture_unsupported
_fixture_unsupported:
  ldaxp x0, x1, [x2]
  eor x0, x0, x1
  ret

.p2align 2
.globl _fixture_control
_fixture_control:
  mov w8, #0
1:
  cbz w1, 3f
  ldr w9, [x0], #4
  subs w1, w1, #1
  tbz w9, #0, 2f
  add w8, w8, w9
  cmp w8, #64
  b.lt 1b
  b 3f
2:
  sub w8, w8, w9
  b 1b
3:
  mov w0, w8
  ret
