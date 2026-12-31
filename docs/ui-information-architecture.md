# Hex Product UI Information Architecture

## Product principle

Hex presents analysis in this order:

**Question → Answer → Evidence → Detail**

Users should not need to choose an internal analysis algorithm before they can
ask a useful question. Internal strategies such as string search, feature
grouping, dataflow, decompilation, and runtime verification are selected by
context and exposed only when they help explain an answer.

## Canonical terminology

| Canonical term | Meaning | Do not use as competing top-level labels |
|---|---|---|
| 調べる / Investigate | ask a question or start automatic investigation | 自動解析, 機能から探す, 目的から探す as separate destinations |
| コード / Code | current assembly/hex address context | Viewer, Raw view as top-level destinations |
| 索引 / Explorer | browse/search entities in the binary | Functions, Strings, Sections as separate top-level pages |
| 結果 / Results | findings, evidence, history, and pins | Reliability/Pins as separate global destinations |
| 関数 / Function Workspace | understand one function progressively | Function Summary, Function Report, Decompiler as competing screens |
| 根拠 / Evidence | why a conclusion is supported | ranking score, stars, or probability presented as certainty |
| 高度な機能 / Advanced | patch/script/plugin/raw low-level tools | Tools as a beginner destination |

Beginner-facing copy describes intent (e.g. 「値の流れ」「なぜそう言える？」「書き換えている場所」). Formal terms such as SSA, Memory SSA, and
architecture-specific details remain available in expert detail.

## Top-level navigation

The persistent navigation has four entries only (`PRIMARY_NAV` in
`js/ui/registry.js`):

1. **調べる / Investigate** (`/investigate`) — structured question entry.
2. **コード / Code** (`/code`) — current assembly/hex context, and the default route.
3. **索引 / Explorer** (`/explorer/functions`) — entity browsing/search.
4. **結果 / Results** (`/results`) — revisit conclusions and evidence.

The empty Code screen offers Open and Sample immediately. The guide opens
from the link below them or on an explicit replay request in Settings.
When moving through the index, rows shared by successive viewports keep their
DOM nodes and focus. Search waits for IME composition to finish.

The four entries stand first in the sidebar (below).

### The sidebar

One column (`js/ui/source-list.js`): the open file, the places, the categories
of the index, bookmarks, recently opened functions (off by default) and the
function list. On wide windows (from 1000px, or 744 x 500px) it stands beside
the content; on narrower ones the same column is a drawer.

- The sidebar button, `⌃⌘S`, `Ctrl+Alt+S` and the command search hide and show
  it. Hidden, the index shows its categories as tabs and background work
  reports in a line below the content.
- Dragging its edge (or arrow keys on it) sets the width; a double click
  returns to the default.
- 「サイドバーを編集」 (foot of the sidebar, its context menu, ⋯, Settings, command
  search) reorders and hides places and sections and adds shortcuts: byte
  search, Settings, Advanced, Learn, Help.
- Kept in this browser as `hexviewer.source-list.v1`
  (`js/ui/source-list-layout.js`). It is a view over `PRIMARY_NAV`, which stays
  the registry. Data that cannot be read is reported and never overwritten;
  Settings is always in ⋯, so nobody can hide their way out.
- One row is marked as selected: the innermost. Its place is only bold.

### The on-screen keyboard

The window keeps its full height; `--ui-covered` (`css/screens/shell.css`) is
the part behind the keyboard. On wide windows only the pane that has the focus
ends above it. While the function filter is used, the places shrink to one row
so that the results are visible. Pinch zoom is not a keyboard.

**Code is the default route**, before a file exists as well as after. With no
file open the workbench shows a compact open/sample card in the viewer area;
opening a file goes straight to the instructions instead of a question screen
or an overview sheet. Investigate remains one tap away for a structured goal,
and the AI Assistant answers natural-language questions from wherever the user
already is.

Diff (`/diff`) is a canonical non-primary route reached from ⋯ rather than a
fifth persistent navigation item.

## Where each action is

Every action is a command (`COMMANDS` in `js/ai/interaction/omnibox.js`) with
one home, one name and one icon; menus take them from there. All of them are
in the command search (`>`), also by their whole name without `>`.
`tests/ui/entry-points.test.mjs` lists them and fails if one is lost.

