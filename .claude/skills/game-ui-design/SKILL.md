---
name: game-ui-design
description: Design and review game UI (HUD, menus, inventory, dialogue, tooltips, settings, controller/keyboard navigation). Use when the user asks for 「ゲームUI」「HUD」「メニュー画面」「インベントリ」「ダイアログ」「ゲーム内の設定画面」, or when building or reviewing interface code for a game, canvas, or game-like web app.
argument-hint: "<screen or HUD to design, or path to UI code>"
---

# Game UI design

Use this skill to design or review interfaces for games. Game UI differs from app UI: it must stay readable during motion, work with a gamepad or keyboard, and never block the player for long.

## 1. Gather context first

Before designing, confirm (ask only for what is missing and cannot be inferred from the repo):

- Platform and input: keyboard/mouse, gamepad, touch, or a mix.
- Screen size targets and aspect ratios (16:9, 4:3, mobile portrait).
- Genre and pacing: action (HUD must be minimal), strategy/RPG (information-dense menus), puzzle (clarity over spectacle).
- Existing style: fonts, palette, icon set, any design tokens already in the codebase.

## 2. HUD rules

- Keep combat-critical information (health, ammo, cooldowns, objective markers) in the player's focal area and high contrast.
- Put persistent HUD elements at the screen edges; keep the center clear for gameplay.
- Show a value change with motion or color for a short duration, then settle. Avoid permanent flashing.
- Use icons with a text or shape cue, not color alone (colorblind-safe).
- Numbers that change rapidly should use tabular (fixed-width) digits so they do not jitter.
- Respect safe areas (console TV overscan, phone notches).

## 3. Menus and navigation

- Every interactive element must be reachable by keyboard and gamepad with a predictable focus order (typically top-to-bottom, left-to-right).
- Show a clear focus state that does not depend on hover. Test that focus is never lost when a menu opens or closes.
- Standard inputs: confirm, back/cancel, and a way to open pause/menu. Back must always work; never trap the player in a sub-menu.
- Pause the game simulation when a modal menu is open, unless the design explicitly calls for real-time menus.
- Keep the tree shallow: aim for 2–3 levels before a leaf action.

## 4. Feedback and motion

- Give immediate feedback to every input (under ~100 ms): highlight, sound cue, or small animation.
- Animations should be short (roughly 100–300 ms for UI transitions) and interruptible.
- Provide a reduced-motion option that removes screen shake, parallax, and large zooms.
- Do not rely on sound alone for critical information; pair it with a visual cue.

## 5. Readability and accessibility

- Body text: at least 16 px equivalent at 1080p-class output; check on the smallest target screen.
- Contrast: at least 4.5:1 for text over game imagery; add a scrim, panel, or outline when the background is busy.
- Provide a text-size or UI-scale setting when the layout allows it.
- Subtitles and dialogue must be dismissible and must not cover important gameplay.
- Test with a colorblind simulation (deuteranopia, protanopia, tritanopia) before shipping.

## 6. Layout and performance (implementation)

- Use a single scaling strategy (e.g., anchor-based or a fixed design resolution with letterboxing) so the UI holds across aspect ratios.
- Batch draw calls for HUD elements; avoid rebuilding entire menus every frame.
- Keep UI state separate from simulation state; the UI reads state and sends commands, it does not own game rules.
- For web-based games (canvas/WebGL), route pointer and keyboard events through one input layer so gamepad and touch can be added without rewrites.

## 7. Review checklist

When reviewing an existing game UI, report findings in this order:

1. Can every function be used with keyboard only and with a gamepad only? (blocker if not)
2. Is combat- or action-critical information readable within a glance during motion?
3. Is any information conveyed by color alone, sound alone, or hover alone?
4. Does back/cancel always work, and does the pause state behave correctly?
5. Are safe areas, aspect ratios, and text scaling handled?
6. Are animations interruptible and does a reduced-motion setting exist?

For each finding, state the screen, the observed behavior, the expected behavior, and a concrete fix. Do not invent issues; if a point cannot be verified from the code or screenshots, say so.

## 8. Output

- For a new design: list screens and their states (default, focused, disabled, loading, error), the input map, and the layout per target resolution.
- For implementation: keep changes to the UI layer; add tests for focus order and input mapping where the repo has a test harness.
