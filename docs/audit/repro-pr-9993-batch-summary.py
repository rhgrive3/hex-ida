"""PR #9993 ledger arithmetic only. No network, no row/status edits.

python3 docs/audit/repro-pr-9993-batch-summary.py          # check (default)
python3 docs/audit/repro-pr-9993-batch-summary.py --write  # refresh batches

Round 38 reported 310 open rows while the top-level batches still showed
417 open + 1 provisional from round 31. Keep that table as history, not as
the display count. The checks intentionally do not certify semantic evidence.
"""
import argparse
import hashlib
import json
import os
import re
import tempfile
from contextlib import contextmanager
from collections import Counter
from pathlib import Path

LEDGER = Path(__file__).with_name("pr-9993-semantic-ledger.json")
HISTORY = "historicalBatchSummaryRound31"
# Frozen R31 (927c186): hash just the historical table, NOT the current totals.
R31_SHA256 = "c770e7e5ebbbd66b10d19c5f2fb34857cb4c9371ba6f1e28cce5a199b1c3ce00"
FIELDS = "total selected static fixed retained provisional reviewedOpen notSelectedOpen".split()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def disposition(status, selected):
    if status in ("unresolved", "reviewed_unresolved_round2"):
        return "reviewedOpen" if selected else "notSelectedOpen"
    if status in ("candidate_only", "partial_candidate_repair", "candidate_fixed_round2"):
        return "provisional"
    if status in ("documentation_only", "static_intent_retained", "static_retained_round2"):
        return "static"
    if re.fullmatch(r"bounded_execution_(?:fixed|repaired)_round[0-9]+", status):
        return "fixed"
    if re.fullmatch(r"(?:bounded_execution_retained|contract_reconciled)_round[0-9]+"
                    r"|limited_(?:default|execution)_retained(?:_round[0-9]+)?", status):
        return "retained"
    raise ValueError(f"Unknown row status: {status!r}; do not count it as resolved.")


def derive(doc):
    rows = doc["rows"]
    require(len(rows) == len({(r["batch"], r["path"]) for r in rows}) == 568,
            "Expected 568 unique (batch, path) rows")
    require(canonical(Counter(r["status"] for r in rows)) == canonical(doc["counts"]),
            "Top-level counts differ from row statuses; review rows before refreshing")
    batches = {str(i): dict.fromkeys(FIELDS, 0) for i in range(4, 10)}
    for row in rows:
        b = batches[str(row["batch"])]
        # round2Index is zero-based: index 0 participates in the union.
        selected = row.get("round2Index") is not None or row.get("round3Selected") is True
        b["total"] += 1
        b["selected"] += int(selected)
        b[disposition(row["status"], selected)] += 1
    historical = doc.get(HISTORY, doc["batches"])
    require(hashlib.sha256(canonical(historical)).hexdigest() == R31_SHA256,
            "Missing or changed R31 table. Do not archive newer batches as R31.")
    for key, b in batches.items():
        for field in ("total", "selected"):
            require(b[field] == historical[key][field], f"Frozen batch {key} {field} changed")
    latest = max(int(k[5:]) for k in doc if re.fullmatch(r"round[0-9]+", k))
    report = doc[f"round{latest}"]
    previous = doc.get(f"round{latest - 1}")
    require(previous is not None and {"remaining", "provisional"} <= previous.keys(),
            f"Missing preceding round {latest - 1} totals")
    for count, balance in (("resolvedUnresolved", "remaining"),
                           ("resolvedProvisional", "provisional")):
        delta = previous[balance] - report[balance]
        require(delta >= 0 and canonical(report[count]) == canonical(delta),
                f"Round {latest} {count} differs from preceding round delta")
    totals = Counter()
    for batch in batches.values():
        totals.update(batch)
    opened = totals["reviewedOpen"] + totals["notSelectedOpen"]
    pending = totals["provisional"]
    closed = totals["static"] + totals["fixed"] + totals["retained"]
    require(closed + opened + pending == len(rows), "Non-exclusive categories")
    require(canonical([opened, pending]) == canonical([report["remaining"], report["provisional"]]),
            f"Round {latest} remaining/provisional differ from rows")
    return batches, historical, dict(round=latest, rows=len(rows), resolved=closed,
                                     open=opened, provisional=pending, outstanding=opened+pending)


@contextmanager
def refresh_lock():
    # Lock a stable path, not the ledger inode: os.replace changes that inode.
    # Other ledger writers must take this same lock or operate in separate worktrees.
    lock = LEDGER.with_name(f".{LEDGER.name}.refresh.lock")
    try:
        handle = lock.open("x")
    except FileExistsError:
        raise SystemExit(f"Another ledger writer holds {lock.name}; no files written.") from None
    try:
        with handle:
            handle.write(f"{os.getpid()}\n")
        yield
    finally:
        lock.unlink()


def refresh(write):
    raw = LEDGER.read_bytes()
    doc = json.loads(raw)
    batches, historical, totals = derive(doc)
    stale = canonical(doc["batches"]) != canonical(batches)
    archive = HISTORY not in doc
    print(json.dumps({**totals, "stale": stale, "archiveMissing": archive}))
    if not stale and not archive:
        return
    if not write:
        raise SystemExit("Ledger batch summary needs refresh; no files written.")
    doc[HISTORY] = historical
    doc["batches"] = batches
    payload = (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode()
    with tempfile.TemporaryDirectory(dir=LEDGER.parent) as scratch:
        staged = Path(scratch) / LEDGER.name
        staged.write_bytes(payload)
        staged.chmod(LEDGER.stat().st_mode & 0o777)
        require(LEDGER.read_bytes() == raw, "Ledger changed during refresh")
        os.replace(staged, LEDGER)
    print("Refreshed batches; preserved R31 history. No row statuses changed.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="Refresh summary only, not statuses")
    args = parser.parse_args()
    if args.write:
        with refresh_lock():
            refresh(write=True)
    else:
        refresh(write=False)


if __name__ == "__main__":
    main()