| Home | What it is about | Actions |
|---|---|---|
| Sidebar | where to go | 調べる, コード, 索引, 結果, 関数一覧, 文字列一覧, ブックマーク |
| Toolbar | everywhere | back, forward, undo, redo (first in ⋯ where the toolbar has no room), command search, AI |
| ⋯ of the window: ファイル | the file as a whole | open, import and export the project, report (HTML, Markdown), exchange with other tools, snapshots and edit history, compare versions |
| ⋯ of the window: アプリ | the app | edit sidebar, Settings, Advanced, errors and warnings, Learn, Help |
| ⋯ of the address bar | the place in the code | jump, byte search, switch section |
| ⋯ of a function | this function | rename, comment, bookmark note, type and signature, patches, manual recovery, display |
| Tabs of a function | this function | overview, pseudo-C, flow, calls, evidence, run |
| Menu of a line (long press) | this line | jump to the target, details, pseudo-C, 参照元, rename, copy, inspect, edit |
| 高度な機能 | rarely used | file information, sections, structure, 3D leads, analysis tools, changes as .json, clear auto-saved changes |

Buttons in the content for the thing they stand beside (the inspector, the
address bar) are shortcuts to these actions and use the same names.

## Route hierarchy

Defined canonically in `js/ui/registry.js` (11 routes/workspaces):

```text
/investigate
/code/:address?
/explorer/:scope?
  functions
  strings
  classes
  data
  external
  sections
/results
/diff
/finding/:id
/function/:address/:tab?
  overview
  pseudocode
  flow
  calls
  evidence
  runtime
/settings
/help
/learn
/advanced
```

`ProductRouter` (`js/ui/router.js`) uses browser history rather than retaining
screen DOM. A route may serialize scroll, query, filter, and selection state
into `history.state`; views are rebuilt from cached domain results when
restored.

## Global command/search (Omnibox)

The global field accepts intent without requiring command syntax
(`js/ai/interaction/omnibox.js`, `js/ui/product-base.js`):

- `0x100458C00` → exact address navigation;
- `sub_100458C00` → open that function;
- a whole preset label such as `HP` offers the investigation first and
  an identically named function second. A symbol prefix or a longer identifier
  such as `getHP` keeps the exact jump. Kana variants are compared only for
  complete labels, outside quoted searches.
- exact symbol name (with or without leading `_`, including user renames) →
  **Omnibox exact jump** resolves unique symbol matches directly (preferring
  function starts via `isFunctionStart`, which supports both arrays and typed
  views), while ambiguous multi-target names fall through to Explorer search;
- `"reward"` → string search;
- `PlayerData` / `Reward` → Explorer search across relevant names (expanding the
  candidate pool to 1,000 entries before relevance ranking, and routing
  class/field hits to `/explorer/classes`);
- `> settings` or `> 設定` → command navigation;
- `? コインが増えるのはどこ` → ask the AI Assistant.

The classified intent is named beside the field as the user types, so pressing
Enter is never a surprise. Command syntax is optional. `Cmd/Ctrl+K` and `/`
focus the field for expert use.

## AI Assistant

The assistant is ambient, never a destination: a 44px launcher (in the
navigation on touch screens, at the end of the frame from 900px up), a docked column beside the code from 900px up, a bottom sheet on a
tablet, full screen on a phone. The docked layout shrinks the workspace rather
than covering it; the overlay layouts step aside as soon as an action
navigates.

| Control | Meaning |
|---|---|
| チャット / Chat | fast answers about the current context; no binary-wide search |
| エージェント / Agent | search, trace, and verify, reporting factual progress events |
| やさしく / Beginner | conclusion first, terms explained, evidence one disclosure away |
| 解析者 / Analyst | addresses, facts, and cost front-loaded |
| 範囲 / Scope | Auto, selection, function, neighborhood, binary, project, runtime |

Every answer carries evidence, hypotheses, and executable actions rather than
prose alone, and every card ends somewhere in the code. Reading needs no
approval; any change to project state (rename, comment, type, patch) is a
proposal card that does nothing until the user presses Apply.

