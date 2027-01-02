# hex-ida — mandatory agent instructions

These instructions apply to all contributors and agents (including delegated
subagents) for every task in this repository. They are requirements, not optional
suggestions. Read this file from the current branch and relevant nested
AGENTS.md files before editing. Pass these requirements to every delegated
agent. Do not delete or weaken this file to make a task easier.

## Read the existing contracts first

- [Engineering Process Guardrails](docs/ENGINEERING_PROCESS_GUARDRAILS.md):
  normative EP-001 through EP-034 and any later rules. Read the actual file,
  not merely this summary; follow all applicable rules.
- [Repository integrity](docs/work-orders/WO2_REPO_INTEGRITY.md) and
  [branch protection](docs/BRANCH_PROTECTION_WO2.md): preserve the real
  admission, test registry, ownership and generated-output boundaries.
- Read the applicable work order, subsystem contract, and regressions before
  touching code. If present, also read docs/REWRITE_PROOF_POLICY.md and
  docs/GENERATED_TRAIN_AUTOMATION.md. A reviewed explicit contract change
  is required to supersede a normative rule.

## Prefer WebAssembly for new analysis code

- When a feature can run in WebAssembly, implement it in the shared C++20
  engine from the start. Check for an existing engine API first. Exercise the
  default browser and worker paths, including parallel scans.
- Batch work across the JS/WASM boundary. Keep UI, browser I/O and scheduling
  in JavaScript. If JS is preferable for a computation, document the reason
  and include a representative measurement for performance decisions.
- Use the shared C++20/WASM implementation for both interactive and
  automatic analysis. Do not maintain a second JavaScript implementation
  of the same computation. Keep UI, I/O, scheduling and engine calls in JS.
  Fail with AUTO_WASM_REQUIRED if an automatic operation is unavailable.
  Interactive tools must report unavailable or unresolved results explicitly.
  Never retry an engine decision in JavaScript.
- Verify production WASM results against independent expected values,
  native execution or the original program. Preserve counterexamples,
  resource limits, cancellation, unavailable-engine and worker coverage
  when retiring JS comparisons. Do not compare a WASM call with itself.

## Semantic correctness and regression prevention

1. Identify the earliest deterministic divergence; reproduce against the
   exact baseline. Preserve all existing valid behavior. Fix the underlying
   invariant, not just a downstream symptom or the failing fixture.
2. For algebraic/bit-vector rewrites (magic division, modulo, shifts,
   constant folding, MBA, flags, etc.), require a machine-checkable
   equivalence proof over the admitted input domain (Z3/SMT, Alive2 where
   applicable, or an independently checked exact algorithm). Model widths,
   signedness, extension, overflow, shifts, flags, definedness, and relevant
   architecture/ABI semantics. Boundary/random tests alone are not proof.
   Prove both the rule and matcher preconditions; a disconnected proof of
   an idealized formula is insufficient. Unknown, timeout, or missing proof
   is not success. Never improve a coverage metric by accepting wrong code.
3. Beside each added or changed non-obvious correctness guard, record the
   real issue/PR ID, concrete failing input, expected result, and reason
   for the guard. Link the executable regression/proof. If no issue exists,
   use an honest stable regression ID, not an invented issue number.
   Do not remove or weaken an existing guard without reproducing its
   counterexample and proving the replacement admits only sound cases.
4. Add regression tests that fail on the unmodified implementation and pass
   on the fix. Register tests in canonical CI; exercise negative controls
   and actual production code paths. Do not weaken assertions, skip tests,
   silently expand known-failing lists, rebaseline goldens, or change
   denominators to conceal regressions. Investigate coverage loss as well as
   correctness loss.

## Generated outputs and concurrent work

- Ordinary source PRs must not commit train-only generated artifacts; build
  ephemeral train projections for tests. Live-synced generated docs
  `docs/generated/facts.json` and `docs/generated/FACTS.md` are permitted in
  source PRs, subject to the existing `gen-facts.mjs --check` integrity gate.
  Follow tools/validation/generated-output-policy.mjs for the complete
  current ownership rules.
- Canonical WASM, JS wrappers, userscript, MANIFEST and generated facts must
  come from the trusted generator, never hand edits. Prefer the single
  post-main generated-train publisher once configured and verified; do not
  regenerate/push them independently from multiple agents. Until it is
  active, use the existing designated integration owner and separate
  generated-only PR for train-only artifacts; live-synced docs follow their
  existing policy. Never pretend automatic publication is active.
- Do not bypass branch protection or required checks, force-push another
  agent's branch, overwrite concurrent fixes, or combine train-only generated
  artifacts with source changes. Reconcile the actual current main and candidate merge
  tree; use expected-head protection. Do not push empty commits just to
  trigger CI.

## Definition of done

Before editing, identify scope, ownership and objective completion criteria.
Review the diff adversarially, fix actionable review findings, and reverify
after every relevant change. Run applicable native, ASan/UBSan, WASM,
independent execution/semantic proof, registry and G-RECOMPILE checks; preserve
fixed corpus denominators and compare against the exact baseline. Do not
claim any check ran unless there is evidence. Report exact commit SHA,
changed paths, test commands/results, comparison data and all remaining
blockers. An old green CI run, queued/skipped check, draft PR, partial test
run or source merge alone is not completion. When authorized to merge, use
normal protected PR admission and verify live `main`. Verify active runtime
identity when completion depends on deployed or in-memory code (Engineering
Process Guardrails §3.3).
Do not stop at a plan or delegate unfinished work back to the user when the
available tools permit completing it.

If a repeated failure reveals a missing enforcement rule, add a regression
or CI guard and update the normative process documentation as appropriate.

## Development host tooling (non-normative)

See [the development host tooling guide](docs/agent-development-tooling.md) for optional commands and tool availability. The mandatory rules above take precedence.
