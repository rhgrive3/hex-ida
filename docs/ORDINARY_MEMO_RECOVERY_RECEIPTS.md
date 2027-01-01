# Ordinary fallback memo recovery receipts

LocalStorage's mutable legacy memo keys do not offer a cross-context
compare-and-swap. A current client cannot atomically protect another tab's
confirmed memo from an older generation's write or from compaction cleanup.
Ordinary fallback memo writes therefore maintain a separate recovery receipt
namespace, outside existing delta cleanup. This is **not** a second primary
or automatic replay/merge policy. It contains only ordinary memo state.

Each participating current writer preserves a unique immutable, unconfirmed
intent before a mutable ordinary point/snapshot/clear, then appends a separate
exact confirmed receipt before claiming primary confirmation. Failed admission,
write or confirmation is explicitly unconfirmed. A confirmed receipt that
differs from current canonical fallback storage, or a draft made against a
different locally observed memo, is separate recovery data: preserve the
ordinary copies, do not claim primary completeness or choose a winner.
A confirmed IDB primary remains independently authoritative.

Snapshot recovery data retains its ordinary after-state and represents the
exact before-state as a patch against it, avoiding duplicate unchanged
ordinary strings in a record. Confirmed records whose predecessors were
explicitly observed and covered by a matching healthy successor may be
retired, oldest dependency first. The now redundant immutable intent may
be retired only after the full separate confirmation was verified. Never
automatically retire unresolved, pending, unobserved or conflicting copies,
or remove underlying legacy memo data for receipt cleanup. Storage limits
fail closed. Healthy matching records may be consolidated at the logical
record boundary; the byte budget uses the existing ordinary notes byte
ceiling and real origin quota may be lower. A failed confirmation retains the
intent and cannot be reported as primary save success.

The recovery panel shows separately copyable ordinary records, including
explicit null/deletion and before/after data. Acknowledgment requires the
exact displayed witness; it removes only that unique receipt, never the
canonical fallback. A predecessor must be acknowledged first if it remains,
preventing older covered history reappearing as an unresolved mismatch.
Acknowledging a pending intent cannot remove a later distinct confirmation.
Acknowledgment is not a successful retry of a dirty primary edit.

This protocol protects participating current-client receipts; an older
uninstrumented writer still has no durable recovery receipt of its own.
Such legacy divergence is never guessed to be the newest or automatically
restored after a clear. A user can explicitly inspect/copy/acknowledge the
preserved alternatives. It is not a guarantee of physical cross-client CAS,
arbitrary older-writer durability, or survival of explicit origin-storage
deletion. No IndexedDB schema or analysis-data protocol is changed.

Regressions: tests/ordinary-notes-persistence-regressions.test.mjs
(REG-ORDINARY-MEMO-JOURNAL); ordinary native recovery panel tests.