## Investigate

Investigate is a primary structured-question screen, **not the default landing
route**. It contains:

- natural-language goal input;
- common goal suggestions;
- recent questions;
- automatic overview entry;
- a real-state 6-step Mission guide (`js/ui/mission.js`: goal → open →
  pseudocode → name → note → report) and shareable HTML/Markdown Investigation
  report export (`js/ui/investigation-report.js`);
- contextual next questions/results.

Feature words, strings, function candidates, and other strategies are
implementation details of the investigation flow, not competing global
destinations.

## Explorer

Explorer has one search model with scopes (`EXPLORER_SCOPES`):

- Functions (`functions`)
- Strings (`strings`)
- Types / Classes (`classes`)
- Data (`data`)
- External APIs (`external`)
- Sections (`sections`)

Large flat lists use `VirtualList`; only visible rows plus overscan exist in
the DOM. In the `functions` scope, SDK/library code can be folded with an
explicit toggle (`js/analysis/library-code.js`). In the `classes` scope
(`/explorer/classes`) and command menu, the lazy-loaded Virtual Class Tree
(`js/ui/panels/class-tree.js`, `js/analysis/virtual-tree.js`,
`js/analysis/cxx/stripped-rtti-resolver.js`) merges stripped C++ RTTI, Unified
Metadata, Objective-C methods, and deterministic `__FILE__` / Security role
groupings. Source/query budgets are explicit and may produce partial result
sets with completeness/truncation metadata; an unscanned tail is never treated
as negative evidence. Search/filter chrome is sticky. Selecting a function
pushes the Function Workspace; selecting an address moves to Code.

## Function Workspace

A function is one route (`/function/:address/:tab?`) with progressive tabs
(`FUNCTION_TABS`):

- **Overview** (`overview`) — plain-language role, core facts, I/O probe table
  (`js/analysis/io-probe.js`), entry paths (`js/analysis/entry-paths.js`), and
  next steps.
- **Pseudo-C** (`pseudocode`) — C-like reconstruction with copy/wrap/assembly
  jump, **IDA-style Clean View** presentation (`js/decompiler/clean-view.js`,
  `js/decompiler/ida-style.js`: typedef prelude stripping, dead/callee-saved
  stack spill folding, pointer types, constant division, call arity, switch
  recovery, NZCV comparison recovery, one-function view, and 32-bit locals),
  **per-line plain-language notes** (`js/decompiler/line-notes.js`), **real
  string literal resolution** (`js/decompiler/string-literals.js`), **view
  sync** (`js/ui/view-sync.js`: address sync across Pseudo-C, Flow, and Code),
  and **cancellable decompilation** (`js/ui/product-base.js`:
  `AbortController`-backed progress indicator with live Cancel button, Retry
  action on cancellation, and automatic abort on route change or superseded
  render).
- **Flow** (`flow`) — interactive CFG (`js/graphview.js`,
  `js/graphview-base.js`) synchronized with Pseudo-C/Code via `view-sync.js`
  plus text representation. GraphView UI chrome, node aria-labels, overflow
  line counts, zoom/fit controls, legends, loop-header markers, and branch
  labels are fully localized in Japanese and English via `js/i18n.js`
  (`pick()`). Single-column forward graphs use closer row spacing so
  instructions are readable at 100%. Fit remains available in the toolbar.
- **Calls** (`calls`) — callers/callees, entry paths
  (`js/analysis/entry-paths.js`), and deduplicated call graph. Entry paths
  expand on demand. Wide screens place the lists beside the graph.
- **Evidence** (`evidence`) — observed facts vs inference.
- **Runtime** (`runtime`) — runtime verification/debugger entry.

The default tab is Overview. Expert details are never required to understand
the first answer.

## V6 Workbench Bridge & contextual popovers

`js/ui/v6-workbench-bridge.js` connects `js/app.js` and `js/ui/product-base.js`
to Hex's v6 analysis engines and contextual overlays without adding top-level
navigation tabs (`PRIMARY_NAV.length === 4`) and without blocking initial
binary load:

