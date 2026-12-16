add x0, x1, x2, lsl #63
add w0, w1, w2, lsl #31
adds x3, x4, x5, asr #7
sub w0, w1, w2, uxtw #4
add x0, sp, w2, uxtb #2
and w0, w1, w2, lsl #31
orr x0, x1, x2, ror #63
bti
bti c
bti j
bti jc
pacm
udf #0
udf #0x1234
ldraa x0, [x1]
ldraa x0, [x1, #-4096]
ldrab x2, [x3, #4088]!
ld1 {v0.16b}, [x0]
ld1 {v0.8b, v1.8b}, [x1], #16
ld2 {v0.4s, v1.4s}, [x2], x3
st3 {v1.8h, v2.8h, v3.8h}, [x4]
ld4 {v0.2d, v1.2d, v2.2d, v3.2d}, [x5]
ld1r {v0.4s}, [x0]
ld1 {v2.s}[3], [x7]
st2 {v4.b, v5.b}[15], [x8], #2
ld3 {v1.h, v2.h, v3.h}[5], [x9]
ld4 {v0.d, v1.d, v2.d, v3.d}[1], [x2]
paciaz
paciasp
pacibz
pacibsp
autiaz
autiasp
autibz
autibsp
pacia1716
pacib1716
autia1716
autib1716
xpaclri
retaa
retab
eretaa
eretab
braaz x3
brabz x4
braa x5, x6
brab x7, sp
blraaz x8
blrabz x9
blraa x10, x11
blrab x12, x13
pacia x0, x1
pacib x2, sp
pacda x3, x4
pacdb x5, x6
autia x7, x8
autib x9, x10
autda x11, x12
autdb x13, x14
paciza x0
pacizb x1
pacdza x2
pacdzb x3
autiza x4
autizb x5
autdza x6
autdzb x7
xpaci x8
xpacd x9
paciasppc
pacibsppc
pacga x0, x1, x2
pacga x3, x4, sp
retaasppc #-4
retabsppc #-4
retaasppc #-1020
retaasppc #-1024
retabsppc #-262140
retaasppc x5
retabsppc x17
udiv w0, w1, w2
sdiv x0, x1, x2
lslv x3, x4, x5
csel w0, w1, w2, eq
csinc x0, x1, x2, ne
fcsel d0, d1, d2, gt
ccmp x0, #3, #4, ne
ccmn w1, w2, #0, eq
fmul s0, s1, s2
fmadd d0, d1, d2, d3
fsqrt d0, d1
fcmp s0, s1
fcvtzs w0, d1
scvtf d0, x1
fmov d0, #1.0
fcvtzs x0, s1, #10
rbit w0, w1
clz x0, x1
rev x0, x1
add d0, d1, d2
sha1c q0, s1, v2.4s
sha256h q0, q1, v2.4s
sha512h q0, q1, v2.2d
eor3 v0.16b, v1.16b, v2.16b, v3.16b
sm4e v0.4s, v1.4s
sm3partw1 v0.4s, v1.4s, v2.4s
ldr q0, #64
ldr x0, #-64
prfm pldl1keep, #8
b #64
bl #-64
b.ne #32
cbz x0, #16
tbz w1, #3, #8
