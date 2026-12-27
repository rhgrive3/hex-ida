# #10194 B-R6-001 (tests/ci/issue-10194-build-audit.test.mjs). GitHub UTC timestamps
# may omit zero fractions. Compare validated seconds and canonical fractional
# digits separately so .20Z == .2Z, and .2Z > Z even within the same second.
def instant:
  capture("^(?<time>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\\.(?<fraction>[0-9]+))?Z$") |
  (.time + "Z") as $utc |
  ($utc | fromdateiso8601) as $seconds |
  select(($seconds | todateiso8601) == $utc) |
  [$seconds, ((.fraction // "") | sub("0+$"; ""))];

($started | instant) as $start |
($completed | instant) as $end |
select($end >= $start) |
[.artifacts[] |
  select(.name=="hex-toolchain-lock-published" and .expired==false and
         .workflow_run.id==$id and .workflow_run.head_sha==$head and
         (.digest|test("^sha256:[a-f0-9]{64}$"))) |
  (.created_at | instant) as $created |
  select($created >= $start and $created <= $end)
] | select(length==1) | .[0]