- **Contextual popovers & modals:**
  - Type Edit Popover (`js/ui/type-edit-popover.js`) — transactional type
    editing backed by `TypeTransactionManager`, `DirtyConeIndex`, and
    `GlobalTypeMap`;
  - Slice Panel (`js/ui/slice-panel.js`) — value slicing via `SliceService`;
  - Export Interop Modal (`js/ui/export-interop.js`,
    `js/ui/binexport2-writer.js`) — BinExport2 and external interop export;
  - Manual Recovery Popover (`js/ui/manual-recovery-popover.js`) — manual
    segments, function chunks, custom ABI specs, stack-slot overrides, and
    shifted pointers.
- **Integrated analysis overlays & workbench status:** background staged
  auto-analysis status with live cancel control (`#st-auto`) and beginner
  workflow panel, TIL packs (`TilPackManager`, `TilLiteResolver`), HexSig hubs
  (`HexSigIndex`, `hexsig-hub-loader`), deobfuscation overlays
  (`DeobfOverlayStore`, CFF unflattening, MBA simplification), STL pattern
  recognition, Apple/Swift ARC decompilation refinement, IDA-style Clean View
  formatting, and JEV query overlays.
- **Resilience UI:** persistent `#integrity-banner` for truncated or warning-
  bearing binaries, throttled save-failure indicator (`#st-right` /
  `store.saveError`), and loading interaction lock (`fileLoading`).

## Evidence model

Evidence state and ranking score are separate dimensions
(`js/ui/evidence-model.js`).

Canonical UI semantic states:

- **Confirmed** — directly observed binary/runtime fact.
- **Likely** — inference supported by evidence.
- **Unverified** — insufficient evidence.
- **Contradicted** — evidence conflicts with the claim.

The component uses text, border/icon, and color; color is never the only
signal. Candidate ranking may be shown where useful, but it must not be
labelled or styled as certainty. The AI core's wire/evidence states remain a
separate schema contract (`verified`, `supported`, `hypothesis`, `unknown`); UI
presentation must not blur the two vocabularies.

## Overlay rules

- **Screen** — persistent/deep navigation. Owns a route and participates in browser history.
- **Inspector** — supplementary information for the selected function/instruction. Desktop/tablet may use a side pane; phone uses a full-screen push or dedicated route.
- **Bottom Sheet** — transient, short tasks only: action picker, filter options, copy options. Never a nested navigation tree.
- **Popover / Menu** — small set of context actions anchored to a control or selection (including V6 contextual popovers and decompiler provenance sheets).
- **Dialog** — confirmation, destructive action, or blocking decision only.
- **Toast** — short-lived feedback only.

## Responsive architecture

Canonical breakpoints shared conceptually by CSS and JS:

- **Phone layout:** width below 744px, or width below 1000px with height below 500px.
- **Tablet layout:** width 744–999px and height at least 500px.
- **Desktop layout:** width at least 1000px.

These are the product sidebar/layout thresholds. Other components (such as the
AI dock) have independent breakpoints.

JavaScript avoids breakpoint-dependent behavior whenever CSS can express it.

### Phone

- the sidebar is a drawer that slides in and out; choosing something closes it;
- 44px minimum touch target for controls; a line of the assembly listing is 30px at the
  standard text size (S 28, L 34, XL 38) and touches its neighbours (REG-LISTING-DENSITY);
- address + assembly prioritized in ASM viewer, with the selected instruction
  and explanation repeated in a wrapping pane below fixed-height rows,
- paging arrows for overflowing tab lists, outside the tablist focus group,
- bytes de-emphasized on narrow ASM layouts, available through Hex mode;
- code and pseudocode own their horizontal scrolling;
- Function Workspace is full route content, not nested sheets;
- graphs use available screen space and include a text representation;
- keyboard visibility uses `visualViewport`, `--ui-covered` and `--ui-keyboard-inset`.

### Landscape phone

On short landscape viewports the places in the drawer are one row of icons, so
that the function list keeps its room.

### iPad / tablet

Tablet keeps the simple primary navigation with wider content/card grids and
larger graph space, supporting a contextual inspector without forcing a
three-pane IDE on first-time users.

### Desktop

