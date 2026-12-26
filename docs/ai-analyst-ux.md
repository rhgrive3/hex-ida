# AI Analyst UX

How the assistant is structured and which UX decisions are load-bearing.

## Goal

A beginner should reach the right function, the evidence for it, and the next
action faster than an experienced IDA user working by hand — without first
learning which of Hex's screens to open. The assistant is an analysis surface,
not a detached chat box: every answer ends somewhere in the code.

The workbench stays the product. The assistant is ambient.

## Layout

| Width | Layout | Behaviour |
|---|---|---|
| ≥ 900px | docked column | the workspace shrinks; code stays visible and usable |
| 600–899px | bottom sheet | modal, dismissed by Escape or ✕, and collapses when an action navigates |
| < 600px | full screen | same, plus primary navigation hides while it is open |

The launcher has a 44px minimum target in the toolbar or the phone source
list. A ring surrounds the icon while the assistant works. A badge counts
answers that arrive while the panel is closed. Opening the panel clears it.

Options below the input opens the controls for mode, answer style and scope.
Collapsing Options keeps the selections for the next question.

## Modules

```text
js/ai/prompts/     core, chat, agent, beginner, analyst, task, runtime-safety, compose
js/ai/ui/          assistant, panel, launcher, launcher-state, session, session-menu,
                   conversations, modes, model-picker, bridge, local-engine,
                   local-engine-base, hex-context, hex-context-query-base,
                   hex-context-legacy, workbench
js/ai/render/      normalize, message, answer, evidence, hypothesis,
                   proposal, activity, status, terms, missing
js/ai/interaction/ omnibox, contextual, actions, proposal-executor
css/ai/            launcher, panel, message
```

`assistant.js` composes the parts and owns nothing else. `session.js` is a
pure state machine (turns, mode/style/scope, cancel, retry) with the engine
injected, so a full turn runs in a Node test with no browser.

## Boundary with the AI core

The AI core (`js/ai/runtime.js`, `js/ai/tools/*`, `js/ai/context/*`,
`js/ai/control/*`, `js/ai/provider/*`, `js/ai/schema.js`) owns the canonical
runtime, schema, and tool contract. The UI never imports the core statically:

1. `bridge.js` dynamically imports the core on the first question. When it is
   available, `AIRuntime.turn()` drives the turn and its proposal store backs
   the approval UI.
2. A deterministic/local fallback (`local-engine.js`) exists for configurations
   where the core or provider is genuinely unavailable and policy permits it.
   **Safety-boundary failures do not fall through.** Scope/session-binding
   failures are rethrown, and in ChatGPT-userscript mode an unexpected
   core/ChatGPT failure is surfaced unless an explicit fallback/provider
   selection permits the local path. This prevents a failed protected turn from
   being silently re-run against a different live function, binary, session, or
   provider.

`hex-context.js` is the adapter between the app (workers, BigInt regions,
caches, canonical query surface) and the plain capability object the core
expects. It is read-only. Mutations go through the proposal path
(`js/ai/interaction/proposal-executor.js`), never through a model-callable tool.

`render/normalize.js` is the only place that touches the raw result schema.
Unknown fields are collected in `unknownFields` and reported in the UI rather
than dropped, so a schema addition surfaces as a visible note and a failing
test instead of silently disappearing.

## Prompts

`composePrompt()` assembles core → mode → style → scope → runtime safety →
task hint → workbench state. Every part is a plain string, so what the
assistant is told is as testable as what it renders (`tests/ai-prompt-compose.mjs`).

The task hint is chosen by a conservative intent match
(`explain_instruction`, `trace_value`, `find_field_writer`, …); when nothing
matches clearly, no hint is added.

`compactGuidance()` returns only the per-turn parts for transports that carry
their own fixed system instruction and a bounded question budget.

## Presentation rules

- **Evidence is separated from prose.** A claim is read once; its proof is
  navigated. Cards carry the address, the source tool, and a one-tap jump.
- **Four core evidence states** — `verified` / `supported` / `hypothesis` /
  `unknown` — each with a word and a glyph, never colour alone. The product UI
  may also render a separate `contradicted` presentation state when evidence
  conflicts.
- **One confidence scale.** A percentage is shown only for a probability
  produced by evidence fusion. A model or ranking score gets stars and a
  verdict word, because a ranking score is not a probability.
- **Agent progress is factual.** Steps and counts, collapsed by label. No plan
  narration, no chain-of-thought.
- **Beginner vs Analyst is not a skin.** Beginner leads with the conclusion,
  explains at most a few terms inline from the glossary, and keeps proof one
  disclosure away. Analyst front-loads identity, evidence, and cost.
- **Machine codes never reach the user.** `render/missing.js` turns internal
  codes such as `no-runtime-or-causal-verification` into what is missing plus
  the question that would resolve it.

## Approval

Reading is free. Any change to project state is rendered as a before/after
proposal with its reason and evidence count, and nothing happens until Apply is
pressed. Apply re-reads the live value first: a proposal whose target moved
underneath it fails loudly instead of overwriting newer work.

## Tests

| Suite | Covers |
|---|---|
| `tests/ai-prompt-compose.mjs` | prompt composition, runtime-safety guidance, task detection |
| `tests/ai-ui-mode.mjs` | session state machine, scope resolution, omnibox intents |
| `tests/ai-ui-conversations.mjs` | multi-conversation isolation, routing, and persistence |
| `tests/ai-ui-evidence.mjs` | schema normalization, forward compatibility, one-scale rule |
| `tests/ai-ui-launcher.mjs` | launcher, layouts, focus, Escape, code reachability |
| `tests/ai-ui-dev-profile.mjs` | Admin/Dev profile gating and capability boundaries |
| `tests/ai-ui-panel.mjs` | modes, styles, scope, evidence navigation, cancel/retry, volume |
| `tests/ai-ui-proposal.mjs` | approval gate, including stale-target rejection |
| `tests/ai-ui-core-integration.mjs` | end-to-end turn through the AI core |

`npm run ai:test` runs the Node suites; `npm run ai:browser` runs the browser
suites (also included in `npm run ui:browser`).
