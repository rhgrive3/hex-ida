# Ordinary legacy memo preservation

Automatic migration copies ordinary user memo data from legacy localStorage
into the IndexedDB primary. The confirmed IndexedDB primary remains authoritative.
The operation does not authorize removal of legacy ordinary comment delta keys.
A compare followed by remove is not atomic across tabs; retaining those keys
prevents deleting an older client's independently committed edit during cleanup.
The legacy base and retained comment overlays remain readable by the legacy
client. Other existing migration behavior is unchanged.

After a complete ordinary memo read, an exact sorted memo-only witness may be
stored separately from both sources in the existing origin storage. It is not
a second primary or a merge instruction. An unchanged retained copy requires no
warning. A later divergent copy, unreadable source, or unverified witness is
reported separately from the primary save receipt. The existing durable
migrated-from-local-storage primary flag detects untracked legacy sources after
a prior version, post-seed crash, or witness/marker write failure. If both
witness and reminder writes are denied, the current session reports volatile
recovery; primary and legacy data are not deleted.

The recovery panel provides a separately verified ordinary memo snapshot for
manual comparison. Explicit acknowledgment requires a complete unchanged
witness, updates only that ordinary memo comparison witness and removes only
the active reminder. A subsequent legacy edit can raise a new reminder.
Storage limits can prevent the witness or acknowledgment; such outcomes must
not be reported as completed recovery. No automatic merging, deletion,
timestamp-precedence change, database schema migration or analysis-data
migration is introduced.

This guarantee is specific to migration's ordinary legacy comment cleanup;
older clients and fallback compaction still lack a cross-context atomic
compare-and-swap operation. No claim of arbitrary mixed-client atomicity
is made.

Executable regressions:
- tests/ordinary-notes-persistence-regressions.test.mjs (REG-ORDINARY-LEGACY-RETAINED)
- tests/ui/ordinary-legacy-memo-recovery.browser.mjs (native IndexedDB and storage-event recovery)
- tests/names-multitab-sync.test.mjs (legacy memo retained after successful migration)