Canonical screen content is width-bounded for readability while supporting
docked AI Assistant and contextual inspectors without changing routes or domain
APIs.

The workbench adds columns as the room left for it grows. CSS container queries
decide, not the viewport width, so a docked assistant takes its column first:

| Room | Columns |
|---|---|
| pseudo-C area ≥ 780px | pseudo-C · assembly (`js/ui/assembly-pane.js`) |
| wide window with the sidebar shown | functions (`js/ui/function-sidebar.js`) · the above |

- The function list is a section of the sidebar and shows on Code and Function routes
  only; its filter and scroll position survive navigation, and opening a
  function keeps the current tab.
- Selecting a pseudo-C line marks its instructions and the reverse.
- Either column can be put away; the choice is remembered.
- A column that is not displayed is not built. Rows of lists are dense with a
  mouse and 44px with a finger; lines of the assembly listing are
  30px with a finger at the standard text size.

The frame around the workbench is the same dark ink (`--hex-ink*`) in both
themes; whatever is inside reads the ordinary tokens.

- Shell ≥ 920px: the file and the navigation share one row, also beside the
  docked assistant (below 1180px without the wordmark and the icons). Nothing else but
  the function's own head and the pane toolbar stands above the code.
- Nothing floats over content from 900px up: the assistant button sits in the
  frame, and background analysis reports in a strip along the bottom that takes
  its height from the page. Below 900px that strip sits on the navigation and
  takes the place of the status row.
- The file map (`js/ui/file-map.js`) is a thin track below the code, drawn like
  a scroll bar: where in the file the reader is, and the bookmarks. Pressing it
  goes there. 「サイドバーを編集」 switches it off. It repeats the function list, so
  it is hidden from assistive technology.
- With a mouse, controls beside the code may be 28–34px. Primary navigation and
  the assistant button stay 44px everywhere.

### Controls

`css/controls.css` holds one language for every control:

- Flat surfaces divided by hairlines. Neighbours that belong together (an
  address's actions, a pane's toolbar, the goals, the steps) share one outline.
- A solid fill identifies the primary action. File and sample buttons pair a
  leading icon with the verb. Example queries appear as text links above
  the grid of investigation goals.
- What is current, open or chosen has a line of the signal colour under it.
- No shadows, glows or gradients on controls. Icons stand only where they are
  read faster than the word.

## Code viewer & Mobile Safari rules

- preserve row virtualization; body must never horizontally scroll;
- narrow widths prioritize address/mnemonic/operands; code-local horizontal
  scrolling is allowed;
- current row/selection remains domain/viewer state, not route DOM state;
- route/orientation changes must not rerun analysis merely to recreate UI;
- use `100dvh`/`100svh` fallback strategy and `env(safe-area-inset-*)` for
  fixed chrome;
- bridge `visualViewport.height/offsetTop` into CSS variables and clean up
  listeners on destroy;
- retain Clipboard API and editable-textarea `execCommand('copy')` fallback;
- dismiss context menus on outside pointer, scroll, and navigation/orientation
  changes (`js/ui/viewer-gesture-guard.js`).

## Design system

Canonical stylesheet stack:

```text
css/ux.css        compatibility entrypoint only
  css/tokens.css      semantic tokens and z layers
  css/base.css        document/focus/reduced-motion foundations
  css/shell.css       application/navigation layout
  css/components.css  shared components
  css/theme.css       visual layer (cards, buttons, menus, welcome); after ai/, before mobile
  css/controls.css    buttons, choices, tabs, plates of cells; after theme
  css/mobile.css      phone/tablet responsive behavior
  css/native.css      the look of a desktop/tablet app over all of the above
  css/touch.css       touch controls: a 44px hit area around a smaller painted plate
  css/screens/        one file per part of the app, last word on its own screens:
    shell.css (sidebar, toolbar, menus, keyboard), code.css (assembly, hex, inspector),
    function.css (tabs of a function), results.css (Investigate, Results),
    library.css (Index, Settings, Advanced), progress.css (opening, background work, toasts)
css/app.css           workbench application styles
css/ai/               launcher.css, panel.css, message.css
```

