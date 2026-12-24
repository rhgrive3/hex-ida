; REG-IDA-U32-SCALE. The WASM matcher accepts a single uint32_t
; or uint64_t identifier on both reads, using that unsigned width.
(set-logic QF_BV)
(declare-const x (_ BitVec 32))
(declare-const y (_ BitVec 64))
(assert (or
  ; Storing the result of the admitted zero-extension into a 32-bit
  ; local and then widening for an ordinary copy preserves all 64 bits.
  (distinct ((_ zero_extend 32) x)
            ((_ zero_extend 32) ((_ extract 31 0) ((_ zero_extend 32) x))))
  (distinct (bvshl (bvadd x (bvshl x (_ bv2 32))) (_ bv1 32)) (bvmul (_ bv10 32) x))
  (distinct (bvshl (bvadd y (bvshl y (_ bv2 64))) (_ bv1 64)) (bvmul (_ bv10 64) y))
  (distinct (bvadd y (bvshl y (_ bv1 64))) (bvmul (_ bv3 64) y))
  (distinct (bvadd y (bvshl y (_ bv2 64))) (bvmul (_ bv5 64) y))
  (distinct (bvadd x (bvshl x (_ bv1 32))) (bvmul (_ bv3 32) x))
  (distinct (bvadd x (bvshl x (_ bv2 32))) (bvmul (_ bv5 32) x))))
(check-sat)