Token domains cover color/surface/text/border/accent/danger/evidence, spacing,
typography/line-height, radius/elevation, 44px touch targets, content/inspector
widths, safe-area and keyboard insets, and named z layers (`base`, `sticky`,
`inspector`, `backdrop`, `sheet`, `popover`, `dialog`, `toast`). Runtime inline
styles are reserved for geometry such as virtualization offsets, progress,
graph transforms, and measured viewport values.

## Interaction principles

1. Selection reveals contextual actions; global toolbars do not show irrelevant operations.
2. Back/forward means browser navigation for canonical screens.
3. Returning restores useful state (route, query, tab, list/code scroll) without retaining large DOM trees.
4. Long-running work names user-level phases and supports explicit cancellation. A bar moves
   only by measured work; a phase that cannot be measured shows a spinner and its name.
5. Empty/error states explain why no result exists and offer a next action.
6. Transient UI is destroyed on close; viewport/scroll observers have explicit cleanup.
7. Japanese is the primary copy target; layout must tolerate longer English labels and 200% text scaling.

These hold on every screen:

- The side that was pressed never scrolls. Only the other pane may move, and only
  if its linked line is out of view (`js/ui/view-sync.js`).
- Every press on a line answers: the line is marked, and "none" and "unknown" are said
  in different words.
- A caveat is one short line; its explanation is behind ⓘ (`noteButton` in `js/ui/primitives.js`).
- An inferred name stands in one place, the header of the function, behind the word 推定.
- The lane of a branch arrow is computed from the code, not from what is on screen,
  so scrolling never changes how a jump is drawn.

## Test contract

- `npm run ui:test` — unit/contract checks including `tests/ui/routes.mjs`,
  `tests/ux.mjs`, `tests/ui/next-views.mjs`, `tests/ui/integration-hardening.mjs`,
  `tests/format-mnemonic-class.test.mjs`, `tests/arm64-presentation-compat.mjs`,
  `tests/panels-compat-surface.mjs`, and `tests/ui/issue-5481-call-graph-self-edge-dedupe.test.mjs`.
- `npm run ui:browser` — Playwright browser verification across
  `tests/ui/workbench-columns.browser.mjs` (result → code, side columns),
  `tests/ui/pseudocode-layout.browser.mjs`, `tests/ui/browser.mjs` (Chromium
  viewport matrix 375×667 through 1440×900 + WebKit),
  `tests/ui/project-settings-import.browser.mjs`, `tests/ui/analysis-navigation.mjs`,
  `tests/ui/mobile-state.mjs`, `tests/ui/accessibility.mjs`, and `npm run ai:browser`.
- `npm test` — runs the IDA-style Clean View and UX suites directly
  (`tests/decompiler/clean-view.test.mjs`, `tests/decompiler/ida-style.test.mjs`,
  `tests/decompiler/line-notes.test.mjs`, `tests/decompiler/string-literals.test.mjs`,
  `tests/library-code.test.mjs`, `tests/investigation-report.test.mjs`,
  `tests/io-probe.test.mjs`, `tests/view-sync.test.mjs`,
  `tests/entry-paths.test.mjs`, `tests/mission.test.mjs`), as well as
  `npm run rtti:test` (RTTI / Virtual Class Tree) and `npm run wiring:test`
  (production browser wiring).
- `npm run decompiler:test` — core decompiler pipeline regressions
  (`tests/decompiler/run.mjs`, `tests/issue-5936-msgsend-symbol-boundary.mjs`,
  `tests/issue-5676-text-target-primitive-string.mjs`).
- `npm run browser` — real-analysis browser suite (`tests/browser.mjs`).

## Shared labels

Use the same labels in the explorer, command search, menus and sheets.

| 日本語 | English | Meaning |
| --- | --- | --- |
| 外部API | External APIs | Functions imported from other libraries |
| 公開シンボル | Exports | Symbols provided to other programs |
| 参照元 | Cross-references | Locations that use the selected address |
| デバッガ | Debugger | Step through instructions |
| 実行記録 | Execution trace | Inspect an existing recording |
| 手動で復元 | Manual recovery | Review and override recovered data |
| サンプル | Sample | A bundled example |
